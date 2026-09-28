// Announcement tables. Schema 43 added robot delivery targets; schema 50
// (group memory M5) widened the origin and event-type CHECKs for the daily
// memory digest and forget redaction (C6). The same DDL creates a fresh
// registry and rebuilds an older one in the single migration step for that
// shape; historical migration steps keep their own shape and are never edited.

/** Event types allowed by the schema-43 CHECK (frozen for the 42→43 step). */
const ANNOUNCEMENT_EVENT_TYPES_V43 = [
  "draft_created", "draft_edited", "confirmed", "target_claimed",
  "target_retry_scheduled", "target_delivered", "target_memory_retained",
  "target_dead_lettered", "target_retry_requested",
  "requester_confirmed", "draft_expired", "draft_cancelled",
  "robot_throttled", "origin_notice_sent", "confirmation_prompted",
] as const;

/**
 * Current event types. M5 adds `digest_cancelled` (a memory digest refused
 * by its pre-delivery check) and `redacted` (the plan's
 * `announcement.redacted`: carries no text).
 */
export const ANNOUNCEMENT_EVENT_TYPES = [
  ...ANNOUNCEMENT_EVENT_TYPES_V43, "digest_cancelled", "redacted",
] as const;

const ANNOUNCEMENT_ORIGINS_V43 = ["operator", "agent_request"] as const;
export const ANNOUNCEMENT_ORIGINS = [...ANNOUNCEMENT_ORIGINS_V43, "memory_digest"] as const;

/** C6: what a forget leaves in every announcement text field it rewrites. */
export const ANNOUNCEMENT_REDACTED_TEXT = "[已遗忘的内容已移除]";

const quoted = (values: readonly string[]) => values.map((value) => `'${value}'`).join(",");

export function announcementTablesDdl(ifNotExists: boolean, shape: "v43" | "v50" = "v50"): string {
  const create = ifNotExists ? "CREATE TABLE IF NOT EXISTS" : "CREATE TABLE";
  const eventTypes = quoted(shape === "v43" ? ANNOUNCEMENT_EVENT_TYPES_V43 : ANNOUNCEMENT_EVENT_TYPES);
  const origins = quoted(shape === "v43" ? ANNOUNCEMENT_ORIGINS_V43 : ANNOUNCEMENT_ORIGINS);
  return `
${create} agent_announcement_events(
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  command_id TEXT NOT NULL UNIQUE,
  announcement_id TEXT NOT NULL,
  target_id TEXT,
  event_type TEXT NOT NULL CHECK(event_type IN(${eventTypes})),
  payload_json TEXT NOT NULL,
  occurred_at INTEGER NOT NULL
);
${create} agent_announcements(
  announcement_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  agent_revision INTEGER NOT NULL,
  agent_display_name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN(
    'draft','queued','delivering','completed','partial','failed','expired','cancelled'
  )),
  revision INTEGER NOT NULL,
  target_count INTEGER NOT NULL,
  delivered_count INTEGER NOT NULL,
  failed_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  updated_at INTEGER NOT NULL,
  origin TEXT NOT NULL DEFAULT 'operator' CHECK(origin IN (${origins})),
  title TEXT NOT NULL DEFAULT '',
  links_json TEXT NOT NULL DEFAULT '[]',
  requester_installation_id TEXT NOT NULL DEFAULT '',
  requester_sender_id TEXT NOT NULL DEFAULT '',
  requester_display_name TEXT NOT NULL DEFAULT '',
  source_kind TEXT NOT NULL DEFAULT '',
  source_id TEXT NOT NULL DEFAULT '',
  source_run_id TEXT NOT NULL DEFAULT '',
  intent_anchor TEXT NOT NULL DEFAULT '',
  confirm_code TEXT NOT NULL DEFAULT '',
  expires_at INTEGER
);
${create} agent_announcement_delivery_schedule(
  announcement_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  target_kind TEXT NOT NULL DEFAULT 'conversation' CHECK(target_kind IN ('conversation','robot')),
  destination_key TEXT NOT NULL,
  installation_id TEXT,
  provider TEXT CHECK(provider IS NULL OR provider IN ('dingtalk','feishu','workbench','pzone','chat')),
  connection_id TEXT,
  conversation_id TEXT,
  conversation_kind TEXT CHECK(conversation_kind IS NULL OR conversation_kind IN ('group','direct')),
  sender_id TEXT,
  binding_id TEXT NOT NULL DEFAULT '',
  robot_id TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN(
    'draft','pending','processing','retry','delivered','dead_letter'
  )),
  attempt_count INTEGER NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER,
  available_at INTEGER NOT NULL,
  provider_message_id TEXT NOT NULL,
  last_error TEXT NOT NULL,
  delivered_at INTEGER,
  memory_retained INTEGER NOT NULL CHECK(memory_retained IN (0,1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(announcement_id,target_id),
  UNIQUE(announcement_id,destination_key),
  CHECK(
    (target_kind='conversation' AND installation_id IS NOT NULL AND provider IS NOT NULL AND
      connection_id IS NOT NULL AND conversation_id IS NOT NULL AND conversation_kind IS NOT NULL AND
      sender_id IS NOT NULL AND robot_id='' AND binding_id='') OR
    (target_kind='robot' AND robot_id<>'' AND binding_id<>'' AND installation_id IS NULL)
  )
);
`;
}

