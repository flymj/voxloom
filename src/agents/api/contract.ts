/**
 * Agent API v1 constants (design 2026-11-14-self-contained-agent-design.md D3-D5). The generated contract
 * `docs/contracts/voxloom-agent-api.v1.json` is built from these; changing one without regenerating fails its test.
 */
import { A2A_TOOL_GRANT_LIMITS } from "../../accounts/personal-tools/a2a-tool-grants.ts";
import { CONTACT_CODE_PREFIX, CONTACT_GROUP_INVITE_KINDS, CONTACT_GROUP_INVITE_STATES, CONTACT_LIMITS, CONTACT_LINK_PATH, CONTACT_REASONS, CONTACT_STATES } from "../../contacts/model.ts";
import { FRIEND_DESK_LIMITS } from "../../friends/desk.ts";
import { FRIEND_LIMITS, FRIEND_REASONS } from "../../friends/model.ts";
import { TEAM_CODE_PREFIX, TEAM_LIMITS, TEAM_REASONS, TEAM_ROLES } from "../../teams/model.ts";
import { TEAM_RELAY } from "../../teams/relay.ts";

export const AGENT_API_PATH = "/api/agent/v1";
export const AGENT_API_VERSION = { major: 1, revision: 5 } as const;
export const AGENT_API_CAPABILITIES = { runs: true, events: "sse", tokenStreaming: true, context: true, files: true, approvals: true, conversations: true, bundles: true, management: true, changes: true, hostApprovals: true, librarySkills: true, skillInspect: true, agentSkills: true, mcpManagement: true, skillSourceHosts: true, changeFields: true, activity: true, models: true, providers: true, imagegen: true, providerKeyReuse: true, schedules: true, scheduleManagement: true, watches: true, chatTimeline: true, steer: true, deliverySteer: true, a2aImport: true, a2aInvites: true, a2aInbox: true, a2aInboundPolicy: true, a2aGrants: true, mcpOAuth: true, accountEvents: true, modelExecutorState: true, groups: true, groupMemory: true, personalMemory: true, groupFiles: true, runImages: true, runUploads: true, runArtifacts: true, agentPlacement: true, managedCloudParents: true, qcaOutbound: true, groupOpenRouting: true, groupA2aMembers: true, conversationWake: true, peerReplies: true, transfer: true, transferLinks: true } as const;

export const AGENT_API_DINGTALK_DUTIES = { capability: "dingTalkDuties", profileCapability: "dingTalkDutyProfiles", organizationCapability: "dingTalkDutyOrganizations", recoveryCapability: "dingTalkDutyRecovery", scope: "management", actions: ["list", "create", "search", "bind", "toggleTwin", "configure", "diagnose", "login", "loginStatus", "cancelLogin"] } as const;
/**
 * DingTalk conversation robots (`capabilities.dingTalkRobots`): `GET /dingtalk-robots` lists the account's robots and the DingTalk chats each was addressed in, `GET /dingtalk-robots/chats/:conversation`
 * is one chat (every message with who wrote it, the run that answered it and why there was no answer; what the Agent noted there), `POST .../clear` starts the chat over with an empty context and
 * notebook and answers like the GET. `conversation` is an Agent API conversation id: the runs and their traces are read there. Robots are added, changed and removed as Changes.
 */
export const AGENT_API_DINGTALK_ROBOTS = {
  capability: "dingTalkRobots", scope: "management", conversationPattern: "^group\\.[A-Za-z0-9_-]{26}\\.[0-9a-f]{8}$",
  robotKeys: ["agent", "chats", "connection", "name", "robotId"], connectionStates: ["connected", "connecting", "failed"],
  chatKeys: ["agentId", "conversation", "current", "kind", "lastMessageAt", "messageCount", "problem", "title"], chatKinds: ["direct", "group"],
  detailKeys: ["chat", "messages", "notes", "robot"], messageKeys: ["at", "detail", "endedAt", "id", "model", "reason", "run", "sender", "status", "text"], messageStatuses: ["answered", "failed", "queued", "running"],
} as const;
/** The caller's own computers behind one Agent. `computer` null is the main computer, where the Agent itself runs. */
export const AGENT_API_COMPUTERS = {
  capability: "computers", scope: "management", idPattern: "^pc-[a-z0-9]{8,40}$",
  responseKeys: ["computers", "main"], mainKeys: ["name", "platform"],
  rowKeys: ["access", "arch", "connected", "home", "hostname", "id", "lastSeenAt", "name", "platform", "signedIn", "user"],
  selectionKeys: ["chosen", "computer"],
} as const;
export const AGENT_API_TWIN_DRAFTS = { capability: "twinDrafts", scope: "management", decisions: ["approve", "reject"] } as const;

