import { describe, expect, test } from "bun:test";
import type { TeamConversationMessage, TeamMessage } from "@teams/model";
import { teamTask } from "@teams/model/testFixtures";
import {
  pendingRequestRow,
  threadParticipants,
  threadRows,
  transcriptDayLabel,
  transcriptRows,
  viewNeedsOlderHistory,
  type AgentRunEntry,
  type TranscriptRow,
} from "./transcriptRows";

// Local wall-clock times keep day boundaries independent of the test machine's time zone.
function at(day: number, hour: number, minute: number): string {
  return new Date(2026, 8, day, hour, minute).toISOString();
}

function agentPost(
  sequence: number,
  agentId: string,
  timestamp = at(26, 10, sequence),
  content = `Update ${sequence}`,
): TeamConversationMessage {
  const sender = { type: "agent", agentId } as const;
  return { id: `${sequence}`, sequence, timestamp, sender, content };
}

function userPost(sequence: number, timestamp = at(26, 10, sequence)): TeamMessage {
  return { id: `${sequence}`, sequence, timestamp, sender: { type: "user" }, content: "Thanks" };
}

function event(
  sequence: number,
  content: Extract<TeamMessage, { sender: { type: "system" } }>["content"],
): TeamMessage {
  return {
    id: `${sequence}`,
    sequence,
    timestamp: at(26, 9, 0),
    sender: { type: "system" },
    content,
  };
}

const lead = { id: "lead", name: "Lead" };
const members = [
  { id: "engine", name: "Engine" },
  { id: "files", name: "Files" },
];
// The sequences of the questions the team stores as pending.
const pendingOf = (sequences: number[]) => sequences.map((sequence) => ({ sequence }));
const rowsOf = (messages: TeamMessage[], unreadAfter?: number, pending: number[] = []) =>
  transcriptRows(messages, { lead, members, unreadAfter, pendingRequests: pendingOf(pending) });

const rowIds = (rows: TranscriptRow[]) =>
  rows.map((row) => {
    switch (row.type) {
      case "user":
        return [row.message.id];
      case "agent":
        return row.entries.map(({ message }) => message.id);
      case "system":
        return row.messages.map(({ id }) => id);
      case "thread":
        return row.thread.replies.map(({ id }) => id);
    }
  });

/** The entries of a transcript that is one agent's run. */
function runOf(messages: TeamMessage[], pending: number[] = []): AgentRunEntry[] {
  const [row] = rowsOf(messages, undefined, pending);
  if (row?.type !== "agent") throw new Error("Expected an agent run.");
  return row.entries;
}

const member = { teamId: "team", id: "files", name: "Files" };

describe("transcript rows", () => {
  test("one agent's consecutive messages share a row", () => {
    const messages = [
      agentPost(1, "engine", at(26, 10, 0)),
      agentPost(2, "engine", at(26, 10, 9)),
      agentPost(3, "lead", at(26, 10, 10)),
      agentPost(4, "engine", at(26, 10, 11)),
    ];
    expect(rowIds(rowsOf(messages))).toEqual([["1", "2"], ["3"], ["4"]]);
  });

  test("a run breaks after ten minutes, at midnight, and where unread messages begin", () => {
    expect(
      rowIds(
        rowsOf([agentPost(1, "engine", at(26, 10, 0)), agentPost(2, "engine", at(26, 10, 11))]),
      ),
    ).toEqual([["1"], ["2"]]);
    expect(
      rowIds(
        rowsOf([agentPost(1, "engine", at(26, 23, 58)), agentPost(2, "engine", at(27, 0, 3))]),
      ),
    ).toEqual([["1"], ["2"]]);
    expect(
      rowIds(
        rowsOf([agentPost(1, "engine", at(26, 10, 0)), agentPost(2, "engine", at(26, 10, 1))], 1),
      ),
    ).toEqual([["1"], ["2"]]);
  });

  test("a row keeps its first message's identity as later messages join it", () => {
    const rows = rowsOf([agentPost(1, "engine"), agentPost(2, "engine")]);
    expect(rows.map(({ key }) => key)).toEqual(["1"]);
  });

  test("user messages stand alone", () => {
    const messages = [userPost(1, at(26, 10, 0)), userPost(2, at(26, 10, 1))];
    expect(rowIds(rowsOf(messages))).toEqual([["1"], ["2"]]);
  });

  test("membership changes merge while a question remains an ordinary agent message", () => {
    const messages = [
      event(1, { type: "member_joined", member }),
      event(2, { type: "member_joined", member: { ...member, id: "engine", name: "Engine" } }),
      { ...agentPost(3, "lead", at(26, 9, 1)), request: true as const },
    ];
    expect(rowIds(rowsOf(messages))).toEqual([["1", "2"], ["3"]]);
  });

  test("only consecutive artifact shares from the same agent merge", () => {
    const artifact = { file: { kind: "machine" as const, path: "/plan.md" }, title: "Plan" };
    const messages = ["engine", "engine", "files", undefined, undefined].map((agentId, index) =>
      event(index + 1, {
        type: "artifact_shared",
        actor: agentId ? { type: "agent", agentId } : { type: "user" },
        artifact,
      }),
    );
    expect(rowIds(rowsOf(messages))).toEqual([["1", "2"], ["3"], ["4"], ["5"]]);
  });
});

