import { z } from "zod";

export const idSchema = z.string().uuid();
export const providerSchema = z.enum(["dingtalk", "feishu"]);

export const agentCapabilitySchema = z.enum(["assistant", "coding"]);
const optionalAgentLimitSchema = z.number().int().positive().nullable().default(null);
export const agentLimitsSchema = z
  .object({
    maxConcurrentTasks: optionalAgentLimitSchema,
    maxChildAgentsPerTask: optionalAgentLimitSchema,
    maxTaskRuntimeSeconds: optionalAgentLimitSchema,
    maxChildRuntimeSeconds: optionalAgentLimitSchema,
    maxToolCallsPerTask: optionalAgentLimitSchema,
  })
  .strict()
  .default({
    maxConcurrentTasks: null,
    maxChildAgentsPerTask: null,
    maxTaskRuntimeSeconds: null,
    maxChildRuntimeSeconds: null,
    maxToolCallsPerTask: null,
  });

const agentCapabilitiesSchema = z
  .array(agentCapabilitySchema)
  .min(1)
  .max(2)
  .refine((items) => new Set(items).size === items.length, {
    message: "Agent capabilities must be unique",
  })
  .default(["assistant"]);

export const agentCreateSchema = z
  .object({
    displayName: z.string().trim().min(1).max(120),
    instructions: z.string().trim().min(1).max(64_000),
    modelId: z.string().trim().min(1).max(200),
    capabilityPacks: agentCapabilitiesSchema,
    limits: agentLimitsSchema,
    // KnowLoom KB selector for query-time MCP retrieval: the Agent's
    // knowledge source rides its definition (and revision snapshots), so
    // every conversation bound to this Agent searches the same KB.
    knowloomKb: z.string().trim().min(1).max(512).nullable().default(null),
  })
  .strict();

export const channelEventSchema = z
  .object({
    provider: providerSchema,
    connectionId: z.string().min(1).max(512),
    transportEventId: z.string().min(1).max(512),
    conversationId: z.string().min(1).max(512),
    conversationKind: z.enum(["group", "direct", "unknown"]),
    conversationTitle: z.string().max(500).default(""),
    senderId: z.string().min(1).max(512),
    senderDisplayName: z.string().max(500).default(""),
    mentioned: z.boolean(),
    messageType: z.enum(["text", "rich_text", "unsupported"]),
    text: z.string().max(64_000),
    occurredAt: z.number().int().nonnegative(),
    receivedAt: z.number().int().nonnegative(),
  })
  .strict();

export type AgentCapability = z.infer<typeof agentCapabilitySchema>;
export type AgentLimits = z.infer<typeof agentLimitsSchema>;
export type AgentCreate = z.output<typeof agentCreateSchema>;
export type AgentCreateInput = z.input<typeof agentCreateSchema>;
export type ChannelEvent = z.infer<typeof channelEventSchema>;
export type Provider = z.infer<typeof providerSchema>;

export interface AgentDefinition extends AgentCreate {
  agentId: string;
  enabled: boolean;
  revision: number;
}

export interface ChannelConnection {
  connectionId: string;
  provider: Provider;
  displayName: string;
  clientId: string;
  robotCode: string;
  secretRef: string;
  secretGeneration: number;
  enabled: boolean;
  revision: number;
  healthState: "stopped" | "connecting" | "ready" | "degraded";
  healthDetail: string;
  defaultAgentId: string | null;
  streamingCardTemplateId: string | null;
  streamingCardContentKey: string;
  // The user-facing "received" emoji; the tenant emotion/background IDs are
  // fixed DingTalk constants applied at the OpenAPI layer. Null disables
  // reactions; new channels default to "👀".
  reactionEmoji: string | null;
}

export interface DiscoveredConversation {
  provider: Provider;
  connectionId: string;
  conversationId: string;
  conversationKind: ChannelEvent["conversationKind"];
  displayName: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface ConversationInstallation {
  installationId: string;
  workspaceId: string;
  provider: Provider;
  connectionId: string;
  conversationId: string;
  agentId: string;
  state: "active" | "paused" | "unbound_retained";
  agentRevisionPolicy: "follow_latest" | "pinned";
  pinnedAgentRevision: number | null;
  codingWorkspaceId: string | null;
  // Dormant since schema v13: the KnowLoom binding moved onto the Agent
  // definition; the column stays for migration provenance only.
  knowloomKb: string | null;
  replyMode: "mention_only" | "adaptive";
  enabled: boolean;
  revision: number;
}

export type GroupInstallation = ConversationInstallation;

export interface CodingWorkspaceDefinition {
  codingWorkspaceId: string;
  displayName: string;
  rootPath: string;
  enabled: boolean;
  revision: number;
}

interface RuntimeOutputEventBase {
  sequence: number;
  outputId: string;
  occurredAt: number;
}

export type RuntimeOutputEvent =
  | (RuntimeOutputEventBase & { kind: "started" })
  | (RuntimeOutputEventBase & { kind: "delta"; delta: string })
  | (RuntimeOutputEventBase & {
      kind: "discarded";
      reasonCode: string;
    })
  | (RuntimeOutputEventBase & { kind: "accepted" });

export type ReactionState =
  | "not_requested"
  | "requested"
  | "applied"
  | "apply_failed"
  | "removal_requested"
  | "removed"
  | "removal_failed"
  // Conservative compatibility for an interrupted pre-Slice-1.1 database.
  | "failed";

export type OutputDisposition = "none" | "started" | "discarded" | "accepted";

export type CardState =
  | "not_created"
  | "creating"
  | "delivered"
  | "streaming"
  | "finalized"
  | "failed";

export interface MessageEffectRecord {
  inboxId: string;
  reactionState: ReactionState;
  runtimeCursor: number;
  outputId: string;
  outputDisposition: OutputDisposition;
  outTrackId: string;
  cardState: CardState;
  providerSequence: number;
  content: string;
  contentDigest: string;
  lastError: string;
}

export interface RunReceipt {
  inboxId: string;
  installationId: string;
  runtimeSessionId: string;
  runtimeRunId: string;
  // "partial": the Runtime stopped before satisfying its completion gate but
  // preserved a final answer; delivery degrades to presenting that answer.
  status: "running" | "completed" | "partial" | "failed";
  resultText: string;
  errorText: string;
}

export interface OutboundMessage {
  text: string;
  format: "text" | "markdown";
}

export function externalConversationKey(
  provider: Provider,
  connectionId: string,
  conversationId: string,
): string {
  return `${provider}\u0000${connectionId}\u0000${conversationId}`;
}
