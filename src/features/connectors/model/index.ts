import { z } from "zod";
import { agentHandleFromName, leadingMentionHandles } from "@teams/model/agent";

/** The wire contract's version. Every request body and event carries it. */
export const CONNECTOR_PROTOCOL_VERSION = 1;

/** Undelivered messages in either direction are dropped this long after they were created. */
export const CONNECTOR_MESSAGE_TTL_MS = 5 * 24 * 60 * 60 * 1000;

/** The longest message a connector accepts. */
export const CONNECTOR_MESSAGE_MAX_LENGTH = 20_000;

const connectorIdSchema = z.string().trim().min(1).max(255);
const connectorNameSchema = z.string().trim().min(1).max(80);

/** How Agent Teams reaches a connector. It always dials out; a connector never dials in. */
export const connectorTransportSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("http"),
      url: z.url({ protocol: /^https?$/ }).describe("The connector's base URL"),
    })
    .strict(),
  z
    .object({
      type: z.literal("devtunnel"),
      tunnelId: z.string().trim().min(1).max(200),
      port: z.number().int().min(1).max(65_535),
    })
    .strict(),
]);
export type ConnectorTransport = z.output<typeof connectorTransportSchema>;

const connectorPathSchema = z.string().trim().min(1).max(1_000);
const repositorySchema = z
  .string()
  .trim()
  .regex(/^[\w.-]+\/[\w.-]+$/, "A repository is owner/name");

/** A draining node finishes its sessions but takes no new ones. */
const drainingSchema = z.boolean();

/**
 * A machine in an agent pool, whose VS Code agent host runs remote sessions. Its name labels its
 * VS Code tunnel, through which Agent Teams reaches it.
 */
const machineSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    /** Repositories checked out on the machine, where sessions for teams working in them start. */
    workspaces: z
      .array(z.object({ repository: repositorySchema, folder: connectorPathSchema }).strict())
      .max(20),
    /** Where sessions start for teams whose repository the machine doesn't hold. */
    scratchFolder: connectorPathSchema,
    /** How many sessions may run a turn at once. */
    computeSlots: z.number().int().min(1).max(9_999),
    draining: drainingSchema,
  })
  .strict();
export type Machine = z.output<typeof machineSchema>;

const serviceDefinitionSchema = z
  .object({ kind: z.literal("service"), transport: connectorTransportSchema })
  .strict();
const agentPoolDefinitionSchema = z
  .object({
    kind: z.literal("agentPool"),
    nodes: z
      .array(machineSchema)
      .min(1)
      .max(20)
      .refine(
        (nodes) => new Set(nodes.map(({ name }) => name.toLowerCase())).size === nodes.length,
        "Each machine needs its own name",
      ),
  })
  .strict();

/**
 * An Airlock proxy, whose agent host runs each remote session as a quarantined Airlock task: its
 * agent reads public GitHub only and proposes every write for the owner to approve in Airlock.
 */
const airlockDefinitionSchema = z
  .object({
    kind: z.literal("airlock"),
    /** The agent host's address on this machine, as Airlock prints it without its token. */
    url: z
      .url({ protocol: /^wss?$/ })
      .refine(
        (url) => !new URL(url).search,
        "Leave the token out of the URL; Agent Teams reads it from the token file",
      ),
    /** The file Airlock keeps its agent host token in, read when connecting. */
    tokenFile: connectorPathSchema,
    draining: drainingSchema,
  })
  .strict();

/** Where an ASG's token for a grant comes from, minted on this machine by the owner's sign-ins. */
const tokenSourceSchema = z.discriminatedUnion("from", [
  z.object({ from: z.literal("gh") }).strict(),
  z.object({ from: z.literal("az"), scope: z.string().trim().min(1).max(300) }).strict(),
  z
    .object({
      from: z.literal("msal"),
      clientId: z.uuid(),
      tenantId: z.string().trim().min(1).max(100),
      scope: z.string().trim().min(1).max(300),
      /** The MSAL token cache that app's own client keeps, whose sign-in this reuses. */
      cacheFile: connectorPathSchema,
    })
    .strict(),
]);
export type TokenSource = z.infer<typeof tokenSourceSchema>;