describe("transcript dividers", () => {
  test("a day divider precedes the first row and each row that begins a new day", () => {
    const rows = rowsOf([
      agentPost(1, "engine", at(26, 23, 50)),
      userPost(2, at(26, 23, 55)),
      agentPost(3, "engine", at(27, 0, 5)),
    ]);
    expect(rows.map(({ divider }) => divider?.day?.getDate())).toEqual([26, undefined, 27]);
  });

  test("the New rule precedes the first unread row, unless nothing loaded comes before it", () => {
    const messages = [userPost(1), agentPost(2, "lead"), agentPost(3, "lead")];
    expect(rowsOf(messages, 2).map(({ divider }) => divider?.unread ?? false)).toEqual([
      false,
      false,
      true,
    ]);
    expect(rowsOf(messages, 0).some(({ divider }) => divider?.unread)).toBe(false);
  });

  test("a day and the unread messages beginning together share one divider", () => {
    const rows = rowsOf(
      [agentPost(1, "lead", at(26, 18, 0)), agentPost(2, "lead", at(27, 8, 0))],
      1,
    );
    expect(rows[1]!.divider).toEqual({ day: new Date(at(27, 8, 0)), unread: true });
  });
});

describe("agent run entries", () => {
  test("an entry names who it wakes, and none when it's for the user", () => {
    const addressee = (agentId: string, content: string) =>
      runOf([agentPost(1, agentId, undefined, content)])[0]!.addressee;
    expect(addressee("lead", "@engine Build the lift.")).toBe("Engine");
    expect(addressee("engine", "Lift built.")).toBe("Lead");
    expect(addressee("lead", "@everyone Standup.")).toBe("Everyone");
    expect(addressee("lead", "The lift is ready.")).toBeUndefined();
  });

  test("a connector's reply names the agent who asked as its addressee", () => {
    const reply = (askedBy?: string): TeamMessage => ({
      id: "1",
      sequence: 1,
      timestamp: at(26, 10, 1),
      sender: { type: "connector", connectorId: "bryanbot" },
      content: "Posted.",
      ...(askedBy ? { askedBy } : {}),
    });
    expect(runOf([reply("engine")])[0]!.addressee).toBe("Engine");
    expect(runOf([reply()])[0]!.addressee).toBe("Lead");
  });

  test("the body drops the mentions it opens with, since the addressee names them", () => {
    const [entry] = runOf([agentPost(1, "lead", undefined, "@engine Build the lift.")]);
    expect(entry!.body).toBe("Build the lift.");
    expect(entry!.message.content).toBe("@engine Build the lift.");
  });

  test("only a run's first message names its author", () => {
    const run = runOf([agentPost(1, "lead"), agentPost(2, "lead")]);
    expect(run.map(({ startsRun }) => startsRun)).toEqual([true, false]);
  });

  test("after the first, a header appears only when the addressee changes or the lead asks", () => {
    const run = runOf([
      agentPost(1, "lead", undefined, "@engine Build the lift."),
      agentPost(2, "lead", undefined, "@engine Then the stairs."),
      agentPost(3, "lead", undefined, "@files Index the plans."),
      { ...agentPost(4, "lead", undefined, "@files Which plan?"), request: true },
    ]);
    expect(run.map(({ showHeader }) => showHeader)).toEqual([true, false, true, true]);
  });

  test("coordination between agents collapses; messages for the user and requests stay whole", () => {
    const run = runOf([
      agentPost(1, "lead", undefined, "@engine Build the lift."),
      agentPost(2, "lead", undefined, "The lift is ready."),
      { ...agentPost(3, "lead", undefined, "@engine Which floor?"), request: true },
    ]);
    expect(run.map(({ collapsible }) => collapsible)).toEqual([true, false, false]);
  });

  test("a question pends exactly while the team stores it as pending", () => {
    const asked = { ...agentPost(1, "lead"), request: true as const };
    expect(runOf([asked], [1])[0]!.request).toBe("pending");
    expect(runOf([asked, userPost(3)])[0]!.request).toBe("replied");
    // A later message never settles a question the team still stores as pending.
    expect(runOf([asked, userPost(3)], [1])[0]!.request).toBe("pending");
  });

  test("a later request pends while an earlier reply keeps acknowledging its own", () => {
    const rows = rowsOf(
      [
        { ...agentPost(1, "lead"), request: true },
        userPost(3),
        { ...agentPost(4, "lead"), request: true },
      ],
      undefined,
      [4],
    );
    const requests = rows.flatMap((row) =>
      row.type === "agent" ? row.entries.map(({ request }) => request) : [],
    );
    expect(requests).toEqual(["replied", "pending"]);
  });

  test("the first acknowledgement after a request says whether the user replied or the lead resolved it", () => {
    const asked = (sequence: number) => ({
      ...agentPost(sequence, "lead"),
      request: true as const,
    });
    const rows = rowsOf([
      asked(1),
      event(2, { type: "requests_resolved" }),
      asked(3),
      userPost(4),
      event(5, { type: "requests_resolved" }),
    ]);
    const requests = rows.flatMap((row) =>
      row.type === "agent" ? row.entries.map(({ request }) => request) : [],
    );
    expect(requests).toEqual(["answered", "replied"]);
  });
});

