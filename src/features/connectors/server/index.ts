// Connector definitions, their live links, and delivery into connectors.

import { broadcast, subscribeWorkspaceEvents } from "@workspace/server/events";
import { registerNodeProvider } from "@providers/server";
import { getStateDatabase } from "@/server/database";
import { getProcessValue, sharedMap } from "@/shared/server/processState";
import {
  connectorNodes,
  type AsgNode,
  type ConnectorEntry,
  type ConnectorMessage,
  type ConnectorOptions,
} from "../model";
import { ConnectorDatabase, type ConnectorRecord } from "./database";
import { openConnectorEndpoint } from "./devtunnel";
import { ConnectorLink } from "./link";
import { NodesLink } from "./nodes/link";
import { deleteSandbox } from "./nodes/sandbox";
import { githubToken, openNodeTransport } from "./nodes/transport";

const DIRECTORY_SYNC_DELAY_MS = 2_000;

/** What the registry needs of a live link, whatever kind of connector it serves. */
type Link = Pick<ConnectorLink, "status" | "start" | "stop" | "deliver" | "syncDirectory"> &
  Partial<Pick<NodesLink, "nodeStates">>;

const links = sharedMap<Link>("connector-links");
const published = sharedMap<string>("connector-published");
const directorySync = getProcessValue("connector-directory-sync", () => ({
  timer: undefined as ReturnType<typeof setTimeout> | undefined,
}));
/** The latest startup, which owns the links; a dev reload's next server starts before the last one closes. */
const startup = getProcessValue("connector-startup", () => ({
  latest: undefined as symbol | undefined,
}));

export async function listConnectors(): Promise<ConnectorEntry[]> {
  const db = await getStateDatabase({ createIfMissing: false });
  if (!db) return [];
  const database = new ConnectorDatabase(db);
  return Promise.all((await database.list()).map((record) => entryFor(database, record)));
}

export async function createConnector(options: ConnectorOptions): Promise<ConnectorEntry> {
  const database = new ConnectorDatabase(await getStateDatabase());
  const record = await database.create(options);
  void startLink(database, record);
  return publish(database, record);
}

export async function updateConnector(
  connectorId: string,
  options: ConnectorOptions,
): Promise<ConnectorEntry> {
  const database = new ConnectorDatabase(await getStateDatabase());
  const previous = await database.get(connectorId);
  const record = await database.update(connectorId, options);
  if (!record) throw new Error("Connector not found.");
  void startLink(database, record).then(() => retireSandboxes(previous, record));
  return publish(database, record);
}

/** Removes the connector and drops its undelivered messages. */
export async function deleteConnector(connectorId: string): Promise<boolean> {
  await stopLink(connectorId);
  const database = new ConnectorDatabase(await getStateDatabase());
  const previous = await database.get(connectorId);
  const deleted = await database.delete(connectorId);
  if (deleted) {
    published.delete(connectorId);
    broadcast({ type: "connector.deleted", connectorId });
    retireSandboxes(previous);
  }
  return deleted;
}

/** Queues a message for a connector and delivers it as soon as the connector is reachable. */
export async function sendToConnector(
  connectorId: string,
  message: ConnectorMessage,
): Promise<void> {
  await new ConnectorDatabase(await getStateDatabase()).enqueue(connectorId, message);
  const link = links.get(connectorId);
  if (link) void link.deliver();
  else void publishConnector(connectorId);
}

/** Connects every connector for this server's lifetime. */
export async function startConnectors(): Promise<VoidFunction> {
  const run = Symbol("connector startup");
  startup.latest = run;
  const unsubscribe = subscribeWorkspaceEvents((event) => {
    if (event.type === "team.upserted" || event.type === "team.deleted") scheduleDirectorySync();
  });
  // A fresh install has no connectors until one is added, which starts its own link.
  const db = await getStateDatabase({ createIfMissing: false });
  if (db) {
    const database = new ConnectorDatabase(db);
    // A dev reload reruns startup over the same registry, so each link replaces the last one.
    for (const record of await database.list()) void startLink(database, record);
  }
  return () => {
    unsubscribe();
    // A server closing after the next one started leaves the links to it.
    if (startup.latest !== run) return;
    clearTimeout(directorySync.timer);
    void Promise.all([...links.keys()].map(stopLink));
  };
}

