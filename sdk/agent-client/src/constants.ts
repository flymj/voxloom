// Constants of Agent API v1. Duplicated from the server on purpose (this package is copyable and imports nothing from
// the repository); tests/agent-client-contract.test.ts pins every one of them to docs/contracts/voxloom-agent-api.v1.json.

export const API_BASE_PATH = "/api/agent/v1";
export const API_MAJOR = 1;
/** The contract revision this SDK was written against; a server may report a higher or lower one. */
export const API_REVISION = 5;

/** Closed error code set of v1: removing or renaming one needs v2, additions bump the revision. */
export const ERROR_CODES = [
  "unauthorized", "not_found", "invalid_request", "payload_too_large", "unsupported_media_type", "method_not_allowed", "not_granted",
  "idempotency_conflict", "revision_conflict", "confirmation_required", "confirmation_mismatch", "placement_elsewhere", "scope_required", "conversation_busy", "events_expired",
  "unavailable", "internal_error",
] as const;
export type ErrorCode = typeof ERROR_CODES[number];

export const RUN_EVENT_KINDS = ["status", "stage", "body.start", "body.delta", "body.reset", "body.commit", "question", "terminal", "user.steer", "peer.reply"] as const;
export const SSE_EVENT_NAMES = { run: "run", error: "error" } as const;
/** Account event stream (`GET /events`, `capabilities.accountEvents`): frame types, as the server's contract lists them. */
export const ACCOUNT_EVENT_TYPES = ["a2a.approval", "a2a.inbound", "agent.changed", "change.pending", "change.settled", "contact.changed", "conversation.run_started", "dream.report", "friend.asked", "friend.changed", "group.activity", "group.changed", "models.changed", "pin.changed", "team.changed", "twin.draft", "watch.changed", "watch.triggered"] as const;
export const ACCOUNT_EVENT_CONTROL_TYPES = ["ready", "reset"] as const;
/** Conversation ids: the server refuses anything else with invalid_request. */
export const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u;
export const CONTEXT_KINDS = ["selection", "file", "note"] as const;
/** Portable Agent bundle (`voxloom.agent-bundle.v1`). */
export const BUNDLE_MEDIA_TYPE = "application/vnd.voxloom.agent-bundle+zip";
export const BUNDLE_MEMORY_MODES = ["none", "agent", "agent+person"] as const;
export const BUNDLE_KNOWLEDGE_MODES = ["none", "describe"] as const;

/**
 * Codes the SDK itself raises on the client, outside the server contract (which stays closed). `unsupported`: the
 * backend cannot do what was asked (the A2A backend has no approvals, files or bundles). `unavailable` with status 0 is
 * the existing transport-failure convention and is part of ERROR_CODES.
 */
