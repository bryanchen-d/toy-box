import { describe, expect, test } from "bun:test";
import type { AsgNode } from "../../model";
import {
  MODEL_PLACEHOLDER,
  SETUP_HOSTS,
  grantSecretKey,
  sandboxEgress,
  secretValues,
} from "./sandboxEgress";

const node: AsgNode = {
  kind: "asg",
  name: "sandbox",
  group: { subscriptionId: "sub", resourceGroup: "rg", name: "group", region: "westus" },
  size: "small",
  repositories: ["bryanchen-d/toy-box"],
  allowedHosts: ["registry.npmjs.org", "*.npmjs.org"],
  grants: [],
  draining: false,
};

const grants: AsgNode["grants"] = [
  { kind: "githubRead" },
  { kind: "kusto", cluster: "ddtelvscode.kusto.windows.net" },
  { kind: "kusto", cluster: "other.westus.kusto.windows.net" },
  {
    kind: "mcp",
    name: "errors",
    url: "https://errors.example.com/mcp",
    token: { from: "az", scope: "api://errors/.default" },
  },
];

/** Each rule as "METHODS host path → secret key". */
function described(egress: ReturnType<typeof sandboxEgress>): string[] {
  return egress.rules.map(({ match, action }) => {
    const [header] = action.headers;
    const key = header && "valueRef" in header ? header.valueRef.secretRef.secretKey : "-";
    return `${match.methods.join(",")} ${match.host}${match.path} → ${key}`;
  });
}

