# Providers

The Providers feature owns available models and adapts installed agent CLIs to the shared Sessions
model. Sessions builds on this feature for native execution and history; model selection across
the workspace consumes the same provider-owned catalog and configuration.

- `model/` defines `ModelInfo`, the validated `ModelConfiguration`, model options, and the pure
  normalization, identity, and display helpers shared by every consumer.
- `queries.ts` and `server/functions.ts` expose one catalog of provider installation metadata and
  enabled models to the browser. The workspace
  route preloads the query during SSR and hydrates it through the existing Query integration.
  Provider setting changes, successful CLI update checks, and workspace reconnects invalidate that query.
- `useModels.ts` exposes the catalog and its availability, composing Workspace's default-model
  preference through its settings hooks. `useHasModels` subscribes only to catalog availability.
- `useProviders.ts` combines catalog metadata with Workspace's `disabledProviders` preference.
  Settings lists every registered provider; the sidebar filter lists installed, enabled providers.
  Its `setEnabled` operation is used by Settings. Claude starts disabled. Sidebar filters are local
  UI state and never change provider enablement.
- `components/ModelPicker.tsx` owns the controlled model and configuration pickers.
- `components/ProviderSettings.tsx` owns enablement, CLI updates, and subscriptions in Settings. Version reads
  share one query for all installed providers while Settings is open, outside catalog loading. Disabled
  providers still show their version but cannot be updated. Each enabled provider reads its account's
  subscription through its own query, at most once a minute, so a slow or failed read affects only
  its own row. The plan's name sits beside the version; one Usage toggle reveals every limit.
  `server/cli.ts` owns installation checks through `Bun.which(providerId)` and the shared `--version`
  and `update` commands. Updates compare versions before and after; unchanged does not prove an installation
  is current (some installers require manual updates). Restart Agent Teams to use updated runtimes.
- `server/provider.ts` defines `SessionProvider`, `SessionConnection`, and the configuration
  supplied by Sessions. Connections expose the provider reference used by `Session.provider`;
  history and resume receive the relevant identity fields from the same `Session` type.
  `readSubscription` maps the signed-in account's native plan and limits to a
  `ProviderSubscription`; an account using an API key has none.
  Native SDK and protocol types stay inside their implementations.
- `server/index.ts` registers the providers, aggregates their available catalogs,
  isolates discovery failures, and stops their shared processes on server shutdown.
  Model discovery shares one process-wide promise per provider until shutdown or a successful CLI
  update check; failed discovery is evicted so the next request can retry. Updates evict only that
  provider's models and broadcast `providers.changed` to refresh client catalogs and versions.
  Running native processes retain their version until restarted. Restart the server and reload
  the page after installing or removing a provider. Enabled providers are selected outside
  the cache, so toggling one never rediscovers the others. Session catalogs share only overlapping
  reads per provider; settled reads are discarded, so later requests discover fresh histories.
  A provider that cannot discover its catalog contributes no entries and remains
  visible in Settings. Disabling removes discovery and closes its open session panes; it does not
  delete history or stop server work already running.
- [`server/copilot/`](server/copilot/AGENTS.md) implements the contract through the
  GitHub Copilot SDK.