/**
 * Something an ASG's sessions may use as the owner, read-only where it can be, with a token the
 * egress proxy adds outside the microVM: the issues and pull requests of its repositories,
 * queries to a Kusto cluster, or a remote MCP server's tools.
 */
export const asgGrantSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("githubRead") }).strict(),
  z
    .object({
      kind: z.literal("kusto"),
      cluster: z
        .string()
        .trim()
        .regex(/^[a-z0-9-]+(\.[a-z0-9-]+)*\.kusto\.windows\.net$/i, "A cluster is its host name"),
    })
    .strict(),
  z
    .object({
      kind: z.literal("mcp"),
      name: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, "An MCP server's name is lowercase"),
      url: z.url({ protocol: /^https$/ }),
      token: tokenSourceSchema,
    })
    .strict(),
]);
export type AsgGrant = z.infer<typeof asgGrantSchema>;

/** An ASG's microVM size: small for reading and editing, large for building. */
export const ASG_SIZES = {
  small: { cpu: "2000m", memory: "4096Mi", disk: "20Gi" },
  large: { cpu: "16000m", memory: "32768Mi", disk: "64Gi" },
} as const;

/**
 * An Azure sandbox group (ASG), where remote sessions run in an Azure Container Apps microVM that
 * holds no credentials. Its network reaches only Copilot, read-only clones of its repositories,
 * its grants, with credentials the egress proxy adds outside it, and the hosts it allows. Agent
 * Teams reaches it with the owner's az sign-in, which needs the group's SandboxGroup Data Owner
 * role.
 */
const asgDefinitionSchema = z
  .object({
    kind: z.literal("asg"),
    group: z
      .object({
        subscriptionId: z.string().trim().min(1).max(100),
        resourceGroup: z.string().trim().min(1).max(90),
        name: z.string().trim().min(1).max(100),
        region: z
          .string()
          .trim()
          .regex(/^[a-z0-9]+$/, "A region is its name, such as westus"),
      })
      .strict(),
    size: z.enum(Object.keys(ASG_SIZES) as [keyof typeof ASG_SIZES]),
    /** Repositories its sessions may clone; changes leave the sandbox only as reviewed patches. */
    repositories: z.array(repositorySchema).max(20),
    /** Further hosts its sessions may reach, such as package registries. */
    allowedHosts: z
      .array(
        z
          .string()
          .trim()
          .regex(/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/i, "A host is a name, such as nodejs.org"),
      )
      .max(50),
    grants: z
      .array(asgGrantSchema)
      .max(20)
      .refine(
        (grants) =>
          new Set(grants.map((grant) => JSON.stringify(grantKey(grant)))).size === grants.length,
        "Each grant is listed once",
      ),
    draining: drainingSchema,
  })
  .strict();

/** What makes a grant distinct: its kind and what it names. */
function grantKey(grant: AsgGrant): string {
  switch (grant.kind) {
    case "githubRead":
      return grant.kind;
    case "kusto":
      return `${grant.kind}:${grant.cluster.toLowerCase()}`;
    case "mcp":
      return `${grant.kind}:${grant.name}`;
  }
}

/** A grant as agents read it. */
export function describeGrant(grant: AsgGrant): string {
  switch (grant.kind) {
    case "githubRead":
      return "read its repositories' issues and pull requests through api.github.com";
    case "kusto":
      return `query the Kusto cluster ${grant.cluster}`;
    case "mcp":
      return `use the ${grant.name} MCP server's tools`;
  }
}

/**
 * What a connector is: a service that serves the connector protocol, which teams message, or a
 * place where agents run remote sessions: a pool of machines, an Airlock proxy, or an ASG.
 */
export const connectorDefinitionSchema = z.discriminatedUnion("kind", [
  serviceDefinitionSchema,
  agentPoolDefinitionSchema,
  airlockDefinitionSchema,
  asgDefinitionSchema,
]);
export type ConnectorDefinition = z.output<typeof connectorDefinitionSchema>;