export const ANNOUNCEMENT_INDEXES_DDL = `
CREATE INDEX IF NOT EXISTS idx_agent_announcement_events_stream
  ON agent_announcement_events(announcement_id,sequence);
CREATE INDEX IF NOT EXISTS idx_agent_announcement_delivery_claim
  ON agent_announcement_delivery_schedule(
    status,available_at,lease_until,created_at,announcement_id,ordinal
  );
CREATE INDEX IF NOT EXISTS idx_agent_announcement_robot_rows
  ON agent_announcement_delivery_schedule(robot_id,status,available_at);
CREATE INDEX IF NOT EXISTS idx_agent_announcements_requests
  ON agent_announcements(origin,requester_installation_id,requester_sender_id,created_at);
`;

export const ROBOT_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS notify_robots(
  robot_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  provider TEXT NOT NULL DEFAULT 'dingtalk_robot' CHECK(provider IN ('dingtalk_robot')),
  security_mode TEXT NOT NULL CHECK(security_mode IN ('sign','keyword')),
  secret_ref TEXT NOT NULL UNIQUE,
  secret_generation INTEGER NOT NULL CHECK(secret_generation >= 1),
  token_fingerprint TEXT NOT NULL UNIQUE,
  rate_per_minute INTEGER NOT NULL DEFAULT 15 CHECK(rate_per_minute BETWEEN 1 AND 19),
  blocked_until INTEGER NOT NULL DEFAULT 0,
  health TEXT NOT NULL DEFAULT 'unknown' CHECK(health IN ('unknown','ready','suspended')),
  last_error TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notify_robot_sends(
  robot_id TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  announcement_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  PRIMARY KEY(announcement_id,target_id,attempt)
);
CREATE INDEX IF NOT EXISTS idx_notify_robot_sends_window ON notify_robot_sends(robot_id,sent_at);
CREATE TABLE IF NOT EXISTS agent_robot_bindings(
  binding_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  robot_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  confirm_mode TEXT NOT NULL DEFAULT 'intent' CHECK(confirm_mode IN ('intent','always')),
  requester_hourly_quota INTEGER NOT NULL DEFAULT 10 CHECK(requester_hourly_quota BETWEEN 1 AND 1000),
  daily_cap INTEGER NOT NULL DEFAULT 100 CHECK(daily_cap BETWEEN 1 AND 10000),
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(agent_id,robot_id)
);
CREATE TABLE IF NOT EXISTS robot_push_grants(
  client_request_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  agent_revision INTEGER NOT NULL,
  source_kind TEXT NOT NULL CHECK(source_kind IN ('conversation','coding_task')),
  source_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_display_name TEXT NOT NULL,
  request_text TEXT NOT NULL,
  owner_surface INTEGER NOT NULL CHECK(owner_surface IN (0,1)),
  created_at INTEGER NOT NULL,
  origin TEXT NOT NULL DEFAULT 'channel' CHECK (origin IN ('channel','chat_push_intent')),
  confirm_always INTEGER NOT NULL DEFAULT 0 CHECK (confirm_always IN (0,1)),
  destination_robot_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_robot_push_grants_created ON robot_push_grants(created_at);
`;

const SCHEDULE_V42_COLUMNS =
  "announcement_id,target_id,ordinal,installation_id,provider,connection_id,conversation_id," +
  "conversation_kind,sender_id,display_name,status,attempt_count,lease_owner,lease_until," +
  "available_at,provider_message_id,last_error,delivered_at,memory_retained,created_at,updated_at";
const ANNOUNCEMENT_V42_COLUMNS =
  "announcement_id,agent_id,agent_revision,agent_display_name,prompt,body,status,revision," +
  "target_count,delivered_count,failed_count,created_at,confirmed_at,updated_at";
const EVENT_V42_COLUMNS =
  "sequence,event_id,command_id,announcement_id,target_id,event_type,payload_json,occurred_at";

/**
 * Registry 42→43. The three announcement tables carry CHECK constraints that
 * cannot be widened in place, so they are rebuilt; event sequence values (and
 * therefore the AUTOINCREMENT cursor) are copied verbatim.
 */
export const ANNOUNCEMENT_MIGRATION_V43 = `
DROP INDEX IF EXISTS idx_agent_announcement_events_stream;
DROP INDEX IF EXISTS idx_agent_announcement_delivery_claim;
ALTER TABLE agent_announcement_events RENAME TO agent_announcement_events_v42;
ALTER TABLE agent_announcements RENAME TO agent_announcements_v42;
ALTER TABLE agent_announcement_delivery_schedule RENAME TO agent_announcement_delivery_schedule_v42;
${announcementTablesDdl(false, "v43")}
INSERT INTO agent_announcement_events(${EVENT_V42_COLUMNS})
  SELECT ${EVENT_V42_COLUMNS} FROM agent_announcement_events_v42 ORDER BY sequence;
INSERT INTO agent_announcements(${ANNOUNCEMENT_V42_COLUMNS})
  SELECT ${ANNOUNCEMENT_V42_COLUMNS} FROM agent_announcements_v42;
INSERT INTO agent_announcement_delivery_schedule(target_kind,destination_key,${SCHEDULE_V42_COLUMNS})
  SELECT 'conversation','installation:' || installation_id,${SCHEDULE_V42_COLUMNS}
  FROM agent_announcement_delivery_schedule_v42;
-- Carry the AUTOINCREMENT cursor explicitly, not just max(sequence).
INSERT INTO sqlite_sequence(name,seq)
  SELECT 'agent_announcement_events',seq FROM sqlite_sequence WHERE name='agent_announcement_events_v42'
    AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name='agent_announcement_events');
UPDATE sqlite_sequence
  SET seq=MAX(seq,(SELECT seq FROM sqlite_sequence WHERE name='agent_announcement_events_v42'))
  WHERE name='agent_announcement_events'
    AND EXISTS (SELECT 1 FROM sqlite_sequence WHERE name='agent_announcement_events_v42');
DROP TABLE agent_announcement_events_v42;
DROP TABLE agent_announcements_v42;
DROP TABLE agent_announcement_delivery_schedule_v42;
`;

const EVENT_V43_COLUMNS = EVENT_V42_COLUMNS;
const ANNOUNCEMENT_V43_COLUMNS =
  `${ANNOUNCEMENT_V42_COLUMNS},origin,title,links_json,requester_installation_id,requester_sender_id,` +
  "requester_display_name,source_kind,source_id,source_run_id,intent_anchor,confirm_code,expires_at";
const SCHEDULE_V43_COLUMNS =
  "announcement_id,target_id,ordinal,target_kind,destination_key,installation_id,provider,connection_id," +
  "conversation_id,conversation_kind,sender_id,binding_id,robot_id,display_name,status,attempt_count," +
  "lease_owner,lease_until,available_at,provider_message_id,last_error,delivered_at,memory_retained,created_at,updated_at";

/**
 * Registry 49→50 (group memory M5): the origin CHECK gains `memory_digest`
 * and the event-type CHECK gains `digest_cancelled` and `redacted`. Same
 * rebuild pattern as 42→43: rows and the AUTOINCREMENT cursor are copied.
 */
export const ANNOUNCEMENT_MIGRATION_V50 = `
DROP INDEX IF EXISTS idx_agent_announcement_events_stream;
DROP INDEX IF EXISTS idx_agent_announcement_delivery_claim;
DROP INDEX IF EXISTS idx_agent_announcement_robot_rows;
DROP INDEX IF EXISTS idx_agent_announcements_requests;
ALTER TABLE agent_announcement_events RENAME TO agent_announcement_events_v49;
ALTER TABLE agent_announcements RENAME TO agent_announcements_v49;
ALTER TABLE agent_announcement_delivery_schedule RENAME TO agent_announcement_delivery_schedule_v49;
${announcementTablesDdl(false, "v50")}
INSERT INTO agent_announcement_events(${EVENT_V43_COLUMNS})
  SELECT ${EVENT_V43_COLUMNS} FROM agent_announcement_events_v49 ORDER BY sequence;
INSERT INTO agent_announcements(${ANNOUNCEMENT_V43_COLUMNS})
  SELECT ${ANNOUNCEMENT_V43_COLUMNS} FROM agent_announcements_v49;
INSERT INTO agent_announcement_delivery_schedule(${SCHEDULE_V43_COLUMNS})
  SELECT ${SCHEDULE_V43_COLUMNS} FROM agent_announcement_delivery_schedule_v49;
INSERT INTO sqlite_sequence(name,seq)
  SELECT 'agent_announcement_events',seq FROM sqlite_sequence WHERE name='agent_announcement_events_v49'
    AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name='agent_announcement_events');
UPDATE sqlite_sequence
  SET seq=MAX(seq,(SELECT seq FROM sqlite_sequence WHERE name='agent_announcement_events_v49'))
  WHERE name='agent_announcement_events'
    AND EXISTS (SELECT 1 FROM sqlite_sequence WHERE name='agent_announcement_events_v49');
DELETE FROM sqlite_sequence WHERE name='agent_announcement_events_v49';
DROP TABLE agent_announcement_events_v49;
DROP TABLE agent_announcements_v49;
DROP TABLE agent_announcement_delivery_schedule_v49;
`;
