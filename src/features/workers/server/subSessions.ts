// Sub sessions: the session-owned Workers an agent creates, messages, lists, and closes. Every
// operation acts only on the caller's own sub sessions.

import {
  deliverSessionMessage,
  getSessionRuntimeStatus,
  waitForSessions,
} from "@sessions/server/runtime";
import { readSession } from "@sessions/server/state/sessions";
import type { SessionCompletion } from "@sessions/model";
import { nodeProviderId, providerNode } from "@providers/model";
import { agentNodes } from "@connectors/model";
import { takeExternalWrites } from "@security/server/guard";
import { outputValuesSchema, type OutputFields } from "../model/outputs";
import {
  dueWake,
  interruptedReport,
  isReminderDue,
  readSubSessionMetadata,
  renderSubSessionBrief,
  SUB_SESSION_LIMIT,
  SUB_SESSION_REMINDER_MS,
  subSessionReport,
  type SubSessionMetadata,
  type SubSessionRequest,
} from "../model/subSessions";
import type { Worker } from "../model";
import { spawnSessionWorker } from "./admission";
import { deleteWorker } from "./cleanup";
import { admitSubSession, getPersistedWorker } from "./database";
import { getWorker, listWorkers, updateWorker } from "./index";
import { attachLateWrites, storeOutput } from "./outputs";

const REPORT_PREVIEW_LENGTH = 1_000;

type SubSessionSummary = {
  sessionId: string;
  name?: string;
  /** The node it runs on; absent when it runs on this machine. */
  node?: string;
  createdAt: string;
  state: "working" | "idle";
  queuedMessages: number;
  /** Its outputs go to the user's review, and its owner never reads what it writes. */
  quarantined?: true;
  lastReport?: string;
  lastError?: string;
};

/** Creations are serialized per owner, so parallel calls can't exceed the limit. */
const creations = new Map<string, Promise<unknown>>();

export function createSubSession(
  ownerSessionId: string,
  request: SubSessionRequest,
): Promise<{ sessionId: string }> {
  const previous = creations.get(ownerSessionId) ?? Promise.resolve();
  const creation = previous.catch(() => {}).then(() => admit(ownerSessionId, request));
  creations.set(ownerSessionId, creation);
  void creation
    .catch(() => {})
    .finally(() => {
      if (creations.get(ownerSessionId) === creation) creations.delete(ownerSessionId);
    });
  return creation;
}

async function admit(
  ownerSessionId: string,
  { name, brief, model, directory, useWorktree, node, output }: SubSessionRequest,
): Promise<{ sessionId: string }> {
  const owner = await getPersistedWorker(ownerSessionId);
  if (owner?.type === "session") {
    throw new Error(
      "A sub session can't create sub sessions of its own. Report what you need to your owner instead.",
    );
  }
  if (node && (directory !== undefined || useWorktree)) {
    throw new Error(
      "A sub session on a node starts in its own folder there; leave directory and useWorktree unset.",
    );
  }
  const open = await ownedSubSessions(ownerSessionId);
  if (open.length >= SUB_SESSION_LIMIT) {
    const names = open.map((worker) => worker.name ?? worker.sessionId).join(", ");
    throw new Error(
      `You already own ${open.length} sub sessions (${names}), the most you can have open. Close one whose task is done before creating another.`,
    );
  }
  const place = node ? await listedNode(node) : undefined;
  const quarantine = await quarantineOf(owner, ownerSessionId, place?.kind === "asg", output);
  return spawnSessionWorker({
    parentSessionId: ownerSessionId,
    name,
    metadata: { brief, ...(quarantine ? { output: quarantine } : {}) } satisfies SubSessionMetadata,
    message: {
      content: renderSubSessionBrief(brief, {
        name: owner?.name,
        node: place,
        output: quarantine?.fields,
      }),
      model: node ? await nodeModel(node, model) : model,
    },
    location: { directory, useWorktree },
    admit: (worker) =>
      admitSubSession(worker, {
        ...(owner?.type === "team" ? { teamId: owner.teamId } : {}),
        ...(node ? { node } : {}),
      }),
  });
}

