import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { normalizeTwinAliases } from './aliases.ts';

/** Runs under the offline gate's IMMEDIATE transaction. Existing authority bytes are untouched. */
export function migrateTwins35To36(db: Database): void {
  const version = db.query<{user_version:number},[]>('PRAGMA user_version').get()?.user_version;
  if (version === undefined) throw Error('twin_upgrade_invalid_schema');
  if (version >= 36) return;
  if (version !== 35 || !db.inTransaction) throw Error('twin_upgrade_invalid_schema');
  if (db.query('SELECT 1 FROM twin_groups g LEFT JOIN twin_configs c ON c.owner=g.owner WHERE c.owner IS NULL LIMIT 1').get()) throw Error('twin_upgrade_orphan_group');
  db.exec(`
    ALTER TABLE twin_candidates ADD COLUMN twin_id TEXT;
    CREATE TABLE twin_instances(id TEXT PRIMARY KEY,owner TEXT NOT NULL,name TEXT NOT NULL,agent_id TEXT NOT NULL,identity_json TEXT NOT NULL,enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),revision INTEGER NOT NULL,default_aliases_json TEXT NOT NULL,archived_at INTEGER);
    CREATE INDEX twin_instances_owner ON twin_instances(owner);
    CREATE TABLE twin_legacy_defaults(owner TEXT PRIMARY KEY,twin_id TEXT NOT NULL UNIQUE REFERENCES twin_instances(id));
    CREATE TABLE twin_legacy_task_owners(task_id TEXT PRIMARY KEY,twin_id TEXT NOT NULL REFERENCES twin_instances(id));
    CREATE TABLE twin_legacy_authority_groups(group_id TEXT PRIMARY KEY,twin_id TEXT NOT NULL REFERENCES twin_instances(id));
    CREATE TABLE twin_route_receipts(identity_json TEXT NOT NULL,conversation_id TEXT NOT NULL,message_id TEXT NOT NULL,state TEXT NOT NULL,first_intake INTEGER,expires_at INTEGER,snapshot_json TEXT,body TEXT,mentioned INTEGER NOT NULL DEFAULT 0,sender_id TEXT,self_id TEXT,PRIMARY KEY(identity_json,conversation_id,message_id));
    DROP INDEX twin_groups_owner;
    CREATE TABLE twin_instance_triggers(twin_id TEXT NOT NULL,group_id TEXT NOT NULL,identity_json TEXT NOT NULL,conversation_id TEXT NOT NULL,message_id TEXT NOT NULL,message_json TEXT NOT NULL,expires_at INTEGER NOT NULL,config_revision INTEGER NOT NULL,group_revision INTEGER NOT NULL,agent_id TEXT NOT NULL,agent_revision INTEGER NOT NULL,scope_fingerprint TEXT NOT NULL,claim_token TEXT,claim_until INTEGER,PRIMARY KEY(twin_id,identity_json,conversation_id,message_id));
    CREATE TABLE twin_instance_notices(notice_id TEXT PRIMARY KEY,draft_id TEXT NOT NULL UNIQUE,twin_id TEXT NOT NULL,identity_json TEXT NOT NULL,conversation_id TEXT NOT NULL,trigger_message_id TEXT NOT NULL,sender_id TEXT NOT NULL,reason TEXT NOT NULL,source TEXT NOT NULL,authority_json TEXT NOT NULL,UNIQUE(twin_id,identity_json,conversation_id,trigger_message_id));
    CREATE TABLE twin_instance_active(twin_id TEXT NOT NULL,identity_json TEXT NOT NULL,conversation_id TEXT NOT NULL,message_id TEXT NOT NULL,task_id TEXT NOT NULL UNIQUE,PRIMARY KEY(twin_id,identity_json,conversation_id));
    CREATE TABLE twin_instance_context(id INTEGER PRIMARY KEY AUTOINCREMENT,twin_id TEXT NOT NULL,identity_json TEXT NOT NULL,conversation_id TEXT NOT NULL,message_id TEXT NOT NULL,message_json TEXT NOT NULL,context_epoch TEXT NOT NULL,UNIQUE(twin_id,identity_json,conversation_id,message_id));
    CREATE TABLE twin_instance_trigger_history(twin_id TEXT NOT NULL,identity_json TEXT NOT NULL,conversation_id TEXT NOT NULL,message_id TEXT NOT NULL,reason TEXT NOT NULL,recorded_at INTEGER NOT NULL,PRIMARY KEY(twin_id,identity_json,conversation_id,message_id));
    CREATE TABLE twin_instance_history_seen(twin_id TEXT NOT NULL,identity_json TEXT NOT NULL,conversation_id TEXT NOT NULL,message_id TEXT NOT NULL,PRIMARY KEY(twin_id,identity_json,conversation_id,message_id));
    ALTER TABLE twin_groups RENAME TO twin_groups_legacy35;
    CREATE TABLE twin_groups(id TEXT PRIMARY KEY, owner TEXT NOT NULL, identity_json TEXT NOT NULL, organization_id TEXT NOT NULL, subject_id TEXT NOT NULL, generation INTEGER NOT NULL, conversation_id TEXT NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), reply_mode TEXT NOT NULL CHECK(reply_mode IN ('approval','automatic')), scope_json TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),host_execution_authorized INTEGER NOT NULL DEFAULT 0 CHECK(host_execution_authorized IN (0,1)),self_trigger_enabled INTEGER NOT NULL DEFAULT 0 CHECK(self_trigger_enabled IN (0,1)),trigger_aliases_json TEXT NOT NULL DEFAULT '[]', twin_id TEXT NOT NULL REFERENCES twin_instances(id), alias_override_json TEXT, default_receiver INTEGER NOT NULL DEFAULT 0 CHECK(default_receiver IN (0,1)),context_epoch TEXT NOT NULL DEFAULT '', UNIQUE(twin_id,identity_json,conversation_id));
    CREATE INDEX twin_groups_owner ON twin_groups(owner);
    CREATE UNIQUE INDEX twin_group_default_receiver ON twin_groups(owner,identity_json,conversation_id) WHERE default_receiver=1;
    CREATE TABLE twin_alias_reservations(owner TEXT NOT NULL,identity_json TEXT NOT NULL,conversation_id TEXT NOT NULL,alias TEXT NOT NULL,twin_id TEXT NOT NULL,group_id TEXT NOT NULL,PRIMARY KEY(owner,identity_json,conversation_id,alias));
  `);
  const configs = db.query<{owner:string;agent_id:string;identity_json:string;enabled:number;revision:number},[]>('SELECT * FROM twin_configs').all();
  for (const c of configs) {
    const id=randomUUID();
    const aliasRows=db.query<{trigger_aliases_json:string},[string]>('SELECT trigger_aliases_json FROM twin_groups_legacy35 WHERE owner=? ORDER BY id').all(c.owner);
    const aliases=aliasRows.flatMap(row=>normalizeTwinAliases(JSON.parse(row.trigger_aliases_json)));
    const defaultAlias=aliases[0] ?? `twin-${id.slice(0,8)}`;
    db.query('INSERT INTO twin_instances VALUES(?,?,?,?,?,?,?,?,NULL)').run(id,c.owner,'数字分身',c.agent_id,c.identity_json,c.enabled,c.revision,JSON.stringify([defaultAlias]));
    db.query('INSERT INTO twin_legacy_defaults VALUES(?,?)').run(c.owner,id);
    db.query('UPDATE twin_candidates SET twin_id=? WHERE owner=?').run(id,c.owner);
    db.query(`INSERT INTO twin_groups SELECT id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision,host_execution_authorized,self_trigger_enabled,trigger_aliases_json,?,trigger_aliases_json,1,id FROM twin_groups_legacy35 WHERE owner=?`).run(id,c.owner);
    db.query('INSERT INTO twin_legacy_authority_groups SELECT id,? FROM twin_groups_legacy35 WHERE owner=?').run(id,c.owner);
    db.query(`INSERT OR IGNORE INTO twin_instance_context(twin_id,identity_json,conversation_id,message_id,message_json,context_epoch) SELECT ?,x.identity_json,x.conversation_id,x.message_id,x.message_json,g.context_epoch FROM twin_context x JOIN twin_groups g ON g.twin_id=? AND g.identity_json=x.identity_json AND g.conversation_id=x.conversation_id ORDER BY x.id`).run(id,id);
    if(c.enabled) for(const group of db.query<{id:string;identity_json:string;conversation_id:string;trigger_aliases_json:string},[string]>('SELECT id,identity_json,conversation_id,trigger_aliases_json FROM twin_groups WHERE twin_id=? AND enabled=1').all(id)) for(const alias of normalizeTwinAliases(JSON.parse(group.trigger_aliases_json))) db.query('INSERT INTO twin_alias_reservations VALUES(?,?,?,?,?,?)').run(c.owner,group.identity_json,group.conversation_id,alias,id,group.id);
    db.query('INSERT OR IGNORE INTO twin_legacy_task_owners SELECT task_id,? FROM twin_drafts WHERE owner=?').run(id,c.owner);
    db.query("INSERT OR IGNORE INTO twin_legacy_task_owners SELECT request_id,? FROM personal_requests WHERE user_id=? AND json_extract(source_json,'$.provider')='digital_twin'").run(id,c.owner);
    db.query("INSERT OR IGNORE INTO twin_legacy_task_owners SELECT task_id,? FROM twin_active_tasks WHERE json_extract(identity_json,'$.ownerAccountId')=?").run(id,c.owner);
  }
  db.exec(`CREATE TABLE twin_instance_catchup(group_id TEXT PRIMARY KEY REFERENCES twin_groups(id),twin_id TEXT NOT NULL REFERENCES twin_instances(id),owner TEXT NOT NULL,identity_json TEXT NOT NULL,binding_epoch TEXT NOT NULL,epoch TEXT NOT NULL,enabled_at INTEGER NOT NULL,through_ms INTEGER NOT NULL,revision INTEGER NOT NULL,reason TEXT,state TEXT NOT NULL,baseline_ids TEXT NOT NULL);
    INSERT INTO twin_instance_catchup SELECT c.group_id,g.twin_id,c.owner,c.identity_json,g.context_epoch,c.epoch,c.enabled_at,c.through_ms,c.revision,c.reason,c.state,c.baseline_ids FROM twin_self_catchup c JOIN twin_groups g ON g.id=c.group_id AND g.owner=c.owner AND g.identity_json=c.identity_json JOIN twin_legacy_defaults d ON d.owner=c.owner AND d.twin_id=g.twin_id;`);
  db.exec(`DROP TABLE twin_groups_legacy35;
    INSERT INTO twin_route_receipts(identity_json,conversation_id,message_id,state) SELECT identity_json,conversation_id,message_id,CASE WHEN triggered=0 THEN 'legacy_time_unknown' ELSE 'legacy_routed' END FROM twin_events;
    UPDATE twin_events SET sender_id='',message_json=NULL WHERE triggered=0 AND (identity_json,conversation_id,message_id) NOT IN (SELECT identity_json,conversation_id,message_id FROM twin_triggers);
    DROP TABLE twin_configs;
    CREATE VIEW twin_configs AS SELECT i.owner,i.agent_id,i.identity_json,i.enabled,i.revision FROM twin_instances i JOIN twin_legacy_defaults d ON d.twin_id=i.id AND d.owner=i.owner;
    PRAGMA user_version=36;`);
}

