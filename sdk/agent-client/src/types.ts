// Transport-neutral types: runs, events and questions are defined independently of the Agent API wire, so another
// backend (for example an A2A one) can implement AgentBackend without changing consumers.

export interface AgentRef { ownerAccountId: string; agentId: string }

export interface PublicAgentProfile {
  description: string;
  skills: Array<{ id: string; name: string; description: string; tags: string[]; examples: string[] }>;
}

export interface A2aSummary {
  host: string;
  auth: "none" | "bearer";
  pinned: boolean;
  allowPrivate: boolean;
  p2p?: boolean;
  relayUrl?: string;
  skills: Array<{ id: string; name: string; description: string }>;
}

/** One row of `GET /agents`. Unknown fields are kept. */
export interface AgentInfo {
  /** Stable `<owner>/<agent>` reference. */
  ref: string;
  ownerAccountId: string;
  agentId: string;
  revision: number;
  name: string;
  ownerLabel?: string;
  access: string;
  serviceProfile: string;
  kind: string;
  enabled: boolean;
  callable: { submitTask: boolean; getTask: boolean; update: boolean; reason?: string };
  a2aSummary?: A2aSummary;
  publicProfile?: PublicAgentProfile;
  entry?: unknown;
  modelSource?: unknown;
  /** The pinned model's id (one `listModels()` lists), on the owner's own Agents only; absent when the Agent follows the default model. */
  modelId?: string;
  /** The owner's thinking-effort override (`none` = off, `auto` = runtime-chosen, null = the model's default); owner rows only. */
  thinkingEffort?: string | null;
  /** Attached skill names (owned local Agents only; never includes filesystem paths). */
  skills?: string[];
  /** Mounted MCP server ids (owned local Agents only). */
  mcpServers?: string[];
  /** Configured workspace directory count (owned local Agents only; never includes paths). */
  workspaceCount?: number;
  [key: string]: unknown;
}

export interface A2aInvite {
  address: string;
  key: string;
  expiresAt: number;
  tokenId?: string;
  certPin?: string;
  label?: string | null;
  wakeOnInbound?: boolean;
  engineId?: string;
  publicKey?: string;
  relayUrl?: string;
  relayCertPin?: string;
  card?: string;
}

export interface A2aPreviewInput {
  cardUrl: string;
  token?: string;
  certPin?: string;
  allowPrivate?: boolean;
  peerPublicKey?: string;
  relayUrl?: string;
  relayCertPin?: string;
}

export interface A2aPreviewResult {
  name: string;
  description: string;
  host: string;
  cardUrl: string;
  skills: Array<{ id: string; name: string; description: string }>;
  streaming: boolean;
  auth: "none" | "bearer";
  keyVerified: boolean;
  isPrivateAddress: boolean;
  pinned: boolean;
}

