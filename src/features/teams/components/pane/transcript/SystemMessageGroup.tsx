import type { ReactNode } from "react";
import {
  CalendarClock,
  CheckCheck,
  FileUp,
  Folder,
  Hourglass,
  ListTodo,
  MonitorPlay,
  PanelsTopLeft,
  Pause,
  Pencil,
  Plug,
  TriangleAlert,
  Unplug,
  UserMinus,
  UserPlus,
} from "lucide-react";
import type {
  TeamAgentIdentity,
  TeamRoutine,
  TeamSystemMessage,
  TeamSystemMessageContent,
} from "@teams/model";
import type { WorkspaceFile } from "@files/model";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/shared/ui/tooltip";
import { useWorkspaceSurface } from "@workspace/hooks/layout/surface";
import { DoneIndicator } from "@/shared/ui/done-indicator";
import { useTeamPane } from "../TeamPaneContext";
import { TeamTaskLink } from "../TeamTaskLink";
import { WorkspacePreview } from "@workspace/components/outputs/WorkspacePreview";

type ContentByKind = {
  [Content in TeamSystemMessageContent as Content["type"]]: Content;
};
type SystemMessageKind = keyof ContentByKind;

/** A row's contents: one message, or a merged run that transcriptRows grouped by kind. */
type Contents<Kind extends SystemMessageKind> = [ContentByKind[Kind], ...ContentByKind[Kind][]];

type PresentationContext = {
  agent: (id: string) => TeamAgentIdentity;
  openSession?: (sessionId: string) => void;
  revealFile?: (file: WorkspaceFile) => void;
};

/** One system message, or a run of membership changes or one agent's artifact shares, merged. */
export function SystemMessageGroup({ messages }: { messages: readonly TeamSystemMessage[] }) {
  const { agent } = useTeamPane();
  const { openSession, revealFile } = useWorkspaceSurface();
  const { icon, content, tooltip } = presentSystemMessages(
    messages.map(({ content }) => content),
    { agent, openSession, revealFile },
  );

  // The icon sits in the avatar column, so events read as part of the conversation.
  const body = (
    <span className="flex min-w-0 items-center gap-3">
      <span className="flex w-8 shrink-0 justify-center">{icon}</span>
      <span className="min-w-0">{content}</span>
    </span>
  );

  return (
    <div className="flex text-xs text-muted-foreground">
      {tooltip ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                tabIndex={0}
                className="rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            }
          >
            {body}
          </TooltipTrigger>
          <TooltipContent sideOffset={4} className="max-w-72">
            {tooltip}
          </TooltipContent>
        </Tooltip>
      ) : (
        body
      )}
    </div>
  );
}

function presentSystemMessages<Kind extends SystemMessageKind>(
  [first, ...rest]: readonly (ContentByKind[Kind] & { type: Kind })[],
  context: PresentationContext,
) {
  const { icon, present } = SYSTEM_MESSAGES[first.type];
  return { icon, ...present([first, ...rest], context) };
}

