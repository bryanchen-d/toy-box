import type { ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { FileText } from "lucide-react";
import type { Components } from "streamdown";
import { useWorkspaceSurface } from "@workspace/hooks/layout/surface";
import { createEditorPaneId } from "@workspace/model/panes";
import type { WorkspaceFile } from "../model";
import { getPathBasename } from "../model/paths";
import { resolveFileLink } from "../server/functions";

/**
 * Opens the file a link names beside the current pane, or brings forward the pane already showing
 * it. The server resolves the link, against `source` when it was written inside a file.
 */
export function useOpenFileLink(source?: WorkspaceFile): (href: string) => void {
  const { revealFile, focusedPaneAtom } = useWorkspaceSurface();
  const { mutate } = useMutation({
    mutationFn: (href: string) => resolveFileLink({ data: { file: source, href } }),
    onSuccess: (target) => {
      if (!target) return;
      if (revealFile) revealFile(target);
      else focusedPaneAtom.set(createEditorPaneId(target));
    },
  });
  return mutate;
}

const TAG = "file-reference";

type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MarkdownNode[];
  data?: { hName: string; hProperties: Record<string, string> };
};

// Outside a file there is nothing to resolve a relative path against.
const ABSOLUTE_FILE_URI = /^file:(?:\/|[a-z]:[\\/])/i;

/** Markdown links to absolute `file:` URIs open their files; code and other links stay as written. */
export function remarkFileReferences() {
  return (root: MarkdownNode) => {
    function visit(node: MarkdownNode) {
      if (!node.children) return;
      node.children = node.children.map((child) => {
        if (child.type === "link" && child.url && ABSOLUTE_FILE_URI.test(child.url)) {
          return {
            type: "text",
            value: textOf(child) || getPathBasename(filePath(child.url)),
            data: { hName: TAG, hProperties: { uri: child.url } },
          };
        }
        visit(child);
        return child;
      });
    }
    visit(root);
  };
}

function textOf(node: MarkdownNode): string {
  return node.value ?? node.children?.map(textOf).join("") ?? "";
}

/** The readable path a `file:` URI names, such as `Q:/notes/plan.md`. */
function filePath(uri: string): string {
  try {
    return decodeURIComponent(new URL(uri).pathname).replace(/^\/(?=[a-z]:)/i, "");
  } catch {
    return uri;
  }
}

function FileReferenceLink({
  uri,
  children,
}: {
  [key: string]: unknown;
  uri?: string;
  children?: ReactNode;
}) {
  const openFileLink = useOpenFileLink();
  if (!uri) return <span>{children}</span>;
  return (
    <button
      type="button"
      title={filePath(uri)}
      data-streamdown="link"
      className="wrap-anywhere appearance-none text-left font-medium text-primary underline"
      onClick={() => openFileLink(uri)}
    >
      <FileText aria-hidden className="mr-0.5 inline size-3.5 align-[-0.125em]" />
      {children}
    </button>
  );
}

export const fileReferenceTags = { [TAG]: ["uri"] };
export const fileReferenceComponents = { [TAG]: FileReferenceLink } satisfies Components;
