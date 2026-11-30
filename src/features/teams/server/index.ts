import { isAbsolute, resolve } from "node:path";
import type {
  ArrangeTeamArtifactsInput,
  Team,
  TeamAgentStatus,
  TeamList,
  TeamMember,
  TeamMessage,
  TeamMessageActor,
  TeamReaction,
  TeamRoutine,
  CreateTeamMemberInput,
  CreateTeamInput,
  EditTeamInput,
  EditTeamTasksInput,
  PostTeamMessageInput,
  SetTeamAgentStatusInput,
  SetTeamRoutineInput,
  TeamMemberChanges,
  TeamTaskReport,
  UpdateTeamInput,
} from "@teams/model";
import {
  teamLead,
  teamMemberIdentity,
  teamMessageReaches,
  resolveTeamAudience,
  teamTaskNotifications,
  nextTeamTask,
  staleTeamTasks,
  isTeamSystemMessage,
  isTeamTaskOpen,
  messageAuthorId,
} from "@teams/model";
import { USER_AUTHOR } from "@teams/model/performance";
import { workspaceFileFromAbsolutePath } from "@files/server/paths";
import {
  abortSession,
  createSession,
  deliverSessionMessage,
  getSessionDirectory,
  getSessionUsage,
  waitForSessions,
} from "@sessions/server/runtime";
import type { SessionSystemMessage } from "@sessions/model";
import { getStateDatabase } from "@/server/database";
import { broadcast } from "@workspace/server/events";
import { deleteSavedDraft } from "@workspace/server/state/drafts";
import { deleteWorker, spawnWorker } from "@workers/server";
import { TeamDatabase, type StoredTeamMessage, type TeamChange } from "./database";
import { resolveMessageResources, resolveEventResources } from "./resources";
import { publishTeamEvent, releaseTeamEvents } from "./events";
import { sharedMap } from "@/shared/server/processState";
import { SerialTaskQueue } from "@/shared/serialTaskQueue";
import { ADMIN_TEAM_ID } from "@teams/model/admin";
import { readSession } from "@sessions/server/state/sessions";

const TEAM_MESSAGE_LIMIT = 100;
const teamEditQueues = sharedMap<SerialTaskQueue>("team-edit-queues");

export async function listTeams(): Promise<TeamList> {
  return new TeamDatabase(await getStateDatabase()).listTeams();
}

export async function getTeamUsage(teamId: string) {
  const roster = await new TeamDatabase(await getStateDatabase()).getRoster(teamId);
  if (!roster) throw new Error("Team not found.");
  return Object.fromEntries(
    await Promise.all(
      [roster.lead, ...roster.members].map(
        async (agent) => [agent.id, await getSessionUsage(agent.id)] as const,
      ),
    ),
  );
}

export async function createTeamMember({
  teamId,
  name,
  ...profile
}: CreateTeamMemberInput): Promise<TeamMember> {
  const database = new TeamDatabase(await getStateDatabase());
  const { value: member } = await spawnWorker({
    owner: { type: "team", teamId },
    name,
    metadata: { seenThrough: 0, ...profile },
    retention: "durable",
    message: {
      content:
        "You have joined this team. Read its context and complete any missing profile details. If you have been assigned work, begin it. Otherwise finish your turn quietly, without a readiness message or waiting status.",
    },
    admit: async (worker) => {
      const change = await database.createMember(worker);
      publishTeamChange(change);
      return change.member;
    },
  });
  return member;
}

export async function createTeamMembers(
  teamId: string,
  members: readonly Omit<CreateTeamMemberInput, "teamId">[],
): Promise<TeamMember[]> {
  const created: TeamMember[] = [];
  for (const member of members) {
    created.push(await createTeamMember({ ...member, teamId }));
  }
  return created;
}

export async function createTeamMembersFromLead(
  sessionId: string,
  members: readonly Omit<CreateTeamMemberInput, "teamId">[],
): Promise<TeamMember[]> {
  const agent = await requireTeamAgent(new TeamDatabase(await getStateDatabase()), sessionId);
  if (!agent.isLead) throw new Error("Only the team lead can create members.");
  return createTeamMembers(agent.teamId, members);
}

export async function updateTeamMember(
  input: TeamMemberChanges & { agentId: string },
): Promise<TeamMember> {
  const database = new TeamDatabase(await getStateDatabase());
  const { agentId, ...update } = input;
  const change = await database.updateMember(agentId, update);
  publishTeamChange(change);
  return change.member;
}

export async function updateTeamFromLead(sessionId: string, input: UpdateTeamInput) {
  const database = new TeamDatabase(await getStateDatabase());
  if (input.directory && !isAbsolute(input.directory)) {
    throw new Error("Use an absolute working directory.");
  }
  if (input.connectorCoordinators) {
    const { listConnectors } = await import("@connectors/server");
    const services = new Set(
      (await listConnectors()).filter(({ kind }) => kind === "service").map(({ id }) => id),
    );
    const unknown = Object.keys(input.connectorCoordinators).find((id) => !services.has(id));
    if (unknown) throw new Error(`Connector ${unknown} is not a connector teams can talk to.`);
  }
  const change = await database.updateTeam(sessionId, input);
  publishTeamChange(change);
  return change.team;
}

