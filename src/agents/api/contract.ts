/**
 * Agent API v1 constants (design 2026-11-14-self-contained-agent-design.md D3-D5). The generated contract
 * `docs/contracts/voxloom-agent-api.v1.json` is built from these; changing one without regenerating fails its test.
 */
export const AGENT_API_PATH = "/api/agent/v1";
export const AGENT_API_VERSION = { major: 1, revision: 4 } as const;
export const AGENT_API_CAPABILITIES = { runs: true, events: "sse", tokenStreaming: true, context: true, files: true, approvals: true, conversations: true, bundles: true, management: true, changes: true, hostApprovals: true, librarySkills: true } as const;

export const AGENT_API_ROUTES = [
  { method: "GET", path: "/meta", auth: false },
  { method: "GET", path: "/agents", auth: true },
  { method: "POST", path: "/runs", auth: true },
  { method: "GET", path: "/runs/:id", auth: true },
  { method: "GET", path: "/runs/:id/events", auth: true },
  { method: "POST", path: "/runs/:id/reply", auth: true },
  { method: "POST", path: "/runs/:id/approvals/:approvalId", auth: true },
  { method: "POST", path: "/runs/:id/cancel", auth: true },
  { method: "GET", path: "/conversations", auth: true },
  { method: "GET", path: "/conversations/:id/runs", auth: true },
  { method: "GET", path: "/agents/:ownerAccountId/:agentId/bundle", auth: true },
  { method: "POST", path: "/bundles/preview", auth: true },
  { method: "POST", path: "/bundles/import", auth: true },
  { method: "POST", path: "/changes", auth: true },
  { method: "GET", path: "/changes", auth: true },
  { method: "GET", path: "/changes/:id", auth: true },
  { method: "POST", path: "/changes/:id", auth: true },
  { method: "POST", path: "/changes/:id/undo", auth: true },
  { method: "GET", path: "/skills", auth: true },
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
  { code: "scope_required", status: 403 },
  { code: "conversation_busy", status: 409 },
  { code: "events_expired", status: 410 },
  { code: "unavailable", status: 503 },
  { code: "internal_error", status: 500 },
] as const;
export type AgentApiErrorCode = typeof AGENT_API_ERRORS[number]["code"];
export const AGENT_API_ERROR_CODES: readonly AgentApiErrorCode[] = AGENT_API_ERRORS.map(item => item.code);

export class AgentApiError extends Error {
  constructor(readonly code: AgentApiErrorCode, message: string) {
    super(message);
    this.name = "AgentApiError";
  }
  get status(): number { return AGENT_API_ERRORS.find(item => item.code === this.code)!.status; }
}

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
 * credential only. `fields` is reserved for owner-supplied secret inputs and is always empty; a decision carrying it is refused.
 */
export const AGENT_API_CHANGES = {
  origins: ["model", "app"],
  states: ["pending", "approved", "applied", "rejected", "expired", "stale", "failed"],
  tiers: ["direct", "confirm"],
  itemActions: ["set", "add", "change", "remove"],
  keys: ["changeId", "createdAt", "digest", "expiresAt", "fields", "items", "origin", "outcome", "state", "summary", "tier", "tool", "undoable", "undoneAt"],
  optionalKeys: ["failure", "runId"],
  itemKeys: ["action", "after", "before", "label"],
  itemOptionalKeys: ["text"],
  createFields: ["args", "tool"],
  decideFields: ["decision", "digest", "fields"],
  pendingTtlMs: 600_000,
  retentionMs: 24 * 60 * 60_000,
  page: { default: 50, max: 200 },
} as const;
/**
 * The owner's skill library (revision 4, `capabilities.librarySkills`): `GET /skills` lists what an Agent can be given. Attaching is a
 * Change (`attach_agent_skills`, confirm tier). Management-preset credential only; a row never carries a path.
 */
export const AGENT_API_LIBRARY_SKILLS = { rowKeys: ["description", "level", "name"], levels: ["read", "write", "high"] } as const;
export const AGENT_API_SSE = { runEvent: "run", errorEvent: "error", keepaliveMs: 8_000, pollMs: 250, statusMs: 1_000 } as const;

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
