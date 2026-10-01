/** Additive, idempotent DDL; the registry owns installation and schema_meta. */
export const TASK_GRANT_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS task_grant_revisions (
  grant_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
  task_id TEXT NOT NULL,
  supersedes TEXT,
  document_json TEXT NOT NULL CHECK(json_valid(document_json)),
  PRIMARY KEY(grant_id, revision)
);
CREATE INDEX IF NOT EXISTS idx_task_grant_task ON task_grant_revisions(task_id, grant_id, revision);
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_grant_supersedes ON task_grant_revisions(supersedes) WHERE revision=1 AND supersedes IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS task_grant_sequential BEFORE INSERT ON task_grant_revisions
WHEN NEW.revision != COALESCE((SELECT MAX(revision)+1 FROM task_grant_revisions WHERE grant_id=NEW.grant_id),1)
BEGIN SELECT RAISE(ABORT,'task grant revision conflict'); END;
CREATE TRIGGER IF NOT EXISTS task_grant_no_update BEFORE UPDATE ON task_grant_revisions
BEGIN SELECT RAISE(ABORT,'task grant revisions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS task_grant_no_delete BEFORE DELETE ON task_grant_revisions
BEGIN SELECT RAISE(ABORT,'task grant revisions are immutable'); END;
CREATE TABLE IF NOT EXISTS task_grant_approval_exceptions (
  approval_id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  grant_revision INTEGER NOT NULL,
  call_digest TEXT NOT NULL,
  document_json TEXT NOT NULL CHECK(json_valid(document_json)),
  FOREIGN KEY(grant_id,grant_revision) REFERENCES task_grant_revisions(grant_id,revision)
);
CREATE INDEX IF NOT EXISTS idx_task_grant_approval_call ON task_grant_approval_exceptions(grant_id,grant_revision,call_digest);
CREATE TRIGGER IF NOT EXISTS task_grant_approval_no_update BEFORE UPDATE ON task_grant_approval_exceptions
BEGIN SELECT RAISE(ABORT,'task grant approvals are immutable'); END;
CREATE TRIGGER IF NOT EXISTS task_grant_approval_no_delete BEFORE DELETE ON task_grant_approval_exceptions
BEGIN SELECT RAISE(ABORT,'task grant approvals are immutable'); END;
CREATE TABLE IF NOT EXISTS task_grant_audit (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  task_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  grant_revision INTEGER NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('issue','narrow','revoke','supersede','approve')),
  approval_id TEXT,
  operator_id TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(grant_id,grant_revision) REFERENCES task_grant_revisions(grant_id,revision)
);
CREATE INDEX IF NOT EXISTS idx_task_grant_audit_task ON task_grant_audit(task_id,sequence);
CREATE TRIGGER IF NOT EXISTS task_grant_audit_no_update BEFORE UPDATE ON task_grant_audit
BEGIN SELECT RAISE(ABORT,'task grant audit is immutable'); END;
CREATE TRIGGER IF NOT EXISTS task_grant_audit_no_delete BEFORE DELETE ON task_grant_audit
BEGIN SELECT RAISE(ABORT,'task grant audit is immutable'); END;
`;
