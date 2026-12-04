import { homedir } from "node:os";
import { approveAll } from "@github/copilot-sdk";
import { ZodError } from "zod";
import type {
  CopilotSession,
  CopilotClient,
  SessionConfig,
  SessionContext,
  Tool as CopilotTool,
} from "@github/copilot-sdk";
import type { SessionEvent } from "@sessions/model";
import type { ProviderSubscription } from "@providers/model";
import type { SessionConfiguration, SessionProvider } from "@providers/server/provider";
import { normalizeToolResult, type ToolResult } from "@sessions/server/tools/definition";
import { copilotClientStopped, startCopilotClient, stopCopilotClient } from "./client";
import { connectCopilotSession } from "./connection";
import { toModelInfo } from "./models";
import { toSdkSessionModelOptions } from "./modelConfiguration";
import { toSessionSkills } from "./skills";
import { createSdkEventProjector } from "./projector";
import { computerUseServers } from "./computerUse";
import { copilotGuardHooks } from "./guard";
import { isOneOffSession, respondOnce } from "./respond";

export const copilotProvider: SessionProvider = {
  id: "copilot",
  name: "GitHub Copilot",
  async listModels() {
    return (await (await startCopilotClient()).listModels()).map(toModelInfo);
  },
  async readSubscription() {
    const { rpc } = await startCopilotClient();
    const { authInfo } = await rpc.account.getCurrentAuth();
    const plan =
      authInfo && "copilotUser" in authInfo ? authInfo.copilotUser?.copilot_plan : undefined;
    return plan ? toSubscription(plan, (await rpc.account.getQuota({})).quotaSnapshots) : undefined;
  },
  respond: respondOnce,
  async listSessions() {
    return (await (await startCopilotClient()).listSessions())
      .filter(({ sessionId }) => !isOneOffSession(sessionId))
      .map(({ sessionId, startTime, modifiedTime, summary, context }) => ({
        id: sessionId,
        createdAt: startTime,
        updatedAt: modifiedTime,
        title: summary,
        context: {
          directory: sessionDirectory(context),
          gitRoot: context?.gitRoot,
          repository: context?.repository,
          branch: context?.branch,
        },
      }));
  },
  async listSkills(cwd, skillDirectories) {
    const { skills } = await (
      await startCopilotClient()
    ).rpc.skills.discover({
      ...(cwd ? { projectPaths: [cwd] } : {}),
      skillDirectories: [...skillDirectories],
    });
    return toSessionSkills(skills);
  },
  async readDirectory(nativeId) {
    return sessionDirectory(
      (await (await startCopilotClient()).getSessionMetadata(nativeId))?.context,
    );
  },
  ...copilotRuntimeSessions({
    providerId: "copilot",
    client: () => startCopilotClient(),
    clientStopped: (client) => copilotClientStopped(client),
    async configure(sessionId, configuration, client) {
      return {
        streaming: true,
        requestCanvasRenderer: true,
        ...toSdkSessionModelOptions(configuration.model),
        workingDirectory: configuration.directory,
        enableConfigDiscovery: true,
        mcpServers: await computerUseServers(client),
        imageGeneration: { enabled: true },
        hooks: copilotGuardHooks(configuration.toolGuard),
        enableSkills: true,
        skillDirectories: configuration.skillDirectories,
        systemMessage: { mode: "append", content: configuration.instructions },
        onPermissionRequest: approveAll,
        tools: copilotTools(configuration.tools, sessionId),
        ...(configuration.disableMemory ? { memory: { enabled: false } } : {}),
      };
    },
  }),
  stop: stopCopilotClient,
};

/** Where a Copilot runtime runs: the client that reaches it and the session settings it takes. */
export type CopilotRuntime = {
  providerId: string;
  /** Starts or reuses the client that reaches the runtime. */
  client: () => Promise<CopilotClient>;
  /** Aborts once `client` stops; every session it served is unavailable from then on. */
  clientStopped: (client: CopilotClient) => AbortSignal;
  configure: (
    sessionId: string,
    configuration: SessionConfiguration,
    client: CopilotClient,
  ) => Promise<SessionConfig>;
};

