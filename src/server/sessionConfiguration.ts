// Application composition for SDK session configuration. Features own their
// model-facing instructions and tools. This module declares which ones each
// Session type receives and resolves owner-specific Worker configuration.

import { appLifecycleTools, artifactAppTools, createAppStateTools } from "@apps/server/tools";
import { AUTOMATION_SESSION_INSTRUCTIONS, automationTools } from "@automations/server/tools";
import { TEAM_REFERENCE_INSTRUCTIONS, teamTools, createTeamMembersTool } from "@teams/server/tools";
import { editorTools, fileTools } from "@files/server/tools";
import { INBOX_SESSION_INSTRUCTIONS, inboxTools } from "@inbox/server/tools";
import { listModels } from "@providers/server";
import type { ModelConfiguration } from "@providers/model";
import type { SessionType } from "@sessions/model";
import { SESSION_HISTORY_DISCOVERY_INSTRUCTIONS } from "@sessions/server/instructions";
import { readSession } from "@sessions/server/state/sessions";
import {
  coordinationTools,
  HYPER_SESSION_INSTRUCTIONS,
  hyperLifecycleTools,
  lifecycleTools,
  modelTools,
  sessionHistoryTools,
  sessionLayoutTools,
  sessionTitleTools,
  STANDARD_SESSION_INSTRUCTIONS,
} from "@sessions/server/tools";
import { getToolConfigurationKey, type Tool } from "@sessions/server/tools/definition";
import { getPersistedWorker } from "@workers/server/database";
import type { Worker } from "@workers/model";
import { readSubSessionMetadata } from "@workers/model/subSessions";
import {
  quarantinedSubSessionTools,
  SUB_SESSION_INSTRUCTIONS,
  subSessionOwnerTools,
  subSessionTools,
} from "@workers/server/tools";
import { settingsTools } from "@workspace/server/tools";
import { getSettings } from "@workspace/server/state/settings";
import { screenTools } from "@screens/server/tools";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SessionTool = Tool<any>;
type SessionTypePolicy = {
  instructions: readonly string[];
  hyperLifecycle?: true;
  title?: true;
  layout?: true;
  files?: true;
  teams?: true;
  staffTeams?: true;
  settings?: true;
  editor?: true;
  inbox?: true;
  screens?: true;
};

const sessionTypePolicies: Record<SessionType, SessionTypePolicy> = {
  standard: {
    screens: true,
    instructions: [STANDARD_SESSION_INSTRUCTIONS, SESSION_HISTORY_DISCOVERY_INSTRUCTIONS],
    title: true,
    layout: true,
    files: true,
    teams: true,
    staffTeams: true,
  },
  hyper: {
    screens: true,
    instructions: [HYPER_SESSION_INSTRUCTIONS, SESSION_HISTORY_DISCOVERY_INSTRUCTIONS],
    hyperLifecycle: true,
    layout: true,
    files: true,
    teams: true,
    staffTeams: true,
    settings: true,
    editor: true,
  },
  automation: {
    instructions: [AUTOMATION_SESSION_INSTRUCTIONS, SESSION_HISTORY_DISCOVERY_INSTRUCTIONS],
    teams: true,
    settings: true,
  },
  worker: {
    instructions: [SESSION_HISTORY_DISCOVERY_INSTRUCTIONS],
  },
};

const inboxPolicy: SessionTypePolicy = {
  instructions: [INBOX_SESSION_INSTRUCTIONS, SESSION_HISTORY_DISCOVERY_INSTRUCTIONS],
  teams: true,
  staffTeams: true,
  inbox: true,
};

