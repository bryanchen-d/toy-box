import { describe, expect, test } from "bun:test";
import { machineFile } from "@files/model";
import type {
  ArrangeTeamArtifactsInput,
  TeamAgent,
  TeamArtifact,
  TeamMember,
  TeamMessage,
} from "./index";
import {
  acknowledgesTeamRequest,
  addressableTeams,
  agentHandleFromName,
  answersTeamRequest,
  applyTeamArtifactArrangement,
  arrangeTeamArtifactsInputSchema,
  teamAudienceLabel,
  teamLead,
  teamsAddressedBy,
  teamRoutineInputSchema,
  teamSystemMessageContentSchema,
  teamTasksNeedingInput,
  teamUnreadAfter,
  editTeamInputSchema,
  markTeamReadInputSchema,
  postTeamMessageInputSchema,
  resolveTeamAudience,
  selfUpdateTeamMemberInputSchema,
  setTeamAgentStatusInputSchema,
  splitAgentMentionText,
  updateTeamInputSchema,
} from "./index";
import { teamTask } from "./testFixtures";

const members: TeamMember[] = [
  { teamId: "team", id: "critic", name: "Critic" },
  { teamId: "team", id: "builder", name: "Builder" },
];
const lead = teamLead("lead");

const user = { type: "user" } as const;
const critic = { type: "agent", agentId: "critic" } as const;
const leadSender = { type: "agent", agentId: lead.id } as const;

test("only user edits can pause or resume a team", () => {
  for (const paused of [true, false]) {
    expect(editTeamInputSchema.parse({ teamId: "team", paused })).toEqual({
      teamId: "team",
      paused,
    });
    expect(updateTeamInputSchema.safeParse({ paused }).success).toBe(false);
  }
});

function audience(content: string, sender: typeof user | typeof critic | typeof leadSender = user) {
  return resolveTeamAudience({ content, sender, lead, members });
}

