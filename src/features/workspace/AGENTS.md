# Workspace

Workspace is Agent Teams' application composition feature. It owns two sibling capabilities:

- the shared projection and update plane that composes authoritative facts from Sessions, Teams,
  Inbox, Automations, Workers, Files, and Apps without becoming another source of truth;
  and
- the browser-local shell that composes feature-owned panes into the desktop, mobile, and Hyper
  layouts.

The projection has no knowledge of panes or layout. The shell consumes the projection where
cross-feature presentation requires it. Workspace is therefore a high-level feature: sibling
features contribute facts and surfaces, while the main route assembles the product through
Workspace.

Feature components may consume narrow Workspace capabilities such as pane slots and output
presentation; those reusable capabilities remain independent of their consuming features.
`src/shared` remains independent of feature modules.

## Shared projection

`WorkspaceState` is the aggregate read model delivered during SSR and refreshed after reconnects.
It includes settings, sparse session activity, Hyper membership, active workers, custom editors,
and environment capabilities. Feature databases, registries, files, and session history remain
authoritative; Workspace only assembles the shared coordination values.
Sessions, Teams, Automations, Inbox, Apps, and Providers have independent Query catalogs
preloaded by the main route. The session catalog supplies durable ownership for generic session
classification; feature catalogs supply the records needed by their own surfaces.

The snapshot path reads those feature-owned facts once; the event path incrementally maintains the
owning caches. Features publish accepted changes through `server/events.ts`, while
the central pure reducer owns only composition invariants—for example, removing projected
workers when an app disappears. It never performs a feature's persistence or lifecycle work.
General invalidation hints such as `session.touched` remain reducer no-ops and instead prompt the
owning feature cache to recover from its authoritative snapshot.
Inbox owns its list query and handles `inbox.changed` and `inbox.entry.deleted` in its feature cache.
Its entries are absent from `WorkspaceState`; presentation combines the Inbox list with shared
Session activity where needed. The shared stream routes its events without another connection.
Apps owns its definitions, saved instances, and shares in one catalog query; its cache handles
app events and share cleanup. Workspace routes those events and refreshes the catalog on reconnect.
Each server value has one owning cache; cross-feature consumers compose those caches directly.

`disabledProviders` controls model and session discovery, with Claude disabled by default.
Provider availability and pin changes are published after persistence, then invalidate session
catalog membership on every client. Provider changes also invalidate the provider catalog.
Other preferences retain their existing optimistic updates.
`showSessionsAndAutomations` defaults off and is shared across clients. It hides the
standalone Sessions and Automations panels, their creation menu (including session-backed
document and whiteboard drafts), and the new-session shortcut. Automation scheduling pauses
while it is off. Existing panes, direct links, manual automation runs, team agents, team
routines, Apps, Inbox, and Hyper remain available; this is not a session-runtime capability gate.
Sidebar text, provider, and external-session filters are browser-local route state; they do not
write workspace settings or alter open panes.
`showSidebarTools` defaults off and is shared across clients. It hides the Hyper session,
Files/Screens browser, and Terminal buttons in both the expanded sidebar and collapsed rail
without closing open surfaces or disabling their capabilities.
`showApps` also defaults off and is shared across clients. It hides only the Apps sidebar
section; open app panes, direct links, and app capabilities remain available.

[`model/state/reducer.ts`](model/state/reducer.ts) applies the same `WorkspaceEvent` transitions on
the server and in each browser. The sparse `sessionStates` map retains only meaningful shared
activity: active work or unread completion. Active work carries `since`, stamped from the `at` of
the event that began the run; waiting and background keep it and a new run restarts it.
Background sessions remain live but do not count as foreground work. Draft sessions live in
the Sessions catalog; ordinary read-idle sessions have no workspace activity entry.

[`model/state/drafts.ts`](model/state/drafts.ts) defines saved drafts: each composer's unsent
text, keyed by its owner (`session:<id>`, `team:<id>`, or `inbox`). A `draft.changed` action
carries a client's edit; the server stamps it, keeps it in a process-local map for a day after its
last edit, and broadcasts it. Deleting a session or team drops its draft. A session's draft
marks its sidebar row and keeps it in the catalog. [`hooks/useSavedDraft.ts`](hooks/useSavedDraft.ts)
is the composer-facing hook: it applies edits locally, debounces them out, adopts other clients'
edits but not its own echoes, syncs a cleared draft at once, and flushes on unmount. It returns
the `value` and `onValueChange` a composer draft takes; images stay local to each client.

[`queries.ts`](queries.ts) is the canonical TanStack Query interface to that projection. It owns
snapshot identity, optimistic workspace commands, and a per-`QueryClient` event journal that keeps
an in-flight snapshot from overwriting newer events. [`hooks/state.ts`](hooks/state.ts) exposes
narrow reactive selectors and the two client command hooks; it does not copy server state.

