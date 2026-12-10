// An ASG node's live link. It owns the node's microVM in the owner's Azure sandbox group: found
// by its labels, so a restart reuses it with the sessions it holds, or created with its tools
// installed behind the setup egress. Each connection stores the owner's GitHub token and its grants'
// tokens as the group secret the egress rules add, renewing them while it holds, locks the microVM down to the node's egress, starts the Copilot
// runtime as an unprivileged user unless it runs, and reaches it with the Copilot SDK through the
// data plane's port forward. ReconnectingLink reconnects it when it drops.

import { randomBytes } from "node:crypto";
import net from "node:net";
import { CopilotClient, RuntimeConnection } from "@github/copilot-sdk";
import { sharedMap } from "@/shared/server/processState";
import { ASG_SIZES, type AsgNode, type ConnectorStatus } from "../../model";
import { GRANT_TOKEN_RENEWAL_MS, grantTokens } from "./grantTokens";
import { LINK_TIMING, ReconnectingLink, sleep } from "./reconnecting";
import { MODEL_PLACEHOLDER, sandboxEgress, secretValues } from "./sandboxEgress";
import { azureSandboxGroup, type SandboxGroup } from "./sandboxGroup";

const RUNTIME_PORT = 4700;
/** Readable only by root, which runs the link's commands, never by the runtime's user. */
const RUNTIME_TOKEN_FILE = "/work/.runtime-token";
const SESSIONS_FOLDER = "/work/sessions";
const NODE_VERSION = "v24.23.0";
const NODE_SHA256 = "2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369";
/** The runtime the Copilot SDK in this build speaks to. */
const COPILOT_CLI_VERSION = "1.0.112";
/** The model a session gets unless it names another the runtime offers. */
const DEFAULT_MODEL = "gpt-5.6-sol";
const START_TIMEOUT_MS = 180_000;

/**
 * Each node's microVM work in turn, through starting its runtime. A dev reload replaces a link
 * without waiting for the old one, which may still be creating the microVM or starting its
 * runtime; two that each found none would create two, or start two runtimes, where the one that
 * can't take the port leaves its token in the file and every later connection is refused.
 */
const provisioning = sharedMap<Promise<unknown>>("sandbox-provisioning");

/**
 * Where the runtime sends model calls, a placeholder the egress proxy rewrites to Copilot, and
 * the key it sends, which the proxy replaces. Sessions take the same settings.
 */
export const SANDBOX_MODEL_PROVIDER = {
  type: "openai",
  wireApi: "responses",
  baseUrl: `https://${MODEL_PLACEHOLDER}`,
  apiKey: "not-a-key",
} as const;

export type SandboxLinkDependencies = {
  /** Identifies this installation, whose microVMs carry it as a label. */
  clientId: string;
  group?: (group: AsgNode["group"]) => SandboxGroup;
  githubToken: () => Promise<string>;
  /** Mints the tokens the node's grants need, by secret key; the owner's own sign-ins unless a test stands in. */
  grantTokens?: (node: AsgNode) => Promise<Record<string, string>>;
  /** Starts an SDK client for the runtime that listens at this loopback port. */
  connectRuntime?: (port: number, connectionToken: string) => Promise<CopilotClient>;
  onChange: () => void;
  now?: () => Date;
  timing?: Partial<typeof DEFAULT_TIMING>;
};

const DEFAULT_TIMING = {
  pingIntervalMs: 30_000,
  tokenRenewalMs: GRANT_TOKEN_RENEWAL_MS,
  ...LINK_TIMING,
};

export class SandboxLink {
  readonly node: AsgNode;
  readonly modelProvider = SANDBOX_MODEL_PROVIDER;
  readonly #deps: SandboxLinkDependencies;
  readonly #timing: typeof DEFAULT_TIMING;
  readonly #group: SandboxGroup;
  readonly #link: ReconnectingLink<CopilotClient>;
  readonly #lifetimes = new WeakMap<CopilotClient, AbortSignal>();
  #sandboxId: string | undefined;