export const AGENT_API_ROUTES = [
  { method: "POST", path: "/agents/:ownerAccountId/:agentId/dingtalk-duties", auth: true },
  { method: "GET", path: "/dingtalk-robots", auth: true },
  { method: "GET", path: "/dingtalk-robots/chats/:conversation", auth: true },
  { method: "POST", path: "/dingtalk-robots/chats/:conversation/clear", auth: true },
  { method: "GET", path: "/twin-drafts", auth: true },
  { method: "POST", path: "/twin-drafts/:id/decide", auth: true },
  { method: "GET", path: "/meta", auth: false },
  { method: "GET", path: "/agents", auth: true },
  { method: "GET", path: "/events", auth: true },
  { method: "GET", path: "/groups", auth: true },
  { method: "POST", path: "/groups", auth: true },
  { method: "GET", path: "/groups/:id", auth: true },
  { method: "PATCH", path: "/groups/:id", auth: true },
  { method: "DELETE", path: "/groups/:id", auth: true },
  { method: "POST", path: "/groups/:id/members", auth: true },
  { method: "DELETE", path: "/groups/:id/members/:ownerAccountId/:agentId", auth: true },
  { method: "POST", path: "/groups/:id/messages", auth: true },
  { method: "GET", path: "/groups/:id/events", auth: true },
  { method: "POST", path: "/groups/:id/read", auth: true },
  /** `capabilities.groupOpenRouting`: any person member stops the conversation (`floor.stopped`); answers `{stopped, seq, floor, pending?}`. */
  { method: "POST", path: "/groups/:id/stop", auth: true },
  { method: "HEAD", path: "/groups/:id/blobs/:sha256", auth: true },
  { method: "GET", path: "/groups/:id/blobs/:sha256", auth: true },
  { method: "PUT", path: "/groups/:id/blobs/:sha256", auth: true },
  { method: "GET", path: "/groups/:id/blobs/:sha256/meta", auth: true },
  { method: "DELETE", path: "/groups/:id/messages/:messageSeq/attachments/:sha256", auth: true },
  { method: "POST", path: "/groups/:id/pins/:pinId/decision", auth: true },
  { method: "DELETE", path: "/groups/:id/pins/:pinId", auth: true },
  { method: "POST", path: "/groups/:id/links/:engineId/token", auth: true },
  { method: "DELETE", path: "/groups/:id/pending/:eventId", auth: true },
  { method: "GET", path: "/groups/:id/invitations", auth: true },
  { method: "POST", path: "/groups/:id/invitations", auth: true },
  { method: "DELETE", path: "/groups/:id/invitations/:invitationId", auth: true },
  { method: "DELETE", path: "/groups/:id/people/:accountId", auth: true },
  { method: "PUT", path: "/groups/:id/people/:accountId/role", auth: true },
  { method: "POST", path: "/groups/:id/leave", auth: true },
  { method: "POST", path: "/groups/:id/my-agents", auth: true },
  { method: "DELETE", path: "/groups/:id/my-agents/:ownerAccountId/:agentId", auth: true },
  { method: "POST", path: "/group-invitations/preview", auth: true },
  { method: "POST", path: "/group-invitations/accept", auth: true },
  { method: "POST", path: "/group-invitations/decline", auth: true },
  { method: "GET", path: "/contacts", auth: true },
  { method: "GET", path: "/contacts/:id", auth: true },
  { method: "DELETE", path: "/contacts/:id", auth: true },
  { method: "POST", path: "/contacts/:id/accept", auth: true },
  { method: "POST", path: "/contacts/:id/decline", auth: true },
  { method: "POST", path: "/contacts/:id/chat", auth: true },
  { method: "GET", path: "/contacts/:id/grants", auth: true },
  { method: "PUT", path: "/contacts/:id/grants", auth: true },
  { method: "GET", path: "/contacts/:id/peer-agents", auth: true },
  { method: "GET", path: "/contacts/:id/peer-agents/:agentId/card", auth: true },
  { method: "POST", path: "/contacts/:id/peer-agents/:agentId/rpc", auth: true },
  { method: "POST", path: "/contacts/:id/group-invites", auth: true },
  { method: "POST", path: "/contacts/connect", auth: true },
  { method: "POST", path: "/contacts/friend-code", auth: true },
  { method: "POST", path: "/contacts/preview", auth: true },
  { method: "POST", path: "/contacts/request", auth: true },
  { method: "POST", path: "/contacts/sync", auth: true },
  { method: "GET", path: "/contacts/invites", auth: true },
  { method: "POST", path: "/contacts/invites", auth: true },
  { method: "DELETE", path: "/contacts/invites/:id", auth: true },
  { method: "GET", path: "/contacts/group-invites", auth: true },
  { method: "POST", path: "/contacts/group-invites/:inviteId/accept", auth: true },
  { method: "POST", path: "/contacts/group-invites/:inviteId/decline", auth: true },
  { method: "GET", path: "/friends", auth: true },
  { method: "PUT", path: "/friends/engine", auth: true },
  { method: "POST", path: "/friends/requests", auth: true },
  { method: "DELETE", path: "/friends/requests/:id", auth: true },
  { method: "POST", path: "/friends/requests/:id/accept", auth: true },
  { method: "POST", path: "/friends/requests/:id/finish", auth: true },
  { method: "PUT", path: "/friends/blocks/:username", auth: true },
  { method: "DELETE", path: "/friends/blocks/:username", auth: true },
  { method: "POST", path: "/friends/asks/:id/take", auth: true },
  { method: "POST", path: "/friends/asks/:id/answer", auth: true },
  { method: "GET", path: "/friends/link", auth: true },
  { method: "PUT", path: "/friends/link", auth: true },
  { method: "GET", path: "/teams", auth: true },
  { method: "POST", path: "/teams", auth: true },
  { method: "POST", path: "/teams/preview", auth: true },
  { method: "POST", path: "/teams/join", auth: true },
  { method: "GET", path: "/teams/relay", auth: true },
  { method: "POST", path: "/teams/relay/:requestId", auth: true },
  { method: "GET", path: "/teams/away", auth: true },
  { method: "PUT", path: "/teams/away/:serverId/:teamId/:agentId", auth: true },
  { method: "DELETE", path: "/teams/away/:serverId/:teamId/:agentId", auth: true },
  { method: "POST", path: "/teams/away/:serverId/:teamId/:agentId/rpc", auth: true },
  { method: "POST", path: "/teams/away/:serverId/:teamId/:agentId/cancel", auth: true },
  { method: "GET", path: "/teams/:id", auth: true },
  { method: "PATCH", path: "/teams/:id", auth: true },
  { method: "DELETE", path: "/teams/:id", auth: true },
  { method: "GET", path: "/teams/:id/code", auth: true },
  { method: "POST", path: "/teams/:id/code", auth: true },
  { method: "POST", path: "/teams/:id/leave", auth: true },
  { method: "POST", path: "/teams/:id/members/remove", auth: true },
  { method: "DELETE", path: "/teams/:id/members/:accountId", auth: true },
  { method: "PUT", path: "/teams/:id/members/:accountId/role", auth: true },
  { method: "PUT", path: "/teams/:id/bots/:ownerAccountId/:agentId", auth: true },
  { method: "DELETE", path: "/teams/:id/bots/:ownerAccountId/:agentId", auth: true },
  { method: "POST", path: "/teams/:id/bots/:ownerAccountId/:agentId/rpc", auth: true },
  { method: "GET", path: "/presence", auth: true },
  { method: "PUT", path: "/presence", auth: true },
  { method: "GET", path: "/agents/:ownerAccountId/:agentId/groups/:groupId/controls", auth: true },
  { method: "PUT", path: "/agents/:ownerAccountId/:agentId/groups/:groupId/controls", auth: true },
  { method: "GET", path: "/agents/:ownerAccountId/:agentId/groups/:groupId/drafts", auth: true },
  { method: "POST", path: "/agents/:ownerAccountId/:agentId/groups/:groupId/drafts/:grantSeq/decision", auth: true },
  { method: "POST", path: "/groups/:id/home/handoff", auth: true },
  { method: "POST", path: "/groups/:id/home/takeover", auth: true },
  { method: "GET", path: "/person-links", auth: true },
  { method: "PUT", path: "/person-links", auth: true },
  { method: "POST", path: "/person-links/sign", auth: true },
  { method: "DELETE", path: "/person-links/:personId", auth: true },
  { method: "GET", path: "/group-links", auth: true },
  { method: "POST", path: "/group-links/attest", auth: true },
  { method: "PUT", path: "/group-links/:groupId", auth: true },
  { method: "DELETE", path: "/group-links/:groupId", auth: true },
  { method: "POST", path: "/managed-cloud/admit", auth: true },
  { method: "POST", path: "/managed-cloud/invoke", auth: true },
  { method: "POST", path: "/managed-cloud/review", auth: true },
  { method: "POST", path: "/managed-cloud/accept", auth: true },
  { method: "POST", path: "/managed-cloud/finish", auth: true },
  { method: "POST", path: "/qca-outbound/register", auth: true },
  { method: "POST", path: "/qca-outbound/claim", auth: true },
  { method: "POST", path: "/qca-outbound/review", auth: true },
  { method: "POST", path: "/qca-outbound/approve", auth: true },
  { method: "POST", path: "/qca-outbound/deny", auth: true },
  { method: "POST", path: "/qca-outbound/report", auth: true },
  { method: "POST", path: "/qca-outbound/renew", auth: true },
  { method: "POST", path: "/uploads", auth: true },
  { method: "POST", path: "/runs", auth: true },
  { method: "GET", path: "/runs/:id", auth: true },
  { method: "GET", path: "/runs/:id/events", auth: true },
  { method: "GET", path: "/runs/:id/activity", auth: true },
  { method: "GET", path: "/runs/:id/artifacts/:revisionId/content", auth: true },
  { method: "POST", path: "/runs/:id/reply", auth: true },
  { method: "POST", path: "/runs/:id/steer", auth: true },
  { method: "POST", path: "/runs/:id/approvals/:approvalId", auth: true },
  { method: "POST", path: "/runs/:id/cancel", auth: true },
  { method: "GET", path: "/conversations", auth: true },
  { method: "GET", path: "/conversations/:id/runs", auth: true },
  { method: "GET", path: "/conversations/:id/computer", auth: true },
  { method: "PUT", path: "/conversations/:id/computer", auth: true },
  { method: "GET", path: "/computers", auth: true },
  { method: "DELETE", path: "/computers/:id", auth: true },
  { method: "GET", path: "/agents/:ownerAccountId/:agentId/bundle", auth: true },
  { method: "POST", path: "/agents/:ownerAccountId/:agentId/a2a-invite", auth: true },
  { method: "GET", path: "/agents/:ownerAccountId/:agentId/a2a-inbox", auth: true },
  { method: "GET", path: "/agents/:ownerAccountId/:agentId/a2a-inbox/:taskId", auth: true },
  { method: "GET", path: "/agents/:ownerAccountId/:agentId/a2a-grants", auth: true },
  { method: "PUT", path: "/agents/:ownerAccountId/:agentId/a2a-grants/:caller", auth: true },
  { method: "POST", path: "/agents/:ownerAccountId/:agentId/public-draft", auth: true },
  { method: "GET", path: "/agents/:ownerAccountId/:agentId/exchanges", auth: true },
  { method: "POST", path: "/agents/:ownerAccountId/:agentId/dream", auth: true },
  { method: "GET", path: "/agents/:ownerAccountId/:agentId/dream-report", auth: true },
  { method: "POST", path: "/agents/:ownerAccountId/:agentId/dream-report/decisions", auth: true },
  { method: "GET", path: "/agents/:ownerAccountId/:agentId/groups/:groupId/memory", auth: true },
  { method: "PUT", path: "/agents/:ownerAccountId/:agentId/groups/:groupId/memory", auth: true },
  { method: "POST", path: "/agents/:ownerAccountId/:agentId/groups/:groupId/forget", auth: true },
  { method: "GET", path: "/agents/:ownerAccountId/:agentId/memories", auth: true },
  { method: "POST", path: "/agents/:ownerAccountId/:agentId/memories", auth: true },
  { method: "PUT", path: "/agents/:ownerAccountId/:agentId/memories/:candidateId", auth: true },
  { method: "DELETE", path: "/agents/:ownerAccountId/:agentId/memories/:candidateId", auth: true },
  { method: "POST", path: "/agents/:ownerAccountId/:agentId/memories/:candidateId/confirm", auth: true },
  { method: "PUT", path: "/agents/:ownerAccountId/:agentId/memories/:candidateId/shareable", auth: true },
  { method: "POST", path: "/a2a/preview", auth: true },
  { method: "GET", path: "/a2a-invites", auth: true },
  { method: "PATCH", path: "/a2a-invites/:tokenId", auth: true },
  { method: "DELETE", path: "/a2a-invites/:tokenId", auth: true },
  { method: "GET", path: "/a2a-inbound-policy", auth: true },
  { method: "PATCH", path: "/a2a-inbound-policy", auth: true },
  { method: "POST", path: "/bundles/preview", auth: true },
  { method: "POST", path: "/bundles/import", auth: true },
  { method: "POST", path: "/transfer/agents", auth: true },
  { method: "GET", path: "/transfer/links", auth: true },
  { method: "POST", path: "/transfer/links", auth: true },
  { method: "GET", path: "/transfer/agents/:agentId/runs", auth: true },
  { method: "GET", path: "/transfer/runs/:id/files/:index", auth: true },
  { method: "POST", path: "/transfer/runs", auth: true },
  { method: "POST", path: "/transfer/runs/missing", auth: true },
  { method: "POST", path: "/changes", auth: true },
  { method: "GET", path: "/changes", auth: true },
  { method: "GET", path: "/changes/tools", auth: true },
  { method: "GET", path: "/changes/:id", auth: true },
  { method: "POST", path: "/changes/:id", auth: true },
  { method: "POST", path: "/changes/:id/undo", auth: true },
  { method: "GET", path: "/skills", auth: true },
  { method: "GET", path: "/skills/:name", auth: true },
  { method: "GET", path: "/agents/:ownerAccountId/:agentId/skills", auth: true },
  { method: "GET", path: "/skill-source-hosts", auth: true },
  { method: "GET", path: "/mcp-servers", auth: true },
  { method: "POST", path: "/mcp-servers/:serverId/test", auth: true },
  { method: "GET", path: "/marketplace/skills", auth: true },
  { method: "POST", path: "/marketplace/skills", auth: true },
  { method: "GET", path: "/models", auth: true },
  { method: "GET", path: "/providers", auth: true },
  { method: "POST", path: "/providers/:providerId/discover", auth: true },
  /** `capabilities.providerKeyReuse`: a WebSocket to the provider's realtime (voice) endpoint, opened with the key the engine keeps. */
  { method: "GET", path: "/providers/:providerId/realtime", auth: true },
  { method: "GET", path: "/imagegen/providers", auth: true },
  { method: "GET", path: "/schedules", auth: true },
  { method: "POST", path: "/schedules", auth: true },
  { method: "GET", path: "/schedules/:id", auth: true },
  { method: "PATCH", path: "/schedules/:id", auth: true },
  { method: "DELETE", path: "/schedules/:id", auth: true },
  { method: "GET", path: "/watches", auth: true },
  { method: "POST", path: "/watches/:id/check", auth: true },
  { method: "DELETE", path: "/watches/:id", auth: true },
  { method: "POST", path: "/watches/wake/:token", auth: true },
  { method: "POST", path: "/mcp/:serverId/oauth/start", auth: true },
  { method: "GET", path: "/mcp/:serverId/oauth/status", auth: true },
] as const;

