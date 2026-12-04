// What a sandbox node's microVM may reach. Everything else is denied and every request inspected,
// so the credentials the proxy adds never pass through the microVM: model calls leave for a
// placeholder host that the proxy rewrites to Copilot with the owner's token, and git traffic to
// the node's repositories gets the same token as its basic auth.

import type { SandboxNode } from "../../model";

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
  match: { host: string; path: string; methods: ("GET" | "POST")[] };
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
  node: SandboxNode,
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

/** Git's smart HTTP for one repository, cloned with or without `.git`, with the owner's token. */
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
    ["/git-receive-pack", "POST"],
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
