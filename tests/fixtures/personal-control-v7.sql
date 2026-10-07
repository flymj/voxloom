
CREATE TABLE personal_accounts (
  user_id TEXT NOT NULL, provider TEXT NOT NULL CHECK(provider IN ('a1','dws')),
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
  session_id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, provider TEXT NOT NULL CHECK(provider IN ('a1','dws')),
  attempt_id TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
  ticket TEXT NOT NULL UNIQUE REFERENCES personal_provider_claims(ticket),
  status TEXT NOT NULL CHECK(status IN ('active','completed','cancelled','failed','expired')),
  error_code TEXT, created_at INTEGER NOT NULL, deadline INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND 9007199254740991),
  CHECK(deadline > created_at AND deadline - created_at <= 900000)
);
CREATE UNIQUE INDEX personal_auth_session_live ON personal_auth_sessions(user_id,provider) WHERE status='active';
PRAGMA user_version = 7;