/** Closed code set: removing or renaming one needs `v2`. */
export const AGENT_API_ERRORS = [
  { code: "unauthorized", status: 401 },
  { code: "not_found", status: 404 },
  { code: "invalid_request", status: 400 },
  { code: "payload_too_large", status: 413 },
  { code: "unsupported_media_type", status: 415 },
  { code: "method_not_allowed", status: 405 },
  { code: "not_granted", status: 403 },
  { code: "idempotency_conflict", status: 409 },
  { code: "revision_conflict", status: 409 },
  { code: "confirmation_required", status: 409 },
  { code: "confirmation_mismatch", status: 409 },
  { code: "placement_elsewhere", status: 409 },
  { code: "scope_required", status: 403 },
  { code: "conversation_busy", status: 409 },
  { code: "events_expired", status: 410 },
  { code: "unavailable", status: 503 },
  { code: "internal_error", status: 500 },
] as const;
export type AgentApiErrorCode = typeof AGENT_API_ERRORS[number]["code"];
export const AGENT_API_ERROR_CODES: readonly AgentApiErrorCode[] = AGENT_API_ERRORS.map(item => item.code);

export class AgentApiError extends Error {
  constructor(readonly code: AgentApiErrorCode, message: string, readonly toolCode?: string) {
    super(message);
    this.name = "AgentApiError";
  }
  get status(): number { return AGENT_API_ERRORS.find(item => item.code === this.code)!.status; }
}

/** Error body: `{code, message}` plus, when a tool refused a Change, `details: {toolCode}` carrying the tool's own machine code (additive; the closed `code` set is unchanged). */
export const AGENT_API_ERROR_BODY = { keys: ["code", "message"], optionalKeys: ["details"], detailsKeys: ["toolCode"] } as const;
export const AGENT_API_CONTEXT_KINDS = ["selection", "file", "note"] as const;
export const AGENT_API_LIMITS = {
  /** `POST /runs` `images` (capability `runImages`): `[{name, mediaType, contentBase64}]`, the Runtime's own limits; the Agent's model must take images. */
  images: { max: 8, maxBytesEach: 8_388_608, maxBytesTotal: 20_971_520, mediaTypes: ["image/gif", "image/jpeg", "image/png", "image/webp"] },
  input: { maxChars: 64_000 },
  idempotencyKey: { maxChars: 200 },
  reply: { maxChars: 4_000 },
  context: { maxItems: 8, maxLabelChars: 200, maxTextChars: 32_000, maxTotalTextChars: 64_000 },
  /** The Runtime admits at most this many UTF-8 bytes of task input; input plus rendered context must fit. */
  renderedInputMaxBytes: 65_536,
  conversationId: { pattern: "^[A-Za-z0-9._-]{1,64}$", maxChars: 64 },
  conversationTitleMaxChars: 80,
  /** `GET /conversations` and `/conversations/:id/runs`: page size. */
  conversationPage: { default: 50, max: 200 },
  /** `GET /conversations` reads the caller's newest this-many conversation runs; older conversations are not listed. */
  conversationScanRuns: 1000,
} as const;
/**
 * Changes (revision 4, `capabilities.changes`): the host-held frozen record of one configuration write. Management-preset
 * credential only. `fields` (capability `changeFields`) lists the owner-supplied inputs a Change needs (name, host-written label, `secret`):
 * an approval supplies all of them as `fields: {name: value}` and a rejection none. A value is used once and is never stored or shown.
 * `GET /changes/tools` lists the writes an app may call as Changes, with their argument schema and the fields the owner fills in.
 */
export const AGENT_API_CHANGES = {
  origins: ["model", "app"],
  states: ["pending", "approved", "applied", "rejected", "expired", "stale", "failed"],
  tiers: ["direct", "confirm"],
  itemActions: ["set", "add", "change", "remove"],
  keys: ["changeId", "createdAt", "digest", "expiresAt", "fields", "items", "origin", "outcome", "state", "summary", "tier", "tool", "undoable", "undoneAt"],
  optionalKeys: ["failure", "placement", "runId"],
  itemKeys: ["action", "after", "before", "field", "key", "label"],
  /** A change names the Agent it targets here when it has one (absent for platform tools). */
  optionalAgentKey: "agent",
  itemOptionalKeys: ["text"],
  createFields: ["args", "tool"],
  decideFields: ["decision", "digest", "fields", "placement"],
  /** A decision may carry `placement: "here"` to create a placed Agent on this engine anyway. */
  placementOverrides: ["here"],
  fieldKeys: ["label", "name", "secret"],
  /** A field may carry `kind: "file"`: its value is the content of a credential file (multi-line text the host stores itself). */
  fieldOptionalKeys: ["kind"],
  fieldKinds: ["file"],
  /** A `kind: "file"` value is 1 to this many bytes of UTF-8 text (not `fieldValueMaxChars`). */
  fileValueMaxBytes: 65536,
  /** Each supplied value is a string of 1 to this many characters; a change declares at most `fieldsMax` fields. */
  fieldValueMaxChars: 8192,
  fieldsMax: 8,
  toolKeys: ["area", "description", "fields", "inputSchema", "name", "scope", "tier", "undo"],
  toolOptionalKeys: ["confirmFor"],
  toolTiers: ["read", "direct", "confirm"],
  toolUndo: ["confirm", "create", "inverse"],
  pendingTtlMs: 600_000,
  retentionMs: 24 * 60 * 60_000,
  page: { default: 50, max: 200 },
} as const;
/** Optional capability, advertised when the server enables a Vivarium source. */
export const AGENT_API_MARKETPLACE = {
  capability: "marketplaceSkills",
  requiresPreset: "management",
  query: ["ref", "query", "refresh"],
  maxQueryChars: 300,
  maxPackages: 250,
  searchResponseKeys: ["source", "revision", "packages", "stale"],
  searchResponseOptionalKeys: ["refreshedAt"],
  installBodyKeys: ["ref", "packageId", "revision", "enable"],
  installResponseKeys: ["installedVersion", "enabled"],
  installResponseOptionalKeys: ["bindingError"],
} as const;

/**
 * The owner's skill library (revision 4, `capabilities.librarySkills`): `GET /skills` lists what an Agent can be given. Attaching is a
 * Change (`attach_agent_skills`, confirm tier). Management-preset credential only; a row never carries a path.
 */
/**
 * The models an Agent can be given (`capabilities.models`): `GET /models` lists the caller's model catalog as `{models: [...]}`, one row
 * per model: its id (what `create_agent` / `update_agent` take as `model`), a label, and whether it is the platform default. A row may
 * also carry `reasoning` (`{levels, default?, offAllowed?}`): the thinking-effort control that model offers, so an app can offer the
 * levels the Runtime accepts (`none` = off; `offAllowed: false` whenever off is not possible). Never a provider endpoint, an upstream model name or a key. An Agent created without `model` follows the
 * default (resolved on every run). Management-preset credential only (else `scope_required`).
 *
 * `capabilities.modelExecutorState`: the response may also carry `executorCurrent: boolean` - whether the executor that runs Agents has read the
 * model configuration that is current now. A model that was just added is listed at once, but a run can use it only once this is true (the
 * executor reads models when it starts and is replaced when idle); a run admitted before that waits for the replacement (bounded) or, when
 * runs hold the executor, is refused with the retryable reason `executor_model_pending`. The field is left out where the host does not
 * supervise the executor. `models.changed` is published again when the value flips, so a client can wait on it instead of polling.
 */
export const AGENT_API_MODELS = { rowKeys: ["default", "label", "modelId"], optionalRowKeys: ["capabilities", "contextWindow", "contextWindowSource", "reasoning"], responseKeys: ["models"], optionalResponseKeys: ["executorCurrent"], max: 128 } as const;
export const AGENT_API_PROVIDERS = {
  responseKeys: ["defaultModel", "providers", "revision"],
  rowKeys: ["apiFormat", "apiKeyConfigured", "baseUrl", "label", "models", "providerId", "sharedModels"],
  discoverStatuses: ["listed", "auth_required", "unreachable"],
} as const;
export const AGENT_API_SCHEDULES = {
  query: ["agentId"],
  createFields: ["agent", "idempotencyKey", "message", "schedule"],
  patchFields: ["enabled", "expectedRevision", "message", "schedule"],
  deleteQuery: ["agentId", "expectedRevision"],
  rowKeys: ["agentId", "destination", "enabled", "lastDeliveryOutcome", "nextRunAt", "ownerAccountId", "revision", "scheduleId", "summary"],
  optionalRowKeys: ["title"],
  destinationKinds: ["agent_thread", "conversation", "task_page"],
} as const;
export const AGENT_API_WATCHES = {
  query: ["agentId", "status"],
  modes: ["agent_check", "event", "mcp_task", "mcp_tool"],
  statuses: ["active", "cancelled", "completed", "expired", "failed", "triggered"],
  rowKeys: ["agentId", "checksRun", "conversationId", "createdAt", "destination", "expiresAt", "lastError", "lastProbeAt", "lastProbeSummary", "maxChecks", "mode", "nextCheckAt", "ownerAccountId", "status", "title", "triggeredRequestId", "updatedAt", "watchId"],
} as const;
export const AGENT_API_LIBRARY_SKILLS = { rowKeys: ["description", "level", "name"], levels: ["read", "write", "high"] } as const;
/**
 * Run activity (`capabilities.activity`): `GET /runs/:id/activity?after=&limit=` answers what the run did, for the person who owns it:
 * the model's thinking, its tool calls with their outcome, and the calls the run made to other Agents. A projection of the owner's
 * step trace and collaboration record; management-preset credential only (else `scope_required`), the caller's own run only.
 * `after` / `nextAfter` page the items (a cursor over the trace, not an item count); `agentCalls` is always the whole current list.
 */