/**
 * The output a sub session on an asg node submits for the user's review, which only a team agent
 * can ask for, since the user reviews it in the team's Review panel. Each output goes to the team
 * agent its owner names, or the owner, unless the user picks another.
 */
async function quarantineOf(
  owner: Worker | null,
  ownerSessionId: string,
  quarantined: boolean,
  output: SubSessionRequest["output"],
): Promise<{ fields: OutputFields; deliverTo: string } | undefined> {
  if (!quarantined) {
    if (output) throw new Error("Only a sub session on an asg node takes an output.");
    return undefined;
  }
  if (owner?.type !== "team") {
    throw new Error(
      "Only a team agent can run a sub session on an asg node, since the user reviews its outputs in the team's Review panel.",
    );
  }
  if (!output) {
    throw new Error(
      "A sub session on an asg node is quarantined: set output to the fields it submits for the user's review.",
    );
  }
  if (!output.deliverTo) return { fields: output.fields, deliverTo: ownerSessionId };
  const agents = await listWorkers({ type: "team", teamId: owner.teamId });
  const wanted = output.deliverTo.toLowerCase();
  const agent = agents.find(
    ({ sessionId, name }) =>
      name?.toLowerCase() === wanted || (wanted === "lead" && sessionId === owner.teamId),
  );
  if (!agent) {
    const names = agents.map(({ name, sessionId }) => name ?? sessionId).join(", ");
    throw new Error(`No agent of your team is named ${output.deliverTo}. Its agents: ${names}.`);
  }
  return { fields: output.fields, deliverTo: agent.sessionId };
}

/** A node runs its sub sessions as its own provider, with the named model if the node has it. */
async function nodeModel(node: string, model: SubSessionRequest["model"]) {
  const { getSessionProvider } = await import("@providers/server");
  const provider = nodeProviderId(node);
  getSessionProvider(provider);
  return { provider, name: model?.name ?? "auto" };
}

/** Sends a follow-up, which starts the sub session's next turn or waits behind its current one. */
export async function messageSubSession(
  ownerSessionId: string,
  sessionId: string,
  message: string,
  clientId?: string,
): Promise<{ disposition: string }> {
  await requireOwned(ownerSessionId, sessionId);
  // The owner's message supersedes whatever the sub session planned to check on.
  await editMetadata(sessionId, ({ wake: _wake, remindAt: _remindAt, ...metadata }) => metadata);
  const { disposition } = await deliverSessionMessage(sessionId, {
    content: message,
    ...(clientId ? { clientId } : {}),
  });
  return { disposition };
}

/** The caller's sub sessions and the nodes connectors offer to run them on. */
export async function listSubSessions(ownerSessionId: string) {
  const [workers, nodes] = await Promise.all([ownedSubSessions(ownerSessionId), listNodes()]);
  return {
    subSessions: await Promise.all(workers.map(summarize)),
    ...(nodes.length ? { nodes } : {}),
  };
}

/** Stops the sub session's work and deletes it, returning any external writes not yet reported. */
export async function closeSubSession(
  ownerSessionId: string,
  sessionId: string,
): Promise<{ closed: true; unreportedExternalWrites?: string[] }> {
  const worker = await requireOwned(ownerSessionId, sessionId);
  await deleteWorker(sessionId, "session");
  const unreported = takeExternalWrites(sessionId);
  // A quarantined sub session's writes are its words too, so only the user reads them.
  if (readSubSessionMetadata(worker.metadata).output) {
    await attachLateWrites(sessionId, unreported);
    return { closed: true };
  }
  return unreported.length > 0
    ? { closed: true, unreportedExternalWrites: unreported }
    : { closed: true };
}