describe("team delivery policy", () => {
  test("unmentioned messages route to the intrinsic lead", () => {
    expect(audience("Please review")).toEqual([lead]);
    expect(audience("Here is my review", critic)).toEqual([lead]);
    expect(audience("Here is the plan", leadSender)).toEqual([]);
  });

  test("mentions route to exact agents without waking the sender", () => {
    expect(audience("@critic Please review")).toEqual([members[0]]);
    expect(audience("@lead Please review")).toEqual([lead]);
    expect(audience("@everyone Please review")).toEqual([lead, ...members]);
    expect(audience("@critci Please review")).toEqual([]);
    expect(audience("@critic @builder please check", critic)).toEqual([members[1]]);
    expect(audience("@everyone please check", critic)).toEqual([lead, members[1]]);
    expect(audience("@builder @builder", critic)).toEqual([members[1]]);
  });

  test("a handle that names no agent addresses only where the message opens", () => {
    // Addressing only a connector wakes nobody in the team.
    expect(audience("@bryanbot post this to #dev")).toEqual([]);
    expect(audience("@lead @bryanbot post this")).toEqual([lead]);
    // Talking about one is just text, so the message routes as if it had no mentions.
    expect(audience("Can you ask @bryanbot to DM me?")).toEqual([lead]);
    expect(audience("That went through @bryanbot", critic)).toEqual([lead]);
    expect(audience("Posted through @bryanbot", leadSender)).toEqual([]);
    expect(audience("Thanks, and @critic please check the post from @bryanbot")).toEqual([
      members[0],
    ]);
  });

  test("an unmentioned connector reply wakes the agent who asked, while it's on the team", () => {
    const connector = { type: "connector", connectorId: "bryanbot" } as const;
    const reply = (content: string, askedBy?: string) =>
      resolveTeamAudience({ content, sender: connector, lead, members, askedBy });
    expect(reply("Posted.", "builder")).toEqual([members[1]]);
    expect(reply("Posted.", lead.id)).toEqual([lead]);
    // Without an asker on the team, the reply reaches the lead as any connector message does.
    expect(reply("Posted.")).toEqual([lead]);
    expect(reply("Posted.", "removed")).toEqual([lead]);
    // Mentions it opens with still decide who it wakes.
    expect(reply("@critic please check the post", "builder")).toEqual([members[0]]);
  });

  test("an unmentioned connector message wakes the connector's coordinator, unless it answers an agent", () => {
    const connector = { type: "connector", connectorId: "bryanbot" } as const;
    const message = (askedBy?: string, coordinator = "builder", content = "CI build failed") =>
      resolveTeamAudience({
        content,
        sender: connector,
        lead,
        members,
        askedBy,
        coordinators: { bryanbot: coordinator, other: "critic" },
      });
    expect(message()).toEqual([members[1]]);
    expect(message("critic")).toEqual([members[0]]);
    expect(message(lead.id)).toEqual([lead]);
    expect(message(undefined, "removed")).toEqual([lead]);
    expect(message(undefined, "builder", "@critic take this one")).toEqual([members[0]]);
    // Coordinators apply only to their connector's messages.
    expect(
      resolveTeamAudience({
        content: "Please review",
        sender: user,
        lead,
        members,
        coordinators: { bryanbot: "builder" },
      }),
    ).toEqual([lead]);
  });
  test.each<{ acknowledgedRequest: boolean; expected: TeamAgent[] }>([
    { acknowledgedRequest: true, expected: [lead, members[1]!] },
    { acknowledgedRequest: false, expected: [members[1]!] },
  ])(
    "request acknowledgement wakes the lead alongside mentions ($acknowledgedRequest)",
    ({ acknowledgedRequest, expected }) => {
      expect(
        resolveTeamAudience({
          content: "@builder use blue",
          sender: user,
          lead,
          members,
          acknowledgedRequest,
        }),
      ).toEqual(expected);
    },
  );
  test("another team reaches only the lead, whatever it mentions", () => {
    const team = { type: "team", teamId: "other", by: "lead" } as const;
    expect(
      resolveTeamAudience({ content: "@critic @everyone go", sender: team, lead, members }),
    ).toEqual([lead]);
  });

  describe("in a task's thread", () => {
    const builder = { type: "agent", agentId: "builder" } as const;
    const inTask = (
      content: string,
      sender: typeof user | typeof critic | typeof leadSender | typeof builder,
      assigneeId?: string,
    ) => resolveTeamAudience({ content, sender, lead, members, task: { assigneeId } });

    test("anyone else's message wakes the assignee", () => {
      for (const sender of [user, leadSender, critic]) {
        expect(inTask("How's it going?", sender, "builder")).toEqual([members[1]]);
      }
    });

    test("the assignee's own message wakes only those it mentions", () => {
      expect(inTask("Parser done.", builder, "builder")).toEqual([]);
      expect(inTask("@critic can you check the parser?", builder, "builder")).toEqual([members[0]]);
      expect(inTask("@lead please reassign this", builder, "builder")).toEqual([lead]);
    });

    test("an unassigned task's thread wakes the lead, but never with its own message", () => {
      expect(inTask("Who takes this?", user)).toEqual([lead]);
      expect(inTask("I can take it.", critic)).toEqual([lead]);
      expect(inTask("Planning it.", leadSender)).toEqual([]);
      expect(inTask("Planning it.", leadSender, "removed")).toEqual([]);
    });

    test("mentions add to the assignee, once each and never the author", () => {
      expect(inTask("@critic please pair with Builder", leadSender, "builder")).toEqual(members);
      expect(inTask("@builder look at this", user, "builder")).toEqual([members[1]]);
      expect(inTask("@everyone status?", critic, "builder")).toEqual([lead, members[1]]);
    });

    test("a connector's reply still answers the agent that asked", () => {
      const connector = { type: "connector", connectorId: "bryanbot" } as const;
      expect(
        resolveTeamAudience({
          content: "Posted.",
          sender: connector,
          lead,
          members,
          askedBy: "critic",
          task: { assigneeId: "builder" },
        }),
      ).toEqual([members[0]]);
    });
  });
});