/**
 * Applies a task batch with the agent's authority, wakes each agent the saved change notifies, and
 * returns the tasks it opened.
 */
export async function editTeamTasksFromAgent(sessionId: string, input: EditTeamTasksInput) {
  const database = new TeamDatabase(await getStateDatabase());
  const change = await database.editTasks(sessionId, input);
  publishTeamChange(change);
  await wakeForTaskChange(change, sessionId, await database.listMembers(change.teamId));
  return change.opened;
}

/**
 * Wakes each agent a saved task change notifies once, with every task and what changed for it: the
 * changes themselves, and the notes they posted, routed as any message in those threads is.
 */
async function wakeForTaskChange(
  { teamId, before, after, notes }: Awaited<ReturnType<TeamDatabase["editTasks"]>>,
  editorId: string,
  members: readonly TeamMember[],
) {
  const lead = teamLead(teamId);
  const titles = new Map([...before, ...after].map(({ id, title }) => [id, title]));
  const wakes = new Map<string, Map<string, Set<string>>>();
  const notify = (agentId: string, taskId: string, change: string) => {
    const tasks = wakes.get(agentId) ?? new Map<string, Set<string>>();
    tasks.set(taskId, (tasks.get(taskId) ?? new Set()).add(change));
    wakes.set(agentId, tasks);
  };
  for (const { agentId, taskId, change } of teamTaskNotifications(before, after, editorId)) {
    notify(agentId, taskId, change);
  }
  for (const note of notes) {
    const task = after.find(({ threadSequence }) => threadSequence === note.threadSequence)!;
    for (const { id } of resolveTeamAudience({ ...note, lead, members, task })) {
      notify(id, task.id, "a new message for you in its thread");
    }
  }
  const senderName = [lead, ...members].find(({ id }) => id === editorId)?.name ?? "an agent";
  // An assignee closing its task as completed or handing it off reaches the lead with its questions,
  // merged.
  const previous = new Map(before.map((task) => [task.id, task]));
  const finished = after.filter((task) => {
    const was = previous.get(task.id);
    return (
      (task.status === "completed" || task.status === "in_review") &&
      task.assigneeId === editorId &&
      editorId !== lead.id &&
      was !== undefined &&
      isTeamTaskOpen(was) &&
      was.status !== task.status
    );
  });
  if (
    finished.length > 0 &&
    (await new TeamDatabase(await getStateDatabase()).claimTaskSummaryWake(teamId))
  ) {
    for (const { id, status } of finished) {
      notify(lead.id, id, status === "completed" ? "closed as completed" : "handed off for review");
    }
  }
  await Promise.all(
    [...wakes].map(([agentId, tasks]) =>
      wakeTeamAgent(
        agentId,
        {
          type: "team_task",
          senderName,
          tasks: [...tasks].map(([taskId, changes]) => ({
            taskId,
            title: titles.get(taskId)!,
            changes: [...changes],
          })),
        },
        { author: editorId },
        { tasks: [...tasks.keys()] },
      ).catch((error) => console.error(`Failed to wake Team agent ${agentId}:`, error)),
    ),
  );
}

/**
 * Clears the user's pending requests without waking anyone: those in the given tasks' threads, or
 * every one. Reports whether any were pending.
 */
export async function resolveTeamRequestsFromLead(
  sessionId: string,
  taskIds?: readonly string[],
): Promise<boolean> {
  const change = await new TeamDatabase(await getStateDatabase()).resolveRequests(
    sessionId,
    taskIds,
  );
  publishTeamChange(change);
  return change.events.length > 0;
}

export async function arrangeTeamArtifacts(input: ArrangeTeamArtifactsInput): Promise<void> {
  const change = await new TeamDatabase(await getStateDatabase()).arrangeArtifacts(input);
  publishTeamChange(change);
}

export async function getTeamHistory(teamId: string, beforeSequence: number) {
  const database = new TeamDatabase(await getStateDatabase());
  const page = await database.getHistory(teamId, beforeSequence);
  return page && { ...page, messages: page.messages.map(resolveMessageResources) };
}

export async function createTeam(input: CreateTeamInput): Promise<Team> {
  const teamId = crypto.randomUUID();
  const database = new TeamDatabase(await getStateDatabase());
  const { value: team } = await spawnWorker({
    sessionId: teamId,
    owner: { type: "team", teamId },
    name: `Lead · ${input.name}`,
    metadata: { seenThrough: 0 },
    retention: "durable",
    message: {
      content:
        "This team was just created. Read its context and begin your kickoff or ask the user what to work on. Before finishing this first turn, design and save a distinctive team avatar using update_team({avatar:{mark,color}}). Use simple SVG path data in a 24 by 24 viewBox and a six-digit hex background color, not SVG markup or a file. If the purpose is not defined yet, use the team's name for the design; avatar setup must not wait for a purpose.",
    },
    admit: async (lead) => {
      const team = await database.createTeam(input, lead);
      broadcast({ type: "team.upserted", team });
      return team;
    },
  });
  return team;
}