export const TWIN_MONITOR_SCHEMA = `
ALTER TABLE twin_groups ADD COLUMN monitor_enabled INTEGER NOT NULL DEFAULT 0 CHECK(monitor_enabled IN (0,1));
ALTER TABLE twin_groups ADD COLUMN monitor_action TEXT NOT NULL DEFAULT 'prompt' CHECK(monitor_action IN ('owner','group','prompt'));
ALTER TABLE twin_instance_triggers ADD COLUMN trigger_reason TEXT NOT NULL DEFAULT 'platform_mention' CHECK(trigger_reason IN ('platform_mention','text_alias','content_monitor'));
ALTER TABLE twin_instance_triggers ADD COLUMN evaluation_id TEXT;
ALTER TABLE twin_instance_triggers ADD COLUMN monitor_action TEXT NOT NULL DEFAULT 'prompt' CHECK(monitor_action IN ('owner','group','prompt'));
CREATE UNIQUE INDEX twin_monitor_trigger_evaluation ON twin_instance_triggers(twin_id,evaluation_id) WHERE evaluation_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS twin_group_instructions(group_id TEXT PRIMARY KEY,instructions TEXT NOT NULL CHECK(length(instructions)<=4000),updated_at INTEGER NOT NULL);
CREATE TABLE twin_monitor_evaluations(
  evaluation_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  twin_id TEXT NOT NULL REFERENCES twin_instances(id),
  group_id TEXT NOT NULL REFERENCES twin_groups(id),
  identity_json TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  group_revision INTEGER NOT NULL,
  scope_fingerprint TEXT NOT NULL,
  monitor_action TEXT NOT NULL CHECK(monitor_action IN ('owner','group','prompt')),
  state TEXT NOT NULL CHECK(state IN ('pending','ignored','skipped_triggered','skipped_stale','matched','queued','failed','overflow')),
  reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER,
  task_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(twin_id,identity_json,conversation_id,message_id)
);
CREATE INDEX twin_monitor_pending ON twin_monitor_evaluations(owner,twin_id,group_id,state,next_attempt_at);
PRAGMA user_version=37;
`;