  constructor(node: AsgNode, dependencies: SandboxLinkDependencies) {
    this.node = node;
    this.#deps = dependencies;
    this.#timing = { ...DEFAULT_TIMING, ...dependencies.timing };
    this.#group = (dependencies.group ?? azureSandboxGroup)(node.group);
    this.#link = new ReconnectingLink((signal, connected) => this.#connect(signal, connected), {
      onChange: dependencies.onChange,
      now: dependencies.now,
      timing: this.#timing,
    });
  }

  get status(): ConnectorStatus {
    return this.#link.status;
  }

  /** The runtime's client, or undefined while the sandbox is out of reach. */
  get client(): CopilotClient | undefined {
    return this.#link.client;
  }

  whenConnected(signal?: AbortSignal): Promise<CopilotClient | undefined> {
    return this.#link.whenConnected(signal);
  }

  /** Aborts once `client` stops serving, so its sessions resume through the next one. */
  stopped(client: CopilotClient): AbortSignal {
    return this.#lifetimes.get(client) ?? AbortSignal.abort();
  }

  /** A folder of the session's own in the microVM, which the runtime's user owns. */
  async prepareFolder(sessionId: string): Promise<string> {
    if (!/^[\w-]+$/.test(sessionId)) throw new Error(`${sessionId} isn't a session ID.`);
    if (!this.#sandboxId) throw new Error(`The sandbox ${this.node.name} is out of reach.`);
    const folder = `${SESSIONS_FOLDER}/${sessionId}`;
    await this.#run(this.#sandboxId, `mkdir -p ${folder} && chown agent:agent ${folder}`);
    return folder;
  }

  start(): void {
    this.#link.start();
  }

  stop(): Promise<void> {
    return this.#link.stop((client) => client.stop());
  }

  /** Holds one connection to the runtime until it fails or the link stops. */
  async #connect(signal: AbortSignal, connected: (client: CopilotClient) => void): Promise<void> {
    const secretId = sandboxSecretId(this.node, this.#deps.clientId);
    const storeTokens = async () =>
      this.#group.setSecret(secretId, {
        ...secretValues(await this.#deps.githubToken()),
        ...(await (this.#deps.grantTokens ?? grantTokens)(this.node)),
      });
    await storeTokens();
    let tokensStoredAt = Date.now();
    const { id, connectionToken } = await inTurn(this.node, this.#deps.clientId, async () => {
      const id = await this.#sandbox(secretId);
      await this.#group.setEgress(id, sandboxEgress(this.node, secretId, "run"));
      return { id, connectionToken: await this.#runtime(id) };
    });
    const tunnel = await openTunnel(this.#group, id, RUNTIME_PORT);
    const lifetime = new AbortController();
    let client: CopilotClient | undefined;
    try {
      client = await (this.#deps.connectRuntime ?? connectRuntime)(tunnel.port, connectionToken);
      this.#lifetimes.set(client, lifetime.signal);
      if (signal.aborted) return;
      connected(client);
      for (;;) {
        await sleep(this.#timing.pingIntervalMs, signal);
        if (signal.aborted) return;
        // A dropped tunnel or runtime rejects the ping, and the sandbox reconnects.
        await client.ping();
        // A renewal that fails reconnects the sandbox, which stores them again.
        if (Date.now() - tokensStoredAt >= this.#timing.tokenRenewalMs) {
          await storeTokens();
          tokensStoredAt = Date.now();
        }
      }
    } finally {
      lifetime.abort();
      await client?.stop().catch(() => {});
      tunnel.close();
    }
  }

  /** The node's microVM, running, with its tools installed. */
  async #sandbox(secretId: string): Promise<string> {
    const labels = sandboxLabels(this.node, this.#deps.clientId);
    const found = await this.#group.find(labels);
    const id =
      found?.id ??
      (await this.#group.create(
        labels,
        sandboxEgress(this.node, secretId, "setup"),
        ASG_SIZES[this.node.size],
      ));
    if (found && (found.state === "Stopped" || found.state === "Idle"))
      await this.#group.resume(id);
    await this.#running(id);
    this.#sandboxId = id;
    // A microVM whose setup didn't finish installs its tools again, behind the setup egress.
    const ready = await this.#group.exec(id, "command -v copilot && id agent");
    if (ready.exitCode !== 0) {
      if (found) await this.#group.setEgress(id, sandboxEgress(this.node, secretId, "setup"));
      await this.#run(id, setupScript(), "The sandbox's tools didn't install");
    }
    return id;
  }

  async #running(id: string): Promise<void> {
    const deadline = Date.now() + START_TIMEOUT_MS;
    for (let state = await this.#group.state(id); state !== "Running";) {
      if (Date.now() > deadline) throw new Error(`The sandbox didn't start (it is ${state}).`);
      await Bun.sleep(2_000);
      state = await this.#group.state(id);
    }
  }

  /** Starts the runtime as `agent` unless it runs, and returns the token it was started with. */
  async #runtime(id: string): Promise<string> {
    const running = await this.#group.exec(id, `${listening()} && cat ${RUNTIME_TOKEN_FILE}`);
    const existing = running.exitCode === 0 ? running.stdout.trim().split("\n").at(-1) : undefined;
    if (existing && /^[0-9a-f]{64}$/.test(existing)) return existing;
    const token = randomBytes(32).toString("hex");
    await this.#group.writeFile(id, RUNTIME_TOKEN_FILE, token, 0o400);
    await this.#group.writeFile(id, "/work/.runtime.sh", runtimeScript(token), 0o500);
    await this.#run(id, "cd /work && nohup setsid sh /work/.runtime.sh > /dev/null 2>&1 &");
    await this.#run(
      id,
      `for i in $(seq 1 60); do ${listening()} && exit 0; sleep 1; done; tail -c 600 /work/logs/runtime.out; exit 1`,
      "The sandbox's Copilot runtime didn't start",
    );
    return token;
  }

  async #run(
    id: string,
    command: string,
    failure = "A command in the sandbox failed",
  ): Promise<void> {
    const { exitCode, stdout } = await this.#group.exec(id, command);
    if (exitCode !== 0) throw new Error(`${failure}: ${stdout.trim().slice(-400)}`);
  }
}