export const connectorOptionsSchema = z.discriminatedUnion("kind", [
  serviceDefinitionSchema.extend({ name: connectorNameSchema }),
  agentPoolDefinitionSchema.extend({ name: connectorNameSchema }),
  airlockDefinitionSchema.extend({ name: connectorNameSchema }),
  asgDefinitionSchema.extend({ name: connectorNameSchema }),
]);
export type ConnectorOptions = z.output<typeof connectorOptionsSchema>;

/** An app-level link to one external service that every team can talk to. */
export type Connector = ConnectorOptions & {
  id: string;
  createdAt: string;
  updatedAt: string;
};

/**
 * A node a connector offers, where agents run remote sessions by name: each machine of a pool,
 * or the one an Airlock proxy or ASG is, named for its connector.
 */
export type AgentNode =
  | ({ kind: "machine" } & Machine)
  | ({ name: string } & Extract<ConnectorDefinition, { kind: "airlock" | "asg" }>);
export type AsgNode = Extract<AgentNode, { kind: "asg" }>;
/** A node whose agent host Agent Teams speaks the Agent Host Protocol to. */
export type AgentHostNode = Exclude<AgentNode, { kind: "asg" }>;

/** The nodes a connector offers; a service offers none. */
export function connectorNodes(
  connector: Pick<Connector, "name"> & ConnectorDefinition,
): AgentNode[] {
  switch (connector.kind) {
    case "service":
      return [];
    case "agentPool":
      return connector.nodes.map((machine) => ({ kind: "machine", ...machine }));
    case "airlock": {
      const { kind, name, url, tokenFile, draining } = connector;
      return [{ kind, name, url, tokenFile, draining }];
    }
    case "asg": {
      const { kind, name, group, size, repositories, allowedHosts, grants, draining } = connector;
      return [{ kind, name, group, size, repositories, allowedHosts, grants, draining }];
    }
  }
}

/**
 * Live connection state. It is never persisted: every server start begins connecting. A link that
 * stays out of reach for 15 minutes is unreachable, since the moment it lost the connector, until
 * it reconnects.
 */
export type ConnectorStatus =
  | { state: "connected"; since: string }
  | { state: "connecting" | "unreachable"; since: string; error?: string };

/**
 * A connector with its live status and the count of messages waiting to be delivered to it. A
 * connector that offers nodes also has each one's connection state, by node name.
 */
export type ConnectorEntry = Connector & {
  status: ConnectorStatus;
  nodeStates?: Record<string, ConnectorStatus["state"]>;
  pending: number;
};

/**
 * A connector's nodes with each one's kind and connection state, as agents choosing where to run
 * see them, and the repositories an ASG clones and what its grants let it use.
 */
export function agentNodes(connector: ConnectorEntry): {
  name: string;
  kind: AgentNode["kind"];
  state: ConnectorStatus["state"];
  draining?: true;
  repositories?: string[];
  grants?: string[];
}[] {
  return connectorNodes(connector).map((node) => ({
    name: node.name,
    kind: node.kind,
    state: connector.nodeStates?.[node.name] ?? "connecting",
    ...(node.draining ? { draining: true as const } : {}),
    ...(node.kind === "asg"
      ? { repositories: node.repositories, grants: node.grants.map(describeGrant) }
      : {}),
  }));
}

export const connectorIdInputSchema = z.object({ connectorId: connectorIdSchema }).strict();

export const updateConnectorInputSchema = z
  .object({ connectorId: connectorIdSchema, options: connectorOptionsSchema })
  .strict();

/** The @handle that addresses a connector, derived by the same grammar as agent mentions. */
export function connectorHandle(connector: Pick<Connector, "name">): string {
  return agentHandleFromName(connector.name);
}

/**
 * The connectors a message opens by addressing, which each receive it. Elsewhere in the text a
 * connector's handle is only its name, so talking about one never sends it anything. A connector
 * that offers nodes is where sub sessions run, not something a team talks to, so no message
 * addresses it.
 */
export function connectorsAddressedBy<C extends Pick<Connector, "name" | "kind">>(
  content: string,
  connectors: readonly C[],
): C[] {
  const handles = leadingMentionHandles(content);
  return connectors.filter(
    (connector) => connector.kind === "service" && handles.includes(connectorHandle(connector)),
  );
}