describe("your messages view", () => {
  const yours = (messages: TeamMessage[], unreadAfter?: number) =>
    transcriptRows(messages, { lead, members, unreadAfter, pendingRequests: [], view: "yours" });

  test("shows the user's messages and agent messages for them", () => {
    const messages = [
      userPost(1),
      agentPost(2, "lead", undefined, "The lift is ready."),
      agentPost(3, "lead", undefined, "@engine Build the stairs."),
      agentPost(4, "lead", undefined, "@everyone Standup."),
      agentPost(5, "engine", undefined, "Stairs built."),
      event(6, { type: "member_joined", member }),
    ];
    expect(rowIds(yours(messages))).toEqual([["1"], ["2"]]);
  });

  test("a request stays, even when it also addresses agents", () => {
    const asked = {
      ...agentPost(1, "lead", undefined, "@engine Which floor?"),
      request: true as const,
    };
    expect(rowIds(yours([asked]))).toEqual([["1"]]);
  });

  test("an agent's messages for the user form one run across the coordination between them", () => {
    const rows = yours([
      agentPost(1, "lead", undefined, "The lift is ready."),
      agentPost(2, "engine", undefined, "Stairs next?"),
      agentPost(3, "lead", undefined, "@engine Yes."),
      agentPost(4, "lead", undefined, "The stairs are next."),
    ]);
    expect(rowIds(rows)).toEqual([["1", "4"]]);
  });

  test("the New rule precedes the first unread message the view shows", () => {
    const rows = yours(
      [
        userPost(1),
        agentPost(2, "lead", undefined, "@engine Build the lift."),
        agentPost(3, "lead", undefined, "The lift is ready."),
      ],
      1,
    );
    expect(rows.map(({ divider }) => divider?.unread ?? false)).toEqual([false, true]);
  });

  test("a connector's messages run under its own identity and always reach the user", () => {
    const relay = (sequence: number): TeamMessage => ({
      id: `${sequence}`,
      sequence,
      timestamp: at(26, 10, sequence),
      sender: { type: "connector", connectorId: "bryanbot" },
      content: `Slack update ${sequence}`,
    });
    const rows = yours([relay(1), relay(2), agentPost(3, "engine", undefined, "@lead noted")]);
    expect(rows).toMatchObject([{ type: "agent", agentId: "bryanbot" }]);
    expect(rowIds(rows)).toEqual([["1", "2"]]);
  });

  test("a connector's run names each new person it relays", () => {
    const relay = (sequence: number, requester: string): TeamMessage => ({
      id: `${sequence}`,
      sequence,
      timestamp: at(26, 10, sequence),
      sender: { type: "connector", connectorId: "bryanbot" },
      content: `Slack update ${sequence}`,
      origin: { kind: "slack", requester: { id: requester, isOwner: requester === "owner" } },
    });
    const [row] = yours([relay(1, "owner"), relay(2, "owner"), relay(3, "alex")]);
    if (row?.type !== "agent") throw new Error("Expected a connector run.");
    expect(row.entries.map(({ showHeader }) => showHeader)).toEqual([true, false, true]);
  });
});