export async function editTeam(input: EditTeamInput): Promise<Team> {
  let queue = teamEditQueues.get(input.teamId);
  if (!queue) {
    queue = new SerialTaskQueue();
    teamEditQueues.set(input.teamId, queue);
  }
  const change = await queue.enqueue(async () => {
    const database = new TeamDatabase(await getStateDatabase());
    const change = await database.editTeam(input);
    publishTeamChange(change);
    if (input.paused === true) {
      const roster = await database.getRoster(input.teamId);
      if (!roster) throw new Error("Team not found.");
      const results = await Promise.allSettled(
        [roster.lead, ...roster.members].map(({ id }) => abortSession(id)),
      );
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (errors.length)
        throw new AggregateError(errors, "Team paused; some agents could not be stopped.");
    }
    return change;
  });
  if (
    !change.team.paused &&
    (change.purposeChanged ||
      change.events.some(
        (event) =>
          event.type === "message" &&
          isTeamSystemMessage(event.message) &&
          event.message.content.type === "team_paused" &&
          !event.message.content.paused,
      ))
  ) {
    await wakeTeamAgent(change.team.id, {
      type: "team_message",
      senderName: "the user",
    });
  }
  return change.team;
}

export async function deleteTeam(teamId: string): Promise<boolean> {
  const database = new TeamDatabase(await getStateDatabase());
  const agentIds = await database.deleteTeam(teamId);
  if (!agentIds) return false;
  teamEditQueues.delete(teamId);
  releaseTeamEvents(teamId);
  deleteSavedDraft(`team:${teamId}`);
  broadcast({ type: "team.deleted", teamId });
  const cleanup = await Promise.allSettled(agentIds.map((id) => deleteWorker(id)));
  const errors = cleanup.flatMap((result, index) =>
    result.status === "rejected"
      ? [new Error(`Unable to delete agent ${agentIds[index]}`, { cause: result.reason })]
      : [],
  );
  if (errors.length) throw new AggregateError(errors, "Team deleted; agent cleanup failed.");
  return true;
}

export async function removeTeamMember(agentId: string): Promise<void> {
  const member = await new TeamDatabase(await getStateDatabase()).getMember(agentId);
  if (!member) return;
  await deleteWorker(agentId, "team");
}

/**
 * Moves members to an existing team or to a new one that starts with its own lead and purpose,
 * keeping each member's Session. Returns the team they joined.
 */
export async function moveTeamMembers({
  teamId,
  agentIds,
  to,
}: {
  teamId: string;
  agentIds: readonly string[];
  to: { teamId: string } | { newTeam: Pick<CreateTeamInput, "name" | "purpose"> };
}): Promise<Team> {
  const database = new TeamDatabase(await getStateDatabase());
  const source = await database.getTeam(teamId);
  if (!source) throw new Error("Team not found.");
  const target =
    "teamId" in to
      ? await database.getTeam(to.teamId)
      : await createTeam({
          ...to.newTeam,
          model: source.model,
          ...(source.directory ? { directory: source.directory } : {}),
        });
  if (!target) throw new Error("The target team is gone.");
  const change = await database.moveMembers(teamId, agentIds, target.id);
  publishTeamChange(change.source);
  publishTeamChange(change.target);
  await wakeLeadForReleasedTasks(change.source, "moved to another team");
  return change.target.team;
}

/** An open task losing its assignee to a removal or move wakes the lead once per change. */
async function wakeLeadForReleasedTasks(change: TeamChange, reason: string) {
  const released = change.events.flatMap((event) =>
    event.type === "task" && !event.task.assigneeId && isTeamTaskOpen(event.task)
      ? [event.task]
      : [],
  );
  if (released.length === 0) return;
  await wakeTeamAgent(change.teamId, {
    type: "team_task",
    tasks: released.map(({ id, title }) => ({
      taskId: id,
      title,
      changes: [`lost its assignee, who was ${reason}`],
    })),
  }).catch((error) => console.error(`Failed to wake the lead of Team ${change.teamId}:`, error));
}

export async function markTeamRead(teamId: string, sequence: number): Promise<Team | null> {
  const database = new TeamDatabase(await getStateDatabase());
  const change = await database.markUserSeen(teamId, sequence);
  if (change) publishTeamChange(change);
  return change?.team ?? database.getTeam(teamId);
}

export async function postTeamMessage(input: PostTeamMessageInput): Promise<TeamMessage> {
  return resolveMessageResources(await postMessage({ ...input, sender: { type: "user" } }));
}

export async function postTeamMessageFromSession(
  sessionId: string,
  input: Omit<PostTeamMessageInput, "attachments"> & {
    attachmentPaths?: readonly string[];
  },
): Promise<StoredTeamMessage> {
  const { attachmentPaths, ...message } = input;
  return postMessage({
    ...message,
    sender: { type: "user" },
    attachments: await resolveAttachmentPaths(sessionId, attachmentPaths),
  });
}

