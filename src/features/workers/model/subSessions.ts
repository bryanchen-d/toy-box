// A sub session is a session-owned Worker that does one task for the agent that created it and
// reports back to it. The owner briefs it, reviews each report, and closes it when the task is done.

import { z } from "zod";
import type { AgentNode } from "@connectors/model";
import { modelConfigurationSchema } from "@providers/model";
import type { SessionCompletion } from "@sessions/model";
import { workerNameSchema } from ".";
import {
  outputFieldsSchema,
  outputSpecSchema,
  renderOutputFields,
  type OutputFields,
} from "./outputs";

/** The most sub sessions one session may own at once. */
export const SUB_SESSION_LIMIT = 5;

/** A sub session's whole answer when it checked and found nothing its owner needs to hear. */
export const NO_UPDATE = "NO_UPDATE";

const REPORT_MAX_LENGTH = 20_000;

/** The longest a sub session may sleep before checking back. */
export const SUB_SESSION_WAKE_MAX_MINUTES = 24 * 60;

/** How long a sub session may sit idle after reporting before its owner is reminded it's open. */
export const SUB_SESSION_REMINDER_MS = 24 * 60 * 60_000;

/**
 * A sub session's own Worker metadata: the brief it was created with, which its owner gets back
 * if its run is interrupted; whether a run is under way, so a restart can tell its owner it
 * stopped; the wake it scheduled; and when to remind its owner that it is still open after its
 * last report. A quarantined sub session also keeps the output its owner declared, with the agent
 * each output goes to unless the user picks another.
 */
const subSessionMetadataSchema = z.object({
  brief: z.lazy(() => subSessionBriefSchema).optional(),
  output: z.object({ fields: outputFieldsSchema, deliverTo: z.string().min(1) }).optional(),
  /** A quarantined sub session submitted an output in the run under way. */
  submitted: z.literal(true).optional(),
  working: z.literal(true).optional(),
  wake: z.object({ at: z.iso.datetime(), reason: z.string().min(1) }).optional(),
  remindAt: z.iso.datetime().optional(),
});
export type SubSessionMetadata = z.infer<typeof subSessionMetadataSchema>;
export type SubSessionWake = NonNullable<SubSessionMetadata["wake"]>;

export function readSubSessionMetadata(metadata: unknown): SubSessionMetadata {
  return subSessionMetadataSchema.safeParse(metadata ?? {}).data ?? {};
}

/** The scheduled wake that is due at `now`, if the metadata holds one. */
export function dueWake(metadata: unknown, now: Date): SubSessionWake | undefined {
  const { wake } = readSubSessionMetadata(metadata);
  return wake && new Date(wake.at) <= now ? wake : undefined;
}

/** A sub session waiting on its own wake isn't forgotten, so its owner isn't reminded yet. */
export function isReminderDue(metadata: unknown, now: Date): boolean {
  const { wake, remindAt } = readSubSessionMetadata(metadata);
  return !wake && remindAt !== undefined && new Date(remindAt) <= now;
}

const briefText = z.string().trim().min(1).max(20_000);

export const subSessionBriefSchema = z
  .object({
    goal: briefText.describe("The one outcome this sub session owns, in a sentence or two."),
    context: briefText.describe(
      "Everything it needs to start well: findings so far, decisions already made and why, relevant files, links, and commits, and what has been ruled out.",
    ),
    deliverable: briefText.describe(
      "What to hand back and in what form, such as a pull request link, a file path, or a written answer.",
    ),
    acceptanceCriteria: z
      .array(z.string().trim().min(1).max(2_000))
      .min(1)
      .max(20)
      .describe("The checks you will apply to its report, each specific enough to verify."),
    boundaries: briefText
      .optional()
      .describe("What it must not do or change, and where its work stops."),
    reporting: briefText
      .optional()
      .describe(
        "What each report must include beyond the deliverable, such as evidence or test output.",
      ),
  })
  .strict();
export type SubSessionBrief = z.infer<typeof subSessionBriefSchema>;

/** What an owner asks for when it creates a sub session. */
export const subSessionRequestSchema = z.object({
  name: workerNameSchema.describe(
    "A short label for the task, shown wherever the sub session is listed.",
  ),
  brief: subSessionBriefSchema,
  model: modelConfigurationSchema
    .optional()
    .describe("Optional model and reasoning configuration for the sub session."),
  directory: z.string().optional().describe("Optional working directory for the sub session."),
  useWorktree: z
    .boolean()
    .optional()
    .describe("Whether to isolate the sub session in its own git worktree. Defaults to false."),
  node: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "A node to run the sub session on, by the name list_sub_sessions lists it under, for work that needs its own machine, such as driving a UI. On a machine node it starts in a fresh folder there; an asg node runs it in a credential-free microVM that reaches only its listed repositories; an airlock node runs it as a quarantined Airlock task. Either way leave directory and useWorktree unset; a model you name applies only if the node offers it.",
    ),
  output: outputSpecSchema
    .optional()
    .describe(
      "Required on an asg node, and only there: the output the sandbox submits. Nothing it writes reaches you or any agent; the user reviews each output in the team's Review panel and hands it to an agent to continue, or rejects it.",
    ),
});
export type SubSessionRequest = z.infer<typeof subSessionRequestSchema>;