export const AGENT_API_ACTIVITY = {
  query: ["after", "limit"],
  responseKeys: ["agentCalls", "hasMore", "items", "nextAfter"],
  itemKinds: ["notice", "thinking", "tool"],
  itemKeys: ["at", "kind", "seq"],
  thinkingKeys: ["text"],
  toolKeys: ["name", "phase"],
  toolOptionalKeys: ["callId", "errorCode", "input", "output", "summary"],
  toolPhases: ["called", "completed", "failed", "cancelled", "waiting_approval"],
  noticeKeys: ["code"],
  noticeCodes: ["model_failover", "model_retry"],
  agentCallKeys: ["agent", "callId", "childRunId", "createdAt", "detached", "question", "reason", "remote", "request", "result", "state", "updatedAt"],
  agentCallAgentKeys: ["agentId", "name", "ownerAccountId"],
  agentCallStates: ["submitted", "running", "input_required", "auth_required", "completed", "failed", "cancelled", "unknown"],
  agentCallsMax: 64,
  page: { default: 200, max: 500 },
  textMaxChars: 4_000,
  previewMaxChars: 2_000,
  summaryMaxChars: 300,
  nameMaxChars: 128,
} as const;
/**
 * Direct replies (`capabilities.peerReplies`, SDK 1.4.28): when the user asks an Agent to ask or talk to another Agent, the other Agent's answer is shown as its own message in
 * the conversation turn (the calling Agent does not repeat it). A run view (and every `GET /conversations/:id/runs` entry's `run`) then carries `peerReplies`, oldest first, in
 * publication order, and the run's event stream carries one `peer.reply` event per reply the moment it is published. A reply is visible exactly to whoever can read the run; the
 * callee's own run id is never part of it. A turn that showed a reply and wrote nothing of its own ends with `outcomeKind: "silent"` and no `resultText`.
 */
export const AGENT_API_PEER_REPLIES = {
  eventKind: "peer.reply",
  eventKeys: ["agent", "at", "callId", "kind", "remote", "text"],
  replyKeys: ["agent", "at", "callId", "remote", "text"],
  agentKeys: ["agentId", "name", "ownerAccountId"],
} as const;

/**
 * Account events (`capabilities.accountEvents`): `GET /events?after=` (or `Last-Event-ID`) is one SSE stream of what changed for the caller's
 * account, so an app re-reads a list when told to instead of on a timer. Events carry ids and revisions, never content. Frames:
 * `ready {seq}` first on every stream; `agent.changed {ownerAccountId, agentId, revision|null}`, `models.changed {}`, `change.pending {changeId}`,
 * `change.settled {changeId, state}`, `conversation.run_started {conversationId, ownerAccountId, agentId, runId, origin: "wake"}` (`capabilities.conversationWake`: finished background work woke the conversation's Agent and a turn began without the client starting it: attach to `runId`; management preset only), `group.changed {groupId}` (a group was created, renamed, re-routed, its members changed or it ended: re-read it) and
 * `group.activity {groupId, groupSeq}` (an event was logged in a group; `groupSeq` is the group's own sequence, `seq` stays the account cursor), each with `seq` (the SSE id) and `at`. Resume replays what the per-account ring still holds (newest
 * `ringMax` events within `ringMs`); an older, future or previous-process cursor gets one `reset {seq}`: re-read everything, continue from `seq`.
 * Any key may open it; `agent.changed` mirrors `GET /agents` (any key), the other types mirror management-only endpoints and are not sent to a
 * usage key. `: keepalive` comments every `keepaliveMs`. A reader that falls behind is closed and resumes by cursor.
 */
export const AGENT_API_ACCOUNT_EVENTS = {
  path: "/events",
  eventTypes: ["a2a.approval", "a2a.inbound", "agent.changed", "change.pending", "change.settled", "contact.changed", "conversation.run_started", "dream.report", "friend.asked", "friend.changed", "group.activity", "group.changed", "models.changed", "pin.changed", "team.changed", "twin.draft", "watch.changed", "watch.triggered"],
  controlTypes: ["ready", "reset"],
  managementOnly: ["a2a.approval", "a2a.inbound", "change.pending", "change.settled", "contact.changed", "conversation.run_started", "dream.report", "friend.asked", "friend.changed", "group.activity", "group.changed", "models.changed", "pin.changed", "team.changed", "twin.draft", "watch.changed", "watch.triggered"],
  keys: { "a2a.approval": ["approvals", "ownerAccountId", "taskId"], "a2a.inbound": ["agentId", "ownerAccountId", "state", "taskId"], "agent.changed": ["agentId", "ownerAccountId", "revision"], "change.pending": ["changeId"], "change.settled": ["changeId", "state"], "contact.changed": ["contactId"], "conversation.run_started": ["agentId", "conversationId", "origin", "ownerAccountId", "runId"], "dream.report": ["agentId", "ownerAccountId", "reportId"], "friend.asked": ["askId"], "friend.changed": [], "group.activity": ["groupId", "groupSeq"], "group.changed": ["groupId"], "models.changed": [], "pin.changed": ["groupId"], "team.changed": ["teamId"], "twin.draft": ["draftId", "status"], "watch.changed": ["status", "watchId"], "watch.triggered": ["agentId", "conversationId", "ownerAccountId", "status", "title", "watchId"] },
  frameKeys: ["at", "seq", "type"],
  settledStates: ["applied", "approved", "expired", "failed", "rejected", "stale"],
  resume: ["Last-Event-ID", "after"],
  ringMax: 1_000,
  ringMs: 600_000,
  keepaliveMs: 20_000,
  subscribersMax: 32,
} as const;
/**
 * Group chat (`capabilities.groups`, G1 of design 2026-11-25-group-chat.md: one engine, one person; members are that owner and their Agents).
 * Owner door, management-preset credential only. A group is a totally ordered log of events (`seq` per group, 1, 2, 3 ...); a group view is a
 * fold of it. `GET /groups/:id/events?after=` (or `Last-Event-ID`; omitted: from the start) is SSE: `ready {groupId, seq}` (no id), then every logged
 * event after the cursor (`id:` = seq, `event:` = type, data = the event), then live; live-only frames (`liveFrameTypes`) have no id and are never
 * replayed. A cursor ahead of the log is refused (`not_found`, `details.toolCode: cursor_ahead`). Posting is idempotent on the client-chosen `eventId`.
 * Refusals use the closed error set; the group's own reason is `details.toolCode` (`reasons`). Only an Agent's owner may add it
 * (`not_owner`); a Qoder Cloud Agent (QCA) its owner connected, and (`capabilities.groupA2aMembers`) an Agent its owner imported over A2A, may be added by that owner like a local one. Types and fields marked reserved belong to later phases: ignore what you do not know.
 */