/**
 * Stores what a quarantined sub session submits, once it matches the output its owner declared,
 * and tells the owner an output waits for the user's review, without what it says.
 */
export async function submitOutput(
  sessionId: string,
  values: unknown,
): Promise<{ outputId: number; next: string }> {
  const worker = await getPersistedWorker(sessionId);
  const declared = worker?.type === "session" && readSubSessionMetadata(worker.metadata).output;
  if (!worker || worker.type !== "session" || !declared)
    throw new Error("Only a quarantined sub session submits outputs.");
  const owner = await getPersistedWorker(worker.parentSessionId);
  if (owner?.type !== "team") throw new Error("Its owner is no longer a team agent.");
  const output = await storeOutput({
    sessionId,
    ...(worker.name ? { name: worker.name } : {}),
    teamId: owner.teamId,
    ownerSessionId: worker.parentSessionId,
    deliverTo: declared.deliverTo,
    fields: declared.fields,
    values: outputValuesSchema(declared.fields).parse(values),
    externalWrites: takeExternalWrites(sessionId),
  });
  const remindAt = new Date(Date.now() + SUB_SESSION_REMINDER_MS).toISOString();
  await editMetadata(sessionId, (metadata) => ({ ...metadata, submitted: true, remindAt }));
  await deliverSessionMessage(worker.parentSessionId, {
    systemMessage: {
      type: "sub_session_output",
      event: "submitted",
      sessionId,
      name: worker.name ?? "Sub session",
      outputId: output.id,
    },
    immediate: true,
  });
  return {
    outputId: output.id,
    next: "The user reviews it before any agent reads it. Your turn ends here.",
  };
}

/** Whether only the user may read what the session writes, until they hand its output over. */
export async function isQuarantinedSession(sessionId: string): Promise<boolean> {
  const worker = await getPersistedWorker(sessionId);
  return worker?.type === "session" && readSubSessionMetadata(worker.metadata).output !== undefined;
}

/**
 * Wakes a sub session's owner with what its finished execution reports, if anything. A run that
 * failed while its node was out of reach was interrupted rather than failed. A sub session closed
 * in the meantime reports nothing.
 */
export async function reportToOwner(
  sessionId: string,
  completion: SessionCompletion,
  now = new Date(),
): Promise<void> {
  const worker = await getPersistedWorker(sessionId);
  if (worker?.type !== "session") return;
  const writes = takeExternalWrites(sessionId);
  const node = await nodeOf(sessionId);
  const nodeLost =
    completion.status === "failed" &&
    node !== undefined &&
    (await listNodes()).find(({ name }) => name === node)?.state !== "connected";
  const { brief, output } = readSubSessionMetadata(worker.metadata);
  if (output) return reportQuarantined(worker, completion, writes, nodeLost, now);
  const report = nodeLost
    ? interruptedReport(completion.error ?? `${node} went out of reach.`, brief, writes)
    : subSessionReport(completion, writes);
  if (report) await tellOwner(worker, report, now);
}

/**
 * A quarantined sub session's owner hears only what Agent Teams says about its run: that it was
 * interrupted, failed, or ended without an output. Its outputs announce themselves, and its
 * writes join its latest output for the user.
 */
async function reportQuarantined(
  worker: Worker & { type: "session" },
  completion: SessionCompletion,
  writes: readonly string[],
  nodeLost: boolean,
  now: Date,
): Promise<void> {
  await attachLateWrites(worker.sessionId, writes);
  let submitted = false;
  await editMetadata(worker.sessionId, ({ submitted: claimed, ...metadata }) => {
    submitted = claimed === true;
    return metadata;
  });
  const { brief } = readSubSessionMetadata(worker.metadata);
  if (nodeLost) {
    await tellOwner(worker, interruptedReport("Its sandbox went out of reach.", brief), now);
  } else if (completion.status === "failed") {
    await tellOwner(
      worker,
      {
        outcome: "failed",
        report:
          "Its run in the sandbox stopped with an error. Its transcript is quarantined, so the user can see why and you can't.",
      },
      now,
    );
  } else if (completion.status === "completed" && !submitted) {
    await deliverSessionMessage(worker.parentSessionId, {
      systemMessage: {
        type: "sub_session_output",
        event: "missing",
        sessionId: worker.sessionId,
        name: worker.name ?? "Sub session",
      },
      immediate: true,
    });
  }
}

