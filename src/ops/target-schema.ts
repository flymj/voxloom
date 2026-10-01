/**
 * Additive account-registry DDL. The caller owns migration/schema_meta and the
 * existing agents(agent_id, enabled) and audit tables. Safe to exec repeatedly.
 * Retired targets and unbound pairs are tombstones: never purge/reseed their
 * versions. Agent existence is checked in the DAL, with no cascade erasing epochs.
 */
export const EXECUTION_TARGET_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS execution_targets(
  target_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  transport TEXT NOT NULL CHECK(transport='ssh'),
  host TEXT NOT NULL,
  ssh_user TEXT NOT NULL,
  port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535),
  credential_ref TEXT NOT NULL,
  host_key_policy TEXT NOT NULL CHECK(host_key_policy IN ('strict','accept-new')),
  known_hosts_ref TEXT,
  host_key_fingerprints_json TEXT NOT NULL CHECK(json_valid(host_key_fingerprints_json)),
  default_cwd TEXT NOT NULL,
  enforcement TEXT NOT NULL CHECK(enforcement IN ('restricted_ro','supervised')),
  path_scopes_json TEXT NOT NULL CHECK(json_valid(path_scopes_json)),
  limits_json TEXT NOT NULL CHECK(json_valid(limits_json)),
  attestation_interval_days INTEGER NOT NULL DEFAULT 7 CHECK(attestation_interval_days BETWEEN 1 AND 365),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  config_version INTEGER NOT NULL CHECK(config_version BETWEEN 1 AND 9007199254740991),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  retired_at INTEGER,
  enforcement_attestation_json TEXT CHECK(enforcement_attestation_json IS NULL OR json_valid(enforcement_attestation_json)),
  CHECK(retired_at IS NULL OR enabled=0)
);
CREATE TABLE IF NOT EXISTS agent_target_bindings(
  binding_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  target_id TEXT NOT NULL REFERENCES execution_targets(target_id) ON DELETE RESTRICT,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  unbound_at INTEGER,
  UNIQUE(agent_id,target_id),
  CHECK(unbound_at IS NULL OR enabled=0)
);
CREATE INDEX IF NOT EXISTS idx_agent_target_bindings_target ON agent_target_bindings(target_id,unbound_at);
`;