export async function readTeamForSession(teamId: string, beforeSequence?: number) {
  const database = new TeamDatabase(await getStateDatabase());
  const team = await database.getTeam(teamId);
  if (!team) throw new Error("Team not found.");
  const messages = await database.listMessagesBefore(team.id, beforeSequence, TEAM_MESSAGE_LIMIT);
  return readTeam(database, team, messages, (messages[0]?.sequence ?? 1) > 1);
}

export async function waitForTeamAgents(
  teamId: string,
  agentIds: readonly string[],
  timeoutMs?: number,
) {
  const agentIdsInTeam = new Set(
    await new TeamDatabase(await getStateDatabase()).listAgentIds(teamId),
  );
  if (agentIds.some((agentId) => !agentIdsInTeam.has(agentId))) {
    throw new Error("One or more agent IDs do not belong to this team.");
  }
  const completions = await waitForSessions(agentIds, timeoutMs);
  return completions.map(({ status }, index) => ({ agentId: agentIds[index]!, status }));
}

/**
 * An agent's unread messages, then advances its read position past them. A task's thread stays out
 * unless the task is the agent's or the message mentions it. The lead also reads its task summary
 * and the open tasks gone stale, which it revisits.
 */
export async function readTeamForAgent(sessionId: string) {
  const database = new TeamDatabase(await getStateDatabase());
  const agent = await requireTeamAgent(database, sessionId);
  const team = await database.getTeam(agent.teamId);
  if (!team) throw new Error("Team not found.");
  const messages = await database.listMessagesAfter(team.id, agent.seenThrough, TEAM_MESSAGE_LIMIT);
  const readThrough = messages.at(-1)?.sequence ?? agent.seenThrough;
  const result = await readTeam(database, team, messages, readThrough < team.latestSequence);
  const tasksByThread = new Map(
    result.tasks.flatMap((task) => (task.threadSequence ? [[task.threadSequence, task]] : [])),
  );
  const reading = {
    ...result,
    messages: result.messages.filter((message) =>
      teamMessageReaches(message, agent.id, { ...result, tasksByThread }),
    ),
  };
  await database.markAgentSeen(agent.id, readThrough);
  const forLead = agent.isLead
    ? {
        taskSummary: await database.readTaskSummary(agent.id),
        staleTasks: staleTeamTasks(result.tasks, {
          threadActivity: await database.listThreadActivity(team.id),
          pendingThreads: new Set(
            team.pendingRequests.flatMap(({ threadSequence }) => threadSequence ?? []),
          ),
          now: Date.now(),
        }),
      }
    : {};
  return { ...reading, ...forLead };
}

export async function getTeamThreadSequence(teamId: string, sequence: number) {
  const database = new TeamDatabase(await getStateDatabase());
  if (!(await database.getTeam(teamId))) throw new Error("Team not found.");
  return database.getThreadSequence(teamId, sequence);
}

export async function searchTeamMessages(teamId: string, query: string, threadSequence?: number) {
  return new TeamDatabase(await getStateDatabase()).searchMessages(teamId, query, threadSequence);
}

export async function findTeamTaskMessage(teamId: string, taskId: string) {
  const message = await new TeamDatabase(await getStateDatabase()).findTaskMessage(teamId, taskId);
  return message && resolveMessageResources(message);
}

/** One thread in full, read without changing anyone's read position. */
export async function readTeamThread(teamId: string, threadSequence: number) {
  const database = new TeamDatabase(await getStateDatabase());
  const team = await database.getTeam(teamId);
  if (!team) throw new Error("Team not found.");
  return readTeam(database, team, await database.listThread(team.id, threadSequence), false);
}

export async function readTeamThreadForAgent(sessionId: string, threadSequence: number) {
  const agent = await requireTeamAgent(new TeamDatabase(await getStateDatabase()), sessionId);
  return readTeamThread(agent.teamId, threadSequence);
}

/** One task's record and its whole thread, read without changing anyone's read position. */
export async function readTeamTask(teamId: string, taskId: string) {
  const database = new TeamDatabase(await getStateDatabase());
  const team = await database.getTeam(teamId);
  if (!team) throw new Error("Team not found.");
  const task = (await database.listTasks(team.id)).find(({ id }) => id === taskId);
  if (!task) throw new Error(`Task "${taskId}" was not found in this team.`);
  const thread = task.threadSequence ? await database.listThread(team.id, task.threadSequence) : [];
  return { ...(await readTeam(database, team, thread, false)), task };
}

export async function readTeamTaskForAgent(sessionId: string, taskId: string) {
  const agent = await requireTeamAgent(new TeamDatabase(await getStateDatabase()), sessionId);
  return readTeamTask(agent.teamId, taskId);
}