/** A node as the brief describes it: where it is, and what a sandbox clones and may use. */
type BriefNode = Pick<AgentNode, "name" | "kind"> & { repositories?: string[]; grants?: string[] };

/** The sub session's first message: who it works for, how it reports, and its brief. */
export function renderSubSessionBrief(
  brief: SubSessionBrief,
  owner: { name?: string; node?: BriefNode; output?: OutputFields },
): string {
  const ownerName = owner.name?.trim() || "the agent that created you";
  // Airlock never runs a client's tools, so its tasks can't schedule a wake.
  const canWake = owner.node?.kind !== "airlock";
  const reporting = owner.output
    ? [
        `- You are quarantined: nothing you write reaches ${ownerName} or any other agent. Hand back your result only with submit_output, whose fields are listed under Output below; it ends your turn. The user reviews each output, then hands it to the agent that continues the work or rejects it.`,
        "- When this brief conflicts with what you find, or you need a decision, say so in the output if its fields allow it and submit; otherwise end your turn, and the user will read your transcript.",
      ]
    : [
        `- Your final answer at the end of each turn goes to ${ownerName} automatically, so make it a report: what you did, the deliverable, and the evidence for each acceptance criterion.`,
        "- When this brief conflicts with what you find, or you need a decision, end your turn with the question instead of guessing.",
        `- When a turn has nothing ${ownerName} needs to hear, answer with exactly ${NO_UPDATE}.`,
      ];
  return [
    `You are a sub session doing one task for ${ownerName}, who reviews what you report and closes you when the task is done.`,
    [
      ...reporting,
      ...(canWake
        ? [
            "- When you are waiting on something slow, such as CI or a review, call wake_after and end your turn instead of waiting in it.",
          ]
        : []),
      "- Work only on this task. You can't create sub sessions of your own; use your provider's own subagents for parallel work within a turn.",
      ...(owner.node ? [nodeNote(owner.node, owner.output ? "output" : "report")] : []),
    ].join("\n"),
    renderBriefSections(brief),
    ...(owner.output ? [`## Output\n${renderOutputFields(owner.output)}`] : []),
  ].join("\n\n");
}

/** Where a sub session on a node runs, and how its work outlives the session. */
function nodeNote(node: BriefNode, handBack: "report" | "output"): string {
  const pushes = `Work on your own branch of the repository the brief names, and commit and push at each milestone, naming the branch and its last pushed commit in every ${handBack}, so your work survives if this session is lost.`;
  switch (node.kind) {
    case "airlock":
      return `- You run as an Airlock task on ${node.name}, on a runner with no credentials: you read public GitHub only, and every comment, issue, or pull request you propose waits for the user's approval in Airlock. Propose your changes there rather than pushing, and name each proposal in your report.`;
    case "asg": {
      const grants = node.grants?.length
        ? ` It may also, as the user, ${node.grants.join("; ")}: send those requests without credentials, and its network adds them, while every other request there is refused.`
        : "";
      return `- You run on ${node.name}, a sandbox microVM with no credentials, in an empty folder of your own. Its network reaches Copilot, the repositories ${(node.repositories ?? []).join(", ")} on github.com, which git clones over HTTPS without credentials, and only the other hosts it allows.${grants} You can't push: hand back changes as a patch field from git diff, naming the commit you started from.`;
    }
    default:
      return `- You run on ${node.name}, a separate machine, in an empty folder of your own. ${pushes}`;
  }
}

/** The brief's own sections, as its sub session and an owner taking the task over read them. */
export function renderBriefSections(brief: SubSessionBrief): string {
  return [
    ["Goal", brief.goal],
    ["Context", brief.context],
    ["Deliverable", brief.deliverable],
    [
      "Acceptance criteria",
      brief.acceptanceCriteria.map((criterion) => `- ${criterion}`).join("\n"),
    ],
    ["Boundaries", brief.boundaries],
    ["Reporting", brief.reporting],
  ]
    .filter((section): section is [string, string] => Boolean(section[1]))
    .map(([title, body]) => `## ${title}\n${body}`)
    .join("\n\n");
}

type SubSessionReport = {
  outcome: "completed" | "failed" | "interrupted";
  report: string;
  externalWrites?: string[];
  /** An interrupted sub session's brief, so its owner can redo the task elsewhere. */
  brief?: string;
};

