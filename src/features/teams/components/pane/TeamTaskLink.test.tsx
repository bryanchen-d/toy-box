import { expect, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { teamAgentIdentity, teamLead, type TeamConversationMessage } from "@teams/model";
import { teamTask } from "@teams/model/testFixtures";
import { AgentMentionMarkdown } from "../agents/AgentMentionMarkdown";
import { TeamPaneProvider } from "./TeamPaneContext";
import { AgentRun } from "./transcript/AgentRun";

const lead = teamLead("team");
const tasks = [
  teamTask("t12", { title: "Parser" }),
  teamTask("w3a", { position: 1, title: "Docs" }),
];

function render(content: ReactNode): string {
  const noop = () => {};
  return renderToStaticMarkup(
    <TeamPaneProvider
      value={{
        teamId: "team",
        lead,
        members: [],
        agents: [lead],
        agent: (id) => teamAgentIdentity([lead], id),
        presence: {},
        tasks,
        artifacts: [],
        openThread: noop,
        openTask: noop,
        openMessage: noop,
        replyInThread: noop,
        isSending: () => false,
        openArtifact: noop,
        openPanel: noop,
      }}
    >
      {content}
    </TeamPaneProvider>,
  );
}

const linkedTasks = (html: string) =>
  [...html.matchAll(/<button[^>]*aria-label="Open ([^"]+)"[^>]*>([^<]*)<\/button>/g)].map(
    ([, label, text]) => `${text} → ${label}`,
  );

test("a message links the team's tasks by whole ID, and leaves code, links, and other words", () => {
  const html = render(
    <AgentMentionMarkdown
      tasks={tasks}
      content="Finished **t12** and w3a. `t12` and [t12](https://example.com) stay; t12x, T12, t99 too."
    />,
  );
  expect(linkedTasks(html)).toEqual(["t12 → t12: Parser", "w3a → w3a: Docs"]);
  expect(html).toContain("<code");
  expect(linkedTasks(render(<AgentMentionMarkdown content="Finished t12." />))).toEqual([]);
});

test("another team's message names that team's tasks, so it links none of this team's", () => {
  const message = (sequence: number, sender: TeamConversationMessage["sender"]) => {
    const content = `Done with t12 (${sequence}).`;
    return {
      message: { id: `${sequence}`, sequence, timestamp: "2026-11-30T10:00:00Z", sender, content },
      body: content,
      startsRun: false,
      showHeader: false,
      collapsible: false,
    };
  };
  const html = render(
    <>
      <AgentRun agentId={lead.id} entries={[message(1, { type: "agent", agentId: lead.id })]} />
      <AgentRun
        agentId="other"
        entries={[message(2, { type: "team", teamId: "other", by: "lead" })]}
      />
    </>,
  );
  expect(linkedTasks(html)).toEqual(["t12 → t12: Parser"]);
  expect(html).toContain("Done with t12 (2).");
});