export const AGENT_API_GROUPS = {
  path: "/groups",
  eventTypes: ["engine.advertised", "file.removed", "floor.stopped", "group.created", "group.deleted", "home.moved", "home.term", "invitation.revoked", "member.declined", "member.invited", "member.joined", "member.left", "member.removed", "message.deleted", "message.edited", "message.expired", "message.posted", "pin.added", "pin.proposed", "pin.rejected", "pin.removed", "role.changed", "settings.changed", "tail.resolved", "turn.ended", "turn.granted", "turn.waiting"],
  /** Named by the design, not produced by this version. */
  reservedEventTypes: ["reaction.set"],
  liveFrameTypes: ["link.closed", "message.delta", "presence.changed", "term.changed", "turn.typing"],
  controlFrameTypes: ["ready"],
  eventKeys: ["at", "author", "body", "eventId", "groupId", "seq", "type"],
  /** Reserved: the author's engine signature (G5). Absent on every event of this version. */
  eventOptionalKeys: ["sig"],
  routingPolicies: ["facilitator", "mention_only", "open", "single"],
  /** `routing.unbounded` (only with `open`, `capabilities.groupOpenRouting`): the chain caps do not apply to the turns of an open chain. */
  /** `@all` (`capabilities.groupOpenRouting`): in a PERSON's message these words (ASCII ones in any case) address every member Agent; an Agent's do not. A member whose handle is one of them keeps it (the word then means only that member). */
  everyoneTokens: ["all", "everyone", "所有人", "全体成员"],
  routingOptionalKeys: ["facilitator", "unbounded"],
  /** `turn.waiting.body.kind`: what the Agent's owner is asked for. The decision goes through the ordinary run routes (`POST /runs/:id/approvals/:approvalId`, `POST /runs/:id/reply`), with the run id of `GET /groups/:id` `waiting[]`. */
  waitKinds: ["approval", "draft", "input"],
  turnOutcomes: ["cancelled", "failed", "replied", "silent", "unavailable"],
  grantReasons: ["mention", "relay", "routing.facilitator", "routing.open", "routing.single"],
  roles: ["admin", "member"],
  memberKinds: ["agent", "human"],
  settingsKeys: ["chain", "files", "history", "home", "memory", "retention", "takeover", "waiting"],
  /** `settings.waiting`: how long a turn that needs its Agent's owner waits (seconds) before it ends `failed` / `owner_timeout`. */
  waitingSettingsKeys: ["ownerTimeoutSeconds"],
  ownerTimeoutSeconds: { min: 60, max: 86_400, default: 1_800 },
  /** One entry of the view's `waiting`: a turn parked for its owner. Owner-scoped (never in the log): `runId` is the run to decide through the run routes. */
  waitingKeys: ["agent", "grantSeq", "kind", "runId", "sinceSeq"],
  /** `draft`: on a `kind: "draft"` wait, the held reply the owner decides on (`POST /agents/:o/:a/groups/:g/drafts/:grantSeq/decision`). */
  waitingOptionalKeys: ["draft"],
  createFields: ["agents", "home", "name", "routing"],
  patchFields: ["name", "routing", "settings"],
  postFields: ["attachments", "eventId", "mentions", "replyTo", "text"],
  summaryKeys: ["agentCount", "createdAt", "groupId", "headSeq", "isHome", "lastActivityAt", "lastMessage", "memberCount", "name", "readSeq", "routing", "unread"],
  viewKeys: ["activeTurns", "agentCount", "createdAt", "creator", "fileUsage", "files", "floor", "groupId", "headSeq", "home", "invitations", "isHome", "lastActivityAt", "lastMessage", "memberCount", "members", "multiPerson", "myRole", "name", "pending", "pinProposals", "pins", "presence", "readSeq", "routing", "settings", "takeover", "term", "unread", "waiting"],
  /**
   * Pins (G3, capability `groupMemory`): the room's agreed facts. An Agent proposes one in a group run (`pin.proposed {pinId, text, proposer, sources}`; `pinId` is the proposal's eventId);
   * nothing is pinned until a human member decides through `POST /groups/:id/pins/:pinId/decision {decision: "confirm" | "reject"}`, which logs `pin.added {pinId, text, confirmedBy}` or
   * `pin.rejected {pinId, rejectedBy}`; `DELETE /groups/:id/pins/:pinId` logs `pin.removed {pinId, removedBy}`. Pins are part of the replicated, signed log (a decision made on a member engine
   * is a proposal to the home, like a post), are listed on `GET /groups/:id` (`pins`, at most `pinsMax`; `pinProposals`, at most `proposalsMax`) and are injected into every member Agent's group run.
   */
  pinKeys: ["addedSeq", "confirmedBy", "pinId", "text"],
  pinProposalKeys: ["pinId", "proposedSeq", "proposer", "sources", "text"],
  pinLimits: { textMaxChars: 1_000, pinsMax: 100, proposalsMax: 20, sourcesMax: 20 },
  pinDecisions: ["confirm", "reject"],
  /** The answer of the decision and removal routes: `state` is `added`, `rejected`, `removed`, or `pending` (this engine is not the home and has not heard back yet). */
  pinStates: ["added", "pending", "rejected", "removed"],
  memberKeys: ["displayName", "handle", "joinedSeq", "own", "ref", "role", "via"],
  /** Present on a member only when it is not an ordinary Agent: `agentKind: "qca"` marks a Qoder Cloud Agent its owner connected (its turns run in Qoder's cloud, called through the owner's Flybots); `agentKind: "a2a"` (`capabilities.groupA2aMembers`) marks an external Agent its owner imported over A2A (called by the owner's engine with the owner's key; the room's transcript window goes to its provider). Absent means a local Agent or a person. */
  memberOptionalKeys: ["agentKind"],
  agentKinds: ["local", "qca", "a2a"],
  /** `turn.ended.body` always carries these; `reason` (a machine code), `detail` (the reason in words for a person, the turn of a Qoder Cloud Agent or an imported A2A Agent only, at most `turnDetailMaxChars`) and `messageSeq` only when they apply. */
  turnEndedKeys: ["agent", "chainId", "grantSeq", "outcome", "triggerSeq"],
  turnEndedOptionalKeys: ["detail", "messageSeq", "reason"],
  turnDetailMaxChars: 300,
  /** The `details.toolCode` values a group route can carry. */
  reasons: ["a2a_card_missing","a2a_unsupported","account_conflict","agent_disabled","agent_not_found","already_delivered","already_home","already_member","already_removed","attachment_mismatch","attachment_not_found","attestation_expired","bad_attestation","bad_home_answer","bad_signature","blob_expired","blob_missing","blob_not_found","blob_quota_exceeded","blob_removed","blob_unavailable","blobs_unavailable","body_too_large","cannot_serve_all","choose_agents","chunk_too_large","consent_mismatch","cursor_ahead","diverged","draft_decided","draft_not_found","draft_rejected","duplicate_attachment","engine_key_conflict","engine_key_mismatch","engine_mismatch","engine_not_listed","engine_not_member","engine_offline","event_id_reused","facilitator_not_member","facilitator_required","facilitator_unexpected","file_too_large","grant_closed","group_limit","group_not_found","group_quota_exceeded","handle_taken","hash_mismatch","home_is_self","home_key_mismatch","home_moved","home_reachable","home_unreachable","home_unsupported","in_flight","invalid_agents","invalid_attachment_name","invalid_attachments","invalid_attestation","invalid_author","invalid_body","invalid_chain","invalid_code","invalid_consent","invalid_controls","invalid_cursor","invalid_decision","invalid_engine","invalid_event_id","invalid_expiry","invalid_files","invalid_group_id","invalid_handle","invalid_history","invalid_join","invalid_json","invalid_lease","invalid_link","invalid_memory","invalid_mentions","invalid_name","invalid_note","invalid_person_link","invalid_pin_id","invalid_presence","invalid_previous","invalid_proposals","invalid_range","invalid_retention","invalid_role","invalid_seq","invalid_signatures","invalid_sources","invalid_takeover","invalid_target","invalid_term","invalid_text","invalid_thumb","invalid_waiting","invitation_declined","invitation_exists","invitation_expired","invitation_invalid","invitation_limit","invitation_locked","invitation_not_found","invitation_not_open","invitation_revoked","invitation_unknown","invitation_used","is_home","key_mismatch","last_admin","lease_live","length_required","link_not_found","member_limit","member_not_found","method_not_allowed","no_engine_identity","no_link","no_link_listener","no_origin","no_public_origin","not_a_claim","not_admin","not_agent","not_authorized","not_eligible","not_home","not_log_head","not_member","not_member_engine","not_own_account","not_owner","not_permitted","not_poster","not_self","not_system","offset_mismatch","open_needs_agent","pending_not_found","person_link_bad_signature","person_link_malformed","person_link_unsigned_engine","pin_exists","pin_limit","pin_not_found","pin_proposals_limit","pin_refused","pin_required","pin_text_changed","private_address","qca_unsupported","range_overruns_total","rate_limited","repeated_request","replica_behind","reply_missing","retention_off","same_engine","single_needs_one_agent","stale_request","takeover_manual","takeover_needs_two_engines","takeover_no_candidate","takeover_unadvertised","target_not_member","text_too_long","thumb_invalid","thumb_too_large","token_refused","too_many_attachments","type_not_proposable","unbounded_needs_open","unknown_engine","unknown_mention","unknown_reply_target","unsigned","use_invitation","use_leave"],
  /** Reasons a `turn.ended` carries (`unavailable` and `failed` outcomes). `waiting_for_approval` and `waiting_for_input` were given by engines before SDK 1.4.18 (the turn was cancelled); this engine parks the turn instead (`turn.waiting`) and never gives them. */
  turnReasons: ["account_not_connected", "agent_unavailable", "budget_used_up", "chain_agent_runs", "chain_runs", "conversation_busy", "draft_rejected", "engine_offline", "members_changed", "muted", "owner_offline", "executor_unavailable", "not_member", "owner_timeout", "poll_failed", "qca_egress_denied", "qca_failed", "qca_needs_input", "qca_offline", "qca_start_failed", "qca_timeout", "qca_unknown_outcome", "removed", "replica_behind", "run_failed", "start_failed", "timeout", "waiting_for_approval", "waiting_for_input", "stopped"],
  limits: { nameMaxChars: 120, messageMaxChars: 16_000, membersMax: 32, agentsPerRequestMax: 16, mentionsMax: 16, groupsPerAccountMax: 200, eventIdPattern: "^[A-Za-z0-9._-]{8,64}$", chainRunsMax: 12, chainRunsPerAgentMax: 3 },
  /** An Agent's turns run in this Agent API conversation (a conversation belongs to one Agent, so the id ends with a digest of it). */
  conversationPattern: "^group\\.[A-Za-z0-9_-]{26}\\.[0-9a-f]{8}$",
  keepaliveMs: 20_000,
  backlogMax: 256,
  subscribersMax: 16,
} as const;
/**
 * Files and images in a group (`capabilities.groupFiles`, G4 of design 2026-11-25-group-chat.md). A message may carry up to `perMessageMax` attachments, part of the signed
 * `message.posted` body: `{sha256, name, mediaType, size, kind, width?, height?, thumb?, private?}`. `mediaType`, `size`, `kind`, `width` and `height` are the ENGINE's reading of
 * the uploaded bytes (magic numbers, the image header, text detection): never the name's, never the client's; SVG and HTML are `text/plain`, never images. `name` is sanitised (no
 * path separators, control or bidirectional-override characters, at most `nameMaxChars`). `thumb` is an optional client-made WebP (base64, at most `thumbMaxBytes` decoded, at most
 * `thumbMaxSide` pixels a side) carried inline; the engine makes none. `private: true` keeps every note that rests on the message out of an Agent's long-term memory.
 *
 * Sequence (the client's): hash the file; `PUT /groups/:id/blobs/:sha256` to the engine the person is on (whole, or in ranges with `Content-Range: bytes <start>-<end>/<total>`, at most
 * `chunkMaxBytes` a request; `HEAD` answers 202 with `X-Blob-Received` for a partial upload, 200 for a held blob, 404 for none, 410 for a removed or expired one; a wrong start is 409
 * `offset_mismatch` with `details.received`; the blob exists only when its SHA-256 is its name); `POST /groups/:id/messages {eventId, text, attachments: [{sha256, name, thumb?, private?}]}`
 * (text may be empty when there are attachments; `blob_missing` when this engine does not hold one). A member engine uploads the blobs to the group's home itself before the home logs
 * the post. A replica holds metadata and thumbnails from the event and fetches the bytes from the home on the first `GET` through its own Agent API, then keeps them. `GET` serves one
 * range (`206`, `416`) as the sniffed type with `Content-Disposition: attachment` and `nosniff`. `DELETE /groups/:id/messages/:messageSeq/attachments/:sha256` logs `file.removed
 * {sha256, messageSeq}` (the poster, the owner of the Agent that posted it, or an admin); every replica deletes the blob when it folds the event; the message keeps its place.
 * Limits are group settings (`settings.files`, bounded): a file over `maxFileBytes` is 413 `file_too_large`, a group over `quotaBytes` is 413 `group_quota_exceeded`, both with the numbers in
 * `details` and the message; retention (`forever | 90d | 30d`) expires blobs (410 `blob_expired`). `GET /groups/:id` shows `files` (the limits) and `fileUsage {usedBytes, blobs}`.
 * A blob is never served or accepted for a group the caller is not a member of (`group_not_found`). An Agent's turn is given the window's images as vision input when its model
 * takes images, the other files in its inbound files, and a line per attachment; see `docs/group-files-client-wiring.md`.
 */