/** Starts the connector's link in place of its last one, and settles once that one stops. */
function startLink(database: ConnectorDatabase, record: ConnectorRecord): Promise<void> {
  const onChange = (connectorId: string) => void publishConnector(connectorId);
  const link: Link =
    record.kind !== "service"
      ? new NodesLink(record, {
          openTransport: openNodeTransport,
          hosts: {
            read: (node) => database.nodeHost(record.id, node),
            remember: (node, host) => database.setNodeHost(record.id, node, host),
          },
          githubToken,
          serveNode: registerNodeProvider,
          onChange,
        })
      : new ConnectorLink(record, {
          database,
          openEndpoint: openConnectorEndpoint,
          applyEvent: async (connector, event) =>
            (await import("@teams/server/connectors")).applyConnectorEvent(connector, event),
          noteUndelivered: async (connector, message, reason) =>
            (await import("@teams/server/connectors")).noteUndeliveredConnectorMessage(
              connector,
              message,
              reason,
            ),
          noteUnreachable: async (connector, message, since) =>
            (await import("@teams/server/connectors")).noteUnreachableConnectorMessage(
              connector,
              message,
              since,
            ),
          readDirectory: async () =>
            (await import("@teams/server/connectors")).listConnectorDirectory(),
          onChange,
        });
  // Replacing is one synchronous step, so overlapping startups can't orphan a link, and the new
  // one starts without waiting for the old one to stop.
  const replaced = links.get(record.id);
  links.set(record.id, link);
  link.start();
  return replaced?.stop() ?? Promise.resolve();
}

/**
 * Deletes the microVMs of the ASG nodes a connector no longer offers, which nothing else would:
 * one renamed, moved to another group, or resized, or a deleted connector's.
 */
function retireSandboxes(previous: ConnectorRecord | null, next?: ConnectorRecord): void {
  if (!previous) return;
  const asgs = (record: ConnectorRecord) =>
    connectorNodes(record).filter((node): node is AsgNode => node.kind === "asg");
  const place = (node: AsgNode) => JSON.stringify([node.name, node.group, node.size]);
  const kept = new Set((next ? asgs(next) : []).map(place));
  for (const node of asgs(previous)) {
    if (kept.has(place(node))) continue;
    deleteSandbox(node, previous.clientId).catch((error) =>
      console.error(`Couldn't delete the sandbox of ${node.name}:`, error),
    );
  }
}

async function stopLink(connectorId: string): Promise<void> {
  const link = links.get(connectorId);
  links.delete(connectorId);
  await link?.stop();
}

/** Team names and purposes change often; send connectors the settled list. */
function scheduleDirectorySync(): void {
  clearTimeout(directorySync.timer);
  directorySync.timer = setTimeout(() => {
    for (const link of links.values()) void link.syncDirectory();
  }, DIRECTORY_SYNC_DELAY_MS);
  directorySync.timer.unref?.();
}

async function publishConnector(connectorId: string): Promise<void> {
  try {
    const database = new ConnectorDatabase(await getStateDatabase());
    const record = await database.get(connectorId);
    if (record) await publish(database, record);
  } catch (error) {
    console.error(`Failed to publish connector ${connectorId}:`, error);
  }
}

/** Broadcasts the connector only when what clients see of it changed. */
async function publish(database: ConnectorDatabase, record: ConnectorRecord) {
  const connector = await entryFor(database, record);
  const serialized = JSON.stringify(connector);
  if (published.get(record.id) !== serialized) {
    published.set(record.id, serialized);
    broadcast({ type: "connector.upserted", connector });
  }
  return connector;
}

async function entryFor(
  database: ConnectorDatabase,
  { clientId: _clientId, receivedThrough: _receivedThrough, ...connector }: ConnectorRecord,
): Promise<ConnectorEntry> {
  const link = links.get(connector.id);
  return {
    ...connector,
    status: link?.status ?? { state: "connecting", since: connector.updatedAt },
    ...(link?.nodeStates ? { nodeStates: link.nodeStates } : {}),
    pending: await database.countPending(connector.id),
  };
}