async function readTeam(
  database: TeamDatabase,
  team: Team,
  messages: StoredTeamMessage[],
  hasMore: boolean,
) {
  const [roster, tasks, artifacts, routines] = await Promise.all([
    database.getRoster(team.id),
    database.listTasks(team.id),
    database.listArtifacts(team.id),
    database.listRoutines(team.id),
  ]);
  if (!roster) throw new Error("Team not found.");
  const { lead, members } = roster;
  return {
    team,
    lead,
    members,
    messages,
    tasks,
    artifacts,
    routines,
    hasMore,
  };
}

export async function sendTeamMessageFromAgent(
  sessionId: string,
  input: {
    content: string;
    attachmentPaths?: readonly string[];
    request?: boolean;
    interrupt?: boolean;
    threadSequence?: number;
  },
): Promise<StoredTeamMessage> {
  const database = new TeamDatabase(await getStateDatabase());
  const agent = await requireTeamAgent(database, sessionId);
  if (input.interrupt && agent.id !== agent.teamId)
    throw new Error("Only the team lead can interrupt agents.");
  const { teamsAddressedFrom, admitAgentTeamMessage } = await import("./peers");
  const roster = await database.getRoster(agent.teamId);
  admitAgentTeamMessage(
    agent,
    await teamsAddressedFrom(
      agent.teamId,
      input.content,
      roster ? [roster.lead, ...roster.members] : [],
    ),
  );
  return postMessage(
    {
      id: crypto.randomUUID(),
      teamId: agent.teamId,
      sender: {
        type: "agent",
        agentId: agent.id,
      },
      content: input.content,
      attachments: await resolveAttachmentPaths(sessionId, input.attachmentPaths),
      request: input.request,
      threadSequence: input.threadSequence,
    },
    { interrupt: input.interrupt },
  );
}

export async function setTeamMessageReactionFromAgent(
  sessionId: string,
  input: { sequence: number; reaction: TeamReaction["reaction"] | null },
): Promise<TeamReaction["reaction"] | null> {
  const database = new TeamDatabase(await getStateDatabase());
  const agent = await requireTeamAgent(database, sessionId);
  const change = await database.setMessageReaction({
    teamId: agent.teamId,
    sequence: input.sequence,
    agentId: agent.id,
    reaction: input.reaction,
  });
  if (!change) return null;
  const reaction = change.reaction?.reaction ?? null;
  publishTeamChange(change);
  return reaction;
}

export async function setTeamAgentStatus(
  sessionId: string,
  input: SetTeamAgentStatusInput,
): Promise<TeamAgentStatus> {
  const database = new TeamDatabase(await getStateDatabase());
  const status: TeamAgentStatus = {
    state: "working",
    text: input.status,
    ...(input.lookingAt ? { lookingAt: input.lookingAt } : {}),
    ...(input.workingOn ? { workingOn: input.workingOn } : {}),
  };
  const change = await database.setAgentStatus(sessionId, status);
  if (change) publishTeamChange(change);
  return status;
}

/**
 * Ends a turn. Its reports update the tasks it was woken for, each note posting into the task's
 * thread, and wake whoever that change notifies. Closing a task as completed or handing it off for
 * review takes up the agent's next pending task once this turn ends. A lead waiting on a member or
 * external work can ask to wake after a delay.
 */
export async function finishTeamAgentTurn(
  sessionId: string,
  {
    reports = [],
    waitingFor,
    wakeAfterMinutes,
  }: { reports?: readonly TeamTaskReport[]; waitingFor?: string; wakeAfterMinutes?: number } = {},
): Promise<void> {
  const database = new TeamDatabase(await getStateDatabase());
  const wakeAt = wakeAfterMinutes
    ? new Date(Date.now() + wakeAfterMinutes * 60_000).toISOString()
    : undefined;
  const change = await database.finishTurn(
    sessionId,
    reports,
    waitingFor ? { state: "waiting", text: waitingFor, ...(wakeAt ? { wakeAt } : {}) } : undefined,
  );
  if (!change) return;
  publishTeamChange(change);
  await wakeForTaskChange(change, sessionId, await database.listMembers(change.teamId));
  // The tasks this turn finished: reported as handed off or completed, or completed by an edit,
  // which leaves nothing to report.
  const finished = [
    ...new Set([
      ...reports
        .filter(({ status }) => status === "in_review" || status === "completed")
        .map(({ taskId }) => taskId),
      ...change.turnTasks.filter((taskId) => {
        const task = change.after.find(({ id }) => id === taskId);
        return (
          task?.status === "completed" &&
          task.assigneeId === sessionId &&
          task.updatedBy === sessionId
        );
      }),
    ]),
  ];
  const next = finished.length > 0 ? nextTeamTask(change.after, sessionId) : undefined;
  if (!next) return;
  await wakeTeamAgent(
    sessionId,
    {
      type: "team_task",
      tasks: [
        {
          taskId: next.id,
          title: next.title,
          changes: [
            `your highest-priority pending task, now that you finished ${finished.join(", ")}`,
          ],
        },
      ],
    },
    { author: sessionId },
    { tasks: [next.id], afterTurn: true },
  ).catch((error) => console.error(`Failed to wake Team agent ${sessionId}:`, error));
}