export const AGENT_API_GROUP_FILES = {
  capability: "groupFiles",
  attachmentKeys: ["kind", "mediaType", "name", "sha256", "size"],
  attachmentOptionalKeys: ["height", "private", "thumb", "width"],
  postAttachmentKeys: ["name", "sha256"],
  postAttachmentOptionalKeys: ["private", "thumb"],
  perMessageMax: 10,
  nameMaxChars: 255,
  thumbMaxBytes: 49_152,
  thumbMaxSide: 1_024,
  kinds: ["file", "image"],
  imageTypes: ["image/gif", "image/jpeg", "image/png", "image/webp"],
  mediaTypes: ["application/octet-stream", "application/pdf", "application/zip", "image/gif", "image/jpeg", "image/png", "image/webp", "text/plain"],
  /** `GET .../blobs/:sha256/meta` `state`: `held` (served now), `remote` (only the event is known here; the first GET fetches it), `partial` (an upload in progress; `received`), `removed`, `expired`. */
  blobStates: ["expired", "held", "partial", "remote", "removed"],
  metaKeys: ["sha256", "state"],
  metaOptionalKeys: ["height", "kind", "mediaType", "received", "size", "width"],
  chunkMaxBytes: 8_388_608,
  uploadHeaders: { range: "Content-Range", received: "X-Blob-Received", state: "X-Blob-State" },
  settings: { maxFileBytes: { min: 65_536, max: 104_857_600, default: 26_214_400 }, quotaBytes: { min: 1_048_576, max: 10_737_418_240, default: 1_073_741_824 }, retentions: ["30d", "90d", "forever"], defaultRetention: "forever" },
  settingsKeys: ["maxFileBytes", "quotaBytes", "retention"],
  fileUsageKeys: ["blobs", "usedBytes"],
  removedEvent: { type: "file.removed", keys: ["messageSeq", "sha256"], eventId: "rmfile-<messageSeq>-<first 16 hex of sha256>" },
  removeResultKeys: ["eventId", "replayed", "state"],
  removeStates: ["pending", "removed"],
  /** What a run is given of the attachments in its transcript window, and its limits (taken newest first; what is left out is said in the transcript). */
  run: { images: 8, imageBytes: 8_388_608, imagesTotalBytes: 20_971_520, files: 8, fileBytes: 524_288, filesTotalBytes: 2_097_152, fetchWaitMs: 20_000 },
  /**
   * An Agent shares a file of its own with `agent_self.group_share {path | artifact_id, name?, idempotency_key}` (group runs only). `path` must be inside the Agent's own working
   * directories (links that lead out are refused); the group's per-file limit and quota apply. The bytes are held aside, then the Agent's OWNER is asked through the run's ordinary
   * approval (`mcpApprovals`: `serverId` `voxloom-group`, `tool` `share_file`, `level` `high`; standing approvals never apply): the turn is `waiting` (`kind: "approval"`) until the
   * decision. Approved: the file is attached to the Agent's reply message of that turn; declined or expired: nothing of it reaches the room. The tool answers `shared`, `declined`
   * or `expired`, or one of the refusals in `agentShare.refusals`.
   */
  agentShare: { tool: "agent_self.group_share", approval: { serverId: "voxloom-group", tool: "share_file", level: "high", reason: "external_send" }, answers: ["declined", "duplicate", "expired", "shared"],
    refusals: ["self_share_not_found", "self_share_not_group", "self_share_source_denied", "self_share_too_large", "self_share_unavailable"] },
  retentionSweepEveryMs: 3_600_000,
  orphanGraceMs: 86_400_000,
} as const;

/**
 * Group memory (`capabilities.groupMemory`, G3 of design 2026-11-25-group-chat.md): what an Agent learns in a group stays in that group (its notebook, L1)
 * and reaches the Agent's long-term memory only through the nightly Dream and the owner's decision. Owner door, management preset, the caller's own Agents.
 * `GET /agents/:owner/:agent/dream-report` is the Dream report (the existing `dream_report` shape plus `groups`: per-group sections with candidates, each with its kind,
 * a provenance summary, the gates it passed and its decision `state`, what the night held back by reason (counts, no text) and what it skipped and why); the account
 * event `dream.report {ownerAccountId, agentId, reportId}` says a new one exists. `POST .../dream-report/decisions` decides candidates (`approve`: the Agent remembers it,
 * confirmed, with its origin group and provenance; `reject`: it stays in the group's notebook). `.../groups/:groupId/memory` reads and sets the owner's per-group
 * `promote` (ask | auto | never) and `onLeave` (purge | archive_30d); `.../groups/:groupId/forget` erases what the Agent learnt in a group (and with `alsoPromoted` the entries
 * whose origin is exactly that group); `.../memories/:candidateId/shareable` says which groups' runs may read an entry of the Agent's own memory. The group's own setting
 * `settings.memory` (may_be_learnt | stays_here) is set with `PATCH /groups/:id`.
 */
export const AGENT_API_GROUP_MEMORY = {
  capability: "groupMemory",
  groupMemorySettings: ["may_be_learnt", "stays_here"],
  promoteSettings: ["ask", "auto", "never"],
  onLeaveSettings: ["archive_30d", "purge"],
  shareableValues: ["group:<groupId>", "groups", null],
  candidateKinds: ["owner_preference", "person_at_work", "project_fact", "room_logistics", "skill", "world_fact"],
  candidateStates: ["confirmed", "held", "probation", "proposed", "rejected"],
  gates: ["confidentiality", "corroboration", "generality", "other_people", "policy", "source_trust"],
  decisions: ["approve", "reject"],
  decideFields: ["decisions", "groupId", "groupPolicy", "reportId"],
  decisionResultKeys: ["candidateId", "decision", "ok"],
  decisionResultOptionalKeys: ["entryId", "error", "state"],
  reportGroupKeys: ["createdAt", "day", "reportId", "sections", "skipped"],
  sectionKeys: ["candidates", "consolidated", "groupId", "groupMemory", "groupName", "held", "promote"],
  candidateKeys: ["auto", "candidateId", "entryId", "gates", "kind", "partition", "provenance", "state", "text"],
  skippedReasons: ["budget", "group_cap", "group_gone", "no_new_notes"],
  /** Per night and Agent: at most `maxGroups` groups are looked at (most recently active first); a pass judges at most `maxCandidates` notes within `maxInputChars`. */
  caps: { maxGroups: 5, maxCandidates: 20, maxInputChars: 12_000, archiveDays: 30, probationReads: 2 },
  originPrefix: "group:",
  entryOrigin: "group:<groupId>",
} as const;

/**
 * Group links (`capabilities.groupLinks`, G2): one person across several engines. `GET /meta` names this engine (`engine: {id, publicKey, fingerprint, link?}`).
 * The client that holds the owner key of every engine wires them: a person link (each engine signs the statement for its own account), then
 * members that live on another engine (each vouched for by a signed attestation of that engine), then, for each member engine, the home's address and
 * the bearer token the home minted (`links[]` of the add-member answer, returned once) stored on that engine. After that the engines talk to each other
 * over `linkPath` (engine to engine, bearer token scoped to one group, TLS certificate pinned): the home sequences, every member engine keeps a full
 * copy, its own people's posts wait in an outbox while the home is away, and its Agents run on its own model. See docs/group-links-client-wiring.md.
 */