describe("team addressing", () => {
  const teams = [
    { id: "team", name: "Docs" },
    { id: "health", name: "Health" },
    { id: "critic-team", name: "Critic" },
    { id: "bot-team", name: "BryanBot" },
  ];

  test("a team addresses other teams whose handle none of its agents or connectors uses", () => {
    expect(
      addressableTeams(teams, {
        teamId: "team",
        agents: [lead, ...members],
        connectors: [{ name: "BryanBot" }],
      }).map(({ id }) => id),
    ).toEqual(["health"]);
  });

  test("only the mentions a message opens with address a team", () => {
    expect(teamsAddressedBy("@health @lead check 727", teams)).toEqual([teams[1]]);
    expect(teamsAddressedBy("Ask @health about 727", teams)).toEqual([]);
  });
});

describe("team unread position", () => {
  test("unread messages follow the read position while anything involving the user does", () => {
    expect(teamUnreadAfter({ seenThrough: 4, attentionSequence: 7 })).toBe(4);
    expect(teamUnreadAfter({ seenThrough: 0, attentionSequence: 2 })).toBe(0);
  });

  test("a team whose newer messages don't involve the user has no unread position", () => {
    expect(teamUnreadAfter({ seenThrough: 7, attentionSequence: 7 })).toBeNull();
    expect(teamUnreadAfter({ seenThrough: 7, attentionSequence: 5 })).toBeNull();
  });
});

describe("questions for the user", () => {
  const topLevel = { sequence: 3 };
  const inThread = { sequence: 5, threadSequence: 2 };

  test("a question is answered where it was asked: its thread, or top-level and its own thread", () => {
    expect(answersTeamRequest(undefined, topLevel)).toBe(true);
    expect(answersTeamRequest(3, topLevel)).toBe(true);
    expect(answersTeamRequest(2, topLevel)).toBe(false);
    expect(answersTeamRequest(2, inThread)).toBe(true);
    expect(answersTeamRequest(undefined, inThread)).toBe(false);
    expect(answersTeamRequest(3, inThread)).toBe(false);
  });

  test("only a later user reply there, or the lead resolving, acknowledges one", () => {
    const at = (sequence: number, rest: object) =>
      ({ id: `${sequence}`, sequence, timestamp: "", content: "Yes", ...rest }) as TeamMessage;
    expect(acknowledgesTeamRequest(at(6, { sender: user, threadSequence: 2 }), inThread)).toBe(
      true,
    );
    expect(acknowledgesTeamRequest(at(4, { sender: user, threadSequence: 2 }), inThread)).toBe(
      false,
    );
    expect(acknowledgesTeamRequest(at(6, { sender: critic, threadSequence: 2 }), inThread)).toBe(
      false,
    );
    const resolved = at(6, { sender: { type: "system" }, content: { type: "requests_resolved" } });
    expect(acknowledgesTeamRequest(resolved, inThread)).toBe(true);
    expect(acknowledgesTeamRequest(resolved, topLevel)).toBe(true);
    const resolvedInThread = { ...resolved, threadSequence: 2 } as TeamMessage;
    expect(acknowledgesTeamRequest(resolvedInThread, inThread)).toBe(true);
    expect(acknowledgesTeamRequest(resolvedInThread, topLevel)).toBe(false);
  });

  test("a task needs your input while its thread holds a pending question", () => {
    const tasks = [
      teamTask("t1", { threadSequence: 2 }),
      teamTask("t2", { position: 1, threadSequence: 8 }),
      teamTask("t3", { position: 2 }),
    ];
    const pending = [
      { sequence: 3, agentId: "lead" },
      { sequence: 5, threadSequence: 2, agentId: "builder" },
    ];
    expect(teamTasksNeedingInput(tasks, pending).map(({ id }) => id)).toEqual(["t1"]);
  });

  test("a task blocked on you needs your input, though one blocked on anything else doesn't", () => {
    const tasks = [
      teamTask("t1", { status: "blocked", blockedBy: "Bryan's approval", blockedOnUser: true }),
      teamTask("t2", { position: 1, status: "blocked", blockedBy: "the backfill (t9)" }),
    ];
    expect(teamTasksNeedingInput(tasks, []).map(({ id }) => id)).toEqual(["t1"]);
  });
});

