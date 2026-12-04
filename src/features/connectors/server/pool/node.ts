// One node's live connection to its agent host. It returns to the host the node's sessions live
// on, signs the host's agents in with the owner's GitHub token, and proves the connection alive
// with pings; ReconnectingLink reconnects it when it drops. The pool runs remote sessions through
// its client while it is connected.

import { SUPPORTED_PROTOCOL_VERSIONS, type RootState } from "@microsoft/agent-host-protocol";
import { AhpClient, type AhpTransport } from "@microsoft/agent-host-protocol/client";
import type { ConnectorStatus, PoolNode } from "../../model";
import { LINK_TIMING, ReconnectingLink, sleep } from "./reconnecting";

export const ROOT_CHANNEL = "ahp-root://";

/** A node whose agent host Agent Teams speaks the Agent Host Protocol to. */
type AgentHostNode = Exclude<PoolNode, { kind: "sandbox" }>;

export type NodeLinkDependencies = {
  /** Identifies this installation to the host, which keeps a client's tools across reconnects. */
  clientId: string;
  /** Opens a transport to the node's agent host, returning to `host` while it is live. */
  openTransport: (
    node: AgentHostNode,
    host: string | undefined,
  ) => Promise<{ transport: AhpTransport; host: string }>;
  /** The agent host the node's sessions live on, kept across restarts. */
  hosts: { read: () => Promise<string | undefined>; remember: (host: string) => Promise<void> };
  githubToken: () => Promise<string>;
  onChange: () => void;
  now?: () => Date;
  timing?: Partial<typeof DEFAULT_TIMING>;
};

const DEFAULT_TIMING = { pingIntervalMs: 30_000, requestTimeoutMs: 60_000, ...LINK_TIMING };

export class NodeLink {
  readonly node: AgentHostNode;
  readonly #deps: NodeLinkDependencies;
  readonly #timing: typeof DEFAULT_TIMING;
  readonly #link: ReconnectingLink<AhpClient>;
  #agents: RootState["agents"] = [];
  #host: string | undefined;

  constructor(node: AgentHostNode, dependencies: NodeLinkDependencies) {
    this.node = node;
    this.#deps = dependencies;
    this.#timing = { ...DEFAULT_TIMING, ...dependencies.timing };
    this.#link = new ReconnectingLink((signal, connected) => this.#connect(signal, connected), {
      onChange: dependencies.onChange,
      now: dependencies.now,
      timing: this.#timing,
    });
  }

  get status(): ConnectorStatus {
    return this.#link.status;
  }

  /** The connected host's client, or undefined while the node is out of reach. */
  get client(): AhpClient | undefined {
    return this.#link.client;
  }

  /** Identifies this installation to the host, which keeps a client's tools across reconnects. */
  get clientId(): string {
    return this.#deps.clientId;
  }

  /** The host's agents and their models, as of the last connection. */
  get agents(): RootState["agents"] {
    return this.#agents;
  }

  /**
   * The connected client, once the node is connected; undefined once it is unreachable or the
   * link stops, or when `signal` aborts first.
   */
  whenConnected(signal?: AbortSignal): Promise<AhpClient | undefined> {
    return this.#link.whenConnected(signal);
  }

  /** Calls `listener` with the client each time the node connects, until it unsubscribes. */
  onConnected(listener: (client: AhpClient) => void): () => void {
    return this.#link.onConnected(listener);
  }

  start(): void {
    this.#link.start();
  }

  stop(): Promise<void> {
    return this.#link.stop((client) => client.shutdown());
  }

  /** Holds one connection until it fails or the link stops. */
  async #connect(signal: AbortSignal, connected: (client: AhpClient) => void): Promise<void> {
    this.#host ??= await this.#deps.hosts.read();
    const { transport, host } = await this.#deps.openTransport(this.node, this.#host);
    if (host !== this.#host) {
      this.#host = host;
      await this.#deps.hosts
        .remember(host)
        .catch((error) => console.error(`Couldn't record ${this.node.name}'s agent host:`, error));
    }
    const client = new AhpClient(transport, {
      requestTimeoutMs: this.#timing.requestTimeoutMs,
    });
    client.connect();
    try {
      const { snapshots } = await client.initialize({
        clientId: this.#deps.clientId,
        protocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
        initialSubscriptions: [ROOT_CHANNEL],
      });
      const root = snapshots.find(({ resource }) => resource === ROOT_CHANNEL)?.state as
        | RootState
        | undefined;
      await this.#signIn(client, root);
      if (signal.aborted) return;
      this.#agents = root?.agents ?? [];
      connected(client);
      for (;;) {
        await sleep(this.#timing.pingIntervalMs, signal);
        if (signal.aborted) return;
        // A dropped connection rejects the ping, and the node reconnects.
        await client.ping();
      }
    } finally {
      await client.shutdown().catch(() => {});
    }
  }

  /** Copilot on the host runs as the owner, signed in with their GitHub token. */
  async #signIn(client: AhpClient, root: RootState | undefined): Promise<void> {
    const resources = new Set(
      (root?.agents ?? []).flatMap((agent) =>
        (agent.protectedResources ?? []).map(({ resource }) => resource).filter(isGitHub),
      ),
    );
    if (resources.size === 0) return;
    const token = await this.#deps.githubToken();
    for (const resource of resources) {
      await client.request("authenticate", { channel: ROOT_CHANNEL, resource, token });
    }
  }
}

function isGitHub(resource: string): boolean {
  try {
    const { hostname } = new URL(resource);
    return hostname === "github.com" || hostname.endsWith(".github.com");
  } catch {
    return false;
  }
}