/** Deletes a node's microVM and its secret, once its connector no longer offers it. */
export function deleteSandbox(
  node: AsgNode,
  clientId: string,
  group: SandboxGroup = azureSandboxGroup(node.group),
): Promise<void> {
  return inTurn(node, clientId, async () => {
    const found = await group.find(sandboxLabels(node, clientId));
    if (found) await group.delete(found.id);
    await group.deleteSecret(sandboxSecretId(node, clientId)).catch(() => {});
  });
}

/** Runs `work` once the node's earlier microVM work has settled. */
function inTurn<T>(node: AsgNode, clientId: string, work: () => Promise<T>): Promise<T> {
  const key = JSON.stringify([node.group, sandboxLabels(node, clientId)]);
  const next = (provisioning.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
  provisioning.set(key, next);
  void next
    .catch(() => {})
    .finally(() => {
      if (provisioning.get(key) === next) provisioning.delete(key);
    });
  return next;
}

/** The labels that find a node's microVM: never secret, since anyone who can list them sees them. */
function sandboxLabels(node: AsgNode, clientId: string): Record<string, string> {
  // Its size is fixed when it is created, so another size is another microVM.
  return {
    app: "agent-teams",
    client: labelValue(clientId),
    node: labelValue(node.name),
    size: node.size,
  };
}

function sandboxSecretId(node: AsgNode, clientId: string): string {
  return `agent-teams-${labelValue(node.name)}-${labelValue(clientId).slice(0, 8)}`;
}

function labelValue(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9.-]+/g, "-")
      .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
      .slice(0, 63) || "node"
  );
}

/** Succeeds while something listens on the runtime's port; `ss` may not be installed. */
function listening(): string {
  const port = RUNTIME_PORT.toString(16).toUpperCase().padStart(4, "0");
  return `awk 'FNR>1 && $4=="0A" {print $2}' /proc/net/tcp /proc/net/tcp6 2>/dev/null | grep -qi ':${port}$'`;
}

