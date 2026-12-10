import { describe, expect, onTestFinished, test } from "bun:test";
import type { CopilotClient } from "@github/copilot-sdk";
import type { AsgNode } from "../../model";
import { deleteSandbox, SandboxLink } from "./sandbox";
import type { EgressPolicy } from "./sandboxEgress";
import type { SandboxGroup } from "./sandboxGroup";

const CLIENT_ID = "4f1c2d3e-0000-4000-8000-000000000001";
const node: AsgNode = {
  kind: "asg",
  name: "Sandbox",
  group: { subscriptionId: "sub", resourceGroup: "rg", name: "group", region: "westus" },
  size: "large",
  repositories: ["bryanchen-d/toy-box"],
  allowedHosts: ["registry.npmjs.org"],
  grants: [{ kind: "kusto", cluster: "ddtelvscode.kusto.windows.net" }],
  draining: false,
};
const KUSTO_KEY = "kusto-ddtelvscode-kusto-windows-net";
const SETUP = "egress nodejs.org,registry.npmjs.org,azure.archive.ubuntu.com";
const RUN = "egress registry.npmjs.org";

/** A sandbox group with at most one microVM, which answers the link's commands as a real one would. */
function fakeGroup(existing?: { state: string; installed: boolean; runtimeToken?: string }) {
  const calls: string[] = [];
  const files = new Map<string, string>();
  let sandbox = existing ? { id: "vm-1", state: existing.state } : undefined;
  let installed = existing?.installed ?? false;
  let runtimeToken = existing?.runtimeToken;
  /** The token the listening runtime was started with, whatever the file says now. */
  let boundToken = runtimeToken;
  let listening = runtimeToken !== undefined;
  const egress = (policy: EgressPolicy) =>
    `egress ${policy.hostRules.map(({ pattern }) => pattern).join(",")}`;
  const done = { exitCode: 0, stdout: "" };
  const group: SandboxGroup = {
    async find(labels) {
      calls.push(`find ${JSON.stringify(labels)}`);
      return sandbox;
    },
    async create(_labels, policy, resources) {
      calls.push(`create ${resources.cpu} behind ${egress(policy)}`);
      // Creating takes a while, during which no microVM is listed yet.
      await Bun.sleep(20);
      sandbox = { id: "vm-1", state: "Running" };
      return sandbox.id;
    },
    async state() {
      return sandbox?.state;
    },
    async resume() {
      calls.push("resume");
      sandbox!.state = "Running";
    },
    async exec(_id, command) {
      if (command.startsWith("command -v copilot"))
        return { exitCode: installed ? 0 : 1, stdout: "" };
      if (command.startsWith("set -e")) {
        calls.push("install tools");
        installed = true;
        return done;
      }
      if (command.includes("&& cat /work/.runtime-token")) {
        return listening
          ? { exitCode: 0, stdout: `${runtimeToken}\n` }
          : { exitCode: 1, stdout: "" };
      }
      if (command.includes("nohup setsid")) {
        calls.push("start runtime");
        // A runtime takes a moment to listen, and one started meanwhile can't take its port.
        if (boundToken === undefined) {
          boundToken = runtimeToken;
          setTimeout(() => (listening = true), 10);
        }
        return done;
      }
      if (command.startsWith("for i in")) {
        for (let i = 0; i < 100 && !listening; i++) await Bun.sleep(1);
        return { exitCode: listening ? 0 : 1, stdout: "" };
      }
      calls.push(command);
      return done;
    },
    async writeFile(_id, path, content, mode) {
      calls.push(`write ${path} ${mode.toString(8)}`);
      files.set(path, content);
      if (path === "/work/.runtime-token") runtimeToken = content;
    },
    async setEgress(_id, policy) {
      calls.push(egress(policy));
    },
    async setSecret(secretId, values) {
      calls.push(`secret ${secretId} ${Object.keys(values).join(",")}`);
    },
    async deleteSecret(secretId) {
      calls.push(`delete secret ${secretId}`);
    },
    async delete(id) {
      calls.push(`delete ${id}`);
      sandbox = undefined;
    },
    async portForward() {
      throw new Error("The fake runtime needs no port forward.");
    },
  };
  return { group, calls, files, boundToken: () => boundToken };
}

