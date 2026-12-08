// An ASG node as a session provider. Its sessions run in the Copilot runtime in the node's
// microVM, through the node link's client, each in a folder of its own there. Agent Teams' tools
// and the Security guard's hooks run here, in this process. The runtime's model calls go to a
// placeholder the microVM's egress proxy rewrites to Copilot, so the microVM holds no credential.

import { approveAll, type CopilotClient } from "@github/copilot-sdk";
import type { AsgNode } from "@connectors/model";
import { nodeProviderId } from "@providers/model";
import { SessionConnectionUnavailableError, type SessionProvider } from "../provider";
import { copilotGuardHooks } from "./guard";
import { toModelInfo } from "./models";
import { copilotRuntimeSessions, copilotTools } from "./provider";

/** An ASG node's link to the Copilot runtime in its microVM. */
export type SandboxRuntime = {
  readonly node: AsgNode;
  /** The runtime's client, or undefined while the sandbox is out of reach. */
  readonly client: CopilotClient | undefined;
  /** The provider settings that send the runtime's model calls through the egress proxy. */
  readonly modelProvider: { type: "openai"; wireApi: "responses"; baseUrl: string; apiKey: string };
  /** Aborts once `client` stops serving, so its sessions resume through the next one. */
  stopped(client: CopilotClient): AbortSignal;
  /** A folder of the session's own in the microVM. */
  prepareFolder(sessionId: string): Promise<string>;
};

export function createSandboxProvider(runtime: SandboxRuntime): SessionProvider {
  const id = nodeProviderId(runtime.node.name);
  async function client(): Promise<CopilotClient> {
    if (!runtime.client) {
      throw new SessionConnectionUnavailableError(
        `The sandbox ${runtime.node.name} is out of reach.`,
      );
    }
    return runtime.client;
  }
  const models = async () => (await client()).listModels().catch(() => []);

  return {
    id,
    name: runtime.node.name,
    async listModels() {
      return (await models()).map((model) => ({ ...toModelInfo(model), provider: id }));
    },
    async readSubscription() {
      return undefined;
    },
    async listSessions() {
      return [];
    },
    async listSkills() {
      return [];
    },
    async readDirectory() {
      return undefined;
    },
    ...copilotRuntimeSessions({
      providerId: id,
      client,
      clientStopped: (served) => runtime.stopped(served),
      async configure(sessionId, configuration) {
        // A model the runtime doesn't offer, such as "auto", leaves the runtime's own.
        const offered = (await models()).some(({ id }) => id === configuration.model?.name);
        return {
          streaming: true,
          ...(offered
            ? {
                model: configuration.model!.name,
                ...(configuration.model?.reasoningEffort
                  ? { reasoningEffort: configuration.model.reasoningEffort }
                  : {}),
              }
            : {}),
          provider: { ...runtime.modelProvider },
          workingDirectory: await runtime.prepareFolder(sessionId),
          hooks: copilotGuardHooks(configuration.toolGuard),
          systemMessage: { mode: "append", content: configuration.instructions },
          onPermissionRequest: approveAll,
          tools: copilotTools(configuration.tools, sessionId),
          // Copilot's own memory, skills, and images call GitHub, which the microVM can't reach.
          memory: { enabled: false },
          enableSkills: false,
          imageGeneration: { enabled: false },
          // Its MCP grants, whose tokens the egress proxy adds, so their configs hold none.
          mcpServers: Object.fromEntries(
            runtime.node.grants.flatMap((grant) =>
              grant.kind === "mcp"
                ? [[grant.name, { type: "http" as const, url: grant.url, tools: ["*"] }]]
                : [],
            ),
          ),
        };
      },
    }),
    async stop() {},
  };
}