export function migrateTwins36To37(db: Database): void {
  const version = db.query<{user_version:number},[]>('PRAGMA user_version').get()!.user_version;
  if (version >= 37) return;
  if (version !== 36 || !db.inTransaction) throw Error('twin_upgrade_invalid_schema');
  db.exec(TWIN_MONITOR_SCHEMA);
}

export const TWIN_INSTANCE_INSTRUCTION_SCHEMA = `
CREATE TABLE twin_instance_instructions(
  twin_id TEXT PRIMARY KEY REFERENCES twin_instances(id),
  instructions TEXT NOT NULL CHECK(length(instructions)<=4000),
  updated_at INTEGER NOT NULL
);
PRAGMA user_version=38;
`;

export function migrateTwins37To38(db: Database): void {
  const version = db.query<{user_version:number},[]>('PRAGMA user_version').get()!.user_version;
  if (version === 38) return;
  if (version !== 37 || !db.inTransaction) throw Error('twin_upgrade_invalid_schema');
  db.exec(TWIN_INSTANCE_INSTRUCTION_SCHEMA);
}

/** Every code dependency of the trusted 35→36 migration, for offline policy pinning. */
export function twin35MigrationPolicy(): {migration:string;normalizeAliases:string} {
  return {migration:migrateTwins35To36.toString(),normalizeAliases:normalizeTwinAliases.toString()};
}