/**
 * Settles a turn that ended without finishing: a note in the thread of each task it was woken for
 * says so. One that ended on its own wakes the agent once more for those tasks; one that failed or
 * was stopped tells the lead. Takes the caller's database so turn ends keep their order.
 */
export async function endTeamAgentTurn(
  database: TeamDatabase,
  agentId: string,
  outcome: "unreported" | "failed" | "stopped",
  error?: string,
): Promise<void> {
  await database.releaseTaskSummaryWake(agentId);
  const change = await database.endTurn(agentId, outcome, error);
  if (!change) return;
  publishTeamChange(change);
  if (change.rewake.length > 0) {
    await wakeTeamAgent(
      agentId,
      {
        type: "team_task",
        tasks: change.rewake.map(({ id, title }) => ({
          taskId: id,
          title,
          changes: ["your last turn on it ended without reporting on it"],
        })),
      },
      { author: agentId },
      { tasks: change.rewake.map(({ id }) => id) },
    ).catch((error) => console.error(`Failed to wake Team agent ${agentId}:`, error));
  }
  // The lead hears about its members' turns; its own failure waking it again could loop.
  if (outcome === "unreported" || change.isLead || change.tasks.length === 0) return;
  const name = (await database.getMember(agentId))?.name ?? "An agent";
  await wakeTeamAgent(
    change.teamId,
    {
      type: "team_task",
      tasks: change.tasks.map(({ id, title }) => ({
        taskId: id,
        title,
        changes: [`${name}'s turn on it ${outcome === "failed" ? "failed" : "was stopped"}`],
      })),
    },
    { author: agentId },
  ).catch((error) => console.error(`Failed to wake the lead of Team ${change.teamId}:`, error));
}

export async function setTeamRoutineFromLead(
  sessionId: string,
  input: SetTeamRoutineInput,
): Promise<TeamRoutine> {
  const change = await new TeamDatabase(await getStateDatabase()).setRoutine(sessionId, input);
  publishTeamChange(change);
  return change.routine;
}

/** Returns false when the routine was already gone. */
export async function deleteTeamRoutine(teamId: string, routineId: string): Promise<boolean> {
  const change = await new TeamDatabase(await getStateDatabase()).deleteRoutine(teamId, routineId);
  if (!change) return false;
  publishTeamChange(change);
  return true;
}

/**
 * Privately wake each agent whose follow-up, routine, task continuation, or scheduled task is due.
 * Claims commit before delivery.
 */
export async function wakeDueTeamAgents(now = new Date()): Promise<void> {
  try {
    const database = await getStateDatabase({ createIfMissing: false });
    if (!database) return;
    const { followUps, routines, continuations, starts } = await new TeamDatabase(
      database,
    ).claimDueWakes(now);
    for (const { change } of followUps) publishTeamChange(change);
    for (const { teamId, event } of starts) publishTeamChange({ teamId, events: [event] });
    const continuing = new Map<string, typeof continuations>();
    for (const continuation of continuations) {
      continuing.set(continuation.agentId, [
        ...(continuing.get(continuation.agentId) ?? []),
        continuation,
      ]);
    }
    // A task without an assignee wakes the lead, whose turn owes it no report.
    const starting = new Map<string, (typeof starts)[number]["task"][]>();
    for (const { teamId, task } of starts) {
      const agentId = task.assigneeId ?? teamId;
      starting.set(agentId, [...(starting.get(agentId) ?? []), task]);
    }
    await Promise.all([
      ...followUps.map(({ agentId, waitingFor }) =>
        wakeAgent(agentId, { type: "team_follow_up", waitingFor }),
      ),
      ...routines.map(({ agentId, title, prompt }) =>
        wakeAgent(agentId, { type: "team_routine", title, prompt }),
      ),
      ...[...continuing].map(([agentId, tasks]) =>
        wakeTeamAgent(
          agentId,
          {
            type: "team_task",
            tasks: tasks.map(({ taskId, title }) => ({
              taskId,
              title,
              changes: ["time to continue it, as your last report asked"],
            })),
          },
          { author: agentId },
          { tasks: tasks.map(({ taskId }) => taskId) },
        ).catch((error) => console.error(`Failed to wake Team agent ${agentId}:`, error)),
      ),
      ...[...starting].map(([agentId, tasks]) =>
        wakeTeamAgent(
          agentId,
          {
            type: "team_task",
            tasks: tasks.map(({ id, title }) => ({
              taskId: id,
              title,
              changes: ["its scheduled time came, so it's pending now"],
            })),
          },
          { author: tasks[0]!.updatedBy ?? agentId },
          { tasks: tasks.filter((task) => task.assigneeId === agentId).map(({ id }) => id) },
        ).catch((error) => console.error(`Failed to wake Team agent ${agentId}:`, error)),
      ),
    ]);
  } catch (error) {
    console.error("Failed to wake due Team agents:", error);
  }
}