export interface A2aInviteInfo {
  tokenId: string;
  agentRef: string;
  agentName: string | null;
  label?: string | null;
  wakeOnInbound?: boolean;
  audience: string;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

export interface A2aInvitePatch {
  label?: string | null;
  wakeOnInbound?: boolean;
}

/** Inbound A2A routing mode for an Agent or account default (`capabilities.a2aInboundPolicy`, SDK 1.5.3). */
export type A2aInboundMode = "inbox_only" | "context" | "thread";

export interface A2aInboundPolicy {
  defaultMode: A2aInboundMode;
  overrides: Record<string, A2aInboundMode>;
}

export interface A2aInboundPolicyPatch {
  defaultMode?: A2aInboundMode;
  agentId?: string;
  mode?: A2aInboundMode | null;
}

/** One granted MCP tool. `only` holds text arguments to fixed values: a call with another value, or without it, is refused. */
export interface A2aGrantToolInput {
  name: string;
  only?: Record<string, string[]>;
}

/** `full`: the caller gets what the Agent can do in the owner's own private chat. `servers`: tools that run without asking the owner. */
export interface A2aGrantInput {
  full: boolean;
  servers: Array<{ serverId: string; tools: A2aGrantToolInput[] }>;
}

/** `caller` is an A2A key's `tokenId` or `contact:<contactId>`. `changed`: the server points elsewhere now, so its tools are refused until granted again. */
export interface A2aGrant {
  caller: string;
  full: boolean;
  updatedAt: number;
  servers: Array<{ serverId: string; changed: boolean; tools: Array<A2aGrantToolInput & { level: "read" | "write" | "high" }> }>;
}

export type A2aInboxExchangeState =
  | "submitted"
  | "working"
  | "waiting_for_input"
  | "waiting_for_approval"
  | "completed"
  | "failed"
  | "cancelled"
  | "rejected";

/** One inbound A2A exchange summary (`capabilities.a2aInbox`, SDK 1.5.2). */
export interface A2aInboxSummary {
  taskId: string;
  contextId: string;
  tokenId: string;
  callerLabel: string | null;
  state: A2aInboxExchangeState;
  createdAt: number;
  updatedAt: number;
  requestExcerpt: string;
  answerExcerpt: string;
  requestChars: number;
  answerChars: number;
}

/** Full inbound A2A exchange read (`GET /agents/:owner/:agent/a2a-inbox/:taskId`). */
export interface A2aInboxExchange extends A2aInboxSummary {
  requestText: string;
  answerText: string;
  truncated: boolean;
}

export interface A2aInboxListResult {
  items: A2aInboxSummary[];
  nextCursor: string | null;
}

/** A pending approval as the run view reports it; only the fields a client shows are typed. */
export interface ApprovalInfo {
  approvalId: string;
  state?: string;
  targetSummary?: string;
  effectSummary?: string;
  [key: string]: unknown;
}

/** The Agent's own configuration proposal as the run view reports it (`selfApprovals`). Host-written; decided by the owner. */
export interface SelfApprovalInfo extends ApprovalInfo {
  kind: "agent_config" | "agent_skills" | "control_tool" | "agent_create" | "agent_delete";
  state: ChangeState;
  /** CAS revision of this approval; send it as `expectedRevision` when deciding on the owner door (revision 4, `hostApprovals`). */
  revision: number;
  agentRevision: number;
  items: Array<{ key: string; field: string; label: string; action: ChangeItemAction; tier: "direct" | "confirm"; before: string; after: string }>;
  createdAt: number;
  expiresAt: number;
  outcome: string | null;
}

/** A write-tier MCP tool call held for the owner's confirmation (`mcpApprovals`). */
export interface McpApprovalInfo extends ApprovalInfo {
  kind: "mcp_tool";
  agentName: string;
  state: "pending" | "approved" | "rejected" | "expired";
  revision: number;
  serverId: string;
  tool: string;
  argsSummary: string;
  level: "write" | "high";
  reason?: "destructive" | "external_send";
  createdAt: number;
  expiresAt: number;
  outcome: string | null;
}

/** One owner-supplied input of a Change. `secret` is always true: show a masked input and never keep the value. */
export interface ChangeField {
  name: string; label: string; secret: true;
  /** `file`: the value is the content of a credential file (multi-line text, up to 64 KiB) that the host stores itself; a client offers a paste box or a file picker. */
  kind?: "file";
}
/** A tool an app may call as a Change (`listChangeTools`), in the shape the model's `search` reports: no hard-coded dialog needed. */
export interface ChangeTool {
  name: string;
  description: string;
  area: string;
  scope: "account" | "operator";
  /** `confirm`: the call waits for the owner (always so for a tool with `fields`). */
  tier: "read" | "direct" | "confirm";
  /** How a change is taken back: an inverse call, the owner's approval first, or none (it only creates). */
  undo: "inverse" | "confirm" | "create" | null;
  confirmFor?: string;
  /** What the owner fills in when approving; never an argument of the call. */
  fields: ChangeField[];
  /** JSON schema of the call's `args` (the model-visible arguments only). */
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
}
export type ChangeState = "pending" | "approved" | "applied" | "rejected" | "expired" | "stale" | "failed";
export type ChangeItemAction = "set" | "add" | "change" | "remove";
export interface ChangeItem {
  /** Stable machine name of the item (`skills+:pdf`, `instructions`, `audience`): match on this, never on `label`. Never a value the owner typed. */
  key: string;
  /** The field the item concerns (`skills`, `instructions`, ...), without any per-item suffix. */
  field: string;
  /** Host wording for display only; it may be in Chinese and may change. */
  label: string;
  action: ChangeItemAction;
  before: string;
  after: string;
  /** The full untruncated value written, present only where `after` was clipped (an Agent's instructions, for one). */
  text?: string;
}
/**
 * A host-held, frozen record of one configuration write (revision 4, `capabilities.changes`; see supportsChanges). Everything in it
 * is host-written. `digest` is what a decision must quote: it binds the decision to exactly what was shown.
 */
export interface ChangeInfo {
  changeId: string;
  /** `model`: an Agent's run proposed it; `app`: created through `createChange`. */
  origin: "model" | "app";
  /** The run whose model proposed it (origin `model`). */
  runId?: string;
  tool: string;
  /** The Agent this change targets, when it has one; absent for platform tools such as add_model_provider. */
  agent?: { ownerAccountId: string; agentId: string };
  summary: string;
  items: ChangeItem[];
  /**
   * The inputs only the owner can supply to approve this Change (`capabilities.changeFields`; see supportsChangeFields): a secret such as a
   * provider's API key. Name and host-written label only, never a value. `decideChange(..., { fields })` supplies them on approve.
   */
  fields: ChangeField[];
  /** `direct`: applied at once; `confirm`: waits for the owner. */
  tier: "direct" | "confirm";
  state: ChangeState;
  digest: string;
  createdAt: number;
  expiresAt: number;
  /** True only for an applied Agent definition change whose Agent is still at the revision it produced. */
  undoable: boolean;
  undoneAt: number | null;
  outcome: string | null;
  failure?: { code: string };
  /**
   * A new Agent proposal that names a machine (`capabilities.agentPlacement`; see supportsPlacement): the opaque name the application listed for the model.
   * The engine never interprets it. Approving the Change on this engine is refused with `placement_elsewhere` unless the decision carries `placement: "here"`,
   * so the client that owns the other machines rejects it here and creates the Agent there. Items carry the same value as `key: "placement"`.
   */
  placement?: string;
}

/** The run view (the server's task payload). Nested objects the SDK cannot pin are left permissive. */
export interface RunView {
  taskId: string;
  /** waiting_for_input, waiting_for_approval, queued, running, completed, failed, cancelled, ... Unknown values may appear. */
  status: string;
  revision: number;
  title: string;
  input: string;
  agent: { ref: string; ownerAccountId: string; agentId: string; revision: number };
  createdAt: number;
  revokedAt: number | null;
  question: string | null;
  result: { text: string; completedAt: number } | null;
  attention: unknown;
  attentionSource: unknown;
  team: unknown;
  collaboration: unknown;
  approvals: ApprovalInfo[];
  /** Host-only approvals: the Agent's own configuration and write-tier MCP calls. A management-preset key decides them with `approve()` (`hostApprovals`); a usage key gets confirmation_required. */
  selfApprovals: SelfApprovalInfo[];
  mcpApprovals: McpApprovalInfo[];
  /** The Changes this run's model proposed; present only when there are any (revision 4). */
  changes?: ChangeInfo[];
  /** The answers other Agents gave in their own voice during this run, oldest first (SDK 1.4.28); absent when there are none. */
  peerReplies?: PeerReply[];
  /** `wake` when this run is the turn that woke the Agent with finished background work (SDK 1.4.27); absent for every other run. */
  origin?: "wake";
  wake?: WakeInfo;
  cancellationRequested: boolean;
  /** The conversation this run belongs to, or null (Agent API revision 2). */
  conversation: string | null;
  /**
   * What the run came to, once it is final or waiting; absent while it runs. `notify`: something worth the person's attention;
   * `silent`: done with nothing to interrupt for (only proactive work, such as a schedule occurrence, ends this way: do not show it);
   * `needs_decision`: a question or approval is open; `failed` and `uncertain` must be checked and are never silent success.
   * Unknown values may appear; treat them as `notify`.
   */
  outcomeKind?: "notify" | "silent" | "needs_decision" | "failed" | "uncertain";
  /**
   * What the channel can prove about this run's outcome (Agent API revision 4, additive; present only on a final or waiting run, and only when the
   * server can ask its delivery records). `queued`: held or in flight; `accepted`: the channel (or this API's own view) took it, which is not
   * "read"; `uncertain`: a send may have happened and its result is lost, so check before assuming either way; `failed`: nothing reached the
   * channel; `suppressed`: the host chose to send nothing (a silent or repeated result). `resentAfterUnknown`: an earlier send was in doubt and
   * the result was offered again, so the channel may hold a duplicate. Unknown states may appear; treat them as `uncertain`.
   */
  delivery?: { state: "queued" | "accepted" | "uncertain" | "failed" | "suppressed"; resentAfterUnknown: boolean };
  files?: Array<{ name: string; mediaType: string; sizeBytes: number }>;
  /** Published file artifacts produced by this run (`capabilities.runArtifacts`). */
  artifacts?: RunArtifact[];
  /** Durable failure reason and content-free failure detail for a failed run (additive). */
  failure?: { reasonCode?: string; modelFailureLine?: string };
  [key: string]: unknown;
}

export interface RunArtifact {
  artifactId: string;
  revisionId: string;
  name: string;
  description?: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  kind: "file" | "text" | "json";
  createdAt: number;
  source?: Record<string, unknown>;
}

/**
 * A callee Agent's answer shown to the user in its own voice (SDK 1.4.28, `capabilities.peerReplies`): the user asked the Agent of this turn to ask or talk to
 * another Agent, and that Agent's full answer is its own message in the turn, which the asked Agent does not repeat. `remote` is true for an imported (A2A / Qoder)
 * Agent. `callId` is unique per reply (use it to de-duplicate a live event against `RunView.peerReplies`).
 */
export interface PeerReply { callId: string; agent: { ownerAccountId: string; agentId: string; name: string }; remote: boolean; text: string; at: number }

export type KnownRunEvent =
  | { kind: "status"; code: string }
  | { kind: "stage"; code: string }
  | { kind: "body.start"; outputId: string }
  | { kind: "body.delta"; outputId: string; delta: string }
  | { kind: "body.reset"; outputId: string; reasonCode: string }
  | { kind: "body.commit"; outputId: string; text: string; purpose?: "progress" }
  | { kind: "user.steer"; inputId: string; text: string }
  /** SDK 1.4.28 (`capabilities.peerReplies`): another Agent's answer, shown to the user as that Agent's own message. Same payload as {@link PeerReply}. */
  | ({ kind: "peer.reply" } & PeerReply)
  | { kind: "question"; text: string; interaction?: { token: string; choices: string[] } }
  | { kind: "terminal"; code: string; reasonCode?: string; resultOutputId?: string; modelFailureLine?: string };

/** Kinds a newer server adds are passed through as they are, never thrown; narrow with isKind(). */
export type RunEvent = KnownRunEvent | { kind: string; [key: string]: unknown };

export function isKind<K extends KnownRunEvent["kind"]>(event: RunEvent, kind: K): event is Extract<KnownRunEvent, { kind: K }> {
  return event.kind === kind;
}

export interface LoggedRunEvent { readSeq: number; at: number; event: RunEvent }

export interface RunContextItem { kind: "selection" | "file" | "note"; label: string; text: string }
export interface RunFile { name: string; mediaType: string; contentBase64: string }
/** Reference to a binary file previously uploaded via `POST /uploads` (`capabilities.runUploads`, up to 25 MiB each). */
export interface RunFileRef { uploadId: string }
export interface UploadedFileRef { uploadId: string; name: string; mediaType: string; sizeBytes: number; sha256: string; createdAt: number }
/** An image for a run (SDK 1.4.21, `capabilities.runImages`): png, jpeg, webp or gif; at most 8 of 8 MiB each (20 MiB in all). The Agent's model must take images (`invalid_request`, `details.toolCode: model_no_vision`). */
export interface RunImage { name: string; mediaType: string; contentBase64: string }

export interface StartRunInput {
  agent: AgentRef;
  input: string;
  /** Replaying the same key with the same body returns the same run. Generated by run() when absent. */
  idempotencyKey?: string;
  context?: RunContextItem[];
  files?: RunFile[];
  /** Uploaded binary files (`capabilities.runUploads`), materialized as read-only snapshots for the run. */
  fileRefs?: RunFileRef[];
  /** SDK 1.4.21 (`capabilities.runImages`): images the run's model sees. */
  images?: RunImage[];
  /** Continue (or start) the named conversation: runs of one conversation share the Agent's session. One turn at a time (conversation_busy). */
  conversation?: string;

}

/**
 * One of the owner's own computers (`capabilities.computers`). `connected`: the Agent can work there now. `access`: its person allows that.
 * `signedIn` (1.5.7): it signed in to the account server itself, so removing it signs it out, also while it is connected.
 */
export interface ComputerInfo {
  id: string; name: string; platform: string; arch: string; hostname: string; user: string; home: string;
  connected: boolean; lastSeenAt: number; access?: boolean; signedIn?: boolean;
}
export interface ComputersResult { main: { name: string; platform: string }; computers: ComputerInfo[] }
/** `computer` null is the main computer; `chosen` false means the conversation never named one, so its runs see no other computer. */
export interface ConversationComputer { computer: string | null; chosen: boolean }

/** One row of `GET /conversations`. */
/**
 * One DingTalk chat of a conversation robot, answered by one Agent. `conversation` is an ordinary conversation id: its runs and traces are read there.
 * `current` is false for a chat from before its owner cleared it, or with an Agent the robot no longer uses. `problem` says why the newest message got no answer.
 */
export interface DingTalkRobotChat { conversation: string; kind: "group" | "direct"; title: string; agentId: string; messageCount: number; lastMessageAt: number | null; current: boolean; problem: string | null }
export interface DingTalkRobot {
  robotId: string; name: string; agent: AgentRef & { name: string | null };
  connection: { state: "connected" | "connecting" | "failed"; detail: string | null; since: number };
  chats: DingTalkRobotChat[];
}
/** A message somebody wrote to the robot. `run` is the run that answered it and `model` the model it used; `reason` is a code and `detail` the same in words when there was no answer. */
export interface DingTalkRobotMessage { id: string; at: number; sender: string; text: string; status: "queued" | "running" | "answered" | "failed"; reason: string | null; detail: string | null; run: string | null; model: string | null; endedAt: number | null }
export interface DingTalkRobotChatDetail {
  robot: { robotId: string; name: string; removed: boolean }; chat: DingTalkRobotChat;
  /** Oldest first, the newest 100. */ messages: DingTalkRobotMessage[];
  /** What the Agent noted for itself in this chat, newest first. */ notes: Array<{ text: string; at: number }>;
}
export interface ConversationInfo {
  id: string;
  agent: AgentRef;
  /** The first run's input as typed, at most 80 characters. */
  title: string;
  runCount: number;
  createdAt: number;
  lastActivityAt: number;
  /** A run of the conversation has not finished. */
  busy: boolean;
}

/** One turn of a conversation: what the user typed (empty for a scheduled routine run) and the run that answered. */
export interface ChatProgressNote { id: string; at: number; text: string }
/**
 * `origin` `wake` (SDK 1.4.27, `capabilities.conversationWake`): a turn the engine started to wake the Agent when background work it launched finished;
 * `input` is empty (the notice is host-written, not something the user typed), `wake` says what finished and `run` is the Agent's reply, streamed like any run.
 * Treat an unknown origin as a turn without a user bubble.
 */
export interface ConversationTurn { input: string; run: RunView; origin?: "user" | "routine" | "wake"; wake?: WakeInfo; progress?: ChatProgressNote[]; steers?: ChatProgressNote[] }
/** What a wake turn is about: a background task (`run_in_background`), a Watch, or an inbound A2A exchange (`a2a`); `title` is the short title / caller label. */
export interface WakeInfo { kind: "background" | "watch" | "a2a"; title: string }

/** One exchange with another Agent, for its owner. An outgoing one has no text here: the asking turn already shows it. */
export interface AgentExchange {
  id: string;
  direction: "outgoing" | "incoming";
  /** The originating chat for a direct outgoing request. Incoming and nested records belong to the Agent's main chat. */
  conversationId: string | null;
  peerRef: string;
  peerName: string | null;
  firstAt: number;
  lastAt: number;
  count: number;
  state: string;
  /** SDK 1.5.15, the newest incoming ones only: the beginning of what the Agent was asked, and of what it answered or asked back. */
  request?: string | null;
  result?: string | null;
  question?: string | null;
  /** The asked Agent's own run: `runActivity(childRunId)` says what it did. */
  childRunId?: string | null;
}

export interface ConversationHistory { conversation: { id: string; agent: AgentRef }; runs: ConversationTurn[] }

/**
 * What a backend reports about its peer. Both backends set `backend`; a server that predates the field is an Agent API
 * server. `api.agent` is present for the Agent API only, `api.a2a` for an A2A peer, so test `backend` (or use
 * checkCompatible) before reading either.
 */
export interface HostToolInfo {
  id: string;
  cli: string;
  binary: string;
}

export interface HostEnvironmentInfo {
  mode: "host" | "isolated";
  detectedTools: HostToolInfo[];
}

export interface Meta {
  /** `agent-api` (VoxLoom's `/api/agent/v1`) or `a2a`. Added by createAgentClient when the server omits it. */
  backend?: "agent-api" | "a2a";
  product: string;
  version: string;
  api: { agent?: { major: number; revision: number }; a2a?: { protocolVersion: string } };
  capabilities: Record<string, unknown>;
  hostEnvironment?: HostEnvironmentInfo;
  /** This engine's identity (`capabilities.groupLinks`; see supportsGroupLinks). `link` is the listener other engines of the same person reach it on. */
  engine?: EngineIdentityInfo;
}

/** An engine's stable identity: `id`, its Ed25519 `publicKey` (base64url, raw) and a short `fingerprint` to compare by eye. */
export interface EngineIdentityInfo {
  id: string;
  publicKey: string;
  fingerprint: string;
  link?: { origin: string; certPin?: string };
  /** SDK 1.4.22/1.5.4: every address a group link can use: `ssh`, `public`, and `relay` (C3 E2E key-dialed relay). */
  links?: Array<{ kind: "ssh" | "public" | "relay"; origin: string; certPin?: string }>;
  /** SDK 1.5.4 (C3): live status of this engine's configured P2P relay connection. */
  relay?: { configured: boolean; connected: boolean; url?: string; mode?: "external" | "local" };
}

/**
 * What changed in the caller's account (`capabilities.accountEvents`; see supportsAccountEvents). Hints, never content: re-read the list the
 * event names. `seq` orders the frames of one account (the SSE id); `at` is Unix milliseconds. Types a newer server adds arrive as they are.
 */
export type AccountEvent =
  | { type: "agent.changed"; seq: number; at: number; ownerAccountId: string; agentId: string; /** The new revision; null when the Agent is gone from the caller's Agent list (deleted, disabled or no longer granted). */ revision: number | null }
  /** An inbound A2A task parked waiting for the owner's approval; decide it in the Console. `approvals` never carries confirmation codes. */
  | { type: "a2a.approval"; seq: number; at: number; taskId: string; ownerAccountId: string; approvals: Array<{ kind: "mcp_tool" | "personal_action"; tool: string; serverId: string; level: "write" | "high"; argsSummary: string; reason?: "destructive" | "external_send" }> }
  /** SDK 1.5.2 (`capabilities.a2aInbox`): an inbound A2A exchange on an owned Agent settled; re-read `listA2aInbox(agent)`. */
  | { type: "a2a.inbound"; seq: number; at: number; ownerAccountId: string; agentId: string; taskId: string; state: string }
  | { type: "models.changed"; seq: number; at: number }
  | { type: "group.changed"; seq: number; at: number; groupId: string }
  | { type: "group.activity"; seq: number; at: number; groupId: string; /** The group's own sequence of the logged event (`seq` is the account cursor). */ groupSeq: number }
  | { type: "change.pending"; seq: number; at: number; changeId: string }
  | { type: "change.settled"; seq: number; at: number; changeId: string; state: Exclude<ChangeState, "pending"> }
  /** SDK 1.5.1 (`capabilities.contacts`): a contact or contact request changed (a request arrived, was answered, or a contact ended); re-read `listContacts()`. */
  /** SDK 1.5.10 (`capabilities.friends`): a friend request came, was answered or ended; re-read `friends()`. */
  /** SDK 1.5.14 (`capabilities.friendAsks`): an Agent wants something done with the account's friends; `takeFriendAsk` gets it. */
  | { type: "friend.asked"; askId: string; seq: number; at: number }
  | { type: "friend.changed"; seq: number; at: number }
  /** SDK 1.5.8 (`capabilities.teams`): a team of this account changed, or the account is no longer in it; re-read `listTeams()`. */
  | { type: "team.changed"; seq: number; at: number; teamId: string }
  | { type: "contact.changed"; seq: number; at: number; contactId: string }
  /** SDK 1.4.20: the Agent's Dream wrote a report with group sections; read it with `dreamReport(agent)`. */
  | { type: "dream.report"; seq: number; at: number; ownerAccountId: string; agentId: string; reportId: string }
  /** SDK 1.4.20: a pin or a pin proposal of the group changed; re-read `getGroup(groupId)`. */
  | { type: "pin.changed"; seq: number; at: number; groupId: string }
  /** Generic background Watch state changed (`capabilities.watches`); re-read `listWatches()`. */
  | { type: "watch.changed"; seq: number; at: number; watchId: string; status: WatchStatus }
  /** A background Watch triggered, expired or failed (`capabilities.watches`). */
  | { type: "watch.triggered"; seq: number; at: number; watchId: string; status: WatchStatus; title: string; ownerAccountId: string; agentId: string; conversationId: string | null }
  /** Digital twin reply draft entered approval or settled (`capabilities.twinDrafts`); re-read `listTwinDrafts()`. */
  | { type: "twin.draft"; seq: number; at: number; draftId: string; status: TwinDraftStatus }
  /** SDK 1.4.27 (`capabilities.conversationWake`): the engine began a turn in a conversation by itself to wake the Agent; attach to `runId` (`run`/`conversation` handles, `events(runId)`). */
  | { type: "conversation.run_started"; seq: number; at: number; conversationId: string; ownerAccountId: string; agentId: string; runId: string; origin: "wake" };
/**
 * `ready`: the stream is open and `seq` is the newest cursor (list after this to miss nothing). `reset`: the resume cursor was too old
 * (or from another server run), events may have been missed: re-read everything; the stream continues from `seq`.
 */
export type AccountControlEvent = { type: "ready" | "reset"; seq: number };
export type AccountEventMessage = AccountEvent | AccountControlEvent | { type: string; seq: number; [key: string]: unknown };

export interface AccountEventsOptions {
  /** Resume after this `seq` (exclusive). Omitted: start live. A cursor the server cannot honour arrives as `reset`. */
  after?: number;
  signal?: AbortSignal;
}

/** `open` (SDK 1.4.25, `capabilities.groupOpenRouting`, see supportsGroupOpenRouting): a free conversation; every Agent hears a person's unaddressed message, one at a time, and decides by itself whether to speak. */
export type GroupRoutingPolicy = "mention_only" | "facilitator" | "single" | "open";
export interface GroupRouting {
  policy: GroupRoutingPolicy;
  /** Exactly with the `facilitator` policy: the member Agent that answers unaddressed messages. */
  facilitator?: AgentRef;
  /** SDK 1.4.25: only with `open` ("free for all"): the chain caps do not apply, the conversation runs until the Agents pass or a person posts. Each owner's own controls (mute, day budget) still apply. Absent: bounded. */
  unbounded?: true;
}
/** Why a turn was granted. */
export type GroupGrantReason = "mention" | "relay" | "routing.single" | "routing.facilitator" | "routing.open";
export interface GroupChainSettings { /** Runs per chain (at most 12). */ maxRuns: number; /** Runs of one Agent per chain (at most 3). */ maxRunsPerAgent: number }
/** How long a turn that needs its Agent's owner (an approval, a question) waits before it ends `failed` / `owner_timeout`. */
export interface GroupWaitingSettings { /** 60 to 86400; default 1800. */ ownerTimeoutSeconds: number }
export interface GroupSettings {
  chain: GroupChainSettings;
  /** Absent in a group written by an engine older than SDK 1.4.18: read as the default (1800 seconds). */
  waiting?: GroupWaitingSettings;
  /** Reserved (a later phase): the engine that sequences the group. Always null in this version: this engine. */
  home: string | null;
  /** Reserved (a later phase): what a member who joins later may read. */
  history: "all" | "from_join";
  /** SDK 1.4.20: whether a member Agent may carry what it learnt here into its long-term memory (through its Dream and its owner's decision). Absent: `may_be_learnt`. */
  memory?: "may_be_learnt" | "stays_here";
  /** SDK 1.4.23: whether a member engine may take the group over by itself when the home is silent for `leaseSeconds`. Absent: `manual`. Admin only. */
  takeover?: { mode?: "automatic" | "manual"; leaseSeconds?: number; /** Engine ids that may claim, in priority order. */ eligible?: string[] };
  /** SDK 1.4.23: how long message bodies are kept; older ones become tombstones on every replica. Absent: `forever`. Admin only. */
  retention?: "forever" | "90d" | "30d";
  /** SDK 1.4.21: file limits that differ from the defaults (see `GroupView.files` for the effective ones). */
  files?: Partial<GroupFileSettings>;
}
/** SDK 1.4.21 (`capabilities.groupFiles`): what a group allows to be attached. */
export interface GroupFileSettings { maxFileBytes: number; quotaBytes: number; retention: "forever" | "90d" | "30d" }
/** A file or image of a message. `mediaType`, `size`, `kind`, `width` and `height` are the engine's reading of the bytes, never the client's. */
export interface GroupAttachment { sha256: string; name: string; mediaType: string; size: number; kind: "image" | "file"; width?: number; height?: number; /** Base64 WebP, at most 48 KiB, made by the client. */ thumb?: string; /** The poster asked that no note resting on this message reach an Agent's long-term memory. */ private?: boolean }
/** What a client names in a post: a blob it uploaded to this engine. */
export interface GroupAttachmentInput { sha256: string; name: string; thumb?: string; private?: boolean }
export type GroupBlobState = "held" | "remote" | "partial" | "removed" | "expired";
export interface GroupBlobMeta { sha256: string; state: GroupBlobState; size?: number; mediaType?: string; kind?: "image" | "file"; width?: number; height?: number; /** For a partial upload: bytes the engine has. */ received?: number }
/** The answer of a `HEAD` on a blob: `held` (200), `partial` (202, `received`), `removed` / `expired` (410) or `absent` (404). */
export interface GroupBlobHead { state: GroupBlobState | "absent"; size?: number; mediaType?: string; received?: number }
export interface GroupBlobUploadResult { sha256: string; state: "complete" | "partial"; size: number; received?: number; mediaType?: string; kind?: "image" | "file"; width?: number; height?: number; replayed?: boolean }
export interface GroupBlobDownload { status: 200 | 206; bytes: Uint8Array; mediaType: string; /** The whole blob's size. */ size: number; range?: { start: number; end: number } }
/** A group member. `engineId` is reserved (a later phase: members of other engines); absent in this version. */
export type GroupMemberRef = { kind: "human"; accountId: string; engineId?: string } | { kind: "agent"; ownerAccountId: string; agentId: string; engineId?: string };
export type GroupAuthor = GroupMemberRef | { kind: "system" };
/** What kind of Agent a group member is (`local` is the absence of `GroupMember.agentKind`). SDK 1.4.26 adds `a2a`. */
export type GroupAgentKind = "local" | "qca" | "a2a";
/** The values `GroupMember.agentKind` can take. */
export type GroupMemberAgentKind = Exclude<GroupAgentKind, "local">;
export interface GroupMember {
  ref: GroupMemberRef;
  /**
   * `qca` on a Qoder Cloud Agent member (it runs in Qoder's cloud, called through its owner's Flybots; offline when that Flybots is). `a2a` (SDK 1.4.26,
   * `capabilities.groupA2aMembers`) on an external Agent its owner imported over A2A: its owner's engine calls it with the owner's own key, and the room's
   * transcript window goes to its provider on every turn it takes. Absent on every other member (a local Agent, a person). Show who added it from `ref.ownerAccountId`
   * and the member that follows it (`via`).
   */
  agentKind?: GroupMemberAgentKind;
  /** What `@mention` matches; unique in the group. */
  handle: string;
  displayName: string;
  role: "admin" | "member";
  /** A person: the Agents of theirs in the group that keep them here (owner follows Agent). */
  via: AgentRef[];
  /** A person: there in their own right (stays when their last Agent leaves). */
  own: boolean;
  joinedSeq: number;
}
export interface GroupSummary {
  groupId: string;
  /** This engine sequences the group (`capabilities.groupLinks`). Absent from an engine older than SDK 1.4.19: it is the home. */
  isHome?: boolean;
  name: string;
  routing: GroupRouting;
  memberCount: number;
  agentCount: number;
  /** The newest logged `seq`. */
  headSeq: number;
  createdAt: number;
  lastActivityAt: number;
  lastMessage: { seq: number; at: number; author: GroupAuthor; text: string } | null;
  /** The caller's read marker and the messages from others after it. */
  readSeq: number;
  unread: number;
}
export interface GroupTurnInfo { agent: AgentRef; grantSeq: number; chainId: string; triggerSeq: number }
export type GroupWaitKind = "approval" | "input" | "draft";
/**
 * A turn parked for its Agent's owner (`GroupView.waiting`). Owner-scoped, management scope: `runId` is the Agent API run of the turn; decide it
 * through the ordinary run routes (`decideApproval(runId, ...)`, `reply(runId, ...)`). The run id is never in the group's log.
 */
export interface GroupWaitingTurn { agent: AgentRef; grantSeq: number; runId: string; kind: GroupWaitKind; /** The `seq` of the logged `turn.waiting`. */ sinceSeq: number; /** SDK 1.4.22, `kind: "draft"`: the reply held for the owner (`decideGroupDraft`). `runId` is `draft:<grantSeq>`. */ draft?: string }
export interface GroupView extends GroupSummary {
  /** SDK 1.4.23 (`capabilities.groupTakeover`): the term of the current home (1 at creation; every move or takeover adds one). Absent from an older engine. */
  term?: number;
  /** SDK 1.4.23: the group's takeover rule and its last change of home. */
  takeover?: GroupTakeoverView;
  settings: GroupSettings;
  creator: { kind: "human"; accountId: string };
  members: GroupMember[];
  /** SDK 1.4.25: `running` while a turn of the group is open (granted, not ended; a turn waiting for its owner included), else `quiet`. Show Stop while it is `running`. Absent from an older engine. */
  floor?: "running" | "quiet";
  /** Turns granted and not yet ended ("Builder is thinking"). */
  activeTurns: GroupTurnInfo[];
  /** The active turns that wait for their owner right now, with the run to decide. Absent from an engine older than SDK 1.4.18. */
  waiting?: GroupWaitingTurn[];
  /** This engine's link to the group's home (SDK 1.4.19). */
  home?: GroupHomeInfo;
  /** Posts made on this engine that the home has not logged yet, oldest first; withdraw one with `withdrawGroupPost`. Always empty on the home. */
  pending?: GroupPendingPost[];
  /** Live presence of the member engines (never logged). */
  presence?: GroupPresence;
  /** SDK 1.4.20 (`capabilities.groupMemory`): the pins the room agreed on, oldest first (at most 100). Absent from an engine older than 1.4.20. */
  pins?: GroupPin[];
  /** SDK 1.4.20: Agents' pin proposals that wait for a person (at most 20): decide with `decideGroupPin`. */
  pinProposals?: GroupPinProposal[];
  /** SDK 1.4.21 (`capabilities.groupFiles`): the effective file limits. */
  files?: GroupFileSettings;
  /** SDK 1.4.21: what this engine holds of the group's files. */
  fileUsage?: { usedBytes: number; blobs: number };
  /** SDK 1.4.22 (`capabilities.groupInvitations`): more than one person is in the group (presence is strict, other people's text is untrusted to the Agents). */
  multiPerson?: boolean;
  /** SDK 1.4.22: this account's role; null when it is not a member now (it left). */
  myRole?: "admin" | "member" | null;
  /** SDK 1.4.22: the invitations the log shows (never a code). */
  invitations?: GroupInvitationView[];
}
export interface GroupPin { pinId: string; text: string; addedSeq: number; confirmedBy: GroupMemberRef & { kind: "human" } }
export interface GroupPinProposal { pinId: string; text: string; proposer: GroupMemberRef & { kind: "agent" }; sources: number[]; proposedSeq: number }
export type GroupPinState = "added" | "pending" | "rejected" | "removed";
export type GroupLinkState = "self" | "connecting" | "linked" | "unreachable" | "refused" | "not_linked";
/**
 * Where the group's home is, from this engine. `reachable: false` (with `since`): the copy is readable, posts wait in `pending` and go in order when
 * the home is back. `refused`: the link needs someone (`reason`: token_refused / removed, home_moved, a bad signature or a hole in the log).
 */
/** SDK 1.4.23. `resequenced` / `dropped`: what the new home did with the old home's tail (see docs/group-home-takeover.md). */
export interface GroupTakeoverView { mode: "automatic" | "manual"; leaseSeconds: number; eligible?: string[]; lastChange?: { at: number; from: string; to: string; term: number; reason: "handoff" | "forced" | "lease_expired"; resequenced: number; dropped: number } }
export interface GroupHomeInfo { /** SDK 1.4.23: unix ms the current home took its term (`since` is when the link last changed state). */ termSince?: number; engineId: string | null; isSelf: boolean; reachable: boolean; state: GroupLinkState; since: number | null; reason?: string; problems?: Array<{ at: number; seq: number | null; reason: string }> }
export interface GroupPendingPost { eventId: string; text: string; at: number }
export type GroupPresenceState = "connected" | "offline" | "unknown";
export type GroupOwnerState = "online" | "away" | "offline" | "unknown";
/**
 * SDK 1.4.22. A presence unit: a person (with all their local Agents; their client reports to their own engine, which relays it to every home) or one
 * Qoder Cloud Agent (its own state, reachable only while its owner's engine is: `ownerReachable`). `unknown`: nothing was reported.
 */
export type GroupOwnerPresence = { unit: "owner"; accountId: string; state: GroupOwnerState; since: number | null } | { unit: "qca"; agent: AgentRef; state: "online" | "offline" | "unknown"; ownerReachable: boolean; since: number | null };
export interface GroupPresence { source: "home" | "replica"; engines: Array<{ engineId: string; state: GroupPresenceState; since: number | null }>; owners: GroupOwnerPresence[] }
/** A signed statement that accounts of several engines are one person (`personId` is chosen by the client). */
export interface PersonLinkAccount { engineId: string; accountId: string }
export interface PersonLink { personId: string; accounts: PersonLinkAccount[] }
export interface PersonLinkSignature { engineId: string; publicKey: string; signature: string }
export interface SignedPersonLink { link: PersonLink; signatures: PersonLinkSignature[] }
/** An engine's signed statement that an Agent of its account exists, is enabled and is a kind that can be a member; valid 10 minutes. */
export interface AgentAttestation { body: { engineId: string; ownerAccountId: string; agentId: string; name: string; kind: GroupAgentKind; issuedAt: number; expiresAt: number }; publicKey: string; signature: string }
/** SDK 1.5.1 (`capabilities.contacts`): the other person as the client may show them: a name and the fingerprint of their engine's key, to compare by eye. */
export interface ContactPeer { displayName: string; engineFingerprint: string }
/** `pending_in`: they used my card and wait for my answer. `pending_out`: I used theirs. `endedBy` says who declined or removed. */
export type ContactState = "active" | "declined" | "pending_in" | "pending_out" | "removed";
export interface ContactView {
  contactId: string;
  state: ContactState;
  direction: "in" | "out";
  peer: ContactPeer;
  createdAt: number;
  updatedAt: number;
  endedBy?: "you" | "them";
  /** A change of this side is not yet delivered to the other engine; it is retried. */
  noticePending?: boolean;
  note?: string;
  /** SDK 1.5.4: linked 1:1 direct chat group id for this contact, once started or joined. */
  dmGroupId?: string;
}
export interface ContactChatResult { groupId: string; created: boolean; pending: boolean }
export interface ContactAgentGrantInput { ownerAccountId: string; agentId: string; dailyRuns?: number | null }
export interface ContactAgentGrantView { agent: AgentRef; name: string; dailyRuns: number | null; usedToday: number }
export interface ContactGrantsView { contactId: string; allowGroupInvites: boolean; /** SDK 1.5.10: their group invitations are accepted at once, without any Agent (on until this person turns it off). */ joinGroups?: boolean; agents: ContactAgentGrantView[]; updatedAt: number }
export interface ContactPeerAgentView { agentId: string; name: string; description: string; streaming: boolean; dailyRuns: number | null; usedToday: number }
/**
 * SDK 1.5.10 (`capabilities.friends`): requests by username on an account server. `name` of a request is the other person. `accepted`: agreed, the
 * two engines are not connected yet. The friendship itself is a contact of the person's own engine.
 */
export interface FriendRequest { requestId: string; direction: "in" | "out"; name: string; state: "accepted" | "pending"; note?: string; createdAt: number; /** `out` only: the contact invite it used, to revoke with a withdrawal. */ inviteId?: string }
export interface FriendsView { name: string; relayUrl: string; requests: FriendRequest[]; blocked: string[] }
/** What the person's own engine shows an account server to use its relay. */
export interface FriendEngine { engineId: string; publicKey: string; proof: string }
/** `to`: a username, or `username@server-address`. `requestId`: one of the ids the client gave with its last list. */
export type FriendAsk = { askId: string } & ({ action: "list" } | { action: "add"; to: string; note?: string } | { action: "answer"; requestId: string; accept: boolean });
export type FriendAskAnswer =
  | { ok: true; list: { friends: string[]; requests: { requestId: string; name: string; direction: "in" | "out"; state: "pending" | "connecting"; note?: string }[]; address?: string; problem?: string } }
  | { ok: true; outcome: "sent" | "connected" | "connecting" | "declined"; name: string }
  | { ok: false; code: string; message: string };
export interface FriendLinkView { link: { relayUrl: string; name: string } | null; engine: FriendEngine | null }
/** SDK 1.5.8 (`capabilities.teams`): people with an account on this server, and the Agents their owners opened to the team. */
export type TeamRole = "owner" | "admin" | "member";
/** `codeId`: the team code this person joined with; only owners and admins get it. */
export interface TeamMemberView { accountId: string; name: string; role: TeamRole; joinedAt: number; you: boolean; codeId?: string }
/** `dailyRuns` and `usedToday` count everyone's requests but the owner's. */
export interface TeamBotView { ownerAccountId: string; ownerName: string; agentId: string; name: string; description: string; dailyRuns: number; usedToday: number; yours: boolean; /** SDK 1.5.9: it runs on its owner's own computer, connected now or not. Ask it with single requests (a card without `streaming`). */ remote?: "online" | "offline" }
export interface TeamView { teamId: string; name: string; description: string; createdAt: number; role: TeamRole; members: TeamMemberView[]; bots: TeamBotView[] }
/** `code` lets anyone with an account on this server join: treat it like a password. */
export interface TeamCodeView { codeId: string; code: string; createdAt: number; expiresAt: number; maxUses: number; uses: number; state: "open" | "expired" | "full" }
/** SDK 1.5.9 (`capabilities.teamRemoteBots`): an own Agent of this server that is open to a team on another one. */
export interface AwayTeamBotRef { serverId: string; teamId: string; agentId: string }
export interface AwayTeamBot extends AwayTeamBotRef { dailyRuns: number; openedAt: number }
/** Who asks, as the team's server says. */
export interface TeamRelayCaller { accountId: string; name: string; teamName: string }
/** What comes down `teamRelay`: a request to run with `awayTeamBotRpc` and answer with `answerTeamRelay`, or access that ended (`accountId` null: for everybody). */
export type TeamRelayMessage =
  | { type: "ready" }
  | { type: "request"; requestId: string; teamId: string; agentId: string; caller: TeamRelayCaller; request: Record<string, unknown> }
  | { type: "cancel"; teamId: string; agentId: string; accountId: string | null };
export interface TeamPreview { teamId: string; name: string; description: string; ownerName: string; memberCount: number; joined: boolean }
export type ContactGroupInviteKind = "dm" | "group";
export type ContactGroupInviteState = "pending" | "accepted" | "declined" | "revoked" | "expired";
export interface ContactGroupInviteView {
  inviteId: string;
  contactId: string;
  direction: "in" | "out";
  kind: ContactGroupInviteKind;
  groupId: string;
  groupName: string;
  peer: ContactPeer;
  state: ContactGroupInviteState;
  note?: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}
export interface ContactGroupInviteAccepted { groupId: string; joinSeq: number; history: "all" | "from_join" }
export type ContactInviteState = "open" | "used" | "revoked";
export interface ContactInviteView { inviteId: string; state: ContactInviteState; expired: boolean; createdAt: number; expiresAt: number; note?: string; reusable?: boolean }
/** `code` is the contact card: ONE opaque string with a one-time secret. Hand it to one person; it is shown once. */
export interface ContactInviteCreated { inviteId: string; code: string; expiresAt: number }
/** What a card says, read locally by the caller's own engine; nothing is sent. `privateAddress`: connecting needs `allowPrivate`. */
export interface ContactCardPreview { peer: ContactPeer; existing: ContactView | null; privateAddress: boolean; note?: string }
/** Where a member engine finds the home, and the bearer token the home minted for it (returned once). */
export interface GroupHomeAddress { engineId: string; publicKey: string; origin: string; certPin?: string }
export interface GroupLinkGrant { engineId: string; token: string; expiresAt: number; home: GroupHomeAddress }
export interface GroupLinkInfo { groupId: string; home: GroupHomeInfo; headSeq: number; pending: number }
export type GroupInvitationState = "open" | "used" | "declined" | "revoked";
export interface GroupInvitationView { invitationId: string; invitedBy: { kind: "human"; accountId: string; engineId?: string }; expiresAt: number; note?: string; state: GroupInvitationState; createdSeq: number; reusable?: boolean; useCount?: number; /** Open and past its time. */ expired: boolean }
/** `code` is ONE opaque string to copy to the invitee; it holds a one-time secret and is shown once. */
export interface GroupInvitationCreated { invitationId: string; code: string; expiresAt: number }
/** The invitation card, read from the home by the invitee's own engine. Nothing is joined by reading it. */
export interface GroupInvitationCard {
  group: { groupId: string; name: string; routing: GroupRouting; memory: "may_be_learnt" | "stays_here"; history: "all" | "from_join"; files: GroupFileSettings; chain: GroupChainSettings; peopleCount: number; agentCount: number };
  invitedBy: { displayName: string; handle: string; engineId: string; engineFingerprint: string };
  home: { engineId: string; publicKey: string; engineFingerprint: string };
  people: Array<{ displayName: string; handle: string; role: "admin" | "member"; engineFingerprint: string | null; agents: Array<{ name: string; handle: string; kind: GroupAgentKind }> }>;
  expiresAt: number;
  note?: string;
  invitation: { invitationId: string; groupId: string };
  address: { origin: string; certPin: string };
  you: { accountId: string; displayName: string };
  alreadyMember: boolean;
  /** The sentence the card always shows (your Agents run on your own model when mentioned, ...). */
  standing: string;
}
export interface GroupJoined { groupId: string; joinSeq: number; history: "all" | "from_join"; home: GroupHomeInfo }
export type GroupLinkClosedReason = "left" | "removed" | "group_deleted";
export interface GroupPeopleRemoved { accountId: string; displayName: string; agents: AgentRef[]; historyRecalled: false; replicatedThrough: number; note: string }
/** The owner's own settings for their Agent in one group; they live on the Agent's engine and are never replicated (the room sees only the reasons `muted`, `budget_used_up`, `owner_offline`). */
export interface GroupAgentControls { reply: "automatic" | "ask_me"; muted: boolean; /** Runs of the Agent in the group per UTC day; null: no limit. */ dailyRuns: number | null; /** Of those, runs started by someone else's message; null: no limit. */ dailyRunsFromOthers: number | null; /** What of other people's attachments the Agent may be given. */ files: "all" | "images_only" | "none" }
export interface GroupControlsView { controls: GroupAgentControls; defaults: GroupAgentControls; usedToday: { runs: number; runsFromOthers: number } }
export interface GroupDraft { grantSeq: number; text: string; createdAt: number }
export interface OwnPresence { state: GroupOwnerState; reported: "online" | "away" | null; appearOffline: boolean; expiresAt: number | null }
export interface CreateGroupInput { name: string; agents: AgentRef[]; /** Default: `single` with one Agent, else `mention_only`. */ routing?: GroupRouting; /** Reserved: omit or null in this version. */ home?: string | null }
export interface UpdateGroupInput { name?: string; routing?: GroupRouting; settings?: { chain?: Partial<GroupChainSettings>; waiting?: Partial<GroupWaitingSettings>; history?: "all" | "from_join"; home?: null; memory?: "may_be_learnt" | "stays_here"; /** SDK 1.4.21: file limits (bounded: see the contract's `groupFiles.settings`). */ files?: Partial<GroupFileSettings>; /** SDK 1.4.23 (admin): see GroupSettings.takeover. */ takeover?: { mode?: "automatic" | "manual"; leaseSeconds?: number; eligible?: string[] }; /** SDK 1.4.23 (admin): see GroupSettings.retention. */ retention?: "forever" | "90d" | "30d" } }
export interface PostGroupMessageInput { eventId: string; text: string; /** Agents to address besides the `@name`s in the text (they must be members). */ mentions?: AgentRef[]; /** The `eventId` of a message of the group. */ replyTo?: string; /** SDK 1.4.21 (`capabilities.groupFiles`): blobs uploaded to this engine first (`uploadGroupBlob`); the text may then be empty. */ attachments?: GroupAttachmentInput[] }
/** A post accepted by an engine that is not the home and not yet logged has `event.seq === 0` and `pending` set (HTTP 202). */
export interface PostGroupMessageResult { event: GroupEvent; replayed: boolean; pending?: GroupPendingPost }
export type GroupTurnOutcome = "replied" | "silent" | "failed" | "unavailable" | "cancelled";
interface GroupEventBase {
  groupId: string;
  /** The group's total order: 1, 2, 3 ... without holes. */
  seq: number;
  eventId: string;
  author: GroupAuthor;
  at: number;
  /** Reserved (a later phase): the author's engine signature. Absent in this version. */
  sig?: string;
}
export type GroupEvent = GroupEventBase & (
  | { type: "group.created"; body: { name: string; routing: GroupRouting; settings: GroupSettings; creator: { kind: "human"; accountId: string } } }
  | { type: "group.deleted"; body: { by: { kind: "human"; accountId: string } } }
  | { type: "settings.changed"; body: { name?: string; routing?: GroupRouting; settings?: Partial<GroupSettings>; reason?: "agent_added" | "facilitator_removed" } }
  | { type: "member.joined"; body: { member: GroupMemberRef; role: "admin" | "member"; handle: string; displayName: string; ownerOf?: GroupMemberRef & { kind: "human" }; own?: boolean; agentKind?: GroupMemberAgentKind; ownerHandle?: string; ownerDisplayName?: string; /** A member of another engine: that engine and its key. */ engine?: { id: string; publicKey: string }; /** This owner is the same person as an existing member (person link). */ sameAs?: GroupMemberRef & { kind: "human" }; personLink?: SignedPersonLink } }
  /** SDK 1.4.23: a member engine claimed the home after the lease; signed by the claimant. */
  | { type: "home.term"; body: { term: number; home: { id: string; publicKey: string; links?: Array<{ scope: "public" | "person"; origin: string; certPin?: string }> }; previous: string; basedOn: { seq: number; eventId: string }; lease: { seconds: number }; reason: "lease_expired" } }
  /** SDK 1.4.23: where an engine can be reached. */
  | { type: "engine.advertised"; body: { engine: { id: string; publicKey: string; links?: Array<{ scope: "public" | "person"; origin: string; certPin?: string }> } } }
  /** SDK 1.4.23: what the new home did with events of the old term. */
  | { type: "tail.resolved"; body: { term: number; from: string; resequenced: number; dropped: Array<{ eventId: string; reason: string }>; droppedCount: number } }
  /** SDK 1.4.23: message bodies up to `upToSeq` are tombstones now (text, attachments and thumbs dropped; hashes kept). */
  | { type: "message.expired"; body: { upToSeq: number; cutoff: number; retention: "90d" | "30d" } }
  | { type: "home.moved"; body: { term?: number; from: string; to: { id: string; publicKey: string }; lastSeq: number; forced?: boolean } }
  | { type: "member.left"; body: { member: GroupMemberRef; reason: "left" | "owner_follows_agent" } }
  | { type: "member.removed"; body: { member: GroupMemberRef; by: GroupMemberRef; cascade: GroupMemberRef[] } }
  /** SDK 1.4.22. The invitation is in the log, its code never is. */
  | { type: "member.invited"; body: { invitationId: string; invitedBy: GroupMemberRef & { kind: "human" }; expiresAt: number; note?: string } }
  | { type: "member.declined"; body: { invitationId: string } }
  | { type: "invitation.revoked"; body: { invitationId: string; by: GroupMemberRef & { kind: "human" } } }
  | { type: "role.changed"; body: { member: GroupMemberRef & { kind: "human" }; role: "admin" | "member"; by: GroupMemberRef & { kind: "human" } } }
  | { type: "message.posted"; body: { text: string; mentions: AgentRef[]; replyTo?: string; /** Reserved (a later phase). */ attachments?: GroupAttachment[]; /** SDK 1.4.22: sent without its content to a member who joined later (history `from_join`); `text` is then empty. Show a placeholder. */ redacted?: { bodyHash: string } } }
  /** SDK 1.4.21: an attachment was removed from message `messageSeq`; every replica deletes its blob. The message keeps its place (show a placeholder). */
  | { type: "file.removed"; body: { sha256: string; messageSeq: number } }
  /** SDK 1.4.25 (`capabilities.groupOpenRouting`): a person pressed Stop (author: that person). Every chain begun before it grants nothing further and the open turns are cancelled (`turn.ended`, outcome `cancelled`, reason `stopped`). Routing is unchanged. */
  | { type: "floor.stopped"; body: { upToSeq: number } }
  | { type: "message.edited"; body: { target: string; text: string } }
  | { type: "message.deleted"; body: { target: string } }
  | { type: "turn.granted"; body: { agent: AgentRef; upToSeq: number; chainId: string; triggerSeq: number; reason: GroupGrantReason } }
  /** The turn is parked until the Agent's owner decides (it stays active; `turn.ended` follows). No run id here: the owner's `GroupView.waiting` has it. After the decision the log shows nothing until `turn.ended`; the live `turn.typing` frame marks the resume. */
  | { type: "turn.waiting"; body: { agent: AgentRef; chainId: string; grantSeq: number; kind: GroupWaitKind } }
  /** SDK 1.4.20: an Agent proposes a fact for the room's pinboard; nothing is pinned until a person confirms (`pin.added`). `pinId` is the event's own id. */
  | { type: "pin.proposed"; body: { pinId: string; text: string; proposer: GroupMemberRef & { kind: "agent" }; sources: number[] } }
  | { type: "pin.added"; body: { pinId: string; text: string; confirmedBy: GroupMemberRef & { kind: "human" } } }
  | { type: "pin.rejected"; body: { pinId: string; rejectedBy: GroupMemberRef & { kind: "human" } } }
  | { type: "pin.removed"; body: { pinId: string; removedBy: GroupMemberRef & { kind: "human" } } }
  | { type: "turn.ended"; body: { agent: AgentRef; outcome: GroupTurnOutcome; chainId: string; grantSeq: number | null; triggerSeq: number; reason?: string; /** The reason in words for a person (a Qoder Cloud Agent's turn), at most 300 characters. */ detail?: string; messageSeq?: number; messageEventId?: string } }
);
/** Wire-only frames: no id, never replayed or logged. */
export type GroupLiveFrame =
  | { type: "turn.typing"; groupId: string; agent: AgentRef; chainId: string; grantSeq: number; monologue?: readonly string[] }
  | { type: "message.delta"; groupId: string; agent: AgentRef; chainId: string; grantSeq: number; delta: string }
  | { type: "presence.changed"; groupId: string; presence: GroupPresence }
  /** SDK 1.4.22: the home ended this engine's link for good (you left, you were removed, the group was deleted). Said once; the copy stays as it is. */
  | { type: "link.closed"; groupId: string; reason: GroupLinkClosedReason }
  /** SDK 1.4.23: this home stepped down for a newer term; its copy follows the claimant (re-read the group). */
  | { type: "term.changed"; groupId: string; claim: GroupEvent };
export type GroupStreamMessage = GroupEvent | GroupLiveFrame | { type: "ready"; groupId: string; seq: number } | { type: string; groupId?: string; [key: string]: unknown };
export interface GroupEventsOptions {
  /** Resume after this `seq` (exclusive). Omitted: from the start of the log. */
  after?: number;
  signal?: AbortSignal;
}

export interface EventsOptions {
  /** Resume after this readSeq (exclusive). */
  after?: number;
  signal?: AbortSignal;
}

export type BundleMemoryMode = "none" | "agent" | "agent+person";
export type BundleKnowledgeMode = "none" | "describe";

/** The Agent bundle as the server built it; `bytes` is the `.vxagent` file, saved or sent as is. */
export interface BundleExport { bytes: Uint8Array; bundleId: string; sha256: string; filename: string }

export interface BundleWarning { code: string; [key: string]: unknown }
/** What an import would create and what will be missing; `confirm` must be sent back to import exactly this. */
export interface BundlePlan {
  agent: { displayName: string };
  skills: Array<{ name: string; digest: string }>;
  mcpServers: Array<{ serverId: string; url: string; credentialState: "none" | "credential_missing"; readOnly: boolean; localServerId: string; action: "create" | "reuse" | "rename" }>;
  model: { requested: string; effective: string; resolution: "same" | "substituted" | "override"; backup: string | null };
  memory: { records: number; layers: { agent: number; person: number } } | null;
  knowledge: Array<{ index: number; name: string; source: string; state: "knowledge_missing" | "mapped"; ref?: string }>;
  warnings: BundleWarning[];
  integrity: string;
  confirm: string;
  [key: string]: unknown;
}

/** The Agent on the engine it comes from, by that engine's own ids. */
export interface TransferSource { accountId: string; agentId: string }
/** An Agent of the person's other engine (its ids there) and the one it is here. `linked`: named as the same with `linkTransfer`; otherwise a transfer made the one here. */
export interface TransferLink { account: string; agent: string; to: string; linked: boolean }
export interface TransferredAgent {
  /** `existing`: an earlier transfer brought it; only memories may have been added. `updated`: its definition was brought up to date too. */
  state: "created" | "existing" | "updated";
  agent: { ownerAccountId: string; agentId: string; name: string };
  model: BundlePlan["model"] | null;
  memory: BundleImportResult["memory"];
  knowledge: BundlePlan["knowledge"];
  warnings: BundlePlan["warnings"];
}
/** One ended turn as its reader sees it. Opaque to a client that only carries it, apart from its ids and its file lists. */
export interface TransferRun {
  runId: string;
  conversationId: string;
  createdAt: number;
  status: "completed" | "failed" | "cancelled" | "unknown";
  files: Array<{ filename: string; mime: string; sizeBytes: number; sha256: string }>;
  artifacts: Array<{ revisionId: string; name: string; mediaType: string; sizeBytes: number; sha256: string; [key: string]: unknown }>;
  first: { accountId: string; runId: string } | null;
  [key: string]: unknown;
}
/** Oldest first; `next` is the `after` of the following page. Turns that are still going, and scheduled checks that had nothing to say, are only counted. */
export interface TransferRunPage { runs: TransferRun[]; next: string | null; skipped: { unfinished: number; silent: number } }

export interface BundleImportResult {
  agent: { ownerAccountId: string; agentId: string; ref: string; name: string; revision: number };
  skills: Array<{ name: string; digest: string }>;
  mcpServers: Array<{ serverId: string; localServerId: string; created: boolean; credentialState: "none" | "credential_missing" }>;
  model: BundlePlan["model"];
  memory: { state: "imported" | "skipped_feature_disabled" | "failed"; created: number; active: number; pending: number; alreadyPresent: number; refused: Array<{ index: number; layer: string; reason: string }> } | null;
  knowledge: BundlePlan["knowledge"];
  warnings: BundleWarning[];
  [key: string]: unknown;
}

/** Options of a preview or import: the model to use instead of the bundle's, and bundle knowledge index -> a local KB reference. */
export interface BundleImportOptions { model?: string; knowledge?: Record<number, string> }

export type SteerReceipt = { status: "accepted" | "deferred" | "unsupported" } | { status: "continued"; previous: RunView; run: RunView };

/** Identifies the original, admitted desktop cloud turn on every callback. */
export interface ManagedCloudBinding {
  taskId: string;
  workspaceId: string;
  connectionId: string;
  sessionId: string;
}
export interface ManagedCloudAdmission extends Omit<ManagedCloudBinding, "taskId"> {
  conversationId: string;
  idempotencyKey: string;
  allowedAgentRefs: readonly AgentRef[];
}
export type ManagedCloudOperation = "list" | "find" | "describe" | "call" | "submit" | "wait" | "get" | "send_input" | "cancel";
export interface ManagedCloudToolRef extends ManagedCloudBinding { toolUseId: string }

export interface QcaOutboundTarget {
  agentId: string;
  region: "global" | "cn";
  templateId: string;
  identityId: string;
  cardUrl: string;
  name: string;
  description?: string;
}
export interface QcaOutboundReview {
  callerAgentId?: string;
  deliveryId: string;
  callId: string;
  target: QcaOutboundTarget;
  operation: "start" | "reply";
  message: string;
  digest: string;
}
export interface QcaOutboundDelivery {
  callerAgentId?: string;
  deliveryId: string;
  leaseId: string;
  leaseExpiresAt: number;
  callId: string;
  target: QcaOutboundTarget;
  operation: "start" | "reply" | "cancel";
  message: string | null;
  sessionId: string | null;
  lastEventId: string | null;
  questionEventId: string | null;
}
export interface QcaOutboundReport {
  uploadId?: string;
  deliveryId: string;
  leaseId: string;
  eventId: string;
  sessionId?: string;
  state: "session_opened" | "running" | "input_required" | "completed" | "failed" | "cancelled" | "unknown";
  text?: string;
}

export type TwinDraftStatus = "pending" | "awaiting_approval" | "sending" | "accepted" | "sent" | "rejected" | "cancelled" | "expired" | "failed" | "unknown";

export interface TwinDraftInfo {
  id: string;
  kind: "task" | "resource_notice";
  taskId: string | null;
  twinId: string | null;
  twinName: string;
  agentId: string;
  agentName: string;
  groupId: string;
  groupName: string;
  text: string;
  digest: string;
  revision: number;
  status: TwinDraftStatus;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export interface TwinActiveRunInfo {
  taskId: string;
  twinId: string;
  twinName: string;
  agentId: string;
  agentName: string;
  groupId: string;
  groupName: string;
  replyMode: "approval" | "automatic";
  stage: string;
  startedAt: number | null;
}

export interface TwinDraftDecisionInput {
  revision: number;
  digest: string;
  decision: "approve" | "reject";
  /** Optional owner-edited reply text when approving (`decision === "approve"`). */
  text?: string;
}

export interface AgentBackend {
  /** DingTalk conversation robots of the caller's account, with the chats each was addressed in. Management preset. See supportsDingTalkRobots. */
  dingTalkRobots?(): Promise<DingTalkRobot[]>;
  dingTalkRobotChat?(conversation: string): Promise<DingTalkRobotChatDetail>;
  /** The chat starts over with an empty context and notebook; the earlier conversation stays readable. */
  clearDingTalkRobotChat?(conversation: string): Promise<DingTalkRobotChatDetail>;
  /** Manage an owned Agent's external DingTalk group duties through the management preset. See supportsDingTalkDuties. */
  dingTalkDuties?(agent: AgentRef, action: import("./dingtalk-duties.ts").DutyAction): Promise<import("./dingtalk-duties.ts").DutyResult>;
  /** List pending & recent Digital Twin reply drafts for the owner (`capabilities.twinDrafts`). */
  listTwinDrafts?(options?: { status?: TwinDraftStatus }): Promise<TwinDraftInfo[]>;
  /** List both pending/recent Digital Twin reply drafts and currently running background group tasks (`capabilities.twinDrafts`). */
  listTwinState?(options?: { status?: TwinDraftStatus }): Promise<{ drafts: TwinDraftInfo[]; active: TwinActiveRunInfo[] }>;
  /** Approve (optionally with edited text) or reject a pending Digital Twin reply draft (`capabilities.twinDrafts`). */
  decideTwinDraft?(draftId: string, input: TwinDraftDecisionInput): Promise<TwinDraftInfo>;
  /** Owner-only text draft with the selected Agent's model, public skills and profile. It has no tools, run or conversation. */
  draftPublicReply?(input: { agent: AgentRef; message: string }, options?: { signal?: AbortSignal }): Promise<{ text: string }>;
  registerQcaOutbound?(target: QcaOutboundTarget): Promise<void>;
  reviewQcaOutbound?(): Promise<QcaOutboundReview[]>;
  decideQcaOutbound?(input: { deliveryId: string; digest: string; approve: boolean }): Promise<void>;
  claimQcaOutbound?(): Promise<QcaOutboundDelivery | null>;
  renewQcaOutbound?(input: { deliveryId: string; leaseId: string }): Promise<{ expiresAt: number }>;
  reportQcaOutbound?(input: QcaOutboundReport): Promise<void>;
  admitManagedCloudParent?(input: ManagedCloudAdmission): Promise<{ taskId: string; expiresAt: number }>;
  invokeManagedCloudParent?(input: ManagedCloudToolRef & { operation: ManagedCloudOperation; args: Record<string, unknown> }): Promise<Record<string, unknown>>;
  reviewManagedCloudResult?(input: ManagedCloudToolRef): Promise<Record<string, unknown>>;
  acceptManagedCloudResult?(input: ManagedCloudToolRef): Promise<Record<string, unknown>>;
  finishManagedCloudParent?(input: ManagedCloudBinding & { state: "completed" | "cancelled" | "failed" }): Promise<void>;
  meta(): Promise<Meta>;
  agents(): Promise<AgentInfo[]>;
  /** Stages a binary file (up to 25 MiB) for attachment to a subsequent `startRun` via `fileRefs` (`capabilities.runUploads`). */
  uploadFile?(input: { name: string; mediaType: string; bytes: Uint8Array }): Promise<UploadedFileRef>;
  startRun(input: StartRunInput): Promise<RunView>;
  getRun(id: string): Promise<RunView>;
  /** Downloads the raw bytes of one file artifact produced by a run (`capabilities.runArtifacts`). */
  getRunArtifactContent?(runId: string, revisionId: string): Promise<{ bytes: Uint8Array; mediaType: string }>;
  /** Yields logged events in order, without duplicates, and ends after the terminal event. */
  events(id: string, options?: EventsOptions): AsyncIterable<LoggedRunEvent>;
  reply(id: string, input: { expectedRevision: number; message: string }): Promise<RunView>;
  steer?(id: string, input: { inputId: string; message: string }): Promise<"accepted" | "deferred" | "unsupported">;
  steerDelivery?(id: string, input: { inputId: string; message: string }): Promise<SteerReceipt>;
  approve(id: string, approvalId: string, input: { expectedRevision: number; decision: "approve" | "reject" }): Promise<RunView>;
  cancel(id: string): Promise<RunView>;
  /** Most recently active first; needs a server with `capabilities.conversations` (see supportsConversations). */
  conversations(options?: { limit?: number }): Promise<ConversationInfo[]>;
  /** The newest `limit` runs of one conversation, oldest first; an unknown conversation is `not_found`. */
  conversationRuns(id: string, options?: { limit?: number }): Promise<ConversationHistory>;
  /** Optional A2A helper: lists recent runs across conversations via `ListTasks` without a `contextId` filter, oldest first. */
  listRecentRuns?(options?: { limit?: number }): Promise<Array<{ conversationId: string; run: RunView }>>;
  /** Portable Agent bundles (revision 3, `capabilities.bundles`; see supportsBundles). Need a management-preset key. Optional: another backend may not have them. */
  exportBundle?(agent: AgentRef, options?: { memory?: BundleMemoryMode; knowledge?: BundleKnowledgeMode }): Promise<BundleExport>;
  previewBundle?(bytes: Uint8Array, options?: BundleImportOptions): Promise<BundlePlan>;
  importBundle?(bytes: Uint8Array, options: BundleImportOptions & { confirm: string }): Promise<BundleImportResult>;
  /**
   * Moving Agents with their conversations to the same person's other engine (`capabilities.transfer`; see supportsTransfer). Management-preset
   * keys on both sides. Read with `transferRuns` / `transferRunFile` (and `exportBundle`) from the one, write with the others to the other.
   * Everything that is written can be written again: it is found, never doubled. `transferAgent` comes before the runs of that Agent.
   */
  transferAgent?(bytes: Uint8Array, from: TransferSource & { computer: string }, options?: { model?: string; update?: boolean }): Promise<TransferredAgent>;
  /**
   * Two engines that keep copies of one Agent (`capabilities.transferLinks`; see supportsTransferLinks). `linkTransfer` says that the Agent `from` of the
   * other engine is `to` here: what comes from it goes into that one and makes no copy. `update` of `transferAgent` also brings a copy's definition up to
   * date, unless somebody changed the copy.
   */
  transferLinks?(): Promise<TransferLink[]>;
  linkTransfer?(from: TransferSource, to: string): Promise<TransferLink>;
  transferRuns?(agentId: string, options?: { after?: string }): Promise<TransferRunPage>;
  transferRunFile?(runId: string, index: number): Promise<Uint8Array>;
  /** Of these runs (at most one page), the ids that are not there yet. */
  missingTransferRuns?(from: TransferSource, runs: ReadonlyArray<Pick<TransferRun, "runId" | "first">>): Promise<string[]>;
  /** `files` and `artifacts` name one upload (`uploadFile`) for each entry of the run's lists, in their order; an empty file has "". */
  transferRun?(from: TransferSource, run: TransferRun, uploads: { files: string[]; artifacts: string[] }): Promise<{ runId: string; conversationId: string; state: "imported" | "existing" }>;
  /**
   * Changes (revision 4, `capabilities.changes`; see supportsChanges). Management-preset key, the owner's own account. Optional:
   * another backend does not have them.
   * `createChange` runs one catalog write tool: applied (`result` present, the Change recorded) or pending (no `result`; the owner decides).
   */
  createChange?(input: { tool: string; args?: Record<string, unknown> }): Promise<{ result?: Record<string, unknown>; change: ChangeInfo }>;
  /** Creates a scoped A2A key for an owned, published local Agent. Keep the returned key out of logs and views. */
  createA2aInvite?(agent: AgentRef, expectedRevision: number, options?: { ssh?: boolean; label?: string | null; wakeOnInbound?: boolean; reusable?: boolean; rotate?: boolean }): Promise<A2aInvite>;
  /** Previews an external A2A Agent Card URL and optionally verifies an access key (`capabilities.a2aImport`). Management-preset key. */
  previewA2a?(input: A2aPreviewInput): Promise<A2aPreviewResult>;
  /** Lists A2A sharing invites issued by the caller (`capabilities.a2aInvites`). Management-preset key. */
  listA2aInvites?(): Promise<A2aInviteInfo[]>;
  /** Updates an owned A2A invite's label or wake-on-inbound setting (`capabilities.a2aInbox`, SDK 1.5.2). Management-preset key. */
  updateA2aInvite?(tokenId: string, patch: A2aInvitePatch): Promise<A2aInviteInfo>;
  /** Revokes an issued A2A sharing invite (`capabilities.a2aInvites`). Management-preset key. */
  revokeA2aInvite?(tokenId: string): Promise<{ tokenId: string; revoked: boolean }>;
  /** Lists inbound A2A exchanges ("Activity elsewhere") for an owned Agent (`capabilities.a2aInbox`, SDK 1.5.2). Management-preset key. */
  listA2aInbox?(agent: AgentRef, options?: { limit?: number; after?: string; caller?: string }): Promise<A2aInboxListResult>;
  /** Reads one full inbound A2A exchange for an owned Agent (`capabilities.a2aInbox`, SDK 1.5.2). Management-preset key. */
  getA2aInboxExchange?(agent: AgentRef, taskId: string): Promise<A2aInboxExchange>;
  /** What each outside A2A caller of an owned Agent was granted (`capabilities.a2aGrants`, SDK 1.5.17). Management-preset key. */
  listA2aGrants?(agent: AgentRef): Promise<A2aGrant[]>;
  /** Replaces one caller's grant; `full: false` with no servers takes it back (`capabilities.a2aGrants`, SDK 1.5.17). Management-preset key. */
  setA2aGrant?(agent: AgentRef, caller: string, grant: A2aGrantInput): Promise<A2aGrant[]>;
  /** Reads the global default and per-Agent inbound A2A routing policy (`capabilities.a2aInboundPolicy`, SDK 1.5.3). Management-preset key. */
  getA2aInboundPolicy?(): Promise<A2aInboundPolicy>;
  /** Updates the global default and/or one Agent's inbound A2A routing policy (`capabilities.a2aInboundPolicy`, SDK 1.5.3). Management-preset key. */
  setA2aInboundPolicy?(patch: A2aInboundPolicyPatch): Promise<A2aInboundPolicy>;
  agentExchanges?(agent: AgentRef): Promise<AgentExchange[]>;
  listChanges?(options?: { state?: ChangeState; limit?: number }): Promise<ChangeInfo[]>;
  getChange?(id: string): Promise<ChangeInfo>;
  /** `digest` must be the Change's own (else `confirmation_mismatch`); a decision is never defaulted. */
  decideChange?(id: string, input: { decision: "approve" | "reject"; digest: string; fields?: Record<string, string>; placement?: "here" }): Promise<ChangeInfo>;
  /** The writes this account may call as Changes, with their argument schema and owner fields (`capabilities.changeFields`; see supportsChangeFields). Management-preset key. */
  listChangeTools?(): Promise<ChangeTool[]>;
  /** Restores the Agent revision before an applied Agent definition change; `revision_conflict` once the Agent moved. */
  undoChange?(id: string): Promise<{ change: ChangeInfo; agentRevision: number | null }>;
  /** The skills in the owner's library an Agent can be given (revision 4, `capabilities.librarySkills`; see supportsLibrarySkills). Management-preset key. */
  listLibrarySkills?(): Promise<LibrarySkill[]>;
  /** Full read-only inspection of one skill in the owner's library (`capabilities.skillInspect`; see supportsSkillInspect). Never returns host paths. */
  inspectLibrarySkill?(name: string): Promise<LibrarySkillDetail>;
  /** Owned local Agent's privately installed skills, enabled pins, and inherited library skills (`capabilities.agentSkills`; see supportsAgentSkills). */
  listAgentSkills?(agent: AgentRef): Promise<AgentSkillsDetail>;
  /** Account-level non-KnowLoom MCP servers (`capabilities.mcpManagement`; see supportsMcpManagement). Never returns origins or credentials. */
  listMcpServers?(): Promise<McpServerListResult>;
  /** Live readiness probe for one configured MCP server (`capabilities.mcpManagement`). */
  testMcpServer?(serverId: string): Promise<McpServerTestResult>;
  /** The owner's computers (`capabilities.computers`; see supportsComputers). Management-preset key. */
  computers?(): Promise<ComputersResult>;
  /** Takes a computer that is not connected off the list; its agent may attach again. */
  forgetComputer?(id: string): Promise<ComputersResult>;
  conversationComputer?(conversation: string): Promise<ConversationComputer>;
  /** Which computer the person is on in this conversation; may be set before its first run and applies from the next one. */
  setConversationComputer?(conversation: string, computer: string | null): Promise<ConversationComputer>;
  /** Allowed remote skill source hostnames (`capabilities.skillSourceHosts`; see supportsSkillSourceHosts). */
  listSkillSourceHosts?(): Promise<SkillSourceHostsResult>;
  /** Server-configured marketplace, scoped to the selected owned Agent. Management-preset key. */
  searchMarketplaceSkills?(input: MarketplaceSkillSearchInput): Promise<MarketplaceSkillSearch>;
  installMarketplaceSkill?(input: MarketplaceSkillInstallInput): Promise<MarketplaceSkillInstallResult>;
  /** The models an Agent can be given, the default marked (`capabilities.models`; see supportsModels). Management-preset key. */
  listModels?(): Promise<ModelChoice[]>;
  /**
   * The same list plus whether the executor that runs Agents has read the model configuration that is current now (`capabilities.modelExecutorState`;
   * see supportsModelExecutorState). A model just added is listed at once but a run can use it only once `executorCurrent` is true; `models.changed`
   * on the account event stream tells when it flips. `executorCurrent` is null where the host does not supervise the executor. Management-preset key.
   */
  modelsState?(): Promise<{ models: ModelChoice[]; executorCurrent: boolean | null }>;
  /** Configured model providers (`capabilities.providers`; see supportsProviders). Operator management-preset key; never returns API keys. */
  providers?(): Promise<ProviderListResult>;
  /** Probes a configured provider's `/models` endpoint server-side (`capabilities.providers`). Operator management-preset key. */
  discoverProvider?(providerId: string): Promise<ProviderDiscoverResult>;
  /** Configured image generation providers (`capabilities.imagegen`; see supportsImagegen). Management-preset key; never returns API keys. */
  imagegenProviders?(): Promise<ImagegenProviderListResult>;
  /**
   * Where to open a realtime (voice) session with a configured model provider (`capabilities.providerKeyReuse`, SDK 1.5.18): a WebSocket of
   * this server, which opens the provider's with the key it keeps. `headers` carry this client's own credential. Operator's management-preset key.
   */
  providerRealtime?(providerId: string, options: { model: string; protocol: "openai" | "qwen" }): { url: string; headers: Record<string, string> };
  /** Active schedules for the caller (`capabilities.schedules`; see supportsSchedules). Management-preset key. */
  schedules?(options?: { agentId?: string }): Promise<ScheduleInfo[]>;
  schedule?(command: ScheduleCommand): Promise<ScheduleDetail | null>;
  /** Starts a localhost PKCE OAuth browser authorization flow for an already-added OAuth MCP server (`capabilities.mcpOAuth`). Management-preset key. */
  startMcpOAuth?(serverId: string): Promise<McpOAuthStartResult>;
  /** Polls OAuth flow and credential status for an MCP server (`capabilities.mcpOAuth`). Management-preset key. */
  mcpOAuthStatus?(serverId: string): Promise<McpOAuthStatus>;
  /**
   * What a run did: the model's thinking, its tool calls and the calls it made to other Agents (`capabilities.activity`; see supportsActivity).
   * Management-preset key, the caller's own run. Poll with `after: nextAfter` while the run is going. Optional: another backend does not have it.
   */
  runActivity?(id: string, options?: { after?: number; limit?: number; signal?: AbortSignal }): Promise<RunActivity>;
  /**
   * The account's change hints as one endless stream (`capabilities.accountEvents`; see supportsAccountEvents): `ready` first, then
   * `agent.changed` / `models.changed` / `change.pending` / `change.settled` (the last three for a management-preset key only), `reset` when
   * events may have been missed. Reconnects with the last `seq` by itself, never repeats or reorders; ends only by `signal` (which throws
   * the abort error, like `events`) or a final server verdict (an unauthorized key, an old server). Optional: another backend does not have it.
   */
  accountEvents?(options?: AccountEventsOptions): AsyncIterable<AccountEventMessage>;
  /** Group chat (`capabilities.groups`; see supportsGroups). Management-preset key. Optional: another backend does not have it. */
  listGroups?(): Promise<GroupSummary[]>;
  createGroup?(input: CreateGroupInput): Promise<GroupView>;
  getGroup?(groupId: string): Promise<GroupView>;
  updateGroup?(groupId: string, patch: UpdateGroupInput): Promise<GroupView>;
  /** Ends the group (the one person leaving): the log is kept, the group is no longer listed or served. */
  deleteGroup?(groupId: string): Promise<void>;
  addGroupAgents?(groupId: string, agents: AgentRef[]): Promise<GroupView>;
  removeGroupAgent?(groupId: string, agent: AgentRef): Promise<GroupView>;
  /**
   * Wiring one person's engines (`capabilities.groupLinks`; see supportsGroupLinks). Owner key of each engine; the client that holds them all
   * carries statements between them. The calls are listed in order in docs/group-links-client-wiring.md.
   */
  personLinks?(): Promise<SignedPersonLink[]>;
  signPersonLink?(link: PersonLink): Promise<PersonLinkSignature>;
  putPersonLink?(signed: SignedPersonLink): Promise<SignedPersonLink>;
  deletePersonLink?(personId: string): Promise<boolean>;
  attestGroupAgent?(agent: AgentRef): Promise<AgentAttestation>;
  /** Adds Agents of this person's other engines, each attested by its engine. `links` carries the token of a member engine the first time it is added (once). */
  addRemoteGroupAgents?(groupId: string, remote: AgentAttestation[]): Promise<{ group: GroupView; links?: GroupLinkGrant[] }>;
  mintGroupLinkToken?(groupId: string, engineId: string): Promise<GroupLinkGrant>;
  putGroupLink?(groupId: string, input: { home: GroupHomeAddress; /** Optional since SDK 1.4.23: the link is authenticated by the engine's identity. */ token?: string }): Promise<GroupHomeInfo>;
  groupLinks?(): Promise<GroupLinkInfo[]>;
  removeGroupLink?(groupId: string): Promise<void>;
  withdrawGroupPost?(groupId: string, eventId: string): Promise<void>;
  /** The home hands the group to a member engine whose copy is complete (the old home logs `home.moved`). */
  handoffGroupHome?(groupId: string, to: string): Promise<GroupView>;
  /** A member engine takes the group over when the home cannot be reached; `force` accepts the loss window (what only the old home had logged). */
  takeoverGroupHome?(groupId: string, input: { force: boolean }): Promise<GroupView>;
  /**
   * Groups with other people (`capabilities.groupInvitations`; see supportsGroupInvitations), SDK 1.4.22, docs/group-people-client-wiring.md. An admin asks the HOME for an
   * invitation (one copyable `code`); the invitee's client asks the invitee's engine to preview it, then accept or decline. `allowPrivate` lets this engine call a home on a
   * private (LAN) address; loopback is always allowed, other private ranges only with it.
   */
  createGroupInvitation?(groupId: string, input?: { note?: string; expiresInDays?: number; reusable?: boolean; rotate?: boolean }): Promise<GroupInvitationCreated>;
  groupInvitations?(groupId: string): Promise<GroupInvitationView[]>;
  revokeGroupInvitation?(groupId: string, invitationId: string): Promise<void>;
  previewGroupInvitation?(code: string, options?: { allowPrivate?: boolean }): Promise<GroupInvitationCard>;
  acceptGroupInvitation?(input: { code: string; agents: AgentRef[]; asHumanOnly?: boolean; allowPrivate?: boolean }): Promise<GroupJoined>;
  declineGroupInvitation?(code: string, options?: { allowPrivate?: boolean }): Promise<void>;
  /**
   * Contacts with people on other engines (`capabilities.contacts`; see supportsContacts), SDK 1.5.1. A person asks their engine for a contact card
   * and hands it over out of band; the other person's client previews it and connects; the card's owner accepts or declines. `allowPrivate` lets the
   * engine call an address on a private (LAN) network.
   */
  listContacts?(): Promise<ContactView[]>;
  getContact?(contactId: string): Promise<ContactView>;
  createContactInvite?(input?: { note?: string; expiresInDays?: number; /** SDK 1.5.10: for a friend request: whoever connects with it is a contact at once. */ friend?: boolean; reusable?: boolean; rotate?: boolean }): Promise<ContactInviteCreated>;
  contactInvites?(): Promise<ContactInviteView[]>;
  revokeContactInvite?(inviteId: string): Promise<ContactInviteView>;
  previewContactCard?(code: string, options?: { allowPrivate?: boolean }): Promise<ContactCardPreview>;
  connectContact?(code: string, options?: { allowPrivate?: boolean; /** SDK 1.5.10: the card came from a friend request. */ friend?: boolean }): Promise<ContactView>;
  /** SDK 1.5.12 (supportsContactRequests): asks somebody by the username they have on an account server; `server` is its origin. They accept or decline. */
  requestContact?(input: { server: string; username: string; note?: string }): Promise<ContactView>;
  acceptContact?(contactId: string): Promise<ContactView>;
  declineContact?(contactId: string): Promise<ContactView>;
  removeContact?(contactId: string): Promise<ContactView>;
  /** Asks the other engines now (requests sent, contacts they cannot tell about a change), then answers the list. */
  syncContacts?(): Promise<ContactView[]>;
  /** SDK 1.5.4: 1-click direct 1:1 chat with an active contact (creates or reopens a 2-person group). */
  friendCode?(action: "get" | "rotate" | "lookup" | "request", code?: string): Promise<{code?: string; name?: string; state?: string; contactId?: string}>;
  openContactChat?(contactId: string): Promise<ContactChatResult>;
  /** SDK 1.5.4 (C2): read/update per-contact Agent grants and `allowGroupInvites`. */
  contactGrants?(contactId: string): Promise<ContactGrantsView>;
  setContactGrants?(contactId: string, input: { allowGroupInvites?: boolean; joinGroups?: boolean; agents?: ContactAgentGrantInput[] }): Promise<ContactGrantsView>;
  /** SDK 1.5.4 (C2): list and call a contact's shared Agents over the signed contact link (no 14-day key). */
  contactPeerAgents?(contactId: string): Promise<ContactPeerAgentView[]>;
  contactPeerAgentCard?(contactId: string, agentId: string): Promise<Record<string, unknown>>;
  contactPeerAgentRpc?(contactId: string, agentId: string, body: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<Response>;
  /** SDK 1.5.4 (C4): invite an active contact to a group, list incoming/outgoing invites, and accept/decline. */
  inviteContactToGroup?(contactId: string, input: { groupId: string; note?: string; expiresInDays?: number }): Promise<ContactGroupInviteView>;
  contactGroupInvites?(): Promise<ContactGroupInviteView[]>;
  acceptContactGroupInvite?(inviteId: string, input?: { agents?: AgentRef[]; asHumanOnly?: boolean }): Promise<ContactGroupInviteAccepted>;
  declineContactGroupInvite?(inviteId: string): Promise<ContactGroupInviteView>;
  /**
   * Friends by username (`capabilities.friends`; see supportsFriends), SDK 1.5.10. First the person's own engine takes the server's relay
   * (`setFriendLink`), and what it answers goes to the server (`registerFriendEngine`). A request carries a card of the own engine
   * (`createContactInvite({ friend: true })`); the person who accepts gets it, connects with it (`connectContact(card, { friend: true })`) and
   * calls `finishFriend`. `crossed`: that person had already asked; accept their request instead, nothing was sent.
   */
  friends?(): Promise<FriendsView>;
  registerFriendEngine?(engine: FriendEngine): Promise<FriendsView>;
  requestFriend?(input: { username: string; card: string; note?: string }): Promise<FriendsView & { crossed: string | null }>;
  acceptFriend?(requestId: string, engineId: string): Promise<{ card: string; name: string }>;
  finishFriend?(requestId: string): Promise<FriendsView>;
  /** Withdraws one's own request, or refuses the other person's (they are not told). */
  removeFriendRequest?(requestId: string): Promise<FriendsView>;
  blockFriend?(username: string): Promise<FriendsView>;
  unblockFriend?(username: string): Promise<FriendsView>;
  /** The person's own engine (`capabilities.friendLink`; see supportsFriendLink), SDK 1.5.10: how other people reach it. Null ends it. */
  /**
   * What an Agent asks of its owner's friends (`capabilities.friendAsks`; see supportsFriendAsks), SDK 1.5.14: this client does it, where the
   * person's friends are. The first client to take an ask gets it; the others are refused with `not_found`.
   */
  takeFriendAsk?(askId: string): Promise<FriendAsk>;
  answerFriendAsk?(askId: string, answer: FriendAskAnswer): Promise<void>;
  friendLink?(): Promise<FriendLinkView>;
  setFriendLink?(link: { relayUrl: string; name: string } | null): Promise<FriendLinkView>;
  /**
   * Teams (`capabilities.teams`; see supportsTeams), SDK 1.5.8. A team code lets a person join without an approval. An Agent opened to a team only chats:
   * it cannot reach its owner's computer, files or accounts. `teamBotRpc` carries one A2A 1.0 JSON-RPC request (use it as the `fetch` of `createA2aBackend`).
   */
  listTeams?(): Promise<TeamView[]>;
  createTeam?(input: { name: string; description?: string }): Promise<TeamView>;
  updateTeam?(teamId: string, input: { name?: string; description?: string }): Promise<TeamView>;
  deleteTeam?(teamId: string): Promise<void>;
  previewTeam?(code: string): Promise<TeamPreview>;
  joinTeam?(code: string): Promise<TeamView>;
  leaveTeam?(teamId: string): Promise<void>;
  /** Owner or admin. Null when there is no code to show: reset it. */
  teamCode?(teamId: string): Promise<TeamCodeView | null>;
  /** Makes a new code; the old one stops working at once and nobody is removed. */
  resetTeamCode?(teamId: string, input?: { expiresInDays?: number; maxUses?: number }): Promise<TeamCodeView>;
  removeTeamMember?(teamId: string, accountId: string): Promise<TeamView>;
  /** Removes every ordinary member who joined with this code. */
  removeTeamMembersByCode?(teamId: string, codeId: string): Promise<{ removed: number; team: TeamView }>;
  setTeamRole?(teamId: string, accountId: string, role: "admin" | "member"): Promise<TeamView>;
  /** Opens the caller's own Agent to the team, or changes its daily limit. */
  openTeamBot?(teamId: string, agent: AgentRef, input?: { dailyRuns?: number; /** SDK 1.5.9: the Agent is on the member's own computer. `agent.ownerAccountId` is still the member's account here. */ remote?: { name: string; description?: string } }): Promise<TeamView>;
  closeTeamBot?(teamId: string, agent: AgentRef): Promise<TeamView>;
  teamBotRpc?(teamId: string, agent: AgentRef, body: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<Response>;
  /**
   * Agents of a member's own computer (`capabilities.teamRemoteBots`; see supportsTeamRemoteBots), SDK 1.5.9. The member's client opens the Agent on
   * its own server (`openAwayTeamBot`) and on the team's (`openTeamBot` with `remote`), then carries requests from `teamRelay` of the team's server to
   * `awayTeamBotRpc` of its own. The stream ends when the connection does: the caller connects again. An Agent without a stream shows as offline.
   */
  teamRelay?(agentIds: readonly string[], options?: { signal?: AbortSignal }): AsyncIterable<TeamRelayMessage>;
  answerTeamRelay?(requestId: string, answer: { status: number; body: string }): Promise<void>;
  awayTeamBots?(): Promise<AwayTeamBot[]>;
  openAwayTeamBot?(ref: AwayTeamBotRef, input?: { dailyRuns?: number }): Promise<{ bot: AwayTeamBot; name: string; description: string }>;
  closeAwayTeamBot?(ref: AwayTeamBotRef): Promise<void>;
  cancelAwayTeamBot?(ref: AwayTeamBotRef, accountId: string | null): Promise<void>;
  awayTeamBotRpc?(ref: AwayTeamBotRef, input: { caller: TeamRelayCaller; request: Record<string, unknown> }, options?: { signal?: AbortSignal }): Promise<Response>;
  /** Admin, on the home. The group always keeps at least one admin (`last_admin`). */
  setGroupRole?(groupId: string, accountId: string, role: "admin" | "member"): Promise<GroupView>;
  /** Admin, on the home: removes the person and their Agents, revokes their link; what their engine already copied cannot be recalled (`removed.note`). */
  removeGroupPerson?(groupId: string, accountId: string): Promise<{ group: GroupView; removed: GroupPeopleRemoved }>;
  /** The caller leaves with their Agents. On a member engine it is `pending` until the home logs it; then `link.closed` ends the link and the copy stays. */
  leaveGroup?(groupId: string): Promise<{ state: "left" | "pending"; eventId: string }>;
  /**
   * SDK 1.4.25 (`capabilities.groupOpenRouting`, see supportsGroupOpenRouting): any person who is a member says "enough". Nothing is granted any more for the chains
   * begun before it, and the turns still open are cancelled. The routing is not changed. `stopped: false` and nothing written when the room was already quiet (on the
   * group's home); from an engine that is not the home the stop is queued (`pending: true`, `seq: null`).
   */
  stopGroup?(groupId: string): Promise<{ stopped: boolean; seq: number | null; floor: "running" | "quiet"; pending?: true }>;
  /** The caller's own Agents, added or removed from any engine of the group (a member engine proposes to the home, attested by itself). */
  addMyGroupAgents?(groupId: string, agents: AgentRef[]): Promise<{ state: "added" | "pending"; group: GroupView }>;
  removeMyGroupAgent?(groupId: string, agent: AgentRef): Promise<{ state: "removed" | "pending"; group: GroupView }>;
  /** The owner's settings for their Agent in a group, on the Agent's own engine. */
  groupAgentControls?(agent: AgentRef, groupId: string): Promise<GroupControlsView>;
  setGroupAgentControls?(agent: AgentRef, groupId: string, controls: GroupAgentControls): Promise<{ controls: GroupAgentControls }>;
  /** Replies held for the owner (`reply: "ask_me"`): approve posts it as it is; reject ends the turn `cancelled` / `draft_rejected`. */
  groupAgentDrafts?(agent: AgentRef, groupId: string): Promise<GroupDraft[]>;
  decideGroupDraft?(agent: AgentRef, groupId: string, grantSeq: number, decision: "approve" | "reject"): Promise<{ grantSeq: number; state: "approved" | "rejected" }>;
  /** The owner's client reports `online` or `away` about every 20 s (time to live 60 s by default; when it lapses the owner is `offline`); `appearOffline` is kept. */
  putPresence?(input: { state?: "online" | "away"; ttlSeconds?: number; appearOffline?: boolean }): Promise<OwnPresence>;
  getPresence?(): Promise<OwnPresence>;
  /** Idempotent on `eventId` (chosen by the client; reuse it to retry): `replayed` is true when the event was already logged. */
  postGroupMessage?(groupId: string, input: PostGroupMessageInput): Promise<PostGroupMessageResult>;
  readGroup?(groupId: string, seq: number): Promise<{ readSeq: number; unread: number }>;
  /**
   * Group memory (`capabilities.groupMemory`; see supportsGroupMemory), SDK 1.4.20. Owner door, management scope. A person confirms or declines an
   * Agent's pin proposal (`pinProposals` of the group view); `pending` means this engine is not the group's home and has not heard back yet.
   */
  decideGroupPin?(groupId: string, pinId: string, decision: "confirm" | "reject"): Promise<{ pinId: string; state: GroupPinState; pin?: GroupPin }>;
  removeGroupPin?(groupId: string, pinId: string): Promise<{ pinId: string; state: GroupPinState }>;
  /**
   * Group files (`capabilities.groupFiles`, SDK 1.4.21; see docs/group-files-client-wiring.md). `uploadGroupBlob` hashes, asks the engine how far an earlier upload got (`HEAD`), and sends the rest in
   * ranges of `chunkBytes` (default 4 MiB; at most 8 MiB); the engine accepts the blob only when its SHA-256 is the hash. `putGroupBlob` sends one range. `getGroupBlob` reads the whole blob or one
   * range (a replica fetches from the group's home first). `removeGroupFile` logs `file.removed` (`pending` on a member engine until the home logs it).
   */
  uploadGroupBlob?(groupId: string, bytes: Uint8Array, options?: { chunkBytes?: number; signal?: AbortSignal }): Promise<GroupBlobUploadResult>;
  putGroupBlob?(groupId: string, sha256: string, range: { bytes: Uint8Array; start: number; total: number }, options?: { signal?: AbortSignal }): Promise<GroupBlobUploadResult>;
  headGroupBlob?(groupId: string, sha256: string): Promise<GroupBlobHead>;
  groupBlobMeta?(groupId: string, sha256: string): Promise<GroupBlobMeta>;
  getGroupBlob?(groupId: string, sha256: string, range?: { start: number; end?: number }, options?: { signal?: AbortSignal }): Promise<GroupBlobDownload>;
  removeGroupFile?(groupId: string, messageSeq: number, sha256: string): Promise<{ eventId: string; state: "removed" | "pending"; replayed: boolean }>;
  /** The Agent's Dream report; `groups` holds what it learnt in groups and would like to remember (see `DreamReportGroups`). */
  dreamReport?(agent: AgentRef): Promise<DreamReport>;
  /** Approves or rejects candidates of a Dream report (`groupPolicy: "never"` also stops proposals from the group(s) concerned). */
  decideDream?(agent: AgentRef, input: DreamDecisionInput): Promise<DreamDecisionResult>;
  groupMemorySettings?(agent: AgentRef, groupId: string): Promise<GroupMemorySettings>;
  setGroupMemorySettings?(agent: AgentRef, groupId: string, patch: Partial<Pick<GroupMemorySettings, "promote" | "onLeave">>): Promise<GroupMemorySettings>;
  /** Erases what the Agent learnt in the group (its notebook and proposals; with `alsoPromoted`, also the entries whose origin is exactly that group). Irreversible. */
  forgetGroupMemory?(agent: AgentRef, groupId: string, alsoPromoted: boolean): Promise<{ notebook: boolean; candidates: number; promoted: number }>;
  /** Says which groups' runs may read one entry of the Agent's own memory: `null`, `"groups"` or `"group:<groupId>"`. */
  setMemoryShareable?(agent: AgentRef, candidateId: string, shareable: string | null): Promise<{ candidateId: string; shareable: string | null }>;
  /** Personal memory (`capabilities.personalMemory`, SDK 1.4.24): list, remember, edit, confirm and forget entries for an owned Agent and the owner's cross-Agent person layer. */
  listPersonalMemories?(agent: AgentRef, options?: { status?: "active" | "pending" | "all"; limit?: number }): Promise<PersonalMemoryList>;
  rememberPersonalMemory?(agent: AgentRef, input: { text: string; scope?: "agent" | "person"; idempotencyKey?: string }): Promise<PersonalMemoryRemembered>;
  editPersonalMemory?(agent: AgentRef, candidateId: string, input: { content: string; expectedRevision?: number }): Promise<PersonalMemoryReceipt>;
  confirmPersonalMemory?(agent: AgentRef, candidateId: string, input?: { use?: "profile" | "retrieval"; expectedRevision?: number }): Promise<PersonalMemoryReceipt>;
  forgetPersonalMemory?(agent: AgentRef, candidateId: string, options?: { expectedRevision?: number }): Promise<PersonalMemoryForgetResult>;
  dreamPersonalMemory?(agent: AgentRef): Promise<PersonalMemoryDreamResult>;
  /** Generic background async monitors (`capabilities.watches`). */
  listWatches?(options?: { agentId?: string; status?: "active" | "all" }): Promise<WatchInfo[]>;
  checkWatch?(watchId: string): Promise<WatchInfo>;
  cancelWatch?(watchId: string): Promise<WatchInfo>;
  /**
   * One group's log as an endless stream: `ready` first, then logged events in `seq` order after `after` (default: from the start), then live
   * (new events and live-only `turn.typing` / `message.delta`). Reconnects with the last `seq` by itself and never repeats or reorders logged
   * events; ends after `group.deleted`, by `signal`, or on a final server verdict (an unknown group, a cursor ahead of the log).
   */
  groupEvents?(groupId: string, options?: GroupEventsOptions): AsyncIterable<GroupStreamMessage>;
}

/** One thing a run did (`capabilities.activity`). `seq` orders the items of one run; `at` is Unix milliseconds. Kinds a newer server adds arrive as they are. */
export type RunActivityItem =
  | { seq: number; at: number; kind: "thinking"; text: string }
  | {
    seq: number; at: number; kind: "tool";
    /** `called`: the model asked for the tool (with `input`); the others are how that call ended or where it waits. */
    phase: "called" | "completed" | "failed" | "cancelled" | "waiting_approval";
    name: string;
    /** The model's id of the call: the same on `called` and on its outcome. */
    callId?: string; input?: string; summary?: string; output?: string; errorCode?: string;
  }
  | { seq: number; at: number; kind: "notice"; code: "model_failover" | "model_retry" }
  | { seq: number; at: number; kind: string; [key: string]: unknown };

/** A call the run made to another Agent. `childRunId` is that Agent's own run (its activity can be read the same way) when it runs on this server for the same account. */
export interface RunAgentCall {
  callId: string;
  agent: { ownerAccountId: string; agentId: string; name: string | null };
  remote: boolean;
  /** submitted, running, input_required, auth_required, completed, failed, cancelled or unknown. */
  state: string;
  detached: boolean;
  childRunId: string | null;
  createdAt: number;
  updatedAt: number;
  reason: string | null;
  request: string;
  result: string | null;
  question: string | null;
}

/** A page of a run's activity. Pass `nextAfter` as `after` to read on; `agentCalls` is always the whole current list. */
export interface RunActivity { items: RunActivityItem[]; nextAfter: number; hasMore: boolean; agentCalls: RunAgentCall[] }

/** A skill in the owner's library: never a path. `level` is its effective access level. */
export interface LibrarySkill { name: string; description: string; level: "read" | "write" | "high" }

export interface LibrarySkillDetail {
  name: string;
  description: string;
  digest: string;
  level: "read" | "write" | "high";
  access: {
    declared: "read" | "write" | "high" | null;
    detected: { level: "read" | "write" | "high"; reasons?: string[] };
    override?: "read" | "write" | "high" | null;
    effective: "read" | "write" | "high";
  };
  files: string[];
  skillMarkdown: string;
  truncated: boolean;
}

export interface AgentInstalledSkill {
  name: string;
  description: string;
  digest: string;
  level: "read" | "write" | "high";
  enabled: boolean;
  source: string;
  shadowsLibrary: boolean;
  libraryDigestDiffers: boolean;
}

export interface AgentInheritedLibrarySkill {
  name: string;
  description: string;
  level: "read" | "write" | "high";
  active: boolean;
  shadowedByAgent: boolean;
}

export interface AgentSkillsDetail {
  agentId: string;
  ref: string;
  name: string;
  revision: number;
  enabled: Array<{ name: string; digest: string }>;
  installed: AgentInstalledSkill[];
  library: AgentInheritedLibrarySkill[];
}

export interface McpServerSummary {
  serverId: string;
  label: string;
  transport: "streamable-http" | "stdio";
  authKind: "none" | "bearer" | "headers" | "oauth";
  readOnly: boolean;
  trusted: boolean;
  timeoutMs: number;
  credentialConfigured: boolean;
  hasCredentials: boolean;
  mountedAgents: string[];
  createdAt: string;
  allowPrivate?: boolean;
  host?: string;
  path?: string;
  headerNames?: string[];
  secretHeaderNames?: string[];
  command?: string;
  args?: string[];
  envNames?: string[];
  secretEnvNames?: string[];
  secretFiles?: Array<{ name: string; env: string; configured: boolean }>;
  tools?: {
    allow?: string[];
    deny?: string[];
    confirm?: string[];
    levels?: Record<string, "read" | "write" | "high">;
  };
  oauth?: { status: string; configured: boolean; expiresAt?: number; error?: string };
}

export interface McpServerListResult {
  allowStdio: boolean;
  servers: McpServerSummary[];
}

export interface McpServerTestTool {
  name: string;
  level: string;
  levelSource: string;
  description: string;
  /** Text arguments an owner can hold to fixed values when granting the tool to an A2A caller (`capabilities.a2aGrants`, SDK 1.5.17). */
  textArguments?: string[];
}

export interface McpServerTestResult {
  serverId: string;
  label: string;
  readOnly: boolean;
  tools: McpServerTestTool[];
}

export interface SkillSourceHostsResult {
  hosts: string[];
  canManage: boolean;
}

/**
 * A model an Agent can be given: `modelId` is what `create_agent` / `update_agent` take as `model`. `default`: the model an Agent created
 * without `model` follows now (such an Agent keeps following the default when it changes). Never an endpoint, an upstream name or a key.
 */
/** The thinking-depth control one model offers: its supported effort levels, the model's own default, and whether thinking may be turned off at all. Absent when the model exposes no effort control (or the server is older than this field). */
export interface ModelReasoning { levels: string[]; default?: string; offAllowed?: boolean }
export interface ModelCapabilities { imageInput: boolean; pdfInput: boolean; source: "user" | "probed" | "inferred" }
export type ModelContextWindowSource = "explicit" | "provider" | "default" | "family_default" | "fallback";
export interface ModelChoice { modelId: string; label: string; default: boolean; reasoning?: ModelReasoning; capabilities?: ModelCapabilities; contextWindow?: number; contextWindowSource?: ModelContextWindowSource }

export type DeclaredModelCapabilities = Record<string, { imageInput?: boolean; pdfInput?: boolean; contextWindow?: number }>;

export interface ProviderSummary {
  providerId: string;
  label: string;
  baseUrl: string;
  apiFormat: "openai" | "openai-responses" | "anthropic";
  apiKeyConfigured: boolean;
  models: string[];
  sharedModels: string[];
  modelCapabilities?: DeclaredModelCapabilities;
}

export interface ProviderListResult {
  revision: number;
  defaultModel: { providerId: string; model: string } | null;
  providers: ProviderSummary[];
}

export type ImagegenAdapterKind = "openai" | "bailian" | "gemini" | "qwen-image-chat";
export type ImagegenQuality = "auto" | "fast" | "standard" | "high";

export interface ImagegenProviderSummary {
  providerId: string;
  label: string;
  adapter: ImagegenAdapterKind;
  baseUrl?: string;
  apiKeyConfigured: boolean;
  /** It uses the key of this model provider (`capabilities.providerKeyReuse`, SDK 1.5.18). */
  keyProviderId?: string;
  models: string[];
  defaultModel: string;
  defaults: {
    size: string;
    quality: ImagegenQuality;
    watermark?: boolean;
  };
}

export interface ImagegenProviderListResult {
  revision: number;
  defaultImagegen: { providerId: string; model: string } | null;
  providers: ImagegenProviderSummary[];
  canManage?: boolean;
}

export type ProviderDiscoverResult =
  | { status: "listed"; models: string[]; contextWindows?: Record<string, number> }
  | { status: "auth_required"; message: string }
  | { status: "unreachable"; message: string };

export type ScheduleDestinationInfo =
  | { kind: "task_page" }
  | { kind: "agent_thread"; conversationId: string }
  | { kind: "conversation"; provider: "dingtalk"; conversationKind: "direct" | "group"; deliveryTarget?: "initiator"; conversationId: string; consentAt: number };

export type ScheduleTiming =
  | { kind: "once"; at: string; timezone: string }
  | { kind: "interval"; everySeconds: number; startAt?: string; timezone: string }
  | { kind: "daily"; time: string; timezone: string }
  | { kind: "weekly"; time: string; daysOfWeek: number[]; timezone: string };

export type ScheduleCommand = { agentId: string } & (
  | { operation: "get"; scheduleId: string }
  | { operation: "create"; ownerAccountId: string; idempotencyKey: string; message: string; schedule: ScheduleTiming }
  | { operation: "update"; scheduleId: string; revision: number; message: string; schedule?: ScheduleTiming }
  | { operation: "set_enabled"; scheduleId: string; revision: number; enabled: boolean }
  | { operation: "delete"; scheduleId: string; revision: number });

export interface ScheduleDetail extends ScheduleInfo {
  message: string;
  schedule: ScheduleTiming;
}

export interface ScheduleInfo {
  scheduleId: string;
  ownerAccountId: string;
  agentId: string;
  /** Short single-line title from the routine's message; absent on older servers. */
  title?: string;
  summary: string;
  enabled: boolean;
  revision: number;
  nextRunAt: string | null;
  destination: ScheduleDestinationInfo;
  lastDeliveryOutcome: string;
}

export type WatchMode = "mcp_tool" | "agent_check" | "mcp_task" | "event";
export type WatchStatus = "active" | "triggered" | "completed" | "expired" | "cancelled" | "failed";

export interface WatchInfo {
  watchId: string;
  ownerAccountId: string;
  agentId: string;
  conversationId: string | null;
  title: string;
  mode: WatchMode;
  status: WatchStatus;
  checksRun: number;
  maxChecks: number;
  lastProbeAt: number | null;
  lastProbeSummary: string | null;
  lastError: string | null;
  nextCheckAt: number | null;
  expiresAt: number;
  triggeredRequestId: string | null;
  destination: ScheduleDestinationInfo;
  createdAt: number;
  updatedAt: number;
}

export type McpOAuthState = "none" | "pending" | "completed" | "expired" | "failed";

export interface McpOAuthStartResult {
  serverId: string;
  authorizationUrl: string;
  state: string;
  expiresAt: number;
}

export interface McpOAuthStatus {
  serverId: string;
  status: McpOAuthState;
  configured: boolean;
  expiresAt?: number;
  error?: string;
}

/** The group part of an Agent's Dream report (SDK 1.4.20). */
export type GroupCandidateState = "proposed" | "probation" | "confirmed" | "rejected" | "held";
export interface DreamCandidate {
  candidateId: string; text: string;
  kind: "skill" | "owner_preference" | "world_fact" | "project_fact" | "person_at_work" | "room_logistics";
  /** `people`: the "people I work with" partition (never an instruction). */
  partition: "people" | null;
  state: GroupCandidateState;
  /** Put into probation by `promote: auto` rather than waiting for the owner. */
  auto: boolean;
  /** The Agent's memory entry the promotion wrote (probation or confirmed). */
  entryId: string | null;
  provenance: { seqs: number; days: number; chains: number; ownerConfirmed: boolean; authors: Array<{ kind: "human" | "agent"; accountId?: string; ownerAccountId?: string; agentId?: string; isOwner: boolean }> };
  /** The gates it passed, in order: policy, confidentiality, source_trust, corroboration (code), generality, other_people (model, which can only restrict). */
  gates: Array<{ gate: string; by: "code" | "model"; passed: boolean }>;
}
export interface DreamGroupSection {
  groupId: string; groupName: string; groupMemory: "may_be_learnt" | "stays_here"; promote: "ask" | "auto" | "never";
  candidates: DreamCandidate[];
  /** What was examined and kept in the notebook, by reason: counts only. */
  held: { count: number; byReason: Record<string, number> };
  consolidated: number;
}
export interface DreamReportGroups {
  reportId: string; day: string; createdAt: number; sections: DreamGroupSection[];
  skipped: Array<{ groupId: string; groupName: string | null; reason: "no_new_notes" | "group_cap" | "group_gone" | "budget" | string; detail?: string }>;
}
export interface DreamReport {
  night: { day: string; ranAt: number; status: "ok" | "failed" | "skipped" | "running"; reason: string } | null;
  /** Null when no night looked at a group. */
  groups: DreamReportGroups | null;
  /** The rest of the report (learned, merged, review, trend ...): see the server's `dream_report`. */
  [key: string]: unknown;
}
export interface DreamDecisionInput { reportId: string; decisions: Array<{ candidateId: string; decision: "approve" | "reject" }>; groupPolicy?: "never"; groupId?: string }
export interface DreamDecisionResult {
  reportId: string;
  results: Array<{ candidateId: string; decision: "approve" | "reject"; ok: boolean; state?: GroupCandidateState; entryId?: string | null; error?: string }>;
  groups: Array<{ groupId: string; promote: "ask" | "auto" | "never" }>;
}
export interface GroupMemorySettings { groupId: string; promote: "ask" | "auto" | "never"; onLeave: "purge" | "archive_30d"; lastPassAt: number }

/** Personal memory entry returned by `GET /agents/:owner/:agent/memories` (`capabilities.personalMemory`, SDK 1.4.24). */
export interface PersonalMemoryEntry {
  candidateId: string;
  shortCode: string;
  title: string;
  excerpt: string;
  content: string;
  kind: string;
  tier: string | null;
  use: "profile" | "retrieval";
  status: string;
  origin: string;
  createdAt: number;
  expiresAt: number | null;
  revision: number;
  validUntil: number | null;
  usage: { confirmed: number; used: number; corrected: number; ignored: number };
  expired: boolean;
}
export interface PersonalMemoryList {
  agent: PersonalMemoryEntry[];
  person: PersonalMemoryEntry[];
  forgetEpoch: number;
  personForgetEpoch: number;
}
export interface PersonalMemoryReceipt {
  candidateId: string;
  shortCode: string;
  revision: number;
  status: string;
  use: "profile" | "retrieval";
  forgetEpoch: number;
}
export type PersonalMemoryRemembered =
  | ({ kind: "entry"; title: string } & PersonalMemoryReceipt)
  | { kind: "setting"; key: "reply_language"; value: "zh" | "en" };
export interface PersonalMemoryForgetResult {
  candidateId: string;
  forgetEpoch: number;
  forgotten: number;
}
export type PersonalMemoryDreamResult =
  | { state: "started"; day: string; used: number; limit: number }
  | { state: "already_running" }
  | { state: "limit_reached"; used: number; limit: number };

export interface MarketplaceSkillSearchInput {
  ref: string;
  query?: string;
  refresh?: boolean;
}

export interface MarketplaceSkillPackage {
  packageId: string;
  kind: "plugin" | "standalone-skill" | "tui-plugin";
  version: string;
  description: string;
  entries: { entryId: string; description: string }[];
  installedVersion?: string;
  enabled: boolean;
  installable: boolean;
  reason?: string;
  updateAvailable?: boolean;
}

export interface MarketplaceSkillSearch {
  source: string;
  revision: string;
  packages: MarketplaceSkillPackage[];
  refreshedAt?: string;
  stale?: boolean;
}

export interface MarketplaceSkillInstallInput {
  ref: string;
  packageId: string;
  revision: string;
  enable?: boolean;
}

export interface MarketplaceSkillInstallResult {
  installedVersion: string;
  enabled: boolean;
  bindingError?: string;
}