[`hooks/useWorkspaceSync.ts`](hooks/useWorkspaceSync.ts) is the single browser sink for the
at-most-once workspace SSE stream. The root route captures the process-scoped broadcast revision
before its SSR loaders run. The stream's opening message checks that revision without another
request: an unchanged initial connection reuses the hydrated queries, while a mismatch refreshes
the aggregate snapshot and Session, Team, Automation, Inbox, Apps, and Provider catalogs in the
background. Reconnects always refresh, including after page visibility changes, so native history
changed outside Agent Teams is rediscovered. Subsequent events update their owning Query caches. The revision survives HMR,
changes after a server restart, and requires no event buffer. Events announce accepted changes;
they are synchronization hints, not durable truth or a replay log.
The shared SSE response bounds queued encoded bytes, including retry and heartbeat frames,
to 8 MiB. A single oversized frame may stand alone plus the opening retry prelude; this is
not a strict maximum-frame limit. Overflow errors only that response and releases its
listener and timer. Workspace reconnect refreshes authoritative queries; Teams retains its
revision replay/snapshot recovery and Files registers with the current modification time.

[`server/functions.ts`](server/functions.ts) validates remote ingress for hydration, shared
workspace actions, and settings updates, then delegates to the plain operations in
[`server/index.ts`](server/index.ts). That module assembles the cross-feature snapshot and owns
Workspace-level orchestration. [`server/tools.ts`](server/tools.ts) exposes Workspace-owned settings
updates to model sessions. [`server/state/`](server/state) owns only workspace-wide coordination:
sparse shared session activity, Hyper membership, settings, and environment capabilities.
[`server/events.ts`](server/events.ts) owns the process-local fan-out behind the shared
[`routes/api/workspace.ts`](routes/api/workspace.ts) SSE route.
Shared SQLite connection management and schema composition stay in [`../../server/`](../../server), while
each feature owns its schema, records, and lifecycle. Workspace's own `server/state/schema.ts`
defines the durable settings table.

Browser-local pane topology, focus, layout, and client identity are deliberately absent from the
server projection.

## Pane model

`WorkspacePane` is the shared presentation value for seven kinds of content:

- Inbox is the stable fallback when no root pane is selected.
- A session pane is sourced by its own session ID.
- An editor pane presents a session artifact or machine file.
- A canvas pane presents an SDK-provided URL associated with its source session.
- A screen pane presents a native host capability by Screens-owned ID.
  Each visible canvas owns its connection and renderer. Closing a pane
  does not stop the source application.
- An app pane presents one durable app instance and is not inherently session-backed.
- A team pane presents one durable shared bus. Its artifacts retain their Files-owned identity
  when revealed as ordinary root editor panes rather than published as linked panes.

A session `.toy` artifact app remains an editor pane. Reusing the app compiler
and mounted runtime does not add another pane kind or transfer ownership from its
source file.

Each pane has a stable ID that represents mounted identity. [`model/panes.ts`](model/panes.ts) owns
identity, source relationships, reachability, ordering, and focus policy as pure functions. Root
sessions, files, apps, teams, and screens are deduplicated and capped at four panes. Active session,
Inbox, and app panes can publish linked panes through a browser-local graph owned by their workspace
surface. That graph contains composition only; it never copies transcripts, Team messages, file
content, Inbox rows, or app state.
Explicit focus can bring an overflow artifact or child into the capped layout by replacing an
unrelated pane while retaining its publishers. Clearing focus restores the ordinary ordering.

`SessionPane` has three interaction modes:

- `active` is the primary interactive surface and publishes linked panes.
- `overlay` is interactive but secondary, so it does not publish another layer.
- `passive` stays live without accepting input or acknowledging the session as read.

Pane `variant` is a separate host concern. `WorkspacePaneView` maps one pane value to its feature
component and scopes host-owned action and status slots around it. Descendants declare controls
with `PaneActions` or `PaneStatus` without receiving DOM targets. This lets the grid and pager hosts
compose identical content for the main, mobile, and Hyper surfaces while preserving each feature's
lifecycle.

## Layouts and compositions

[`components/layout/WorkspaceLayout.tsx`](components/layout/WorkspaceLayout.tsx) owns the responsive
hydration boundary. It preserves both compact and desktop HTML during SSR, then mounts only the
matching client composition. `MobileWorkspaceLayout` owns the compact sidebar, pager, and terminal
overlay; `DesktopWorkspaceLayout` owns desktop placement plus the transient mechanics of its
resizable terminal drawer. Shared workspace state and commands remain in the route composition
root rather than either responsive presentation.

