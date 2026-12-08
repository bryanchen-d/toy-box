import { describe, expect, test } from "bun:test";
import {
  backoffDelay,
  connectorEventSchema,
  connectorHandle,
  connectorNodes,
  connectorOptionsSchema,
  connectorsAddressedBy,
  CONNECTOR_ATTACHMENT_MAX_BYTES,
  DELIVERY_BACKOFF,
} from ".";

describe("connector options", () => {
  test("accept an HTTP URL or a dev tunnel and port", () => {
    expect(
      connectorOptionsSchema.parse({
        name: " BryanBot ",
        kind: "service",
        transport: { type: "http", url: "http://127.0.0.1:4243" },
      }),
    ).toEqual({
      name: "BryanBot",
      kind: "service",
      transport: { type: "http", url: "http://127.0.0.1:4243" },
    });
    expect(
      connectorOptionsSchema.safeParse({
        name: "BryanBot",
        kind: "service",
        transport: { type: "devtunnel", tunnelId: "bryanbot.usw2", port: 4243 },
      }).success,
    ).toBe(true);
  });

  test("reject URLs that aren't HTTP and ports out of range", () => {
    for (const transport of [
      { type: "http", url: "file:///etc/passwd" },
      { type: "http", url: "not a url" },
      { type: "devtunnel", tunnelId: "bryanbot", port: 0 },
      { type: "devtunnel", tunnelId: "bryanbot", port: 70_000 },
    ]) {
      expect(
        connectorOptionsSchema.safeParse({ name: "BryanBot", kind: "service", transport }).success,
      ).toBe(false);
    }
  });

  test("a pool lists uniquely named machines with owner/name workspaces", () => {
    const machine = {
      name: "brchen-db3",
      workspaces: [
        { repository: "bryanchen-d/vscode-space", folder: "C:/Users/brchen/repos/vscode-space" },
      ],
      scratchFolder: "C:/Users/brchen/.agent-node/scratch",
      computeSlots: 9_999,
      draining: false,
    };
    const pool = (nodes: unknown[]) =>
      connectorOptionsSchema.safeParse({ name: "Pool", kind: "agentPool", nodes });

    expect(pool([machine]).success).toBe(true);
    expect(pool([]).success).toBe(false);
    expect(pool([machine, { ...machine, name: "BRCHEN-DB3" }]).success).toBe(false);
    expect(
      pool([{ ...machine, workspaces: [{ repository: "vscode-space", folder: "C:/repos" }] }])
        .success,
    ).toBe(false);
  });

  test("an Airlock connector is reached at a WebSocket address, with its token kept out of it", () => {
    const airlock = {
      name: "Airlock",
      kind: "airlock",
      url: "ws://127.0.0.1:8445",
      tokenFile: "C:/Users/brchen/.airlock/agent-host-token",
      draining: false,
    };
    const parse = (options: object) => connectorOptionsSchema.safeParse(options).success;

    expect(parse(airlock)).toBe(true);
    expect(parse({ ...airlock, url: "ws://127.0.0.1:8445?tkn=secret" })).toBe(false);
    expect(parse({ ...airlock, url: "http://127.0.0.1:8445" })).toBe(false);
    expect(parse({ ...airlock, tokenFile: " " })).toBe(false);
  });

  test("an ASG names its Azure group, size, owner/name repositories, plain host names, and grants", () => {
    const asg = {
      name: "ASG",
      kind: "asg",
      group: {
        subscriptionId: "9b16b0df-65b6-46d3-b9c9-e4fbc86b1fa7",
        resourceGroup: "rg-bryan-sandboxes",
        name: "bryan-sandboxes",
        region: "westus",
      },
      size: "small",
      repositories: ["bryanchen-d/toy-box"],
      allowedHosts: ["registry.npmjs.org", "*.npmjs.org"],
      grants: [
        { kind: "githubRead" },
        { kind: "kusto", cluster: "ddtelvscode.kusto.windows.net" },
        {
          kind: "mcp",
          name: "vscode-errors",
          url: "https://errors.code.visualstudio.com/mcp",
          token: {
            from: "msal",
            clientId: "2bff1e4b-27a5-4fe9-9a50-92f1190c3ec6",
            tenantId: "72f988bf-86f1-41af-91ab-2d7cd011db47",
            scope: "api://errors/user_impersonation",
            cacheFile: "C:/Users/brchen/.cache/vscode-errors-mcp/msal-cache.json",
          },
        },
      ],
      draining: false,
    };
    const parse = (options: object) => connectorOptionsSchema.safeParse(options).success;
    const withGrant = (grant: object) => parse({ ...asg, grants: [grant] });

    expect(parse(asg)).toBe(true);
    expect(parse({ ...asg, repositories: ["toy-box"] })).toBe(false);
    expect(parse({ ...asg, allowedHosts: ["https://registry.npmjs.org"] })).toBe(false);
    expect(parse({ ...asg, group: { ...asg.group, region: "West US" } })).toBe(false);
    expect(parse({ ...asg, size: "huge" })).toBe(false);
    expect(withGrant({ kind: "kusto", cluster: "example.com" })).toBe(false);
    expect(
      withGrant({ kind: "mcp", name: "x", url: "http://x.example.com/mcp", token: { from: "gh" } }),
    ).toBe(false);
    expect(
      withGrant({
        kind: "mcp",
        name: "x",
        url: "https://x.example.com/mcp",
        token: { from: "az" },
      }),
    ).toBe(false);
    expect(
      parse({
        ...asg,
        grants: [
          { kind: "kusto", cluster: "ddtelvscode.kusto.windows.net" },
          { kind: "kusto", cluster: "DDTelVSCode.kusto.windows.net" },
        ],
      }),
    ).toBe(false);
  });
});

