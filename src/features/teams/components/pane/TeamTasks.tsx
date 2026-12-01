import { useState } from "react";
import { ListChecks, ListTodo, LoaderCircle, MessageCircleQuestionMark } from "lucide-react";
import {
  isTeamTaskOpen,
  searchTeamTasks,
  teamTasksDiff,
  teamTasksNeedingInput,
  teamTaskTree,
  type TeamArtifact,
  type TeamPendingRequest,
  type TeamTask,
} from "@teams/model";
import { Badge } from "@/shared/ui/badge";
import { Checklist, isChecklistItemFinished, type ChecklistItem } from "@/shared/ui/checklist";
import { PanelSearch } from "./PanelSearch";
import { useTeamPane } from "./TeamPaneContext";
import { TeamPanelHeader } from "./TeamPanelHeader";
import { teamTaskItems, TaskDiff } from "./teamTaskItems";
import { ViewMenu, type ViewOption } from "./ViewMenu";

/**
 * Which tasks the panel shows: open ones, only those in progress, those that need your input,
 * being blocked on you or holding a question for you in their thread, or all of them.
 */
export type TaskView = "open" | "in_progress" | "input" | "all";

const VIEWS: (ViewOption<TaskView> & {
  show?: (item: ChecklistItem, needsInput: ReadonlySet<string>) => boolean;
  empty?: string;
})[] = [
  {
    value: "open",
    label: "Open tasks",
    Icon: ListTodo,
    show: (item) => !isChecklistItemFinished(item),
    empty: "No open tasks.",
  },
  {
    value: "in_progress",
    label: "Tasks in progress",
    Icon: LoaderCircle,
    show: ({ status }) => status === "in_progress",
    empty: "Nothing in progress.",
  },
  {
    value: "input",
    label: "Needs your input",
    Icon: MessageCircleQuestionMark,
    show: ({ id }, needsInput) => needsInput.has(id),
    empty: "No task is waiting on you.",
  },
  { value: "all", label: "All tasks", Icon: ListChecks },
];

/**
 * The team's task list, with each task's assignee, artifact, and reported diff, and its record on
 * hover. A search narrows the chosen view to the tasks holding every word of it. Choosing a task
 * opens its view, its thread under its record, even before it has one.
 */
export function TeamTasks({
  tasks,
  artifacts,
  pendingRequests,
  view,
  onViewChange,
  onOpenTask,
}: {
  tasks: TeamTask[];
  artifacts: TeamArtifact[];
  /** The questions waiting on the user; a task holding one in its thread needs your input. */
  pendingRequests: readonly TeamPendingRequest[];
  view: TaskView;
  onViewChange: (view: TaskView) => void;
  onOpenTask: (taskId: string) => void;
}) {
  const { agents, presence, openArtifact } = useTeamPane();
  const [query, setQuery] = useState("");
  const tree = teamTaskTree(tasks);
  const closedCount = tree.filter((task) => !isTeamTaskOpen(task)).length;
  const diff = teamTasksDiff(tasks);
  const needsInput = new Set(teamTasksNeedingInput(tasks, pendingRequests).map(({ id }) => id));
  const { show, empty } = VIEWS.find(({ value }) => value === view)!;
  const viewShows = show && ((item: ChecklistItem) => show(item, needsInput));
  // A search narrows the view; parents of what it finds stay as their context.
  const search = query.trim();
  const found =
    search &&
    new Set(
      searchTeamTasks(tasks, search, (id) => agents.find((agent) => agent.id === id)?.name).map(
        ({ id }) => id,
      ),
    );
  const shows = found
    ? (item: ChecklistItem) => found.has(item.id) && (viewShows?.(item) ?? true)
    : viewShows;
  const emptyText = found ? `No tasks match “${search}”.` : empty;

  return (
    <section aria-label="Task list" className="flex h-full min-h-0 min-w-0 flex-col bg-panel">
      <TeamPanelHeader icon={ListChecks} title="Task list">
        <Badge variant="count">
          {closedCount}/{tree.length}
        </Badge>
        {diff && <TaskDiff diff={diff} />}
        {/* The search grows into the row's free space and gives way before the title does. */}
        <div className="ml-auto flex min-w-0 flex-1 items-center justify-end gap-1">
          {tree.length > 0 && (
            <PanelSearch
              value={query}
              onChange={setQuery}
              label="Search tasks"
              className="w-full max-w-56 min-w-28"
            />
          )}
          <ViewMenu name="Task view" views={VIEWS} view={view} onViewChange={onViewChange} />
        </div>
      </TeamPanelHeader>
      {/* The wider left padding holds the subtask disclosures that hang beside each mark. */}
      <div className="min-h-0 flex-1 overflow-y-auto py-4 pr-4 pl-5">
        {tree.length > 0 ? (
          <Checklist
            items={teamTaskItems({
              tasks: tree,
              owners: agents,
              artifacts,
              presence,
              onArtifactOpen: (artifact) => openArtifact(artifact.file),
              onTaskSelect: ({ id }) => onOpenTask(id),
            })}
            show={shows}
            empty={emptyText && <p className="text-sm text-muted-foreground italic">{emptyText}</p>}
            truncateTitles
            className="text-sm"
          />
        ) : (
          <p className="text-sm text-muted-foreground italic">No tasks yet.</p>
        )}
      </div>
    </section>
  );
}
