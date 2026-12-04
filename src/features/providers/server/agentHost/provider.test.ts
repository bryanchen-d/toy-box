import { expect, test } from "bun:test";
import { ActionType } from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { createNodeProvider } from "./provider";
import type { AgentHost } from "./connection";

test("a session on an Airlock node starts as an Airlock task, with no folder of its own", async () => {
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  let created = false;
  const client = {
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      if (method === "subscribe" && params.channel === "ahp-session:/session-1") {
        if (!created) throw new Error("There is no channel ahp-session:/session-1.");
        return { snapshot: { state: { defaultChat: "ahp-chat:/j-1" } } };
      }
      if (method === "resolveSessionConfig") return { values: { runner: "*" } };
      if (method === "createSession") created = true;
      return null;
    },
    subscribe: async () => ({
      result: { snapshot: { state: { turns: [] } } },
      // A subscription that stays open and quiet.
      subscription: { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) },
    }),
    dispatch: () => {},
    unsubscribe: async () => {},
  } as unknown as AhpClient;
  const host: AgentHost = {
    node: {
      kind: "airlock",
      name: "airlock",
      url: "ws://127.0.0.1:8445",
      tokenFile: "C:/Users/brchen/.airlock/agent-host-token",
      computeSlots: 1,
      draining: false,
    },
    client,
    clientId: "client-1",
    agents: [{ provider: "airlock", displayName: "Airlock", description: "", models: [] }],
    whenConnected: async () => client,
    onConnected: () => () => {},
  };
  const provider = createNodeProvider(host);

  const connection = await provider.create("session-1", {
    directory: "",
    allowUserQuestions: false,
    tools: [],
    instructions: "Work carefully.",
    skillDirectories: [],
    toolGuard: { review: async () => ({ allowed: true }), screen: async (_action, text) => text },
  });
  await connection.disconnect();

  expect(requests.filter(({ method }) => method !== "subscribe")).toEqual([
    {
      method: "resolveSessionConfig",
      params: { channel: "ahp-root://", provider: "airlock", config: {} },
    },
    {
      method: "createSession",
      params: {
        channel: "ahp-session:/session-1",
        provider: "airlock",
        config: { runner: "*" },
        activeClient: { clientId: "client-1", displayName: "Agent Teams", tools: [] },
      },
    },
  ]);
});

test("closing a session while its node is away stops and archives it there once the node is back", async () => {
  const dispatched: { channel: string; action: Record<string, unknown> }[] = [];
  const client = {
    request: async (_method: string, { channel }: { channel: string }) => ({
      snapshot: {
        state: channel.startsWith("ahp-session:")
          ? { defaultChat: "ahp-chat:/chat-1" }
          : { turns: [], activeTurn: { id: "turn-1", responseParts: [] } },
      },
    }),
    dispatch: (channel: string, action: Record<string, unknown>) =>
      void dispatched.push({ channel, action }),
    unsubscribe: async () => {},
  } as unknown as AhpClient;
  const listeners: ((client: AhpClient) => void)[] = [];
  const host: AgentHost = {
    node: {
      kind: "machine",
      name: "brchen-db3",
      scratchFolder: "C:/scratch",
      workspaces: [],
      computeSlots: 1,
      draining: false,
    },
    client: undefined,
    clientId: "client-1",
    agents: [],
    whenConnected: async () => undefined,
    onConnected: (listener) => {
      listeners.push(listener);
      return () => {};
    },
  };
  const provider = createNodeProvider(host);

  await provider.delete("session-1");
  expect(dispatched).toEqual([]);
  for (const listener of listeners) listener(client);

  await Bun.sleep(5);
  expect(dispatched).toEqual([
    {
      channel: "ahp-chat:/chat-1",
      action: { type: ActionType.ChatTurnCancelled, turnId: "turn-1", duration: 0 },
    },
    {
      channel: "ahp-session:/session-1",
      action: { type: ActionType.SessionIsArchivedChanged, isArchived: true },
    },
  ]);
});
