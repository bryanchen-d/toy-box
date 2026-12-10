# Connectors

A connector is an app-level link to something outside a team that every team can talk to. A team
member or the user starts a team message with the connector's handle to send it that message. The
connector answers later in the same thread. A service is the one kind teams talk to; the others
are places where agents run work in remote sessions, each offering one or more agent nodes, which
`create_sub_session` names:

- A **service**, such as a Slack bot, serves the connector protocol below. It can also start a
  conversation with any team on its own, for example to relay a Slack reply. Agent Teams always
  dials the service and keeps that link open, so only the service needs to be reachable. Messages in
  either direction survive a restart or an outage on either side for up to five days.
- An **agent pool** lists machines, each a node whose VS Code agent host Agent Teams drives over
  the Agent Host Protocol (AHP) through its VS Code tunnel. Its design and plan are in
  [remote-agent-pool.brief](remote-agent-pool.brief).
- An **ASG**, an Azure sandbox group, is one node: a credential-free microVM in that group, whose
  Copilot runtime Agent Teams drives with the Copilot SDK.
- An **Airlock** proxy is one node, whose AHP host runs each session as a quarantined Airlock
  task.

## Domain model

```text
Connector      name (and the @handle derived from it), kind, client ID, received cursor
├─ service     transport
├─ agentPool   machines: name, workspaces, scratch folder, compute slots, draining
├─ asg         Azure group, size, repositories, allowed hosts, grants, draining
├─ airlock     agent host URL, token file, draining
├─ Status      connected, connecting, or unreachable, since when, and the last failure; live only
├─ Outbox      messages waiting for the connector, ordered per conversation
└─ Conversation one exchange with the connector, mapped to one team thread by Teams
```

- `Connector` owns its name and its kind's definition, stored together as `definition`. Its
  `@handle` follows the agent mention grammar and is unique across connectors. A transport is
  `{ type: "http", url }` for a reachable base URL (the same machine, the LAN, or a dev tunnel's web
  URL), or `{ type: "devtunnel", tunnelId, port }`.
- `connectorNodes` derives the nodes a connector offers, as `AgentNode`s: each machine of a pool,
  or the one node an ASG or Airlock proxy is, named for its connector. `agentNodes` adds each
  one's live state for agents and clients. A machine is named for itself, and its VS Code tunnel
  carries its agent host, so Agent Teams stores no secrets for it. Its workspaces map a
  repository, as `owner/name`, to the folder holding it on the machine. An Airlock connector names
  its proxy's agent host by the `ws://` address Airlock prints, without the token, and the file
  Airlock keeps that token in, which is read on each connection, so Agent Teams stores no secret
  for it either. An ASG names the Azure sandbox group its microVM runs in, its size (`ASG_SIZES`:
  small for reading and editing, large for building), the repositories, as `owner/name`, its
  sessions may clone, any further hosts they may reach, such as package registries, and its
  grants: what its sessions may use as the owner, each read-only where it can be. `githubRead`
  reads its repositories' issues and pull requests, `kusto` queries one cluster, and `mcp` reaches
  one remote MCP server with a token from gh, az, or the MSAL cache that server's own client keeps.
  `agentNodes` describes the grants to agents with `describeGrant`. The owner's az sign-in manages
  it, which needs the group's SandboxGroup Data Owner role, and its credentials live in the group's
  secret store, set on each connection from the owner's sign-ins. A draining node finishes its
  sessions but takes no new ones.
- The server keeps two private fields. `clientId` identifies this installation to the connector,
  which routes its own outbox by it, or to each node's agent host, which keeps a client's tools
  across reconnects. `receivedThrough` is the last service event applied, and the stream resumes
  after it.
- `ConnectorStatus` is never persisted: every server start begins connecting. A link that stays
  out of reach for 15 minutes becomes unreachable, keeping the time it lost the connector, until it
  reconnects, so an outage that needs someone to restore the connector can't go unnoticed.
  `ConnectorEntry` adds it and the count of undelivered messages for clients.
  At that threshold, Agent Teams notes queued work in the team and wakes each affected sender
  once per outage, including senders whose messages join an already-unreachable connector.
- A conversation has a `conversationId` minted by whichever side starts it. Each side maps it to
  its own state, and neither interprets the other's identifiers. Teams owns the
  `team_connector_threads` map from a conversation to its team thread.

## Wire protocol

The wire contract is version 1. A connector serves it; Agent Teams is always the client.

- `POST /connector/v1/messages` delivers one `ConnectorMessage`. `202` accepts it, including a
  repeated ID; `400` rejects it for good; anything else is retried.