describe("team audience labels", () => {
  test("names each agent a message reaches", () => {
    expect(teamAudienceLabel([members[0]!, members[1]!], 3)).toBe("Critic, Builder");
  });

  test("reaching every agent the sender could reads as Everyone", () => {
    expect(teamAudienceLabel([lead, members[0]!, members[1]!], 3)).toBe("Everyone");
    expect(teamAudienceLabel([members[0]!, members[1]!], 2)).toBe("Everyone");
  });

  test("a lone recipient is named, even when it's the only one reachable", () => {
    expect(teamAudienceLabel([lead], 1)).toBe("Lead");
  });
});

describe("team agent mentions", () => {
  test("derives safe handles", () => {
    expect(agentHandleFromName("Design Critic")).toBe("design-critic");
    expect(agentHandleFromName("Everyone")).toBe("everyone-agent");
  });

  test("splits visible mentions without treating email addresses as mentions", () => {
    expect(splitAgentMentionText("Ask @Critic, then dev@example.com.")).toEqual([
      { type: "text", content: "Ask " },
      { type: "mention", content: "@Critic", handle: "critic" },
      { type: "text", content: ", then dev@example.com." },
    ]);
  });

  test("accepts SVG path data for avatars but rejects markup", () => {
    expect(
      selfUpdateTeamMemberInputSchema.safeParse({
        avatar: { mark: "M5 12h14M12 5v14", color: "#7c3aed" },
      }).success,
    ).toBe(true);
    expect(
      selfUpdateTeamMemberInputSchema.safeParse({
        avatar: { mark: "<path />", color: "#7c3aed" },
      }).success,
    ).toBe(false);
  });
});

test("a working status points to at most one assigned message", () => {
  expect(
    setTeamAgentStatusInputSchema.safeParse({
      status: "Reviewing and implementing",
      lookingAt: 1,
      workingOn: 1,
    }).success,
  ).toBe(false);
});

test("team previews accept validated URL or screen targets", () => {
  expect(
    updateTeamInputSchema.safeParse({ preview: { kind: "url", url: "http://127.0.0.1:3000" } })
      .success,
  ).toBe(true);
  expect(
    updateTeamInputSchema.safeParse({ preview: { kind: "url", url: "/?files=%5B%5D" } }).success,
  ).toBe(true);
  expect(
    updateTeamInputSchema.safeParse({ preview: { kind: "url", url: "javascript:alert(1)" } })
      .success,
  ).toBe(false);
  expect(
    updateTeamInputSchema.safeParse({ preview: { kind: "url", url: "//example.com" } }).success,
  ).toBe(false);
  for (const url of ["/preview", "https://example.com", null]) {
    expect(
      teamSystemMessageContentSchema.safeParse({
        type: "preview_changed",
        actor: user,
        preview: url ? { kind: "url", url } : null,
      }).success,
    ).toBe(true);
  }
  expect(
    teamSystemMessageContentSchema.safeParse({
      type: "preview_changed",
      actor: user,
      preview: { kind: "url", url: "javascript:alert(1)" },
    }).success,
  ).toBe(false);
  expect(
    updateTeamInputSchema.safeParse({ preview: { kind: "screen", screenId: "screen" } }).success,
  ).toBe(true);
  expect(
    updateTeamInputSchema.safeParse({ preview: { kind: "screen", screenId: "" } }).success,
  ).toBe(false);
  expect(
    updateTeamInputSchema.safeParse({
      preview: { kind: "screen", screenId: "screen", url: "/preview" },
    }).success,
  ).toBe(false);
});

test("lead edits allow clearing optional fields and require a change", () => {
  expect(updateTeamInputSchema.safeParse({ purpose: null, directory: null }).success).toBe(true);
  expect(updateTeamInputSchema.safeParse({}).success).toBe(false);
});

test("user messages require content or attachments and exclude agent-controlled fields", () => {
  const message = { id: "message", teamId: "team", content: "Hello" };
  expect(postTeamMessageInputSchema.safeParse(message).success).toBe(true);
  expect(
    postTeamMessageInputSchema.safeParse({
      ...message,
      content: "",
      attachments: [{ mimeType: "image/png", base64: "AAEC" }],
    }).success,
  ).toBe(true);
  for (const change of [
    { content: "" },
    { content: "A".repeat(12_001) },
    { sender: { type: "agent", agentId: "lead" } },
    { threadSequence: 1, taskId: "t1" },
  ]) {
    expect(postTeamMessageInputSchema.safeParse({ ...message, ...change }).success).toBe(false);
  }
});