describe("threads", () => {
  function reply(
    sequence: number,
    threadSequence: number,
    agentId?: string,
    content = `Reply ${sequence}`,
  ): TeamConversationMessage {
    const base = agentId ? agentPost(sequence, agentId, undefined, content) : userPost(sequence);
    return { ...(base as TeamConversationMessage), threadSequence };
  }
  const threadOfRow = (row: TranscriptRow | undefined) => {
    if (row?.type === "user") return row.thread;
    if (row?.type === "agent") return row.entries[0]!.thread;
    if (row?.type === "thread") return row.thread;
  };
  const replyIds = (row: TranscriptRow | undefined) =>
    threadOfRow(row)?.replies.map(({ id }) => id);

  test("replies right below their top-level message join its row's thread", () => {
    const rows = rowsOf([userPost(1), reply(2, 1, "lead"), reply(3, 1, "engine")]);
    expect(rowIds(rows)).toEqual([["1"]]);
    expect(replyIds(rows[0])).toEqual(["2", "3"]);
  });

  test("an agent's run holds the threads of each of its messages", () => {
    const rows = rowsOf([agentPost(1, "lead"), agentPost(2, "lead"), reply(3, 1, "engine")]);
    expect(rowIds(rows)).toEqual([["1", "2"]]);
    expect(replyIds(rows[0])).toEqual(["3"]);
  });

  test("replies separated from their thread form one thread row where they arrive", () => {
    const rows = rowsOf([
      userPost(1),
      agentPost(2, "engine"),
      reply(3, 1, "lead"),
      reply(4, 1, "engine"),
    ]);
    expect(rowIds(rows)).toEqual([["1"], ["2"], ["3", "4"]]);
    expect(rows[2]).toMatchObject({ type: "thread", root: { id: "1" } });
    expect(replyIds(rows[0])).toEqual(["3", "4"]);
  });

  test("replies to different threads interleave as separate thread rows", () => {
    const rows = rowsOf([userPost(1), userPost(2), reply(3, 1), reply(4, 2), reply(5, 1)]);
    expect(rowIds(rows)).toEqual([["1"], ["2"], ["3"], ["4"], ["5"]]);
    expect(replyIds(rows[0])).toEqual(["3", "5"]);
  });

  test("unread replies begin below the New rule, even right below their thread", () => {
    const rows = rowsOf([userPost(1), reply(2, 1, "lead")], 1);
    expect(rowIds(rows)).toEqual([["1"], ["2"]]);
    expect(rows[1]).toMatchObject({ type: "thread", divider: { unread: true } });
  });

  test("a thread row names its top-level message only once that is loaded", () => {
    const [row] = rowsOf([reply(5, 1, "lead")]);
    expect(row).toMatchObject({ type: "thread", thread: { sequence: 1 } });
    expect(row).not.toHaveProperty("root");
  });

  test("a question in a thread pends while stored, and a reply in that thread settles it", () => {
    const asked = { ...reply(3, 1, "lead"), request: true as const };
    const pending = rowsOf(
      [userPost(1), agentPost(2, "engine"), asked, userPost(4)],
      undefined,
      [3],
    );
    expect(threadOfRow(pending[0])?.request).toBe("pending");
    expect(threadOfRow(pending[2])?.request).toBe("pending");
    const acknowledged = rowsOf([userPost(1), agentPost(2, "engine"), asked, reply(4, 1)]);
    expect(threadOfRow(acknowledged[2])?.request).toBe("replied");
  });

  test("a thread question the earlier rule settled with a top-level reply reads Replied", () => {
    const asked = { ...reply(3, 1, "engine"), request: true as const };
    const rows = rowsOf([userPost(1), agentPost(2, "engine"), asked, userPost(4)]);
    expect(threadOfRow(rows[0])?.request).toBe("replied");
    expect(threadOfRow(rows[2])?.request).toBe("replied");
  });

  test("a question replaced in its thread before anyone answered has no state", () => {
    const asked = (sequence: number) => ({ ...reply(sequence, 1, "lead"), request: true as const });
    const rows = threadRows([userPost(1), asked(2), asked(3)], 1, {
      lead,
      members,
      pendingRequests: pendingOf([3]),
    });
    const requests = rows.flatMap((row) =>
      row.type === "agent" ? row.entries.map(({ request }) => request) : [],
    );
    expect(requests).toEqual([undefined, "pending"]);
  });

  test("your messages view keeps replies for the user and leaves coordination out", () => {
    const rows = transcriptRows(
      [
        userPost(1),
        agentPost(2, "engine"),
        reply(3, 1, "lead", "@engine Take this."),
        reply(4, 1, "lead", "It's done."),
      ],
      { lead, members, pendingRequests: [], view: "yours" },
    );
    expect(rowIds(rows)).toEqual([["1"]]);
    expect(replyIds(rows[0])).toEqual(["3", "4"]);
  });

  test("a thread's own rows begin with its top-level message and group replies as runs", () => {
    const messages = [
      userPost(1),
      agentPost(2, "engine"),
      reply(3, 1, "lead"),
      reply(4, 1, "lead"),
      reply(5, 1),
      reply(6, 2, "lead"),
    ];
    const rows = threadRows(messages, 1, { lead, members, pendingRequests: [] });
    expect(rowIds(rows)).toEqual([["1"], ["3", "4"], ["5"]]);
    expect(rows.every((row) => threadOfRow(row) === undefined)).toBe(true);
  });

  test("participants are listed once each, most recent first", () => {
    const participants = threadParticipants([
      reply(2, 1, "lead"),
      reply(3, 1, "engine"),
      reply(4, 1, "lead"),
      reply(5, 1),
    ]);
    expect(participants).toEqual([
      { type: "user" },
      { type: "agent", agentId: "lead" },
      { type: "agent", agentId: "engine" },
    ]);
  });

  describe("a task's thread", () => {
    const opened = (sequence: number, taskId: string) =>
      event(sequence, {
        type: "task_opened",
        taskId,
        title: `Task ${taskId}`,
        actor: { type: "agent", agentId: "lead" },
      });
    const tasks = [
      teamTask("t1", { assigneeId: "engine", threadSequence: 1 }),
      teamTask("t2", { position: 1, threadSequence: 2 }),
    ];

    test("each opening note with replies summarizes them, and quiet ones by one agent merge", () => {
      const rows = transcriptRows(
        [
          opened(1, "t1"),
          opened(2, "t2"),
          reply(3, 2, "engine"),
          opened(5, "t5"),
          opened(6, "t6"),
          reply(4, 1, "engine"),
        ],
        { lead, members, tasks, pendingRequests: [] },
      );
      expect(rowIds(rows)).toEqual([["1"], ["2"], ["5", "6"], ["4"]]);
      expect(rows[1]).toMatchObject({ type: "system", thread: { sequence: 2 } });
      expect(rows[1]!.type === "system" && rows[1].thread?.replies.map(({ id }) => id)).toEqual([
        "3",
      ]);
      expect(rows[2]).not.toHaveProperty("thread");
      expect(rows[3]).toMatchObject({ type: "thread", root: { id: "1" } });
    });

    test("an agent's message there names the assignee it wakes, or the lead without one", () => {
      const rows = threadRows([opened(1, "t1"), reply(2, 1, "lead", "How's it going?")], 1, {
        lead,
        members,
        tasks,
        pendingRequests: [],
      });
      expect(rows[1]).toMatchObject({ type: "agent", entries: [{ addressee: "Engine" }] });
      const unassigned = threadRows([opened(2, "t2"), reply(3, 2, "engine", "I can take it.")], 2, {
        lead,
        members,
        tasks,
        pendingRequests: [],
      });
      expect(unassigned[1]).toMatchObject({ type: "agent", entries: [{ addressee: "Lead" }] });
    });

    test("a task's thread shows its coordination whole, which another thread's view collapses", () => {
      const context = { lead, members, tasks, pendingRequests: [] };
      const collapsible = (rows: TranscriptRow[]) =>
        rows.flatMap((row) =>
          row.type === "agent" ? row.entries.map(({ collapsible }) => collapsible) : [],
        );
      const ask = (sequence: number, root: number) =>
        reply(sequence, root, "lead", "@engine Build the lift.");
      expect(collapsible(threadRows([opened(1, "t1"), ask(2, 1)], 1, context))).toEqual([false]);
      expect(collapsible(threadRows([agentPost(7, "lead"), ask(8, 7)], 7, context))).toEqual([
        false,
        true,
      ]);
    });

    test("the server's notes stay in their thread, unauthored, and stand alone in its view", () => {
      const ended = {
        ...event(4, {
          type: "task_turn_ended",
          taskId: "t1",
          agentId: "engine",
          outcome: "failed",
        }),
        threadSequence: 1,
      };
      const messages = [opened(1, "t1"), reply(2, 1, "engine"), userPost(3), ended];
      const rows = transcriptRows(messages, { lead, members, tasks, pendingRequests: [] });
      expect(rowIds(rows)).toEqual([["1"], ["3"], ["4"]]);
      expect(rows[0]!.type === "system" && rows[0].thread?.replies.map(({ id }) => id)).toEqual([
        "2",
        "4",
      ]);
      expect(rows[2]).toMatchObject({ type: "thread", root: { id: "1" } });
      expect(threadParticipants([reply(2, 1, "engine"), ended])).toEqual([
        { type: "agent", agentId: "engine" },
      ]);
      const own = threadRows(messages, 1, { lead, members, tasks, pendingRequests: [] });
      expect(rowIds(own)).toEqual([["1"], ["2"], ["4"]]);
      expect(own[2]).toMatchObject({ type: "system", messages: [{ id: "4" }] });
    });
  });
});

