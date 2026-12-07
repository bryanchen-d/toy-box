import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { airlockHost, recentRepositories, runsSandboxes } from "./suggestions";

describe("connector suggestions", () => {
  test("a sandbox group is usable when roles grant every data action an ASG takes there", () => {
    const owner = {
      dataActions: [
        "Microsoft.App/sandboxGroups/*/read",
        "Microsoft.App/sandboxGroups/*/write",
        "Microsoft.App/sandboxGroups/*/delete",
        "Microsoft.App/sandboxGroups/*/action",
      ],
      notDataActions: [],
    };
    const reader = { dataActions: ["Microsoft.App/sandboxGroups/*/read"], notDataActions: [] };
    const control = { dataActions: [], notDataActions: [] };
    const sandboxes = {
      dataActions: ["Microsoft.App/sandboxGroups/sandboxes/*"],
      notDataActions: [],
    };
    const secrets = { dataActions: ["Microsoft.App/sandboxGroups/secrets/*"], notDataActions: [] };

    expect(runsSandboxes([control, owner])).toBe(true);
    expect(runsSandboxes([control, reader])).toBe(false);
    expect(runsSandboxes([sandboxes])).toBe(false);
    expect(runsSandboxes([sandboxes, secrets])).toBe(true);
    expect(
      runsSandboxes([
        { dataActions: ["*"], notDataActions: ["Microsoft.App/sandboxGroups/secrets/*"] },
      ]),
    ).toBe(false);
  });

  test("recent repositories are those the sign-in worked in, latest first, once each", () => {
    const event = (type: string, name: string) => ({ type, repo: { name } });

    expect(
      recentRepositories([
        event("PushEvent", "bryanchen-d/toy-box"),
        event("WatchEvent", "microsoft/typescript"),
        event("PullRequestEvent", "microsoft/vscode"),
        event("PushEvent", "bryanchen-d/toy-box"),
        event("IssueCommentEvent", "microsoft/vscode-docs"),
        event("CreateEvent", "bryanchen-d/bot-service"),
      ]),
    ).toEqual(["bryanchen-d/toy-box", "microsoft/vscode", "bryanchen-d/bot-service"]);
  });

  test("an Airlock folder's agent host is on its configured port, with its token beside it", () => {
    const folder = join("home", "you", ".airlock");

    expect(airlockHost(folder, { agentHost: { enabled: true, port: 9445 }, llm: {} })).toEqual({
      url: "ws://127.0.0.1:9445",
      tokenFile: join(folder, "agent-host-token"),
      enabled: true,
    });
    expect(airlockHost(folder, {})).toMatchObject({ url: "ws://127.0.0.1:8445", enabled: false });
  });
});
