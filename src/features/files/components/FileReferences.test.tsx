import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { defaultRemarkPlugins } from "streamdown";
import { Markdown } from "@/shared/ui/markdown";
import { fileReferenceTags, remarkFileReferences } from "./FileReferences";

/** Opening a file needs a workspace, so a stand-in shows what each reference would open. */
function FileReference({
  uri,
  children,
}: {
  [key: string]: unknown;
  uri?: string;
  children?: ReactNode;
}) {
  return <i data-uri={uri}>{children}</i>;
}

function render(content: string) {
  return renderToStaticMarkup(
    <Markdown
      remarkPlugins={[...Object.values(defaultRemarkPlugins), remarkFileReferences]}
      allowedTags={fileReferenceTags}
      components={{ "file-reference": FileReference }}
    >
      {content}
    </Markdown>,
  );
}

test("links to absolute file URIs open their files under the authored label", () => {
  const html = render(
    "See [Release **plan**](file:///C:/work/release%20plan.md) and [](file:/srv/notes/retro.md).",
  );
  expect(html).toContain('<i data-uri="file:///C:/work/release%20plan.md">Release plan</i>');
  expect(html).toContain('<i data-uri="file:/srv/notes/retro.md">retro.md</i>');
});

test("relative file links, other links, and code stay as written", () => {
  const source =
    "[Draft](file:draft.md) [Docs](https://example.com) [Thread](team:release/messages/4) `[Plan](file:///C:/plan.md)`";
  expect(render(source)).toBe(renderToStaticMarkup(<Markdown>{source}</Markdown>));
});