test("read positions are nonnegative integer sequences", () => {
  for (const sequence of [0, 1]) {
    expect(markTeamReadInputSchema.safeParse({ teamId: "team", sequence }).success).toBe(true);
  }
  for (const sequence of [-1, 1.5]) {
    expect(markTeamReadInputSchema.safeParse({ teamId: "team", sequence }).success).toBe(false);
  }
});

test("property events carry exactly the value their field allows", () => {
  const actor = { type: "user" };
  expect(
    teamSystemMessageContentSchema.safeParse({
      type: "team_purpose_changed",
      actor,
      purpose: null,
    }).success,
  ).toBe(true);
  expect(
    teamSystemMessageContentSchema.safeParse({ type: "team_renamed", actor, name: null }).success,
  ).toBe(false);
  expect(
    teamSystemMessageContentSchema.safeParse({
      type: "team_renamed",
      actor,
      name: "Plan",
      purpose: "Extra",
    }).success,
  ).toBe(false);
});

test("team edits change only allowed properties", () => {
  expect(
    editTeamInputSchema.safeParse({
      teamId: "team",
      name: "Planning",
      purpose: null,
      model: { provider: "copilot", name: "gpt-5.5" },
    }).success,
  ).toBe(true);
  expect(editTeamInputSchema.safeParse({ teamId: "team" }).success).toBe(false);
  expect(
    editTeamInputSchema.safeParse({
      teamId: "team",
      directory: "/different-project",
    }).success,
  ).toBe(false);
});

describe("team routines", () => {
  test.each(["0 9 * * 1-5", "30 */2 * * *", "0 * * * *", "15 8 1 * *"])(
    "accepts %s because one fixed minute runs at most hourly",
    (schedule) => {
      expect(
        teamRoutineInputSchema.safeParse({ title: "CI", schedule, prompt: "Check CI" }).success,
      ).toBe(true);
    },
  );

  test.each(["*/15 * * * *", "0,30 9 * * *", "0-5 9 * * *", "@hourly", "0 0 9 * * *"])(
    "rejects %s",
    (schedule) => {
      expect(
        teamRoutineInputSchema.safeParse({ title: "CI", schedule, prompt: "Check CI" }).success,
      ).toBe(false);
    },
  );
});

