import { describe, expect, test } from "bun:test";
import type { SandboxNode } from "../../model";
import { MODEL_PLACEHOLDER, SETUP_HOSTS, sandboxEgress, secretValues } from "./sandboxEgress";

const node: SandboxNode = {
  kind: "sandbox",
  name: "sandbox",
  group: { subscriptionId: "sub", resourceGroup: "rg", name: "group", region: "westus" },
  repositories: ["bryanchen-d/toy-box"],
  allowedHosts: ["registry.npmjs.org", "*.npmjs.org"],
  computeSlots: 1,
  draining: false,
};

describe("a sandbox node's egress", () => {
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

  test("authenticates git for its repositories only, cloned with or without .git", () => {
    const git = sandboxEgress(
      { ...node, repositories: ["bryanchen-d/toy-box", "microsoft/vscode"] },
      "secret-1",
      "run",
    ).rules.filter(({ match }) => match.host === "github.com");

    expect(git.map(({ match }) => `${match.methods.join(",")} ${match.path}`)).toEqual([
      "GET /bryanchen-d/toy-box.git/info/refs",
      "POST /bryanchen-d/toy-box.git/git-upload-pack",
      "POST /bryanchen-d/toy-box.git/git-receive-pack",
      "GET /bryanchen-d/toy-box/info/refs",
      "POST /bryanchen-d/toy-box/git-upload-pack",
      "POST /bryanchen-d/toy-box/git-receive-pack",
      "GET /microsoft/vscode.git/info/refs",
      "POST /microsoft/vscode.git/git-upload-pack",
      "POST /microsoft/vscode.git/git-receive-pack",
      "GET /microsoft/vscode/info/refs",
      "POST /microsoft/vscode/git-upload-pack",
      "POST /microsoft/vscode/git-receive-pack",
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
    expect(new Set(sandboxEgress(node, "s", "run").rules.map(({ name }) => name)).size).toBe(
      sandboxEgress(node, "s", "run").rules.length,
    );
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