- [`server/codex/`](server/codex/AGENTS.md) implements it through the Codex app-server.
- [`server/claude/`](server/claude/AGENTS.md) implements it through the Claude Agent SDK.
- `server/agentHost/` implements it for a pool node whose agent host runs sessions over the Agent
  Host Protocol (AHP): a machine's VS Code agent host or an Airlock proxy's, and
  `server/copilot/sandbox.ts` for a sandbox node's Copilot runtime. See
  [Node providers](#node-providers).
- [`INTEGRATION.md`](INTEGRATION.md) records the capability inventory and native limits.

Sessions owns public IDs, draft records, native identity, role policy, tools, instructions,
skill installation, artifact locations, connection retention, queues,
completion, and broadcasts. It supplies providers with prepared skill directories,
image inputs, and question policy on creation and resume. Providers must not reach
into the Sessions registry, runtime, persistence, or resource layout.

Every configuration carries a `toolGuard` from [Security](../security/AGENTS.md). Providers
translate native tool calls into Security's `AgentAction`s, `review` them before they run where the
native SDK can hold a call, and `screen` their results where it can replace them. Copilot and
Claude do both through native hooks; Codex can only screen completed items. A provider that can
answer a one-off prompt with no tools and no retained history implements `respond`, which
Security's judge uses; Copilot does.

Team-owned Worker sessions receive composed Agent identity instructions and Team tools like
any other Session configuration. Providers receive no Agent-specific protocol or metadata.
Sessions tool declarations can mark a tool `alwaysAvailable` to include its schema without
discovery. Copilot maps this to `defer: "never"` on create and resume, Codex to
`deferLoading: false` on its durable tool declaration, and Claude to
`anthropic/alwaysLoad` tool metadata. Unmarked tools retain each provider's normal discovery policy.

All providers project into Sessions' `SessionEvent` and use its shared reducer. This model
dependency does not give providers ownership of `SessionState`.
`delta`, `reasoning_delta`, and `tool_output_delta` carry incremental text. `assistant_message`
supplies complete message text, and `reasoning` replaces the current reasoning text. Native block
assembly belongs in each projector; canonical text never mixes incremental and cumulative semantics.
`context_usage_changed` reports the root conversation's context occupancy against its model's window;
subagent usage is not the parent's and is dropped.
`usage` deltas carry a call's `tokens` (input including cache reads and writes, output, cache
reads, and cache writes) when the provider reports them per call. Copilot does, from its durable
`session.usage_record` receipts. Claude and Codex report no credits and emit no `usage` events, so
their sessions stay unreported rather than unavailable; their token counts are not clean per-call
receipts either. Claude restates one response's usage on each of its content blocks, and Codex
reports tokens only live, as a thread total and an unidentified latest-request breakdown.
`server/copilot/activity.ts`'s `readCopilotActivity` streams a native `events.jsonl` into the
timestamped events Sessions' activity backfill folds. Native idle events are ephemeral, so work ends
where a root turn ended and input or a notification followed, or at an abort, error, or process
boundary.
A provider's `end` notification ends native work; the session runtime drains its queue
before publishing completion. Disconnecting a browser never disconnects the provider.

`ModelConfiguration.provider` and `Session.provider.id` select the provider;
these shared value fields also distinguish models with the same name across catalogs.
Keep one model configuration and transcript shape across providers and all consumers.

## Node providers

Each node an agent pool lists is its own provider, `node:<machine>`, registered by the pool's link
([Connectors](../connectors/AGENTS.md)) through `registerNodeProvider` for as long as the pool
lists it. Node providers stay out of the catalog: a sub session asks for one by node, and
`getSessionProvider` resolves it. Sessions lists a node's sessions from their records instead, and
the session catalog names each by its worker, since no provider titles it. A node no pool lists
anymore resolves to `SessionConnectionUnavailableError`, so its sessions can still be closed.

- A sandbox node's provider (`copilot/sandbox.ts`) is the Copilot provider's session operations
  over its link's runtime client: each session in a folder of its own in the microVM, with a model
  the runtime offers or else its own, and model calls sent to the placeholder host the microVM's
  egress proxy rewrites to Copilot. Copilot's memory, skills, and image generation stay off, since
  they call GitHub, which the microVM can't reach. Its tools and the guard's hooks run here, so the
  guard reviews a sandbox session's calls as it does a local one's. A client that stops ends its
  sessions' turns, and Sessions resumes them through the next connection.
- `provider.ts` runs sessions through the node link's live client in the host agent for the node's
  kind. A machine's run in the host's Copilot agent (`copilotcli`), each in its own folder under
  the node's scratch folder, in interactive mode, whose final answer is the model's own (autopilot
  appends a task summary after it). An Airlock node's run in its `airlock` agent with the host's
  default configuration, each as an Airlock task on whichever runner takes it; Airlock never runs
  a client's tools, and a turn it starts itself, such as after an approval, reaches the owner only
  through the session's next follow-up. Creating subscribes to the session URI first, so a retried
  create reuses the session it made. History pages every turn in with `fetchTurns` when the host
  pages them. Deleting cancels a running turn and archives the session on the node,
  so an old attempt never works beside its replacement; while the node is out of reach, it does so
  once the node connects again. Otherwise a node out of reach throws
  `SessionConnectionUnavailableError`.