/** Runs a routine now without changing its schedule. Returns false when it's already gone. */
export async function runTeamRoutine(teamId: string, routineId: string): Promise<boolean> {
  const database = new TeamDatabase(await getStateDatabase());
  const team = await database.getTeam(teamId);
  if (!team) throw new Error("Team not found.");
  if (team.paused) throw new Error("Resume the team before running a routine.");
  const routines = await database.listRoutines(teamId);
  const routine = routines.find(({ id }) => id === routineId);
  if (!routine) return false;
  await wakeTeamAgent(routine.agentId ?? teamId, {
    type: "team_routine",
    title: routine.title,
    prompt: routine.prompt,
  });
  return true;
}

function wakeAgent(agentId: string, systemMessage: SessionSystemMessage): Promise<void> {
  return wakeTeamAgent(agentId, systemMessage).catch((error) => {
    console.error(`Failed to wake Team agent ${agentId}:`, error);
  });
}

/** What agents can attach: media to look at, and documents to read or pass on. */
const TEAM_ATTACHMENT_TYPE = /^(image\/|video\/|text\/(markdown|plain)\b|application\/pdf\b)/;

async function resolveAttachmentPaths(sessionId: string, paths: readonly string[] | undefined) {
  if (!paths?.length) return undefined;
  const directory = paths.some((path) => !isAbsolute(path))
    ? await getSessionDirectory(sessionId)
    : undefined;
  return Promise.all(
    paths.map(async (path) => {
      if (!isAbsolute(path) && !directory)
        throw new Error("Use an absolute attachment path when this Session has no workspace.");
      const absolutePath = resolve(directory ?? "", path);
      const file = Bun.file(absolutePath);
      if (!(await file.exists()) || !TEAM_ATTACHMENT_TYPE.test(file.type)) {
        throw new Error(
          `Team attachment is not an image, video, Markdown, text, or PDF file: ${path}`,
        );
      }
      return absolutePath;
    }),
  );
}

/**
 * Persist once, then apply the same audience plan for user, Agent, connector, and team senders. An
 * interrupting message stops each woken agent's running turn instead of steering into it.
 */
export async function postMessage(
  input: Parameters<TeamDatabase["appendMessage"]>[0],
  { authorName, interrupt }: { authorName?: string; interrupt?: boolean } = {},
): Promise<StoredTeamMessage> {
  const { teamId, sender, content, askedBy } = input;
  const database = new TeamDatabase(await getStateDatabase());
  const members = await database.listMembers(teamId);
  const change = await database.appendMessage(input);
  const lead = teamLead(change.team.id);
  publishTeamChange(change);
  const senderName =
    sender.type === "agent"
      ? ([lead, ...members].find(({ id }) => id === sender.agentId)?.name ?? "an agent")
      : sender.type === "connector"
        ? (authorName ?? "a connector")
        : sender.type === "team"
          ? (authorName ?? "another team")
          : "the user";
  // Messages from outside never forward again, so connectors and teams can't relay a loop.
  if (sender.type !== "connector" && sender.type !== "team") {
    const { forwardToAddressedConnectors } = await import("./connectors");
    const { forwardToAddressedTeams } = await import("./peers");
    await Promise.all([
      forwardToAddressedConnectors(change.team, change.message, senderName).catch((error) => {
        console.error(`Failed to forward Team ${teamId} message to connectors:`, error);
      }),
      forwardToAddressedTeams(change.team, change.message, [lead, ...members]).catch((error) => {
        console.error(`Failed to forward Team ${teamId} message to other teams:`, error);
      }),
    ]);
  }
  if (change.team.paused) return change.message;
  const audience = resolveTeamAudience({
    content,
    sender,
    lead,
    members,
    askedBy,
    coordinators: change.team.connectorCoordinators,
    task: change.task,
    acknowledgedRequest: change.acknowledgedRequest,
  });

  const author = messageAuthorId(sender) ?? USER_AUTHOR;
  await Promise.all(
    audience.map((member) =>
      wakeTeamAgent(
        member.id,
        { type: "team_message", senderName, ...(interrupt ? { interrupt: true } : {}) },
        { author, sequence: change.message.sequence },
        { tasks: change.task ? [change.task.id] : [] },
      ).catch((error) => {
        console.error(`Failed to wake Team Agent ${member.id}:`, error);
      }),
    ),
  );
  // An assignee's question for the user reaches the lead with its hand-offs, merged.
  const { task } = change;
  if (
    input.request &&
    task &&
    sender.type === "agent" &&
    sender.agentId !== lead.id &&
    !audience.some(({ id }) => id === lead.id) &&
    (await database.claimTaskSummaryWake(teamId))
  ) {
    await wakeTeamAgent(
      lead.id,
      {
        type: "team_task",
        tasks: [
          {
            taskId: task.id,
            title: task.title,
            changes: [`${senderName} asked the user a question in its thread`],
          },
        ],
      },
      { author, sequence: change.message.sequence },
    ).catch((error) => console.error(`Failed to wake the lead of Team ${teamId}:`, error));
  }
  return change.message;
}

export async function shareTeamArtifactFromAgent(
  sessionId: string,
  input: { path: string; title: string },
) {
  const database = new TeamDatabase(await getStateDatabase());
  const agent = await requireTeamAgent(database, sessionId);
  return shareTeamArtifact(database, sessionId, agent.teamId, {
    ...input,
    actor: { type: "agent", agentId: agent.id },
  });
}

