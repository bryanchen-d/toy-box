import { describe, expect, onTestFinished, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseAgentHost, openNodeTransport } from "./transport";

const standalone = (instanceId: string) => ({ type: "standalone", instanceId });
const editor = { type: "editor", instanceId: "window" };

describe("choosing a node's agent host", () => {
  test("returns to the node's host while it is live", () => {
    expect(chooseAgentHost([standalone("new"), standalone("ours"), editor], "ours")).toEqual({
      instanceId: "ours",
    });
  });

  test("replaces a lost host with a new one, since a running host can't reopen its sessions", () => {
    expect(chooseAgentHost([standalone("other"), editor], "ours")).toEqual({ newDedicated: true });
  });

  test("without a host yet, takes a live standalone host, never an editor's", () => {
    expect(chooseAgentHost([editor, standalone("live")], undefined)).toEqual({
      instanceId: "live",
    });
    expect(chooseAgentHost([editor], undefined)).toEqual({ newDedicated: true });
  });
});

describe("reaching an Airlock node", () => {
  function airlockHost() {
    const tokens: (string | null)[] = [];
    const received: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(request, server) {
        tokens.push(new URL(request.url).searchParams.get("tkn"));
        return server.upgrade(request) ? undefined : new Response("Upgrade", { status: 426 });
      },
      websocket: { message: (_socket, message) => void received.push(String(message)) },
    });
    onTestFinished(() => server.stop(true));
    const folder = mkdtempSync(join(tmpdir(), "airlock-node-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const node = {
      kind: "airlock" as const,
      name: "airlock",
      url: `ws://127.0.0.1:${server.port}`,
      tokenFile: join(folder, "agent-host-token"),
      computeSlots: 1,
      draining: false,
    };
    return { node, tokens, received };
  }

  test("connects to its agent host with the token Airlock keeps in its file", async () => {
    const { node, tokens, received } = airlockHost();
    writeFileSync(node.tokenFile, "secret-token\n");

    const { transport, host } = await openNodeTransport(node, undefined);
    void transport.send({ jsonrpc: "2.0", method: "ping", id: 1 } as never);
    for (let attempt = 0; attempt < 200 && received.length === 0; attempt++) await Bun.sleep(5);
    await transport.close();

    expect(tokens).toEqual(["secret-token"]);
    expect(host).toBe(node.url);
    expect(received.map((text) => JSON.parse(text))).toEqual([
      { jsonrpc: "2.0", method: "ping", id: 1 },
    ]);
  });

  test("without Airlock's token file, says how to turn its agent host on", async () => {
    const { node, tokens } = airlockHost();

    await expect(openNodeTransport(node, undefined)).rejects.toThrow(
      `Couldn't read Airlock's agent host token from ${node.tokenFile}. Turn its agent host on`,
    );
    expect(tokens).toEqual([]);
  });
});