/**
 * Tells each owner of a sub session whose run stopped when Agent Teams did. A run on a node may
 * have gone on there. Runs on startup, when no run of an earlier process is still live.
 */
export async function reportInterruptedSubSessions(now = new Date()): Promise<void> {
  for (const worker of await listWorkers("session")) {
    const { working, brief } = readSubSessionMetadata(worker.metadata);
    if (!working || getSessionRuntimeStatus(worker.sessionId).running) continue;
    await editMetadata(worker.sessionId, ({ working: _working, ...metadata }) => metadata);
    const node = await nodeOf(worker.sessionId);
    const reason = node
      ? `Agent Teams restarted while it was working on ${node}, where its run may have gone on.`
      : "Agent Teams restarted while it was working, which stopped its run.";
    await tellOwner(worker, interruptedReport(reason, brief), now).catch((error: unknown) =>
      console.error(`Could not tell the owner of sub session ${worker.sessionId}:`, error),
    );
  }
}

/** Records whether a sub session has a run under way, so a restart can report it interrupted. */
export function noteWorking(sessionId: string, working: boolean): Promise<unknown> {
  return editMetadata(sessionId, ({ working: _working, ...metadata }) =>
    working ? { ...metadata, working: true } : metadata,
  );
}

/** Delivers a report and sets the reminder the owner gets if the sub session then sits idle. */
async function tellOwner(
  worker: Worker & { type: "session" },
  report: NonNullable<ReturnType<typeof subSessionReport>>,
  now: Date,
): Promise<void> {
  const remindAt = new Date(now.getTime() + SUB_SESSION_REMINDER_MS).toISOString();
  await editMetadata(worker.sessionId, (metadata) => ({ ...metadata, remindAt }));
  await deliverSessionMessage(worker.parentSessionId, {
    systemMessage: {
      type: "sub_session_report",
      sessionId: worker.sessionId,
      name: worker.name ?? "Sub session",
      ...report,
    },
    immediate: true,
  });
}

/** A sub session schedules its own next turn while it waits on something slow. */
export async function scheduleWake(
  sessionId: string,
  minutes: number,
  reason: string,
  now = new Date(),
): Promise<{ wakeAt: string }> {
  const wakeAt = new Date(now.getTime() + minutes * 60_000).toISOString();
  const worker = await editMetadata(sessionId, (metadata) => ({
    ...metadata,
    wake: { at: wakeAt, reason },
  }));
  if (!worker) throw new Error("Only a sub session can schedule a wake.");
  return { wakeAt };
}

/** Starts the next turn of every sub session whose wake is due. Each claim commits first. */
export async function wakeDueSubSessions(now = new Date()): Promise<void> {
  for (const worker of await listWorkers("session")) {
    if (!dueWake(worker.metadata, now)) continue;
    let wake: SubSessionMetadata["wake"];
    await editMetadata(worker.sessionId, (metadata) => {
      wake = dueWake(metadata, now);
      const { wake: _claimed, ...rest } = metadata;
      return wake ? rest : metadata;
    });
    if (!wake) continue;
    await deliverSessionMessage(worker.sessionId, {
      systemMessage: { type: "sub_session_wake", reason: wake.reason },
    }).catch((error: unknown) =>
      console.error(`Could not wake sub session ${worker.sessionId}:`, error),
    );
  }
}