/** Installs git, Node.js, and the Copilot CLI as root, while only the setup hosts are reachable. */
function setupScript(): string {
  return [
    "set -e",
    'for f in /etc/apt/sources.list /etc/apt/sources.list.d/*.sources /etc/apt/sources.list.d/*.list; do if [ -f "$f" ]; then sed -i "s|http://|https://|g" "$f"; fi; done',
    "export DEBIAN_FRONTEND=noninteractive",
    "{ timeout 240 apt-get -o Acquire::Retries=3 update -qq && timeout 240 apt-get install -y -qq --no-install-recommends git ca-certificates curl; } > /tmp/apt.log 2>&1 || { tail -n 20 /tmp/apt.log; exit 1; }",
    `f="node-${NODE_VERSION}-linux-x64.tar.xz"`,
    `curl -fsSL --max-time 180 "https://nodejs.org/dist/${NODE_VERSION}/$f" -o "/tmp/$f"`,
    `echo "${NODE_SHA256}  /tmp/$f" | sha256sum -c -`,
    'rm -rf /opt/node && mkdir -p /opt/node && tar -xJf "/tmp/$f" -C /opt/node --strip-components=1 --no-same-owner && rm -f "/tmp/$f"',
    "ln -sf /opt/node/bin/node /usr/local/bin/node && ln -sf /opt/node/bin/npm /usr/local/bin/npm",
    `PATH=/opt/node/bin:$PATH timeout 300 npm install -g --no-audit --no-fund --ignore-scripts @github/copilot@${COPILOT_CLI_VERSION} > /tmp/copilot-install.log 2>&1 || { tail -n 20 /tmp/copilot-install.log; exit 1; }`,
    "ln -sf /opt/node/bin/copilot /usr/local/bin/copilot",
    "id agent > /dev/null 2>&1 || useradd --create-home --shell /bin/bash agent",
    `mkdir -p ${SESSIONS_FOLDER} /work/logs && chown agent:agent ${SESSIONS_FOLDER} /work/logs`,
  ].join("\n");
}

/** Runs the runtime as `agent`, which can't read its token file, with the placeholder provider. */
function runtimeScript(connectionToken: string): string {
  const environment = {
    HOME: "/home/agent",
    COPILOT_PROVIDER_BASE_URL: SANDBOX_MODEL_PROVIDER.baseUrl,
    COPILOT_PROVIDER_TYPE: SANDBOX_MODEL_PROVIDER.type,
    COPILOT_PROVIDER_WIRE_API: SANDBOX_MODEL_PROVIDER.wireApi,
    COPILOT_PROVIDER_API_KEY: SANDBOX_MODEL_PROVIDER.apiKey,
    COPILOT_MODEL: DEFAULT_MODEL,
    // Keeps the CLI from calling GitHub for sign-in, telemetry, or updates.
    COPILOT_OFFLINE: "true",
    COPILOT_CONNECTION_TOKEN: connectionToken,
  };
  const assignments = Object.entries(environment).map(([name, value]) => `${name}='${value}'`);
  return [
    "#!/bin/sh",
    // runuser without -l keeps the microVM's environment, including the egress proxy's certificate.
    `exec runuser -u agent -- env ${assignments.join(" ")} copilot --headless --no-auto-update --no-auto-login --port ${RUNTIME_PORT} --log-dir /work/logs > /work/logs/runtime.out 2>&1`,
  ].join("\n");
}

async function connectRuntime(port: number, connectionToken: string): Promise<CopilotClient> {
  const client = new CopilotClient({
    connection: RuntimeConnection.forUri(`127.0.0.1:${port}`, { connectionToken }),
    // Sessions releases idle connections for every provider.
    sessionIdleTimeoutSeconds: 0,
  });
  await client.start();
  return client;
}

/** A loopback listener that carries each connection into the microVM through the port forward. */
async function openTunnel(
  group: SandboxGroup,
  id: string,
  port: number,
): Promise<{ port: number; close: () => void }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.pause();
    socket.on("close", () => sockets.delete(socket));
    group.portForward(id, port).then(
      async (session) => {
        const close = () => {
          socket.destroy();
          void session.close();
        };
        socket.on("data", (data: Buffer) => {
          socket.pause();
          session.write(data).then(
            () => socket.resume(),
            () => close(),
          );
        });
        socket.on("close", close);
        socket.on("error", close);
        socket.resume();
        try {
          for await (const chunk of session.read()) {
            if (!socket.write(chunk)) await new Promise((resolve) => socket.once("drain", resolve));
          }
        } catch (error) {
          console.error(`The sandbox's port forward dropped:`, error);
        } finally {
          close();
        }
      },
      (error: unknown) => {
        console.error(`Couldn't open the sandbox's port forward:`, error);
        socket.destroy();
      },
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
