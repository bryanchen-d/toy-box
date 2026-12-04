import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import { Maximize2, MessageSquareReply, Minimize2 } from "lucide-react";
import {
  teamTaskById,
  teamTaskByThread,
  type TeamState,
  type PostTeamMessageInput,
} from "@teams/model";
import { teamQueries } from "@teams/queries";
import { TranscriptSkeleton } from "@/shared/messages/TranscriptSkeleton";
import { Button } from "@/shared/ui/button";
import { PaneMessage } from "@/shared/ui/pane-message";
import { ScrollableFade } from "@/shared/ui/scrollable-fade";
import { cn } from "@/shared/utils";
import { CopyUri } from "@/shared/ui/copy-uri";
import { teamUri } from "@teams/model/references";
import { TeamComposer, type TeamComposerHandle } from "./TeamComposer";
import { TeamPaneProvider, useTeamPane } from "./TeamPaneContext";
import { TeamMessageSearch } from "./TeamMessageSearch";
import { TeamPanelHeader } from "./TeamPanelHeader";
import { TaskCard } from "./TaskCard";
import type { TeamMessageMatch } from "@teams/model/search";
import { isTeamTaskWorkingNow } from "@teams/model/presence";
import { TranscriptRowContent } from "./transcript/TeamTranscript";
import { threadRows } from "./transcript/transcriptRows";

// Within this distance of the end, new replies keep the thread scrolled to them.
const FOLLOW_THRESHOLD_PX = 80;

/**
 * One thread beside the transcript, or in its place in a narrow pane: its top-level message, every
 * reply, and a composer that replies in it. A task's view is its record, whole and scrolling on its
 * own up to a share of the pane, above its thread; a task without a thread yet shows the newest
 * message that cites it, and the first reply starts its thread. It opens on the pending question it
 * holds, otherwise on its latest reply, and follows new replies while the reader is at the end.
 */
