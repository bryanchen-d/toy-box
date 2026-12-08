// The outputs quarantined sub sessions submit, and the user's decision on each. An output reaches
// an agent only when the user hands it over, and then in Security's untrusted-content envelope,
// which screens it on the way in.

import { getStateDatabase } from "@/server/database";
import { receiveUntrustedContent } from "@security/server";
import { deliverSessionMessage } from "@sessions/server/runtime";
import type { SessionSystemMessage } from "@sessions/model";
import { broadcast } from "@workspace/server/events";
import type {
  DecideOutputInput,
  OutputFields,
  OutputValues,
  SubSessionOutput,
} from "../model/outputs";
import { getPersistedWorker } from "./database";

/** How long the Review panel keeps showing an output the user decided on. */
const DECIDED_SHOWN_MS = 7 * 24 * 60 * 60_000;
const LISTED_OUTPUTS = 100;

type OutputRow = {
  id: number;
  session_id: string;
  name: string | null;
  team_id: string;
  owner_session_id: string;
  deliver_to: string;
  fields: string;
  output_values: string;
  external_writes: string;
  status: SubSessionOutput["status"];
  handed_to: string | null;
  created_at: number;
  decided_at: number | null;
};

/** Stores a validated output, pending the user's review, and announces it to every client. */
export async function storeOutput(
  output: Pick<
    SubSessionOutput,
    "sessionId" | "name" | "teamId" | "ownerSessionId" | "deliverTo" | "externalWrites"
  > & { fields: OutputFields; values: OutputValues },
): Promise<SubSessionOutput> {
  const db = await getStateDatabase();
  const [row] = await db<OutputRow[]>`
    INSERT INTO sub_session_outputs ${db({
      session_id: output.sessionId,
      name: output.name ?? null,
      team_id: output.teamId,
      owner_session_id: output.ownerSessionId,
      deliver_to: output.deliverTo,
      fields: JSON.stringify(output.fields),
      output_values: JSON.stringify(output.values),
      external_writes: JSON.stringify(output.externalWrites),
      status: "pending",
      created_at: Date.now(),
    })}
    RETURNING *
  `;
  return published(outputFromRow(row!));
}

/** Adds the external writes a sub session made after its latest output to that output. */
export async function attachLateWrites(
  sessionId: string,
  writes: readonly string[],
): Promise<void> {
  if (writes.length === 0) return;
  const db = await getStateDatabase();
  const [latest] = await db<OutputRow[]>`
    SELECT * FROM sub_session_outputs WHERE session_id = ${sessionId}
    ORDER BY id DESC LIMIT 1
  `;
  if (!latest) return;
  const externalWrites = [...(JSON.parse(latest.external_writes) as string[]), ...writes];
  const [row] = await db<OutputRow[]>`
    UPDATE sub_session_outputs SET external_writes = ${JSON.stringify(externalWrites)}
    WHERE id = ${latest.id} RETURNING *
  `;
  if (row) published(outputFromRow(row));
}

/** A team's outputs, newest first: every pending one, and those decided in the last week. */
export async function listTeamOutputs(
  teamId: string,
  now = new Date(),
): Promise<SubSessionOutput[]> {
  const db = await getStateDatabase({ createIfMissing: false });
  if (!db) return [];
  const rows = await db<OutputRow[]>`
    SELECT * FROM sub_session_outputs
    WHERE team_id = ${teamId}
      AND (status = 'pending' OR decided_at >= ${now.getTime() - DECIDED_SHOWN_MS})
    ORDER BY id DESC LIMIT ${LISTED_OUTPUTS}
  `;
  return rows.map(outputFromRow);
}

/**
 * The user hands a pending output to an agent of its team, or rejects it. The decision commits
 * first, so a second click can't deliver it twice; a hand-over that can't be delivered is undone.
 */
export async function decideOutput(input: DecideOutputInput): Promise<SubSessionOutput> {
  const db = await getStateDatabase();
  const [current] = await db<OutputRow[]>`
    SELECT * FROM sub_session_outputs WHERE id = ${input.outputId}
  `;
  if (!current) throw new Error(`Output ${input.outputId} doesn't exist.`);
  const output = outputFromRow(current);
  const agent = input.decision === "hand_over" ? await getPersistedWorker(input.agentId) : null;
  if (input.decision === "hand_over" && (agent?.type !== "team" || agent.teamId !== output.teamId))
    throw new Error("An output can be handed only to an agent of its own team.");

  const [claimed] = await db<OutputRow[]>`
    UPDATE sub_session_outputs SET ${db({
      status: input.decision === "hand_over" ? "handed_over" : "rejected",
      handed_to: input.decision === "hand_over" ? input.agentId : null,
      decided_at: Date.now(),
    })}
    WHERE id = ${output.id} AND status = 'pending'
    RETURNING *
  `;
  if (!claimed) throw new Error(`Output ${output.id} was already decided.`);
  const decided = published(outputFromRow(claimed));

  const about = {
    type: "sub_session_output" as const,
    sessionId: output.sessionId,
    name: output.name ?? "Sub session",
    outputId: output.id,
  };
  if (input.decision === "reject") {
    await tell(output.ownerSessionId, { ...about, event: "rejected" });
    return decided;
  }
  try {
    const envelope = await receiveUntrustedContent(input.agentId, {
      source: `output ${output.id} of the sandbox sub session ${JSON.stringify(about.name)}, which the user reviewed`,
      text: JSON.stringify(output.values, null, 2),
    });
    await deliverSessionMessage(input.agentId, {
      systemMessage: { ...about, event: "handed_over", output: envelope },
      immediate: true,
    });
  } catch (error) {
    const [restored] = await db<OutputRow[]>`
      UPDATE sub_session_outputs SET status = 'pending', handed_to = NULL, decided_at = NULL
      WHERE id = ${output.id} RETURNING *
    `;
    if (restored) published(outputFromRow(restored));
    throw error;
  }
  if (input.agentId !== output.ownerSessionId) {
    await tell(output.ownerSessionId, {
      ...about,
      event: "handed_over",
      to: agent?.name ?? "another agent",
    });
  }
  return decided;
}

/** Tells an output's owner what became of it; an owner that's gone has nothing to hear. */
async function tell(
  sessionId: string,
  systemMessage: Extract<SessionSystemMessage, { type: "sub_session_output" }>,
): Promise<void> {
  await deliverSessionMessage(sessionId, { systemMessage, immediate: true }).catch(
    (error: unknown) => console.error(`Could not tell ${sessionId} about its output:`, error),
  );
}

function published(output: SubSessionOutput): SubSessionOutput {
  broadcast({ type: "sub_session_output.upserted", output });
  return output;
}

function outputFromRow(row: OutputRow): SubSessionOutput {
  return {
    id: row.id,
    sessionId: row.session_id,
    ...(row.name ? { name: row.name } : {}),
    teamId: row.team_id,
    ownerSessionId: row.owner_session_id,
    deliverTo: row.deliver_to,
    fields: JSON.parse(row.fields) as OutputFields,
    values: JSON.parse(row.output_values) as OutputValues,
    externalWrites: JSON.parse(row.external_writes) as string[],
    status: row.status,
    ...(row.handed_to ? { handedTo: row.handed_to } : {}),
    createdAt: new Date(row.created_at).toISOString(),
    ...(row.decided_at === null ? {} : { decidedAt: new Date(row.decided_at).toISOString() }),
  };
}