const SYSTEM_MESSAGES: {
  [Kind in SystemMessageKind]: {
    icon: ReactNode;
    present: (
      contents: Contents<Kind>,
      context: PresentationContext,
    ) => { content: ReactNode; tooltip?: string };
  };
} = {
  team_paused: {
    icon: <Pause className="size-3.5 shrink-0" />,
    present: ([{ paused }]) => ({ content: paused ? "Team paused" : "Team resumed" }),
  },
  tasks_completed: {
    icon: <DoneIndicator className="size-4 shrink-0" />,
    present: () => ({ content: "All tasks completed" }),
  },
  task_opened: {
    icon: <ListTodo className="size-3.5 shrink-0" />,
    present: (contents, { agent }) => {
      const [{ actor }] = contents;
      const opener = actor.type === "user" ? "You" : agent(actor.agentId).name;
      return {
        content: (
          <>
            {opener} opened{" "}
            {contents.map(({ taskId, title }, index) => (
              <span key={taskId}>
                {index > 0 && listSeparator(index, contents.length)}
                <TeamTaskLink taskId={taskId}>{taskId}</TeamTaskLink>: <Value text={title} />
              </span>
            ))}
          </>
        ),
      };
    },
  },
  requests_resolved: {
    icon: <CheckCheck className="size-3.5 shrink-0" />,
    present: () => ({
      content: "Questions for you resolved",
      tooltip: "The lead got what it asked you for another way, so nothing waits on your reply.",
    }),
  },
  task_turn_ended: {
    icon: <TriangleAlert className="size-3.5 shrink-0" />,
    present: ([content], { agent }) => ({
      content: taskTurnEndedText(content, agent(content.agentId).name),
      tooltip: content.error,
    }),
  },
  team_renamed: {
    icon: <Pencil className="size-3.5 shrink-0" />,
    present: ([{ name }]) => ({
      content: (
        <>
          Team renamed: <Value text={name} />
        </>
      ),
    }),
  },
  team_purpose_changed: {
    icon: <Pencil className="size-3.5 shrink-0" />,
    present: ([{ purpose }]) => ({
      content:
        purpose === null ? (
          "Purpose cleared"
        ) : (
          <>
            Purpose updated: <Value text={purpose} />
          </>
        ),
    }),
  },
  team_directory_changed: {
    icon: <Folder className="size-3.5 shrink-0" />,
    present: ([{ directory }]) => ({
      content:
        directory === null ? (
          "Working directory cleared"
        ) : (
          <>
            Working directory changed: <Value text={directory} keep="end" />
          </>
        ),
    }),
  },
  preview_changed: {
    icon: <MonitorPlay className="size-3.5 shrink-0" />,
    present: ([{ preview }]) => ({
      content: preview ? (
        <>
          Preview updated: <WorkspacePreview preview={preview} variant="inline" />
        </>
      ) : (
        "Preview cleared"
      ),
    }),
  },
  canvas_changed: {
    icon: <PanelsTopLeft className="size-3.5 shrink-0" />,
    present: ([{ canvasArtifactId }]) => ({
      content: canvasArtifactId ? "Team canvas updated" : "Team canvas cleared",
    }),
  },
  connector_coordinator_changed: {
    icon: <Plug className="size-3.5 shrink-0" />,
    present: ([{ connectorId, agentId }], { agent }) => ({
      content: agentId
        ? `${agent(agentId).name} now coordinates ${agent(connectorId).name}`
        : `${agent(connectorId).name}'s messages go to the lead again`,
      tooltip: agentId
        ? `${agent(connectorId).name}'s messages wake ${agent(agentId).name} instead of the lead, unless they mention agents or answer an agent's own message.`
        : undefined,
    }),
  },
  member_joined: {
    icon: <UserPlus className="size-3.5 shrink-0" />,
    present: (contents) => membershipContent(contents, "joined"),
  },
  member_left: {
    icon: <UserMinus className="size-3.5 shrink-0" />,
    present: (contents) => membershipContent(contents, "left"),
  },
  connector_unreachable: {
    icon: <Unplug className="size-3.5 shrink-0" />,
    present: ([{ connectorId, agentId, excerpt }], { agent }) => ({
      content: (
        <>
          {agent(connectorId).name} is unreachable. {agent(agentId).name}'s message is still queued:{" "}
          <Value text={excerpt} />
        </>
      ),
      tooltip:
        "Agent Teams notified the sender. Delivery will retry automatically; do not resend the message.",
    }),
  },
  connector_undelivered: {
    icon: <Unplug className="size-3.5 shrink-0" />,
    present: ([{ connectorId, reason, excerpt }], { agent }) => ({
      content: (
        <>
          {agent(connectorId).name} didn't receive <Value text={excerpt} />
        </>
      ),
      tooltip:
        reason === "rejected"
          ? "The connector rejected this message."
          : reason === "throttled"
            ? "Agents sent this conversation too many messages in the last hour, so this one wasn't sent."
            : "It couldn't be delivered for 5 days, so it was dropped.",
    }),
  },
  session_stalled: {
    icon: <Hourglass className="size-3.5 shrink-0" />,
    present: ([{ sessionId, name, team, since, queuedMessages }], { openSession }) => {
      const label = name ? (team ? `${name} in ${team.name}` : name) : "A session";
      const silent = new Date(since).toLocaleString([], {
        dateStyle: "medium",
        timeStyle: "short",
      });
      return {
        content: (
          <>
            <LinkButton title="Open this session" onClick={() => openSession?.(sessionId)}>
              {label}
            </LinkButton>{" "}
            stopped responding
            {queuedMessages > 0 &&
              `, and ${queuedMessages === 1 ? "1 message hasn't" : `${queuedMessages} messages haven't`} reached it`}
          </>
        ),
        tooltip: `Nothing from its provider since ${silent}, though no tool, question, or background work is running. Stop it from its pane, then message it again.`,
      };
    },
  },
  artifact_shared: {
    icon: <FileUp className="size-3.5 shrink-0" />,
    present: (contents, { agent, revealFile }) => {
      const [{ actor }] = contents;
      const actorName = actor.type === "user" ? "You" : agent(actor.agentId).name;
      const artifacts = contents.map(({ artifact }) => artifact);
      return {
        content: (
          <>
            {actorName} shared{" "}
            {artifacts.map((artifact, index) => (
              // eslint-disable-next-line react/no-array-index-key -- The same file can be shared twice in a run.
              <span key={index}>
                {index > 0 && listSeparator(index, artifacts.length)}
                <LinkButton title={artifact.file.path} onClick={() => revealFile?.(artifact.file)}>
                  {artifact.title}
                </LinkButton>
              </span>
            ))}
          </>
        ),
      };
    },
  },
  routine_scheduled: {
    icon: <CalendarClock className="size-3.5 shrink-0" />,
    present: ([{ routine }]) => routineContent("New routine scheduled", routine),
  },
  routine_edited: {
    icon: <CalendarClock className="size-3.5 shrink-0" />,
    present: ([{ routine }]) => routineContent("Routine edited", routine),
  },
  routine_deleted: {
    icon: <CalendarClock className="size-3.5 shrink-0" />,
    present: ([{ routine }]) => routineContent("Routine deleted", routine),
  },
};

const MAX_VALUE_LENGTH = 120;

/** How a task's thread tells that a turn on it ended without its report. */
export function taskTurnEndedText(
  { taskId, outcome }: ContentByKind["task_turn_ended"],
  agentName: string,
): string {
  const ended =
    outcome === "unreported"
      ? "ended without an update"
      : outcome === "failed"
        ? "failed"
        : "was stopped";
  return `${agentName}'s turn on ${taskId} ${ended}`;
}

/** What comes before the item at `index` in an English list: ", ", " and ", or ", and ". */
function listSeparator(index: number, length: number): string {
  if (index < length - 1) return ", ";
  return length > 2 ? ", and " : " and ";
}

/** A name in an event that opens what it names. */
function LinkButton({
  title,
  onClick,
  children,
}: {
  title: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      className="font-medium text-foreground underline decoration-current/40 underline-offset-2 hover:decoration-current focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onClick={onClick}
    >
      {children}
    </button>
  );
}

/**
 * A changed value on one line of at most 120 characters, and in full on hover. A long path keeps its
 * end, where the distinguishing folders are; other values keep their start.
 */
function Value({
  text,
  title = text,
  keep = "start",
}: {
  text: string;
  title?: string;
  keep?: "start" | "end";
}) {
  const line = text.replace(/\s+/g, " ");
  const kept = MAX_VALUE_LENGTH - 3;
  return (
    <span className="font-medium text-foreground" title={title}>
      {line.length <= MAX_VALUE_LENGTH
        ? line
        : keep === "start"
          ? `${line.slice(0, kept)}...`
          : `...${line.slice(-kept)}`}
    </span>
  );
}

function membershipContent(
  contents: Contents<"member_joined" | "member_left">,
  action: "joined" | "left",
) {
  const names = contents.map(({ member }) => member.name);
  const others = names.length - 1;
  return {
    content:
      others === 0
        ? `${names[0]} ${action} the team`
        : `${names[0]} and ${others} ${others === 1 ? "other" : "others"} ${action} the team`,
    tooltip: others > 0 ? names.join(", ") : undefined,
  };
}

function routineContent(label: string, { title, schedule, prompt }: TeamRoutine) {
  return {
    content: (
      <>
        {label}: <Value text={title} title={`${schedule}\n${prompt}`} />
      </>
    ),
  };
}