export function TeamThread({
  teamId,
  sequence,
  taskId,
  selectedSequence,
  isVisible,
  state,
  composerRef,
  maximized,
  onToggleMaximized,
  onLoadThrough,
  onReply,
  onClose,
}: {
  teamId: string;
  /** The thread's top-level message, for a thread opened as one. */
  sequence?: number;
  /** The task whose view this is, which follows the task as its thread starts. */
  taskId?: string;
  selectedSequence?: number;
  isVisible: boolean;
  state: TeamState;
  composerRef: RefObject<TeamComposerHandle | null>;
  /** Whether the view fills a wide pane in chat's place. */
  maximized: boolean;
  onToggleMaximized: () => void;
  /** Loads older history through the thread's top-level message. */
  onLoadThrough: (sequence: number) => Promise<void>;
  onReply: (
    message: Pick<PostTeamMessageInput, "content" | "attachments" | "threadSequence" | "taskId">,
  ) => Promise<unknown>;
  onClose: () => void;
}) {
  const pane = useTeamPane();
  const { lead, members, coordinators } = pane;
  const paneRef = useRef<HTMLElement>(null);
  const [searchSelection, setSearchSelection] = useState<TeamMessageMatch | null>(null);
  const targetSequence = searchSelection?.sequence ?? selectedSequence;
  const targetLoaded = state.messages.some(({ sequence }) => sequence === targetSequence);
  const scrollRef = useRef<HTMLElement>(null);
  const followsEndRef = useRef(true);
  const landedRef = useRef(false);
  // A task's thread is its view: the task's record heads its history.
  const task =
    taskId === undefined
      ? sequence === undefined
        ? undefined
        : teamTaskByThread(state.tasks, sequence)
      : teamTaskById(state.tasks, taskId);
  // A task view outlives its task, which a reference may name after it's gone.
  const missingTask = taskId !== undefined && !task;
  const maximizeLabel = `${maximized ? "Restore" : "Maximize"} ${taskId !== undefined ? "task" : "thread"}`;
  const threadSequence = sequence ?? task?.threadSequence;
  const rows =
    threadSequence === undefined
      ? []
      : threadRows(state.messages, threadSequence, {
          lead,
          members,
          coordinators,
          tasks: state.tasks,
          pendingRequests: state.team.pendingRequests,
        });
  const replyCount = state.messages.filter(
    (message) => threadSequence !== undefined && message.threadSequence === threadSequence,
  ).length;
  // Loaded history always reaches the newest message, so it holds the thread once it reaches here.
  const isLoaded =
    threadSequence === undefined || (state.messages[0]?.sequence ?? 1) <= threadSequence;
  // A task without a thread yet may still be cited by earlier messages.
  const mention = useQuery({
    ...teamQueries.taskMention(teamId, task?.id ?? ""),
    enabled: task !== undefined && threadSequence === undefined,
  });
  const latestMention = mention.data ?? undefined;
  const mentionRow =
    latestMention &&
    threadRows([latestMention], latestMention.sequence, {
      lead,
      members,
      coordinators,
      tasks: state.tasks,
      pendingRequests: state.team.pendingRequests,
    })[0];

  useEffect(() => {
    if (!isLoaded && threadSequence !== undefined) void onLoadThrough(threadSequence);
  }, [isLoaded, onLoadThrough, threadSequence]);

  useLayoutEffect(() => {
    if (!isLoaded || !targetLoaded || !scrollRef.current) return;
    const target = scrollRef.current.querySelector(`[data-message-sequence="${targetSequence}"]`);
    if (!target) return;
    landedRef.current = true;
    followsEndRef.current = false;
    target.scrollIntoView({ block: "center" });
  }, [isLoaded, targetLoaded, targetSequence, searchSelection]);

  useLayoutEffect(() => {
    const scrollElement = scrollRef.current;
    if (!scrollElement || !isLoaded) return;
    if (!landedRef.current) {
      landedRef.current = true;
      const question = scrollElement.querySelector("[data-request-sequence]");
      if (question) {
        followsEndRef.current = false;
        question.scrollIntoView({ block: "center" });
        return;
      }
    }
    if (followsEndRef.current) scrollElement.scrollTop = scrollElement.scrollHeight;
  }, [isLoaded, replyCount]);

  return (
    <TeamPaneProvider value={{ ...pane, selectedMessageSequence: targetSequence }}>
      <section
        ref={paneRef}
        tabIndex={-1}
        aria-label={taskId !== undefined ? `Task ${taskId}` : "Thread"}
        className="flex h-full min-h-0 min-w-0 flex-col bg-panel outline-none"
      >
        <TeamPanelHeader
          icon={
            <div className="-m-2 flex shrink-0">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground"
                aria-label={taskId !== undefined ? "Close task" : "Close thread"}
                title={taskId !== undefined ? "Close task" : "Close thread"}
                onClick={onClose}
              >
                <MessageSquareReply aria-hidden />
              </Button>
              {/* A narrow pane already shows the view in chat's place. */}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="hidden text-muted-foreground @3xl/team:inline-flex"
                aria-label={maximizeLabel}
                title={maximizeLabel}
                onClick={onToggleMaximized}
              >
                {maximized ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
              </Button>
            </div>
          }
          title={task ? `${task.id} · ${task.title}` : taskId !== undefined ? taskId : "Thread"}
        >
          {threadSequence !== undefined && (
            <TeamMessageSearch
              teamId={teamId}
              threadSequence={threadSequence}
              isVisible={isVisible}
              hotkeyTarget={paneRef}
              onSelect={setSearchSelection}
              // The search grows into the title row's free space and gives way before the title does.
              className="ml-auto max-w-56 min-w-32 flex-1 border-b-0 bg-transparent p-0"
            />
          )}
          {taskId !== undefined && (
            <div className={cn("shrink-0", threadSequence === undefined && "ml-auto")}>
              <CopyUri
                variant="button"
                uri={teamUri({ type: "task", teamId, taskId })}
                label="Copy task URI"
              />
            </div>
          )}
        </TeamPanelHeader>
        {/* A stretched grid row has a definite height, so the record's viewport can scroll within it. */}
        <div
          className={cn(
            "grid min-h-0 flex-1",
            task ? "grid-rows-[fit-content(40%)_minmax(0,1fr)]" : "grid-rows-[minmax(0,1fr)]",
          )}
        >
          {task && (
            <ScrollableFade axis="vertical" rootClassName="min-h-0 border-b">
              <div className="px-4 py-4">
                <div className="rounded-lg border bg-background p-3">
                  <TaskCard
                    task={task}
                    owners={pane.agents}
                    artifacts={state.artifacts}
                    workingNow={isTeamTaskWorkingNow(task, pane.presence)}
                    full
                  />
                </div>
              </div>
            </ScrollableFade>
          )}
          <div className="min-h-0">
            {!isLoaded ? (
              <TranscriptSkeleton />
            ) : missingTask ? (
              <PaneMessage title="Task unavailable" detail="It's no longer in this team." />
            ) : rows.length === 0 && !task ? (
              <PaneMessage
                title="Thread unavailable"
                detail="Its message is no longer in this team."
              />
            ) : (
              <ScrollableFade
                ref={scrollRef}
                axis="vertical"
                rootClassName="size-full"
                onScroll={({ currentTarget }) => {
                  followsEndRef.current =
                    currentTarget.scrollHeight -
                      currentTarget.scrollTop -
                      currentTarget.clientHeight <
                    FOLLOW_THRESHOLD_PX;
                }}
              >
                <div className="@container space-y-5 px-4 py-5">
                  {rows.map((row, index) => (
                    <div key={row.key}>
                      <TranscriptRowContent row={row} />
                      {index === 0 && (
                        <div className="mt-5 flex items-center gap-2">
                          <span className="section-heading">
                            {replyCount === 1 ? "1 reply" : `${replyCount} replies`}
                          </span>
                          <span className="h-px flex-1 bg-border" />
                        </div>
                      )}
                    </div>
                  ))}
                  {task && threadSequence === undefined && (
                    <div className="space-y-3 text-sm text-muted-foreground">
                      <p>No replies yet. A reply here starts this task's thread.</p>
                      {mention.isPending ? (
                        <p role="status">Looking for the latest message about {task.id}…</p>
                      ) : mention.error ? (
                        <p role="alert" className="text-destructive">
                          Unable to find a message about {task.id}: {mention.error.message}
                        </p>
                      ) : latestMention && mentionRow ? (
                        <div className="space-y-3">
                          <div className="flex items-center gap-2">
                            <span className="section-heading">Latest mention</span>
                            <span className="h-px flex-1 bg-border" />
                            <Button
                              type="button"
                              variant="link"
                              size="sm"
                              className="h-auto p-0"
                              onClick={() =>
                                pane.openMessage({
                                  sequence: latestMention.sequence,
                                  threadSequence:
                                    latestMention.threadSequence ?? latestMention.sequence,
                                })
                              }
                            >
                              Open in its thread
                            </Button>
                          </div>
                          <div className="text-foreground">
                            <TranscriptRowContent row={mentionRow} />
                          </div>
                        </div>
                      ) : (
                        <p role="status">No message mentions {task.id} yet.</p>
                      )}
                    </div>
                  )}
                </div>
              </ScrollableFade>
            )}
          </div>
        </div>
        {!missingTask && (
          <div className="shrink-0 border-t bg-background px-4 pt-4 md:pb-4">
            <TeamComposer
              teamId={teamId}
              threadSequence={threadSequence}
              task={task}
              state={state}
              handleRef={composerRef}
              onSubmit={(message) => {
                followsEndRef.current = true;
                return onReply(
                  threadSequence === undefined
                    ? { ...message, taskId: task!.id }
                    : { ...message, threadSequence },
                );
              }}
            />
          </div>
        )}
      </section>
    </TeamPaneProvider>
  );
}
