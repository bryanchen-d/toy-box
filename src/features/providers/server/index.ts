import type { Session } from "@sessions/model";
import { providerNode, type ModelInfo, type ProviderCatalog } from "@providers/model";
import { getSettings } from "@workspace/server/state/settings";
import { broadcast } from "@workspace/server/events";
import { sharedMap } from "@/shared/server/processState";
import { SessionConnectionUnavailableError, type SessionProvider } from "./provider";
import * as cli from "./cli";
import { copilotProvider } from "./copilot/provider";
import { createSandboxProvider, type SandboxRuntime } from "./copilot/sandbox";
import { codexProvider } from "./codex/provider";
import { claudeProvider } from "./claude/provider";
import { createNodeProvider, type AgentHost } from "./agentHost/provider";

export const sessionProviders: readonly SessionProvider[] = [
  copilotProvider,
  codexProvider,
  claudeProvider,
];

// Pool nodes run sessions for agents that ask for them by node; they stay out of the catalog.
const nodeProviders = sharedMap<SessionProvider>("node-session-providers");
// Each node's current link. A changed or reloaded pool replaces it, and runs follow the new one.
const nodeLinks = sharedMap<AgentHost>("node-links");

const modelsByProvider = sharedMap<Promise<ModelInfo[]>>("provider-models");
const pendingSessionsByProvider = sharedMap<Promise<Session[]>>("provider-session-discovery");

export function getSessionProvider(id: string): SessionProvider {
  const provider =
    sessionProviders.find((candidate) => candidate.id === id) ?? nodeProviders.get(id);
  if (provider) return provider;
  // A node's sessions outlive its pool listing; they can still be closed without it.
  const node = providerNode(id);
  if (node !== undefined) {
    throw new SessionConnectionUnavailableError(`No agent pool lists the node ${node}.`);
  }
  throw new Error(`Unknown session provider: ${id}.`);
}

/**
 * Runs sessions on a pool node while its pool lists it; the returned function stops that. A
 * sandbox's run in its Copilot runtime; every other node's in its agent host.
 */
export function registerNodeProvider(link: AgentHost | SandboxRuntime): () => void {
  if (isSandbox(link)) {
    const provider = createSandboxProvider(link);
    nodeProviders.set(provider.id, provider);
    return () => {
      if (nodeProviders.get(provider.id) === provider) nodeProviders.delete(provider.id);
    };
  }
  const host = link;
  const provider = createNodeProvider(host, () => nodeLinks.get(provider.id));
  nodeProviders.set(provider.id, provider);
  nodeLinks.set(provider.id, host);
  return () => {
    if (nodeProviders.get(provider.id) === provider) nodeProviders.delete(provider.id);
    if (nodeLinks.get(provider.id) === host) nodeLinks.delete(provider.id);
    void provider.stop();
  };
}

export async function getProviderCatalog(): Promise<ProviderCatalog> {
  const providers = providerInfo();
  return { providers, models: await collectAvailable(readModels, providers) };
}

function isSandbox(link: AgentHost | SandboxRuntime): link is SandboxRuntime {
  return link.node.kind === "sandbox";
}

export async function listModels(): Promise<ModelInfo[]> {
  return (await getProviderCatalog()).models;
}

export async function updateProvider(providerId: string) {
  const { id } = getSessionProvider(providerId);
  const result = await cli.updateProvider(id);
  // Refresh even when unchanged: the CLI may have been upgraded outside Agent Teams.
  modelsByProvider.delete(id);
  broadcast({ type: "providers.changed" });
  return result;
}

function readModels(provider: SessionProvider): Promise<ModelInfo[]> {
  const cached = modelsByProvider.get(provider.id);
  if (cached) return cached;

  const models = provider
    .listModels()
    .then((models) => models.map((model) => ({ ...model, providerName: provider.name })))
    .catch((error) => {
      modelsByProvider.delete(provider.id);
      throw error;
    });
  modelsByProvider.set(provider.id, models);
  return models;
}

/** Catalog IDs belong to the native providers; Sessions maps them to public IDs. */
export function listSessions(): Promise<Session[]> {
  return collectAvailable(readSessions);
}

async function readSessions(provider: SessionProvider): Promise<Session[]> {
  const pending = pendingSessionsByProvider.get(provider.id);
  if (pending) return pending;

  const sessions = provider
    .listSessions()
    .then((sessions) => sessions.map((session) => ({ ...session, provider: { id: provider.id } })))
    .finally(() => {
      if (pendingSessionsByProvider.get(provider.id) === sessions) {
        pendingSessionsByProvider.delete(provider.id);
      }
    });
  pendingSessionsByProvider.set(provider.id, sessions);
  return sessions;
}

export async function stopProviders(): Promise<void> {
  modelsByProvider.clear();
  pendingSessionsByProvider.clear();
  await Promise.allSettled(sessionProviders.map((provider) => provider.stop()));
}

async function collectAvailable<T>(
  read: (provider: SessionProvider) => Promise<T[]>,
  catalog = providerInfo(),
): Promise<T[]> {
  const { disabledProviders } = await getSettings();
  const providers = catalog
    .filter((provider) => provider.installed && !disabledProviders.includes(provider.id))
    .map((provider) => getSessionProvider(provider.id));
  const results = await Promise.allSettled(providers.map(read));
  const values: T[] = [];
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") {
      values.push(...result.value);
    } else console.error(`Unable to discover ${providers[index]!.name}:`, result.reason);
  }
  return values;
}

function providerInfo() {
  return sessionProviders.map((provider) => ({
    id: provider.id,
    name: provider.name,
    installed: cli.isInstalled(provider.id),
  }));
}