- `connection.ts` holds a session's subscription, which keeps Agent Teams the session's active
  client with its tools registered. A new session's first message carries Agent Teams' instructions
  in `<agent_teams_instructions>`, which projection strips. A message starts a turn whose ID is the
  message's client ID, or steers the running turn. An action the host refuses changes nothing: a
  refused message ends the run with the host's reason, and the next message still carries the
  instructions. The host holds Agent Teams' own tool calls for
  this client, which approves them and runs them; it holds native calls the guard then reviews,
  choosing the host's matching option. Completed native calls are screened, which records external
  writes; the host can't take a replaced result. Input requests are declined, since nobody watches
  a remote session to answer.
- A run goes on at the node when its connection drops, so the connection waits for the node to
  reconnect through whichever link the pool now has for it (`nodeLinks`), so a pool edit or reload
  doesn't end the run. It then registers its tools again, resubscribes, catches the transcript up
  from the chat's state, and resends any answer the host still waits on. Sends in the meantime are
  `SessionConnectionUnavailableError`. It gives up once the link marks the node unreachable, ending
  the turn with an error that says the run may have gone on there. A host that replaced a lost one
  reopens the session as it was saved, without a turn the lost host was running, so that turn ends
  with an error saying the lost host may have finished it.
- `projector.ts` translates chat actions live, read against the chat state they produced, and a
  chat's turns from history, into the same transcript. System messages ride in the native message's
  `_meta`. The host ends a steered turn and starts the next from its steering message, so a turn
  ends only when no steering message is pending, and the next turn takes that message's client ID.
  The host echoes a client tool's completion before reporting its own; one ends the call. After a
  gap, `catchUp` emits the replies and tool calls the transcript is missing and the turn's end.

## Native workarounds

Code that compensates for a native SDK or CLI defect starts with a `Workaround` comment naming the
version where the defect was seen and when the code can be removed. Each one is listed here, so
check the list whenever a provider is upgraded:

- Claude resume (`server/claude/provider.ts`): the CLI never restores reasoning effort, and it
  restores the model only when it recognizes it, falling back to its default otherwise (seen with
  CLI 2.1.302). Resume starts with the model and effort of the last reply in history instead. A
  session with no successful reply still starts on the CLI default. Remove once the CLI restores
  both itself.
- Claude transcript directory (`server/claude/history.ts`): `getSessionInfo()` reads `cwd` only
  from a transcript's first 64 KB, so a large first message hides it (seen with SDK 0.3.302).
  `readDirectory` reads the first transcript entry that records one instead. Remove once the SDK
  finds it itself.
- Copilot computer use (`server/copilot/computerUse.ts`): headless SDK servers load no built-in
  plugins, so sessions cannot request computer use (seen through CLI 1.0.100-1). Respect the
  user's opt-in by registering that runtime version's bundled stdio server. Remove when the SDK
  exposes activation or headless honors the setting.
- Copilot generated images (`server/copilot/generatedImages.ts`): `image_generation` returns images
  without saving them and has no output path (seen through CLI 1.0.100-1). A post-tool hook saves
  them and reports the path so agents can attach them. Remove when Copilot writes them to disk
  itself.
- Copilot team protocol (`../teams/server/tools.ts`): deferred external tools can become
  unavailable on later turns after compaction (reproduced with CLI 1.0.102 and 1.0.104).
  The four essential team tools opt out through `alwaysAvailable`. Reconsider deferral only
  once discovery works reliably after compaction, on later turns, and after resume.
- Copilot usage receipts (`server/copilot/usage.ts`): CLI 1.0.105 emits durable
  `session.usage_record` events that SDK 1.0.24 does not yet declare. The adapter extends
  the native event union with the existing SDK usage payload. Remove the extension once
  the SDK declares the receipt.