/**
 * Where forwarded content came from. A requester who isn't the owner speaks only as context. `ts`
 * and `threadTs` name the message and its thread's root as its source does, such as Slack
 * timestamps, so an answer can name the exact thread without looking it up.
 */
export const connectorOriginSchema = z.object({
  kind: z.string().trim().min(1).max(50),
  permalink: z.url().max(2_000).optional(),
  channel: z.string().max(200).optional(),
  ts: z.string().max(100).optional(),
  threadTs: z.string().max(100).optional(),
  requester: z
    .object({
      id: z.string().max(200),
      name: z.string().max(200).optional(),
      isOwner: z.boolean(),
      isBot: z.boolean().optional(),
    })
    .optional(),
});
export type ConnectorOrigin = z.output<typeof connectorOriginSchema>;

/** The file types either side can show or read; anything else stays behind with a note. */
export const CONNECTOR_ATTACHMENT_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "text/markdown",
  "text/plain",
  "application/pdf",
] as const;
export const CONNECTOR_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export const CONNECTOR_ATTACHMENTS_MAX = 4;

/** The supported file type a MIME type names, ignoring parameters such as a charset. */
export function connectorAttachmentType(
  mimeType: string,
): (typeof CONNECTOR_ATTACHMENT_TYPES)[number] | undefined {
  const type = mimeType.split(";")[0]!.trim().toLowerCase();
  return CONNECTOR_ATTACHMENT_TYPES.find((supported) => supported === type);
}

/** The decoded size of base64 data, without decoding it. */
export function base64ByteLength(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

/** A file carried inline with a message or event. Its name is a file name, never a path. */
export const connectorAttachmentSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine((name) => !/[\\/]/.test(name) && name !== "." && name !== "..", "Not a file name"),
  mimeType: z.string().transform((type, context) => {
    const supported = connectorAttachmentType(type);
    if (!supported) context.addIssue({ code: "custom", message: `Unsupported file type ${type}` });
    return supported ?? z.NEVER;
  }),
  base64: z
    .base64()
    .refine((data) => base64ByteLength(data) <= CONNECTOR_ATTACHMENT_MAX_BYTES, "Over 10 MB"),
});
export type ConnectorAttachment = z.output<typeof connectorAttachmentSchema>;

const connectorAttachmentsSchema = z
  .array(connectorAttachmentSchema)
  .max(CONNECTOR_ATTACHMENTS_MAX);

/** One event a connector streams to Agent Teams. Every kind presents the same way here. */
export const connectorEventSchema = z.object({
  version: z.literal(CONNECTOR_PROTOCOL_VERSION),
  id: connectorIdSchema,
  conversationId: connectorIdSchema,
  content: z.string().trim().min(1),
  origin: connectorOriginSchema.nullish(),
  to: z.object({ teamId: connectorIdSchema }).nullish(),
  /** The ID of the message this event answers, whose agent author it wakes. */
  replyTo: connectorIdSchema.nullish(),
  attachments: connectorAttachmentsSchema.optional(),
});
export type ConnectorEvent = z.output<typeof connectorEventSchema>;

/** One message Agent Teams sends to a connector. */
export type ConnectorMessage = {
  version: typeof CONNECTOR_PROTOCOL_VERSION;
  id: string;
  conversationId: string;
  sender: { kind: "user" | "agent"; name: string };
  origin: { kind: "team"; teamId: string; teamName: string };
  content: string;
  attachments?: ConnectorAttachment[];
};

/** Exponential backoff with ±20% jitter, so reconnecting clients don't arrive in lockstep. */
export function backoffDelay(
  failures: number,
  { min, max }: { min: number; max: number },
  random: () => number = Math.random,
): number {
  const base = Math.min(max, min * 2 ** Math.max(0, failures - 1));
  return Math.round(base * (0.8 + random() * 0.4));
}

/** Delivery retries back off from 5 seconds to 5 minutes. */
export const DELIVERY_BACKOFF = { min: 5_000, max: 5 * 60_000 };

/** Stream reconnects back off from 1 second to 1 minute. */
export const RECONNECT_BACKOFF = { min: 1_000, max: 60_000 };