export const AGENT_API_GROUP_LINKS = {
  capability: "groupLinks",
  personLinkKeys: ["accounts", "personId"],
  personLinkAccountKeys: ["accountId", "engineId"],
  personLinkSignatureKeys: ["engineId", "publicKey", "signature"],
  signedPersonLinkKeys: ["link", "signatures"],
  personLinkAccountsMax: 8,
  attestationKeys: ["body", "publicKey", "signature"],
  attestationBodyKeys: ["agentId", "engineId", "expiresAt", "issuedAt", "kind", "name", "ownerAccountId"],
  attestationKinds: ["local", "qca", "a2a"],
  attestationTtlMs: 600_000,
  /** `POST /groups/:id/members` also takes `remote: [attestation]`; the answer then carries `links` for each member engine that had no token. */
  addMembersFields: ["agents", "remote"],
  linkGrantKeys: ["engineId", "expiresAt", "home", "token"],
  homeAddressKeys: ["engineId", "origin", "publicKey"],
  homeAddressOptionalKeys: ["certPin"],
  putLinkFields: ["home", "token"],
  /** SDK 1.4.23: the link is authenticated by this engine's identity; `token` is optional. */
  putLinkOptionalFields: ["token"],
  linkTokenTtlMs: 30 * 24 * 60 * 60_000,
  linkStates: ["connecting", "linked", "not_linked", "refused", "self", "unreachable"],
  homeKeys: ["engineId", "isSelf", "reachable", "since", "state"],
  homeOptionalKeys: ["problems", "reason", "termSince"],
  pendingKeys: ["at", "eventId", "text"],
  presenceKeys: ["engines", "owners", "source"],
  presenceEngineKeys: ["engineId", "since", "state"],
  presenceStates: ["connected", "offline", "unknown"],
  linkInfoKeys: ["groupId", "headSeq", "home", "pending"],
  /** The engine-to-engine protocol on the SSH A2A listener. */
  linkPath: "/api/group-link/v1",
  linkRoutes: [
    { method: "POST", path: "/groups/:id/join" },
    { method: "GET", path: "/groups/:id/events" },
    { method: "POST", path: "/groups/:id/proposals" },
    { method: "POST", path: "/groups/:id/heartbeat" },
    { method: "POST", path: "/groups/:id/live" },
    { method: "HEAD", path: "/groups/:id/blobs/:sha256" },
    { method: "GET", path: "/groups/:id/blobs/:sha256" },
    { method: "PUT", path: "/groups/:id/blobs/:sha256" },
  ],
  proposalTypes: ["file.removed", "message.posted", "pin.added", "pin.proposed", "pin.rejected", "pin.removed", "turn.ended", "turn.waiting"],
  proposalStatuses: ["logged", "rejected", "replayed"],
  heartbeatMs: 20_000,
  offlineAfterMs: 60_000,
  /** A post accepted by an engine that is not the home answers 202 with `event.seq` 0 and `pending`. */
  pendingPostStatus: 202,
  /** The `details.toolCode` of a management change sent to an engine that is not the home (`placement_elsewhere`). */
  notHomeReason: "not_home",
} as const;
/**
 * Groups with other people (`capabilities.groupInvitations`, G5 of design 2026-11-25-group-chat.md). An admin's client asks the HOME for an invitation and
 * gets ONE copyable code; the invitee pastes it into THEIR client, which asks THEIR engine to preview it (the home answers over its public A2A listener,
 * pinned TLS, to whoever holds the one-time secret), then to accept (with the Agents that join, attested) or decline. Roles, leaving, removal, the owner's
 * controls for their own Agent, and presence ride the same capability. See docs/group-people-client-wiring.md.
 */
/**
 * Rooms that outlive one machine (`capabilities.groupTakeover`, G6; docs/group-home-takeover.md). The home of a group has a term; a member engine may take the next term
 * when the home has been silent for the group's lease (`settings.takeover`), and an old home steps down and hands over its tail. Link calls are signed by the member
 * engine's identity, not by a home-minted token.
 */
export const AGENT_API_GROUP_TAKEOVER = {
  capability: "groupTakeover",
  modes: ["automatic", "manual"],
  defaultMode: "manual",
  lease: { min: 60, max: 86_400, default: 300 },
  settingsTakeoverKeys: ["eligible", "leaseSeconds", "mode"],
  retentions: ["30d", "90d", "forever"],
  viewKeys: ["takeover", "term"],
  takeoverViewKeys: ["eligible", "lastChange", "leaseSeconds", "mode"],
  lastChangeKeys: ["at", "dropped", "from", "reason", "resequenced", "term", "to"],
  lastChangeReasons: ["forced", "handoff", "lease_expired"],
  homeTermBodyKeys: ["basedOn", "home", "lease", "previous", "reason", "term"],
  tailResolvedBodyKeys: ["dropped", "droppedCount", "from", "resequenced", "term"],
  messageExpiredBodyKeys: ["cutoff", "retention", "upToSeq"],
  engineLinkScopes: ["person", "public"],
  linkAuth: { scheme: "VoxEngine", version: "v1", windowMs: 300_000 },
  linkRoutes: ["GET /groups/:id/term", "POST /groups/:id/claim-notice", "POST /groups/:id/tail"],
  claimOutcomes: ["followed", "refused", "stale", "stepped_down"],
  tailDropReasons: ["blob_missing", "grant_closed", "invalid_text", "not_member", "type_not_proposable"],
} as const;
export const AGENT_API_GROUP_PEOPLE = {
  capability: "groupInvitations",
  codePrefix: "vxgi1_",
  invitationLimits: { defaultDays: 7, maxDays: 30, noteMaxChars: 280, openMax: 20, failuresMax: 10 },
  createInvitationFields: ["expiresInDays", "note"],
  createdInvitationKeys: ["code", "expiresAt", "invitationId"],
  invitationViewKeys: ["createdSeq", "expired", "expiresAt", "invitationId", "invitedBy", "state"],
  invitationViewOptionalKeys: ["note"],
  invitationStates: ["declined", "open", "revoked", "used"],
  previewFields: ["allowPrivate", "code"],
  declineFields: ["allowPrivate", "code"],
  acceptFields: ["agents", "allowPrivate", "asHumanOnly", "code"],
  cardKeys: ["address", "alreadyMember", "group", "home", "invitation", "invitedBy", "people", "standing", "expiresAt", "you"],
  cardOptionalKeys: ["note"],
  cardGroupKeys: ["agentCount", "chain", "files", "groupId", "history", "memory", "name", "peopleCount", "routing"],
  cardPersonKeys: ["agents", "displayName", "engineFingerprint", "handle", "role"],
  cardAgentKeys: ["handle", "kind", "name"],
  joinedKeys: ["groupId", "history", "home", "joinSeq"],
  histories: ["all", "from_join"],
  /** The distinct reasons a code is refused with (`details.toolCode`). */
  invitationReasons: ["invalid_code", "invitation_declined", "invitation_expired", "invitation_invalid", "invitation_locked", "invitation_revoked", "invitation_used", "no_public_origin"],
  linkClosedReasons: ["group_deleted", "left", "removed"],
  roleFields: ["role"],
  myAgentsFields: ["agents"],
  removedKeys: ["accountId", "agents", "displayName", "historyRecalled", "note", "replicatedThrough"],
  /** Owner controls on the Agent's own engine (never in the log). `dailyRuns`/`dailyRunsFromOthers`: null is no limit. */
  controlsKeys: ["dailyRuns", "dailyRunsFromOthers", "files", "muted", "reply"],
  controlsViewKeys: ["controls", "defaults", "usedToday"],
  replyModes: ["ask_me", "automatic"],
  fileModes: ["all", "images_only", "none"],
  controlDefaults: { single: { reply: "automatic", muted: false, dailyRuns: null, dailyRunsFromOthers: null, files: "all" }, multi: { reply: "automatic", muted: false, dailyRuns: 100, dailyRunsFromOthers: 40, files: "images_only" } },
  draftKeys: ["createdAt", "grantSeq", "text"],
  draftDecisions: ["approve", "reject"],
  /** The owner's client reports `online` or `away` with a time to live (default 60 s, 5 to 300): when it lapses the owner is `offline`. `appearOffline` is kept across restarts. */
  presenceFields: ["appearOffline", "state", "ttlSeconds"],
  presenceViewKeys: ["appearOffline", "expiresAt", "reported", "state"],
  presenceStates: ["away", "offline", "online", "unknown"],
  presenceTtlSeconds: { default: 60, min: 5, max: 300 },
  ownerPresenceKeys: ["accountId", "since", "state", "unit"],
  qcaPresenceKeys: ["agent", "ownerReachable", "since", "state", "unit"],
  limits: { postsPerMinute: 20, blobDailyBytesPerEngine: 268_435_456 },
} as const;
/**
 * Friends by username, on a server other computers sign in to (`capabilities.friends`). The server introduces two people; the friendship is a
 * contact between their own engines, over this server's relay (`/relay/v1/connect`). `friendLink`: the person's own engine takes the relay and
 * the name it is known by. Management preset only.
 */
export const AGENT_API_FRIENDS = {
  capability: "friends",
  linkCapability: "friendLink",
  limits: {
    noteMaxChars: FRIEND_LIMITS.noteMaxChars, openRequestsMax: FRIEND_LIMITS.openRequestsMax, waitingMax: FRIEND_LIMITS.waitingMax, blocksMax: FRIEND_LIMITS.blocksMax,
    enginesPerAccountMax: FRIEND_LIMITS.enginesPerAccountMax, requestMs: FRIEND_LIMITS.requestMs, triesMax: FRIEND_LIMITS.triesMax, triesWindowMs: FRIEND_LIMITS.triesWindowMs,
  },
  engineFields: ["engineId", "proof", "publicKey"],
  requestFields: ["card", "note", "username"],
  acceptFields: ["engineId"],
  linkFields: ["name", "relayUrl"],
  /** What an Agent asks of its owner's friends is done by the owner's app: `friend.asked` names the ask, the first app to take it does it and answers. */
  asks: {
    capability: "friendAsks",
    actions: { add: ["note", "to"], answer: ["accept", "requestId"], list: [] },
    answerFields: ["code", "list", "message", "name", "ok", "outcome"],
    outcomes: ["connected", "connecting", "declined", "sent"],
    listKeys: ["address", "friends", "problem", "requests"],
    requestKeys: ["direction", "name", "note", "requestId", "state"],
    limits: { ...FRIEND_DESK_LIMITS },
  },
  viewKeys: ["blocked", "name", "relayUrl", "requests"],
  requestKeys: ["createdAt", "direction", "name", "requestId", "state"],
  requestOptionalKeys: ["inviteId", "note"],
  requestStates: ["accepted", "pending"],
  /** The distinct reasons a friends call is refused with (`details.toolCode`). */
  reasons: [...FRIEND_REASONS],
} as const;
/** Teams of accounts on this server and the Agents opened to them (`capabilities.teams`). Management preset only. */
export const AGENT_API_TEAMS = {
  capability: "teams",
  codePrefix: TEAM_CODE_PREFIX,
  limits: {
    nameMaxChars: TEAM_LIMITS.nameMaxChars, descriptionMaxChars: TEAM_LIMITS.descriptionMaxChars, teamsPerAccountMax: TEAM_LIMITS.teamsPerAccountMax, membersMax: TEAM_LIMITS.membersMax,
    botsPerMemberMax: TEAM_LIMITS.botsPerMemberMax, codeDefaultDays: TEAM_LIMITS.codeDefaultDays, codeMaxDays: TEAM_LIMITS.codeMaxDays, codeDefaultUses: TEAM_LIMITS.codeDefaultUses,
    codeMaxUses: TEAM_LIMITS.codeMaxUses, dailyRunsDefault: TEAM_LIMITS.dailyRunsDefault, dailyRunsMax: TEAM_LIMITS.dailyRunsMax,
  },
  roles: [...TEAM_ROLES],
  createFields: ["description", "name"],
  codeFields: ["code"],
  resetCodeFields: ["expiresInDays", "maxUses"],
  removeFields: ["codeId"],
  roleFields: ["role"],
  botFields: ["dailyRuns", "remote"],
  /** Agents on a member's own computer (`capabilities.teamRemoteBots`). */
  remoteCapability: "teamRemoteBots",
  remoteFields: ["description", "name"],
  remoteStates: ["offline", "online"],
  remoteMethods: [...TEAM_RELAY.methods],
  relayEvents: ["cancel", "ready", "request"],
  relayAnswerFields: ["body", "status"],
  awayFields: ["dailyRuns"],
  awayRpcFields: ["caller", "request"],
  awayCancelFields: ["accountId"],
  awayKeys: ["agentId", "dailyRuns", "openedAt", "serverId", "teamId"],
  teamKeys: ["bots", "createdAt", "description", "members", "name", "role", "teamId"],
  memberKeys: ["accountId", "joinedAt", "name", "role", "you"],
  memberOptionalKeys: ["codeId"],
  botKeys: ["agentId", "dailyRuns", "description", "name", "ownerAccountId", "ownerName", "usedToday", "yours"],
  botOptionalKeys: ["remote"],
  codeKeys: ["code", "codeId", "createdAt", "expiresAt", "maxUses", "state", "uses"],
  codeStates: ["expired", "full", "open"],
  previewKeys: ["description", "joined", "memberCount", "name", "ownerName", "teamId"],
  /** The distinct reasons a team call is refused with (`details.toolCode`). */
  reasons: [...TEAM_REASONS],
} as const;