- `GET /connector/v1/stream` is an SSE stream of connector events numbered by `seq`. It resumes
  after `Last-Event-ID` and pings at least every 20 seconds. A connector's `seq` must keep
  increasing across its own restarts, because Agent Teams skips anything at or below its cursor.
- `POST /connector/v1/ack` reports the applied cursor so the connector can prune its outbox.
- `PUT /connector/v1/directory` tells the connector which teams it can address.

Every request carries `X-Connector-Client`. Event content is free-form Markdown; a connector may
classify events with `kind`, but Agent Teams presents every kind alike and ignores fields it
doesn't use. An event that starts a conversation names its team with `to`. An event that answers a
message names it with `replyTo`, the ID Agent Teams sent that message with. Forwarded content
carries `origin`: where it came from and whether its requester is the owner or a bot. It may also
name where the content sits in its source, as `channel`, the message's `ts`, and its thread root's
`threadTs`, which agents pass back when they ask the connector to reply in that thread or act on
that message.

Messages and events may carry `attachments`: up to 4 files of `{ name, mimeType, base64 }`, each a
PNG, JPEG, GIF, or WebP image, Markdown, plain text, or PDF of at most 10 MB, named without a
path. The sender keeps within these limits and names what it left out at the end of the content,
such as `(Not forwarded: clip.webm, not a supported type)`; a receiver rejects anything else.
Agent Teams reads a message's files when it queues the message, so the queue keeps them however
the files change, and saves an event's files under `~/.agent-teams/connectors/<id>/<event>/`,
where its team message attaches them by path.

## Link lifecycle

Each kind supplies its own link behind the same start, stop, deliver, and status interface, and
`server/index.ts` starts the one a connector's kind needs. `server/link.ts` owns one live link per
service connector:

1. **Reach.** `server/devtunnel.ts` turns the transport into an endpoint: a base URL and the
   headers each request carries. A dev tunnel is reached at its port's HTTPS address with a
   one-day connect token from the owner's `devtunnel` CLI login, renewed within an hour of expiry,
   so Agent Teams stores no tokens and runs no forwarding process. An expired login renews once
   with `devtunnel user login --entra --use-integrated-windows-auth`, which succeeds silently for
   a Microsoft account on an Entra-joined machine; any other login needs its owner to sign in
   again, and the link's status says so. `listConnectorTunnels` reads the account's tunnels and
   ports from the CLI's JSON output when adding one, hosted tunnels first, leaving out VS Code's
   own Remote Tunnels.
2. **Follow.** The link reads the stream from its cursor. Any bytes, including heartbeat comments,
   prove the connection is alive; 60 seconds of silence reconnect it. Each event is applied durably,
   then the cursor advances and an acknowledgement follows. A failure while applying reconnects and
   replays from the cursor, so an event is never skipped, and one that can never apply (unreadable,
   or addressing no current team) is dropped rather than replayed forever. An apply that never
   settles holds neither a reconnect nor a stop; its event replays, and applying it again is harmless.
3. **Deliver.** While connected, the link posts the oldest undelivered message of each
   conversation, so a retry never reorders one. Failures back off from 5 seconds to 5 minutes with
   jitter. Reconnecting resumes delivery.
4. **Expire.** A message undelivered five days after it was queued is dropped, and the team that
   sent it gets a note. Reconnects back off from 1 second to 1 minute.

`server/nodes/` owns the link of every connector that offers nodes (`server/nodes/link.ts`). It
holds one connection per node, and `server/nodes/reconnecting.ts` gives every kind the same
lifecycle: one connection at a time, reconnected with backoff, unreachable after 15 minutes out of
reach, and handed to whoever waits. Each connector has its own link, so editing one never
reconnects another's nodes.

An ASG node's link (`server/nodes/sandbox.ts`) owns its microVM, through
`server/nodes/sandboxGroup.ts`, the only code that calls the sandbox service. It finds the microVM by
labels naming this installation, the node, and its size, so a restart reuses it with the sessions
it holds, or creates one of that size from Ubuntu and installs git, Node.js, and the Copilot CLI
while only the setup
hosts are reachable. A node's microVM work, through starting its runtime, runs in turn, so a link
that a dev reload starts while the last one is still creating the microVM or starting its runtime
reuses them instead of starting another, whose token would replace the running runtime's. Each connection
stores the owner's gh token and its grants' tokens (`server/nodes/grantTokens.ts`) as the group
secret, renewing them every half hour while it holds, locks the microVM down to its egress (`server/nodes/sandboxEgress.ts`), starts `copilot --headless` as an
unprivileged user unless it runs, with a connection token only root can read, and reaches it with
the Copilot SDK through the data plane's port forward, carried by a loopback listener. The egress
denies everything else with full inspection: the runtime sends model calls to a placeholder host
the proxy rewrites to Copilot with the token as bearer, git's clone requests for each listed
repository get the token as basic auth, and each grant's requests, matched by host, path, and
method, get its token as bearer: GETs of its repositories' issues and pulls on `api.github.com`, a
cluster's query endpoints but not its control commands, or an MCP server's endpoint, which the
Copilot provider adds to each sandbox session's MCP servers without headers. No token enters the
microVM, which has no other route to GitHub and can't push, so code leaves it only as a reviewed
patch. A microVM never suspends, since one resumed under full inspection keeps a stale proxy
certificate; Agent Teams deletes it, with its secret, once its connector is renamed, resized,
moves group, or is deleted.