[`components/panes/hosts/WorkspaceGrid.tsx`](components/panes/hosts/WorkspaceGrid.tsx) is the
always-mounted desktop host. It lays out up to four panes, preserves useful sizing as panes change,
and owns maximize and restore behavior.

[`components/panes/hosts/WorkspacePager.tsx`](components/panes/hosts/WorkspacePager.tsx) is the
compact host used by mobile and Hyper. It keeps inactive pages mounted so paging preserves scroll
and local surface state, and portals the active pane's controls into its toolbar.

`components/panes/hosts` owns collection geometry and pane visibility. `components/panes/shell`
owns the single-pane feature adapter and the chrome slots supplied by those hosts. Neither owns the
feature state rendered inside a pane.

[`components/outputs/`](components/outputs/) groups `ComposerTray.tsx`, `ArtifactPill.tsx`,
`ChecklistPopup.tsx`, and `PagePreview.tsx` for Session and Team output presentation;
`PagePreview` is the sandboxed thumbnail that HTML artifacts and a Team's preview share. They combine Files identity and
previews with the current surface's pane focus and file-worker activity. Callers supply their
artifacts in their own order, checklist, and additional controls; an owner that lets the user
archive artifacts supplies `onArchiveArtifact` and leaves archived ones out, and one with its own
arrangement surface supplies `onManageArtifacts`.

One sparse browser cookie retains non-default `WorkspaceLayout` values across reloads and SSR.
`sidebarCollapsed` is the shared visibility fact: it produces the desktop rail or reveals the
mobile workspace, whose no-root fallback is Inbox. The main surface also hands Team panes the
panel they open beside chat, what each recently shown Team last had open there, each Team aside
kind's resized share, keyed by kinds Teams names,
and whether Team chat composers show their tray.
The expanded Teams sidebar panel fills the available height; the other list panels retain
their compact, capped scrolling bodies. When standalone Sessions is also expanded, Teams
gets three shares of the flexible height to Sessions' one.

[`components/layout/HyperSession.tsx`](components/layout/HyperSession.tsx) is an independent
mini-workspace around a managed session. It has its own roots, focus, and publication graph while
reusing the ordinary pager and pane components. Promotion preserves the transcript and live
runtime while transferring lifecycle management into the normal workspace.

[`../sessions/components/SessionPreview.tsx`](../sessions/components/SessionPreview.tsx)
renders a passive session in a delayed hover popover. [`../sessions/components/SessionOverlay.tsx`](../sessions/components/SessionOverlay.tsx)
is the reusable follow-up surface for session-backed output shown without its source session pane.

## Ownership and extension

- [`router.tsx`](router.tsx) constructs the TanStack Start router, while [`routes.ts`](routes.ts)
  assembles Workspace and feature-owned route modules into the application route tree.
- [`routes/__root.tsx`](routes/__root.tsx) owns the document shell, global presentation providers,
  and initial Workspace hydration. Its stylesheet is co-located in the same route boundary.
- [`routes/index.tsx`](routes/index.tsx) is the main composition root. It derives root panes
  from the URL and supplies shared state and commands to the responsive workspace shell.
- [`hooks/layout/surface.tsx`](hooks/layout/surface.tsx) owns the independent Main and Hyper surface
  stores. [`hooks/layout/panePublications.ts`](hooks/layout/panePublications.ts) owns publication
  transitions and editor display mode.
- [`components/panes/shell/WorkspacePaneView.tsx`](components/panes/shell/WorkspacePaneView.tsx) is
  the single host-to-feature adapter. Feature components own content behavior; Workspace owns
  placement, focus, and chrome.
- [Sessions](../sessions/AGENTS.md), [Teams](../teams/AGENTS.md),
  [Inbox](../inbox/AGENTS.md), [Files](../files/AGENTS.md), and
  [Apps](../apps/AGENTS.md) own the data and behavior rendered in their panes. Teams owns
  its Agent identity and membership UI.
- [Terminal](../terminal/AGENTS.md) owns its PTY and connection lifecycle; the main route
  owns only shared drawer visibility and size, while each responsive layout owns placement and
  transient presentation mechanics.

To add a pane kind, define its stable identity and source relationship, render it once in
`WorkspacePaneView`, and extend ordering or focus policy only when product behavior requires it. To
add a workflow, compose existing panes and choose its host, focus surface, and session interaction
mode.

Preserve these invariants:

- Feature state remains authoritative; Workspace is an aggregate projection and composition shell.
- Pane IDs describe mounted content identity, and React keys follow them when content must remount.
- Passive previews may stream live work but must not acknowledge it as read.
- Secondary session surfaces must not recursively publish linked panes.
- Pane content publishes through its current surface and must not choose between Main and Hyper.
- Every session-backed output retains its source session so overlays and follow-up stay generic.