/**
 * Contacts between people on different engines (`capabilities.contacts`, C1 of Flybots design 2026-12-10-p2p-contacts.md). A person's client asks
 * THEIR engine for a contact card (one copyable code with a one-time secret) and hands it to the other person out of band. The other person's
 * client asks THEIR engine to connect with it: that engine calls the inviter's engine over its public A2A listener (pinned TLS, every call signed
 * with the calling engine's key, `/api/contact-link/v1`). The inviter accepts or declines; either side removes. A contact grants nothing yet.
 */
export const AGENT_API_CONTACTS = {
  capability: "contacts",
  chatCapability: "contactChat",
  grantsCapability: "contactGrants",
  groupsCapability: "contactGroups",
  relayCapability: "p2pRelay",
  codePrefix: CONTACT_CODE_PREFIX,
  limits: {
    defaultDays: CONTACT_LIMITS.defaultDays, maxDays: CONTACT_LIMITS.maxDays, noteMaxChars: CONTACT_LIMITS.noteMaxChars, openInvitesMax: CONTACT_LIMITS.openInvitesMax,
    failuresMax: CONTACT_LIMITS.failuresMax, pendingInMax: CONTACT_LIMITS.pendingInMax, contactsMax: CONTACT_LIMITS.contactsMax, syncMs: CONTACT_LIMITS.syncMs,
    grantsAgentsMax: CONTACT_LIMITS.grantsAgentsMax, dailyRunsMax: CONTACT_LIMITS.dailyRunsMax,
  },
  createInviteFields: ["expiresInDays", "friend", "note", "reusable", "rotate"],
  createdInviteKeys: ["code", "expiresAt", "inviteId"],
  inviteViewKeys: ["createdAt", "expired", "expiresAt", "inviteId", "state"],
  inviteViewOptionalKeys: ["note", "reusable"],
  inviteStates: ["open", "revoked", "used"],
  previewFields: ["allowPrivate", "code"],
  previewKeys: ["existing", "peer", "privateAddress"],
  previewOptionalKeys: ["note"],
  connectFields: ["allowPrivate", "code", "friend"],
  /** `POST /contacts/request` (`requestCapability`): a person of an account server, by username. */
  requestCapability: "contactRequests",
  requestFields: ["note", "server", "username"],
  setGrantsFields: ["agents", "allowGroupInvites", "joinGroups"],
  inviteToGroupFields: ["expiresInDays", "groupId", "note"],
  acceptGroupInviteFields: ["agents", "asHumanOnly"],
  contactViewKeys: ["contactId", "createdAt", "direction", "peer", "state", "updatedAt"],
  contactViewOptionalKeys: ["dmGroupId", "endedBy", "note", "noticePending"],
  peerKeys: ["displayName", "engineFingerprint"],
  states: [...CONTACT_STATES],
  directions: ["in", "out"],
  endedBy: ["them", "you"],
  groupInviteKinds: [...CONTACT_GROUP_INVITE_KINDS],
  groupInviteStates: [...CONTACT_GROUP_INVITE_STATES],
  /** The distinct reasons a contact call is refused with (`details.toolCode`). */
  reasons: [...CONTACT_REASONS],
  link: {
    path: CONTACT_LINK_PATH,
    auth: { scheme: "VoxContact", version: "v1", windowMs: CONTACT_LIMITS.authWindowMs },
    routes: [
      "GET /contacts/:id",
      "GET /contacts/:id/agents",
      "GET /contacts/:id/agents/:agentId/card",
      "GET /contacts/:id/group-invites",
      "POST /contacts/:id/agents/:agentId/a2a",
      "POST /contacts/:id/dm",
      "POST /contacts/:id/group-invites",
      "POST /contacts/:id/notice",
      "POST /requests",
    ],
    peerStates: ["active", "declined", "pending", "removed"],
  },
} as const;
export const AGENT_API_SSE = { runEvent: "run", errorEvent: "error", keepaliveMs: 8_000, pollMs: 250, statusMs: 1_000 } as const;

export const AGENT_API_META = {
  keys: ["product", "version", "api", "capabilities"],
  optionalKeys: ["engine", "hostEnvironment"],
  /** `engine` (capability `groupLinks`): this engine's identity. `link` is where other engines of the same person reach its group-link listener. */
  engineKeys: ["fingerprint", "id", "publicKey"],
  engineOptionalKeys: ["link", "links", "relay"],
  engineLinkKeys: ["origin"],
  engineLinkOptionalKeys: ["certPin"],
  /** G5/C3: `engine.links[]` lists every address a group link can use: `ssh`, `public`, and `relay` (C3 E2E key-dialed relay). */
  engineLinksEntryKeys: ["kind", "origin"],
  engineLinksEntryOptionalKeys: ["certPin"],
  engineLinkKinds: ["public", "relay", "ssh"],
  hostEnvironmentKeys: ["mode", "detectedTools"],
  hostEnvironmentModes: ["host", "isolated"],
  detectedToolKeys: ["id", "cli", "binary"],
} as const;

/** Portable Agent bundle (`voxloom.agent-bundle.v1`) over HTTP; the format limits live in src/agents/bundle/format.ts. */
export const AGENT_API_BUNDLE = {
  schema: "voxloom.agent-bundle.v1",
  mediaType: "application/vnd.voxloom.agent-bundle+zip",
  extension: ".vxagent",
  /** Import bodies are read up to this many bytes. */
  maxBytes: 72 * 1024 * 1024,
  memoryModes: ["none", "agent", "agent+person"],
  knowledgeModes: ["none", "describe"],
  exportHeaders: ["content-disposition", "x-voxloom-bundle-id", "x-voxloom-bundle-sha256"],
  importQuery: ["confirm", "model", "kb.<index>"],
  requestMediaTypes: ["application/octet-stream", "application/vnd.voxloom.agent-bundle+zip"],
} as const;

/**
 * What an owned Agent may do for ONE outside A2A caller (an A2A key or a friend): talk and lookups by default, the ticked MCP tools too, or
 * `full`. `PUT` replaces the caller's grant; `full: false` with no servers takes it back. A grant ends with the key or the friendship.
 */
export const AGENT_API_A2A_GRANTS = {
  capability: "a2aGrants",
  scope: "management",
  callers: ["<A2A key token id>", "contact:<contact id>"],
  requestKeys: ["full", "servers"],
  serverKeys: ["serverId", "tools"],
  toolKeys: ["name", "only"],
  grantKeys: ["caller", "full", "servers", "updatedAt"],
  grantServerKeys: ["changed", "serverId", "tools"],
  grantToolKeys: ["level", "name", "only"],
  limits: A2A_TOOL_GRANT_LIMITS,
} as const;

/** L0 "Activity elsewhere": owner-only read view of inbound A2A exchanges per owned Agent, plus invite label/wake settings. */
export const AGENT_API_A2A_INBOX = {
  capability: "a2aInbox",
  policyCapability: "a2aInboundPolicy",
  scope: "management",
  accountEvent: "a2a.inbound",
  briefMaxItems: 5,
  excerptMaxChars: 600,
  fullMaxChars: 32_000,
  inviteLabelMaxChars: 64,
  inboundModes: ["context", "inbox_only", "thread"],
  summaryKeys: ["answerChars", "answerExcerpt", "callerLabel", "contextId", "createdAt", "requestChars", "requestExcerpt", "state", "taskId", "tokenId", "updatedAt"],
  detailKeys: ["answerChars", "answerExcerpt", "answerText", "callerLabel", "contextId", "createdAt", "requestChars", "requestExcerpt", "requestText", "state", "taskId", "tokenId", "truncated", "updatedAt"],
  states: ["cancelled", "completed", "failed", "rejected", "submitted", "waiting_for_approval", "waiting_for_input", "working"],
} as const;
