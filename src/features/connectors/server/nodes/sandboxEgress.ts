// What an ASG node's microVM may reach. Everything else is denied and every request inspected,
// so the credentials the proxy adds never pass through the microVM: model calls leave for a
// placeholder host that the proxy rewrites to Copilot with the owner's token, git clones of the
// node's repositories get the same token as their basic auth, and each grant's requests get its
// token as their bearer. Nothing it can send writes: changes leave it only as reviewed patches.

import type { AsgGrant, AsgNode } from "../../model";

/**
 * The host a sandbox's Copilot runtime sends model calls to. It isn't a model endpoint, so nothing
 * the microVM sends reaches Copilot except through the rewrite.
 */
export const MODEL_PLACEHOLDER = "opensource.microsoft.com";
/** Hosts the microVM reaches only while its tools install. */
export const SETUP_HOSTS = ["nodejs.org", "registry.npmjs.org", "azure.archive.ubuntu.com"];

/** The keys of the node's group secret that the rules add. */
export const SECRET_KEYS = { bearer: "token", basic: "basic" } as const;

export type EgressHeader =
  | { operation: "Set"; name: string; value: string }
  | {
      operation: "Set";
      name: string;
      valueRef: { secretRef: { secretId: string; secretKey: string; format: string } };
    }
  | { operation: "Remove"; name: string };

export type EgressRule = {
  name: string;
  match: { host: string; path: string; methods: ("GET" | "POST" | "DELETE")[] };
  action:
    | { type: "Rewrite"; host: string; scheme: "https"; headers: EgressHeader[] }
    | { type: "Transform"; headers: EgressHeader[] };
};

export type EgressPolicy = {
  defaultAction: "Deny";
  trafficInspection: "Full";
  enforcementMode: "Enforced";
  rules: EgressRule[];
  hostRules: { pattern: string; action: "Allow" }[];
};

/**
 * The node's egress while its tools install, and once they have. Both carry the model and git
 * rules; only the hosts they allow differ, since the setup hosts serve the tools it installs.
 */
export function sandboxEgress(
  node: AsgNode,
  secretId: string,
  phase: "setup" | "run",
): EgressPolicy {
  const hosts = phase === "setup" ? SETUP_HOSTS : node.allowedHosts;
  return {
    defaultAction: "Deny",
    trafficInspection: "Full",
    enforcementMode: "Enforced",
    rules: [
      ...modelRules(secretId),
      ...node.repositories.flatMap((repo) => gitRules(repo, secretId)),
      ...node.grants.flatMap((grant) => grantRules(grant, node.repositories, secretId)),
    ],
    // A host the node allows outright skips the rules, so the repositories' host never is.
    hostRules: hosts
      .filter((host) => host.toLowerCase() !== "github.com")
      .map((pattern) => ({ pattern, action: "Allow" })),
  };
}

function modelRules(secretId: string): EgressRule[] {
  const headers: EgressHeader[] = [
    {
      operation: "Set",
      name: "Authorization",
      valueRef: {
        secretRef: { secretId, secretKey: SECRET_KEYS.bearer, format: "Bearer {value}" },
      },
    },
    { operation: "Set", name: "Copilot-Integration-Id", value: "copilot-developer-cli" },
    { operation: "Remove", name: "x-api-key" },
  ];
  const calls: [string, "GET" | "POST"][] = [
    ["/responses", "POST"],
    ["/chat/completions", "POST"],
    ["/v1/messages", "POST"],
    ["/models", "GET"],
  ];
  return calls.map(([path, method]) => ({
    name: `model${path.replaceAll("/", "-")}`,
    match: { host: MODEL_PLACEHOLDER, path, methods: [method] },
    action: { type: "Rewrite", host: "api.githubcopilot.com", scheme: "https", headers },
  }));
}

/** Git's smart HTTP for cloning one repository, with or without `.git`, with the owner's token. */
function gitRules(repository: string, secretId: string): EgressRule[] {
  const headers: EgressHeader[] = [
    {
      operation: "Set",
      name: "Authorization",
      valueRef: { secretRef: { secretId, secretKey: SECRET_KEYS.basic, format: "Basic {value}" } },
    },
  ];
  const calls: [string, "GET" | "POST"][] = [
    ["/info/refs", "GET"],
    ["/git-upload-pack", "POST"],
  ];
  return [`/${repository}.git`, `/${repository}`].flatMap((base) =>
    calls.map(([path, method]) => ({
      name: `git-${base.slice(1).replace(/[^\w-]/g, "-")}${path.replaceAll("/", "-")}`,
      match: { host: "github.com", path: `${base}${path}`, methods: [method] },
      action: { type: "Transform", headers },
    })),
  );
}

/** The node's group secret: the owner's token as Copilot's bearer and as git's basic auth. */
export function secretValues(token: string): Record<string, string> {
  return {
    [SECRET_KEYS.bearer]: token,
    [SECRET_KEYS.basic]: Buffer.from(`x-access-token:${token}`).toString("base64"),
  };
}

/** The key of the node's group secret that holds a grant's token. */
export function grantSecretKey(grant: AsgGrant): string {
  switch (grant.kind) {
    case "githubRead":
      return SECRET_KEYS.bearer;
    case "kusto":
      return `kusto-${grant.cluster.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
    case "mcp":
      return grant.token.from === "gh" ? SECRET_KEYS.bearer : `mcp-${grant.name}`;
  }
}

/** A grant's requests, each matched by host, path, and method, with its token as their bearer. */
function grantRules(
  grant: AsgGrant,
  repositories: readonly string[],
  secretId: string,
): EgressRule[] {
  const headers: EgressHeader[] = [
    {
      operation: "Set",
      name: "Authorization",
      valueRef: {
        secretRef: { secretId, secretKey: grantSecretKey(grant), format: "Bearer {value}" },
      },
    },
  ];
  const rule = (
    prefix: string,
    host: string,
    path: string,
    methods: ("GET" | "POST" | "DELETE")[],
  ): EgressRule => ({
    name: `${prefix}${path.replace(/[^\w]+/g, "-")}`,
    match: { host, path, methods },
    action: { type: "Transform", headers },
  });
  switch (grant.kind) {
    case "githubRead":
      // Reading only: a path's "*" spans its rest, and GET reads nothing but these.
      return repositories.flatMap((repository) =>
        ["issues", "pulls"].flatMap((kind) => [
          rule("github", "api.github.com", `/repos/${repository}/${kind}`, ["GET"]),
          rule("github", "api.github.com", `/repos/${repository}/${kind}/*`, ["GET"]),
        ]),
      );
    case "kusto":
      // Queries only; control commands go to /v1/rest/mgmt, which stays denied.
      return ["/v1/rest/query", "/v2/rest/query"].map((path) =>
        rule(grantSecretKey(grant), grant.cluster, path, ["POST"]),
      );
    case "mcp": {
      const url = new URL(grant.url);
      return [rule(`mcp-${grant.name}`, url.host, url.pathname, ["POST", "GET", "DELETE"])];
    }
  }
}