/** Reminds each owner, once, of a sub session left idle since its last report. */
export async function remindOwnersOfIdleSubSessions(now = new Date()): Promise<void> {
  for (const worker of await listWorkers("session")) {
    if (!isReminderDue(worker.metadata, now)) continue;
    if (getSessionRuntimeStatus(worker.sessionId).running) continue;
    let due = false;
    await editMetadata(worker.sessionId, (metadata) => {
      due = isReminderDue(metadata, now);
      const { remindAt: _claimed, ...rest } = metadata;
      return due ? rest : metadata;
    });
    if (!due) continue;
    await deliverSessionMessage(worker.parentSessionId, {
      systemMessage: {
        type: "sub_session_idle",
        sessionId: worker.sessionId,
        name: worker.name ?? "Sub session",
      },
    }).catch((error: unknown) =>
      console.error(`Could not remind the owner of sub session ${worker.sessionId}:`, error),
    );
  }
}

// Each edit reads and rewrites the whole metadata, so edits to one sub session run in turn.
const metadataEdits = new Map<string, Promise<unknown>>();

/** Rewrites a sub session's metadata, resolving to its Worker, or undefined if it isn't one. */
function editMetadata(
  sessionId: string,
  edit: (metadata: SubSessionMetadata) => SubSessionMetadata,
): Promise<(Worker & { type: "session" }) | undefined> {
  const previous = metadataEdits.get(sessionId) ?? Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(async () => {
      const worker = await getPersistedWorker(sessionId);
      if (worker?.type !== "session") return undefined;
      await updateWorker(sessionId, { metadata: edit(readSubSessionMetadata(worker.metadata)) });
      return worker;
    });
  metadataEdits.set(sessionId, next);
  void next
    .catch(() => {})
    .finally(() => {
      if (metadataEdits.get(sessionId) === next) metadataEdits.delete(sessionId);
    });
  return next;
}

/** The node a sub session runs on, if it runs on one. */
async function nodeOf(sessionId: string): Promise<string | undefined> {
  return providerNode((await readSession(sessionId))?.provider?.id);
}

/** Every node connectors offer, with its connection state. */
async function listNodes() {
  const { listConnectors } = await import("@connectors/server");
  return (await listConnectors()).flatMap(agentNodes);
}

/** The node a connector offers by this name, with its kind. */
async function listedNode(name: string) {
  const node = (await listNodes()).find((listed) => listed.name === name);
  if (!node) throw new Error(`No connector offers the node ${name}.`);
  return node;
}

async function ownedSubSessions(ownerSessionId: string) {
  const workers = await listWorkers({ type: "session", parentSessionId: ownerSessionId });
  return workers.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

async function requireOwned(ownerSessionId: string, sessionId: string): Promise<Worker> {
  const worker = await getWorker(sessionId, { type: "session", parentSessionId: ownerSessionId });
  if (!worker) {
    throw new Error(
      `Session ${sessionId} is not one of your sub sessions. list_sub_sessions shows the ones you own.`,
    );
  }
  return worker;
}

async function summarize(worker: Worker): Promise<SubSessionSummary> {
  const { running, queuedCount } = getSessionRuntimeStatus(worker.sessionId);
  const node = await nodeOf(worker.sessionId);
  const summary: SubSessionSummary = {
    sessionId: worker.sessionId,
    ...(worker.name ? { name: worker.name } : {}),
    ...(node ? { node } : {}),
    createdAt: worker.createdAt,
    state: running ? "working" : "idle",
    queuedMessages: queuedCount,
  };
  if (readSubSessionMetadata(worker.metadata).output) return { ...summary, quarantined: true };
  if (running) return summary;
  const [completion] = await waitForSessions([worker.sessionId], 0);
  return {
    ...summary,
    ...(completion?.response ? { lastReport: preview(completion.response) } : {}),
    ...(completion?.error ? { lastError: preview(completion.error) } : {}),
  };
}

function preview(text: string): string {
  return text.length <= REPORT_PREVIEW_LENGTH
    ? text
    : `${text.slice(0, REPORT_PREVIEW_LENGTH)}… (truncated)`;
}