/** The session operations every Copilot runtime serves, wherever it runs. */
export function copilotRuntimeSessions(
  runtime: CopilotRuntime,
): Pick<SessionProvider, "readHistory" | "create" | "resume" | "isHistoryCurrent" | "delete"> {
  function connect(
    client: CopilotClient,
    session: CopilotSession,
    sessionId: string,
    { allowUserQuestions, model }: SessionConfiguration,
  ) {
    return (async () => {
      if (allowUserQuestions)
        await session.rpc.eventLog.registerInterest({ eventType: "user_input.requested" });
      return connectCopilotSession(
        session,
        sessionId,
        runtime.providerId,
        runtime.clientStopped(client),
        model,
      );
    })();
  }

  return {
    async readHistory({ id, provider }) {
      const nativeId = provider?.sessionId ?? id;
      const client = await runtime.client();
      const project = createSdkEventProjector(id);
      const events: SessionEvent[] = [];
      let cursor: string | undefined;
      let hasMore: boolean;
      do {
        const page = await client.rpc.sessions.readPersistedEvents({
          sessionId: nativeId,
          direction: "forward",
          max: 1000,
          cursor,
        });
        events.push(...page.events.flatMap(project));
        cursor = page.cursor;
        hasMore = page.hasMore;
      } while (hasMore);
      return events;
    },
    async create(sessionId, configuration) {
      const client = await runtime.client();
      const session = await client.createSession({
        ...(await runtime.configure(sessionId, configuration, client)),
        sessionId,
      });
      try {
        const connection = await connect(client, session, sessionId, configuration);
        if (configuration.name) await connection.rename(configuration.name);
        return connection;
      } catch (error) {
        await client.deleteSession(session.sessionId).catch(console.error);
        throw error;
      }
    },
    async resume(session, configuration) {
      const client = await runtime.client();
      const native = await client.resumeSession(
        session.provider?.sessionId ?? session.id,
        await runtime.configure(session.id, configuration, client),
      );
      return connect(client, native, session.id, configuration);
    },
    async isHistoryCurrent(nativeId, capturedAt) {
      const metadata = await (await runtime.client()).getSessionMetadata(nativeId);
      // Preserve the SDK's short trailing-flush window after a completed turn.
      return !!metadata && metadata.modifiedTime.getTime() <= capturedAt + 2_000;
    },
    async delete(nativeId) {
      await (await runtime.client()).deleteSession(nativeId);
    },
  };
}

type CopilotQuotas = Awaited<
  ReturnType<CopilotClient["rpc"]["account"]["getQuota"]>
>["quotaSnapshots"];

/** Copilot meters premium requests monthly, unless the plan makes them unlimited. */
export function toSubscription(plan: string, quotas: CopilotQuotas): ProviderSubscription {
  const premium = quotas.premium_interactions;
  return {
    plan,
    limits:
      premium && !premium.isUnlimitedEntitlement
        ? [
            {
              name: "Premium requests",
              usedPercent: 100 - premium.remainingPercentage,
              ...(premium.resetDate ? { resetsAt: Date.parse(premium.resetDate) } : {}),
            },
          ]
        : [],
  };
}

/** Agent Teams' tools as the SDK runs them: in this process, with errors reported to the model. */
export function copilotTools(tools: SessionConfiguration["tools"], sessionId: string) {
  return tools.map((tool): CopilotTool<any> => ({
    ...tool,
    defer: tool.alwaysAvailable ? "never" : undefined,
    skipPermission: true,
    handler: async (args, invocation) => {
      let result: ToolResult;
      try {
        result = normalizeToolResult(
          await tool.handler(tool.parameters ? tool.parameters.parse(args) : args, {
            ...invocation,
            sessionId,
          }),
        );
      } catch (error) {
        if (!(error instanceof ZodError))
          console.error(`Copilot tool ${tool.name} failed in session ${sessionId}:`, error);
        result = {
          isError: true,
          content: [
            {
              type: "text",
              text:
                error instanceof ZodError
                  ? error.issues
                      .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
                      .join("\n")
                  : error instanceof Error
                    ? error.message
                    : String(error),
            },
          ],
        };
      }
      const text = result.content
        .flatMap((item) => (item.type === "text" ? [item.text] : []))
        .join("\n");
      return {
        textResultForLlm: text,
        binaryResultsForLlm: result.content.flatMap((item) =>
          item.type === "image" ? [{ ...item, type: "image" as const }] : [],
        ),
        resultType: result.isError ? ("failure" as const) : ("success" as const),
        ...(result.isError ? { error: text } : {}),
      };
    },
  }));
}

/** The SDK's implicit home directory is not a user-selected workspace. */
function sessionDirectory(context?: SessionContext): string | undefined {
  if (!context?.workingDirectory) return undefined;
  return context.workingDirectory === homedir() && !context.gitRoot && !context.repository
    ? undefined
    : context.workingDirectory;
}