/** Compose feature-owned tools, instructions, and configuration lifetime over the Session runtime. */
export async function getSessionConfiguration(sessionId: string, sessionType: SessionType) {
  const worker = sessionType === "worker" ? await getPersistedWorker(sessionId) : undefined;
  if (sessionType === "worker") {
    if (!worker) throw new Error("Worker sessions require persisted ownership.");
    if (worker.type === "team") {
      const { getTeamAgentConfiguration } = await import("@teams/server/agent");
      const configuration = await getTeamAgentConfiguration(worker);
      const model = configuration.model ?? (await getWorkspaceDefaultModel(sessionId));
      return {
        ...configuration,
        model,
        configurationKey: JSON.stringify([
          model,
          configuration.directory,
          configuration.additionalInstructions,
          getToolConfigurationKey(configuration.tools),
        ]),
      };
    }
  }

  const policy = worker?.type === "inbox" ? inboxPolicy : sessionTypePolicies[sessionType];
  const appId = worker?.type === "app" ? worker.appId : undefined;
  const quarantine = quarantinedOutput(worker);
  if (quarantine) {
    return {
      configurationKey: undefined,
      tools: quarantinedSubSessionTools(quarantine.fields),
      additionalInstructions: "",
    };
  }
  // A sub session reports to its owner; it never owns sub sessions of its own.
  const ownsSubSessions = worker?.type !== "session";
  return {
    configurationKey: undefined,
    tools: toolsForPolicy(policy, { appId, ownsSubSessions }),
    additionalInstructions: [
      ...policy.instructions,
      ...(policy.teams ? [TEAM_REFERENCE_INSTRUCTIONS] : []),
      ...(ownsSubSessions ? [SUB_SESSION_INSTRUCTIONS] : []),
    ].join("\n\n"),
  };
}

/** Inspect current tool declarations without acquiring a provider or resolving a model. */
export async function getSessionTools(sessionId: string, sessionType: SessionType) {
  const worker = sessionType === "worker" ? await getPersistedWorker(sessionId) : undefined;
  if (sessionType === "worker" && !worker)
    throw new Error("Worker sessions require persisted ownership.");
  if (worker?.type === "team") {
    const { getTeamAgentTools } = await import("@teams/server/agent");
    return getTeamAgentTools(worker);
  }
  const quarantine = quarantinedOutput(worker);
  if (quarantine) return quarantinedSubSessionTools(quarantine.fields);
  return toolsForPolicy(worker?.type === "inbox" ? inboxPolicy : sessionTypePolicies[sessionType], {
    appId: worker?.type === "app" ? worker.appId : undefined,
    ownsSubSessions: worker?.type !== "session",
  });
}

/** The output a quarantined sub session submits; nothing else of Agent Teams reaches it. */
function quarantinedOutput(worker: Worker | null | undefined) {
  return worker?.type === "session" ? readSubSessionMetadata(worker.metadata).output : undefined;
}

function toolsForPolicy(
  policy: SessionTypePolicy,
  { appId, ownsSubSessions }: { appId?: string; ownsSubSessions: boolean },
): SessionTool[] {
  return [
    ...sessionHistoryTools,
    ...(policy.screens ? screenTools : []),
    ...modelTools,
    ...(policy.hyperLifecycle ? hyperLifecycleTools : []),
    ...(ownsSubSessions ? subSessionOwnerTools : subSessionTools),
    ...lifecycleTools,
    ...(policy.title ? sessionTitleTools : []),
    ...(policy.layout ? sessionLayoutTools : []),
    ...(policy.files ? fileTools : []),
    ...artifactAppTools,
    ...appLifecycleTools,
    ...coordinationTools,
    ...automationTools,
    ...(policy.teams ? teamTools : []),
    ...(policy.staffTeams ? [createTeamMembersTool] : []),
    ...createAppStateTools(appId),
    ...(policy.settings ? settingsTools : []),
    ...(policy.editor ? editorTools : []),
    ...(policy.inbox ? inboxTools : []),
  ];
}

/** Unconfigured members follow workspace defaults while retaining their existing provider. */
async function getWorkspaceDefaultModel(
  sessionId: string,
): Promise<ModelConfiguration | undefined> {
  const provider = (await readSession(sessionId))?.provider;
  const settings = await getSettings();
  if (
    settings.defaultModel &&
    (provider || !settings.disabledProviders.includes(settings.defaultModel.provider))
  ) {
    return !provider || settings.defaultModel.provider === provider.id
      ? settings.defaultModel
      : undefined;
  }
  const model = (await listModels()).find(
    (candidate) => !provider || candidate.provider === provider.id,
  );
  return model ? { name: model.id, provider: model.provider } : undefined;
}
