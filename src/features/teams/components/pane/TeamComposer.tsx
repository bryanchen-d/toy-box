import { AgentMentionMarkdown } from "@teams/components/agents/AgentMentionMarkdown";
import { PreviewCard, PreviewCardContent, PreviewCardTrigger } from "@/shared/ui/preview-card";
import { RunningIndicator } from "@/shared/ui/running-indicator";
import { useImperativeHandle, useState, type RefObject } from "react";
import { PanelTop } from "lucide-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AgentAvatar } from "@teams/components/agents/AgentAvatar";
import { AgentCompletionMenu } from "@teams/components/agents/AgentCompletionMenu";
import { agentCompletionSource } from "@teams/components/agents/agentCompletionSource";
import {
  addressableTeams,
  agentHandleFromName,
  answersTeamRequest,
  connectorAuthor,
  teamAgentIdentity,
  teamAudienceLabel,
  teamAuthor,
  teamsAddressedBy,
  teamTasksDiff,
  teamTaskTree,
  resolveTeamAudience,
  type TeamAgent,
  type TeamState,
  type TeamTask,
  type PostTeamMessageInput,
} from "@teams/model";
import { teamMutations } from "@teams/mutations";
import { teamQueries } from "@teams/queries";
import { connectorsAddressedBy } from "@connectors/model";
import { connectorQueries } from "@connectors/queries";
import { workspaceFileId } from "@files/model";
import { ComposerTray } from "@workspace/components/outputs/ComposerTray";
import { useWorkspaceSurface } from "@workspace/hooks/layout/surface";
import { useSavedDraft } from "@workspace/hooks/useSavedDraft";
import type { DraftKey } from "@workspace/model/state/drafts";
import { Composer, ComposerAction, ComposerSendButton } from "@/shared/composers/Composer";
import { useComposerDraft } from "@/shared/composers/useComposerDraft";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/shared/ui/tooltip";
import { cn } from "@/shared/utils";
import { useTeamPane } from "./TeamPaneContext";
import { teamTaskItems, TaskDiff } from "./teamTaskItems";
import { WorkspacePreview } from "@workspace/components/outputs/WorkspacePreview";
import type { ComposerReferences } from "@/shared/composers/input/ComposerInput";
import { parseTeamUri } from "@teams/model/references";

const teamReferences: ComposerReferences = (reference) =>
  reference.kind === "team" && parseTeamUri(`team:${reference.target}`)
    ? { title: `team:${reference.target}`, className: "rounded bg-accent/25 px-1 font-medium" }
    : undefined;

/** Starts a message from elsewhere in the pane, continuing whatever draft exists. */
export type TeamComposerHandle = {
  /** Addresses the draft to an agent by mentioning it first. */
  reply: (agent: Pick<TeamAgent, "name">) => void;
  focus: () => void;
};

/** The saved draft of the Team's composer, of one thread's, or of a task's before it has one. */
export function teamDraftKey(teamId: string, threadSequence?: number, taskId?: string): DraftKey {
  if (threadSequence !== undefined) return `team:${teamId}:${threadSequence}`;
  return taskId === undefined ? `team:${teamId}` : `team:${teamId}:task:${taskId}`;
}

/** The draft with an agent's mention first, unless it already opens with it. */
export function addressedDraft(text: string, agent: Pick<TeamAgent, "name">): string {
  const mention = `@${agentHandleFromName(agent.name)} `;
  return text.startsWith(mention) ? text : `${mention}${text}`;
}