describe("artifact arrangement", () => {
  const artifact = (name: string): TeamArtifact => {
    const file = machineFile(`/workspace/${name}.md`);
    return { id: `machine:${file.path}`, file, title: name, sharedAt: "2026-10-27T16:00:00.000Z" };
  };
  const [plan, spec, notes, brief] = ["plan", "spec", "notes", "brief"].map(artifact) as [
    TeamArtifact,
    TeamArtifact,
    TeamArtifact,
    TeamArtifact,
  ];
  const artifacts = [plan, spec, notes, brief];
  const arrange = (
    artifactIds: TeamArtifact[],
    arrangement: { beforeArtifactId?: TeamArtifact | null; archived?: boolean } = {},
  ) =>
    applyTeamArtifactArrangement(artifacts, {
      artifactIds: artifactIds.map(({ id }) => id),
      ...(arrangement.beforeArtifactId !== undefined
        ? { beforeArtifactId: arrangement.beforeArtifactId?.id ?? null }
        : {}),
      ...(arrangement.archived !== undefined ? { archived: arrangement.archived } : {}),
    });
  const titles = (arranged: readonly TeamArtifact[]) => arranged.map(({ title }) => title);

  test("pins stay first through moves, and new pins follow existing pins", () => {
    const pinned = applyTeamArtifactArrangement(artifacts, {
      artifactIds: [notes.id],
      pinned: true,
    });
    const both = applyTeamArtifactArrangement(pinned, { artifactIds: [plan.id], pinned: true });
    expect(titles(both)).toEqual(["notes", "plan", "spec", "brief"]);
    expect(both.slice(0, 2).every(({ pinned }) => pinned)).toBe(true);
    const moved = applyTeamArtifactArrangement(both, {
      artifactIds: [brief.id],
      beforeArtifactId: notes.id,
    });
    expect(titles(moved)).toEqual(["notes", "plan", "brief", "spec"]);
    const archived = applyTeamArtifactArrangement(both, {
      artifactIds: [notes.id],
      archived: true,
    });
    expect(archived.find(({ id }) => id === notes.id)).toMatchObject({ archived: true });
    expect(archived.find(({ id }) => id === notes.id)).not.toHaveProperty("pinned");
    expect(titles(archived)).toEqual(["plan", "notes", "spec", "brief"]);
    expect(() =>
      applyTeamArtifactArrangement(archived, { artifactIds: [notes.id], pinned: true }),
    ).toThrow("Restore an artifact");
    const restored = applyTeamArtifactArrangement(archived, {
      artifactIds: [notes.id],
      archived: false,
    });
    expect(restored.find(({ id }) => id === notes.id)).not.toHaveProperty("pinned");
  });

  test("moves an artifact before another, or last for null", () => {
    expect(titles(arrange([notes], { beforeArtifactId: plan }))).toEqual([
      "notes",
      "plan",
      "spec",
      "brief",
    ]);
    expect(titles(arrange([plan], { beforeArtifactId: notes }))).toEqual([
      "spec",
      "plan",
      "notes",
      "brief",
    ]);
    expect(titles(arrange([plan], { beforeArtifactId: null }))).toEqual([
      "spec",
      "notes",
      "brief",
      "plan",
    ]);
  });

  test("moves several artifacts together in the given order", () => {
    expect(titles(arrange([brief, spec], { beforeArtifactId: plan }))).toEqual([
      "brief",
      "spec",
      "plan",
      "notes",
    ]);
    // Sorting is moving every artifact in its sorted order.
    expect(titles(arrange([brief, notes, plan, spec], { beforeArtifactId: null }))).toEqual([
      "brief",
      "notes",
      "plan",
      "spec",
    ]);
  });

  test("archives and restores in place without touching other artifacts", () => {
    const archived = arrange([spec, brief], { archived: true });
    expect(archived).toEqual([
      plan,
      { ...spec, archived: true },
      notes,
      { ...brief, archived: true },
    ]);
    expect(archived[0]).toBe(plan);
    const restored = applyTeamArtifactArrangement(archived, {
      artifactIds: [spec.id, brief.id],
      archived: false,
    });
    expect(restored).toEqual(artifacts);
    expect(restored[1]).not.toHaveProperty("archived");
  });

  test("moves and archives together", () => {
    expect(arrange([plan], { beforeArtifactId: null, archived: true })).toEqual([
      spec,
      notes,
      brief,
      { ...plan, archived: true },
    ]);
  });

  test("an arrangement that changes nothing keeps every artifact", () => {
    for (const arranged of [
      arrange([spec]),
      arrange([spec], { beforeArtifactId: notes, archived: false }),
      arrange([spec, notes], { beforeArtifactId: brief }),
    ]) {
      expect(arranged).toEqual(artifacts);
      arranged.forEach((current, index) => expect(current).toBe(artifacts[index]!));
    }
  });

  test.each<Omit<ArrangeTeamArtifactsInput, "teamId">>([
    { artifactIds: ["machine:/workspace/missing.md"] },
    { artifactIds: [plan.id], beforeArtifactId: "machine:/workspace/missing.md" },
  ])("rejects artifacts this team hasn't shared: %o", (arrangement) => {
    expect(() => applyTeamArtifactArrangement(artifacts, arrangement)).toThrow(
      "Arrange artifacts shared in this team.",
    );
  });

  test("rejects moving artifacts before one of themselves", () => {
    expect(() => arrange([plan, spec], { beforeArtifactId: spec })).toThrow(
      "Move artifacts before one that isn't moving.",
    );
  });

  test("lists each artifact at most once", () => {
    const input = { teamId: "team", artifactIds: [plan.id, plan.id] };
    expect(arrangeTeamArtifactsInputSchema.safeParse(input).success).toBe(false);
    expect(arrangeTeamArtifactsInputSchema.safeParse({ ...input, artifactIds: [] }).success).toBe(
      false,
    );
  });
});