describe("needs your reply view", () => {
  const requests = (messages: TeamMessage[], pending: number[]) =>
    transcriptRows(messages, {
      lead,
      members,
      pendingRequests: pendingOf(pending),
      view: "requests",
    });
  const question = (sequence: number, threadSequence?: number): TeamConversationMessage => ({
    ...agentPost(sequence, "lead", undefined, `Question ${sequence}?`),
    request: true,
    ...(threadSequence === undefined ? {} : { threadSequence }),
  });

  test("shows the questions the team stores as pending and nothing else", () => {
    const rows = requests(
      [
        question(1),
        userPost(2),
        question(3),
        agentPost(4, "lead", undefined, "The lift is ready."),
        agentPost(5, "engine"),
        event(6, { type: "member_joined", member }),
        question(7, 5),
      ],
      [3, 7],
    );
    expect(rowIds(rows)).toEqual([["3"], ["7"]]);
  });

  test("a pending question in a thread shows as that thread's row", () => {
    const rows = requests(
      [userPost(1), agentPost(2, "engine"), question(3, 1), question(4, 1)],
      [4],
    );
    expect(rowIds(rows)).toEqual([["4"]]);
    expect(rows).toMatchObject([
      { type: "thread", root: { id: "1" }, thread: { sequence: 1, request: "pending" } },
    ]);
  });

  test("a thread question the earlier rule settled with a top-level reply stays out", () => {
    expect(rowIds(requests([userPost(1), question(2, 1), userPost(3)], []))).toEqual([]);
  });
  test("needs older history only until every pending question is loaded", () => {
    const loaded = [agentPost(5, "engine"), question(6)];
    const pending = (...sequences: number[]) =>
      sequences.map((sequence) => ({ sequence, agentId: "lead" }));
    expect(viewNeedsOlderHistory(loaded, "requests", pending(3, 6))).toBe(true);
    expect(viewNeedsOlderHistory(loaded, "requests", pending(6))).toBe(false);
    expect(viewNeedsOlderHistory([], "requests", pending(6))).toBe(true);
    expect(viewNeedsOlderHistory(loaded, "requests", [])).toBe(false);
    expect(viewNeedsOlderHistory(loaded, "yours", [])).toBe(true);
  });
});

describe("pending request row", () => {
  const rows = rowsOf([
    userPost(1),
    agentPost(2, "lead"),
    { ...agentPost(3, "lead"), request: true },
  ]);

  test("locates the canonical pending question within an agent run", () => {
    expect(pendingRequestRow(rows, 3)).toEqual({ sequence: 3, index: 1 });
  });

  test("has no placement after acknowledgement or outside loaded history", () => {
    expect(pendingRequestRow(rows, null)).toBeUndefined();
    expect(pendingRequestRow(rows, 9)).toBeUndefined();
  });
});

describe("transcript day labels", () => {
  const now = new Date(2026, 8, 28, 20, 0);

  test("recent days are named relatively and older ones in full", () => {
    expect(transcriptDayLabel(new Date(2026, 8, 28, 1, 0), now)).toBe("Today");
    expect(transcriptDayLabel(new Date(2026, 8, 27, 23, 0), now)).toBe("Yesterday");
    expect(transcriptDayLabel(new Date(2026, 8, 26, 8, 0), now)).toContain("September 26");
  });

  test("a day from another year includes the year", () => {
    expect(transcriptDayLabel(new Date(2025, 8, 26, 8, 0), now)).toContain("2025");
  });
});
