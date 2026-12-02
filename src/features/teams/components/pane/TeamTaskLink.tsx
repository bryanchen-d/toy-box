import type { ReactNode } from "react";
import type { Components } from "streamdown";
import { splitTeamTaskMentions, teamTaskById } from "@teams/model";
import { isTeamTaskWorkingNow } from "@teams/model/presence";
import { PreviewCard, PreviewCardContent, PreviewCardTrigger } from "@/shared/ui/preview-card";
import { TaskCard } from "./TaskCard";
import { useTeamPane } from "./TeamPaneContext";

/** A task's ID where the team talks about it: its card on hover or focus, and its view on click. */
export function TeamTaskLink({ taskId, children }: { taskId: string; children: ReactNode }) {
  const { tasks, openTask } = useTeamPane();
  const task = tasks.find(({ id }) => id === taskId);
  if (!task) return children;
  return (
    <PreviewCard>
      <PreviewCardTrigger
        render={<button type="button" />}
        aria-label={`Open ${task.id}: ${task.title}`}
        data-streamdown="link"
        className="font-medium underline decoration-current/40 underline-offset-2 hover:decoration-current focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        onClick={() => openTask(task.id)}
      >
        {children}
      </PreviewCardTrigger>
      <PreviewCardContent side="top" align="start" className="w-80">
        <TaskLinkCard taskId={task.id} />
      </PreviewCardContent>
    </PreviewCard>
  );
}

/** The card mounts only while open, so a message's links cost no task tree until one shows. */
function TaskLinkCard({ taskId }: { taskId: string }) {
  const { tasks, agents, artifacts, presence } = useTeamPane();
  const task = teamTaskById(tasks, taskId);
  return task ? (
    <TaskCard
      task={task}
      owners={agents}
      artifacts={artifacts}
      workingNow={isTeamTaskWorkingNow(task, presence)}
    />
  ) : null;
}

const TAG = "team-task-link";

type MarkdownNode = {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  data?: { hName: string; hProperties: Record<string, string> };
};

/** Whole IDs of these tasks link to them; code, links, and mentions stay as they are. */
export function remarkTeamTaskLinks({ taskIds }: { taskIds: ReadonlySet<string> }) {
  return (root: MarkdownNode) => {
    function visit(node: MarkdownNode) {
      if (!node.children || node.type === "link" || node.type === "linkReference") return;
      node.children = node.children.flatMap((child) => {
        if (child.type !== "text" || child.data || !child.value) {
          visit(child);
          return [child];
        }
        const segments = splitTeamTaskMentions(child.value, taskIds);
        if (!segments.some(({ type }) => type === "task")) return [child];
        return segments.map<MarkdownNode>((segment) =>
          segment.type === "text"
            ? { type: "text", value: segment.content }
            : {
                type: "text",
                value: segment.taskId,
                data: { hName: TAG, hProperties: { task: segment.taskId } },
              },
        );
      });
    }
    visit(root);
  };
}

function MarkdownTaskLink({
  task,
  children,
}: {
  [key: string]: unknown;
  task?: string;
  children?: ReactNode;
}) {
  return task ? <TeamTaskLink taskId={task}>{children}</TeamTaskLink> : <span>{children}</span>;
}

export const teamTaskLinkTags = { [TAG]: ["task"] };
export const teamTaskLinkComponents = { [TAG]: MarkdownTaskLink } satisfies Components;