describe("connector nodes", () => {
  test("a pool offers each machine, an Airlock proxy or ASG one node named for it, and a service none", () => {
    const machine = {
      name: "brchen-db3",
      workspaces: [],
      scratchFolder: "C:/scratch",
      computeSlots: 1,
      draining: false,
    };
    const airlock = {
      kind: "airlock" as const,
      url: "ws://127.0.0.1:8445",
      tokenFile: "C:/airlock/agent-host-token",
      draining: true,
    };

    expect(connectorNodes({ name: "Pool", kind: "agentPool", nodes: [machine] })).toEqual([
      { kind: "machine", ...machine },
    ]);
    expect(connectorNodes({ name: "Airlock", ...airlock })).toEqual([
      { name: "Airlock", ...airlock },
    ]);
    expect(
      connectorNodes({
        name: "BryanBot",
        kind: "service",
        transport: { type: "http", url: "http://127.0.0.1:4243" },
      }),
    ).toEqual([]);
  });
});
describe("connector addressing", () => {
  const connectors = [
    { name: "BryanBot", kind: "service" as const },
    { name: "Build Watcher", kind: "service" as const },
  ];

  test("a message addresses the connectors it opens with", () => {
    expect(connectorHandle({ name: "Build Watcher" })).toBe("build-watcher");
    expect(connectorsAddressedBy("@bryanbot post this to #dev", connectors)).toEqual([
      connectors[0],
    ]);
    expect(connectorsAddressedBy("@build-watcher, @BryanBot: ping", connectors)).toEqual(
      connectors,
    );
    expect(connectorsAddressedBy("@lead @bryanbot post this", connectors)).toEqual([connectors[0]]);
  });

  test("a pool is never addressed", () => {
    expect(
      connectorsAddressedBy("@pool run this", [{ name: "Pool", kind: "agentPool" as const }]),
    ).toEqual([]);
  });

  test("a connector's handle later in the text is only its name", () => {
    expect(connectorsAddressedBy("This one went through @bryanbot.", connectors)).toEqual([]);
    expect(connectorsAddressedBy("@lead ask @bryanbot to DM me", connectors)).toEqual([]);
  });

  test("never match text that only looks like a mention", () => {
    expect(connectorsAddressedBy("mail bryan@bryanbot.dev", connectors)).toEqual([]);
    expect(connectorsAddressedBy("@bryanbot.dev is down", connectors)).toEqual([]);
    expect(connectorsAddressedBy("@everyone look", connectors)).toEqual([]);
  });
});

describe("connector events", () => {
  const event = {
    version: 1 as const,
    id: "event-1",
    conversationId: "conversation-1",
    content: "Posted to #dev.",
  };

  test("carry Slack provenance and ignore fields this version doesn't use", () => {
    expect(
      connectorEventSchema.parse({
        ...event,
        kind: "reply",
        origin: {
          kind: "slack",
          permalink: "https://example.slack.com/archives/C1/p1",
          channel: "C1",
          ts: "1795048880.680219",
          threadTs: "1795048880.680219",
          requester: { id: "B1", name: "VS Code Bot", isOwner: false, isBot: true },
          future: true,
        },
        to: { teamId: "team-1" },
        createdAt: "2026-11-05T00:00:00.000Z",
      }),
    ).toEqual({
      ...event,
      origin: {
        kind: "slack",
        permalink: "https://example.slack.com/archives/C1/p1",
        channel: "C1",
        ts: "1795048880.680219",
        threadTs: "1795048880.680219",
        requester: { id: "B1", name: "VS Code Bot", isOwner: false, isBot: true },
      },
      to: { teamId: "team-1" },
    });
  });

  test("reject another protocol version and empty content", () => {
    expect(connectorEventSchema.safeParse({ ...event, version: 2 }).success).toBe(false);
    expect(connectorEventSchema.safeParse({ ...event, content: "  " }).success).toBe(false);
  });

  test("carry up to four supported files of at most 10 MB, each named but never a path", () => {
    const file = {
      name: "trace.md",
      mimeType: "text/markdown; charset=utf-8",
      base64: "IyBUcmFjZQ==",
    };
    expect(connectorEventSchema.parse({ ...event, attachments: [file] }).attachments).toEqual([
      { ...file, mimeType: "text/markdown" },
    ]);
    const tooBig = "A".repeat(Math.ceil((CONNECTOR_ATTACHMENT_MAX_BYTES + 1) / 3) * 4);
    for (const attachments of [
      [{ ...file, mimeType: "video/quicktime" }],
      [{ ...file, name: "../trace.md" }],
      [{ ...file, name: "logs\\trace.md" }],
      [{ ...file, base64: "not base64!" }],
      [{ ...file, base64: tooBig }],
      Array.from({ length: 5 }, () => file),
    ]) {
      expect(connectorEventSchema.safeParse({ ...event, attachments }).success).toBe(false);
    }
  });
});

describe("delivery timing", () => {
  test("backs off exponentially within its bounds", () => {
    const middle = () => 0.5;
    expect(backoffDelay(1, DELIVERY_BACKOFF, middle)).toBe(5_000);
    expect(backoffDelay(2, DELIVERY_BACKOFF, middle)).toBe(10_000);
    expect(backoffDelay(20, DELIVERY_BACKOFF, middle)).toBe(300_000);
  });

  test("jitters by up to a fifth either way", () => {
    expect(backoffDelay(1, DELIVERY_BACKOFF, () => 0)).toBe(4_000);
    expect(backoffDelay(1, DELIVERY_BACKOFF, () => 1)).toBe(6_000);
  });
});