describe("an ASG node's egress", () => {
  test("denies everything it doesn't name, and inspects what it allows", () => {
    expect(sandboxEgress(node, "secret-1", "run")).toMatchObject({
      defaultAction: "Deny",
      trafficInspection: "Full",
      enforcementMode: "Enforced",
      hostRules: [
        { pattern: "registry.npmjs.org", action: "Allow" },
        { pattern: "*.npmjs.org", action: "Allow" },
      ],
    });
  });

  test("rewrites model calls from the placeholder to Copilot with the owner's token from the secret", () => {
    const models = sandboxEgress(node, "secret-1", "run").rules.filter(
      ({ match }) => match.host === MODEL_PLACEHOLDER,
    );

    expect(models.map(({ match }) => [match.path, match.methods])).toEqual([
      ["/responses", ["POST"]],
      ["/chat/completions", ["POST"]],
      ["/v1/messages", ["POST"]],
      ["/models", ["GET"]],
    ]);
    for (const { action } of models) {
      expect(action).toEqual({
        type: "Rewrite",
        host: "api.githubcopilot.com",
        scheme: "https",
        headers: [
          {
            operation: "Set",
            name: "Authorization",
            valueRef: {
              secretRef: { secretId: "secret-1", secretKey: "token", format: "Bearer {value}" },
            },
          },
          { operation: "Set", name: "Copilot-Integration-Id", value: "copilot-developer-cli" },
          { operation: "Remove", name: "x-api-key" },
        ],
      });
    }
  });

  test("authenticates git clones of its repositories only, with or without .git, and never pushes", () => {
    const git = sandboxEgress(
      { ...node, repositories: ["bryanchen-d/toy-box", "microsoft/vscode"] },
      "secret-1",
      "run",
    ).rules.filter(({ match }) => match.host === "github.com");

    expect(git.map(({ match }) => `${match.methods.join(",")} ${match.path}`)).toEqual([
      "GET /bryanchen-d/toy-box.git/info/refs",
      "POST /bryanchen-d/toy-box.git/git-upload-pack",
      "GET /bryanchen-d/toy-box/info/refs",
      "POST /bryanchen-d/toy-box/git-upload-pack",
      "GET /microsoft/vscode.git/info/refs",
      "POST /microsoft/vscode.git/git-upload-pack",
      "GET /microsoft/vscode/info/refs",
      "POST /microsoft/vscode/git-upload-pack",
    ]);
    expect(new Set(git.map(({ action }) => JSON.stringify(action)))).toEqual(
      new Set([
        JSON.stringify({
          type: "Transform",
          headers: [
            {
              operation: "Set",
              name: "Authorization",
              valueRef: {
                secretRef: { secretId: "secret-1", secretKey: "basic", format: "Basic {value}" },
              },
            },
          ],
        }),
      ]),
    );
  });

  test("reads issues and pull requests of its repositories only, with the owner's GitHub token", () => {
    const egress = sandboxEgress(
      { ...node, repositories: ["bryanchen-d/toy-box", "microsoft/vscode"], grants },
      "secret-1",
      "run",
    );

    expect(described(egress).filter((rule) => rule.includes("api.github.com"))).toEqual([
      "GET api.github.com/repos/bryanchen-d/toy-box/issues → token",
      "GET api.github.com/repos/bryanchen-d/toy-box/issues/* → token",
      "GET api.github.com/repos/bryanchen-d/toy-box/pulls → token",
      "GET api.github.com/repos/bryanchen-d/toy-box/pulls/* → token",
      "GET api.github.com/repos/microsoft/vscode/issues → token",
      "GET api.github.com/repos/microsoft/vscode/issues/* → token",
      "GET api.github.com/repos/microsoft/vscode/pulls → token",
      "GET api.github.com/repos/microsoft/vscode/pulls/* → token",
    ]);
  });

  test("queries each Kusto cluster with its own token, but never sends it control commands", () => {
    const kusto = described(sandboxEgress({ ...node, grants }, "secret-1", "run")).filter((rule) =>
      rule.includes(".kusto."),
    );

    expect(kusto).toEqual([
      "POST ddtelvscode.kusto.windows.net/v1/rest/query → kusto-ddtelvscode-kusto-windows-net",
      "POST ddtelvscode.kusto.windows.net/v2/rest/query → kusto-ddtelvscode-kusto-windows-net",
      "POST other.westus.kusto.windows.net/v1/rest/query → kusto-other-westus-kusto-windows-net",
      "POST other.westus.kusto.windows.net/v2/rest/query → kusto-other-westus-kusto-windows-net",
    ]);
  });

  test("reaches an MCP server's endpoint only, with the token its source names", () => {
    const [mcp] = grants.filter((grant) => grant.kind === "mcp");
    const rules = (grant: typeof mcp) =>
      described(sandboxEgress({ ...node, grants: [grant] }, "secret-1", "run")).filter((rule) =>
        rule.includes("errors.example.com"),
      );

    expect(rules(mcp)).toEqual(["POST,GET,DELETE errors.example.com/mcp → mcp-errors"]);
    expect(rules({ ...mcp, token: { from: "gh" } })).toEqual([
      "POST,GET,DELETE errors.example.com/mcp → token",
    ]);
    expect(grantSecretKey(mcp)).toBe("mcp-errors");
  });

  test("names every rule once, so the egress proxy accepts the policy", () => {
    const egress = sandboxEgress(
      { ...node, repositories: ["bryanchen-d/toy-box", "microsoft/vscode"], grants },
      "s",
      "run",
    );

    expect(new Set(egress.rules.map(({ name }) => name)).size).toBe(egress.rules.length);
  });

  test("never allows GitHub outright, which would skip the rules that authenticate it", () => {
    expect(
      sandboxEgress({ ...node, allowedHosts: ["GitHub.com", "nodejs.org"] }, "s", "run").hostRules,
    ).toEqual([{ pattern: "nodejs.org", action: "Allow" }]);
  });

  test("reaches only the tool hosts while its tools install, with the same rules", () => {
    const setup = sandboxEgress(node, "secret-1", "setup");

    expect(setup.hostRules.map(({ pattern }) => pattern)).toEqual(SETUP_HOSTS);
    expect(setup.rules).toEqual(sandboxEgress(node, "secret-1", "run").rules);
  });

  test("keeps the owner's token as Copilot's bearer and as git's basic auth", () => {
    expect(secretValues("gho_abc")).toEqual({
      token: "gho_abc",
      basic: Buffer.from("x-access-token:gho_abc").toString("base64"),
    });
  });
});