function startLink(
  group: SandboxGroup,
  timing?: { pingIntervalMs: number; tokenRenewalMs: number },
) {
  const runtimeTokens: string[] = [];
  const client = { ping: async () => ({}), stop: async () => [] } as unknown as CopilotClient;
  const link = new SandboxLink(node, {
    clientId: CLIENT_ID,
    group: () => group,
    githubToken: async () => "gho_owner-token",
    grantTokens: async () => ({ [KUSTO_KEY]: "eyJ-kusto-token" }),
    connectRuntime: async (_port, token) => {
      runtimeTokens.push(token);
      return client;
    },
    onChange: () => {},
    timing,
  });
  link.start();
  onTestFinished(() => link.stop());
  return { link, client, runtimeTokens };
}

describe("sandbox link", () => {
  test("creates the node's microVM behind the setup egress, then locks it down and starts its runtime", async () => {
    const { group, calls, files } = fakeGroup();
    const { link, client, runtimeTokens } = startLink(group);

    expect(await link.whenConnected()).toBe(client);
    expect(calls).toEqual([
      `secret agent-teams-sandbox-4f1c2d3e token,basic,${KUSTO_KEY}`,
      `find {"app":"agent-teams","client":"${CLIENT_ID}","node":"sandbox","size":"large"}`,
      `create 16000m behind ${SETUP}`,
      "install tools",
      RUN,
      "write /work/.runtime-token 400",
      "write /work/.runtime.sh 500",
      "start runtime",
    ]);
    expect(runtimeTokens).toEqual([files.get("/work/.runtime-token")!]);
    expect(files.get("/work/.runtime.sh")).toContain(
      "exec runuser -u agent -- env HOME='/home/agent'",
    );
    expect(
      [...files.values()].some(
        (content) => content.includes("gho_owner-token") || content.includes("eyJ-kusto-token"),
      ),
    ).toBe(false);
  });

  test("renews its tokens in the group secret while it holds the connection", async () => {
    const { group, calls } = fakeGroup({
      state: "Running",
      installed: true,
      runtimeToken: "c".repeat(64),
    });
    const { link } = startLink(group, { pingIntervalMs: 5, tokenRenewalMs: 0 });
    await link.whenConnected();

    await Bun.sleep(30);
    expect(calls.filter((call) => call.startsWith("secret")).length).toBeGreaterThan(1);
  });

  test("a restart reuses the running microVM and runtime, with the token it was started with", async () => {
    const { group, calls } = fakeGroup({
      state: "Running",
      installed: true,
      runtimeToken: "a".repeat(64),
    });
    const { link, runtimeTokens } = startLink(group);

    await link.whenConnected();
    expect(calls.slice(2)).toEqual([RUN]);
    expect(runtimeTokens).toEqual(["a".repeat(64)]);
  });

  test("resumes a stopped microVM and finishes a setup that didn't, behind the setup egress", async () => {
    const { group, calls } = fakeGroup({ state: "Stopped", installed: false });
    const { link } = startLink(group);

    await link.whenConnected();
    expect(calls.slice(2, 6)).toEqual(["resume", SETUP, "install tools", RUN]);
  });

  test("a link replacing one still creating the microVM, as a dev reload does, reuses it", async () => {
    const { group, calls } = fakeGroup();
    const first = startLink(group);
    const second = startLink(group);

    await Promise.all([first.link.whenConnected(), second.link.whenConnected()]);
    expect(calls.filter((call) => call.startsWith("create"))).toHaveLength(1);
  });

  test("links starting its runtime at once start one, and both reach it with its token", async () => {
    const { group, calls, boundToken } = fakeGroup({ state: "Running", installed: true });
    const first = startLink(group);
    const second = startLink(group);

    await Promise.all([first.link.whenConnected(), second.link.whenConnected()]);
    expect(calls.filter((call) => call === "start runtime")).toHaveLength(1);
    expect([...first.runtimeTokens, ...second.runtimeTokens]).toEqual([
      boundToken()!,
      boundToken()!,
    ]);
  });

  test("gives each session a folder of its own, owned by the runtime's user", async () => {
    const { group, calls } = fakeGroup({
      state: "Running",
      installed: true,
      runtimeToken: "b".repeat(64),
    });
    const { link } = startLink(group);
    await link.whenConnected();

    expect(await link.prepareFolder("session-1")).toBe("/work/sessions/session-1");
    expect(calls.at(-1)).toBe(
      "mkdir -p /work/sessions/session-1 && chown agent:agent /work/sessions/session-1",
    );
    await expect(link.prepareFolder("../etc")).rejects.toThrow("isn't a session ID");
  });

  test("deleting a node's sandbox deletes its microVM and secret", async () => {
    const { group, calls } = fakeGroup({ state: "Running", installed: true });

    await deleteSandbox(node, CLIENT_ID, group);

    expect(calls.slice(1)).toEqual(["delete vm-1", "delete secret agent-teams-sandbox-4f1c2d3e"]);
  });
});
