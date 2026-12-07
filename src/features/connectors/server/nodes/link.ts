// The live link of a connector that offers nodes: one connection per node, and the connector's
// status derived from them.

import { connectorNodes, type ConnectorStatus } from "../../model";
import type { ConnectorRecord } from "../database";
import { NodeLink, type NodeLinkDependencies } from "./node";
import { SandboxLink, type SandboxLinkDependencies } from "./sandbox";

export type NodesLinkDependencies = {
  openTransport: NodeLinkDependencies["openTransport"];
  /** The agent host each node's sessions live on, kept across restarts. */
  hosts: {
    read: (node: string) => Promise<string | undefined>;
    remember: (node: string, host: string) => Promise<void>;
  };
  githubToken: () => Promise<string>;
  /** Reaches an ASG; Azure's own unless a test stands one in. */
  sandboxGroup?: SandboxLinkDependencies["group"];
  /** Runs sessions on a node while its connector offers it; the returned function stops that. */
  serveNode: (node: NodeLink | SandboxLink) => () => void;
  /** The link's status changed. */
  onChange: (connectorId: string) => void;
  now?: () => Date;
  timing?: NodeLinkDependencies["timing"];
};

export class NodesLink {
  readonly #nodes: (NodeLink | SandboxLink)[];
  readonly #serveNode: NodesLinkDependencies["serveNode"];
  #stopServing: (() => void)[] = [];

  constructor(connector: ConnectorRecord, dependencies: NodesLinkDependencies) {
    this.#serveNode = dependencies.serveNode;
    const shared = {
      clientId: connector.clientId,
      githubToken: dependencies.githubToken,
      onChange: () => dependencies.onChange(connector.id),
      now: dependencies.now,
      timing: dependencies.timing,
    };
    this.#nodes = connectorNodes(connector).map((node) =>
      node.kind === "asg"
        ? new SandboxLink(node, { ...shared, group: dependencies.sandboxGroup })
        : new NodeLink(node, {
            ...shared,
            openTransport: dependencies.openTransport,
            hosts: {
              read: () => dependencies.hosts.read(node.name),
              remember: (host) => dependencies.hosts.remember(node.name, host),
            },
          }),
    );
  }

  get status(): ConnectorStatus {
    return nodesStatus(this.#nodes.map(({ node, status }) => ({ name: node.name, status })));
  }

  /** Each node's connection state, by node name. */
  get nodeStates(): Record<string, ConnectorStatus["state"]> {
    return Object.fromEntries(this.#nodes.map(({ node, status }) => [node.name, status.state]));
  }

  start(): void {
    for (const node of this.#nodes) node.start();
    this.#stopServing = this.#nodes.map((node) => this.#serveNode(node));
  }

  async stop(): Promise<void> {
    for (const stopServing of this.#stopServing) stopServing();
    await Promise.all(this.#nodes.map((node) => node.stop()));
  }

  /** No message addresses a connector that offers nodes, so it never has anything to deliver. */
  async deliver(): Promise<void> {}

  /** It answers no team, so it needs no directory. */
  async syncDirectory(): Promise<void> {}
}

/**
 * A connector is connected while any of its nodes is. Otherwise it is unreachable once every node
 * is, since the last one was lost, and its error names each node it can't reach.
 */
export function nodesStatus(nodes: { name: string; status: ConnectorStatus }[]): ConnectorStatus {
  const connected = nodes.filter(({ status }) => status.state === "connected");
  if (connected.length) {
    return { state: "connected", since: earliest(connected.map(({ status }) => status.since)) };
  }
  const errors = nodes.flatMap(({ name, status }) =>
    status.state !== "connected" && status.error ? [`${name}: ${status.error}`] : [],
  );
  return {
    state: nodes.every(({ status }) => status.state === "unreachable")
      ? "unreachable"
      : "connecting",
    since: latest(nodes.map(({ status }) => status.since)),
    ...(errors.length ? { error: errors.join("; ") } : {}),
  };
}

function earliest(times: string[]): string {
  return times.reduce((first, time) => (time < first ? time : first));
}

function latest(times: string[]): string {
  return times.reduce((last, time) => (time > last ? time : last));
}