export const CLIENT_ERROR_CODES = ["unsupported"] as const;
/** Group chat (`capabilities.groups`): what the server's contract lists. A client ignores a type it does not know. */
export const GROUP_EVENT_TYPES = ["engine.advertised", "file.removed", "floor.stopped", "group.created", "group.deleted", "home.moved", "home.term", "invitation.revoked", "member.declined", "member.invited", "member.joined", "member.left", "member.removed", "message.deleted", "message.edited", "message.expired", "message.posted", "pin.added", "pin.proposed", "pin.rejected", "pin.removed", "role.changed", "settings.changed", "tail.resolved", "turn.ended", "turn.granted", "turn.waiting"] as const;
/** Named by the design, not produced by this version. */
export const GROUP_RESERVED_EVENT_TYPES = ["reaction.set"] as const;
/** Group files (`capabilities.groupFiles`, SDK 1.4.21): the values the server's contract lists. */
export const GROUP_FILE_KINDS = ["file", "image"] as const;
export const GROUP_FILE_RETENTIONS = ["30d", "90d", "forever"] as const;
export const GROUP_BLOB_STATES = ["expired", "held", "partial", "remote", "removed"] as const;
export const GROUP_FILE_LIMITS = { perMessageMax: 10, nameMaxChars: 255, thumbMaxBytes: 49_152, thumbMaxSide: 1_024, chunkMaxBytes: 8_388_608 } as const;
/** Group memory (`capabilities.groupMemory`, SDK 1.4.20): the values the server's contract lists. */
export const GROUP_MEMORY_SETTINGS = ["may_be_learnt", "stays_here"] as const;
export const GROUP_PROMOTE_SETTINGS = ["ask", "auto", "never"] as const;
export const GROUP_ON_LEAVE_SETTINGS = ["archive_30d", "purge"] as const;
export const GROUP_CANDIDATE_STATES = ["confirmed", "held", "probation", "proposed", "rejected"] as const;
/** Groups with other people (`capabilities.groupInvitations`, SDK 1.4.22): the values the server's contract lists. */
export const GROUP_INVITATION_STATES = ["declined", "open", "revoked", "used"] as const;
export const GROUP_INVITATION_CODE_PREFIX = "vxgi1_";
export const GROUP_INVITATION_REASONS = ["invalid_code", "invitation_declined", "invitation_expired", "invitation_invalid", "invitation_locked", "invitation_revoked", "invitation_used", "no_public_origin"] as const;
export const GROUP_LINK_CLOSED_REASONS = ["group_deleted", "left", "removed"] as const;
export const GROUP_REPLY_MODES = ["ask_me", "automatic"] as const;
export const GROUP_FILE_MODES = ["all", "images_only", "none"] as const;
export const GROUP_OWNER_STATES = ["away", "offline", "online", "unknown"] as const;
export const GROUP_HISTORIES = ["all", "from_join"] as const;
export const GROUP_PRESENCE_TTL_SECONDS = { default: 60, min: 5, max: 300 } as const;
/** Contacts with people on other engines (`capabilities.contacts`, C1–C4, SDK 1.5.4): the values the server's contract lists. */
export const CONTACT_CODE_PREFIX = "vxc1_";
export const CONTACT_STATES = ["active", "declined", "pending_in", "pending_out", "removed"] as const;
export const CONTACT_INVITE_STATES = ["open", "revoked", "used"] as const;
export const CONTACT_GROUP_INVITE_KINDS = ["dm", "group"] as const;
export const CONTACT_GROUP_INVITE_STATES = ["accepted", "declined", "expired", "pending", "revoked"] as const;
export const CONTACT_REASONS = [
  "a2a_unavailable", "agent_not_granted", "budget_exceeded", "contacts_full", "engine_key_mismatch", "group_invites_disabled", "groups_unavailable",
  "invalid_code", "invalid_link", "invite_expired", "invite_invalid", "invite_locked", "invite_revoked", "invite_used", "invites_full",
  "no_engine", "no_public_origin", "not_active", "not_found", "not_group_admin", "own_code", "peer_unreachable", "peer_unsupported", "pending_full",
  "private_address", "server_unreachable", "signature_refused", "state_conflict", "tries_exceeded", "user_not_found",
] as const;
/** Friends by username (`capabilities.friends`, SDK 1.5.10): the values the server's contract lists. */
export const FRIEND_REASONS = [
  "answer_invalid", "card_invalid", "engine_refused", "engine_unknown", "friend_yourself", "link_unavailable", "request_not_found", "requests_full", "same_engine", "tries_exceeded", "user_not_found",
] as const;
/** Teams of accounts on one server (`capabilities.teams`, SDK 1.5.8): the values the server's contract lists. */
export const TEAM_CODE_PREFIX = "vxt1_";
export const TEAM_ROLES = ["admin", "member", "owner"] as const;
export const TEAM_REASONS = [
  "agent_not_found", "agent_not_open", "bots_full", "budget_exceeded", "code_attempts", "code_expired", "code_full", "code_invalid", "invalid_team",
  "member_not_found", "members_full", "not_team_admin", "not_team_owner", "owner_cannot_leave", "team_bot_offline", "team_bot_unavailable", "team_not_found", "teams_full",
] as const;
/** Frames that exist only on the wire (no id, never replayed). */
export const GROUP_LIVE_FRAME_TYPES = ["link.closed", "message.delta", "presence.changed", "term.changed", "turn.typing"] as const;
export const GROUP_ROUTING_POLICIES = ["facilitator", "mention_only", "open", "single"] as const;
/** Why a turn was granted (`turn.granted.body.reason`). `routing.open` (SDK 1.4.25, `capabilities.groupOpenRouting`): a free conversation, one Agent at a time. */
export const GROUP_GRANT_REASONS = ["mention", "relay", "routing.facilitator", "routing.open", "routing.single"] as const;
/**
 * `@all` (SDK 1.4.25, `capabilities.groupOpenRouting`): in a PERSON's message these words (the ASCII ones in any case) address every member Agent; in an Agent's
 * message they do nothing. Offer exactly these in the composer. A member whose handle is one of them keeps it (the word then means only that member).
 */
export const GROUP_EVERYONE_TOKENS = ["all", "everyone", "所有人", "全体成员"] as const;
/** `GroupMember.agentKind` values (SDK 1.4.26 adds `a2a`, `capabilities.groupA2aMembers`); a local Agent and a person carry no `agentKind`. */
export const GROUP_MEMBER_AGENT_KINDS = ["qca", "a2a"] as const;
/**
 * `turn.ended.body.reason` of a turn of an imported A2A member (SDK 1.4.26, `capabilities.groupA2aMembers`); `detail` says in words what the owner can do. `unavailable`:
 * `a2a_gone`, `a2a_unavailable`, `a2a_key_missing`, `a2a_auth_refused`, `a2a_unreachable`, `a2a_certificate`; `failed`: `a2a_needs_input`, `a2a_rejected`,
 * `a2a_cancelled_by_provider`, `a2a_failed`, `a2a_unknown_outcome`. Stop and removal end it `cancelled` with the room's own reasons. See docs/group-a2a-members-client-wiring.md.
 */
export const GROUP_A2A_TURN_REASONS = ["a2a_auth_refused", "a2a_cancelled_by_provider", "a2a_certificate", "a2a_failed", "a2a_gone", "a2a_key_missing", "a2a_needs_input", "a2a_rejected", "a2a_unavailable", "a2a_unknown_outcome", "a2a_unreachable"] as const;
/** What a waiting turn waits its Agent's owner for (`turn.waiting.body.kind`, `GroupView.waiting[].kind`). */
export const GROUP_WAIT_KINDS = ["approval", "draft", "input"] as const;
export const GROUP_TURN_OUTCOMES = ["cancelled", "failed", "replied", "silent", "unavailable"] as const;

/** Rooms that outlive one machine (`capabilities.groupTakeover`, SDK 1.4.23): the values the server's contract lists. */
export const GROUP_TAKEOVER_MODES = ["automatic", "manual"] as const;
export const GROUP_LEASE_SECONDS = { min: 60, max: 86_400, default: 300 } as const;
export const GROUP_TAKEOVER_REASONS = ["forced", "handoff", "lease_expired"] as const;
export const GROUP_MESSAGE_RETENTIONS = ["30d", "90d", "forever"] as const;
/** Inbound A2A routing policy modes (`capabilities.a2aInboundPolicy`, SDK 1.5.3). */
export const A2A_INBOUND_MODES = ["context", "inbox_only", "thread"] as const;
