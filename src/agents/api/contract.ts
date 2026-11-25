/**
 * Agent API v1 constants (design 2026-11-14-self-contained-agent-design.md D3-D5). The generated contract
 * `docs/contracts/voxloom-agent-api.v1.json` is built from these; changing one without regenerating fails its test.
 */
export const AGENT_API_PATH = "/api/agent/v1";
export const AGENT_API_VERSION = { major: 1, revision: 4 } as const;
export const AGENT_API_CAPABILITIES = { runs: true, events: "sse", tokenStreaming: true, context: true, files: true, approvals: true, conversations: true, bundles: true, management: true, changes: true, hostApprovals: true, librarySkills: true, changeFields: true, activity: true, models: true, providers: true, schedules: true, chatTimeline: true, steer: true, deliverySteer: true, a2aImport: true, a2aInvites: true, mcpOAuth: true, accountEvents: true, agentPlacement: true, managedCloudParents: true, qcaOutbound: true } as const;

export const AGENT_API_ROUTES = [
  { method: "GET", path: "/meta", auth: false },
  { method: "GET", path: "/agents", auth: true },
  { method: "GET", path: "/events", auth: true },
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
  { method: "POST", path: "/runs", auth: true },
  { method: "GET", path: "/runs/:id", auth: true },
  { method: "GET", path: "/runs/:id/events", auth: true },
  { method: "GET", path: "/runs/:id/activity", auth: true },
  { method: "POST", path: "/runs/:id/reply", auth: true },
  { method: "POST", path: "/runs/:id/steer", auth: true },
  { method: "POST", path: "/runs/:id/approvals/:approvalId", auth: true },
  { method: "POST", path: "/runs/:id/cancel", auth: true },
  { method: "GET", path: "/conversations", auth: true },
  { method: "GET", path: "/conversations/:id/runs", auth: true },
  { method: "GET", path: "/agents/:ownerAccountId/:agentId/bundle", auth: true },
  { method: "POST", path: "/agents/:ownerAccountId/:agentId/a2a-invite", auth: true },
  { method: "GET", path: "/agents/:ownerAccountId/:agentId/exchanges", auth: true },
  { method: "POST", path: "/a2a/preview", auth: true },
  { method: "GET", path: "/a2a-invites", auth: true },
  { method: "DELETE", path: "/a2a-invites/:tokenId", auth: true },
  { method: "POST", path: "/bundles/preview", auth: true },
  { method: "POST", path: "/bundles/import", auth: true },
  { method: "POST", path: "/changes", auth: true },
  { method: "GET", path: "/changes", auth: true },
  { method: "GET", path: "/changes/tools", auth: true },
  { method: "GET", path: "/changes/:id", auth: true },
  { method: "POST", path: "/changes/:id", auth: true },
  { method: "POST", path: "/changes/:id/undo", auth: true },
  { method: "GET", path: "/skills", auth: true },
  { method: "GET", path: "/models", auth: true },
  { method: "GET", path: "/providers", auth: true },
  { method: "POST", path: "/providers/:providerId/discover", auth: true },
  { method: "GET", path: "/schedules", auth: true },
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
 */
export const AGENT_API_MODELS = { rowKeys: ["default", "label", "modelId"], optionalRowKeys: ["reasoning"], max: 128 } as const;
export const AGENT_API_PROVIDERS = {
  responseKeys: ["defaultModel", "providers", "revision"],
  rowKeys: ["apiFormat", "apiKeyConfigured", "baseUrl", "label", "models", "providerId", "sharedModels"],
  discoverStatuses: ["listed", "auth_required", "unreachable"],
} as const;
export const AGENT_API_SCHEDULES = {
  query: ["agentId"],
  rowKeys: ["agentId", "destination", "enabled", "lastDeliveryOutcome", "nextRunAt", "ownerAccountId", "revision", "scheduleId", "summary"],
  destinationKinds: ["agent_thread", "conversation", "task_page"],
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
 * Account events (`capabilities.accountEvents`): `GET /events?after=` (or `Last-Event-ID`) is one SSE stream of what changed for the caller's
 * account, so an app re-reads a list when told to instead of on a timer. Events carry ids and revisions, never content. Frames:
 * `ready {seq}` first on every stream; `agent.changed {ownerAccountId, agentId, revision|null}`, `models.changed {}`, `change.pending {changeId}`,
 * `change.settled {changeId, state}`, each with `seq` (the SSE id) and `at`. Resume replays what the per-account ring still holds (newest
 * `ringMax` events within `ringMs`); an older, future or previous-process cursor gets one `reset {seq}`: re-read everything, continue from `seq`.
 * Any key may open it; `agent.changed` mirrors `GET /agents` (any key), the other types mirror management-only endpoints and are not sent to a
 * usage key. `: keepalive` comments every `keepaliveMs`. A reader that falls behind is closed and resumes by cursor.
 */
export const AGENT_API_ACCOUNT_EVENTS = {
  path: "/events",
  eventTypes: ["agent.changed", "change.pending", "change.settled", "models.changed"],
  controlTypes: ["ready", "reset"],
  managementOnly: ["change.pending", "change.settled", "models.changed"],
  keys: { "agent.changed": ["agentId", "ownerAccountId", "revision"], "change.pending": ["changeId"], "change.settled": ["changeId", "state"], "models.changed": [] },
  frameKeys: ["at", "seq", "type"],
  settledStates: ["applied", "approved", "expired", "failed", "rejected", "stale"],
  resume: ["Last-Event-ID", "after"],
  ringMax: 1_000,
  ringMs: 600_000,
  keepaliveMs: 20_000,
  subscribersMax: 32,
} as const;
export const AGENT_API_SSE = { runEvent: "run", errorEvent: "error", keepaliveMs: 8_000, pollMs: 250, statusMs: 1_000 } as const;

export const AGENT_API_META = {
  keys: ["product", "version", "api", "capabilities"],
  optionalKeys: ["hostEnvironment"],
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