export function TeamComposer({
  teamId,
  threadSequence,
  task,
  state,
  handleRef,
  onSubmit,
  onShowRequest,
}: {
  teamId: string;
  /** Replies in this thread, in place of posting to the Team. */
  threadSequence?: number;
  /** The task whose thread this replies in, which a reply starts when it has none yet. */
  task?: TeamTask;
  state?: TeamState;
  handleRef: RefObject<TeamComposerHandle | null>;
  onSubmit: (message: Pick<PostTeamMessageInput, "content" | "attachments">) => Promise<unknown>;
  onShowRequest?: () => void;
}) {
  const team = state?.team;
  const diff = teamTasksDiff(state?.tasks ?? []);
  const inThread = threadSequence !== undefined || task !== undefined;
  const request = state?.requests.at(-1);
  // The questions a post here would answer, which is where the user replies to them. A task
  // without a thread holds none.
  const answering =
    threadSequence === undefined && task
      ? []
      : team?.pendingRequests.filter((pending) => answersTeamRequest(threadSequence, pending));
  const { lead, members, agents, openArtifact, openPanel } = useTeamPane();
  // The tray repeats the Artifacts and Tasks panels, so it waits until the user shows it; the
  // surface remembers that choice where it can.
  const { teamComposerTray, setTeamComposerTray } = useWorkspaceSurface();
  const [ownTray, setOwnTray] = useState(false);
  const showsTray = setTeamComposerTray ? (teamComposerTray ?? false) : ownTray;
  const setShowsTray = setTeamComposerTray ?? setOwnTray;
  // The arrangement puts pins before new shares; archived artifacts stay off the tray.
  const artifacts = state?.artifacts.flatMap(({ file, title, sharedAt, archived, pinned }) =>
    archived ? [] : [{ file, label: title, time: Date.parse(sharedAt), pinned }],
  );
  const { mutate: arrangeArtifacts, error: arrangementError } = useMutation(
    teamMutations.arrangeArtifacts(teamId),
  );
  const draft = useComposerDraft({
    ...useSavedDraft(teamDraftKey(teamId, threadSequence, task?.id)),
    onSend: onSubmit,
    disabled: !state,
  });
  const createMember = useMutation(teamMutations.createMember());
  const { data: connectors = [] } = useQuery(connectorQueries.list());
  const { data: catalog } = useQuery(teamQueries.list());
  const teams = addressableTeams(catalog?.teams ?? [], { teamId, agents, connectors });
  // Delivery resolves the same audience, so this is exactly who the message will wake.
  const audience = resolveTeamAudience({
    content: draft.value,
    sender: { type: "user" },
    lead,
    members,
    task:
      task ??
      (threadSequence === undefined
        ? undefined
        : state?.tasks.find((candidate) => candidate.threadSequence === threadSequence)),
    acknowledgedRequest: answering?.some(({ agentId }) => agentId === lead.id),
  });
  const recipients = [
    ...connectorsAddressedBy(draft.value, connectors).map(connectorAuthor),
    ...teamsAddressedBy(draft.value, teams).map(teamAuthor),
  ];

  useImperativeHandle(handleRef, () => ({
    reply: (agent) => {
      draft.setValue(addressedDraft(draft.value, agent));
      draft.focus();
    },
    focus: draft.focus,
  }));

  return (
    <Composer
      draft={draft}
      references={teamReferences}
      tray={
        !inThread &&
        showsTray && (
          <ComposerTray
            artifacts={artifacts ?? []}
            checklist={teamTaskItems({
              tasks: teamTaskTree(state?.tasks ?? []),
              owners: agents,
              artifacts: state?.artifacts ?? [],
              presence: state?.presence,
              onArtifactOpen: ({ file }) => openArtifact(file),
              closeOnArtifactOpen: true,
            })}
            artifactTimeLabel="Shared"
            checklistLabel="Tasks"
            checklistHeaderDetail={diff && <TaskDiff diff={diff} />}
            extraOutput={team?.preview && <WorkspacePreview preview={team.preview} />}
            onOpenArtifact={openArtifact}
            onArchiveArtifact={(file) =>
              arrangeArtifacts({ artifactIds: [workspaceFileId(file)], archived: true })
            }
            onPinArtifact={(file, pinned) =>
              arrangeArtifacts({ artifactIds: [workspaceFileId(file)], pinned })
            }
            onManageArtifacts={() => openPanel("artifacts")}
          >
            {arrangementError && (
              <p role="alert" className="px-2 py-1 text-xs text-destructive">
                Unable to arrange artifacts: {arrangementError.message}
              </p>
            )}
          </ComposerTray>
        )
      }
      completions={{
        sources: [
          agentCompletionSource({
            lead,
            members,
            connectors,
            teams,
            createMember: team?.paused
              ? undefined
              : (name) => createMember.mutateAsync({ teamId, name }),
          }),
        ],
        menu: (completions) => <AgentCompletionMenu completions={completions} />,
      }}
      controls={
        <>
          {!inThread && (
            <ComposerAction
              label="Artifacts and tasks"
              aria-pressed={showsTray}
              className="aria-pressed:bg-accent aria-pressed:text-foreground"
              onClick={() => setShowsTray(!showsTray)}
            >
              <PanelTop className="h-4 w-4" />
            </ComposerAction>
          )}
          {team?.paused ? (
            <span className="text-xs text-muted-foreground" role="status">
              Team paused - Messages won't wake agents
            </span>
          ) : (
            <TeamAudience audience={audience} recipients={recipients} agentCount={agents.length} />
          )}
          {request && onShowRequest && (
            <InputNeeded
              request={request.content}
              count={state?.requests.length ?? 0}
              onShow={onShowRequest}
            />
          )}
        </>
      }
      actions={
        <ComposerSendButton draft={draft} label={inThread ? "Send reply" : "Send message"} />
      }
      label={inThread ? "Thread reply" : "Team message"}
      placeholder={
        inThread
          ? "Reply in thread, or @mention an agent"
          : answering?.length
            ? `Reply to ${teamAgentIdentity(agents, answering.at(-1)!.agentId).name}, or @mention an agent`
            : `Message ${team ? `#${team.name}` : "the team"}, or @mention an agent`
      }
    />
  );
}

