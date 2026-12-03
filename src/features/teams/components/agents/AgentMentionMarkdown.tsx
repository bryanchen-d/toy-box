import type { ReactNode } from "react";
import { defaultRemarkPlugins, type Components, type StreamdownProps } from "streamdown";
import {
  fileReferenceComponents,
  fileReferenceTags,
  remarkFileReferences,
} from "@files/components/FileReferences";
import { splitAgentMentionText, type TeamTask } from "@teams/model";
import { codePlugins, Markdown } from "@/shared/ui/markdown";
import { cn } from "@/shared/utils";
import {
  teamReferenceComponents,
  teamReferenceTags,
  remarkTeamReferences,
} from "../TeamReferences";
import {
  remarkTeamTaskLinks,
  teamTaskLinkComponents,
  teamTaskLinkTags,
} from "../pane/TeamTaskLink";

const MENTION_TAG = "agent-mention";

type MarkdownNode = {
  type: string;
  value?: string;
  data?: {
    hName: typeof MENTION_TAG;
    hProperties: { handle: string };
  };
  children?: MarkdownNode[];
};

function remarkAgentMentions() {
  return (root: MarkdownNode) => decorateAgentMentions(root);
}

function decorateAgentMentions(node: MarkdownNode): void {
  if (!node.children || node.type === "link" || node.type === "linkReference") return;

  node.children = node.children.flatMap((child) => {
    if (child.type !== "text" || child.value === undefined) {
      decorateAgentMentions(child);
      return child;
    }

    const segments = splitAgentMentionText(child.value);
    if (segments.length === 1 && segments[0]?.type === "text") return child;

    return segments.map<MarkdownNode>((segment) =>
      segment.type === "text"
        ? { type: "text", value: segment.content }
        : {
            type: "text",
            value: segment.content,
            data: {
              hName: MENTION_TAG,
              hProperties: { handle: segment.handle },
            },
          },
    );
  });
}

type MentionProps = {
  [key: string]: unknown;
  children?: ReactNode;
  handle?: string;
};

function Mention({ children, handle, onAccent = false }: MentionProps & { onAccent?: boolean }) {
  return (
    <span
      data-agent-mention={handle}
      className={cn(
        "rounded px-1 py-0.5 font-semibold",
        onAccent
          ? "bg-primary-foreground/15 text-primary-foreground"
          : "bg-cyan-500/12 text-cyan-800 ring-1 ring-inset ring-cyan-500/20 dark:text-cyan-200",
      )}
    >
      {children}
    </span>
  );
}

function AccentMention(props: MentionProps) {
  return <Mention {...props} onAccent />;
}

const remarkPlugins: NonNullable<StreamdownProps["remarkPlugins"]> = [
  ...Object.values(defaultRemarkPlugins),
  remarkAgentMentions,
  remarkTeamReferences,
  remarkFileReferences,
];
const allowedTags = {
  [MENTION_TAG]: ["handle"],
  ...teamReferenceTags,
  ...teamTaskLinkTags,
  ...fileReferenceTags,
};
const components = {
  [MENTION_TAG]: Mention,
  ...teamReferenceComponents,
  ...teamTaskLinkComponents,
  ...fileReferenceComponents,
} satisfies Components;
const accentComponents = {
  [MENTION_TAG]: AccentMention,
  ...teamReferenceComponents,
  ...teamTaskLinkComponents,
  ...fileReferenceComponents,
} satisfies Components;

/**
 * Markdown whose operational agent mentions render distinctly from ordinary text. Given the team's
 * tasks, it links their whole IDs, which only a Team pane can show.
 */
export function AgentMentionMarkdown({
  content,
  onAccent = false,
  tasks,
}: {
  content: string;
  onAccent?: boolean;
  tasks?: readonly TeamTask[];
}) {
  const plugins: typeof remarkPlugins = tasks?.length
    ? [...remarkPlugins, [remarkTeamTaskLinks, { taskIds: new Set(tasks.map(({ id }) => id)) }]]
    : remarkPlugins;
  return (
    <Markdown
      preserveLineBreaks
      plugins={codePlugins}
      remarkPlugins={plugins}
      allowedTags={allowedTags}
      components={onAccent ? accentComponents : components}
    >
      {content}
    </Markdown>
  );
}
