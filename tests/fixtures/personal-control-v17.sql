-- Frozen v17 schema captured before Task 3; never generated at test runtime.

CREATE TABLE personal_accounts (
  user_id TEXT NOT NULL, provider TEXT NOT NULL CHECK(provider IN ('a1','dws','github')),
  counter INTEGER NOT NULL DEFAULT 0 CHECK(counter BETWEEN 0 AND 9007199254740991),
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision BETWEEN 0 AND 9007199254740991),
  generation INTEGER NOT NULL DEFAULT 0 CHECK(generation BETWEEN 0 AND counter),
  state TEXT NOT NULL DEFAULT 'not_connected' CHECK(state IN ('not_connected','connected','revoking')),
  identity_json TEXT, capabilities_json TEXT, checked_at INTEGER,
  attempt_id TEXT, candidate_generation INTEGER,
  PRIMARY KEY(user_id,provider),
  CHECK((attempt_id IS NULL) = (candidate_generation IS NULL)),
  CHECK(candidate_generation IS NULL OR candidate_generation BETWEEN 1 AND counter)
);
CREATE TABLE personal_requests (
  request_id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL,
  source_key TEXT UNIQUE NOT NULL, idempotency_key TEXT NOT NULL,
  admission_json TEXT NOT NULL, source_json TEXT NOT NULL, agent_json TEXT NOT NULL,
  input TEXT NOT NULL, input_digest TEXT NOT NULL, policy_json TEXT NOT NULL,
  catalog_revision INTEGER NOT NULL,
  audience TEXT NOT NULL DEFAULT 'private' CHECK(audience = 'private'),
  created_at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND 9007199254740991),
  revoked_at INTEGER, runtime_json TEXT, runtime_run_id TEXT UNIQUE,
  CHECK((runtime_json IS NULL) = (runtime_run_id IS NULL)),
  UNIQUE(user_id,idempotency_key), UNIQUE(request_id,user_id)
);
CREATE INDEX personal_requests_owner ON personal_requests(user_id,created_at DESC,request_id);
CREATE TABLE personal_runtime_slots (
  request_id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
  phase TEXT NOT NULL CHECK(phase IN ('reserved','starting','bound','cleanup_pending','closed')),
  UNIQUE(request_id,user_id), FOREIGN KEY(request_id,user_id) REFERENCES personal_requests(request_id,user_id)
);
CREATE TABLE personal_runtime_claims (
  ticket TEXT PRIMARY KEY NOT NULL, owner_nonce TEXT NOT NULL, request_id TEXT NOT NULL, user_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
  phase TEXT NOT NULL CHECK(phase IN ('reserved','starting','bound','cleanup_pending','closed')),
  process_ref TEXT, connection_ref TEXT UNIQUE, created_at INTEGER NOT NULL, closed_at INTEGER,
  CHECK((phase='closed') = (closed_at IS NOT NULL)),
  CHECK(phase NOT IN ('starting','bound') OR process_ref IS NOT NULL),
  CHECK(phase<>'bound' OR connection_ref IS NOT NULL),
  UNIQUE(request_id,generation), FOREIGN KEY(request_id,user_id) REFERENCES personal_runtime_slots(request_id,user_id)
);
CREATE UNIQUE INDEX personal_runtime_occupation ON personal_runtime_claims(request_id) WHERE closed_at IS NULL;
CREATE TRIGGER personal_runtime_claim_immutable BEFORE UPDATE OF ticket,owner_nonce,request_id,user_id,generation,created_at ON personal_runtime_claims
BEGIN SELECT RAISE(ABORT, 'immutable runtime claim'); END;
CREATE TABLE personal_request_accounts (
  request_id TEXT NOT NULL, user_id TEXT NOT NULL, provider TEXT NOT NULL,
  generation INTEGER CHECK(generation IS NULL OR generation BETWEEN 1 AND 9007199254740991), identity_json TEXT,
  CHECK((generation IS NULL) = (identity_json IS NULL)),
  PRIMARY KEY(request_id,provider),
  FOREIGN KEY(request_id,user_id) REFERENCES personal_requests(request_id,user_id),
  FOREIGN KEY(user_id,provider) REFERENCES personal_accounts(user_id,provider)
);
CREATE TABLE personal_request_actions (
  request_id TEXT NOT NULL, action_id TEXT NOT NULL, provider TEXT NOT NULL, descriptor_json TEXT NOT NULL,
  PRIMARY KEY(request_id,action_id), UNIQUE(request_id,action_id,provider),
  FOREIGN KEY(request_id,provider) REFERENCES personal_request_accounts(request_id,provider)
);
CREATE TABLE personal_operations (
  operation_id TEXT PRIMARY KEY NOT NULL, request_id TEXT NOT NULL, call_id TEXT NOT NULL,
  admission_json TEXT NOT NULL, action_id TEXT NOT NULL, provider TEXT NOT NULL,
  catalog_revision INTEGER NOT NULL, descriptor_json TEXT NOT NULL, runtime_json TEXT NOT NULL,
  arguments_json TEXT NOT NULL, digest TEXT NOT NULL,
  binding_generation INTEGER CHECK(binding_generation IS NULL OR binding_generation BETWEEN 1 AND 9007199254740991),
  identity_json TEXT,
  approval_class TEXT NOT NULL CHECK(approval_class IN ('admission','caller_exact')),
  target_summary TEXT NOT NULL, effect_summary TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND 9007199254740991),
  created_at INTEGER NOT NULL, released_at INTEGER,
  CHECK((binding_generation IS NULL) = (identity_json IS NULL)),
  UNIQUE(request_id,call_id), UNIQUE(request_id,operation_id),
  FOREIGN KEY(request_id,provider) REFERENCES personal_request_accounts(request_id,provider),
  FOREIGN KEY(request_id,action_id,provider) REFERENCES personal_request_actions(request_id,action_id,provider)
);
CREATE TABLE personal_approvals (
  approval_id TEXT PRIMARY KEY NOT NULL, request_id TEXT NOT NULL, operation_id TEXT NOT NULL UNIQUE,
  operation_revision INTEGER NOT NULL, operation_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND 9007199254740991),
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','approved','consumed','rejected')),
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL CHECK(expires_at > created_at),
  FOREIGN KEY(request_id,operation_id) REFERENCES personal_operations(request_id,operation_id)
);
CREATE INDEX personal_approvals_request ON personal_approvals(request_id);
CREATE TABLE personal_provider_fences (
  user_id TEXT NOT NULL, provider TEXT NOT NULL, counter INTEGER NOT NULL CHECK(counter BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY(user_id,provider), FOREIGN KEY(user_id,provider) REFERENCES personal_accounts(user_id,provider)
);
CREATE TABLE personal_provider_claims (
  ticket TEXT PRIMARY KEY NOT NULL, owner_nonce TEXT NOT NULL,
  user_id TEXT NOT NULL, provider TEXT NOT NULL, fence INTEGER NOT NULL CHECK(fence BETWEEN 1 AND 9007199254740991),
  purpose TEXT NOT NULL CHECK(purpose IN ('auth','health','operation')),
  phase TEXT NOT NULL CHECK(phase IN ('reserved','armed','spawned','cleanup_pending','sealed','released')),
  cancel INTEGER NOT NULL DEFAULT 0 CHECK(cancel IN (0,1)),
  attempt_id TEXT, generation INTEGER CHECK(generation BETWEEN 0 AND 9007199254740991),
  created_at INTEGER NOT NULL, released_at INTEGER,
  CHECK((phase='released') = (released_at IS NOT NULL)),
  UNIQUE(user_id,provider,fence), FOREIGN KEY(user_id,provider) REFERENCES personal_provider_fences(user_id,provider)
);
CREATE UNIQUE INDEX personal_provider_occupation ON personal_provider_claims(user_id,provider) WHERE released_at IS NULL;
CREATE TABLE personal_process_intents (
  nonce TEXT PRIMARY KEY NOT NULL, ticket TEXT NOT NULL,
  request_id TEXT, operation_id TEXT, snapshot_json TEXT NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('armed','spawned','cleanup_pending','closed')),
  cancel INTEGER NOT NULL DEFAULT 0 CHECK(cancel IN (0,1)),
  supervisor_handle TEXT, armed_at INTEGER NOT NULL, closed_at INTEGER,
  os_pgid INTEGER CHECK(os_pgid IS NULL OR os_pgid > 1), os_start_fingerprint TEXT,
  os_boot_id TEXT, os_boot_time_ms INTEGER,
  CHECK((phase='closed') = (closed_at IS NOT NULL)),
  CHECK((request_id IS NULL) = (operation_id IS NULL)),
  FOREIGN KEY(ticket) REFERENCES personal_provider_claims(ticket),
  FOREIGN KEY(request_id,operation_id) REFERENCES personal_operations(request_id,operation_id)
);
CREATE UNIQUE INDEX personal_claim_pending_intent ON personal_process_intents(ticket) WHERE closed_at IS NULL;
CREATE UNIQUE INDEX personal_operation_intent ON personal_process_intents(operation_id) WHERE operation_id IS NOT NULL;
CREATE TRIGGER personal_claim_immutable BEFORE UPDATE OF ticket,owner_nonce,user_id,provider,fence,purpose ON personal_provider_claims
BEGIN SELECT RAISE(ABORT, 'immutable claim'); END;
CREATE TRIGGER personal_intent_immutable BEFORE UPDATE OF nonce,ticket,request_id,operation_id,snapshot_json,armed_at ON personal_process_intents
BEGIN SELECT RAISE(ABORT, 'immutable intent'); END;
CREATE TABLE personal_auth_sessions (
  session_id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, provider TEXT NOT NULL CHECK(provider IN ('a1','dws','github')),
  attempt_id TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
  ticket TEXT NOT NULL UNIQUE REFERENCES personal_provider_claims(ticket),
  status TEXT NOT NULL CHECK(status IN ('active','completed','cancelled','failed','expired')),
  error_code TEXT, created_at INTEGER NOT NULL, deadline INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND 9007199254740991),
  CHECK(deadline > created_at AND deadline - created_at <= 900000)
);
CREATE UNIQUE INDEX personal_auth_session_live ON personal_auth_sessions(user_id,provider) WHERE status='active';