export async function shareTeamArtifactFromSession(
  sessionId: string,
  { teamId, ...input }: { teamId: string; path: string; title: string },
) {
  const database = new TeamDatabase(await getStateDatabase());
  return shareTeamArtifact(database, sessionId, teamId, {
    ...input,
    actor: { type: "user" },
  });
}

/** Relative paths resolve against the sharing Session's workspace, then the Team's directory. */
async function shareTeamArtifact(
  database: TeamDatabase,
  sessionId: string,
  teamId: string,
  input: {
    path: string;
    title: string;
    actor: TeamMessageActor;
  },
) {
  const team = await database.getTeam(teamId);
  if (!team) throw new Error("Team not found.");
  const workspaceDirectory = (await getSessionDirectory(sessionId)) ?? team.directory;
  const path = input.path.trim();
  const absolutePath = isAbsolute(path)
    ? resolve(path)
    : workspaceDirectory
      ? resolve(workspaceDirectory, path)
      : undefined;
  if (!absolutePath || !(await Bun.file(absolutePath).exists())) {
    throw new Error("Share an existing file using an absolute or workspace-relative path.");
  }
  const result = await database.shareArtifact({
    teamId,
    file: workspaceFileFromAbsolutePath(absolutePath),
    title: input.title,
    actor: input.actor,
  });
  publishTeamChange(result);
  return result.artifact;
}

export async function detachTeamAgentSession(sessionId: string): Promise<void> {
  const database = new TeamDatabase(await getStateDatabase());
  const change = await database.deleteMember(sessionId);
  if (!change) return;
  publishTeamChange(change);
  await wakeLeadForReleasedTasks(change, "removed from the team");
}

async function requireTeamAgent(database: TeamDatabase, sessionId: string) {
  const agent = await database.getAgent(sessionId);
  if (!agent) throw new Error("This agent session does not belong to a team.");
  return agent;
}

/** Publish the committed detail events and their catalog projections together. */
export function publishTeamChange({ teamId, events, team }: TeamChange): void {
  if (events.length === 0) return;
  for (const stored of events) {
    const event = resolveEventResources(stored);
    publishTeamEvent(teamId, event);
    if (event.type === "member") {
      broadcast({ type: "team.member.upserted", member: teamMemberIdentity(event.member) });
    } else if (event.type === "message" && isTeamSystemMessage(event.message)) {
      const content = event.message.content;
      if (content.type === "member_joined")
        broadcast({
          type: "team.member.upserted",
          member: teamMemberIdentity(content.member),
        });
      else if (content.type === "member_left")
        broadcast({ type: "team.member.deleted", teamId, agentId: content.member.id });
    }
  }
  if (team) broadcast({ type: "team.upserted", team });
}

/**
 * Delivers a wake into the agent's turn at once, then records how it landed, so the team can see
 * how often new input reaches its agents mid-turn. An urgent team message stops that turn instead,
 * and one for after the turn waits for it to end. `cause` names who caused it, and the message that
 * woke it when one did. Of the `tasks` it's about, the agent's own open ones join its turn first,
 * so the turn that takes the wake reports on them.
 */
export async function wakeTeamAgent(
  agentId: string,
  systemMessage: SessionSystemMessage,
  cause?: { author: string; sequence?: number },
  { tasks = [], afterTurn = false }: { tasks?: readonly string[]; afterTurn?: boolean } = {},
): Promise<void> {
  const database = new TeamDatabase(await getStateDatabase());
  const agent = await requireTeamAgent(database, agentId);
  const team = await database.getTeam(agent.teamId);
  if (!team) throw new Error("Team not found.");
  if (team.paused) return;
  const turn = await database.addTurnTasks(agentId, tasks);
  if (turn) publishTeamChange(turn);
  const at = new Date().toISOString();
  const message =
    systemMessage.type === "team_message" && systemMessage.interrupt
      ? { systemMessage, interrupt: true as const }
      : afterTurn
        ? { systemMessage }
        : { systemMessage, immediate: true as const };
  const { disposition } =
    agentId === ADMIN_TEAM_ID && !(await readSession(agentId))?.provider
      ? await createSession(agentId, message, {
          sessionType: "worker",
          name: `Lead · ${team.name}`,
        })
      : await deliverSessionMessage(agentId, message);
  await database
    .recordWake(team.id, {
      agentId,
      at,
      cause:
        systemMessage.type === "team_routine"
          ? "routine"
          : systemMessage.type === "team_follow_up"
            ? "follow_up"
            : systemMessage.type === "team_task"
              ? "task"
              : "message",
      ...(cause ? { author: cause.author, messageSequence: cause.sequence } : {}),
      delivery: disposition,
    })
    .catch((error) => console.error(`Could not record waking ${agentId}:`, error));
  const change = await database.clearAgentStatus(agentId, "waiting");
  if (change) publishTeamChange(change);
}