/**
 * What a sub session's finished execution tells its owner: its final answer or its error, with
 * the external writes it made since its last report. An execution with no answer, or one of
 * exactly `NO_UPDATE`, tells it nothing unless it made external writes, which its owner reviews.
 */
export function subSessionReport(
  completion: SessionCompletion,
  externalWrites: readonly string[] = [],
): SubSessionReport | undefined {
  const writes = externalWrites.length > 0 ? { externalWrites: [...externalWrites] } : {};
  if (completion.status === "failed") {
    const report =
      completion.error?.trim() || completion.response?.trim() || "It stopped without saying why.";
    return { outcome: "failed", report: clip(report), ...writes };
  }
  const answer = completion.status === "completed" ? completion.response?.trim() : undefined;
  if (answer && answer !== NO_UPDATE)
    return { outcome: "completed", report: clip(answer), ...writes };
  if (externalWrites.length === 0) return undefined;
  return { outcome: "completed", report: "It had nothing else to report.", ...writes };
}

/**
 * What an owner hears when a sub session's run stopped before it could finish: Agent Teams
 * restarted, or its node went out of reach. Its brief comes back with it, since the run may need
 * redoing elsewhere.
 */
export function interruptedReport(
  reason: string,
  brief: SubSessionBrief | undefined,
  externalWrites: readonly string[] = [],
): SubSessionReport {
  return {
    outcome: "interrupted",
    report: clip(reason),
    ...(externalWrites.length > 0 ? { externalWrites: [...externalWrites] } : {}),
    ...(brief ? { brief: clip(renderBriefSections(brief)) } : {}),
  };
}

/**
 * One line about an owner's sub sessions: how many it has, how many are at work, and how many
 * run on each node, such as "3 sub sessions · 1 working · 2 on brchen-db3".
 */
export function describeSubSessions(
  subSessions: readonly { working: boolean; node?: string }[],
): string {
  const count = subSessions.length;
  const working = subSessions.filter((subSession) => subSession.working).length;
  const byNode = new Map<string, number>();
  for (const { node } of subSessions) {
    if (node !== undefined) byNode.set(node, (byNode.get(node) ?? 0) + 1);
  }
  return [
    `${count} sub session${count === 1 ? "" : "s"}`,
    ...(working > 0 ? [`${working} working`] : []),
    ...[...byNode].map(([node, onNode]) => `${onNode} on ${node}`),
  ].join(" · ");
}

/** How far back the history of sub sessions is counted. */
export const SUB_SESSION_HISTORY_MS = 7 * 24 * 60 * 60_000;

/** A sub session as its history keeps it, including after it closes. */
export type SubSessionRecord = {
  sessionId: string;
  ownerSessionId: string;
  /** The team its owner belonged to when it was created. */
  teamId?: string;
  /** The node it ran on; absent when it ran on this machine. */
  node?: string;
  name?: string;
  createdAt: string;
  closedAt?: string;
};

/** How many sub sessions opened and closed in a period. */
export type SubSessionCounts = { created: number; closed: number };

/**
 * How sub sessions were used: those created and closed in the last day and the last week, and
 * how many each owner created in the week, most first.
 */
export function countSubSessionUse(
  records: readonly SubSessionRecord[],
  now: Date,
): {
  day: SubSessionCounts;
  week: SubSessionCounts;
  byOwner: { ownerSessionId: string; teamId?: string; created: number }[];
} {
  const dayStart = now.getTime() - 24 * 60 * 60_000;
  const weekStart = now.getTime() - SUB_SESSION_HISTORY_MS;
  const within = (at: string | undefined, start: number) =>
    at !== undefined && Date.parse(at) >= start;
  const counts = (start: number): SubSessionCounts => ({
    created: records.filter(({ createdAt }) => within(createdAt, start)).length,
    closed: records.filter(({ closedAt }) => within(closedAt, start)).length,
  });
  const byOwner = new Map<string, { ownerSessionId: string; teamId?: string; created: number }>();
  for (const { ownerSessionId, teamId, createdAt } of records) {
    if (!within(createdAt, weekStart)) continue;
    const owner = byOwner.get(ownerSessionId) ?? {
      ownerSessionId,
      ...(teamId ? { teamId } : {}),
      created: 0,
    };
    byOwner.set(ownerSessionId, { ...owner, created: owner.created + 1 });
  }
  return {
    day: counts(dayStart),
    week: counts(weekStart),
    byOwner: [...byOwner.values()].sort(
      (left, right) =>
        right.created - left.created || left.ownerSessionId.localeCompare(right.ownerSessionId),
    ),
  };
}

function clip(text: string): string {
  return text.length <= REPORT_MAX_LENGTH
    ? text
    : `${text.slice(0, REPORT_MAX_LENGTH)}\n\n(The report was cut at ${REPORT_MAX_LENGTH} characters.)`;
}