CREATE TABLE personal_schedules (
  schedule_id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, owner_account_id TEXT NOT NULL, agent_id TEXT NOT NULL,
  message TEXT NOT NULL, schedule_json TEXT NOT NULL, timezone TEXT NOT NULL, destination_json TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
  next_run_at INTEGER, last_fired_at INTEGER, created_from_request_id TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
);
CREATE INDEX personal_schedules_due ON personal_schedules(enabled,next_run_at);
CREATE INDEX personal_schedules_user ON personal_schedules(user_id,deleted_at);
CREATE TABLE personal_schedule_runs (
  schedule_id TEXT NOT NULL REFERENCES personal_schedules(schedule_id), scheduled_for INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('pending','created','skipped')), request_id TEXT, reason TEXT, created_at INTEGER NOT NULL,
  PRIMARY KEY(schedule_id, scheduled_for)
);

CREATE TABLE agent_calls (
  call_id TEXT PRIMARY KEY NOT NULL, chain_id TEXT NOT NULL, user_id TEXT NOT NULL,
  parent_request_id TEXT NOT NULL, parent_tool_call_id TEXT NOT NULL,
  child_kind TEXT NOT NULL CHECK(child_kind IN ('personal','a2a')), child_request_id TEXT,
  remote_task_id TEXT, remote_context_id TEXT,
  caller_owner_account_id TEXT NOT NULL, caller_agent_id TEXT NOT NULL,
  target_owner_account_id TEXT NOT NULL, target_agent_id TEXT NOT NULL,
  depth INTEGER NOT NULL CHECK(depth BETWEEN 1 AND 16),
  path_json TEXT NOT NULL CHECK(json_valid(path_json) AND json_type(path_json)='array'),
  state TEXT NOT NULL CHECK(state IN ('submitted','running','input_required','auth_required','completed','failed','cancelled','unknown')),
  reason TEXT, result_text TEXT, question TEXT,
  deadline_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(parent_request_id, parent_tool_call_id)
);
CREATE INDEX agent_calls_parent ON agent_calls(user_id,parent_request_id);
CREATE INDEX agent_calls_child ON agent_calls(child_request_id);
CREATE INDEX agent_calls_chain ON agent_calls(chain_id);
CREATE TABLE agent_messages (
  message_id TEXT PRIMARY KEY NOT NULL, call_id TEXT NOT NULL REFERENCES agent_calls(call_id), user_id TEXT NOT NULL,
  protocol_message_id TEXT, direction TEXT NOT NULL CHECK(direction IN ('to_child','from_child')),
  purpose TEXT NOT NULL CHECK(purpose IN ('request','question','reply','result','rework','cancel')),
  reply_to_message_id TEXT, text TEXT NOT NULL, seq INTEGER NOT NULL CHECK(seq >= 1), created_at INTEGER NOT NULL,
  UNIQUE(call_id, seq)
);
CREATE TABLE agent_waiters (
  waiter_id TEXT PRIMARY KEY NOT NULL, call_id TEXT NOT NULL REFERENCES agent_calls(call_id),
  parent_request_id TEXT NOT NULL, parent_run_round INTEGER NOT NULL, tool_call_id TEXT NOT NULL, deadline_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','consumed','expired','invalidated')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX agent_waiters_call ON agent_waiters(call_id,state);
CREATE INDEX agent_waiters_parent ON agent_waiters(parent_request_id,state);
-- Artifact revisions: S1 only creates the table; the artifact API arrives with the artifact slice.
CREATE TABLE agent_artifacts (
  artifact_id TEXT NOT NULL, revision_id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, producer_request_id TEXT NOT NULL,
  call_id TEXT REFERENCES agent_calls(call_id), kind TEXT NOT NULL, name TEXT NOT NULL, media_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0), sha256 TEXT NOT NULL, storage_ref TEXT NOT NULL,
  source_json TEXT CHECK(source_json IS NULL OR json_valid(source_json)),
  supersedes_revision_id TEXT, derived_from_revision_id TEXT,
  state TEXT NOT NULL CHECK(state IN ('pending','available','expired','revoked')),
  retention_until INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX agent_artifacts_artifact ON agent_artifacts(artifact_id);
CREATE INDEX agent_artifacts_user ON agent_artifacts(user_id,producer_request_id);

CREATE TABLE a2a_inbound_tasks (
  task_id TEXT PRIMARY KEY NOT NULL, context_id TEXT NOT NULL, token_id TEXT NOT NULL, user_id TEXT NOT NULL,
  owner_account_id TEXT NOT NULL, agent_id TEXT NOT NULL, request_id TEXT UNIQUE, message_id TEXT NOT NULL,
  task_json TEXT NOT NULL CHECK(json_valid(task_json)), state TEXT NOT NULL,
  projected_read_seq INTEGER NOT NULL DEFAULT 0, terminal_projected INTEGER NOT NULL DEFAULT 0 CHECK(terminal_projected IN (0,1)),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(token_id, owner_account_id, agent_id, message_id)
);
CREATE INDEX a2a_inbound_token ON a2a_inbound_tasks(token_id, created_at);
CREATE INDEX a2a_inbound_request ON a2a_inbound_tasks(request_id);

ALTER TABLE agent_artifacts ADD COLUMN description TEXT NOT NULL DEFAULT '';
CREATE TABLE agent_artifact_grants (
  revision_id TEXT NOT NULL REFERENCES agent_artifacts(revision_id), grantee_request_id TEXT NOT NULL,
  permission TEXT NOT NULL CHECK(permission='read'), source TEXT NOT NULL CHECK(source IN ('producer','call_input','call_result','manual','handoff')),
  call_id TEXT, granted_at INTEGER NOT NULL, revoked_at INTEGER, PRIMARY KEY(revision_id, grantee_request_id)
);
CREATE INDEX agent_artifact_grants_grantee ON agent_artifact_grants(grantee_request_id);

CREATE TABLE a2a_artifact_links (
  link_id TEXT PRIMARY KEY NOT NULL, token_digest TEXT NOT NULL UNIQUE, revision_id TEXT NOT NULL REFERENCES agent_artifacts(revision_id),
  client_token_id TEXT NOT NULL, task_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER
);
CREATE INDEX a2a_artifact_links_revision ON a2a_artifact_links(revision_id);
ALTER TABLE a2a_inbound_tasks ADD COLUMN projected_revisions_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE agent_calls ADD COLUMN external_refs_json TEXT NOT NULL DEFAULT '[]';

ALTER TABLE agent_calls ADD COLUMN remote_card_url TEXT;
ALTER TABLE agent_calls ADD COLUMN remote_auth TEXT CHECK(remote_auth IS NULL OR remote_auth IN ('none','bearer'));
ALTER TABLE agent_calls ADD COLUMN remote_reconciled_at INTEGER;
ALTER TABLE agent_calls ADD COLUMN remote_reconcile_reason TEXT;

ALTER TABLE agent_messages ADD COLUMN parts_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(parts_json));
ALTER TABLE personal_requests ADD COLUMN team_context_json TEXT;
PRAGMA user_version = 17;