/** Who the draft will wake or reach. Mentions that match no one leave a posted message unheard. */
function TeamAudience({
  audience,
  recipients: outside,
  agentCount,
}: {
  audience: readonly TeamAgent[];
  /** Connectors and other teams the message opens by addressing, which receive it rather than
   *  wake. */
  recipients: readonly TeamAgent[];
  agentCount: number;
}) {
  const recipients = [...audience, ...outside];
  const summary =
    recipients.length === 0
      ? "No agent, connector, or team matches these mentions"
      : [
          audience.length > 0 && `Wakes ${audience.map(({ name }) => name).join(", ")}`,
          outside.length > 0 && `Sends to ${outside.map(({ name }) => name).join(", ")}`,
        ]
          .filter(Boolean)
          .join(". ");
  const label = [
    ...(audience.length > 0 ? [teamAudienceLabel(audience, agentCount)] : []),
    ...outside.map(({ name }) => name),
  ].join(", ");

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            aria-label={summary}
            className={cn(
              "inline-flex h-6 min-w-0 items-center gap-1.5 rounded-full bg-muted px-2 text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring",
              recipients.length === 0 && "bg-amber-500/10 text-amber-700 dark:text-amber-400",
            )}
          />
        }
      >
        {recipients.length === 0 ? (
          "No one will be notified"
        ) : (
          <>
            To
            <span className="flex shrink-0 gap-0.5">
              {recipients.map((agent) => (
                <AgentAvatar key={agent.id} agent={agent} className="size-4" />
              ))}
            </span>
            <span className="truncate font-medium text-foreground">{label}</span>
          </>
        )}
      </TooltipTrigger>
      <TooltipContent sideOffset={6}>{summary}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The newest question waiting on the user, and how many are: hovering previews it, and clicking
 * goes to it.
 */
function InputNeeded({
  request,
  count,
  onShow,
}: {
  request: string;
  count: number;
  onShow: () => void;
}) {
  return (
    <PreviewCard>
      <PreviewCardTrigger
        render={<button type="button" />}
        onClick={onShow}
        className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2 text-xs hover:bg-muted"
      >
        <RunningIndicator waiting className="size-3.5" />
        Input needed
        {count > 1 && <span className="text-muted-foreground tabular-nums">{count}</span>}
      </PreviewCardTrigger>
      <PreviewCardContent
        side="top"
        align="start"
        className="max-h-72 w-80 overflow-y-auto text-sm"
      >
        <AgentMentionMarkdown content={request} />
      </PreviewCardContent>
    </PreviewCard>
  );
}