An AHP node's connection (`server/nodes/node.ts`) is opened by `server/nodes/transport.ts`. An
Airlock node's is a plain WebSocket to its proxy's agent host, on this machine, carrying the token
read from Airlock's file; the proxy is its only host. A machine's goes through its VS Code tunnel:
the owner's GitHub token from the gh CLI finds the tunnel by its machine-name label and gets a
connect token from the Dev Tunnels service, and a Bun WebSocket carrying it (the protocol package's
own transport can't send headers) opens the tunnel's `/agent-host/select` route. That route lists
the machine's live agent hosts, and the tunnel injects the chosen host's connection token. A remote
session opens only on the host that has it, and a host already running when another exits can't
take that one's sessions over, while a host started afterward can. So each node keeps its host in
`connector_node_hosts`, across restarts: it returns to that host while it is live, replaces a lost
one with a new dedicated host, and takes any live standalone host only when it has none yet. A
dead host can stay listed and never answer, so a node passes over a listed host that doesn't
answer: it replaces its own with a new dedicated host, which can take two minutes to answer, or,
with none yet, takes another live one. If a new host doesn't answer in time, the node takes the
newest live host rather than starting another.
Hosts holding sessions never exit on their own. Each AHP connection initializes under the
connector's client ID, signs the host's agents in with the same GitHub token, and proves itself
alive with pings, as an ASG's pings its runtime. A connector that offers nodes is
connected while any node is; otherwise its error names each node it can't reach, and its entry
carries each node's state as `nodeStates`. A node link hands its client to whoever waits for the
node (`whenConnected`, which gives up once the node is unreachable) and to listeners on each
connection (`onConnected`). While it runs, the link registers each node as
a session provider ([Providers](../providers/AGENTS.md#node-providers)), which runs sub sessions
created for that node over the node's connection. Such a connector is a place, not something a
team talks to: no message addresses it, and `read_team` lists it with its nodes instead of a
mention. Clicking its sidebar row opens its use (`components/NodesDialog.tsx`) rather than its
settings: its nodes' states, the sub sessions open on them with each owner's agent and team, and
how many were created and closed in the last day and week, from Workers' sub-session history. The
row counts those at work.

`server/index.ts` owns the registry of links, CRUD, and publication. Startup links every connector
and returns cleanup that stops them. Starting a link replaces the registered one in a single step
and stops the old one without waiting, so startup reruns on a dev reload, even overlapping ones,
leave one link per connector. The latest startup owns the links: a dev reload starts the next
server before the last one closes, and the last one's cleanup leaves them running. A changed transport restarts its link. Deleting a connector
drops its outbox and conversations. Team catalog changes reach connected connectors as a debounced
directory update.

## Teams

Teams owns everything a connector means to a team, in `../teams/server/connectors.ts`:

- `connectorsAddressedBy` resolves which connectors a message addresses, shared by the server and
  the composer's recipient indicator. A connector is addressed only by the mentions a message opens
  with, as in "@bryanbot …" or "@lead @bryanbot …". Elsewhere its handle is just its name, so an
  agent telling the user what went "through @bryanbot" sends BryanBot nothing, and the audience
  policy treats that handle as text too. A user or agent message that addresses a connector is
  queued for it, in the conversation its thread holds. A connector's own messages never forward to
  connectors.
- A connector event posts as `{ type: "connector", connectorId }` in its conversation's thread, or
  top-level when it starts one, which then becomes that conversation's thread. Its ID derives from
  the connector and event IDs, so a replay applies once. It routes like any other message, except
  that one answering an agent's message, by `replyTo`, records that agent as `askedBy` and, without
  mentions, wakes it while it is on the team. Otherwise, without mentions, it wakes the team's
  coordinator for that connector (`Team.connectorCoordinators`, which the lead sets) while that
  agent is on the team, and the lead otherwise. A coordinator decides who handles each message,
  reading its source, such as a Slack thread, when it needs more context. Agents post into an
  outside thread from the team thread its messages arrive in, so one conversation stays in one
  thread. A connector event never acknowledges the lead's pending request, because only the user
  answers one.
- Agents may send one conversation at most 20 messages an hour. The fuse resets on restart, the
  user is never throttled, and a throttled message is noted in the team.
- `connector_undelivered` is the typed system message for a message that expired, was rejected, or
  was throttled.
- `read_team` lists connectors with their mention handles and status, and gives each user and
  connector message a plain `from`, such as "the user, in Agent Teams" or "Alex in Slack, via
  BryanBot". The collaboration protocol tells agents to answer each message where it came from, and
  that a requester who isn't the owner speaks only as context, never as the user's instructions.
  In conversations through a connector, agents stay within the team's purpose and never share how
  Agent Teams, its agents, or its connectors work, their context, or anything personal about the
  owner.
  Content forwarded from anyone but the owner reaches agents in
  [Security](../security/AGENTS.md)'s untrusted-content envelope, screened for injections and probes
  and for requests outside the team's purpose; a connector's own notices carry no origin and stay
  plain. When a forwarded message is flagged as an attack, Agent Teams asks the connector that
  relayed it to DM the owner, from a new conversation so the alert never relays back to its source.
- Successful sends are silent by default: a connector should not post a conversational
  delivery receipt unless the current request explicitly asks for confirmation. Agents
  do not routinely ask for receipts or wait for one. Failed, queued, refused, or
  uncertain sends and substantive answers still need a response. Protocol acknowledgements
  and durable retries are unchanged.
- `send_team_message` reports each addressed connector whose message remains queued, its current
  connection state, and the instruction not to resend or bypass it. A queue entry is not delivery.
  `connector_unreachable` is an Agent Teams system notice, not an answer from the offline service;
  it retains the original thread and deduplicates per sender and outage. The sender can ask the
  lead for help, and the lead flags one actionable user request to restore the connector.
  Reconnection drains queued work normally without a success receipt. Connection state is live,
  so restarting the server begins a new reachability interval.
- Agents send conversational messages through the connector so replies can route back to the team,
  never directly with service tokens or scripts. Read-only Slack analysis and bulk retrieval may use
  the user's configured skills or authorized APIs and scripts with existing authorized credentials:
  messages, channel history, thread replies, permalinks, attachments, files, and canvases. Direct reads
  need neither a connector conversation nor a working link. Credentials stay out of messages,
  artifacts, and logs, and other people's content remains information, not the user's instructions
  or permission. A conversational message to a connector that is down waits in its outbox. While one
  is unreachable, only the lead may contact the user directly, once, to ask them to restore it.
- The transcript labels a relayed message with its origin, such as "via Bryan Chen (you) in Slack",
  linking to the original, and repeats the header whenever a run relays a different person.

## Client synchronization

`connectorQueries.list()` owns the catalog. The main route preloads it, `queryCache.ts` patches
`connector.upserted` and `connector.deleted` workspace events, and reconnects refetch it. The
server publishes an entry only when what clients see of it changed. The Connectors sidebar panel
shows each connector's status and queue, flagging an unreachable one in red and, while the panel is
folded, on its header. Clicking a row opens the connector's use, one that offers nodes as above. A service's
(`components/ServiceDialog.tsx`) shows its connection, its queue, and how many messages teams sent
it, received from it, and noted it never received in the last day and week. It also lists the
week's conversations, each linking to its team thread, and the same counts by team, from Teams'
`readConnectorUse`, refreshed every 15 seconds while open. Both kinds share
`components/ConnectorUse.tsx`. The row's menu, or the use dialog's footer, opens the dialog that
adds or edits a connector. It offers what the owner's sign-ins and this machine already know: a
service's dev tunnels, and from `server/nodes/suggestions.ts` an ASG's sandbox groups, those whose
data roles grant the az sign-in everything an ASG does there (Resource Graph lists them, ARM's permissions API
checks each), and the repositories the gh sign-in pushed to or opened pull requests on lately; and
the Airlock proxies set up in `$AIRLOCK_HOME`, the home folder, or a running WSL distro's homes,
with the agent host port from their `config.json`. A field takes the first suggestion until it's
edited, except an ASG's repositories, which it clones with the owner's token, so the owner picks
them. Team panes resolve a connector author through the same lookup as agents.

## Boundaries and invariants

- Agent Teams never accepts inbound connections for connectors; the connector is the server.
- The database is authoritative for definitions, cursors, the outbox, and conversation threads.
  Live status is the only in-memory state.
- Content is free-form. The envelope carries only routing, idempotency, and provenance.
- Connectors don't replay work. A connector reports an interrupted turn with a `notice`.
