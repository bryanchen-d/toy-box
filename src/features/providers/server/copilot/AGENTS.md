# Copilot provider

`provider.ts` implements the [provider contract](../provider.ts) using the
installed GitHub Copilot CLI and SDK. It owns SDK configuration, catalog, and metadata queries;
`client.ts` owns the shared native process. `connection.ts` adapts one native handle into domain operations;
Sessions alone owns its registry, execution lease, queue, and lifetime. History, create, resume,
and delete run over a `CopilotRuntime` (`copilotRuntimeSessions`): the client that reaches a
runtime and the session settings it takes, so `sandbox.ts` reuses them for a sandbox node's
runtime in its microVM, with Agent Teams' tools (`copilotTools`) and the Security guard's hooks
still running in this process.
Sessions' registry and live streams outlive a dev server restart, which stops the client, and the
SDK disconnects a stopped client's sessions without telling their handlers. So `client.ts` gives
each client a stop signal: when it fires, each of its connections ends its live turn with an error
and answers later subscriptions, sends, renames, and rewinds with
`SessionConnectionUnavailableError`, so Sessions resumes through the next client, as with a closed
Codex transport.

`projector.ts` translates SDK events, tool aliases, SQL todos, background subagents,
questions, and native canvas activity. `provider.readHistory()` uses that same projector.
Root `assistant.idle` projects the nonterminal `background` status; only `session.idle`
ends execution after background agents and attached shell commands have finished.
Reasoning-only assistant messages with neither text nor tool requests are not transcript
boundaries; they can arrive between another message's streamed text and completion.
Subagent reasoning streams beneath its agent call and resets at each child turn; the reply's
durable `reasoningText` replaces that ephemeral preview, so history converges with live state.
`attachments.ts`, `modelConfiguration.ts`, and `models.ts`
keep native data shapes outside the Sessions model. Shared Agent Teams tool effects live
in Sessions' `toolProjection.ts`; Copilot-specific completion rules stay here.
System messages use Sessions' shared display codec in the native `displayPrompt` field and send
with native `system` provenance. The projector decodes those messages before dropping other
model-only system events.
The projector resolves persisted attachment references from native `session.binary_asset`
events or inline blobs returned by `sessions.readPersistedEvents()`. The native reader restores
attachment bytes without activating the session.
Sessions opt in to native image generation, which is not persisted, on both create and resume.
Images in a tool's native output (`result.contents`) become its result attachments; images sent
only to the model (`binaryResultsForLlm`), such as `view` and screenshots, stay out of the transcript.
`generatedImages.ts` is a post-tool hook that saves each generated image under
`~/.copilot/generated_images/<session>/` and tells the model the path, as Codex does, so agents
can attach it.
`guard.ts` applies Security's tool guard through the same hooks. `onPreToolUse` reviews every call
and may hold it for the owner's approval; Copilot waits for the hook. `onPostToolUse` replaces an
untrusted result's `textResultForLlm` with its envelope. Copilot saves a result too large to show
to a temp file before hooks run and passes the hook a notice naming it, so `onPostToolUse` reads
that file (only Copilot's own `<n>-copilot-tool-output-<id>.txt`) for the judge. Copilot names MCP
tools `<server>-<tool>`, and none of its own tools contain a hyphen. `respond.ts` answers Security's
one-off prompts in a tool-less session with no config discovery, deleted afterwards and hidden from
`listSessions()` meanwhile.

Copilot uses the Sessions-owned UUID as its native session ID.
The registry persists the provider and resolves native identity for resume, history, and deletion.
Creation and resume pass the working directory and model selection in the native session
configuration, which applies them without follow-up RPCs. The applied model
seeds the live Session stream at creation and resume; persisted `session.start` and `session.resume`
events project those selections into historical replay.
Explicit/automatic names and conversation-only rewind use native SDK RPCs.
Skills include native discovery and the role-scoped bundled directories supplied by
Sessions. Native permissions follow Agent Teams' existing trusted-owner policy.
Tool validation and handler errors return explicit failed results with actionable text rather
than escaping to the SDK's generic failure. Validation errors include their input field paths;
handler exceptions are also logged server-side. A failed call does not prevent a corrected retry.
Set both `textResultForLlm` and `error` on a failed native result: Copilot records the latter in
failed tool events, so text alone does not preserve the error in the transcript.
`computerUse.ts` respects the user's `enabledMcpServers` computer-use opt-in.
Headless SDK servers load no built-in plugins, so create and resume register
the matching CLI version's cached computer-use binary as a stdio MCP server.
If that optional binary is missing, it warns and starts without computer use.
This supplies the provider's tools; Screens itself only lists human-viewable screens.

Session discovery, workspace context, and snapshot freshness use `listSessions()` and
`getSessionMetadata()`; history pages through `rpc.sessions.readPersistedEvents()` without
acquiring a connection. Do not read native history files directly.

Preserve the recorded live/history fixtures under `tests/fixtures`. Changes to native
projection must produce the same canonical reducer state live and after reopen.

`usage.ts` projects durable `session.usage_record` receipts, usage checkpoints, and shutdown
totals into canonical Session usage. One AI credit is 1e9 nano-AIU. Receipts include native
subagents; source sequence watermarks prevent duplicate charges and checkpoint overlap.
Ephemeral `assistant.usage` is not counted again. Coverage comes from native credit status,
not the premium-request multiplier or token counts. Legacy totals without coverage are partial
(or unavailable for an unreported zero), never assumed complete.

Keep native SQL parsing, event aliases, pending-input correlation, SDK permissions,
FFI handling, and non-authoritative background tool completions inside this implementation.
