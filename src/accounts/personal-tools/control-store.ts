import { type DwsDirectoryIssue, dwsDirectoryIssue } from "./native-dws-directory-issues.ts";
import { NATIVE_DWS_SCHEMA, verifiedNativeDwsFacts, type NativeDwsInventory, type NativeDwsProfileHost, type NativeDwsProfileFact } from "./native-dws-profiles.ts";
import { dwsSlotForTaskSource } from "./twin-source-dws.ts";
import { dwsSlotForIdentity, isDwsSlot, packageForSlot, resolveDwsSlot } from "./dws-connections.ts";
import { QcaOutboundAdapter, type QcaOutboundOptions } from "./qca-outbound.ts";
import { log } from "../../observability/logger.ts";
import {TwinReceipts, type TwinInstanceKnowledgePreparer} from './digital-twin/receipts.ts';
import {TwinInstanceCatchupStore} from './digital-twin/instance-catchup-store.ts';
import {TwinInstances} from './digital-twin/instances.ts';
import {TwinMonitorRunner, type TwinMonitorRunnerOptions} from './digital-twin/monitor-runner.ts';
import {TwinMonitorStore} from './digital-twin/monitor-store.ts';
import { runOfflineTwinUpgrade,runOfflineTwinAdditiveUpgrade,migrateTwins36To37WithKnowledge,TWIN_KNOWLEDGE_SELECTION_SCHEMA } from './digital-twin/offline-upgrade-gate.ts';
import { migrateTwins35To36, migrateTwins37To38, twin35MigrationPolicy, TWIN_MONITOR_SCHEMA, TWIN_INSTANCE_INSTRUCTION_SCHEMA } from './digital-twin/multi-migration.ts';
import { twin36MigrationPolicy } from './digital-twin/knowledge-migration.ts';
import { historyArgv } from './digital-twin/history-parser.ts';
import {TWIN_CATCHUP_SCHEMA, type TwinCatchupWindow} from "./digital-twin/catchup-store.ts";
import { LoopStore } from "../../loops/store.ts";
import { TaskParkStore } from "./park-store.ts";
import { TransferStore, type TransferredRun } from "./transfer-store.ts";
import { ChangeStore } from "./change-store.ts";
import { TWIN_SCHEMA, TWIN_TRANSPORT_SCHEMA, TWIN_DELIVERY_SCHEMA, TWIN_NOTICE_SCHEMA, TwinStore } from "./digital-twin/store.ts";
import { groupSearchArgv, validGroupSearchCursor } from "./digital-twin/group-search-page.ts";
import { DWS_CONTRACT_PROBES, DWS_RECORDED_CLEANUP_PROBES } from "./digital-twin/contract-probes.ts";
import {twinReplyArgv,type TwinReplyDialect} from "./digital-twin/reply-dialect.ts";
import type { TwinSendInput } from "./digital-twin/dws-port.ts";
import { probeProcessGroup, readBootIdentity, readProcessIdentity } from "./process-evidence.ts";
import { publicConversationSchema, type PublicConversation } from "./channel-public-context.ts";
import { installationRunContextSchema, type InstallationRunContext } from "../../conversations/run-policy.ts";
import { PLUGIN_PREPARATIONS_SCHEMA, PLUGIN_SNAPSHOTS_SCHEMA, PluginSnapshotStore } from "./plugin-snapshots.ts";
import type { PluginId, PluginResourceSelection } from "../../plugins/model.ts";
import { PLUGIN_INSTALLATIONS_SCHEMA, PluginInstallationStore } from "./plugin-installations.ts";
import { Database } from "bun:sqlite";
import { PLUGIN_REGISTRY_SCHEMA, PLUGIN_DEPENDENCIES_SCHEMA, PluginRegistryStore } from "../../plugins/registry-store.ts";
import { PluginRegistry } from "../../plugins/registry.ts";
import { PluginReferences } from "../../plugins/references.ts";
import { createHash, randomUUID } from "node:crypto";
import { isAsyncFunction, isProxy } from "node:util/types";
import { closeSync, constants, lstatSync, mkdirSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, normalize, parse } from "node:path";
import { preparePersonalAction } from "./actions.ts";
import { A2aToolGrantStore } from "./a2a-tool-grants.ts";
import { A2A_ARTIFACT_V13_SCHEMA, A2A_INBOUND_SCHEMA, A2aArtifactLinkStore, A2aInboundStore } from "./a2a-inbound-store.ts";
import { A2A_OUTBOUND_V14_SCHEMA, HANDOFF_V16_SCHEMA, MESSAGE_PARTS_V15_SCHEMA, PERSONAL_ARTIFACT_V12_SCHEMA, PERSONAL_COLLABORATION_SCHEMA, PersonalCollaborationStore } from "./collaboration-store.ts";
import { ArtifactStore, type ArtifactStoreOptions } from "./artifact-store.ts";
import { PERSONAL_SCHEDULE_SCHEMA, SCHEDULE_DELIVERY_SCHEMA, PersonalScheduleStore } from "./schedule-store.ts";
import { PersonalWatchStore } from "./watch-store.ts";
import { PersonalWakeStore } from "./wake-store.ts";
import { SCHEDULE_EXECUTION_SOURCE_SCHEMA } from "./schedule-source.ts";
import { isRehearsalSource, PERSONAL_ACTION_CATALOG_REVISION, type PersonalAccountPin, type PersonalAccountView, type PersonalAuthSessionRecord, type PersonalAuthSessionStatus,
  type PersonalActionId, type PersonalAdmissionInput, type PersonalApprovalClass, type PersonalApprovalView,
  type PersonalAuthoritativeOperation, type PersonalAuthoritativeRequest, type PersonalCandidate,
  type PersonalCapability, type PersonalControlStoreOptions, type PersonalExternalIdentity,
  type PersonalClaimAuthority, type PersonalHealthResult, type PersonalProcessIntent,
  type PersonalProviderClaim, type PersonalProviderPurpose,
  type PersonalOperationInput, type PersonalOperationView, type PersonalProvider, type PersonalRequestAgent,
  type PersonalRequestSource, type PersonalRevoke, type PersonalRuntimeAssignment, type PersonalTaskPolicy,
  type PersonalRuntimeClaim, type PersonalRuntimeConnectionScope, type PersonalRuntimeFence, type PersonalRuntimeLogicalIds,
  type PersonalAdmittedRequest } from "./model.ts";
import { PersonalControlError, catalogAction, fail, fields, guarded, integer, next, provider, PROVIDERS, text,
  legacyCapabilityIds, unavailableCapabilities, uuid, validateAdmission, validateCapabilities, validateIdentity,
  validateOperation, validateRuntime, type FrozenAction } from "./control-validation.ts";
export { PersonalControlError } from "./control-validation.ts";

/** Host-only proof that a twin send did not claim, arm or launch a process. */
export class TwinSendBusyError extends PersonalControlError {
  constructor() { super("CONFLICT"); this.name = "TwinSendBusyError"; }
}

/** Fixed refusal reasons of the operator recovery path; never carries identifiers or paths. */
export type PersonalRecoveryReason = "NOTHING_TO_RECOVER" | "EVIDENCE_MISMATCH" | "PROCESS_NOT_VERIFIED_GONE" | "UNSUPPORTED_CLAIM"
  | "STORE_NEEDS_MIGRATION" | "STORE_BUSY";
export class PersonalRecoveryError extends PersonalControlError {
  constructor(readonly reason: PersonalRecoveryReason) { super(reason === "NOTHING_TO_RECOVER" ? "NOT_FOUND" : "CONFLICT"); this.name = "PersonalRecoveryError"; }
}
/** OS evidence of a spawned process, captured by the trusted host right after spawn. Recovery-only, never a public DTO. */
export interface PersonalProcessEvidence {
  /** Process group id (the leader's pid; Runtime spawns every child detached into its own group). */
  pgid: number;
  /** Opaque start-time fingerprint of the group leader (see process-evidence.ts). */
  startFingerprint: string;
  /** Linux boot_id when readable, else null. */
  bootId: string | null;
  bootTimeMs: number;
}
/** What the store durably records about one occupied provider claim. Supervisor handles are opaque; OS evidence is optional. */
export interface PersonalRecoveryPlan {
  ticket: string; purpose: PersonalProviderPurpose; claimCreatedAt: number;
  sessionId: string | null; candidateGeneration: number | null;
  /** Open (not positively closed) intents only. `supervisorHandle` is an opaque Runtime handle, never an OS id. */
  intents: Array<{ nonce: string; supervisorHandle: string | null; armedAt: number; osPgid: number | null;
    osStartFingerprint: string | null; osBootId: string | null; osBootTimeMs: number | null }>;
}
/** Caller-supplied evidence. The store re-derives the ordering from its own records and refuses any mismatch. */
export interface PersonalRecoveryEvidence {
  ticket: string;
  /** Start of the current boot (ms). Every process recorded here must have been armed before it. */
  bootTimeMs: number;
  /** Boot id observed now (Linux boot_id), or null/absent when unreadable. */
  bootId?: string | null;
  processes: Array<{
    nonce: string; supervisorHandle: string | null;
    /** Echo of the recorded evidence; the store refuses any difference. Absent means null. */
    osPgid?: number | null; osStartFingerprint?: string | null;
    /** Observation made now by the operator command: did `kill(-pgid, 0)` report ESRCH ("gone") or not ("present", incl. EPERM)? */
    group?: "gone" | "present";
    /** Start fingerprint of the process that currently owns the leader pid; null when no such process exists. */
    leaderFingerprint?: string | null;
  }>;
}
export interface PersonalRecoveryResult { generations: number[]; sessionId: string | null; intentsClosed: number }
/** Dry-run result of the read-only path: what the real open would additionally do to live auth sessions. */
export interface PersonalRecoveryDryRun extends PersonalRecoveryResult { sessionsExpiredOnOpen: number }

const APPROVAL_TTL = 600_000;
/**
 * Step 3: a request whose run does not wait live (the park path) may be pending longer than a held run would be. Only the PENDING
 * review gets this window; once the owner approves, validity is clamped to APPROVAL_TTL from the decision (see `approve`).
 */
const MAX_PENDING_APPROVAL_TTL = 72 * 3_600_000;
// Bun/Node isAsyncFunction misses bound async functions, which retain this prototype.
const ASYNC_FUNCTION_PROTOTYPE: object = Object.getPrototypeOf(async () => {});
function statIfPresent(path: string) {
  try { return lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
/** Startup refusals of the personal storage name the path and the rule, never anything from inside it. The HTTP layer never reads this message. */
function unsafeStorage(path: string, problem: string, fix?: string): never {
  throw new PersonalControlError("INVALID_INPUT", `Unsafe personal storage ${path}: ${problem}.${fix === undefined ? "" : ` Fix: ${fix}`}`);
}
const modeOf = (stat: { mode: number }): string => `0${(stat.mode & 0o777).toString(8)}`;
function privateFile(path: string): void {
  const stat = statIfPresent(path);
  if (stat === null) return;
  const uid = process.getuid?.();
  if (stat.isSymbolicLink() || !stat.isFile()) unsafeStorage(path, "must be a regular file, not a symlink or directory");
  if (stat.nlink !== 1) unsafeStorage(path, `must have exactly one hard link (found ${stat.nlink})`);
  if (stat.uid !== uid) unsafeStorage(path, `must be owned by uid ${uid} (found uid ${stat.uid})`, `chown ${uid} '${path}'`);
  if ((stat.mode & 0o777) !== 0o600) unsafeStorage(path, `must have mode 0600 (found ${modeOf(stat)})`, `chmod 600 '${path}'`);
}
export function assertPersonalPlatformStorageRoot(platformRoot: string): void {
  // Root must already exist. Never normalize request input into a trusted root or repair permissions.
  text(platformRoot, 4096);
  if (!isAbsolute(platformRoot) || normalize(platformRoot) !== platformRoot || platformRoot === parse(platformRoot).root) unsafeStorage(platformRoot, "the data directory must be a normalized absolute path other than the filesystem root");
  const segments = platformRoot.slice(parse(platformRoot).root.length).split("/");
  if (segments.includes("users") || segments.includes("chat-sandboxes")) unsafeStorage(platformRoot, "the platform data directory path must not contain a 'users' or 'chat-sandboxes' segment");
  let prefix = parse(platformRoot).root;
  for (const segment of segments) {
    prefix = join(prefix, segment);
    const stat = statIfPresent(prefix);
    if (!stat) unsafeStorage(prefix, "does not exist");
    if (stat.isSymbolicLink() || !stat.isDirectory()) unsafeStorage(prefix, "must be a real directory; a symlink or file is not accepted anywhere on the data directory path");
    // Shared mount ancestors are valid. Ownership and permissions apply to the storage root itself below.
  }
  if (realpathSync(platformRoot) !== platformRoot) unsafeStorage(platformRoot, `must be given by its real path (it resolves to ${realpathSync(platformRoot)})`);
  const rootStat = lstatSync(platformRoot), uid = process.getuid?.();
  if (rootStat.uid !== uid) unsafeStorage(platformRoot, `must be owned by uid ${uid} (found uid ${rootStat.uid})`, `chown ${uid} '${platformRoot}'`);
  if ((rootStat.mode & 0o022) !== 0) unsafeStorage(platformRoot, `must not be group- or world-writable (found mode ${modeOf(rootStat)})`, `chmod go-w '${platformRoot}'`);
}
function storagePath(platformRoot: string, readOnly = false): string {
  assertPersonalPlatformStorageRoot(platformRoot);
  const control = join(platformRoot, "control");
  if (!statIfPresent(control) && readOnly) fail("UNAVAILABLE"); // the read-only path never creates anything
  if (!statIfPresent(control)) {
    try { mkdirSync(control, { mode: 0o700 }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const controlStat = lstatSync(control), uid = process.getuid?.();
  if (controlStat.isSymbolicLink() || !controlStat.isDirectory()) unsafeStorage(control, "must be a real directory, not a symlink or file");
  if (controlStat.uid !== uid) unsafeStorage(control, `must be owned by uid ${uid} (found uid ${controlStat.uid})`, `chown ${uid} '${control}'`);
  if ((controlStat.mode & 0o777) !== 0o700) unsafeStorage(control, `must have mode 0700 (found ${modeOf(controlStat)})`, `chmod 700 '${control}'`);
  const path = join(control, "personal-tools.sqlite");
  for (const suffix of ["", "-wal", "-shm", "-journal"]) privateFile(path + suffix);
  if (!statIfPresent(path) && readOnly) fail("UNAVAILABLE");
  if (!statIfPresent(path)) {
    try {
      const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      closeSync(fd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  privateFile(path);
  return path;
}

// Migrations preserve prior rows from v4 onward; v1/v2/v3 and unknown versions are never
// dropped or silently reinterpreted. v18 adds global packages; v19 adds personal installations; v20 pins deployment resources and document admission.
const SCHEMA_V8 = `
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
PRAGMA user_version = 8;
`;
/** v4 -> v5: SQLite cannot alter a CHECK, so rebuild only personal_approvals. Nothing references it. */
const MIGRATE_V4_TO_V5 = `
CREATE TABLE personal_approvals_v5 (
  approval_id TEXT PRIMARY KEY NOT NULL, request_id TEXT NOT NULL, operation_id TEXT NOT NULL UNIQUE,
  operation_revision INTEGER NOT NULL, operation_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND 9007199254740991),
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','approved','consumed','rejected')),
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL CHECK(expires_at > created_at),
  FOREIGN KEY(request_id,operation_id) REFERENCES personal_operations(request_id,operation_id)
);
INSERT INTO personal_approvals_v5(approval_id,request_id,operation_id,operation_revision,operation_json,revision,state,created_at,expires_at)
  SELECT approval_id,request_id,operation_id,operation_revision,operation_json,revision,state,created_at,expires_at FROM personal_approvals;
DROP TABLE personal_approvals;
ALTER TABLE personal_approvals_v5 RENAME TO personal_approvals;
CREATE INDEX personal_approvals_request ON personal_approvals(request_id);
PRAGMA user_version = 5;
`;
/** v5 -> v6: purely additive durable auth-session fence. */
const MIGRATE_V5_TO_V6 = `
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
PRAGMA user_version = 6;
`;
/** v6 -> v7: purely additive OS process evidence for operator recovery (all nullable; absent for older intents). */
const MIGRATE_V6_TO_V7 = `
ALTER TABLE personal_process_intents ADD COLUMN os_pgid INTEGER CHECK(os_pgid IS NULL OR os_pgid > 1);
ALTER TABLE personal_process_intents ADD COLUMN os_start_fingerprint TEXT;
ALTER TABLE personal_process_intents ADD COLUMN os_boot_id TEXT;
ALTER TABLE personal_process_intents ADD COLUMN os_boot_time_ms INTEGER;
PRAGMA user_version = 7;
`;
/** v7 -> v8: preserve every account/session while extending the provider CHECK. */
const MIGRATE_V7_TO_V8 = `
PRAGMA defer_foreign_keys=ON;
CREATE TEMP TABLE account_migration AS SELECT * FROM personal_accounts;
DROP TABLE personal_accounts;
${SCHEMA_V8.slice(SCHEMA_V8.indexOf("CREATE TABLE personal_accounts"), SCHEMA_V8.indexOf("CREATE TABLE personal_requests"))}
INSERT INTO personal_accounts SELECT * FROM account_migration;
DROP TABLE account_migration;
CREATE TEMP TABLE auth_migration AS SELECT * FROM personal_auth_sessions;
DROP TABLE personal_auth_sessions;
${SCHEMA_V8.slice(SCHEMA_V8.indexOf("CREATE TABLE personal_auth_sessions"), SCHEMA_V8.indexOf("PRAGMA user_version"))}
INSERT INTO personal_auth_sessions SELECT * FROM auth_migration;
DROP TABLE auth_migration;
PRAGMA user_version=8;
`;
/** v8 -> v9: purely additive personal schedules. */
const MIGRATE_V8_TO_V9 = `${PERSONAL_SCHEDULE_SCHEMA}
PRAGMA user_version = 9;
`;
/** The v9 schema, exported for migration tests only. */
export const SCHEMA_V9 = SCHEMA_V8.replace("PRAGMA user_version = 8;", PERSONAL_SCHEDULE_SCHEMA + "PRAGMA user_version = 9;");
/** v9 -> v10: purely additive agent collaboration (calls, messages, waiters, artifact revisions). */
const MIGRATE_V9_TO_V10 = `${PERSONAL_COLLABORATION_SCHEMA}
PRAGMA user_version = 10;
`;
/** The v10 schema, exported for migration tests only. */
export const SCHEMA_V10 = SCHEMA_V9.replace("PRAGMA user_version = 9;", PERSONAL_COLLABORATION_SCHEMA + "PRAGMA user_version = 10;");
/** v10 -> v11: purely additive inbound A2A task records. */
const MIGRATE_V10_TO_V11 = `${A2A_INBOUND_SCHEMA}
PRAGMA user_version = 11;
`;
/** The v11 schema, exported for migration tests only. */
export const SCHEMA_V11 = SCHEMA_V10.replace("PRAGMA user_version = 10;", A2A_INBOUND_SCHEMA + "PRAGMA user_version = 11;");
/** v11 -> v12: purely additive artifact description and per-revision read grants. */
const MIGRATE_V11_TO_V12 = `${PERSONAL_ARTIFACT_V12_SCHEMA}
PRAGMA user_version = 12;
`;
/** The v12 schema, exported for migration tests only. */
export const SCHEMA_V12 = SCHEMA_V11.replace("PRAGMA user_version = 11;", PERSONAL_ARTIFACT_V12_SCHEMA + "PRAGMA user_version = 12;");
/** v12 -> v13: purely additive A2A artifact exchange (download links, projected revisions, external references). */
const MIGRATE_V12_TO_V13 = `${A2A_ARTIFACT_V13_SCHEMA}
PRAGMA user_version = 13;
`;
/** The v13 schema, exported for migration tests only. */
export const SCHEMA_V13 = SCHEMA_V12.replace("PRAGMA user_version = 12;", A2A_ARTIFACT_V13_SCHEMA + "PRAGMA user_version = 13;");
/** v13 -> v14: purely additive outbound A2A restart resilience (remote target and reconcile marks on agent_calls). */
const MIGRATE_V13_TO_V14 = `${A2A_OUTBOUND_V14_SCHEMA}
PRAGMA user_version = 14;
`;
/** The v14 schema, exported for migration tests only. */
export const SCHEMA_V14 = SCHEMA_V13.replace("PRAGMA user_version = 13;", A2A_OUTBOUND_V14_SCHEMA + "PRAGMA user_version = 14;");
/** v14 -> v15: purely additive structured message parts. */
const MIGRATE_V14_TO_V15 = `${MESSAGE_PARTS_V15_SCHEMA}
PRAGMA user_version = 15;
`;
/** The v15 schema, exported for migration tests only. */
export const SCHEMA_V15 = SCHEMA_V14.replace("PRAGMA user_version = 14;", MESSAGE_PARTS_V15_SCHEMA + "PRAGMA user_version = 15;");
/** v15 -> v16: grants accept source 'handoff' (table rebuild). */
const MIGRATE_V15_TO_V16 = `${HANDOFF_V16_SCHEMA}
PRAGMA user_version = 16;
`;
// A fresh store takes the final CHECK directly instead of replaying the rebuild.
/** The v16 schema (a fresh store at the time), exported for migration tests only. */
export const SCHEMA_V16 = SCHEMA_V15.replace("source IN ('producer','call_input','call_result','manual')", "source IN ('producer','call_input','call_result','manual','handoff')")
  .replace("PRAGMA user_version = 15;", "PRAGMA user_version = 16;");
/** v16 -> v17: the versioned team-context envelope of a request (design 2026-10-10 §4.2). Old rows keep SQL NULL: never backfilled. */
const MIGRATE_V16_TO_V17 = `ALTER TABLE personal_requests ADD COLUMN team_context_json TEXT;
PRAGMA user_version = 17;`;
const NO_TEAM_ENVELOPE = '{"schemaVersion":1,"team":null}';
const MIGRATE_V17_TO_V18 = `${PLUGIN_REGISTRY_SCHEMA}\nPRAGMA user_version = 18;`;
/** Prior/current schemas exported for additive migration tests only. */
export const SCHEMA_V17 = SCHEMA_V16.replace("PRAGMA user_version = 16;", MIGRATE_V16_TO_V17);
export const SCHEMA_V18 = SCHEMA_V17.replace("PRAGMA user_version = 17;", MIGRATE_V17_TO_V18);
const GENERIC_PROVIDER_SCHEMA = SCHEMA_V18.replaceAll(" CHECK(provider IN ('a1','dws','github'))", "");
export const SCHEMA_V19 = GENERIC_PROVIDER_SCHEMA.replace("PRAGMA user_version = 18;", PLUGIN_INSTALLATIONS_SCHEMA + "PRAGMA user_version = 19;");
export const SCHEMA_V20 = SCHEMA_V19.replace("PRAGMA user_version = 19;", PLUGIN_DEPENDENCIES_SCHEMA + "PRAGMA user_version = 20;");
export interface PluginClaimCapture {
  /** Local-only authority for fixed digital-twin operations on an independently verified OS org.
   * Never an installed plugin grant, never valid for auth, generic wrappers or delegated CLI. */
  nativeTwinGeneration?: number;
  selection: PluginResourceSelection; commandsReady: boolean;
  grantGeneration: number | null; config: Record<string,string|boolean>; capabilities: string[];
}
const PLUGIN_AUTH_SCHEMA = `
CREATE TABLE personal_plugin_claim_resources (
 ticket TEXT PRIMARY KEY REFERENCES personal_provider_claims(ticket), capture_json TEXT NOT NULL
);
CREATE TABLE personal_plugin_binding_resources (
 user_id TEXT NOT NULL, plugin_id TEXT NOT NULL, generation INTEGER NOT NULL, capture_json TEXT NOT NULL,
 PRIMARY KEY(user_id,plugin_id,generation)
);`;
export const SCHEMA_V21 = SCHEMA_V20.replace("PRAGMA user_version = 20;", PLUGIN_AUTH_SCHEMA + "PRAGMA user_version = 21;");
export const SCHEMA_V22 = SCHEMA_V21.replace("PRAGMA user_version = 21;", PLUGIN_SNAPSHOTS_SCHEMA + "PRAGMA user_version = 22;");
export const SCHEMA_V23 = SCHEMA_V22.replace("PRAGMA user_version = 22;", PLUGIN_PREPARATIONS_SCHEMA + "PRAGMA user_version = 23;");
/** v23 -> v24: who asked for the run (`authority.requester`, no display names), for every requester kind. Old rows keep SQL NULL. */
const MIGRATE_V23_TO_V24 = "ALTER TABLE personal_requests ADD COLUMN requester_json TEXT;PRAGMA user_version=24;";
/** Same migration, tolerant of a file that already has the column (a database rebuilt from a newer schema down to an older version). */
function migrateRequesterColumn(db: Database): void {
  const has = db.query<{ name: string }, []>("PRAGMA table_info(personal_requests)").all().some(column => column.name === "requester_json");
  db.exec(has ? "PRAGMA user_version=24;" : MIGRATE_V23_TO_V24);
}
export const SCHEMA_V24 = SCHEMA_V23.replace("PRAGMA user_version = 23;", MIGRATE_V23_TO_V24);
function migrateScheduleDelivery(db: Database): void {
  const columns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(personal_schedule_runs)").all().map(column => column.name));
  for (const statement of SCHEDULE_DELIVERY_SCHEMA.trim().split(";").filter(Boolean)) {
    const name = /ADD COLUMN (\w+)/u.exec(statement)?.[1];
    if (name && !columns.has(name)) db.exec(statement);
  }
  db.exec("PRAGMA user_version=25;");
}
export const SCHEMA_V25 = SCHEMA_V24.replace("PRAGMA user_version=24;", SCHEDULE_DELIVERY_SCHEMA + "PRAGMA user_version=25;");
function migrateScheduleSources(db: Database): void {
  for (const table of ["personal_schedules", "personal_schedule_runs"]) {
    if (!db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().some(column => column.name === "execution_source_json")) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN execution_source_json TEXT;`);
    }
  }
  db.exec("PRAGMA user_version=26;");
}
export const SCHEMA_V26 = SCHEMA_V25.replace("PRAGMA user_version=25;", SCHEDULE_EXECUTION_SOURCE_SCHEMA + "PRAGMA user_version=26;");
const TWIN_STREAM_SCHEMA = `
ALTER TABLE personal_provider_claims ADD COLUMN claim_kind TEXT NOT NULL DEFAULT 'ordinary' CHECK(claim_kind IN ('ordinary','twin_stream'));
ALTER TABLE personal_provider_claims ADD COLUMN stream_slot TEXT CHECK((claim_kind='ordinary' AND stream_slot IS NULL) OR (claim_kind='twin_stream' AND stream_slot IS NOT NULL));
CREATE TABLE personal_twin_stream_fences (user_id TEXT NOT NULL, provider TEXT NOT NULL, counter INTEGER NOT NULL CHECK(counter BETWEEN 1 AND 4503599627370495), PRIMARY KEY(user_id,provider));
CREATE TABLE personal_twin_stream_owners (user_id TEXT NOT NULL, provider TEXT NOT NULL, owner_nonce TEXT NOT NULL, generation INTEGER NOT NULL, config_hash TEXT NOT NULL, PRIMARY KEY(user_id,provider));
CREATE TABLE personal_twin_stream_subscriptions (ticket TEXT PRIMARY KEY REFERENCES personal_provider_claims(ticket), subscription_id TEXT NOT NULL, stopped_at INTEGER);
DROP INDEX personal_provider_occupation;
CREATE UNIQUE INDEX personal_provider_occupation ON personal_provider_claims(user_id,provider) WHERE released_at IS NULL AND claim_kind='ordinary';
CREATE UNIQUE INDEX personal_twin_stream_occupation ON personal_provider_claims(user_id,provider,stream_slot) WHERE released_at IS NULL AND claim_kind='twin_stream';
CREATE TRIGGER personal_claim_kind_immutable BEFORE UPDATE OF claim_kind,stream_slot ON personal_provider_claims BEGIN SELECT RAISE(ABORT, 'immutable claim kind'); END;
`;
const TWIN_QUEUE_SCHEMA = `
ALTER TABLE twin_triggers ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE twin_triggers ADD COLUMN agent_id TEXT NOT NULL DEFAULT '';
ALTER TABLE twin_triggers ADD COLUMN scope_fingerprint TEXT NOT NULL DEFAULT '';
ALTER TABLE twin_triggers ADD COLUMN agent_revision INTEGER NOT NULL DEFAULT 0;
CREATE TABLE twin_trigger_history(identity_json TEXT NOT NULL, conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, reason TEXT NOT NULL, recorded_at INTEGER NOT NULL, PRIMARY KEY(identity_json,conversation_id,message_id));
CREATE TABLE twin_active_tasks(identity_json TEXT NOT NULL, conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, sender_id TEXT NOT NULL, task_id TEXT NOT NULL, PRIMARY KEY(identity_json,conversation_id));
CREATE TABLE twin_mcp_audit(identity_json TEXT NOT NULL, group_id TEXT NOT NULL, approval_id TEXT NOT NULL, server_id TEXT NOT NULL, tool TEXT NOT NULL, fingerprint TEXT NOT NULL, level TEXT NOT NULL, outcome TEXT NOT NULL, recorded_at INTEGER NOT NULL, PRIMARY KEY(identity_json,group_id,approval_id,outcome));
`;
const TWIN_HOST_AUTH_SCHEMA = "ALTER TABLE twin_groups ADD COLUMN host_execution_authorized INTEGER NOT NULL DEFAULT 0 CHECK(host_execution_authorized IN (0,1)); ALTER TABLE twin_groups ADD COLUMN trigger_aliases_json TEXT NOT NULL DEFAULT '[]'; ALTER TABLE twin_triggers ADD COLUMN trigger_reason TEXT NOT NULL DEFAULT 'platform_mention' CHECK(trigger_reason IN ('platform_mention','text_alias'));";
const TWIN_SELF_TRIGGER_SCHEMA = "ALTER TABLE twin_groups ADD COLUMN self_trigger_enabled INTEGER NOT NULL DEFAULT 0 CHECK(self_trigger_enabled IN (0,1));";
export const SCHEMA_V35 = SCHEMA_V26.replace("PRAGMA user_version=26;", TWIN_SCHEMA + TWIN_TRANSPORT_SCHEMA + TWIN_STREAM_SCHEMA + TWIN_QUEUE_SCHEMA + TWIN_DELIVERY_SCHEMA + TWIN_NOTICE_SCHEMA + TWIN_HOST_AUTH_SCHEMA + TWIN_SELF_TRIGGER_SCHEMA + TWIN_CATCHUP_SCHEMA + "PRAGMA user_version=35;");

/** Rebuild the complete FK closure with enforcement continuously enabled. Leaf-first removal,
 * parent-first restore preserves every request/approval/claim/intent column and named object. */
function migratePluginInstallations(db: Database): void {
  const tables = ["personal_accounts", "personal_request_accounts", "personal_request_actions", "personal_operations",
    "personal_approvals", "personal_provider_fences", "personal_provider_claims", "personal_process_intents", "personal_auth_sessions"];
  for (const table of tables) db.exec(`CREATE TEMP TABLE migration_${table} AS SELECT * FROM ${table}`);
  for (const table of [...tables].reverse()) db.exec(`DROP TABLE ${table}`);
  db.exec(GENERIC_PROVIDER_SCHEMA.slice(GENERIC_PROVIDER_SCHEMA.indexOf("CREATE TABLE personal_accounts"), GENERIC_PROVIDER_SCHEMA.indexOf("CREATE TABLE personal_requests")));
  db.exec(GENERIC_PROVIDER_SCHEMA.slice(GENERIC_PROVIDER_SCHEMA.indexOf("CREATE TABLE personal_request_accounts"), GENERIC_PROVIDER_SCHEMA.indexOf("CREATE UNIQUE INDEX personal_auth_session_live") + "CREATE UNIQUE INDEX personal_auth_session_live ON personal_auth_sessions(user_id,provider) WHERE status='active';".length));
  for (const table of tables) {
    db.exec(`INSERT INTO ${table} SELECT * FROM migration_${table}`);
    db.exec(`DROP TABLE migration_${table}`);
  }
  db.exec(PLUGIN_INSTALLATIONS_SCHEMA);
  // Schema version is the one-time marker: never rescan retained bindings after an uninstall.
  db.query(`INSERT INTO personal_plugin_installations
    SELECT a.user_id,a.provider,1,1,1,?,NULL,'{}' FROM personal_accounts a
    WHERE a.identity_json IS NOT NULL OR a.counter>0 OR a.generation>0 OR a.candidate_generation>0
      OR EXISTS(SELECT 1 FROM personal_auth_sessions s WHERE s.user_id=a.user_id AND s.provider=a.provider AND s.status='active')
      OR EXISTS(SELECT 1 FROM personal_provider_claims c WHERE c.user_id=a.user_id AND c.provider=a.provider
        AND (c.released_at IS NULL OR EXISTS(SELECT 1 FROM personal_process_intents i WHERE i.ticket=c.ticket AND i.closed_at IS NULL)))`).run(Date.now());
  if (db.query("PRAGMA foreign_key_check").get()) fail("UNAVAILABLE");
  db.exec("PRAGMA user_version=19");
}
type RuntimePhase = "reserved" | "starting" | "bound" | "cleanup_pending" | "closed";
interface RuntimeSlot { request_id: string; user_id: string; generation: number; revision: number; phase: RuntimePhase; }
interface RuntimeClaimRow {
  ticket: string; owner_nonce: string; request_id: string; user_id: string; generation: number; phase: RuntimePhase;
  process_ref: string | null; connection_ref: string | null; created_at: number; closed_at: number | null;
}
interface RuntimeOwner {
  ticket: string; userId: string; requestId: string; generation: number; attempted: boolean;
  capture?: { connection: object; ref: string; assignment: string };
}
// Prevent reuse even across store instances in this parent. Never inspect/serialize the connection.
const runtimeConnections = new WeakSet<object>();
interface ClaimOwner {
  ticket: string; userId: string; provider: PersonalProvider; fence: number; purpose: PersonalProviderPurpose;
  kind?: "twin_stream"; streamSlot?: string; twinSearchArgvHash?: string; twinSearchKind?: "search" | "self" | "card"; twinSearchTwinId?:string; twinHistory?: { window: TwinCatchupWindow; argv: string[]; identityJson: string; instance?:boolean };
  cleanupOnly?: boolean;
  recoveredOwnerNonce?:string;
  ownerMessage?: { generation:number; identityJson:string; argv:string[]; scope:PersonalRunScope; requestId:string; authorize:()=>boolean };
  twinSend?: {generation:number;identityJson:string;configHash:string;groupHash:string;conversationId:string;senderHash:string;argv:string[];authorize:()=>boolean;twinId?:string;groupId?:string};
}
export interface PersonalRunScope { runtimeClaim: PersonalRuntimeClaim; connection: object }
interface ClaimRow {
  ticket: string; owner_nonce: string; user_id: string; provider: PersonalProvider; fence: number;
  purpose: PersonalProviderPurpose; phase: "reserved" | "armed" | "spawned" | "cleanup_pending" | "sealed" | "released";
  cancel: number; attempt_id: string | null; generation: number | null; created_at: number; released_at: number | null;
  consumer_request_id: string|null; consumer_runtime_ticket: string|null;
  claim_kind: "ordinary" | "twin_stream"; stream_slot: string | null;
}
/** Only hashes/references, never copied arguments, bodies, environment, credentials or results. */
type IntentSnapshot = { kind: "auth" | "health"; generation: number; attemptId: string | null; accountHash: string }
  | { kind: "twin_stream"; generation: number; identityJson: string; slot: string; configHash: string }
  | { kind: "twin_history"; generation: number; identityJson: string; window: TwinCatchupWindow; argvHash: string }
  | { kind: "twin_search"; generation: number; identityJson: string; configHash: string; argvHash: string }
  | { kind: "owner_message"; generation:number; identityJson:string; argvHash:string; requestId:string }
  | { kind: "twin_send"; generation: number; identityJson: string; configHash: string; groupHash:string; conversationId:string; senderHash:string; argvHash: string }
  | { kind: "twin_stop"; generation: number; subscriptionId: string }
  | { kind: "twin_cleanup_probe"; generation:number; subscriptionId:string; argvHash:string }
  | { kind: "operation"; generation: number; requestId: string; operationId: string;
    runtimeClaimTicket: string; processGeneration: number; requestHash: string; operationHash: string; approvalId: string | null;
    approvedHash: string | null; consumedHash: string | null }
  /** Native CLI exec freezes its run consumer, account generation and account hash. */
  | ({ kind: "exec"; requestId: string; runtimeClaimTicket: string; processGeneration: number } & ({ authentication?: "account"; generation: number; accountHash: string } | { authentication: "none"; generation: null; accountHash: null }));
type AuthorityUnavailableReason = "closed" | "spawning" | "in_transaction" | "sqlite_busy" | "sqlite_locked" | "other";
interface IntentOwner { claim: ClaimOwner; nonce: string; snapshot: string; attempted: boolean; authorityUnavailableReason?: AuthorityUnavailableReason; }
interface IntentRow {
  nonce: string; ticket: string; request_id: string | null; operation_id: string | null; snapshot_json: string; consumer_request_id:string|null;
  phase: "armed" | "spawned" | "cleanup_pending" | "closed"; cancel: number;
  supervisor_handle: string | null; armed_at: number; closed_at: number | null;
  os_pgid: number | null; os_start_fingerprint: string | null; os_boot_id: string | null; os_boot_time_ms: number | null;
}
function snapshotHash(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
interface AccountRow {
  user_id: string; provider: PersonalProvider; counter: number; revision: number; generation: number;
  state: "not_connected" | "connected" | "revoking";
  identity_json: string | null; capabilities_json: string | null; checked_at: number | null;
  attempt_id: string | null; candidate_generation: number | null;
}
interface AuthSessionRow {
  session_id: string; user_id: string; provider: PersonalProvider; attempt_id: string; generation: number; ticket: string;
  status: PersonalAuthSessionStatus; error_code: string | null; created_at: number; deadline: number; revision: number;
}
function sessionRecord(row: AuthSessionRow): PersonalAuthSessionRecord {
  return { sessionId: row.session_id, userId: row.user_id, provider: row.provider, attemptId: row.attempt_id, generation: row.generation,
    status: row.status, errorCode: row.error_code, createdAt: row.created_at, deadline: row.deadline, revision: row.revision };
}
const AUTH_SESSION_MAX_MS = 900_000;
const FIXED_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;
interface RequestRow {
  request_id: string; user_id: string; source_key: string; idempotency_key: string; admission_json: string;
  source_json: string; agent_json: string; input: string; input_digest: string; policy_json: string; catalog_revision: number;
  created_at: number; revision: number; revoked_at: number | null; runtime_json: string | null; runtime_run_id: string | null;
  team_context_json: string | null; requester_json: string | null;
}
interface PinRow { request_id: string; user_id: string; provider: PersonalProvider; generation: number | null; identity_json: string | null; }
interface OperationRow {
  operation_id: string; request_id: string; call_id: string; admission_json: string;
  action_id: PersonalActionId; provider: PersonalProvider; catalog_revision: number; descriptor_json: string; runtime_json: string;
  arguments_json: string; digest: string; binding_generation: number | null; identity_json: string | null;
  approval_class: PersonalApprovalClass; target_summary: string; effect_summary: string;
  revision: number; created_at: number; released_at: number | null;
}
interface ApprovalRow {
  approval_id: string; request_id: string; operation_id: string; operation_revision: number; operation_json: string;
  revision: number; state: PersonalApprovalView["state"] | "rejected"; created_at: number; expires_at: number;
}
/** Parent-internal approval fact for held authorization; `rejected` never appears in the public view contract. */
export interface PersonalApprovalDecisionView {
  approvalId: string; operationRevision: number; revision: number;
  state: PersonalApprovalView["state"] | "rejected"; expiresAt: number;
}
/** Historical display only: these IDs never authorize a new write. */
function validateStoredCapabilities(json: string): string[] {
  const entries = JSON.parse(json) as PersonalCapability[];
  const ids = entries.map(entry => entry.id);
  if (ids.some(id => typeof id !== "string" || !/^[a-z][a-z0-9._:-]{0,127}$/.test(id)) || new Set(ids).size !== ids.length) fail("UNAVAILABLE");
  validateCapabilities(entries, ids);
  return ids;
}
function accountView(p: PersonalProvider, row: AccountRow | null): PersonalAccountView {
  return { provider: p, generation: row?.generation ?? 0, state: row?.state ?? "not_connected",
    identity: row?.identity_json ? JSON.parse(row.identity_json) as PersonalExternalIdentity : null,
    checkedAt: row?.checked_at ?? null,
    capabilities: row?.state === "connected" && row.capabilities_json ? JSON.parse(row.capabilities_json) as PersonalCapability[]
      : unavailableCapabilities(row?.capabilities_json ? validateStoredCapabilities(row.capabilities_json) : legacyCapabilityIds(p), row?.state ?? "not_connected") };
}
function pinView(row: PinRow): PersonalAccountPin {
  return { provider: row.provider, generation: row.generation, identity: row.identity_json ? JSON.parse(row.identity_json) as PersonalExternalIdentity : null };
}
function operationView(row: OperationRow): PersonalOperationView {
  return { operationId: row.operation_id, requestId: row.request_id, actionId: row.action_id, digest: row.digest,
    provider: row.provider, bindingGeneration: row.binding_generation, approvalClass: row.approval_class,
    targetSummary: row.target_summary, effectSummary: row.effect_summary, revision: row.revision, releasedAt: row.released_at };
}
function authoritativeOperation(row: OperationRow): PersonalAuthoritativeOperation {
  return { ...operationView(row), callId: row.call_id, normalizedArguments: JSON.parse(row.arguments_json) as Record<string, unknown> };
}
/** Full frozen authority, including private tuple fields absent from public review metadata. */
function operationTuple(row: OperationRow): string {
  return JSON.stringify({ ...operationView(row), releasedAt: undefined, callId: row.call_id,
    admission: row.admission_json, arguments: row.arguments_json, identity: row.identity_json,
    runtimeAssignment: row.runtime_json, catalogRevision: row.catalog_revision, descriptor: row.descriptor_json });
}
/** Task CAS revision also tracks unrelated provider pins; freeze every actual task field instead. */
function requestAuthorityHash(row: RequestRow): string {
  const { revision: _revision, ...authority } = row;
  return snapshotHash(authority);
}
function approvalView(row: ApprovalRow): PersonalApprovalView {
  const operation = JSON.parse(row.operation_json) as PersonalOperationView;
  return { approvalId: row.approval_id, requestId: row.request_id, operationId: row.operation_id,
    operationRevision: row.operation_revision, actionId: operation.actionId, digest: operation.digest,
    provider: operation.provider, bindingGeneration: operation.bindingGeneration, approvalClass: operation.approvalClass,
    targetSummary: operation.targetSummary, effectSummary: operation.effectSummary,
    revision: row.revision, state: row.state as PersonalApprovalView["state"], createdAt: row.created_at, expiresAt: row.expires_at };
}
function samePrincipal(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  const first = JSON.parse(a) as PersonalExternalIdentity;
  const second = JSON.parse(b) as PersonalExternalIdentity;
  return first.subjectId === second.subjectId && first.organizationId === second.organizationId;
}

/** Shared secure opening/migrations; only service startup fences sessions from a previous parent. */
function openControlDatabase(platformRoot: string, expireAuth: boolean, entry: "personal" | "admin" | "schedule" | "document"): Database {
  const started = performance.now(); let transactionStart: number | undefined, begin: number | undefined, bodyEnd: number | undefined, transactionEnd: number | undefined, pragmaEnd: number | undefined;
  const path = storagePath(platformRoot);
  if (statIfPresent(join(platformRoot,"control/twin-offline-upgrade.lease"))) fail("UNAVAILABLE");
  // Inspect the durable SQLite header before any writable open: old schemas must never
  // trigger recovery. Current schema can use SQLite's normal busy/recovery protocol.
  const existing = lstatSync(path).size > 0;
  if (existing) {
    const fd=openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW);const header=Buffer.alloc(100);
    try {
      if(readSync(fd,header,0,100,0)!==100 || header.subarray(0,16).toString('binary')!=="SQLite format 3\0" || header.readUInt32BE(60)!==38) fail("UNAVAILABLE");
    } finally {closeSync(fd);}
  }
  let db: Database | undefined;
  try {
    db = new Database(path, { strict: true });
    db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF;");
    const database = db;
    transactionStart = performance.now();
    try { const validate = database.transaction(() => {
      begin = performance.now();
      try {
      if (statIfPresent(join(platformRoot,"control/twin-offline-upgrade.lease"))) fail("UNAVAILABLE");
      const version = database.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
      if (version !== 0 && version !== 38) fail("UNAVAILABLE");
      if (version === 0) {
        if (database.query("SELECT name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'").get()) fail("UNAVAILABLE");
        database.exec(SCHEMA_V35);
        migrateTwins35To36(database);
        migrateTwins36To37WithKnowledge(database);
        migrateTwins37To38(database);
      }
      // No adoption: a session still marked active belongs to a previous parent process. Its claim
      // stays occupied (nothing proves its processes closed); only the presentable state is fenced.
      database.exec(`CREATE TABLE IF NOT EXISTS personal_dws_connection_names (
        user_id TEXT NOT NULL, provider TEXT NOT NULL, generation INTEGER NOT NULL, organization_name TEXT NOT NULL,
        PRIMARY KEY(user_id,provider), FOREIGN KEY(user_id,provider) REFERENCES personal_accounts(user_id,provider))`);
      database.exec(NATIVE_DWS_SCHEMA);
      // A disk snapshot never grants the new process access to an OS account. A new attestation
      // may restore the same generation; an observed sign-out rotates it when the profile returns.
      if (expireAuth) database.exec("UPDATE personal_native_dws_twin_routes SET available=0 WHERE available=1");
      if (expireAuth) database.exec(`UPDATE personal_accounts SET state='not_connected',identity_json=NULL,capabilities_json=NULL,
        revision=revision+1 WHERE state='connected' AND provider IN (SELECT provider FROM personal_native_dws_profiles)`);
      if (expireAuth) database.exec("UPDATE personal_auth_sessions SET status='expired',revision=revision+1 WHERE status='active'");
      if (expireAuth) database.exec(`CREATE TABLE IF NOT EXISTS personal_shared_instructions (
        user_id TEXT PRIMARY KEY NOT NULL,
        revision INTEGER NOT NULL,
        instructions TEXT NOT NULL
      ) STRICT`);
      } finally { bodyEnd = performance.now(); }
    });
    if (existing && !expireAuth) validate.deferred(); else validate.immediate();
    } finally { transactionEnd = performance.now(); }
    // Change journaling only after rejecting unsupported databases without rewriting them.
    try { database.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;"); } finally { pragmaEnd = performance.now(); }
    for (const suffix of ["", "-wal", "-shm", "-journal"]) privateFile(path + suffix);
    return database;
  } catch (error) {
    try { db?.close(); } catch { /* Keep cleanup details out of errors. */ }
    throw error;
  } finally {
    const end = performance.now();
    if (end - started >= 100) log("warn", "personal-control", "control_open_slow", { entry, pid: process.pid, total_ms: Math.round(end-started), preopen_ms: Math.round(Math.max(0,(transactionStart ?? end)-started)), begin_ms: Math.round(Math.max(0,(begin ?? transactionEnd ?? end)-(transactionStart ?? end))), body_ms: Math.round(Math.max(0,(bodyEnd ?? begin ?? end)-(begin ?? end))), commit_ms: Math.round(Math.max(0,(transactionEnd ?? end)-(bodyEnd ?? transactionEnd ?? end))), pragma_ms: Math.round(Math.max(0,(pragmaEnd ?? transactionEnd ?? end)-(transactionEnd ?? end))) });
  }
}

/** Existing version chain, only invoked within the offline gate's IMMEDIATE transaction. */
export function migratePersonalControlToCurrent(database: Database): void {
  if(!database.inTransaction) fail("UNAVAILABLE");
  const version=database.query<{user_version:number},[]>("PRAGMA user_version").get()?.user_version;
  if(version===38)return;
  if(version===undefined || version<4 || version>37)fail("UNAVAILABLE");
  if(version===4) database.exec(MIGRATE_V4_TO_V5);
  if(version===4 || version===5) database.exec(MIGRATE_V5_TO_V6);
  if(version<=6) database.exec(MIGRATE_V6_TO_V7);
  if(version<=7) database.exec(MIGRATE_V7_TO_V8);
  if(version<=8) database.exec(MIGRATE_V8_TO_V9);
  if(version<=9) database.exec(MIGRATE_V9_TO_V10);
  if(version<=10) database.exec(MIGRATE_V10_TO_V11);
  if(version<=11) database.exec(MIGRATE_V11_TO_V12);
  if(version<=12) database.exec(MIGRATE_V12_TO_V13);
  if(version<=13) database.exec(MIGRATE_V13_TO_V14);
  if(version<=14) database.exec(MIGRATE_V14_TO_V15);
  if(version<=15) database.exec(MIGRATE_V15_TO_V16);
  if(version<=16) database.exec(MIGRATE_V16_TO_V17);
  if(version<=17) database.exec(MIGRATE_V17_TO_V18);
  if(version<=18) migratePluginInstallations(database);
  if(version<=19) database.exec(PLUGIN_DEPENDENCIES_SCHEMA + "PRAGMA user_version=20;");
  if(version<=20) database.exec(PLUGIN_AUTH_SCHEMA + "PRAGMA user_version=21;");
  if(version<=21) database.exec(PLUGIN_SNAPSHOTS_SCHEMA + "PRAGMA user_version=22;");
  if(version<=22) database.exec(PLUGIN_PREPARATIONS_SCHEMA + "PRAGMA user_version=23;");
  if(version<=23) migrateRequesterColumn(database);
  if(version<=24) migrateScheduleDelivery(database);
  if(version<=25) migrateScheduleSources(database);
  if(version<=26) database.exec(TWIN_SCHEMA + "PRAGMA user_version=27;");
  if(version<=27) database.exec(TWIN_TRANSPORT_SCHEMA + "PRAGMA user_version=28;");
  if(version<=28) database.exec(TWIN_STREAM_SCHEMA + "PRAGMA user_version=29;");
  if(version<=29) database.exec(TWIN_QUEUE_SCHEMA + "PRAGMA user_version=30;");
  if(version<=30) database.exec(TWIN_DELIVERY_SCHEMA + "PRAGMA user_version=31;");
  if(version<=31) database.exec(TWIN_NOTICE_SCHEMA + "PRAGMA user_version=32;");
  if(version<=32) database.exec(TWIN_HOST_AUTH_SCHEMA + "PRAGMA user_version=33;");
  if(version<=33) database.exec(TWIN_SELF_TRIGGER_SCHEMA + "PRAGMA user_version=34;");
  if(version<=34) database.exec(TWIN_CATCHUP_SCHEMA + "PRAGMA user_version=35;");
  migrateTwins35To36(database);
  migrateTwins36To37WithKnowledge(database);
  migrateTwins37To38(database);
}

/** Trusted host descriptor; no CLI/user input can substitute migration code.
 * Only the complete, explicit 26→38 and 35→38 chains are quarantinable. */
export const personalTwinQuarantineMigration = {
  migrate:migratePersonalControlToCurrent,
  policy:{
    sourceVersions:[26,35,36,37,38],targetVersion:38,
    versionMatrix:[[26,27,TWIN_SCHEMA],[27,28,TWIN_TRANSPORT_SCHEMA],[28,29,TWIN_STREAM_SCHEMA],
      [29,30,TWIN_QUEUE_SCHEMA],[30,31,TWIN_DELIVERY_SCHEMA],[31,32,TWIN_NOTICE_SCHEMA],
      [32,33,TWIN_HOST_AUTH_SCHEMA],[33,34,TWIN_SELF_TRIGGER_SCHEMA],[34,35,TWIN_CATCHUP_SCHEMA],[35,36,twin35MigrationPolicy()],[36,37,{migration:migrateTwins36To37WithKnowledge.toString(),schema:TWIN_MONITOR_SCHEMA,knowledge:twin36MigrationPolicy(),knowledgeSchema:TWIN_KNOWLEDGE_SELECTION_SCHEMA}],[37,38,{migration:migrateTwins37To38.toString(),schema:TWIN_INSTANCE_INSTRUCTION_SCHEMA}]],
    dispatcher:migratePersonalControlToCurrent.toString(),multi:twin35MigrationPolicy(),knowledge:twin36MigrationPolicy(),
  },
};

/** Explicit operator-only offline migration; no HTTP or model-accessible permit exists.
 * Additive preservation retains occupied cleanup fences, never revokes or closes them. */
export function upgradePersonalTwinDatabase(platformRoot: string,options:{preserveRuntimeFences?:boolean}={}): void {
  const path=storagePath(platformRoot,true);
  if(options.preserveRuntimeFences===true)runOfflineTwinAdditiveUpgrade(path);
  else runOfflineTwinUpgrade(path,migratePersonalControlToCurrent);
}

/** Administrator handle has no personal account or process methods; opening never expires live auth. */
export function openPluginAdminStore(platformRoot: string): {registry: PluginRegistry; references: PluginReferences; close(): void} {
  const db=openControlDatabase(platformRoot,false,"admin");
  const store=new PluginRegistryStore(platformRoot,db);
  return {registry:new PluginRegistry(store),references:new PluginReferences(store),close:()=>db.close()};
}

/** Serve-side delivery fence only; does not expire auth or adopt runtime claims. */
export function openScheduleDeliveryStore(platformRoot: string): { store: PersonalScheduleStore; close(): void } {
  const db = openControlDatabase(platformRoot, false,"schedule");
  return { store: new PersonalScheduleStore(db), close: () => db.close() };
}

/** Static Chat document access never starts a second account/process lifecycle. */
export function openPluginDocumentStore(platformRoot: string, isUserEnabled: (id: string) => boolean) {
  const db = openControlDatabase(platformRoot, false,"document");
  const store = new PluginRegistryStore(platformRoot, db);
  const installations = new PluginInstallationStore(db, store, isUserEnabled);
  return {
    registry: new PluginRegistry(store), references: new PluginReferences(store),
    installed: (userId: string) => installations.listInstalled(userId).map(({ pluginId, grantGeneration }) => ({ pluginId, grantGeneration })),
    assertGrant: (userId: string, pluginId: PluginId, generation: number) => installations.assertGrant(userId, pluginId, generation),
    close: () => db.close(),
  };
}

/**
 * Trusted-parent-only store, never constructed by a tenant worker or from request data. Path checks
 * are defense in depth, not protection against same-UID/in-process adversaries. All decisions use
 * BEGIN IMMEDIATE; enabled callback and clock run after acquiring the lock. Neither this callback
 * nor assignment equality proves IPC provenance or an atomic decision with the users DB.
 * `now` is a trusted service/test clock, not model input. Runtime owns lifecycle and crash recovery.
 * Requires a LOCAL filesystem with SQLite locking and durable fsync (synchronous=FULL), not NFS.
 * Closing/booting never adopts or releases orphan claims. No TTL, PID checks or cleanup inference.
 */
export class PersonalControlStore {
  #closed = false;
  #spawning = false;
  readonly #ownerNonce = randomUUID();
  readonly #claims = new WeakMap<PersonalProviderClaim, ClaimOwner>();
  readonly #twinStreams = new WeakMap<object, readonly PersonalProviderClaim[]>();
  readonly #twinSearches = new WeakMap<PersonalProviderClaim, {generation:number; argv:string[]; configHash:string; identityJson:string;kind:"search"|"self"|"card";twinId?:string}>();
  readonly #twinRecoveryOwners = new Set<string>();
  readonly #intents = new WeakMap<PersonalProcessIntent, IntentOwner>();
  readonly #runtimeClaims = new WeakMap<PersonalRuntimeClaim, RuntimeOwner>();
  private constructor(db: Database, isUserEnabled: (userId: string) => boolean, readOnly = false, rehearsal = false, private readonly platformRoot = "") {
    this.#db = db; this.#isUserEnabled = isUserEnabled; this.#readOnly = readOnly; this.#rehearsal = rehearsal;
  }
  readonly #readOnly: boolean;
  /**
   * Rehearsal (演练) store: fixed when the store is opened, never changed. It is the store half of the rehearsal
   * authorization seam: only here may a request admitted with a rehearsal source be operated without a pinned account.
   * A store opened without it treats rehearsal rows as inert (no operation can become active), and a rehearsal store
   * never operates a real row without its account, so neither mode can drive the other's requests.
   */
  readonly #rehearsal: boolean;
  readonly #db: Database;
  #schedules: PersonalScheduleStore | null = null;
  #watches: PersonalWatchStore | null = null;
  #wakes: PersonalWakeStore | null = null;
  #loops: LoopStore | null = null;
  #parks: TaskParkStore | null = null;
  #transfers: TransferStore | null = null;
  #changes: ChangeStore | null = null;
  #plugins: PluginRegistryStore | null = null;
  #collaboration: PersonalCollaborationStore | null = null;
  #a2aInbound: A2aInboundStore | null = null;
  #a2aToolGrants: A2aToolGrantStore | null = null;
  #a2aArtifactLinks: A2aArtifactLinkStore | null = null;
  readonly #isUserEnabled: (userId: string) => boolean;
  #twinKnowledgePreparer: TwinInstanceKnowledgePreparer | undefined;
  #nativeDwsHost: NativeDwsProfileHost | null = null;
  #nativeDwsRefresh: Promise<void> | null = null;
  #nativeDwsRefreshed = 0;
  #nativeDwsVerified=new Set<string>();
  #nativeDwsProofCurrent(slot:string,generation:number):boolean {
    const age=Date.now()-this.#nativeDwsRefreshed;
    return age>=0 && age<120_000 && this.#nativeDwsVerified.has(slot+":"+generation);
  }
  #nativeDwsPartial = false;
  // These display-only summaries never carry a CLI selector, user/organization ID or credential.
  #nativeDwsUnavailable: { label:string; reason:DwsDirectoryIssue }[] = [];
  nativeDwsUnavailableOrganizations(owner:string):{label:string;reason:DwsDirectoryIssue}[] {
    return this.#nativeDwsHost?.ownerAccountId === owner ? this.#nativeDwsUnavailable.map(row=>({...row})) : [];
  }
  #nativeDwsChanges=new Set<string>();
  nativeDwsChangedSlots(owner:string):string[] {
    if(this.nativeDwsOwner()!==owner)return [];
    const slots=[...this.#nativeDwsChanges];this.#nativeDwsChanges.clear();return slots;
  }
  nativeDwsListeningSlots(owner:string):string[] {
    if(this.nativeDwsOwner()!==owner)return [];
    return this.#db.query<{provider:string},[string]>(`WITH bindings AS (
      SELECT n.user_id,n.provider,n.corp_id,n.subject_id,a.generation FROM personal_native_dws_profiles n JOIN personal_accounts a ON a.user_id=n.user_id AND a.provider=n.provider
      UNION ALL SELECT user_id,provider,corp_id,subject_id,generation FROM personal_native_dws_twin_routes
    ) SELECT DISTINCT b.provider FROM bindings b JOIN twin_groups g ON g.owner=b.user_id AND g.organization_id=b.corp_id AND g.subject_id=b.subject_id AND g.generation=b.generation
      JOIN twin_instances t ON t.owner=g.owner AND t.id=g.twin_id WHERE b.user_id=? AND g.enabled=1 AND t.enabled=1 AND t.archived_at IS NULL`).all(owner).map(x=>x.provider);
  }
  nativeDwsCatalogIncomplete(owner:string):boolean{return this.#nativeDwsHost?.ownerAccountId===owner && this.#nativeDwsPartial;}
  nativeDwsTwinRouteAvailable(owner:string,slot:string,generation:number):boolean {
    const overlay=this.#nativeDwsOverlay(owner,slot,generation);
    const native=this.#nativeDwsRow(slot);
    return !overlay && !native || ((!overlay || !!overlay.available) && (!native || native.owner===owner && !!native.wasPresent) &&
      this.#nativeDwsHost?.ownerAccountId===owner && this.#nativeDwsProofCurrent(slot,generation));
  }
  #nativeDwsOverlay(owner:string,slot:string,generation:number) {
    return this.#db.query<{corpId:string,userId:string,available:number},[string,string,number]>(
      "SELECT corp_id AS corpId,subject_id AS userId,available FROM personal_native_dws_twin_routes WHERE user_id=? AND provider=? AND generation=?").get(owner,slot,generation);
  }
  /** Process-local desktop grant; never read from a task, session or HTTP request. */
  setNativeDwsHost(host:NativeDwsProfileHost):void {
    if(this.#readOnly || this.#rehearsal || this.#closed || this.#nativeDwsHost || typeof host?.listProfiles!=="function")fail("CONFLICT");
    const owner=uuid(host.ownerAccountId);
    this.#nativeDwsHost={ownerAccountId:owner,listProfiles:host.listProfiles.bind(host)};
  }
  nativeDwsOwner():string|null {return this.#nativeDwsHost?.ownerAccountId??null;}
  #nativeDwsRow(slot:string) {
    return this.#db.query<{owner:string,corpId:string,userId:string,wasPresent:number},[string]>(
      "SELECT user_id AS owner,corp_id AS corpId,subject_id AS userId,was_present AS wasPresent FROM personal_native_dws_profiles WHERE provider=?").get(slot);
  }
  /** Null means a managed credential directory. A native row is never allowed to fall back
   * to a managed directory, including after logout, sidecar restart, or connecting as another owner. */
  nativeDwsProfile(owner:string,slot:string,generation:number,twinTransport=false):{corpId:string;userId:string;generation:number}|null {
    // Managed cleanup can proceed even for a disabled owner. This check grants it no OS capability.
    const own=this.#nativeDwsRow(slot),overlay=!own && twinTransport ? this.#nativeDwsOverlay(owner,slot,generation) : null;
    if(!own && !overlay)return null;
    return this.#decision(owner,undefined,()=>{
      const native=own??overlay!;
      if(!this.#nativeDwsProofCurrent(slot,generation) || this.#nativeDwsHost?.ownerAccountId!==owner || (own && (own.owner!==owner || !own.wasPresent)) || (overlay && !overlay.available))fail("CONFLICT");
      const account=this.#account(owner,slot);
      if(!account || account.state!=="connected" || account.generation!==generation || !account.identity_json)fail("CONFLICT");
      const id=JSON.parse(account.identity_json);
      if(id.organizationId!==native.corpId || id.subjectId!==native.userId)fail("CONFLICT");
      return {corpId:native.corpId,userId:native.userId,generation};
    });
  }
  refreshNativeDwsProfiles(owner:string,maxAge=0):Promise<void> {
    const host=this.#nativeDwsHost;
    if(!host || host.ownerAccountId!==owner)return Promise.resolve();
    this.#decision(owner,undefined,()=>{}); // A disabled or retired owner cannot probe the desktop.
    if(this.#nativeDwsRefresh)return this.#nativeDwsRefresh;
    if(maxAge>0 && Date.now()-this.#nativeDwsRefreshed<maxAge)return Promise.resolve();
    const refresh=async()=>{
      let facts:NativeDwsProfileFact[], pending:NativeDwsProfileFact[], unavailable:{label:string;reason:DwsDirectoryIssue}[];
      try {
        const raw=await host.listProfiles();
        const inventory=Array.isArray(raw)?{verified:raw,unverified:[]}:raw as NativeDwsInventory;
        facts=verifiedNativeDwsFacts(inventory.verified);pending=verifiedNativeDwsFacts(inventory.unverified);
        unavailable=pending.map((p,i)=>({label:p.organizationName??"组织名待确认",reason:dwsDirectoryIssue((inventory.unverified[i] as {reason?:unknown})?.reason)}));
        verifiedNativeDwsFacts([...facts,...pending]); // overlaps or duplicate rows cannot attest a slot
      } catch {
        this.#decision(owner,undefined,()=>this.#publishNativeDwsProfiles(owner,[],null));
        this.#nativeDwsRefreshed=0;this.#nativeDwsPartial=true;this.#nativeDwsVerified.clear();this.#nativeDwsUnavailable=[];
        fail("twin_native_dws_profiles_unavailable");
      }
      this.#nativeDwsVerified=this.#decision(owner,undefined,()=>this.#publishNativeDwsProfiles(owner,facts,pending));
      this.#nativeDwsPartial=pending.length>0;
      this.#nativeDwsUnavailable=unavailable;
      this.#nativeDwsRefreshed=Date.now();
    };
    const job=Promise.resolve().then(refresh).finally(()=>{if(this.#nativeDwsRefresh===job)this.#nativeDwsRefresh=null;});
    this.#nativeDwsRefresh=job;return job;
  }
  /** One transaction for the full verified inventory. Keep the physical id stable while a
   * principal remains present. Never allocate duplicate authority for a managed login. */
  #publishNativeDwsProfiles(owner:string,facts:readonly NativeDwsProfileFact[],unverified:readonly NativeDwsProfileFact[]|null):Set<string> {
    const valid=new Set<string>();
    const profiles=this.#db.query<{provider:string,corp_id:string,subject_id:string,was_present:number},[string]>(
      "SELECT provider,corp_id,subject_id,was_present FROM personal_native_dws_profiles WHERE user_id=?").all(owner);
    const key=(corp:string,subject:string)=>JSON.stringify([corp,subject]);
    const managed=new Map(this.accounts(owner).filter(a=>a.state==="connected" && isDwsSlot(a.provider) && !this.#nativeDwsRow(a.provider) && a.identity?.organizationId)
      .map(a=>[key(a.identity!.organizationId!,a.identity!.subjectId),a]));
    const uncertain=new Set(unverified?.map(p=>key(p.corpId,p.userId)));
    const previouslyActive=this.#db.query<{provider:string,generation:number},[string]>(
      "SELECT provider,generation FROM personal_native_dws_twin_routes WHERE user_id=? AND available=1").all(owner);
    const overlaySeen=new Set<string>();
    const present=new Set<string>();
    for(const fact of facts){
      const k=key(fact.corpId,fact.userId),managedAccount=managed.get(k);
      if(managedAccount){
        // Identical principal in a managed login and the desktop inventory. Keep its existing
        // revision, twins and ACLs. Only the twin transport may use the exact verified native
        // selector; ordinary plugin calls remain subject to the original managed credentials.
        const {provider:p,generation:g}=managedAccount;valid.add(p+":"+g);overlaySeen.add(key(p,String(g)));
        if(!this.#nativeDwsOverlay(owner,p,g)?.available)this.#nativeDwsChanges.add(p);
        this.#db.query(`INSERT INTO personal_native_dws_twin_routes VALUES(?,?,?,?,?,1)
          ON CONFLICT(user_id,provider,generation) DO UPDATE SET available=1
          WHERE corp_id=excluded.corp_id AND subject_id=excluded.subject_id`).run(owner,p,g,fact.corpId,fact.userId);
        if(fact.organizationName)this.#db.query(`INSERT INTO personal_dws_connection_names VALUES(?,?,?,?)
          ON CONFLICT(user_id,provider) DO UPDATE SET organization_name=excluded.organization_name,generation=excluded.generation`).run(owner,p,g,fact.organizationName);
        continue;
      }
      const prior=profiles.find(row=>row.corp_id===fact.corpId && row.subject_id===fact.userId);
      const slot=prior?.provider??("dws-"+randomUUID());
      const account=this.#ensureAccount(owner,slot);
      const generation=prior?.was_present===1 ? account.generation : this.#nextAccountGeneration(owner,slot,account);
      const person=fact.userName,org=fact.organizationName,displayName=(org?(person?org+" · "+person:org):person??"钉钉身份").slice(0,256).replace(/[\uD800-\uDBFF]$/u,"");
      const id=JSON.stringify(validateIdentity({subjectId:fact.userId,organizationId:fact.corpId,displayName}));
      const caps=JSON.stringify([{id:"dws",ready:true,reason:null}]);present.add(slot);valid.add(slot+":"+generation);
      if(!prior)this.#db.query("INSERT INTO personal_native_dws_profiles VALUES(?,?,?,?,1)").run(owner,slot,fact.corpId,fact.userId);
      else if(!prior.was_present)this.#db.query("UPDATE personal_native_dws_profiles SET was_present=1 WHERE user_id=? AND provider=?").run(owner,slot);
      if(account.state!=="connected" || account.generation!==generation)this.#nativeDwsChanges.add(slot);
      if(account.state!=="connected" || account.generation!==generation || account.identity_json!==id || account.capabilities_json!==caps)
        this.#changed(this.#db.query(`UPDATE personal_accounts SET counter=?,generation=?,state='connected',identity_json=?,capabilities_json=?,checked_at=?,revision=revision+1
          WHERE user_id=? AND provider=? AND revision=? AND attempt_id IS NULL`).run(Math.max(generation,account.counter),generation,id,caps,Date.now(),owner,slot,account.revision).changes);
      if(org)this.#db.query(`INSERT INTO personal_dws_connection_names VALUES(?,?,?,?)
         ON CONFLICT(user_id,provider) DO UPDATE SET organization_name=excluded.organization_name,generation=excluded.generation`).run(owner,slot,generation,org);
      else this.#db.query("DELETE FROM personal_dws_connection_names WHERE user_id=? AND provider=?").run(owner,slot);
    }
    for(const prior of previouslyActive)if(!overlaySeen.has(key(prior.provider,String(prior.generation)))){
      this.#nativeDwsChanges.add(prior.provider);
      this.#db.query("UPDATE personal_native_dws_twin_routes SET available=0 WHERE user_id=? AND provider=? AND generation=?").run(owner,prior.provider,prior.generation);
    }
    for(const prior of profiles)if(!present.has(prior.provider)){
      const complete=unverified!==null && !uncertain.has(key(prior.corp_id,prior.subject_id));
      if(complete && prior.was_present)this.#db.query("UPDATE personal_native_dws_profiles SET was_present=0 WHERE user_id=? AND provider=?").run(owner,prior.provider);
      const account=this.#account(owner,prior.provider);
      if(account?.state!=="connected" && !(complete && prior.was_present))continue;
      this.#nativeDwsChanges.add(prior.provider);
      this.#db.query(`UPDATE personal_accounts SET state='not_connected',identity_json=NULL,capabilities_json=NULL,revision=revision+1 WHERE user_id=? AND provider=?`).run(owner,prior.provider);
      this.#clearAccountApprovals(owner,prior.provider);
      this.#db.query("UPDATE personal_provider_claims SET cancel=1 WHERE user_id=? AND provider=? AND released_at IS NULL").run(owner,prior.provider);
      this.#db.query(`UPDATE personal_process_intents SET cancel=1 WHERE closed_at IS NULL AND ticket IN
        (SELECT ticket FROM personal_provider_claims WHERE user_id=? AND provider=? AND released_at IS NULL)`).run(owner,prior.provider);
    }
    return valid;
  }

  /** Host-only catalog bridge. Receipts invokes it between transactions, never with HTTP/model fields. */
  setTwinKnowledgePreparer(preparer: TwinInstanceKnowledgePreparer): void {
    if (this.#closed || this.#readOnly || typeof preparer !== "function") fail("UNAVAILABLE");
    this.#twinKnowledgePreparer = preparer;
  }

  static open(platformRoot: string, options: PersonalControlStoreOptions): PersonalControlStore {
    return guarded(() => {
      const rehearsal = options !== null && typeof options === "object" && Object.hasOwn(options, "rehearsal");
      const opts = fields(options, rehearsal ? ["isUserEnabled", "rehearsal"] : ["isUserEnabled"]);
      if (typeof opts.isUserEnabled !== "function" || (rehearsal && opts.rehearsal !== true)) fail("INVALID_INPUT");
      return new PersonalControlStore(openControlDatabase(platformRoot,true,"personal"), opts.isUserEnabled.bind(options) as (userId: string) => boolean, false, rehearsal, platformRoot);
    });
  }
  /**
   * Strictly read-only handle for `personal recover --dry-run`: no migration, no session expiry, no write, no file created.
   * Only a rollback-journal (DELETE mode, which `open` always leaves behind) current-schema database with no `-wal`/`-journal` is read:
   * in that mode a read-only connection creates and modifies no file at all. A WAL-mode header or a `-wal`/`-shm`/`-journal` sidecar
   * means SQLite would have to create `-shm`/`-wal` or roll a hot journal back, so such a store is refused untouched
   * (STORE_NEEDS_MIGRATION: let a normal open recover it). A rollback `-journal` alone (a writer is mid-transaction) is STORE_BUSY. An older schema is refused the same way and never migrated.
   * The returned instance only supports `inspectProviderClaim` and `dryRunRecoverProviderClaim`; SQLite rejects any write on it.
   */
  static openReadOnly(platformRoot: string): PersonalControlStore {
    return guarded(() => {
      const path = storagePath(platformRoot, true);
      for (const suffix of ["-wal", "-shm"]) if (statIfPresent(path + suffix)) throw new PersonalRecoveryError("STORE_NEEDS_MIGRATION");
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const header = Buffer.alloc(100);
      try { readSync(fd, header, 0, 100, 0); } finally { closeSync(fd); }
      if (header[18] === 2 || header[19] === 2) throw new PersonalRecoveryError("STORE_NEEDS_MIGRATION"); // WAL-mode database
      // Only a rollback `-journal` sidecar (WAL header and -wal/-shm already handled above): a live writer is mid-transaction. Busy, not a migration.
      if (statIfPresent(path + "-journal")) throw new PersonalRecoveryError("STORE_BUSY");
      let db: Database | undefined;
      try {
        db = new Database(path, { readonly: true, create: false, strict: true });
        db.exec("PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF;");
        let version: number | undefined;
        try { version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version; } // takes a SHARED lock
        catch { throw new PersonalRecoveryError("STORE_BUSY"); }
        if (version !== undefined && version >= 4 && version < 38) throw new PersonalRecoveryError("STORE_NEEDS_MIGRATION");
        if (version === 0) throw new PersonalRecoveryError("NOTHING_TO_RECOVER"); // empty file: a real open would only create the schema
        if (version !== 38) fail("UNAVAILABLE");
        return new PersonalControlStore(db, () => true, true);
      } catch (error) {
        try { db?.close(); } catch { /* Keep cleanup details out of errors. */ }
        throw error;
      }
    });
  }
  /** Providers for which the user has a sign-in session that is active and not past its deadline (operator health; read-only). */
  activeAuthProviders(userId: string, now: number): ReadonlySet<string> {
    return guarded(() => new Set(this.#db.query<{ provider: string }, [string, number]>(
      "SELECT DISTINCT provider FROM personal_auth_sessions WHERE user_id=? AND status='active' AND deadline>?").all(uuid(userId), integer(now)).map(row => row.provider)));
  }
  /** Focused host-only plugin persistence, sharing the run/auth/account transaction connection. */
  plugins(): PluginRegistryStore {
    return guarded(() => {
      if (this.#closed || this.#readOnly) fail("UNAVAILABLE");
      return this.#plugins ??= new PluginRegistryStore(this.platformRoot,this.#db);
    });
  }
  digitalTwins(): TwinStore {
    if (this.#closed || this.#readOnly) fail("UNAVAILABLE");
    return new TwinStore(this.#db, this.#isUserEnabled);
  }
  twinInstances(authorizeEnable:(instance:import('./digital-twin/instances.ts').TwinInstance)=>boolean=()=>false,authorizeScope:(instance:import('./digital-twin/instances.ts').TwinInstance,group:import('./digital-twin/instances.ts').TwinInstanceGroup,scope:import('./digital-twin/model.ts').TwinShareScope)=>boolean=()=>false):TwinInstances {
    if(this.#closed || this.#readOnly)fail("UNAVAILABLE");return new TwinInstances(this.#db,this.#isUserEnabled,authorizeEnable,authorizeScope);
  }
  twinReceipts(agentRevision:(owner:string,agentId:string)=>number|null):TwinReceipts {
    if(this.#closed || this.#readOnly)fail("UNAVAILABLE");return new TwinReceipts(this.#db,this.#isUserEnabled,agentRevision,this.#twinKnowledgePreparer);
  }
  twinMonitorStore(agentRevision:(owner:string,agentId:string)=>number|null=()=>null):TwinMonitorStore {
    if(this.#closed || this.#readOnly)fail('UNAVAILABLE');return new TwinMonitorStore(this.#db,agentRevision);
  }
  twinMonitorRunner(options:Omit<TwinMonitorRunnerOptions,"store">):TwinMonitorRunner {
    if(this.#closed || this.#readOnly)fail('UNAVAILABLE');
    return new TwinMonitorRunner(this.#db,{...options,store:this.twinMonitorStore(options.agentRevision??(()=>1))});
  }
  twinInstanceCatchup(agentRevision:(owner:string,agentId:string)=>number|null=()=>null,observe?:(identity:import('./digital-twin/model.ts').TwinIdentity,event:import('./digital-twin/admission.ts').TwinMessage,routed:import('./digital-twin/routing.ts').TwinRouteResult,self:string)=>void):TwinInstanceCatchupStore {
    if(this.#closed || this.#readOnly)fail('UNAVAILABLE');
    const receipts=this.twinReceipts(agentRevision);
    return new TwinInstanceCatchupStore(this.#db,this.#isUserEnabled,(window,event,self,now)=>receipts.ingestMember(window,event,self,now),observe===undefined?undefined:(window,event,routed,self,_now)=>observe(window.identity,event,routed,self));
  }
  /** Recovery repairs reference facts and reports exact missing assets, never runtime ownership. */
  recoverPluginReferences():{missing:PluginResourceSelection[];retained:number} {
    return this.#db.transaction(()=>{
      const facts:Array<{owner:{kind:"run"|"auth"|"account_cleanup";id:string};selection:PluginResourceSelection}>=[];
      for(const row of this.#db.query<{request_id:string;snapshot_json:string},[]>("SELECT request_id,snapshot_json FROM personal_plugin_snapshots WHERE released_at IS NULL").all()){
        const snapshot=JSON.parse(row.snapshot_json) as import("./plugin-snapshots.ts").RunPluginSnapshot;
        for(const entry of snapshot.entries)facts.push({owner:{kind:"run",id:row.request_id},selection:{ref:entry.ref,dependencyBindingRef:entry.dependencyBindingRef}});
      }
      for(const row of this.#db.query<{ticket:string;purpose:string;capture_json:string},[]>("SELECT c.ticket,c.purpose,r.capture_json FROM personal_provider_claims c JOIN personal_plugin_claim_resources r ON r.ticket=c.ticket WHERE c.released_at IS NULL").all())facts.push({owner:{kind:row.purpose==="auth"?"auth":"run",id:row.ticket},selection:(JSON.parse(row.capture_json) as PluginClaimCapture).selection});
      for(const row of this.#db.query<{user_id:string;plugin_id:string;generation:number;capture_json:string},[]>("SELECT * FROM personal_plugin_binding_resources").all())facts.push({owner:{kind:"account_cleanup",id:`${row.user_id}:${row.plugin_id}:${row.generation}`},selection:(JSON.parse(row.capture_json) as PluginClaimCapture).selection});
      return new PluginReferences(this.plugins()).recoverPluginReferences(facts);
    }).immediate();
  }
  /** A plugin package stays canonical. Only the host-persisted task source can select a different credential. */
  pluginCredentialProvider(userId:string,requestId:string,pluginId:string):string {
    if(pluginId!=="dws")return pluginId;
    const source=JSON.parse(this.#request(userId,requestId).source_json) as PersonalRequestSource;
    return dwsSlotForTaskSource(this,userId,source);
  }
  snapshots(): PluginSnapshotStore { return new PluginSnapshotStore(this.#db,this.plugins(),this.installations(),(user,request,p)=>this.pluginCredentialProvider(user,request,p)); }
  installations(): PluginInstallationStore {
    return new PluginInstallationStore(this.#db, this.plugins(), this.#isUserEnabled);
  }
  #captureClaim(userId: string, p: PersonalProvider, purpose: PersonalProviderPurpose, maintenance=false,nativeTwinGeneration?:number): PluginClaimCapture | null {
    const packageId = packageForSlot(p);
    const installation = this.installations().get(userId,packageId);
    const captured = new PluginRegistry(this.plugins()).capture(packageId);
    if(!maintenance && !installation.installed && installation.revision===0 && installation.grantGeneration===0 &&
      nativeTwinGeneration!==undefined && (purpose==="operation" || purpose==="health") && packageId==="dws" &&
      this.nativeDwsProfile(userId,p,nativeTwinGeneration,true)) {
      if(!captured?.commandsReady)fail("UNAVAILABLE");
      return {selection:captured.selection,commandsReady:true,grantGeneration:null,config:{},capabilities:[],nativeTwinGeneration};
    }
    // An explicit uninstall (including a retained cleanup grant) cannot become twin execution authority.
    if(nativeTwinGeneration!==undefined && !installation.installed && !maintenance)fail("UNAVAILABLE");
    if (purpose === "health" && (maintenance || !installation.installed || !captured?.commandsReady)) {
      const account = this.#account(userId,p);
      const cleanup = account && this.bindingPluginResources(userId,p,account.generation);
      if (!cleanup) fail("UNAVAILABLE");
      return { ...cleanup, grantGeneration: null };
    }
    this.installations().assertGrant(userId,packageId,installation.grantGeneration);
    if (!captured?.commandsReady) fail("UNAVAILABLE");
    const pkg = this.plugins().version(captured.selection.ref).pkg;
    return { selection: captured.selection, commandsReady: captured.commandsReady,
      grantGeneration: installation.grantGeneration, config: installation.config, capabilities: [...pkg.definition.capabilities] };
  }
  providerOfClaim(handle: PersonalProviderClaim): string {
    const owner = this.#claimOwner(handle); this.#claim(owner); return owner.provider;
  }
  claimPluginResources(handle: PersonalProviderClaim): PluginClaimCapture | null {
    const owner = this.#claimOwner(handle); this.#claim(owner);
    const row = this.#db.query<{capture_json:string},[string]>("SELECT capture_json FROM personal_plugin_claim_resources WHERE ticket=?").get(owner.ticket);
    return row ? JSON.parse(row.capture_json) : null;
  }
  #captured(owner: ClaimOwner): PluginClaimCapture | null {
    const row = this.#db.query<{capture_json:string},[string]>("SELECT capture_json FROM personal_plugin_claim_resources WHERE ticket=?").get(owner.ticket);
    return row ? JSON.parse(row.capture_json) : null;
  }
  #capturedAuthority(owner: ClaimOwner): void {
    const capture = this.#captured(owner);
    if (!capture) fail("CONFLICT");
    if (!capture.commandsReady) fail("CONFLICT");
    if(capture.nativeTwinGeneration!==undefined) {
      const grant=this.installations().get(owner.userId,"dws");
      if(capture.grantGeneration!==null || grant.revision!==0 || grant.grantGeneration!==0 || grant.installed ||
        packageForSlot(owner.provider)!=="dws" || !this.nativeDwsProfile(owner.userId,owner.provider,capture.nativeTwinGeneration,true) ||
        this.#claim(owner).generation!==capture.nativeTwinGeneration || owner.purpose==="auth")fail("CONFLICT");
      return;
    }
    if (capture.grantGeneration !== null) this.installations().assertGrant(owner.userId,packageForSlot(owner.provider),capture.grantGeneration);
    else if (owner.purpose !== "health") fail("CONFLICT");
  }
  assertPluginClaim(handle: PersonalProviderClaim): void {
    const owner=this.#claimOwner(handle);
    this.#decision(owner.userId,undefined,()=>{this.#grantClaim(owner,owner.purpose);this.#capturedAuthority(owner);this.#sessionFence(owner.ticket,Date.now());});
  }
  /** Host contract-probe only. The command host additionally verifies the exact constant schema/version argv. */
  assertTwinProbeLaunch(handle:PersonalProviderClaim,userId:string,generation:number|null):void {
    const owner=this.#claimOwner(handle);
    this.#decision(userId,undefined,()=>{
      const capture=this.#captured(owner);
      if(!capture || (capture.grantGeneration===null && capture.nativeTwinGeneration===undefined) ||
        owner.kind || owner.userId!==userId || owner.purpose!=="health" || !isDwsSlot(owner.provider) || generation===null)fail("CONFLICT");
      this.#grantClaim(owner,"health");this.#capturedAuthority(owner);this.#binding(userId,owner.provider,generation);
      if(this.#claim(owner).generation!==generation)fail("CONFLICT");
    });
  }
  /** Trusted command preparation fence, tied to the already captured claim; grants no new authority. */
  assertPluginLaunch(handle:PersonalProviderClaim,userId:string,pluginId:string,generation:number|null,purpose:'auth'|'health'|'disconnect'|'command'):void {
    const owner=this.#claimOwner(handle);
    this.#decision(owner.userId,undefined,()=>{
      if(this.#captured(owner)?.nativeTwinGeneration!==undefined || owner.kind||owner.userId!==userId||packageForSlot(owner.provider)!==pluginId||purpose==='disconnect'||owner.purpose!==(purpose==='command'?'operation':purpose))fail('CONFLICT');
      this.#grantClaim(owner,owner.purpose);this.#capturedAuthority(owner);this.#sessionFence(owner.ticket,Date.now());
      if(purpose==='auth'){const claim=this.#claim(owner);if(!claim.attempt_id)fail('CONFLICT');if(generation===null)fail('CONFLICT');this.#candidate(owner,claim.attempt_id,generation);}
      else {if(generation===null){if(purpose!=='command'||this.plugins().version(this.#captured(owner)!.selection.ref).pkg.definition.auth!==null)fail('CONFLICT');}else this.#binding(userId,owner.provider,generation);if(purpose==='command'){
        const claim=this.#claim(owner);if(!claim.consumer_request_id || !claim.consumer_runtime_ticket)fail('CONFLICT');
        this.#consumer(owner,claim.consumer_request_id,claim.consumer_runtime_ticket);if(claim.generation!==generation)fail('CONFLICT');
      }}
    });
  }
  /** Internal stream-only gate; argv is fixed to its captured selected group or at-me slot. */
  assertTwinStreamLaunch(handle:PersonalProviderClaim,userId:string,generation:number|null,identity:PersonalExternalIdentity|null,argv:readonly string[]):void {
    const owner=this.#claimOwner(handle);
    this.#decision(userId,undefined,()=>{
      if(!owner.kind || owner.cleanupOnly || owner.userId!==userId || !isDwsSlot(owner.provider) || generation===null) fail("CONFLICT");
      const claim=this.#grantClaim(owner,"health"); this.#capturedAuthority(owner); this.#binding(userId,owner.provider,generation);
      const account=this.#account(userId,owner.provider)!, authority=this.#db.query<{owner_nonce:string;config_hash:string;generation:number},[string,string]>("SELECT owner_nonce,config_hash,generation FROM personal_twin_stream_owners WHERE user_id=? AND provider=?").get(userId,owner.provider);
      const selected=this.#twinStreamConfiguration(userId,generation);
      if(claim.generation!==generation || !account.identity_json || !identity || JSON.stringify(validateIdentity(identity))!==account.identity_json || !authority || authority.owner_nonce!==this.#ownerNonce || authority.generation!==generation || authority.config_hash!==selected.hash) fail("CONFLICT");
      const expected=owner.streamSlot==="mention" ? ["event","consume","user_im_message_receive_at","--flatten"] : (()=>{
        const group=selected.groups.find(g=>`group:${snapshotHash(g.conversationId)}`===owner.streamSlot); if(!group) fail("CONFLICT");
        return ["event","consume","user_im_message_receive_group","--group",group.conversationId,"--flatten"];
      })();
      if(!Array.isArray(argv) || JSON.stringify(argv)!==JSON.stringify(expected)) fail("CONFLICT");
    });
  }
  assertTwinHistoryLaunch(handle:PersonalProviderClaim,userId:string,generation:number|null,identity:PersonalExternalIdentity|null,argv:readonly string[]):void {
    const owner=this.#claimOwner(handle),history=owner.twinHistory;
    this.#decision(userId,undefined,()=>{
      if(!history || owner.userId!==userId || !isDwsSlot(owner.provider) || owner.kind || owner.purpose!=="operation" || generation!==history.window.identity.generation || !identity || JSON.stringify(validateIdentity(identity))!==history.identityJson || JSON.stringify(argv)!==JSON.stringify(history.argv)) fail("CONFLICT");
      const claim=this.#grantClaim(owner,"operation");this.#capturedAuthority(owner);this.#binding(userId,owner.provider,generation);
      if(claim.generation!==generation) fail("CONFLICT");if(history.instance)this.twinInstanceCatchup().assertCurrent(history.window);else this.digitalTwins().selfCatchup().assertCurrent(history.window);
    });
  }
  assertTwinSearchLaunch(handle:PersonalProviderClaim,userId:string,generation:number|null,identity:PersonalExternalIdentity|null,argv:readonly string[]):void {
    const owner=this.#claimOwner(handle), search=this.#twinSearches.get(handle);
    this.#decision(userId,undefined,()=>{
      if(!search || owner.userId!==userId || !isDwsSlot(owner.provider) || owner.kind || owner.purpose!=="operation" || generation!==search.generation || !identity || JSON.stringify(validateIdentity(identity))!==search.identityJson || JSON.stringify(argv)!==JSON.stringify(search.argv)) fail("CONFLICT");
      const claim=this.#grantClaim(owner,"operation");this.#capturedAuthority(owner);this.#binding(userId,owner.provider,generation);
      if(claim.generation!==generation || (search.kind==="self"?this.#twinSelfConfiguration(userId,generation):this.#twinSearchConfiguration(userId,generation,search.twinId)).hash!==search.configHash) fail("CONFLICT");
    });
  }
  /** Dedicated owner-only capability; deliberately independent of shared plugin snapshots. */
  claimOwnerMessage(userId:string,generation:number,scope:PersonalRunScope,argv:readonly string[],authorize:()=>boolean):PersonalProviderClaim {
    return this.#decision(userId,undefined,()=>{
      const run=this.#scope(scope), request=this.#request(userId,run.requestId);
      const agent=JSON.parse(request.agent_json), source=JSON.parse(request.source_json);
      if(run.userId!==userId || agent.ownerAccountId!==userId || ["agent","a2a"].includes(source.provider) || authorize()!==true) fail("CONFLICT");
      const slot=dwsSlotForTaskSource(this,userId,source);
      this.#binding(userId,slot,generation);
      const identityJson=this.#account(userId,slot)!.identity_json;
      if(!identityJson) fail("CONFLICT");
      const identity=JSON.parse(identityJson);
      if(argv.length!==9 || argv[0]!=="chat" || argv[1]!=="+messages-send" || argv[2]!=="--user" || argv[3]!==identity.subjectId || argv[4]!=="--text" || typeof argv[5]!=="string" || !argv[5].trim() || argv[6]!=="--idempotency-key" || !argv[7] || argv[8]!=="--format=json")fail("INVALID_INPUT");
      const claim=this.claimProvider(userId,slot,"operation");
      const owner=this.#claimOwner(claim);
      this.#db.query("UPDATE personal_provider_claims SET consumer_request_id=?,consumer_runtime_ticket=? WHERE ticket=?").run(run.requestId,run.ticket,owner.ticket);
      owner.ownerMessage={generation,identityJson,argv:[...argv],scope,requestId:run.requestId,authorize};
      return claim;
    });
  }
  assertOwnerMessageLaunch(handle:PersonalProviderClaim,userId:string,generation:number|null,identity:PersonalExternalIdentity|null,argv:readonly string[]):void {
    const owner=this.#claimOwner(handle),send=owner.ownerMessage;
    this.#decision(userId,undefined,()=>{
      if(!send || owner.userId!==userId || !isDwsSlot(owner.provider) || send.generation!==generation || !identity || JSON.stringify(validateIdentity(identity))!==send.identityJson || JSON.stringify(argv)!==JSON.stringify(send.argv) || send.authorize()!==true)fail("CONFLICT");
      const run=this.#scope(send.scope),request=this.#request(userId,send.requestId);
      this.#boundRuntime(request);
      if(run.requestId!==send.requestId || JSON.parse(request.agent_json).ownerAccountId!==userId)fail("CONFLICT");
      this.#grantClaim(owner,"operation");this.#capturedAuthority(owner);this.#binding(userId,owner.provider,send.generation);
      if(this.#account(userId,owner.provider)!.identity_json!==send.identityJson)fail("CONFLICT");
    });
  }
  armOwnerMessage(handle:PersonalProviderClaim,generation:number):PersonalProcessIntent {
    const owner=this.#claimOwner(handle),send=owner.ownerMessage;if(!send || send.generation!==generation)fail("CONFLICT");
    return this.#decision(owner.userId,undefined,time=>{
      this.assertOwnerMessageLaunch(handle,owner.userId,generation,JSON.parse(send.identityJson),send.argv);
      return this.#arm(owner,{kind:"owner_message",generation,identityJson:send.identityJson,argvHash:snapshotHash(send.argv),requestId:send.requestId},time);
    });
  }
  assertTwinSendLaunch(handle:PersonalProviderClaim,userId:string,generation:number|null,identity:PersonalExternalIdentity|null,argv:readonly string[]):void {
    const owner=this.#claimOwner(handle),send=owner.twinSend;
    this.#decision(userId,undefined,()=>{
      if(!send || owner.userId!==userId || !isDwsSlot(owner.provider) || owner.kind || owner.purpose!=="operation" || generation!==send.generation || !identity || JSON.stringify(validateIdentity(identity))!==send.identityJson || JSON.stringify(argv)!==JSON.stringify(send.argv)) fail("CONFLICT");
      const claim=this.#grantClaim(owner,"operation");this.#capturedAuthority(owner);this.#binding(userId,owner.provider,generation);
      const current=this.#twinSendConfiguration(userId,generation,send.conversationId,send.twinId,send.groupId);
      if(claim.generation!==generation || current.configHash!==send.configHash || current.groupHash!==send.groupHash || send.authorize()!==true) fail("CONFLICT");
    });
  }
  assertTwinStopLaunch(handle:PersonalProviderClaim,userId:string,generation:number|null,identity:PersonalExternalIdentity|null,argv:readonly string[]):void {
    const owner=this.#claimOwner(handle);
    this.#cleanupDecision(userId,undefined,()=>{
      const claim=this.#claim(owner), account=this.#account(userId,owner.provider);
      const sub=this.#db.query<{subscription_id:string;stopped_at:number|null},[string]>("SELECT subscription_id,stopped_at FROM personal_twin_stream_subscriptions WHERE ticket=?").get(owner.ticket);
      if(!owner.kind || owner.userId!==userId || !isDwsSlot(owner.provider) || generation!==claim.generation || !account?.identity_json || !identity || JSON.stringify(validateIdentity(identity))!==account.identity_json || !sub || sub.stopped_at!==null || JSON.stringify(argv)!==JSON.stringify(["event","stop",sub.subscription_id])) fail("CONFLICT");
      this.#allClosed(owner.ticket);
    });
  }
  assertTwinCleanupProbeLaunch(handle:PersonalProviderClaim,userId:string,generation:number|null,identity:PersonalExternalIdentity|null,argv:readonly string[]):void {
    const owner=this.#claimOwner(handle);
    this.#cleanupDecision(userId,undefined,()=>{
      const claim=this.#claim(owner),account=this.#account(userId,owner.provider);
      const sub=this.#db.query<{subscription_id:string;stopped_at:number|null},[string]>("SELECT subscription_id,stopped_at FROM personal_twin_stream_subscriptions WHERE ticket=?").get(owner.ticket);
      if(!owner.kind || !owner.cleanupOnly || owner.userId!==userId || generation!==claim.generation || !account?.identity_json || !identity || JSON.stringify(validateIdentity(identity))!==account.identity_json || !sub || sub.stopped_at!==null || !DWS_CONTRACT_PROBES.some(item=>JSON.stringify(item)===JSON.stringify(argv))) fail("CONFLICT");
      this.#allClosed(owner.ticket);
    });
  }
  #capabilityIds(owner: ClaimOwner): readonly string[] {
    const capture=this.#captured(owner);
    if(capture) return capture.capabilities;
    fail("CONFLICT");
  }
  bindingPluginResources(userId:string,p:PersonalProvider,generation:number): PluginClaimCapture | null {
    return this.#cleanupDecision(userId,undefined,()=>{
      provider(p);integer(generation);
      const row=this.#db.query<{capture_json:string},[string,string,number]>("SELECT capture_json FROM personal_plugin_binding_resources WHERE user_id=? AND plugin_id=? AND generation=?").get(userId,p,generation);
      return row?JSON.parse(row.capture_json):null;
    });
  }
  /** Host bootstrap inventory: active bindings and unpublished candidates; no credential content. */
  legacyPluginGenerations():Array<{userId:string;pluginId:string;generation:number}> {
    const rows=this.#db.query<{user_id:string;provider:string;counter:number;generation:number;candidate_generation:number|null},[]>("SELECT user_id,provider,counter,CASE WHEN state='connected' AND identity_json IS NOT NULL THEN generation ELSE 0 END AS generation,candidate_generation FROM personal_accounts").all();
    return rows.flatMap(row=>[...new Set([row.generation,row.candidate_generation].filter((g):g is number=>g!==null&&g>0))].map(generation=>({userId:row.user_id,pluginId:row.provider,generation})));
  }
  /** Trusted bootstrap seam; exact legacy resource selection must be supplied, never inferred. */
  retainBindingPluginResources(userId:string,p:PersonalProvider,generation:number,capture:PluginClaimCapture):void {
    this.#cleanupDecision(userId,undefined,()=>{
      provider(p);integer(generation,1);if(capture.selection.ref.pluginId!==packageForSlot(p))fail("INVALID_INPUT");
      const existing=this.bindingPluginResources(userId,p,generation);
      if(existing && JSON.stringify(existing)!==JSON.stringify(capture))fail("CONFLICT");
      new PluginReferences(this.plugins()).retainResourceSelection({kind:"account_cleanup",id:`${userId}:${p}:${generation}`},capture.selection);
      this.#db.query("INSERT OR IGNORE INTO personal_plugin_binding_resources VALUES(?,?,?,?)").run(userId,p,generation,JSON.stringify(capture));
    });
  }
  /** Call only after positive credential-generation cleanup; keeps old cleanup resources until then. */
  releaseBindingPluginResources(userId:string,p:PersonalProvider,generation:number):void {
    this.#cleanupDecision(userId,undefined,()=>{
      provider(p);integer(generation,1);
      new PluginReferences(this.plugins()).releasePluginRefs({kind:"account_cleanup",id:`${userId}:${p}:${generation}`});
      this.#db.query("DELETE FROM personal_plugin_binding_resources WHERE user_id=? AND plugin_id=? AND generation=?").run(userId,p,generation);
    });
  }
  /** Loop state is accessible only from the trusted parent control store. */
  loops(): LoopStore {
    return guarded(() => {
      if (this.#closed || this.#readOnly) fail("UNAVAILABLE");
      return this.#loops ??= new LoopStore(this.#db);
    });
  }
  /** Durable records of tasks parked on a question with their round closed (C1b); same database, additive table. */
  parks(): TaskParkStore {
    return guarded(() => {
      if (this.#closed || this.#readOnly) fail("UNAVAILABLE");
      return this.#parks ??= new TaskParkStore(this.#db);
    });
  }
  /** What the account took over from another VoxLoom of the same person; same database, additive tables. */
  transfers(): TransferStore {
    return guarded(() => {
      if (this.#closed || this.#readOnly || this.#rehearsal) fail("UNAVAILABLE");
      return this.#transfers ??= new TransferStore(this.#db);
    });
  }
  /** Durable records of the owner's Changes (pending and recently ended); same database, additive table. */
  changes(): ChangeStore {
    return guarded(() => {
      if (this.#closed || this.#readOnly) fail("UNAVAILABLE");
      return this.#changes ??= new ChangeStore(this.#db);
    });
  }
  sharedInstructions(userId: string): { revision: number; instructions: string } {
    return guarded(() => {
      uuid(userId);
      if (this.#closed || this.#readOnly || this.#rehearsal) fail("UNAVAILABLE");
      if (!this.#isUserEnabled(userId)) fail("NOT_FOUND");
      return this.#db.query<{ revision: number; instructions: string }, [string]>(
        "SELECT revision,instructions FROM personal_shared_instructions WHERE user_id=?",
      ).get(userId) ?? { revision: 1, instructions: "" };
    });
  }

  setSharedInstructions(userId: string, expectedRevision: number, instructions: string): { revision: number } {
    return this.#decision(userId, undefined, () => {
      const { revision } = this.sharedInstructions(userId);
      if (revision !== expectedRevision) fail("CONFLICT");
      const next = revision + 1;
      this.#db.query(`INSERT INTO personal_shared_instructions (user_id,revision,instructions) VALUES (?,?,?)
        ON CONFLICT (user_id) DO UPDATE SET revision=excluded.revision,instructions=excluded.instructions`).run(userId, next, instructions);
      return { revision: next };
    });
  }
  /**
   * Requests whose runtime slot is not closed: the runs a previous process left open (C3). Plain read, no account gate: the caller
   * only fences (`beginRuntimeRecovery`), which a disabled owner may also undergo.
   */
  openRuntimeSlots(limit: number): Array<{ userId: string; requestId: string; phase: "reserved" | "starting" | "bound" | "cleanup_pending" }> {
    return guarded(() => this.#db.query<{ user_id: string; request_id: string; phase: "reserved" | "starting" | "bound" | "cleanup_pending" }, [number]>(
      "SELECT user_id,request_id,phase FROM personal_runtime_slots WHERE phase<>'closed' ORDER BY rowid LIMIT ?").all(Math.max(1, Math.min(10_000, limit)))
      .map(row => ({ userId: row.user_id, requestId: row.request_id, phase: row.phase })));
  }
  /** Personal schedules share this database; every method of the returned store is scoped by user id. */
  schedules(): PersonalScheduleStore {
    return guarded(() => {
      if (this.#closed || this.#readOnly) fail("UNAVAILABLE");
      return this.#schedules ??= new PersonalScheduleStore(this.#db);
    });
  }
  /** Generic async task monitors (`personal_watches`) share this database; every method is scoped by user id. */
  watches(): PersonalWatchStore {
    return guarded(() => {
      if (this.#closed || this.#readOnly) fail("UNAVAILABLE");
      return this.#watches ??= new PersonalWatchStore(this.#db);
    });
  }
  /** The wake queue (`personal_wakes`: finished background work waiting to wake its conversation's Agent) shares this database. */
  wakes(): PersonalWakeStore {
    return guarded(() => {
      if (this.#closed || this.#readOnly) fail("UNAVAILABLE");
      return this.#wakes ??= new PersonalWakeStore(this.#db);
    });
  }
  /** Agent collaboration state shares this database. */
  qcaOutbound(options: Omit<QcaOutboundOptions, "db" | "store">): QcaOutboundAdapter {
    return new QcaOutboundAdapter({ ...options, db: this.#db, store: this.collaboration() });
  }

  collaboration(): PersonalCollaborationStore {
    return guarded(() => {
      if (this.#closed || this.#readOnly) fail("UNAVAILABLE");
      return this.#collaboration ??= new PersonalCollaborationStore(this.#db);
    });
  }
  /** Artifact revisions (metadata here, bytes under the given root) share this database. */
  artifacts(options: ArtifactStoreOptions): ArtifactStore {
    return guarded(() => {
      if (this.#closed || this.#readOnly) fail("UNAVAILABLE");
      return new ArtifactStore(this.#db, this.collaboration(), options);
    });
  }
  /** Inbound A2A task records share this database. */
  a2aInbound(): A2aInboundStore {
    return guarded(() => {
      if (this.#closed || this.#readOnly) fail("UNAVAILABLE");
      return this.#a2aInbound ??= new A2aInboundStore(this.#db);
    });
  }
  /** What each outside A2A caller was granted. */
  a2aToolGrants(): A2aToolGrantStore {
    return guarded(() => {
      if (this.#closed || this.#readOnly) fail("UNAVAILABLE");
      return this.#a2aToolGrants ??= new A2aToolGrantStore(this.#db);
    });
  }
  /** Short-lived download links for artifacts served to A2A peers. */
  a2aArtifactLinks(): A2aArtifactLinkStore {
    return guarded(() => {
      if (this.#closed || this.#readOnly) fail("UNAVAILABLE");
      return this.#a2aArtifactLinks ??= new A2aArtifactLinkStore(this.#db);
    });
  }
  close(): void { guarded(() => {
    if (this.#spawning) fail("UNAVAILABLE");
    if (!this.#closed) { this.#db.close(); this.#closed = true; }
  }); }
  #decision<T>(userId: string, now: number | undefined, fn: (time: number) => T): T {
    return this.#cleanupDecision(userId, now, (time) => {
      if (this.#isUserEnabled(userId) !== true) fail("NOT_FOUND");
      return fn(time);
    });
  }
  /** Bounded cleanup-only callers below; never used to grant authority to a disabled owner. */
  #cleanupDecision<T>(userId: string, now: number | undefined, fn: (time: number) => T): T {
    return guarded(() => {
      uuid(userId);
      if (this.#closed || this.#spawning) fail("UNAVAILABLE");
      const started = performance.now(); let begin: number | undefined, bodyEnd: number | undefined;
      const run = this.#db.transaction(() => { begin = performance.now(); try { return fn(integer(now === undefined ? Date.now() : now)); } finally { bodyEnd = performance.now(); } });
      try {
        if (!this.#readOnly) return run.immediate();
        try { return run.deferred(); } catch (error) {
          if (/BUSY|LOCKED/.test(String((error as { code?: string }).code))) throw new PersonalRecoveryError("STORE_BUSY");
          throw error;
        }
      } finally {
        const end = performance.now();
        if (end - started >= 100) log("warn", "personal-control", "control_transaction_slow", { entry: "cleanup_decision", pid: process.pid, total_ms: Math.round(end-started), begin_ms: Math.round(Math.max(0,(begin ?? end)-started)), body_ms: Math.round(Math.max(0,(bodyEnd ?? begin ?? end)-(begin ?? end))), commit_ms: Math.round(Math.max(0,end-(bodyEnd ?? end))) });
      }
    });
  }
  #account(userId: string, p: PersonalProvider): AccountRow | null {
    return this.#db.query<AccountRow, [string, string]>("SELECT * FROM personal_accounts WHERE user_id=? AND provider=?").get(userId, p);
  }
  #ensureAccount(userId: string, p: PersonalProvider): AccountRow {
    this.#db.query("INSERT OR IGNORE INTO personal_accounts(user_id,provider) VALUES(?,?)").run(userId, p);
    return this.#account(userId, p)!;
  }
  #changed(changes: number): void { if (changes !== 1) fail("CONFLICT"); }
  #sessionRow(userId: string, sessionId: string): AuthSessionRow {
    const row = this.#db.query<AuthSessionRow, [string, string]>("SELECT * FROM personal_auth_sessions WHERE session_id=? AND user_id=?").get(sessionId, userId);
    if (!row) fail("NOT_FOUND");
    return row;
  }
  /** Persists due expiries for one owner; a row never returns to active. */
  #expireDue(userId: string, time: number): void {
    this.#db.query(`UPDATE personal_auth_sessions SET status='expired',revision=revision+1 WHERE user_id=? AND status='active' AND deadline<=?`).run(userId, time);
  }
  /** Linked-session fence for arm/start/activate. Tickets without a session (independent candidates) are unaffected. */
  #sessionFence(ticket: string, time?: number): AuthSessionRow | null {
    const row = this.#db.query<AuthSessionRow, [string]>("SELECT * FROM personal_auth_sessions WHERE ticket=?").get(ticket);
    if(row) {
      const resource=this.#db.query<{capture_json:string},[string]>("SELECT capture_json FROM personal_plugin_claim_resources WHERE ticket=?").get(ticket);
      if(resource){const c=JSON.parse(resource.capture_json) as PluginClaimCapture;if(c.grantGeneration===null)fail("CONFLICT");this.installations().assertGrant(row.user_id,packageForSlot(row.provider),c.grantGeneration);}
    }
    if (row && (row.status !== "active" || (time !== undefined && time >= row.deadline))) fail("CONFLICT");
    return row;
  }
  #binding(userId: string, p: PersonalProvider, generation: number): PersonalAccountView {
    const row = this.#account(userId, p);
    if (!row || row.state !== "connected" || row.generation !== generation || !row.identity_json) fail("CONFLICT");
    const native = this.#nativeDwsRow(p);
    if(native && (native.owner!==userId || this.#nativeDwsHost?.ownerAccountId!==userId || !native.wasPresent))fail("CONFLICT");
    return accountView(p, row);
  }
  #request(userId: string, requestId: string): RequestRow {
    uuid(requestId);
    const row = this.#db.query<RequestRow, [string, string]>("SELECT * FROM personal_requests WHERE request_id=? AND user_id=?").get(requestId, userId);
    if (!row) fail("NOT_FOUND");
    return row;
  }
  #pins(requestId: string): PinRow[] {
    return this.#db.query<PinRow, [string]>("SELECT * FROM personal_request_accounts WHERE request_id=? ORDER BY provider").all(requestId);
  }
  #pin(requestId: string, p: PersonalProvider): PinRow {
    const pin = this.#db.query<PinRow, [string, string]>("SELECT * FROM personal_request_accounts WHERE request_id=? AND provider=?").get(requestId, p);
    if (!pin) fail("CONFLICT");
    return pin;
  }
  #requestView(row: RequestRow): PersonalAdmittedRequest {
    return { teamContext: row.team_context_json, requestId: row.request_id, userId: row.user_id, source: JSON.parse(row.source_json) as PersonalRequestSource,
      agent: JSON.parse(row.agent_json) as PersonalRequestAgent, policy: JSON.parse(row.policy_json) as PersonalTaskPolicy,
      inputDigest: row.input_digest, accountPins: this.#pins(row.request_id).map(pinView), audience: "private",
      createdAt: row.created_at, revision: row.revision, revokedAt: row.revoked_at };
  }
  #live(row: RequestRow): void { if (row.revoked_at !== null) fail("CONFLICT"); }
  #assigned(row: RequestRow, assignment: PersonalRuntimeAssignment): void {
    this.#boundRuntime(row);
    if (row.runtime_json !== JSON.stringify(validateRuntime(assignment))) fail("CONFLICT");
  }
  #runtimeOwner(handle: PersonalRuntimeClaim): RuntimeOwner {
    const owner = this.#runtimeClaims.get(handle);
    if (!owner) fail("INVALID_INPUT");
    return owner;
  }
  #runtimeSlot(row: RequestRow): RuntimeSlot | null {
    return this.#db.query<RuntimeSlot, [string, string]>("SELECT * FROM personal_runtime_slots WHERE request_id=? AND user_id=?")
      .get(row.request_id, row.user_id);
  }
  #runtimeResource(row: RequestRow): { slot: RuntimeSlot; claim: RuntimeClaimRow } {
    const slot = this.#runtimeSlot(row);
    if (!slot) fail("CONFLICT");
    const claim = this.#db.query<RuntimeClaimRow, [string, number]>("SELECT * FROM personal_runtime_claims WHERE request_id=? AND generation=?")
      .get(row.request_id, slot.generation);
    if (!claim || claim.user_id !== row.user_id || claim.phase !== slot.phase) fail("CONFLICT");
    return { slot, claim };
  }
  #ownedRuntime(owner: RuntimeOwner) {
    const request = this.#request(owner.userId, owner.requestId);
    const resource = this.#runtimeResource(request); const { claim, slot } = resource;
    if (claim.ticket !== owner.ticket || claim.owner_nonce !== this.#ownerNonce || slot.generation !== owner.generation) fail("CONFLICT");
    return { request, ...resource };
  }
  #boundRuntime(row: RequestRow): PersonalRuntimeAssignment {
    this.#live(row);
    const { slot, claim } = this.#runtimeResource(row);
    if (slot.phase !== "bound" || claim.closed_at !== null || !claim.process_ref || !claim.connection_ref || !row.runtime_json) fail("CONFLICT");
    const assignment = validateRuntime(JSON.parse(row.runtime_json));
    if (assignment.processGeneration !== slot.generation || assignment.runtimeRunId !== row.runtime_run_id) fail("CONFLICT");
    return assignment;
  }
  #runtimeConnection(owner: RuntimeOwner, connection: object): PersonalRuntimeConnectionScope {
    const { request, claim } = this.#ownedRuntime(owner);
    const assignment = this.#boundRuntime(request);
    if (!owner.capture || owner.capture.connection !== connection || owner.capture.ref !== claim.connection_ref
      || owner.capture.assignment !== request.runtime_json) fail("CONFLICT");
    return Object.freeze({ userId: owner.userId, requestId: owner.requestId, assignment: Object.freeze(assignment) });
  }
  #moveRuntime(slot: RuntimeSlot, claim: RuntimeClaimRow, phase: RuntimePhase, closedAt: number | null = null): PersonalRuntimeFence {
    const revision = next(slot.revision);
    this.#changed(this.#db.query("UPDATE personal_runtime_claims SET phase=?,closed_at=? WHERE ticket=? AND phase=?")
      .run(phase, closedAt, claim.ticket, claim.phase).changes);
    this.#changed(this.#db.query("UPDATE personal_runtime_slots SET phase=?,revision=? WHERE request_id=? AND generation=? AND revision=? AND phase=?")
      .run(phase, revision, slot.request_id, slot.generation, slot.revision, slot.phase).changes);
    return Object.freeze({ generation: slot.generation, revision });
  }
  #descriptor(row: RequestRow, id: PersonalActionId): FrozenAction {
    this.#live(row);
    const policy = JSON.parse(row.policy_json) as PersonalTaskPolicy;
    if (row.catalog_revision !== PERSONAL_ACTION_CATALOG_REVISION || policy.catalogRevision !== row.catalog_revision || !policy.actionIds.includes(id)) fail("CONFLICT");
    const frozen = this.#db.query<{ descriptor_json: string }, [string, string]>(
      "SELECT descriptor_json FROM personal_request_actions WHERE request_id=? AND action_id=?",
    ).get(row.request_id, id);
    const current = catalogAction(id);
    if (!frozen || frozen.descriptor_json !== JSON.stringify(current)) fail("CONFLICT");
    return current;
  }
  /** A request admitted in rehearsal, read by a store that is itself in rehearsal. False for every other combination. */
  #rehearsalRow(row: RequestRow): boolean {
    return this.#rehearsal && isRehearsalSource(JSON.parse(row.source_json) as PersonalRequestSource);
  }
  /** Whether this request is a rehearsal request AND this store is a rehearsal store (the condition of the rehearsal seam). */
  isRehearsalRequest(userId: string, requestId: string): boolean {
    return this.#decision(userId, undefined, () => this.#rehearsalRow(this.#request(userId, requestId)));
  }
  /** Shared captured installation/account fence, before holds, metadata replay or effects. */
  assertRunActionGrant(userId:string,requestId:string,actionId:PersonalActionId):void {
    this.#decision(userId,undefined,()=>{
      const row=this.#request(userId,requestId),descriptor=this.#descriptor(row,actionId);
      if(this.#rehearsalRow(row))return;
      this.#runActionGrant(row,descriptor);
    });
  }
  /** The catalog, policies and plugin snapshots name a package. The immutable action/account/operation FK chain names its physical credential. */
  #actionSlot(row: RequestRow, provider: PersonalProvider): PersonalProvider {
    const pkg = packageForSlot(provider);
    const slot = this.pluginCredentialProvider(row.user_id, row.request_id, pkg);
    if (provider !== pkg && provider !== slot) fail("CONFLICT");
    return slot;
  }
  #runActionGrant(row:RequestRow,descriptor:FrozenAction):void {
    const entry=this.snapshots().assertGrant(row.request_id,descriptor.provider);
    if(entry.accountGeneration===null || this.plugins().version(entry.ref).pkg.definition.auth===null)fail("CONFLICT");
    const pin=this.#pin(row.request_id,this.#actionSlot(row,descriptor.provider));
    if(pin.generation!==entry.accountGeneration)fail("CONFLICT");
    const account=this.#binding(row.user_id,pin.provider,entry.accountGeneration);
    if(!samePrincipal(pin.identity_json,JSON.stringify(account.identity)))fail("CONFLICT");
    new PluginRegistry(this.plugins()).resolveDependencies({ref:entry.ref,dependencyBindingRef:entry.dependencyBindingRef});
  }
  #usable(row: RequestRow, descriptor: FrozenAction, pin: PinRow): void {
    // Rehearsal seam: no real account exists or is consulted; the request's pins stay null for good.
    if (this.#rehearsalRow(row)) return;
    // Defensive: a rehearsal row read by a real store stays inert even if its pins are somehow non-null.
    if (isRehearsalSource(JSON.parse(row.source_json) as PersonalRequestSource)) fail("CONFLICT");
    this.#runActionGrant(row,descriptor);
    if (pin.generation === null) fail("CONFLICT");
    const account = this.#binding(row.user_id, pin.provider, pin.generation);
    if (!samePrincipal(pin.identity_json, JSON.stringify(account.identity))
      || !account.capabilities.some((c) => c.id === descriptor.requiredCapability && c.ready)) fail("CONFLICT");
  }
  #operation(row: RequestRow, operationId: string): OperationRow {
    uuid(operationId);
    const operation = this.#db.query<OperationRow, [string, string]>(
      "SELECT * FROM personal_operations WHERE request_id=? AND operation_id=?",
    ).get(row.request_id, operationId);
    if (!operation) fail("NOT_FOUND");
    return operation;
  }
  /** `parked`: the call's round is closed (Step 3), so no runtime slot is bound; every other check stays. */
  #activeOperation(row: RequestRow, operation: OperationRow, parked = false): void {
    if (parked) this.#live(row); else this.#boundRuntime(row);
    const descriptor = this.#operationDescriptor(row, operation);
    const pin = this.#pin(row.request_id, this.#actionSlot(row, descriptor.provider));
    this.#usable(row, descriptor, pin);
    if (operation.runtime_json !== row.runtime_json || operation.binding_generation !== pin.generation
      || operation.identity_json !== pin.identity_json) fail("CONFLICT");
  }
  #operationDescriptor(row: RequestRow, operation: OperationRow): FrozenAction {
    const descriptor = this.#descriptor(row, operation.action_id);
    if (operation.provider !== this.#actionSlot(row, descriptor.provider) || operation.catalog_revision !== row.catalog_revision
      || operation.descriptor_json !== JSON.stringify(descriptor) || operation.approval_class !== descriptor.approvalClass) fail("CONFLICT");
    // Re-derive every business tuple field from the catalog, never trust a persisted/caller effect.
    let prepared;
    try { prepared = preparePersonalAction(operation.action_id, JSON.parse(operation.arguments_json)); } catch { fail("CONFLICT"); }
    if (JSON.stringify(prepared.normalizedArguments) !== operation.arguments_json || prepared.argumentsDigest !== operation.digest
      || prepared.targetSummary !== operation.target_summary || prepared.effectSummary !== operation.effect_summary
      || JSON.stringify({ callId: operation.call_id, actionId: operation.action_id, arguments: prepared.normalizedArguments }) !== operation.admission_json) fail("CONFLICT");
    return descriptor;
  }
  #clearApprovals(requestId: string, p?: PersonalProvider): void {
    if (p === undefined) this.#db.query("DELETE FROM personal_approvals WHERE request_id=? AND state NOT IN ('consumed','rejected')").run(requestId);
    else this.#db.query(`DELETE FROM personal_approvals WHERE request_id=? AND state NOT IN ('consumed','rejected') AND operation_id IN
      (SELECT operation_id FROM personal_operations WHERE request_id=? AND provider=?)`).run(requestId, requestId, p);
  }
  #clearAccountApprovals(userId: string, p: PersonalProvider): void {
    this.#db.query(`DELETE FROM personal_approvals WHERE state NOT IN ('consumed','rejected') AND operation_id IN
      (SELECT o.operation_id FROM personal_operations o JOIN personal_requests r ON r.request_id=o.request_id WHERE r.user_id=? AND o.provider=?)`).run(userId, p);
  }

  #claimOwner(handle: PersonalProviderClaim): ClaimOwner {
    const owner = this.#claims.get(handle);
    if (!owner) fail("INVALID_INPUT");
    return owner;
  }
  #intentOwner(handle: PersonalProcessIntent): IntentOwner {
    const owner = this.#intents.get(handle);
    if (!owner) fail("INVALID_INPUT");
    return owner;
  }
  #claim(owner: ClaimOwner): ClaimRow {
    const row = this.#db.query<ClaimRow, [string]>("SELECT * FROM personal_provider_claims WHERE ticket=?").get(owner.ticket);
    const fence = this.#db.query<{ counter: number }, [string, string]>(
      "SELECT counter FROM personal_provider_fences WHERE user_id=? AND provider=?").get(owner.userId, owner.provider);
    const streamAuthority=owner.kind ? this.#db.query<{owner_nonce:string},[string,string]>("SELECT owner_nonce FROM personal_twin_stream_owners WHERE user_id=? AND provider=?").get(owner.userId,owner.provider) : null;
    if (!row || row.owner_nonce !== (owner.cleanupOnly ? owner.recoveredOwnerNonce : this.#ownerNonce) || (owner.kind && streamAuthority?.owner_nonce!==this.#ownerNonce) || row.user_id !== owner.userId || row.provider !== owner.provider
      || row.fence !== owner.fence || (!owner.kind && fence?.counter !== owner.fence) || row.claim_kind !== (owner.kind ?? "ordinary") || row.stream_slot !== (owner.streamSlot ?? null)
      || row.purpose !== owner.purpose || row.released_at !== null) fail("CONFLICT");
    return row;
  }
  #grantClaim(owner: ClaimOwner, purpose: PersonalProviderPurpose): ClaimRow {
    const row = this.#claim(owner);
    if (row.purpose !== purpose || row.cancel || row.phase === "sealed" || row.phase === "cleanup_pending"
      || this.#account(owner.userId, owner.provider)?.state === "revoking") fail("CONFLICT");
    return row;
  }
  #allClosed(ticket: string): void {
    if (this.#db.query("SELECT nonce FROM personal_process_intents WHERE ticket=? AND closed_at IS NULL").get(ticket)) fail("CONFLICT");
  }
  #candidate(owner: ClaimOwner, attemptId: string, generation: number): AccountRow {
    text(attemptId); integer(generation, 1);
    const claim = this.#grantClaim(owner, "auth");
    const row = this.#account(owner.userId, owner.provider);
    if (!row || row.attempt_id !== attemptId || row.candidate_generation !== generation
      || claim.attempt_id !== attemptId || claim.generation !== generation) fail("CONFLICT");
    return row;
  }
  #intent(owner: IntentOwner): IntentRow {
    this.#claim(owner.claim);
    const row = this.#db.query<IntentRow, [string]>("SELECT * FROM personal_process_intents WHERE nonce=?").get(owner.nonce);
    if (!row || row.ticket !== owner.claim.ticket || row.snapshot_json !== owner.snapshot) fail("CONFLICT");
    return row;
  }
  #scope(scope: PersonalRunScope) {
    if(!scope || typeof scope!=="object")fail("INVALID_INPUT");
    const owner=this.#runtimeOwner(scope.runtimeClaim);
    const connection=this.#runtimeConnection(owner,scope.connection);
    return {...connection,ticket:owner.ticket};
  }
  /** Durable consumer fence reused at claim/arm/start/ongoing supervision. */
  #consumer(owner:ClaimOwner,requestId:string,runtimeTicket?:string,processGeneration?:number) {
    const claim=this.#grantClaim(owner,"operation"), request=this.#request(owner.userId,requestId);
    const assignment=this.#boundRuntime(request), runtime=this.#runtimeResource(request).claim;
    if(runtimeTicket!==undefined && runtime.ticket!==runtimeTicket || processGeneration!==undefined && assignment.processGeneration!==processGeneration)fail("CONFLICT");
    if(claim.consumer_request_id!==null && (claim.consumer_request_id!==requestId || claim.consumer_runtime_ticket!==runtime.ticket))fail("CONFLICT");
    const plugin=packageForSlot(owner.provider);
    if(this.pluginCredentialProvider(owner.userId,requestId,plugin)!==owner.provider)fail("CONFLICT");
    const entry=this.snapshots().assertGrant(requestId,plugin), capture=this.#captured(owner);
    if(entry.commandBindings.length===0 || entry.accountGeneration!==claim.generation || !capture || capture.grantGeneration!==entry.installationGrantGeneration
      || JSON.stringify(capture.selection)!==JSON.stringify({ref:entry.ref,dependencyBindingRef:entry.dependencyBindingRef})
      || JSON.stringify(capture.config)!==JSON.stringify(entry.config))fail("CONFLICT");
    new PluginRegistry(this.plugins()).resolveDependencies(capture.selection);
    const authless=this.plugins().version(entry.ref).pkg.definition.auth===null;
    if(authless) {if(entry.accountGeneration!==null)fail("CONFLICT");}
    else {if(entry.accountGeneration===null)fail("CONFLICT");this.#binding(owner.userId,owner.provider,entry.accountGeneration);}
    return {requestId,runtimeClaimTicket:runtime.ticket,processGeneration:assignment.processGeneration};
  }
  #arm(owner: ClaimOwner, snapshot: IntentSnapshot, time: number): PersonalProcessIntent {
    this.#allClosed(owner.ticket);
    const nonce = randomUUID(); const frozen = JSON.stringify(snapshot);
    this.#changed(this.#db.query(`INSERT INTO personal_process_intents(nonce,ticket,request_id,operation_id,snapshot_json,phase,armed_at,consumer_request_id)
      VALUES(?,?,?,?,?,'armed',?,?)`).run(nonce, owner.ticket, snapshot.kind === "operation" ? snapshot.requestId : null,
        snapshot.kind === "operation" ? snapshot.operationId : null, frozen, time, snapshot.kind === "exec" || snapshot.kind === "operation" || snapshot.kind === "owner_message" ? snapshot.requestId : null).changes);
    this.#changed(this.#db.query("UPDATE personal_provider_claims SET phase='armed',generation=? WHERE ticket=?")
      .run(snapshot.generation, owner.ticket).changes);
    const handle = Object.freeze({}) as PersonalProcessIntent;
    this.#intents.set(handle, { claim: owner, nonce, snapshot: frozen, attempted: false });
    return handle;
  }
  /** CONFLICT includes a busy provider. Only explicit owner cleanup can release its durable slot. */
  claimProvider(userId: string, p: PersonalProvider, purpose: PersonalProviderPurpose, now?: number, runScope?: PersonalRunScope): PersonalProviderClaim {
    return this.#claimProvider(userId,p,purpose,now,false,runScope);
  }
  /** Dedicated one-scope probe authority granted only to the trusted twin contract host. */
  claimTwinProbe(userId:string,slot:string,generation:number):PersonalProviderClaim {
    return this.#decision(userId,undefined,()=>{
      if(this.#dwsSlot(userId,generation)!==slot)fail("CONFLICT");
      return this.#claimProvider(userId,slot,"health",undefined,false,undefined,generation);
    });
  }
  /** Cleanup-adapter work only: retained binding resources, never business execution. */
  claimPluginMaintenance(userId:string,p:PersonalProvider):PersonalProviderClaim {return this.#claimProvider(userId,p,"health",undefined,true);}
  #claimProvider(userId: string, p: PersonalProvider, purpose: PersonalProviderPurpose, now: number | undefined, maintenance:boolean, runScope?:PersonalRunScope,nativeTwinGeneration?:number): PersonalProviderClaim {
    return this.#decision(userId, now, (time) => {
      provider(p);
      if (this.#nativeDwsRow(p) && (purpose==="auth" || maintenance || this.#nativeDwsHost?.ownerAccountId!==userId)) fail("CONFLICT");
      const scope=runScope===undefined?null:this.#scope(runScope);
      if(scope && (scope.userId!==userId || purpose!=="operation"))fail("CONFLICT");
      const plugin=packageForSlot(p);
      if(scope){const bound=this.pluginCredentialProvider(userId,scope.requestId,plugin);if(p!==plugin && p!==bound)fail("CONFLICT");p=bound;}
      const entry=scope?this.snapshots().assertGrant(scope.requestId,plugin):null;
      const authless=entry!==null&&this.plugins().version(entry.ref).pkg.definition.auth===null;
      if(entry && ((!authless && entry.accountGeneration===null) || (authless && entry.accountGeneration!==null) || entry.commandBindings.length===0))fail("CONFLICT");
      const capture:PluginClaimCapture|null=entry?{selection:{ref:entry.ref,dependencyBindingRef:entry.dependencyBindingRef},commandsReady:true,grantGeneration:entry.installationGrantGeneration,config:entry.config,capabilities:[...this.plugins().version(entry.ref).pkg.definition.capabilities]}:this.#captureClaim(userId,p,purpose,maintenance,nativeTwinGeneration);
      if(entry) {if(!authless)this.#binding(userId,p,entry.accountGeneration!);new PluginRegistry(this.plugins()).resolveDependencies(capture!.selection);}
      if (purpose !== "auth" && purpose !== "health" && purpose !== "operation") fail("INVALID_INPUT");
      const account = this.#ensureAccount(userId, p);
      if (account.state === "revoking" || account.attempt_id !== null
        || this.#db.query("SELECT ticket FROM personal_provider_claims WHERE user_id=? AND provider=? AND released_at IS NULL AND (claim_kind='ordinary' OR ? NOT IN ('operation','health'))").get(userId, p, purpose)) fail("CONFLICT");
      const previous = this.#db.query<{ counter: number }, [string, string]>(
        "SELECT counter FROM personal_provider_fences WHERE user_id=? AND provider=?").get(userId, p);
      const fence = next(previous?.counter ?? 0); if (fence >= 4503599627370496) fail("CONFLICT"); const ticket = randomUUID();
      this.#db.query(`INSERT INTO personal_provider_fences(user_id,provider,counter) VALUES(?,?,?)
        ON CONFLICT(user_id,provider) DO UPDATE SET counter=excluded.counter`).run(userId, p, fence);
      this.#db.query(`INSERT INTO personal_provider_claims(ticket,owner_nonce,user_id,provider,fence,purpose,phase,generation,created_at,consumer_request_id,consumer_runtime_ticket)
        VALUES(?,?,?,?,?,?,'reserved',?,?,?,?)`).run(ticket, this.#ownerNonce, userId, p, fence, purpose, authless?null:account.generation, time,scope?.requestId??null,scope?.ticket??null);
      const handle = Object.freeze({}) as PersonalProviderClaim;
      if(capture) {
        this.#db.query("INSERT INTO personal_plugin_claim_resources VALUES(?,?)").run(ticket,JSON.stringify(capture));
        new PluginReferences(this.plugins()).retainResourceSelection({kind: purpose === "auth" ? "auth" : "run",id:ticket},capture.selection);
      }
      this.#claims.set(handle, { ticket, userId, provider: p, fence, purpose });
      return handle;
    });
  }
  releaseClaim(handle: PersonalProviderClaim): void {
    const owner = this.#claimOwner(handle);
    if (owner.kind) fail("CONFLICT");
    this.#cleanupDecision(owner.userId, undefined, (time) => {
      const claim = this.#claim(owner); this.#allClosed(owner.ticket);
      const account = this.#account(owner.userId, owner.provider);
      if (!account || account.attempt_id !== null || (claim.purpose === "auth" && claim.attempt_id !== null
        && claim.phase !== "sealed" && !(claim.cancel && account.state === "revoking"))) fail("CONFLICT");
      this.#changed(this.#db.query("UPDATE personal_provider_claims SET phase='released',released_at=? WHERE ticket=? AND released_at IS NULL")
        .run(time, owner.ticket).changes);
      new PluginReferences(this.plugins()).releasePluginRefs({kind:owner.purpose === "auth"?"auth":"run",id:owner.ticket});
    });
    for(const row of this.#db.query<{request_id:string},[string]>("SELECT request_id FROM personal_plugin_snapshots WHERE user_id=? AND released_at IS NULL").all(owner.userId)){
      try{this.snapshots().release(row.request_id);}catch{/* Pending runtime/other consumer retains all run references. */}
    }
  }
  #twinSearchConfiguration(userId:string,generation:number,twinId?:string) {
    const config=twinId===undefined?this.digitalTwins().getConfig(userId):new TwinInstances(this.#db,this.#isUserEnabled).get(userId,twinId), account=this.#account(userId,this.#dwsSlot(userId,generation));
    if(twinId===undefined) {const id=this.digitalTwins().legacyDefaultId(userId);const legacy=id?new TwinInstances(this.#db,this.#isUserEnabled).get(userId,id):null;if(!legacy || legacy.archivedAt!==null)fail("CONFLICT");}
    if(!config || ("archivedAt" in config && config.archivedAt!==null) || !account?.identity_json) fail("CONFLICT");
    const principal=JSON.parse(account.identity_json) as PersonalExternalIdentity;
    if(config.identity.ownerAccountId!==userId || config.identity.generation!==generation || config.identity.subjectId!==principal.subjectId || config.identity.organizationId!==principal.organizationId) fail("CONFLICT");
    return {hash:snapshotHash(config),identityJson:account.identity_json};
  }
  #twinSelfConfiguration(userId:string,generation:number) {
    const selected=this.#twinStreamConfiguration(userId,generation),account=this.#account(userId,this.#dwsSlot(userId,generation));
    if(!account?.identity_json)fail("CONFLICT");return {hash:selected.hash,identityJson:account.identity_json};
  }
  claimTwinHistory(window:TwinCatchupWindow,mode:"messages"|"schema"="messages"):PersonalProviderClaim {
    if(mode!=="messages"&&mode!=="schema")fail("INVALID_INPUT");
    const frozen=JSON.parse(JSON.stringify(window)) as TwinCatchupWindow,userId=frozen.identity.ownerAccountId,generation=frozen.identity.generation;
    return this.#decision(userId,undefined,()=>{
      const providerSlot=this.#dwsSlot(userId,generation); this.#binding(userId,providerSlot,generation);this.digitalTwins().selfCatchup().assertCurrent(frozen);
      const config=this.#twinSearchConfiguration(userId,generation),claim=this.#claimProvider(userId,providerSlot,"operation",undefined,false,undefined,generation);
      this.#claimOwner(claim).twinHistory={window:frozen,argv:mode==="schema"?["schema","--cli-path","chat +chat-messages","--compact"]:historyArgv(frozen),identityJson:config.identityJson};return claim;
    });
  }
  claimTwinInstanceHistory(window:import('./digital-twin/instance-catchup-store.ts').TwinInstanceCatchupWindow,from:number,to:number,mode:'messages'|'schema'='messages'):PersonalProviderClaim {
    if(mode!=='messages'&&mode!=='schema')fail('INVALID_INPUT');integer(from);integer(to);
    const frozen=JSON.parse(JSON.stringify(window)) as import('./digital-twin/instance-catchup-store.ts').TwinInstanceCatchupWindow,userId=frozen.identity.ownerAccountId,generation=frozen.identity.generation;
    if(from<frozen.from||to>frozen.to||to<=from||to-from>300000)fail('CONFLICT');
    return this.#decision(userId,undefined,()=>{
      const providerSlot=this.#dwsSlot(userId,generation); this.#binding(userId,providerSlot,generation);this.twinInstanceCatchup().assertCurrent(frozen);
      const config=this.#twinSearchConfiguration(userId,generation,frozen.twinId),claim=this.#claimProvider(userId,providerSlot,"operation",undefined,false,undefined,generation);
      this.#claimOwner(claim).twinHistory={window:frozen,argv:mode==='schema'?['schema','--cli-path','chat +chat-messages','--compact']:historyArgv({...frozen,from,to}),identityJson:config.identityJson,instance:true};return claim;
    });
  }
  armTwinHistory(handle:PersonalProviderClaim,generation:number):PersonalProcessIntent {
    const owner=this.#claimOwner(handle),history=owner.twinHistory;if(!history || history.window.identity.generation!==generation)fail("CONFLICT");
    return this.#decision(owner.userId,undefined,time=>{
      this.assertTwinHistoryLaunch(handle,owner.userId,generation,JSON.parse(history.identityJson),history.argv);
      return this.#arm(owner,{kind:"twin_history",generation,identityJson:history.identityJson,window:history.window,argvHash:snapshotHash(history.argv)},time);
    });
  }
  claimTwinSearch(userId:string,generation:number,query:string,twinId?:string,cursor?:string):PersonalProviderClaim {
    if(cursor!==undefined && !validGroupSearchCursor(cursor)) fail("INVALID_INPUT");
    if(typeof query!=="string" || !query.trim() || query.length>512 || /[\x00-\x1f\x7f]/.test(query)) fail("INVALID_INPUT");
    return this.#decision(userId,undefined,()=>{
      const providerSlot=this.#dwsSlot(userId,generation); this.#binding(userId,providerSlot,generation); const config=this.#twinSearchConfiguration(userId,generation,twinId);
      const claim=this.#claimProvider(userId,providerSlot,"operation",undefined,false,undefined,generation);
      const argv=groupSearchArgv(query,cursor);
      this.#claimOwner(claim).twinSearchArgvHash=snapshotHash(argv);this.#claimOwner(claim).twinSearchKind="search";if(twinId!==undefined)this.#claimOwner(claim).twinSearchTwinId=twinId;
      this.#twinSearches.set(claim,{generation,configHash:config.hash,identityJson:config.identityJson,argv,kind:"search",...(twinId===undefined?{}:{twinId})});
      return claim;
    });
  }
  /** Host-only card operation: exact argv is frozen here, never supplied by a model or HTTP caller. */
  claimTwinCard(userId:string,generation:number,twinId:string,argv:readonly string[]):PersonalProviderClaim {
    if(typeof twinId!=="string" || !twinId || twinId.length>128 || !Array.isArray(argv) || argv.length<2 || argv.some(value=>typeof value!=="string" || value.length>32768 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) || argv[0]!=="chat" || (argv[1]!=="+messages-send-card" && argv[1]!=="+messages-update-card")) fail("INVALID_INPUT");
    return this.#decision(userId,undefined,()=>{
      const providerSlot=this.#dwsSlot(userId,generation); this.#binding(userId,providerSlot,generation); const config=this.#twinSearchConfiguration(userId,generation,twinId);
      const claim=this.#claimProvider(userId,providerSlot,"operation",undefined,false,undefined,generation);
      const frozen=[...argv];this.#claimOwner(claim).twinSearchArgvHash=snapshotHash(frozen);this.#claimOwner(claim).twinSearchKind="card";this.#claimOwner(claim).twinSearchTwinId=twinId;
      this.#twinSearches.set(claim,{generation,configHash:config.hash,identityJson:config.identityJson,argv:frozen,kind:"card",twinId});
      return claim;
    });
  }
  /** Report only a locally observed ordinary-claim conflict before the probe is armed. */
  claimTwinSendProbe(userId:string,generation:number):PersonalProviderClaim {
    return this.#decision(userId,undefined,()=>{
      const providerSlot=this.#dwsSlot(userId,generation); this.#binding(userId,providerSlot,generation);
      if (this.#db.query("SELECT 1 FROM personal_provider_claims WHERE user_id=? AND provider=? AND released_at IS NULL AND claim_kind='ordinary'").get(userId,providerSlot)) throw new TwinSendBusyError();
      return this.#claimProvider(userId,providerSlot,"health",undefined,false,undefined,generation);
    });
  }
  /** Exact current-principal lookup only; this is an operation claim, not health authority. */
  claimTwinSelf(userId:string,generation:number):PersonalProviderClaim {
    return this.#decision(userId,undefined,()=>{
      const providerSlot=this.#dwsSlot(userId,generation); this.#binding(userId,providerSlot,generation); const config=this.#twinSelfConfiguration(userId,generation);
      const principal=JSON.parse(config.identityJson) as PersonalExternalIdentity;
      const claim=this.#claimProvider(userId,providerSlot,"operation",undefined,false,undefined,generation);
      const argv=["contact","user","search","--query",principal.subjectId,"--format","json"];
      this.#claimOwner(claim).twinSearchArgvHash=snapshotHash(argv);this.#claimOwner(claim).twinSearchKind="self";
      this.#twinSearches.set(claim,{generation,configHash:config.hash,identityJson:config.identityJson,argv,kind:"self"});
      return claim;
    });
  }
  #twinSendConfiguration(userId:string,generation:number,conversationId:string,twinId?:string,groupId?:string) {
    const found=this.#twinSearchConfiguration(userId,generation,twinId);
    const config=twinId===undefined?this.digitalTwins().getConfig(userId):this.twinInstances().get(userId,twinId);
    if(!config?.enabled || ('archivedAt' in config && config.archivedAt!==null)) fail("CONFLICT");
    const groups=twinId===undefined?this.digitalTwins().listGroups(userId):this.twinInstances().listGroups(userId,twinId);
    const group=groups.find(g=>g.enabled && g.conversationId===conversationId && (groupId===undefined||g.id===groupId) && JSON.stringify(g.identity)===JSON.stringify(config.identity));
    if(!group)fail("CONFLICT");
    return {configHash:found.hash,groupHash:snapshotHash(group),identityJson:found.identityJson};
  }
  /** Trusted host only: authorize must recheck Task 4's already-consumed durable permit. */
  claimTwinSend(userId:string,generation:number,input:TwinSendInput,authorize:()=>boolean,twinId?:string,dialect:TwinReplyDialect="current"):PersonalProviderClaim {
    if((dialect!=="current" && dialect!=="classic58") || typeof authorize!=="function" || isAsyncFunction(authorize) || isProxy(authorize)) fail("INVALID_INPUT");
    for(const value of [input.conversationId,input.replyToMessageId,input.expectedSenderId,input.idempotencyKey]) if(typeof value!=="string" || !value || value.length>512 || /[\x00-\x1f\x7f]/.test(value)) fail("INVALID_INPUT");
    if(typeof input.text!=="string" || !input.text.trim() || input.text.length>32768 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(input.text)) fail("INVALID_INPUT");
    return this.#decision(userId,undefined,()=>{
      const providerSlot=this.#dwsSlot(userId,generation); this.#binding(userId,providerSlot,generation);
      const draft=twinId===undefined?null:this.digitalTwins().deliveryDraft(input.idempotencyKey);
      if(twinId!==undefined && (!draft || draft.authority.version!==2 || draft.authority.twinId!==twinId || draft.authority.identity.ownerAccountId!==userId || draft.authority.conversationId!==input.conversationId || draft.authority.triggerMessageId!==input.replyToMessageId || draft.authority.senderId!==input.expectedSenderId))fail("CONFLICT");
      const groupId=draft?.authority.groupId;const config=this.#twinSendConfiguration(userId,generation,input.conversationId,twinId,groupId);
      if(authorize()!==true) fail("CONFLICT");
      if (this.#db.query("SELECT 1 FROM personal_provider_claims WHERE user_id=? AND provider=? AND released_at IS NULL AND claim_kind='ordinary'").get(userId,providerSlot)) throw new TwinSendBusyError();
      const claim=this.#claimProvider(userId,providerSlot,"operation",undefined,false,undefined,generation);
      const argv=twinReplyArgv(dialect,input);
      this.#claimOwner(claim).twinSend={generation,...config,conversationId:input.conversationId,senderHash:snapshotHash(input.expectedSenderId),argv,authorize,...(twinId===undefined?{}:{twinId}),...(groupId===undefined?{}:{groupId})};
      return claim;
    });
  }
  armTwinSend(handle:PersonalProviderClaim,generation:number):PersonalProcessIntent {
    const owner=this.#claimOwner(handle),send=owner.twinSend;if(!send || send.generation!==generation) fail("CONFLICT");
    return this.#decision(owner.userId,undefined,time=>{
      this.assertTwinSendLaunch(handle,owner.userId,generation,JSON.parse(send.identityJson),send.argv);
      return this.#arm(owner,{kind:"twin_send",generation,identityJson:send.identityJson,configHash:send.configHash,groupHash:send.groupHash,conversationId:send.conversationId,senderHash:send.senderHash,argvHash:snapshotHash(send.argv)},time);
    });
  }
  armTwinSearch(handle:PersonalProviderClaim,generation:number):PersonalProcessIntent {
    const owner=this.#claimOwner(handle), search=this.#twinSearches.get(handle); if(!search || search.generation!==generation) fail("CONFLICT");
    return this.#decision(owner.userId,undefined,time=>{
      this.assertTwinSearchLaunch(handle,owner.userId,generation,JSON.parse(search.identityJson),search.argv);
      return this.#arm(owner,{kind:"twin_search",generation,identityJson:search.identityJson,configHash:search.configHash,argvHash:snapshotHash(search.argv)},time);
    });
  }
  #twinStreamConfiguration(userId: string, generation: number) {
    const account=this.#account(userId,this.#dwsSlot(userId,generation));if(!account?.identity_json || account.generation!==generation || account.state!=="connected")fail("CONFLICT");
    const principal=JSON.parse(account.identity_json) as PersonalExternalIdentity;
    const ident=JSON.stringify({ownerAccountId:userId,organizationId:principal.organizationId,subjectId:principal.subjectId,generation});
    const groups=this.#db.query<{conversationId:string},[string,string]>(`SELECT DISTINCT g.conversation_id AS conversationId FROM twin_groups g JOIN twin_instances i ON i.id=g.twin_id WHERE g.owner=? AND i.owner=g.owner AND g.identity_json=? AND g.enabled=1 AND i.enabled=1 AND i.archived_at IS NULL AND i.identity_json=g.identity_json ORDER BY g.conversation_id LIMIT 501`).all(userId,ident);
    if(groups.length<1 || groups.length>500)fail("CONFLICT");
    return {groups,hash:snapshotHash({owner:userId,generation,identityJson:account.identity_json})};
  }
  /** One private owner with one child per selected group and one at-me child. */
  claimTwinStream(userId: string, generation: number): { readonly groups: readonly {readonly conversationId:string;readonly claim:PersonalProviderClaim}[]; readonly mention: PersonalProviderClaim } {
    return this.#decision(userId, undefined, (time) => {
      integer(generation, 1); const providerSlot=this.#dwsSlot(userId,generation); this.#binding(userId, providerSlot, generation);
      const account = this.#account(userId, providerSlot)!;
      if (account.attempt_id !== null || this.#db.query("SELECT 1 FROM personal_provider_claims WHERE user_id=? AND provider=? AND released_at IS NULL AND (claim_kind<>'ordinary' OR purpose<>'operation') AND NOT (claim_kind='ordinary' AND purpose='health')").get(userId,providerSlot)) fail("CONFLICT");
      if(this.#db.query("SELECT 1 FROM personal_twin_stream_owners WHERE user_id=? AND provider=?").get(userId,providerSlot)) fail("CONFLICT");
      const selected=this.#twinStreamConfiguration(userId,generation);
      this.#db.query("INSERT INTO personal_twin_stream_owners VALUES(?,?,?,?,?)").run(userId,providerSlot,this.#ownerNonce,generation,selected.hash);
      const capture = this.#captureClaim(userId, providerSlot, "operation",false,generation);
      if (!capture || capture.grantGeneration === null) fail("CONFLICT");
      const previous = this.#db.query<{counter:number},[string,string]>("SELECT counter FROM personal_twin_stream_fences WHERE user_id=? AND provider=?").get(userId,providerSlot);
      let counter = previous?.counter ?? 0;
      const handles: PersonalProviderClaim[] = [];
      const slots=[...selected.groups.map(group=>({conversationId:group.conversationId,slot:`group:${snapshotHash(group.conversationId)}`})),{conversationId:null,slot:"mention"}];
      for (const {slot} of slots) {
        counter = next(counter); if(counter > 4503599627370495) fail("CONFLICT"); const ticket = randomUUID();
        this.#db.query("INSERT INTO personal_twin_stream_fences(user_id,provider,counter) VALUES(?,?,?) ON CONFLICT(user_id,provider) DO UPDATE SET counter=excluded.counter").run(userId,providerSlot,counter);
        this.#db.query("INSERT INTO personal_provider_claims(ticket,owner_nonce,user_id,provider,fence,purpose,phase,generation,created_at,claim_kind,stream_slot) VALUES(?,?,?,?,?,'health','reserved',?,?,'twin_stream',?)")
          .run(ticket,this.#ownerNonce,userId,providerSlot,9007199254740991-counter,generation,time,slot);
        this.#db.query("INSERT INTO personal_plugin_claim_resources VALUES(?,?)").run(ticket,JSON.stringify(capture));
        new PluginReferences(this.plugins()).retainResourceSelection({kind:"run",id:ticket},capture.selection);
        const handle = Object.freeze({}) as PersonalProviderClaim;
        this.#claims.set(handle,{ticket,userId,provider:providerSlot,fence:9007199254740991-counter,purpose:"health",kind:"twin_stream",streamSlot:slot}); handles.push(handle);
      }
      const pair = Object.freeze({groups:Object.freeze(selected.groups.map((group,index)=>Object.freeze({conversationId:group.conversationId,claim:handles[index]!}))),mention:handles[handles.length-1]!});
      this.#twinStreams.set(pair,handles); return pair;
    });
  }
  armTwinStream(handle: PersonalProviderClaim, generation: number): PersonalProcessIntent {
    const owner = this.#claimOwner(handle);
    if (!owner.kind || owner.cleanupOnly) fail("INVALID_INPUT");
    return this.#decision(owner.userId, undefined, (time) => {
      const claim=this.#grantClaim(owner,"health"); this.#capturedAuthority(owner); this.#binding(owner.userId,owner.provider,generation);
      if(claim.generation!==generation) fail("CONFLICT");
      // Subscription proof belongs to this single consume intent, never to a later child on the same ticket.
      if(this.#db.query("SELECT 1 FROM personal_process_intents WHERE ticket=? AND json_extract(snapshot_json,'$.kind')='twin_stream'").get(owner.ticket)) fail("CONFLICT");
      const identityJson=this.#account(owner.userId,owner.provider)!.identity_json!;
      const authority=this.#db.query<{owner_nonce:string;config_hash:string},[string,string]>("SELECT owner_nonce,config_hash FROM personal_twin_stream_owners WHERE user_id=? AND provider=?").get(owner.userId,owner.provider);
      if(!authority || authority.owner_nonce!==this.#ownerNonce || authority.config_hash!==this.#twinStreamConfiguration(owner.userId,generation).hash || !owner.streamSlot) fail("CONFLICT");
      return this.#arm(owner,{kind:"twin_stream",generation,identityJson,slot:owner.streamSlot,configHash:authority.config_hash},time);
    });
  }
  /** Host-only: call after independently parsing this child's fixed-contract ready marker. */
  recordTwinSubscription(handle:PersonalProviderClaim,subscriptionId:string):void {
    const owner=this.#claimOwner(handle);
    if(!owner.kind || typeof subscriptionId!=="string" || !/^[A-Za-z0-9_-]{1,256}$/.test(subscriptionId)) fail("INVALID_INPUT");
    this.#cleanupDecision(owner.userId,undefined,()=>{
      this.#claim(owner);
      // A single-use stream can emit its ready marker and exit before the host's
      // output queue is drained. Its closed consume intent still identifies the
      // same child; denying this late registration would lose cleanup authority.
      if(!this.#db.query("SELECT 1 FROM personal_process_intents WHERE ticket=? AND phase IN ('spawned','cleanup_pending','closed') AND supervisor_handle IS NOT NULL AND json_extract(snapshot_json,'$.kind')='twin_stream'").get(owner.ticket)) fail("CONFLICT");
      if(this.#db.query("SELECT 1 FROM personal_twin_stream_subscriptions s JOIN personal_provider_claims c ON c.ticket=s.ticket WHERE c.user_id=? AND c.provider=? AND c.released_at IS NULL AND s.subscription_id=?").get(owner.userId,owner.provider,subscriptionId)) fail("CONFLICT");
      this.#db.query("INSERT INTO personal_twin_stream_subscriptions(ticket,subscription_id) VALUES(?,?)").run(owner.ticket,subscriptionId);
    });
  }
  armTwinStop(handle:PersonalProviderClaim,generation:number):PersonalProcessIntent {
    const owner=this.#claimOwner(handle);
    return this.#cleanupDecision(owner.userId,undefined,time=>{
      const claim=this.#claim(owner);this.#allClosed(owner.ticket);
      const sub=this.#db.query<{subscription_id:string;stopped_at:number|null},[string]>("SELECT subscription_id,stopped_at FROM personal_twin_stream_subscriptions WHERE ticket=?").get(owner.ticket);
      if(!owner.kind || claim.generation!==generation || !sub || sub.stopped_at!==null) fail("CONFLICT");
      return this.#arm(owner,{kind:"twin_stop",generation,subscriptionId:sub.subscription_id},time);
    });
  }
  armTwinCleanupProbe(handle:PersonalProviderClaim,generation:number,identity:PersonalExternalIdentity,argv:readonly string[]):PersonalProcessIntent {
    const owner=this.#claimOwner(handle);
    return this.#cleanupDecision(owner.userId,undefined,time=>{
      this.assertTwinCleanupProbeLaunch(handle,owner.userId,generation,identity,argv);
      const sub=this.#db.query<{subscription_id:string},[string]>("SELECT subscription_id FROM personal_twin_stream_subscriptions WHERE ticket=? AND stopped_at IS NULL").get(owner.ticket)!;
      return this.#arm(owner,{kind:"twin_cleanup_probe",generation,subscriptionId:sub.subscription_id,argvHash:snapshotHash(argv)},time);
    });
  }
  /** Trusted command host only, after a positive owned-stop receipt and confirmed process closure. */
  acknowledgeTwinStop(handle:PersonalProviderClaim,subscriptionId:string):void {
    const owner=this.#claimOwner(handle);
    this.#cleanupDecision(owner.userId,undefined,time=>{
      this.#claim(owner); this.#allClosed(owner.ticket);
      this.#changed(this.#db.query("UPDATE personal_twin_stream_subscriptions SET stopped_at=? WHERE ticket=? AND subscription_id=? AND stopped_at IS NULL").run(time,owner.ticket,subscriptionId).changes);
    });
  }
  releaseTwinStream(pair: object): void {
    const handles=this.#twinStreams.get(pair); if(!handles) fail("INVALID_INPUT");
    const owners=handles.map(handle=>this.#claimOwner(handle));
    this.#cleanupDecision(owners[0]!.userId,undefined,(time)=>{
      for(const owner of owners) {
        this.#claim(owner); this.#allClosed(owner.ticket);
        if(this.#db.query("SELECT 1 FROM personal_process_intents WHERE ticket=? AND json_extract(snapshot_json,'$.kind')='twin_stream'").get(owner.ticket)
          && !this.#db.query("SELECT 1 FROM personal_twin_stream_subscriptions WHERE ticket=? AND stopped_at IS NOT NULL").get(owner.ticket)) fail("CONFLICT");
      }
      for(const owner of owners) {
        this.#changed(this.#db.query("UPDATE personal_provider_claims SET phase='released',released_at=? WHERE ticket=? AND released_at IS NULL").run(time,owner.ticket).changes);
        new PluginReferences(this.plugins()).releasePluginRefs({kind:"run",id:owner.ticket});
      }
      this.#changed(this.#db.query("DELETE FROM personal_twin_stream_owners WHERE user_id=? AND provider=? AND owner_nonce=?").run(owners[0]!.userId,owners[0]!.provider,this.#ownerNonce).changes);
    });
    this.#twinRecoveryOwners.delete(JSON.stringify([owners[0]!.userId,owners[0]!.provider]));
  }
  /** Restore only cleanup authority after every prior consumer/helper is independently closed. */
  twinRecoveryOwners(): string[] {
    return this.#db.query<{owner:string}, []>("SELECT user_id AS owner FROM personal_twin_stream_owners UNION SELECT c.user_id AS owner FROM personal_provider_claims c JOIN personal_process_intents i ON i.ticket=c.ticket WHERE c.released_at IS NULL AND json_extract(i.snapshot_json,'$.kind')='twin_send' UNION SELECT owner FROM twin_instances UNION SELECT json_extract(identity_json,'$.ownerAccountId') AS owner FROM twin_active_tasks UNION SELECT owner FROM twin_drafts ORDER BY owner").all().map(row => row.owner).filter(owner => typeof owner === "string" && owner.length > 0);
  }
  twinStreamProviders(userId:string):string[] {
    return this.#db.query<{provider:string},[string]>("SELECT provider FROM personal_twin_stream_owners WHERE user_id=? ORDER BY provider").all(userId).map(row=>row.provider).filter(isDwsSlot);
  }
  twinRecoverySlots(userId:string):string[] {
    const send=this.#db.query<{provider:string},[string]>("SELECT DISTINCT c.provider FROM personal_provider_claims c JOIN personal_process_intents i ON i.ticket=c.ticket WHERE c.user_id=? AND c.released_at IS NULL AND json_extract(i.snapshot_json,'$.kind')='twin_send'").all(userId);
    return [...new Set([...this.twinStreamProviders(userId),...send.map(r=>r.provider).filter(isDwsSlot)])].sort();
  }
  hasTwinStreamOwner(userId: string,providerSlot="dws"): boolean {
    return !!this.#db.query("SELECT 1 FROM personal_twin_stream_owners WHERE user_id=? AND provider=?").get(userId,providerSlot);
  }
  restoreTwinCleanup(userId:string,providerSlot="dws"):{pair:object;generation:number;identity:PersonalExternalIdentity;claims:Array<{claim:PersonalProviderClaim;subscriptionId:string}>} {
    if (!isDwsSlot(providerSlot)) fail("INVALID_INPUT");
    const restored=this.#cleanupDecision(userId,undefined,time=>{
      const owner=this.#db.query<{owner_nonce:string;generation:number},[string,string]>("SELECT owner_nonce,generation FROM personal_twin_stream_owners WHERE user_id=? AND provider=?").get(userId,providerSlot);
      if(!owner || (owner.owner_nonce===this.#ownerNonce && !this.#twinRecoveryOwners.has(JSON.stringify([userId,providerSlot])))) fail("CONFLICT");
      const account=this.#account(userId,providerSlot);if(!account?.identity_json || !(account.generation===owner.generation || (account.state==="revoking" && account.generation>owner.generation))) fail("CONFLICT");
      const rows=this.#db.query<ClaimRow,[string,string]>("SELECT * FROM personal_provider_claims WHERE user_id=? AND provider=? AND claim_kind='twin_stream' AND released_at IS NULL ORDER BY stream_slot").all(userId,providerSlot);
      if(!rows.length || rows.some(row=>row.owner_nonce!==rows[0]!.owner_nonce || row.generation!==owner.generation || !row.stream_slot)) fail("CONFLICT");
      const open:IntentRow[]=[];let sawConsumer=false, sawIntent=false;
      for(const row of rows) {
        const intents=this.#db.query<IntentRow,[string]>("SELECT * FROM personal_process_intents WHERE ticket=?").all(row.ticket);
        const subscription=this.#db.query<{subscription_id:string;stopped_at:number|null},[string]>("SELECT subscription_id,stopped_at FROM personal_twin_stream_subscriptions WHERE ticket=?").get(row.ticket);
        const consumed=intents.some(i=>JSON.parse(i.snapshot_json).kind==="twin_stream");
        if((consumed && !subscription) || (!consumed && subscription)) fail("CONFLICT");
        sawConsumer ||= consumed;
        sawIntent ||= intents.length>0;
        open.push(...intents.filter(i=>i.closed_at===null));
      }
      // With no intents and no subscriptions, the owner never armed a child.
      // The owner CAS below fences any concurrent attempt to arm it.
      if(!sawConsumer && sawIntent) fail("CONFLICT");
      if(open.length) {
        const boot=readBootIdentity();
        for(const intent of open) {
          const changedBoot=intent.os_boot_id!==null && boot.bootId!==null && intent.os_boot_id!==boot.bootId;
          if(changedBoot) continue;
          if(intent.os_pgid===null || intent.os_start_fingerprint===null || probeProcessGroup(intent.os_pgid)!=="gone") fail("CONFLICT");
          const leader=readProcessIdentity(intent.os_pgid);
          if(leader?.fingerprint===intent.os_start_fingerprint) fail("CONFLICT");
        }
      }
      for(const intent of open) this.#changed(this.#db.query("UPDATE personal_process_intents SET phase='closed',closed_at=? WHERE nonce=? AND closed_at IS NULL").run(time,intent.nonce).changes);
      for(const row of rows) this.#changed(this.#db.query("UPDATE personal_provider_claims SET phase='reserved' WHERE ticket=? AND owner_nonce=? AND released_at IS NULL").run(row.ticket,row.owner_nonce).changes);
      this.#changed(this.#db.query("UPDATE personal_twin_stream_owners SET owner_nonce=? WHERE user_id=? AND provider=? AND owner_nonce=?").run(this.#ownerNonce,userId,providerSlot,owner.owner_nonce).changes);
      const handles=rows.map(row=>{
        const handle=Object.freeze({}) as PersonalProviderClaim;
        this.#claims.set(handle,{ticket:row.ticket,userId,provider:providerSlot,fence:row.fence,purpose:"health",kind:"twin_stream",streamSlot:row.stream_slot!,cleanupOnly:true,recoveredOwnerNonce:row.owner_nonce});return handle;
      });
      const pair=Object.freeze({});this.#twinStreams.set(pair,handles);
      const claims=rows.flatMap((row,index)=>{
        const sub=this.#db.query<{subscription_id:string;stopped_at:number|null},[string]>("SELECT subscription_id,stopped_at FROM personal_twin_stream_subscriptions WHERE ticket=?").get(row.ticket);
        return sub && sub.stopped_at===null?[{claim:handles[index]!,subscriptionId:sub.subscription_id}]:[];
      });
      return {pair,generation:owner.generation,identity:JSON.parse(account.identity_json) as PersonalExternalIdentity,claims};
    });
    this.#twinRecoveryOwners.add(JSON.stringify([userId,providerSlot]));return restored;
  }
  armCandidate(handle: PersonalProviderClaim, attemptId: string, generation: number, now?: number): PersonalProcessIntent {
    const owner = this.#claimOwner(handle);
    return this.#decision(owner.userId, now, (time) => {
      const account = this.#candidate(owner, attemptId, generation);this.#capturedAuthority(owner);
      this.#sessionFence(owner.ticket, time);
      return this.#arm(owner, { kind: "auth", attemptId, generation, accountHash: snapshotHash(account) }, time);
    });
  }
  armHealth(handle: PersonalProviderClaim, expectedGeneration: number, now?: number): PersonalProcessIntent {
    const owner = this.#claimOwner(handle);
    if(owner.kind) fail("CONFLICT");
    return this.#decision(owner.userId, now, (time) => {
      const claim = this.#grantClaim(owner, "health"); this.#capturedAuthority(owner); integer(expectedGeneration, 1);
      this.#binding(owner.userId, owner.provider, expectedGeneration);
      if (claim.generation !== expectedGeneration) fail("CONFLICT");
      return this.#arm(owner, { kind: "health", attemptId: null, generation: expectedGeneration,
        accountHash: snapshotHash(this.#account(owner.userId, owner.provider)) }, time);
    });
  }
  /** Native exec requires the original host runtime scope and the run's immutable account/resource grant. */
  armExec(handle: PersonalProviderClaim, expectedGeneration: number|null, runScope:PersonalRunScope, now?: number): PersonalProcessIntent {
    const owner = this.#claimOwner(handle);
    return this.#decision(owner.userId, now, (time) => {
      const scope=this.#scope(runScope);
      if(scope.userId!==owner.userId)fail("CONFLICT");
      const consumer=this.#consumer(owner,scope.requestId,scope.ticket,scope.assignment.processGeneration);
      const claim = this.#grantClaim(owner, "operation"); this.#capturedAuthority(owner);
      const authless=this.plugins().version(this.#captured(owner)!.selection.ref).pkg.definition.auth===null;
      if(authless) {if(expectedGeneration!==null)fail("CONFLICT");}
      else {if(expectedGeneration===null)fail("CONFLICT");integer(expectedGeneration,1);this.#binding(owner.userId,owner.provider,expectedGeneration);}
      if (claim.consumer_request_id!==scope.requestId || claim.consumer_runtime_ticket!==scope.ticket || claim.generation !== expectedGeneration) fail("CONFLICT");
      return this.#arm(owner, expectedGeneration===null ? {kind:"exec",...consumer,authentication:"none",generation:null,accountHash:null} : { kind: "exec", ...consumer, authentication:"account",generation: expectedGeneration,
        accountHash: snapshotHash(this.#account(owner.userId, owner.provider)) }, time);
    });
  }
  /** Outer IMMEDIATE + releaseOperation's nested SAVEPOINT; never an inner COMMIT. */
  armOperation(handle: PersonalProviderClaim, requestId: string, operationId: string, assignment: PersonalRuntimeAssignment,
    expectedOperationRevision: number, approvalId: string | null, now?: number): PersonalProcessIntent {
    const owner = this.#claimOwner(handle);
    return this.#decision(owner.userId, now, (time) => {
      this.#grantClaim(owner, "operation"); this.#allClosed(owner.ticket);
      const request = this.#request(owner.userId, requestId); const operation = this.#operation(request, operationId);
      if (operation.provider !== owner.provider) fail("CONFLICT");
      const approval = approvalId === null ? null : this.#approval(request, approvalId);
      this.releaseOperation(owner.userId, requestId, operationId, assignment, expectedOperationRevision, approvalId, time);
      const released = this.#operation(request, operationId);
      const consumer=this.#consumer(owner,requestId);
      const claim=this.#claim(owner);
      if(claim.consumer_request_id===null)this.#db.query("UPDATE personal_provider_claims SET consumer_request_id=?,consumer_runtime_ticket=? WHERE ticket=?").run(requestId,consumer.runtimeClaimTicket,owner.ticket);
      return this.#arm(owner, { kind: "operation", ...consumer, generation: released.binding_generation!, operationId,
        requestHash: requestAuthorityHash(request), operationHash: snapshotHash(released), approvalId,
        approvedHash: approval ? snapshotHash(approval) : null,
        consumedHash: approval ? snapshotHash({ ...approval, state: "consumed", revision: next(approval.revision) }) : null }, time);
    });
  }
  #authority(owner: IntentOwner, firstStartTime?: number): IntentRow {
    const snapshot = JSON.parse(owner.snapshot) as IntentSnapshot;
    if(snapshot.kind==="twin_stop" || snapshot.kind==="twin_cleanup_probe") {
      const claim=this.#claim(owner.claim), intent=this.#intent(owner);
      const sub=this.#db.query<{subscription_id:string;stopped_at:number|null},[string]>("SELECT subscription_id,stopped_at FROM personal_twin_stream_subscriptions WHERE ticket=?").get(owner.claim.ticket);
      if(!owner.claim.kind || (snapshot.kind==="twin_cleanup_probe" && (!owner.claim.cleanupOnly || !DWS_RECORDED_CLEANUP_PROBES.some(argv=>snapshotHash(argv)===snapshot.argvHash))) || claim.generation!==snapshot.generation || !sub || sub.stopped_at!==null || sub.subscription_id!==snapshot.subscriptionId || intent.cancel || intent.closed_at!==null || (intent.phase!=="armed" && intent.phase!=="spawned")) fail("CONFLICT");
      return intent;
    }
    this.#capturedAuthority(owner.claim);
    if(snapshot.kind.startsWith("twin_") && snapshot.generation!==null &&
      !this.nativeDwsTwinRouteAvailable(owner.claim.userId,owner.claim.provider,snapshot.generation))fail("CONFLICT");
    const claim = this.#grantClaim(owner.claim, owner.claim.purpose); const intent = this.#intent(owner);
    if (intent.cancel || intent.closed_at !== null || (intent.phase !== "armed" && intent.phase !== "spawned")) fail("CONFLICT");
    // Native exec shares the account-hash gate, and also requires the durable run consumer fence.
    if ((snapshot.kind !== claim.purpose && !(snapshot.kind === "exec" && claim.purpose === "operation") && !(snapshot.kind === "twin_stream" && owner.claim.kind) && !((snapshot.kind === "owner_message" || snapshot.kind === "twin_search" || snapshot.kind === "twin_send" || snapshot.kind === "twin_history") && claim.purpose === "operation"))
      || snapshot.generation !== claim.generation) fail("CONFLICT");
    if(snapshot.kind==="operation" || snapshot.kind==="exec"){
      if(intent.consumer_request_id!==snapshot.requestId || claim.consumer_request_id!==snapshot.requestId || claim.consumer_runtime_ticket!==snapshot.runtimeClaimTicket)fail("CONFLICT");
      this.#consumer(owner.claim,snapshot.requestId,snapshot.runtimeClaimTicket,snapshot.processGeneration);
    }
    if (snapshot.kind === "operation") {
      if (intent.request_id !== snapshot.requestId || intent.operation_id !== snapshot.operationId) fail("CONFLICT");
      const request = this.#request(owner.claim.userId, snapshot.requestId);
      const operation = this.#operation(request, snapshot.operationId);
      this.#activeOperation(request, operation);
      if (operation.provider !== owner.claim.provider || requestAuthorityHash(request) !== snapshot.requestHash
        || snapshotHash(operation) !== snapshot.operationHash || operation.released_at === null) fail("CONFLICT");
      if (snapshot.approvalId !== null) {
        const approval = this.#approval(request, snapshot.approvalId);
        // Consumed is REQUIRED; rechecking for approved here would invalidate every armed write.
        if (approval.state !== "consumed" || snapshotHash(approval) !== snapshot.consumedHash
          || snapshotHash({ ...approval, state: "approved", revision: approval.revision - 1 }) !== snapshot.approvedHash) fail("CONFLICT");
        // Final pre-start check only. A consumed approval is not an ongoing process/credential lease.
        if (firstStartTime !== undefined && (firstStartTime < approval.created_at || firstStartTime >= approval.expires_at)) fail("CONFLICT");
      } else if (operation.approval_class !== "admission") fail("CONFLICT");
    } else if(snapshot.kind==="owner_message") {
      const send=owner.claim.ownerMessage;
      if(!send || snapshotHash(send.argv)!==snapshot.argvHash || send.requestId!==snapshot.requestId || send.identityJson!==snapshot.identityJson)fail("CONFLICT");
      this.#scope(send.scope);this.#boundRuntime(this.#request(owner.claim.userId,send.requestId));
      this.#binding(owner.claim.userId,owner.claim.provider,snapshot.generation);
      if(this.#account(owner.claim.userId,owner.claim.provider)!.identity_json!==snapshot.identityJson || send.authorize()!==true)fail("CONFLICT");
    } else if(snapshot.kind==="twin_history") {
      const history=owner.claim.twinHistory,account=this.#account(owner.claim.userId,owner.claim.provider);
      if(!history || owner.claim.kind || !account || account.identity_json!==snapshot.identityJson || snapshotHash(history.argv)!==snapshot.argvHash || snapshotHash(history.window)!==snapshotHash(snapshot.window))fail("CONFLICT");
      this.#binding(owner.claim.userId,owner.claim.provider,snapshot.generation);if(history.instance)this.twinInstanceCatchup().assertCurrent(snapshot.window);else this.digitalTwins().selfCatchup().assertCurrent(snapshot.window);
    } else if(snapshot.kind==="twin_search") {
      const account=this.#account(owner.claim.userId,owner.claim.provider);
      if(owner.claim.kind || owner.claim.twinSearchArgvHash!==snapshot.argvHash || !account || account.identity_json!==snapshot.identityJson || (owner.claim.twinSearchKind==="self"?this.#twinSelfConfiguration(owner.claim.userId,snapshot.generation):this.#twinSearchConfiguration(owner.claim.userId,snapshot.generation,owner.claim.twinSearchTwinId)).hash!==snapshot.configHash) fail("CONFLICT");
      this.#binding(owner.claim.userId,owner.claim.provider,snapshot.generation);
    } else if(snapshot.kind==="twin_send") {
      const send=owner.claim.twinSend,account=this.#account(owner.claim.userId,owner.claim.provider);
      const current=this.#twinSendConfiguration(owner.claim.userId,snapshot.generation,snapshot.conversationId,send?.twinId,send?.groupId);
      if(!send || owner.claim.kind || !account || account.identity_json!==snapshot.identityJson || snapshotHash(send.argv)!==snapshot.argvHash || send.senderHash!==snapshot.senderHash || current.configHash!==snapshot.configHash || current.groupHash!==snapshot.groupHash || send.authorize()!==true) fail("CONFLICT");
      this.#binding(owner.claim.userId,owner.claim.provider,snapshot.generation);
    } else if(snapshot.kind==="twin_stream") {
      const account=this.#account(owner.claim.userId,owner.claim.provider);
      const stream=this.#db.query<{owner_nonce:string;config_hash:string;generation:number},[string,string]>("SELECT owner_nonce,config_hash,generation FROM personal_twin_stream_owners WHERE user_id=? AND provider=?").get(owner.claim.userId,owner.claim.provider);
      const selected=this.#twinStreamConfiguration(owner.claim.userId,snapshot.generation);
      if(!owner.claim.kind || snapshot.slot !== owner.claim.streamSlot || !account || account.identity_json!==snapshot.identityJson || !stream || stream.owner_nonce!==this.#ownerNonce || stream.generation!==snapshot.generation || stream.config_hash!==snapshot.configHash || selected.hash!==snapshot.configHash || (snapshot.slot!=="mention" && !selected.groups.some(g=>`group:${snapshotHash(g.conversationId)}`===snapshot.slot))) fail("CONFLICT");
      this.#binding(owner.claim.userId,owner.claim.provider,snapshot.generation);
    } else if(snapshot.kind==="exec" && snapshot.authentication==="none") {
      if(snapshot.generation!==null||snapshot.accountHash!==null||this.plugins().version(this.#captured(owner.claim)!.selection.ref).pkg.definition.auth!==null)fail("CONFLICT");
    } else {
      const account = snapshot.kind === "auth" ? this.#candidate(owner.claim, snapshot.attemptId!, snapshot.generation)
        : this.#account(owner.claim.userId, owner.claim.provider);
      if (snapshot.kind === "auth") this.#sessionFence(owner.claim.ticket, firstStartTime);
      if (!account || snapshotHash(account) !== snapshot.accountHash) fail("CONFLICT");
      if (snapshot.kind === "health" || snapshot.kind === "exec") this.#binding(owner.claim.userId, owner.claim.provider, snapshot.generation);
    }
    return intent;
  }
  /**
   * TRUSTED ProcessHost synchronous supervisor.start closure only: no async/network/wait under lock.
   * The host retains the real supervisor handle even if this callback/COMMIT fails, and stops it.
   * SQLite cannot constrain malicious trusted host I/O outside this API. No OS cleanup is inferred.
   */
  startClaimedProcess(handle: PersonalProcessIntent, start: () => string, now?: number,
    /** Called once, right after `start` returned and inside the same transaction; its result is recorded with the handle. */
    evidenceSource?: () => PersonalProcessEvidence | null): string {
    const owner = this.#intentOwner(handle);
    const kind=(JSON.parse(owner.snapshot) as IntentSnapshot).kind;
    const decision=kind === "twin_stop" || kind === "twin_cleanup_probe" ? this.#cleanupDecision.bind(this) : this.#decision.bind(this);
    return decision(owner.claim.userId, now, (time) => {
      if (owner.attempted) fail("CONFLICT");
      const intent = this.#authority(owner, time);
      if (intent.phase !== "armed") fail("CONFLICT");
      if (typeof start !== "function" || isProxy(start) || isAsyncFunction(start)
        || Object.getPrototypeOf(start) === ASYNC_FUNCTION_PROTOTYPE) fail("INVALID_INPUT");
      // Permanent in-memory latch survives callback failure AND transaction rollback/commit failure.
      owner.attempted = true;
      let supervisor: string;
      let evidence: PersonalProcessEvidence | null = null;
      const recordEvidence = (e: PersonalProcessEvidence) => {
        if (e && typeof e === "object" && Number.isSafeInteger(e.pgid) && e.pgid > 1 && e.pgid <= 0x7fffffff
          && typeof e.startFingerprint === "string" && e.startFingerprint.length >= 1 && e.startFingerprint.length <= 256
          && !e.startFingerprint.includes("\0") && (e.bootId === null || (typeof e.bootId === "string" && /^[A-Za-z0-9-]{8,64}$/.test(e.bootId)))
          && Number.isSafeInteger(e.bootTimeMs) && e.bootTimeMs >= 0) {
          evidence = { pgid: e.pgid, startFingerprint: e.startFingerprint, bootId: e.bootId, bootTimeMs: e.bootTimeMs };
        }
      };
      this.#spawning = true;
      try { supervisor = start(); } finally { this.#spawning = false; }
      // Best effort: absent/malformed evidence is dropped (recovery then falls back to the boot-time rule), never a start failure.
      try { const e = evidenceSource?.(); if (e != null) recordEvidence(e); } catch { /* No evidence. */ }
      // No property access/thenable assimilation. Random opaque Runtime handle, never a numeric PID.
      if (typeof supervisor !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(supervisor) || /^\d+$/.test(supervisor)) fail("INVALID_INPUT");
      const recorded = evidence as PersonalProcessEvidence | null;
      this.#changed(this.#db.query(`UPDATE personal_process_intents SET phase='spawned',supervisor_handle=?,
        os_pgid=?,os_start_fingerprint=?,os_boot_id=?,os_boot_time_ms=? WHERE nonce=? AND phase='armed' AND closed_at IS NULL`)
        .run(supervisor, recorded?.pgid ?? null, recorded?.startFingerprint ?? null, recorded?.bootId ?? null, recorded?.bootTimeMs ?? null, owner.nonce).changes);
      this.#changed(this.#db.query("UPDATE personal_provider_claims SET phase='spawned' WHERE ticket=?").run(owner.claim.ticket).changes);
      return supervisor;
    });
  }
  /**
   * Call AFTER the spawn gate, never from inside it. Nonmutating, snapshot read with scoped timeout=0.
   * ProcessHost owns polling/last-success and its 250ms authority_unavailable stop rule; not this DB.
   */
  readClaimAuthority(handle: PersonalProcessIntent): PersonalClaimAuthority {
    const owner = this.#intentOwner(handle);
    if (this.#closed || this.#spawning || this.#db.inTransaction) {
      owner.authorityUnavailableReason = this.#closed ? "closed" : this.#spawning ? "spawning" : "in_transaction";
      return "unavailable";
    }
    delete owner.authorityUnavailableReason;
    try {
      this.#db.exec("PRAGMA busy_timeout=0");
      return this.#db.transaction((): PersonalClaimAuthority => {
        const kind=(JSON.parse(owner.snapshot) as IntentSnapshot).kind;
        if (kind !== "twin_stop" && kind !== "twin_cleanup_probe" && this.#isUserEnabled(owner.claim.userId) !== true) return "cancel";
        this.#authority(owner); return "allowed";
      }).deferred();
    } catch (error) {
      if (error instanceof PersonalControlError && (error.code === "CONFLICT" || error.code === "NOT_FOUND")) return "cancel";
      const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      owner.authorityUnavailableReason = typeof code === "string" && (code === "SQLITE_BUSY" || code.startsWith("SQLITE_BUSY_")) ? "sqlite_busy"
        : typeof code === "string" && (code === "SQLITE_LOCKED" || code.startsWith("SQLITE_LOCKED_")) ? "sqlite_locked" : "other";
      return "unavailable";
    } finally { this.#db.exec("PRAGMA busy_timeout=5000"); }
  }
  /** Fixed, non-sensitive diagnostic for ProcessHost after an unavailable authority read. */
  claimAuthorityDiagnostic(handle: PersonalProcessIntent): { kind: string; reason: AuthorityUnavailableReason } {
    const owner = this.#intentOwner(handle);
    let kind: unknown; try { kind = (JSON.parse(owner.snapshot) as IntentSnapshot).kind; } catch { kind = undefined; }
    const kinds = ["owner_message", "auth", "health", "twin_stream", "twin_history", "twin_search", "twin_send", "twin_stop", "twin_cleanup_probe", "operation", "exec"];
    return { kind: typeof kind === "string" && kinds.includes(kind) ? kind : "unknown", reason: owner.authorityUnavailableReason ?? "other" };
  }
  /** Unknown cleanup holds both slot and armed record; cannot be used as release/closed proof. */
  markClaimCleanupPending(handle: PersonalProcessIntent): void {
    const owner = this.#intentOwner(handle);
    this.#cleanupDecision(owner.claim.userId, undefined, () => {
      const intent = this.#intent(owner); if (intent.closed_at !== null) fail("CONFLICT");
      this.#changed(this.#db.query("UPDATE personal_process_intents SET phase='cleanup_pending' WHERE nonce=?").run(owner.nonce).changes);
      this.#changed(this.#db.query("UPDATE personal_provider_claims SET phase='cleanup_pending' WHERE ticket=?").run(owner.claim.ticket).changes);
    });
  }
  /**
   * TRUSTED ProcessHost-only assertion, NEVER expose via HTTP/serialized boolean. DB cannot prove OS
   * exit: host calls only after retained supervisor.wait positive closure (or positive no-process
   * proof for an armed but unstarted intent). Unknown cleanup MUST remain pending, including on boot.
   */
  acknowledgeClaimClosed(handle: PersonalProcessIntent): void {
    const owner = this.#intentOwner(handle);
    this.#cleanupDecision(owner.claim.userId, undefined, (time) => {
      const intent = this.#intent(owner); if (intent.closed_at !== null) return;
      this.#changed(this.#db.query("UPDATE personal_process_intents SET phase='closed',closed_at=? WHERE nonce=? AND closed_at IS NULL")
        .run(time, owner.nonce).changes);
      this.#changed(this.#db.query("UPDATE personal_provider_claims SET phase='reserved' WHERE ticket=?").run(owner.claim.ticket).changes);
    });
  }

  /**
   * One IMMEDIATE decision: provider claim (auth) + candidate generation + durable session. The deadline is absolute
   * (`now + lifetimeMs`, at most 900 s) and is never extended. The session is the stop fence for that candidate only.
   */
  reserveAuthSession(userId: string, p: PersonalProvider, lifetimeMs: number, now?: number): { session: PersonalAuthSessionRecord; claim: PersonalProviderClaim } {
    return this.#decision(userId, now, (time) => {
      provider(p);
      if (typeof lifetimeMs !== "number" || !Number.isSafeInteger(lifetimeMs) || lifetimeMs < 1 || lifetimeMs > AUTH_SESSION_MAX_MS) fail("INVALID_INPUT");
      this.#expireDue(userId, time);
      if (p!=="dws" && isDwsSlot(p) && !this.#account(userId,p)?.identity_json) {
        // Only one unbound additional enrollment per owner, including cross-process starts.
        const pending=this.#db.query<{provider:string},[string]>("SELECT s.provider FROM personal_auth_sessions s JOIN personal_accounts a ON a.user_id=s.user_id AND a.provider=s.provider WHERE s.user_id=? AND s.status='active' AND a.identity_json IS NULL").all(userId);
        if (pending.some(row=>row.provider!=="dws" && isDwsSlot(row.provider))) fail("CONFLICT");
        const ids=new Set(this.plugins().versions().filter(v=>v.visible).map(v=>v.pkg.ref.pluginId));
        for (const i of this.installations().listInstalled(userId)) ids.add(i.pluginId);
        for (const a of this.accounts(userId)) if (a.identity || this.liveAuthSession(userId,a.provider,time)) ids.add(a.provider);
        if (!ids.has(p) && ids.size>=256) fail("CONFLICT"); // public plugin catalog maximum
      }
      const claim = this.claimProvider(userId, p, "auth", time);
      const attemptId = randomUUID(); const sessionId = randomUUID();
      const { generation } = this.beginCandidate(claim, attemptId, time);
      const owner = this.#claimOwner(claim);
      this.#db.query(`INSERT INTO personal_auth_sessions(session_id,user_id,provider,attempt_id,generation,ticket,status,created_at,deadline)
        VALUES(?,?,?,?,?,?,'active',?,?)`).run(sessionId, userId, p, attemptId, generation, owner.ticket, time, time + lifetimeMs);
      return { session: sessionRecord(this.#sessionRow(userId, sessionId)), claim };
    });
  }
  /** Owner-checked read; a due session is persisted as expired first. */
  readAuthSession(userId: string, sessionId: string, now?: number): PersonalAuthSessionRecord {
    return this.#decision(userId, now, (time) => {
      uuid(sessionId); this.#expireDue(userId, time);
      return sessionRecord(this.#sessionRow(userId, sessionId));
    });
  }
  liveAuthSession(userId: string, p: PersonalProvider, now?: number): PersonalAuthSessionRecord | null {
    return this.#decision(userId, now, (time) => {
      provider(p); this.#expireDue(userId, time);
      const row = this.#db.query<AuthSessionRow, [string, string]>("SELECT * FROM personal_auth_sessions WHERE user_id=? AND provider=? AND status='active'").get(userId, p);
      return row ? sessionRecord(row) : null;
    });
  }
  /**
   * Durable stop fence. Immediately blocks arming, starting (claim authority turns to cancel) and activation of the linked
   * candidate; the previously active binding is untouched, and cleanup keeps its original claim authority. Idempotent: the
   * first terminal status wins; a completed session never changes. `errorCode` is a fixed snake_case code, never provider text.
   */
  stopAuthSession(userId: string, sessionId: string, reason: "cancelled" | "failed" | "expired", errorCode: string | null, now?: number): PersonalAuthSessionRecord {
    return this.#cleanupDecision(userId, now, (time) => {
      uuid(sessionId);
      if (reason !== "cancelled" && reason !== "failed" && reason !== "expired") fail("INVALID_INPUT");
      if (errorCode !== null && (typeof errorCode !== "string" || !FIXED_ERROR_CODE.test(errorCode))) fail("INVALID_INPUT");
      const row = this.#sessionRow(userId, sessionId);
      if (row.status !== "active") return sessionRecord(row);
      this.#changed(this.#db.query("UPDATE personal_auth_sessions SET status=?,error_code=?,revision=revision+1 WHERE session_id=? AND status='active'")
        .run(time >= row.deadline && reason === "failed" ? "expired" : reason, errorCode, sessionId).changes);
      return sessionRecord(this.#sessionRow(userId, sessionId));
    });
  }

  /** Read-only: how many users currently have `p` in the connected state (operator preflight; counts only, no identity). */
  countConnectedAccounts(p: PersonalProvider): number {
    return guarded(() => {
      provider(p);
      return this.#db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM personal_accounts WHERE provider=? AND state='connected'").get(p)!.n;
    });
  }

  /** Read-only view of the occupied claim for the operator recovery command; null when the slot is free. */
  inspectProviderClaim(userId: string, p: PersonalProvider): PersonalRecoveryPlan | null {
    return this.#cleanupDecision(userId, undefined, () => {
      provider(p);
      const claim = this.#db.query<ClaimRow, [string, string]>(
        "SELECT * FROM personal_provider_claims WHERE user_id=? AND provider=? AND released_at IS NULL AND claim_kind='ordinary'").get(userId, p);
      if (!claim) return null;
      const account = this.#account(userId, p);
      const session = this.#db.query<AuthSessionRow, [string]>("SELECT * FROM personal_auth_sessions WHERE ticket=?").get(claim.ticket);
      const open = this.#db.query<IntentRow, [string]>("SELECT * FROM personal_process_intents WHERE ticket=? AND closed_at IS NULL ORDER BY nonce").all(claim.ticket);
      return { ticket: claim.ticket, purpose: claim.purpose, claimCreatedAt: claim.created_at, sessionId: session?.session_id ?? null,
        candidateGeneration: claim.attempt_id !== null && account?.attempt_id === claim.attempt_id && account.candidate_generation === claim.generation
          ? claim.generation : null,
        intents: open.map((i) => ({ nonce: i.nonce, supervisorHandle: i.supervisor_handle, armedAt: i.armed_at, osPgid: i.os_pgid,
          osStartFingerprint: i.os_start_fingerprint, osBootId: i.os_boot_id, osBootTimeMs: i.os_boot_time_ms })) };
    });
  }
  /**
   * OPERATOR-ONLY recovery of a claim left occupied by a crash or an unconfirmed closure. The store cannot observe the OS, so the
   * caller supplies observations and the store re-derives the decision from its own records. An intent qualifies when it
   * predates this boot / the boot id changed (a reboot ends every process), or, for an intent with recorded OS evidence in
   * the same boot, when its process group is gone and the leader pid is absent or has a different start fingerprint (pid
   * reuse). Intents without OS evidence keep the boot-time rule (claim and every intent predate this boot). The evidence
   * must name exactly the open intents with their recorded handles/pgid/fingerprint; anything else is refused (never kills). One IMMEDIATE decision closes the intents, marks the session
   * `operator_recovered`, discards ONLY the unpublished candidate (the active binding is untouched) and releases the claim.
   * Returns the candidate generation directories the caller must remove. `dryRun` performs every check and writes nothing.
   */
  recoverProviderClaim(userId: string, p: PersonalProvider, evidence: PersonalRecoveryEvidence,
    options: { now?: number; dryRun?: boolean } = {}): PersonalRecoveryResult {
    return this.#cleanupDecision(userId, options.now, (time) => {
      const { result, claim, account, open, session, candidate } = this.#decideRecovery(userId, p, evidence);
      if (options.dryRun === true) return result;
      this.#applyRecovery(time, userId, p, claim, account, open, session, candidate);
      return result;
    });
  }
  /** Read-only twin of `recoverProviderClaim` for a handle from `openReadOnly`: same decision, no write, plus the sessions a real open would expire. */
  dryRunRecoverProviderClaim(userId: string, p: PersonalProvider, evidence: PersonalRecoveryEvidence): PersonalRecoveryDryRun {
    if (!this.#readOnly) fail("UNAVAILABLE");
    return this.#cleanupDecision(userId, undefined, () => ({ ...this.#decideRecovery(userId, p, evidence).result,
      // `open` expires every active session before any decision; the decision itself never depends on session status, so counting suffices.
      sessionsExpiredOnOpen: this.#db.query<{ n: number }, []>("SELECT count(*) AS n FROM personal_auth_sessions WHERE status='active'").get()!.n }));
  }
  #decideRecovery(userId: string, p: PersonalProvider, evidence: PersonalRecoveryEvidence) {
      provider(p);
      if (typeof evidence !== "object" || evidence === null || !Array.isArray(evidence.processes)
        || typeof evidence.ticket !== "string" || !Number.isSafeInteger(evidence.bootTimeMs)) fail("INVALID_INPUT");
      const claim = this.#db.query<ClaimRow, [string, string]>(
        "SELECT * FROM personal_provider_claims WHERE user_id=? AND provider=? AND released_at IS NULL AND claim_kind='ordinary'").get(userId, p);
      if (!claim) throw new PersonalRecoveryError("NOTHING_TO_RECOVER");
      const account = this.#account(userId, p);
      if (!account || account.state === "revoking" || claim.purpose === "operation") throw new PersonalRecoveryError("UNSUPPORTED_CLAIM");
      const all = this.#db.query<IntentRow, [string]>("SELECT * FROM personal_process_intents WHERE ticket=?").all(claim.ticket);
      const open = all.filter((i) => i.closed_at === null);
      const supplied = new Map(evidence.processes.map((e) => [e.nonce, e]));
      if (evidence.ticket !== claim.ticket || supplied.size !== evidence.processes.length || supplied.size !== open.length
        || open.some((i) => {
          const e = supplied.get(i.nonce);
          // The caller must echo exactly what the store recorded; it cannot supply OS identity of its own.
          return !e || e.supervisorHandle !== i.supervisor_handle || (e.osPgid ?? null) !== i.os_pgid
            || (e.osStartFingerprint ?? null) !== i.os_start_fingerprint;
        })) throw new PersonalRecoveryError("EVIDENCE_MISMATCH");
      if (claim.attempt_id !== null && (account.attempt_id !== claim.attempt_id || account.candidate_generation !== claim.generation)) {
        throw new PersonalRecoveryError("EVIDENCE_MISMATCH");
      }
      // Legacy rule (no OS evidence): the claim and every intent must predate this boot, which ended every process.
      const predatesBoot = claim.created_at < evidence.bootTimeMs && all.every((i) => i.armed_at < evidence.bootTimeMs);
      const gone = (i: IntentRow): boolean => {
        if (i.os_pgid === null) return predatesBoot;
        const e = supplied.get(i.nonce)!;
        // (a) the boot changed. With both boot ids present the id alone decides: a wall-clock step (NTP, VM resume) moves
        // btime and armed_at but never the boot id, and must not read as a reboot. btime / armed_at are only the fallback
        // when either side has no boot id.
        const bothIds = i.os_boot_id !== null && typeof evidence.bootId === "string";
        if (bothIds ? evidence.bootId !== i.os_boot_id
          : i.armed_at < evidence.bootTimeMs || (i.os_boot_time_ms !== null && evidence.bootTimeMs - i.os_boot_time_ms > 5_000)) return true;
        // (b) same boot: the group is gone and the leader pid is absent or now belongs to a different process (pid reuse).
        return e.group === "gone" && e.leaderFingerprint !== undefined && e.leaderFingerprint !== i.os_start_fingerprint;
      };
      if (open.length === 0 ? !predatesBoot : !open.every(gone)) throw new PersonalRecoveryError("PROCESS_NOT_VERIFIED_GONE");
      const session = this.#db.query<AuthSessionRow, [string]>("SELECT * FROM personal_auth_sessions WHERE ticket=?").get(claim.ticket);
      const candidate = claim.attempt_id !== null && account.candidate_generation !== null ? account.candidate_generation : null;
      const result: PersonalRecoveryResult = { generations: candidate === null || candidate <= account.generation ? [] : [candidate],
        sessionId: session?.session_id ?? null, intentsClosed: open.length };
      return { result, claim, account, open, session, candidate };
  }
  #applyRecovery(time: number, userId: string, p: PersonalProvider, claim: ClaimRow, account: AccountRow, open: IntentRow[],
    session: AuthSessionRow | null, candidate: number | null): void {
      this.#db.query("UPDATE personal_process_intents SET phase='closed',closed_at=? WHERE ticket=? AND closed_at IS NULL").run(time, claim.ticket);
      if (session && (session.status === "active" || session.status === "expired") && session.error_code === null) {
        this.#db.query("UPDATE personal_auth_sessions SET status=?,error_code='operator_recovered',revision=revision+1 WHERE session_id=?")
          .run(session.status === "active" ? "failed" : "expired", session.session_id);
      }
      if (candidate !== null) {
        this.#changed(this.#db.query(`UPDATE personal_accounts SET attempt_id=NULL,candidate_generation=NULL,revision=?
          WHERE user_id=? AND provider=? AND revision=?`).run(next(account.revision), userId, p, account.revision).changes);
      }
      this.#changed(this.#db.query("UPDATE personal_provider_claims SET phase='released',released_at=? WHERE ticket=? AND released_at IS NULL")
        .run(time, claim.ticket).changes);
      new PluginReferences(this.plugins()).releasePluginRefs({kind:claim.purpose === "auth"?"auth":"run",id:claim.ticket});
  }

  accounts(userId: string): PersonalAccountView[] {
    return this.#decision(userId, undefined, () => [...new Set([...PROVIDERS, ...this.#db.query<{provider:string},[string]>("SELECT provider FROM personal_accounts WHERE user_id=? ORDER BY provider").all(userId).map(row=>row.provider)])].map((p) => accountView(p, this.#account(userId, p))));
  }
  currentBinding(userId: string, p: PersonalProvider, expectedGeneration: number): PersonalAccountView {
    return this.#decision(userId, undefined, () => this.#binding(userId, provider(p), integer(expectedGeneration, 1)));
  }
  dwsOrganizationName(userId:string,slot:string,generation:number):string | null {
    return this.#decision(userId,undefined,()=>{
      if (!isDwsSlot(slot)) fail("INVALID_INPUT");
      this.#binding(userId,slot,integer(generation,1));
      return this.#db.query<{name:string},[string,string,number]>("SELECT organization_name AS name FROM personal_dws_connection_names WHERE user_id=? AND provider=? AND generation=?").get(userId,slot,generation)?.name ?? null;
    });
  }
  #nextAccountGeneration(userId:string,p:PersonalProvider,row:AccountRow):number {
    if (!isDwsSlot(p)) return next(row.counter);
    // The transaction reserves a single monotonic generation space for all DWS slots of this owner.
    const counters=this.#db.query<{provider:string;counter:number},[string]>("SELECT provider,counter FROM personal_accounts WHERE user_id=?").all(userId);
    return next(counters.reduce((highest,account)=>isDwsSlot(account.provider)?Math.max(highest,account.counter):highest,0));
  }
  #dwsSlot(userId:string,generation:number):string {
    const rows=this.accounts(userId), row=rows.find(r=>isDwsSlot(r.provider) && r.state==="connected" && r.generation===generation);
    if (!row?.identity?.organizationId) fail("CONFLICT");
    if (rows.filter(r=>isDwsSlot(r.provider) && r.state==="connected" && r.generation===generation).length!==1) fail("CONFLICT");
    return resolveDwsSlot(rows,{ownerAccountId:userId,subjectId:row.identity.subjectId,organizationId:row.identity.organizationId,generation}) ?? fail("CONFLICT");
  }
  /** Claim-owned candidate only; never silently supersedes an unresolved attempt. */
  beginCandidate(handle: PersonalProviderClaim, attemptId: string, now?: number): PersonalCandidate {
    const owner = this.#claimOwner(handle); const { userId, provider: p } = owner;
    return this.#decision(userId, now, () => {
      text(attemptId); const claim = this.#grantClaim(owner, "auth"); this.#capturedAuthority(owner); this.#allClosed(owner.ticket);
      const row = this.#account(userId, p);
      if (!row || row.attempt_id !== null || claim.attempt_id !== null) fail("CONFLICT");
      const generation = this.#nextAccountGeneration(userId,p,row);
      this.#changed(this.#db.query(`UPDATE personal_accounts SET counter=?,revision=?,attempt_id=?,candidate_generation=?
        WHERE user_id=? AND provider=? AND revision=?`).run(generation, next(row.revision), attemptId, generation, userId, p, row.revision).changes);
      this.#changed(this.#db.query("UPDATE personal_provider_claims SET attempt_id=?,generation=? WHERE ticket=?")
        .run(attemptId, generation, owner.ticket).changes);
      return { generation };
    });
  }
  /** Publish only after all intents are positively closed. Consumed approvals are retained intact. */
  activateCandidate(handle: PersonalProviderClaim, attemptId: string, generation: number,
    identity: PersonalExternalIdentity & {organizationName?:string}, capabilities: PersonalCapability[], now?: number): PersonalAccountView {
    const owner = this.#claimOwner(handle); const { userId, provider: p } = owner;
    return this.#decision(userId, now, (time) => {
      const row = this.#candidate(owner, attemptId, generation); this.#allClosed(owner.ticket);
      const linked = this.#sessionFence(owner.ticket, time);
      this.#capturedAuthority(owner);
      let verifiedName:string|null=null,principal=identity;
      if (isDwsSlot(p) && identity && typeof identity==="object" && !isProxy(identity) && Object.hasOwn(identity,"organizationName")) {
        const {organizationName,...raw}=fields(identity,["organizationName","organizationId","subjectId","displayName"]);
        principal=validateIdentity(raw);
        const name=text(organizationName).replace(/\p{Cf}/gu,"").trim();
        if (name && principal.organizationId && name!==principal.organizationId && name!==principal.subjectId) verifiedName=name;
      }
      const id = validateIdentity(principal); const caps = validateCapabilities(capabilities, this.#capabilityIds(owner));
      if (isDwsSlot(p) && id.organizationId && this.accounts(userId).some(a=>a.provider!==p && isDwsSlot(a.provider) && a.state==="connected" &&
        a.identity?.organizationId===id.organizationId && a.identity.subjectId===id.subjectId)) fail("CONFLICT");
      const capture=this.#captured(owner);
      if(capture)this.retainBindingPluginResources(userId,p,generation,capture);
      if(isDwsSlot(p)) {
        this.#db.query("DELETE FROM personal_dws_connection_names WHERE user_id=? AND provider=?").run(userId,p);
        if(verifiedName)this.#db.query("INSERT INTO personal_dws_connection_names VALUES(?,?,?,?)").run(userId,p,generation,verifiedName);
      }
      // Completion is consumed exactly once, in the same decision that publishes the candidate.
      if (linked) this.#changed(this.#db.query("UPDATE personal_auth_sessions SET status='completed',revision=revision+1 WHERE session_id=? AND status='active'").run(linked.session_id).changes);
      this.#changed(this.#db.query(`UPDATE personal_accounts SET generation=?,state='connected',identity_json=?,capabilities_json=?,
        checked_at=?,attempt_id=NULL,candidate_generation=NULL,revision=? WHERE user_id=? AND provider=? AND revision=?`)
        .run(generation, JSON.stringify(id), JSON.stringify(caps), time, next(row.revision), userId, p, row.revision).changes);
      this.#changed(this.#db.query("UPDATE personal_provider_claims SET phase='sealed' WHERE ticket=?").run(owner.ticket).changes);
      this.#clearAccountApprovals(userId, p);
      return accountView(p, this.#account(userId, p));
    });
  }
  /** Cleanup-only: a disabled owner may discard its exact closed candidate, never publish it. */
  cancelCandidate(handle: PersonalProviderClaim, attemptId: string, generation: number, now?: number): void {
    const owner = this.#claimOwner(handle); const { userId, provider: p } = owner;
    this.#cleanupDecision(userId, now, () => {
      // Cleanup must remain possible after a grant was removed.
      const row = this.#candidate(owner, attemptId, generation); this.#allClosed(owner.ticket);
      this.#changed(this.#db.query(`UPDATE personal_accounts SET attempt_id=NULL,candidate_generation=NULL,revision=?
        WHERE user_id=? AND provider=? AND revision=?`).run(next(row.revision), userId, p, row.revision).changes);
      this.#changed(this.#db.query("UPDATE personal_provider_claims SET phase='sealed' WHERE ticket=?").run(owner.ticket).changes);
    });
  }
  /** Health never changes the principal or generation. Public expired/unsupported transitions deferred. */
  recordHealth(handle: PersonalProviderClaim, expectedGeneration: number, result: PersonalHealthResult, now?: number): PersonalAccountView {
    const owner = this.#claimOwner(handle); const { userId, provider: p } = owner;
    return this.#decision(userId, now, (time) => {
      this.#capturedAuthority(owner);
      const claim = this.#grantClaim(owner, "health"); this.#allClosed(owner.ticket); integer(expectedGeneration, 1);
      this.#binding(userId, p, expectedGeneration);
      if (claim.generation !== expectedGeneration) fail("CONFLICT");
      const row = this.#account(userId, p)!;
      // Validate exact own data properties before inspecting the discriminant (no accessors/proxies).
      let value: Record<string, unknown>;
      try { value = fields(result, ["status"]); } catch {
        try { value = fields(result, ["status", "reason"]); } catch { value = fields(result, ["status", "identity", "capabilities"]); }
      }
      let caps: PersonalCapability[];
      if (value.status === "unavailable" && !Object.hasOwn(value, "identity")) {
        const reason = Object.hasOwn(value, "reason") ? text(value.reason, 64) : "unavailable";
        if (reason !== "unavailable" && !new RegExp(`^${packageForSlot(p)}_[a-z0-9_]{1,48}$`).test(reason)) fail("INVALID_INPUT");
        caps = unavailableCapabilities(this.#capabilityIds(owner), reason);
      }
      else if (value.status === "identity_mismatch" && !Object.hasOwn(value, "identity")) caps = unavailableCapabilities(this.#capabilityIds(owner), "identity_mismatch");
      else if (value.status === "verified" && Object.hasOwn(value, "identity")) {
        const id = validateIdentity(value.identity); const verified = validateCapabilities(value.capabilities, this.#capabilityIds(owner));
        caps = samePrincipal(row.identity_json, JSON.stringify(id)) ? verified : unavailableCapabilities(this.#capabilityIds(owner), "identity_mismatch");
      } else fail("INVALID_INPUT");
      this.#changed(this.#db.query(`UPDATE personal_accounts SET capabilities_json=?,checked_at=?,revision=?
        WHERE user_id=? AND provider=? AND revision=?`).run(JSON.stringify(caps), time, next(row.revision), userId, p, row.revision).changes);
      this.#changed(this.#db.query("UPDATE personal_provider_claims SET phase='sealed' WHERE ticket=?").run(owner.ticket).changes);
      return accountView(p, this.#account(userId, p));
    });
  }
  /** Immediate authorization fence, not a claim of process or filesystem cleanup. */
  beginRevoke(userId: string, p: PersonalProvider, now?: number): PersonalRevoke {
    return this.#decision(userId, now, () => {
      provider(p); if(this.#nativeDwsRow(p))fail("CONFLICT");
      const row = this.#ensureAccount(userId, p); const generation = this.#nextAccountGeneration(userId,p,row);
      this.#changed(this.#db.query(`UPDATE personal_accounts SET counter=?,generation=?,revision=?,state='revoking',
        attempt_id=NULL,candidate_generation=NULL WHERE user_id=? AND provider=? AND revision=?`)
        .run(generation, generation, next(row.revision), userId, p, row.revision).changes);
      this.#clearAccountApprovals(userId, p);
      this.#db.query("UPDATE personal_auth_sessions SET status='cancelled',revision=revision+1 WHERE user_id=? AND provider=? AND status='active'").run(userId, p);
      this.#db.query("UPDATE personal_provider_claims SET cancel=1 WHERE user_id=? AND provider=? AND released_at IS NULL").run(userId, p);
      this.#db.query(`UPDATE personal_process_intents SET cancel=1 WHERE ticket IN
        (SELECT ticket FROM personal_provider_claims WHERE user_id=? AND provider=? AND released_at IS NULL)`).run(userId, p);
      return { generation, state: "revoking" };
    });
  }
  /** Local-only adapter cleanup fence. This method never allocates executable authority. */
  assertPluginRevoke(userId:string,p:PersonalProvider,generation:number):void {
    this.#cleanupDecision(userId,undefined,()=>{
      provider(p);integer(generation,1);const row=this.#account(userId,p);
      if(!row||row.state!=="revoking"||row.generation!==generation||row.counter!==generation||this.hasUnreleasedProviderClaim(userId,p))fail("CONFLICT");
    });
  }
  /** True while any claim of this account is unreleased (its process closure is not confirmed). Guards credential removal. */
  hasUnreleasedProviderClaim(userId: string, p: PersonalProvider): boolean {
    provider(p);
    return this.#db.query("SELECT 1 FROM personal_provider_claims WHERE user_id=? AND provider=? AND released_at IS NULL").get(userId, p) !== null
      || this.#db.query(`SELECT 1 FROM personal_process_intents WHERE closed_at IS NULL AND ticket IN
        (SELECT ticket FROM personal_provider_claims WHERE user_id=? AND provider=?)`).get(userId, p) !== null;
  }
  /** Trusted service assertion of confirmed cleanup. SQLite cannot verify OS process cleanup. */
  finishRevoke(userId: string, p: PersonalProvider, expectedGeneration: number, now?: number): PersonalAccountView {
    return this.#cleanupDecision(userId, now, (time) => {
      provider(p); integer(expectedGeneration, 1);
      const row = this.#account(userId, p);
      if (!row || row.state !== "revoking" || row.generation !== expectedGeneration || row.counter !== expectedGeneration || row.attempt_id !== null
        || this.#db.query("SELECT ticket FROM personal_provider_claims WHERE user_id=? AND provider=? AND released_at IS NULL").get(userId, p)) fail("CONFLICT");
      this.#changed(this.#db.query(`UPDATE personal_accounts SET state='not_connected',identity_json=NULL,capabilities_json=NULL,
        checked_at=?,revision=? WHERE user_id=? AND provider=? AND revision=?`).run(time, next(row.revision), userId, p, row.revision).changes);
      if(isDwsSlot(p))this.#db.query("DELETE FROM personal_dws_connection_names WHERE user_id=? AND provider=?").run(userId,p);
      for(const old of this.#db.query<{generation:number},[string,string]>("SELECT generation FROM personal_plugin_binding_resources WHERE user_id=? AND plugin_id=?").all(userId,p)) this.releaseBindingPluginResources(userId,p,old.generation);
      return accountView(p, this.#account(userId, p));
    });
  }

  /** The stored row an admission matches (same source+Agent or caller key), CONFLICT when it matches with a different intent; null when new. */
  #matchAdmitted(userId: string, value: ReturnType<typeof validateAdmission>): PersonalAdmittedRequest | null {
    const matches = this.#db.query<RequestRow, [string, string, string]>(
      "SELECT * FROM personal_requests WHERE source_key=? OR (user_id=? AND idempotency_key=?)",
    ).all(value.sourceKey, userId, value.idempotencyKey);
    if (!matches.length) return null;
    const row = matches[0]!;
    if (matches.length !== 1 || row.user_id !== userId || row.admission_json !== value.admission) fail("CONFLICT");
    return this.#requestView(row);
  }
  /** Idempotent lookup without insert: lets the service match first and resolve a new request's team second. */
  findAdmitted(userId: string, input: PersonalAdmissionInput, options?: { pluginIds?: readonly string[]; allowEmptyPolicy?: boolean }): PersonalAdmittedRequest | null {
    return this.#decision(userId, undefined, () => this.#matchAdmitted(userId, validateAdmission(input, { allowEmptyPolicy: options?.pluginIds !== undefined || options?.allowEmptyPolicy === true })));
  }

  /** Host-only replay: preserve the original bounded context and policy, even if more group messages arrived. */
  findDigitalTwinReplay(userId: string, key: string): { input: string; request: PersonalAdmittedRequest; requester: Record<string, unknown> | null } | null {
    return this.#decision(userId, undefined, () => {
      const row = this.#db.query<RequestRow, [string,string]>("SELECT * FROM personal_requests WHERE user_id=? AND idempotency_key=?").get(userId,key);
      if (!row) return null;
      const request = this.#requestView(row);
      if (request.source.provider !== "digital_twin") fail("CONFLICT");
      return { input: row.input, request, requester: row.requester_json === null ? null : JSON.parse(row.requester_json) };
    });
  }

  /** Inside admission's IMMEDIATE transaction: freeze source facts and the group execution lock together. */
  #registerTwinAdmission(userId: string, value: ReturnType<typeof validateAdmission>, twin: NonNullable<PersonalRequestSource["digitalTwin"]>, requester: Record<string, unknown> | undefined, taskId: string, now: number, instanceClaim?:{token:string;agentRevision:(owner:string,agentId:string)=>number|null}): void {
    if (value.source.provider !== "digital_twin" || value.agent.ownerAccountId !== userId || value.agent.agentId !== twin.agentId || twin.identity.ownerAccountId !== userId
      || requester?.kind !== "twin_member" || requester.organization_id !== twin.identity.organizationId || typeof requester.subject_id !== "string") fail("CONFLICT");
    const ident = JSON.stringify({ ownerAccountId: twin.identity.ownerAccountId, organizationId: twin.identity.organizationId, subjectId: twin.identity.subjectId, generation: twin.identity.generation });
    if(instanceClaim!==undefined) {
      if(twin.version!==2 || !twin.twinId || value.source.connectionScope!==`twin:${createHash("sha256").update(JSON.stringify([twin.twinId,twin.identity])).digest("hex")}`)fail("CONFLICT");
      const active=this.#db.query<{task_id:string;user_id:string;agent_json:string;source_json:string;revoked_at:number|null},[string,string,string,string]>(`SELECT a.task_id,r.user_id,r.agent_json,r.source_json,r.revoked_at FROM twin_instance_active a JOIN personal_requests r ON r.request_id=a.task_id WHERE a.twin_id=? AND a.identity_json=? AND a.conversation_id=? AND a.message_id=?`).get(twin.twinId,ident,value.source.conversationId,value.source.messageId);
      if(active){
        const source=JSON.parse(active.source_json) as PersonalRequestSource;
        const instance=this.twinInstances().get(userId,twin.twinId),group=this.twinInstances().listGroups(userId,twin.twinId).find(item=>item.id===twin.groupId);
        if(active.task_id!==taskId||active.user_id!==userId||active.revoked_at!==null||active.agent_json!==JSON.stringify(value.agent)
          ||source.provider!=="digital_twin"||source.conversationId!==value.source.conversationId||source.messageId!==value.source.messageId
          ||JSON.stringify(source.digitalTwin)!==JSON.stringify(twin)||!instance?.enabled||instance.archivedAt!==null||instance.revision!==twin.configRevision
          ||instance.agentId!==twin.agentId||JSON.stringify(instance.identity)!==ident||!group?.enabled||group.revision!==twin.groupRevision
          ||group.conversationId!==value.source.conversationId||group.replyMode!==twin.replyMode||group.shareScope.fingerprint!==twin.scopeFingerprint)fail("CONFLICT");
        return;
      }
      this.twinReceipts(instanceClaim.agentRevision).markAdmitted(userId,twin.twinId,instanceClaim.token,taskId,now);return;
    }
    if (twin.version===2 && (!twin.twinId || this.digitalTwins().legacyDefaultId(userId)!==twin.twinId)) fail("CONFLICT");
    if (twin.version===undefined && twin.twinId!==undefined) fail("CONFLICT");
    if (value.source.connectionScope !== `twin:${createHash("sha256").update(ident).digest("hex")}`) fail("CONFLICT");
    const config = this.#db.query<{agent_id:string;identity_json:string;enabled:number;revision:number}, [string]>("SELECT agent_id,identity_json,enabled,revision FROM twin_configs WHERE owner=?").get(userId);
    const group = this.#db.query<{identity_json:string;conversation_id:string;enabled:number;scope_json:string;revision:number;reply_mode:string;host_execution_authorized:number}, [string,string]>("SELECT identity_json,conversation_id,enabled,scope_json,revision,reply_mode,host_execution_authorized FROM twin_groups WHERE owner=? AND id=?").get(userId,twin.groupId);
    const account = this.#account(userId,dwsSlotForIdentity(this,twin.identity));
    const external = account?.identity_json ? JSON.parse(account.identity_json) as PersonalExternalIdentity : null;
    if (!config?.enabled || config.revision !== twin.configRevision || config.agent_id !== twin.agentId || config.identity_json !== ident || !group?.enabled || group.identity_json !== ident
      || group.host_execution_authorized !== 1 || group.conversation_id !== value.source.conversationId || group.revision !== twin.groupRevision || group.reply_mode !== twin.replyMode || JSON.parse(group.scope_json).fingerprint !== twin.scopeFingerprint
      || account?.state !== "connected" || account.generation !== twin.identity.generation || external?.subjectId !== twin.identity.subjectId || external.organizationId !== twin.identity.organizationId) fail("CONFLICT");
    const queued = this.#db.query<{message_json:string;agent_id:string;agent_revision:number;scope_fingerprint:string;created_at:number;trigger_reason:string}, [string,string,string]>("SELECT message_json,agent_id,agent_revision,scope_fingerprint,created_at,trigger_reason FROM twin_triggers WHERE identity_json=? AND conversation_id=? AND message_id=?").get(ident,value.source.conversationId,value.source.messageId);
    if (!queued || twin.triggerReason !== queued.trigger_reason || queued.created_at <= now - 86_400_000 || queued.agent_id !== twin.agentId || queued.agent_revision !== value.agent.revision || queued.scope_fingerprint !== twin.scopeFingerprint || JSON.parse(queued.message_json).senderId !== requester.subject_id) fail("CONFLICT");
    const prior = this.#db.query<{identity_json:string;message_id:string;task_id:string}, [string,string,string]>("SELECT identity_json,message_id,task_id FROM twin_active_tasks WHERE conversation_id=? AND json_extract(identity_json,'$.ownerAccountId')=? AND json_extract(identity_json,'$.organizationId')=?").get(value.source.conversationId,userId,twin.identity.organizationId);
    if (prior && (prior.identity_json !== ident || prior.message_id !== value.source.messageId || prior.task_id !== taskId)) fail("CONFLICT");
    if (!prior) this.#db.query("INSERT INTO twin_active_tasks VALUES(?,?,?,?,?)").run(ident,value.source.conversationId,value.source.messageId,requester.subject_id,taskId);
  }

  /**
   * Immutable source+Agent and caller idempotency identity; replay never reauthorizes mutable pins. `teamContext` is the serialized
   * team envelope of a NEW row (a function is evaluated only on insert, never on a replay); a replay keeps the original envelope.
   */
  admitRequest(userId: string, input: PersonalAdmissionInput, now?: number, options?: { publicConversation?: PublicConversation; schedule?: import("./schedule-conversation.ts").ScheduleOrigin; watch?: NonNullable<PersonalRequestSource["watch"]>; requestId?: string; teamContext?: string | null | (() => string | null); pluginIds?: readonly string[]; allowEmptyPolicy?: boolean; correlationId?: string; requester?: Record<string, unknown>; installation?: { installationId: string; hostAccountId: string }; digitalTwin?: NonNullable<PersonalRequestSource["digitalTwin"]>; twinInstanceClaim?:{token:string;agentRevision:(owner:string,agentId:string)=>number|null}; /** The run ended on another installation and only its record is taken over. */ transferred?: TransferredRun }): PersonalAdmittedRequest {
    return this.#decision(userId, now, (time) => {
      // `pluginIds` marks a delegated-call scope (R6-3: the sharer's side of a member's shared-plugin calls): its policy may legitimately be empty and its plugin snapshot is filtered.
      const value = validateAdmission(input, { allowEmptyPolicy: options?.pluginIds !== undefined || options?.allowEmptyPolicy === true });
      const existing = this.#matchAdmitted(userId, value);
      const twin = options?.digitalTwin !== undefined && options.requester?.delegated_for === undefined ? options.digitalTwin : undefined;
      if (existing !== null) {
        if (twin !== undefined) this.#registerTwinAdmission(userId, value, twin, options?.requester, existing.requestId, time,options?.twinInstanceClaim);
        return existing;
      }
      // The source decides the mode, and only a store opened in the same mode may admit it.
      if (isRehearsalSource(value.source) !== this.#rehearsal) fail("INVALID_INPUT");
      const teamContextOption = options?.teamContext;
      // New rows always carry an envelope; no team given means "resolved: an ordinary task", never SQL NULL (that is for pre-v17 rows).
      const teamContext = (typeof teamContextOption === "function" ? teamContextOption() : teamContextOption) ?? NO_TEAM_ENVELOPE;
      const descriptors = value.policy.actionIds.map(catalogAction);
      const providers = [...new Set(descriptors.map((d) => d.provider))].sort();
      // A pre-assigned id lets a caller write grants for the request before it exists (agent_call input hand-over).
      const requestId = options?.requestId === undefined ? randomUUID() : options.requestId;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) fail("INVALID_INPUT");
      if (this.#db.query("SELECT 1 FROM personal_requests WHERE request_id=?").get(requestId) !== null) fail("CONFLICT");
      this.#db.query(`INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,
        source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at,team_context_json,plugin_capture_eligible,requester_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)`)
        .run(requestId, userId, value.sourceKey, value.idempotencyKey, value.admission, JSON.stringify({ ...value.source, ...(options?.digitalTwin === undefined ? {} : { digitalTwin: options.digitalTwin }), ...(options?.publicConversation === undefined ? {} : { publicConversation: publicConversationSchema.parse(options.publicConversation) }), ...(options?.schedule === undefined ? {} : { schedule: options.schedule }), ...(options?.watch === undefined ? {} : { watch: options.watch }), ...(options?.correlationId === undefined ? {} : { correlationId: options.correlationId }), ...(options?.installation === undefined ? {} : { installation: options.installation }) }),
          JSON.stringify(value.agent), value.input, value.digest, JSON.stringify(value.policy), value.policy.catalogRevision, time, teamContext, options?.requester === undefined ? null : JSON.stringify(options.requester));
      if (twin !== undefined) this.#registerTwinAdmission(userId, value, twin, options?.requester, requestId, time,options?.twinInstanceClaim);
      if (options?.transferred !== undefined) this.transfers().recordRun(userId, requestId, options.transferred);
      const slots = new Map(providers.map(p => [p, this.pluginCredentialProvider(userId, requestId, p)]));
      const accounts = [...slots.values()].map(slot => this.#ensureAccount(userId, slot));
      if (!this.#rehearsal && accounts.some(account => account.state === "revoking")) fail("CONFLICT");
      for (const account of accounts) {
        const connected = account.state === "connected" && !this.#rehearsal; // a rehearsal request never pins a real account
        this.#db.query("INSERT INTO personal_request_accounts(request_id,user_id,provider,generation,identity_json) VALUES(?,?,?,?,?)")
          .run(requestId, userId, account.provider, connected ? account.generation : null, connected ? account.identity_json : null);
      }
      for (const descriptor of descriptors) this.#db.query("INSERT INTO personal_request_actions(request_id,action_id,provider,descriptor_json) VALUES(?,?,?,?)")
        .run(requestId, descriptor.actionId, slots.get(descriptor.provider)!, JSON.stringify(descriptor));
      this.snapshots().capture(requestId,userId,options?.pluginIds);
      return this.#requestView(this.#request(userId, requestId));
    });
  }
  /** Freeze once; replay/restart preserves the original host-owned context, outside the caller's admission identity. */
  freezeIngressContext(userId: string, requestId: string, input: InstallationRunContext): InstallationRunContext {
    const context = installationRunContextSchema.parse(input);
    return this.#decision(userId, undefined, () => {
      const row = this.#request(userId, requestId);
      const source = JSON.parse(row.source_json) as PersonalRequestSource;
      if (source.ingressContext !== undefined) return installationRunContextSchema.parse(source.ingressContext);
      this.#db.query("UPDATE personal_requests SET source_json=? WHERE request_id=? AND user_id=?")
        .run(JSON.stringify({ ...source, ingressContext: context }), requestId, userId);
      return context;
    });
  }

  /** The requester recorded at admission (kind and ids only); null for rows from before v24. */
  readRequester(userId: string, requestId: string): Record<string, unknown> | null {
    return this.#decision(userId, undefined, () => {
      const json = this.#request(userId, requestId).requester_json;
      return json === null ? null : JSON.parse(json) as Record<string, unknown>;
    });
  }
  /**
   * Diagnostics lookup (read-only handle is enough): the tasks admitted for one message, by the correlation id recorded in
   * `source_json`, or one task by id. Kind and ids only; never input text.
   */
  inspectTasks(ref: { correlationId: string } | { requestId: string }): Array<{ requestId: string; userId: string; createdAt: number; correlationId: string | null; provider: string | null; requester: Record<string, unknown> | null }> {
    return guarded(() => {
      type Row = { request_id: string; user_id: string; created_at: number; correlation: string | null; provider: string | null; requester_json: string | null };
      const columns = "request_id,user_id,created_at,json_extract(source_json,'$.correlationId') AS correlation,json_extract(source_json,'$.provider') AS provider,requester_json";
      const rows = "correlationId" in ref
        ? this.#db.query<Row, [string]>(`SELECT ${columns} FROM personal_requests WHERE json_extract(source_json,'$.correlationId')=? ORDER BY created_at LIMIT 20`).all(text(ref.correlationId, 128))
        : this.#db.query<Row, [string]>(`SELECT ${columns} FROM personal_requests WHERE request_id=? LIMIT 1`).all(text(ref.requestId, 128));
      return rows.map(row => {
        let requester: Record<string, unknown> | null = null;
        try { requester = row.requester_json === null ? null : JSON.parse(row.requester_json) as Record<string, unknown>; } catch { requester = null; }
        return { requestId: row.request_id, userId: row.user_id, createdAt: row.created_at, correlationId: row.correlation, provider: row.provider, requester };
      });
    });
  }
  readRequest(userId: string, requestId: string): PersonalAdmittedRequest {
    return this.#decision(userId, undefined, () => this.#requestView(this.#request(userId, requestId)));
  }
  /** Best-effort read of the stored input text for one request owned by `userId`; null when absent. */
  readRequestInput(userId: string, requestId: string): string | null {
    try {
      const row = this.#db.query<{ input: string }, [string, string]>(
        "SELECT input FROM personal_requests WHERE user_id=? AND request_id=?",
      ).get(userId, requestId);
      return row === null ? null : row.input;
    } catch { return null; }
  }
  /** CAS revision bump for non-runtime direct tasks (e.g. A2A human replies). */
  advanceRequestRevision(userId: string, requestId: string, expectedRevision: number): number {
    return this.#decision(userId, undefined, () => {
      const row = this.#request(userId, requestId);
      this.#live(row);
      if (row.revision !== expectedRevision) fail("CONFLICT");
      const revision = next(row.revision);
      this.#changed(this.#db.query("UPDATE personal_requests SET revision=? WHERE request_id=? AND revision=?")
        .run(revision, requestId, expectedRevision).changes);
      return revision;
    });
  }
  /** Newest first. `teamId` keeps only root tasks of that team (agent-sourced children of a team run are not listed on their own). */
  listRequests(userId: string, limit: number, filter?: { teamId?: string }): PersonalAdmittedRequest[] {
    return this.#decision(userId, undefined, () => {
      integer(limit, 1); if (limit > 100) fail("INVALID_INPUT");
      if (filter?.teamId !== undefined) {
        const teamId = text(filter.teamId, 128);
        return this.#db.query<RequestRow, [string, string, number]>(`SELECT * FROM personal_requests WHERE user_id=?
          AND json_extract(team_context_json,'$.team.teamId')=? AND COALESCE(json_extract(source_json,'$.provider'),'')<>'agent'
          AND json_extract(requester_json,'$.delegated_for') IS NULL
          ORDER BY created_at DESC,request_id ASC LIMIT ?`).all(userId, teamId, limit).map((row) => this.#requestView(row));
      }
      return this.#db.query<RequestRow, [string, number]>("SELECT * FROM personal_requests WHERE user_id=? AND json_extract(requester_json,'$.delegated_for') IS NULL ORDER BY created_at DESC,request_id ASC LIMIT ?")
        .all(userId, limit).map((row) => this.#requestView(row));
    });
  }
  /**
   * Newest first: the caller's own Agent API conversation runs (source provider mcp, conversation id `api:<id>`), all
   * conversations or the one named. Bounded by `limit` rows, so older runs of a very busy account are simply not seen.
   */
  listApiConversationRequests(userId: string, limit: number, conversationId?: string, options?: { includeRoutine?: boolean }): PersonalAdmittedRequest[] {
    return this.#decision(userId, undefined, () => {
      integer(limit, 1); if (limit > 1000) fail("INVALID_INPUT");
      const match = conversationId === undefined ? "LIKE 'api:%'" : "=?";
      const params = conversationId === undefined ? [] : [`api:${text(conversationId, 64)}`];
      const sourceFilter = options?.includeRoutine === true
        ? `((json_extract(source_json,'$.provider')='mcp' AND json_extract(source_json,'$.connectionScope')=?) OR json_extract(source_json,'$.provider')='routine')`
        : `(json_extract(source_json,'$.provider')='mcp' AND json_extract(source_json,'$.connectionScope')=?)`;
      return this.#db.query<RequestRow, (string | number)[]>(`SELECT * FROM personal_requests WHERE user_id=?
        AND json_extract(requester_json,'$.delegated_for') IS NULL AND ${sourceFilter}
        AND json_extract(source_json,'$.conversationId') ${match}
        ORDER BY created_at DESC,rowid DESC LIMIT ?`).all(userId, `mcp:${userId}`, ...params, limit).map((row) => this.#requestView(row));
    });
  }
  /**
   * The runs of one owned Agent's own conversations, oldest first, from behind `after` (`<createdAt>.<rowid>`): what a transfer to
   * another VoxLoom carries. Group turns are not the Agent's own conversation.
   */
  listTransferRequests(userId: string, agentId: string, after: { createdAt: number; row: number } | null, limit: number): Array<{ request: PersonalAdmittedRequest; cursor: { createdAt: number; row: number } }> {
    return this.#decision(userId, undefined, () => this.#db.query<RequestRow & { row: number }, [string, string, string, string, number, number, number, number]>(
      `SELECT *,rowid AS row FROM personal_requests WHERE user_id=? AND json_extract(agent_json,'$.ownerAccountId')=? AND json_extract(agent_json,'$.agentId')=?
        AND json_extract(requester_json,'$.delegated_for') IS NULL AND json_extract(source_json,'$.groupChat') IS NULL
        AND ((json_extract(source_json,'$.provider')='mcp' AND json_extract(source_json,'$.connectionScope')=?) OR json_extract(source_json,'$.provider')='routine')
        AND json_extract(source_json,'$.conversationId') LIKE 'api:%' AND json_extract(source_json,'$.conversationId') NOT LIKE 'api:group.%'
        AND (created_at>? OR (created_at=? AND rowid>?))
        ORDER BY created_at,rowid LIMIT ?`)
      .all(userId, userId, text(agentId), `mcp:${userId}`, after?.createdAt ?? -1, after?.createdAt ?? -1, after?.row ?? 0, integer(limit, 1))
      .map(row => ({ request: this.#requestView(row), cursor: { createdAt: row.created_at, row: row.row } })));
  }
  /** The ids of an owned Agent's own conversations (without the `api:` they are stored with). */
  agentApiConversations(userId: string, agentId: string): string[] {
    return this.#decision(userId, undefined, () => this.#db.query<{ id: string }, [string, string, string, string]>(
      `SELECT DISTINCT substr(json_extract(source_json,'$.conversationId'),5) AS id FROM personal_requests WHERE user_id=? AND json_extract(agent_json,'$.ownerAccountId')=?
        AND json_extract(agent_json,'$.agentId')=? AND json_extract(source_json,'$.provider')='mcp' AND json_extract(source_json,'$.connectionScope')=?
        AND json_extract(source_json,'$.conversationId') LIKE 'api:%' AND json_extract(source_json,'$.conversationId') NOT LIKE 'api:group.%'`)
      .all(userId, userId, text(agentId), `mcp:${userId}`).map(row => row.id));
  }
  authoritativeRequest(userId: string, requestId: string): PersonalAuthoritativeRequest {
    return this.#decision(userId, undefined, () => {
      const row = this.#request(userId, requestId);
      return { ...this.#requestView(row), input: row.input,
        runtimeAssignment: row.runtime_json ? JSON.parse(row.runtime_json) as PersonalRuntimeAssignment : null };
    });
  }
  /** Reserve BEFORE launching any model process. No TTL, PID test, adoption or implicit restart. */
  reserveRuntimeStart(userId: string, requestId: string, expectedTaskRevision: number, now?: number): PersonalRuntimeClaim {
    return this.#decision(userId, now, (time) => {
      integer(expectedTaskRevision);
      const row = this.#request(userId, requestId); this.#live(row);
      if (row.revision !== expectedTaskRevision) fail("CONFLICT");
      const prior = this.#runtimeSlot(row);
      if (prior && this.#runtimeResource(row).claim.phase !== "closed") fail("CONFLICT");
      if (this.#db.query("SELECT ticket FROM personal_runtime_claims WHERE request_id=? AND closed_at IS NULL").get(requestId)) fail("CONFLICT");
      const generation = next(prior?.generation ?? 0); const revision = next(prior?.revision ?? 0); const ticket = randomUUID();
      this.#db.query(`INSERT INTO personal_runtime_slots(request_id,user_id,generation,revision,phase) VALUES(?,?,?,?,'reserved')
        ON CONFLICT(request_id) DO UPDATE SET generation=excluded.generation,revision=excluded.revision,phase='reserved'`)
        .run(requestId, userId, generation, revision);
      this.#db.query(`INSERT INTO personal_runtime_claims(ticket,owner_nonce,request_id,user_id,generation,phase,created_at)
        VALUES(?,?,?,?,?,'reserved',?)`).run(ticket, this.#ownerNonce, requestId, userId, generation, time);
      this.#changed(this.#db.query("UPDATE personal_requests SET revision=? WHERE request_id=? AND revision=?")
        .run(next(row.revision), requestId, expectedTaskRevision).changes);
      const handle = Object.freeze({}) as PersonalRuntimeClaim;
      this.#runtimeClaims.set(handle, { ticket, userId, requestId, generation, attempted: false });
      return handle;
    });
  }
  /**
   * Trusted manager's synchronous start only, under the same IMMEDIATE gate as recovery/revoke.
   * Retain the real supervisor outside this callback for positive cleanup even if callback/COMMIT
   * fails. Never await or assimilate returned promises/thenables; uncertainty keeps this slot held.
   */
  startReservedRuntime(handle: PersonalRuntimeClaim, start: () => string, now?: number): string {
    const owner = this.#runtimeOwner(handle);
    return this.#decision(owner.userId, now, () => {
      const { request, slot, claim } = this.#ownedRuntime(owner); this.#live(request);
      if (owner.attempted || claim.phase !== "reserved") fail("CONFLICT");
      if (typeof start !== "function" || isProxy(start) || isAsyncFunction(start)
        || Object.getPrototypeOf(start) === ASYNC_FUNCTION_PROTOTYPE) fail("INVALID_INPUT");
      owner.attempted = true; // Permanent, including after SQLite rollback.
      let processRef: string;
      this.#spawning = true;
      try { processRef = start(); } finally { this.#spawning = false; }
      if (typeof processRef !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(processRef) || /^\d+$/.test(processRef)) fail("INVALID_INPUT");
      this.#changed(this.#db.query("UPDATE personal_runtime_claims SET process_ref=? WHERE ticket=? AND phase='reserved'")
        .run(processRef, owner.ticket).changes);
      this.#moveRuntime(slot, claim, "starting");
      return processRef;
    });
  }
  /**
   * Parent captures the actual connection object, NEVER a browser/worker JSON object. First bound
   * logical IDs are immutable. Capture survives COMMIT uncertainty and cannot switch connections.
   */
  bindReservedRuntime(handle: PersonalRuntimeClaim, connection: object, logical: PersonalRuntimeLogicalIds, now?: number,
    options?: { keepApprovalForCall?: string }): PersonalAdmittedRequest {
    const owner = this.#runtimeOwner(handle);
    return this.#decision(owner.userId, now, () => {
      if (!connection || typeof connection !== "object" || isProxy(connection)) fail("INVALID_INPUT");
      const ids = fields(logical, ["runtimeRunId", "executionRunId"]);
      const runtime = { runtimeRunId: text(ids.runtimeRunId), executionRunId: text(ids.executionRunId), processGeneration: owner.generation };
      const value = JSON.stringify(runtime);
      const { request: row, slot, claim } = this.#ownedRuntime(owner); this.#live(row);
      if (!owner.attempted || (claim.phase !== "starting" && claim.phase !== "bound")) fail("CONFLICT");
      if (row.runtime_json !== null) {
        const previous = validateRuntime(JSON.parse(row.runtime_json));
        if (previous.runtimeRunId !== runtime.runtimeRunId || previous.executionRunId !== runtime.executionRunId) fail("CONFLICT");
      }
      if (owner.capture) {
        if (owner.capture.connection !== connection || owner.capture.assignment !== value) fail("CONFLICT");
      } else {
        if (runtimeConnections.has(connection)) fail("CONFLICT");
        if (this.#db.query("SELECT request_id FROM personal_requests WHERE runtime_run_id=? AND request_id<>?")
          .get(runtime.runtimeRunId, owner.requestId)) fail("CONFLICT");
        owner.capture = { connection, ref: randomUUID(), assignment: value };
        runtimeConnections.add(connection);
      }
      if (claim.phase === "bound") {
        this.#runtimeConnection(owner, connection);
        return this.#requestView(row);
      }
      this.#changed(this.#db.query("UPDATE personal_requests SET runtime_json=?,runtime_run_id=?,revision=? WHERE request_id=? AND revision=?")
        .run(value, runtime.runtimeRunId, next(row.revision), owner.requestId, row.revision).changes);
      // Released execution fences and consumed reviews remain byte-identical across recovery.
      const operations = this.#db.query<OperationRow, [string]>("SELECT * FROM personal_operations WHERE request_id=? AND released_at IS NULL").all(owner.requestId);
      for (const operation of operations) {
        this.#changed(this.#db.query("UPDATE personal_operations SET runtime_json=?,revision=? WHERE operation_id=? AND revision=? AND released_at IS NULL")
          .run(value, next(operation.revision), operation.operation_id, operation.revision).changes);
        // Step 3: the review of the call a PARKED run waits on survives the new generation. It is re-stamped to the same tuple under the
        // new assignment (call, action and arguments digest are unchanged; state, revision and expiry are kept), so it is still single-use,
        // still expires and is still matched against the exact operation. Every other open review of an unreleased operation is dropped.
        if (options?.keepApprovalForCall !== undefined && operation.call_id === options.keepApprovalForCall) {
          const restamped = this.#operation(this.#request(owner.userId, owner.requestId), operation.operation_id);
          this.#db.query("UPDATE personal_approvals SET operation_revision=?,operation_json=? WHERE operation_id=? AND state IN ('pending','approved')")
            .run(restamped.revision, operationTuple(restamped), operation.operation_id);
        } else this.#db.query("DELETE FROM personal_approvals WHERE operation_id=? AND state NOT IN ('consumed','rejected')").run(operation.operation_id);
      }
      this.#changed(this.#db.query("UPDATE personal_runtime_claims SET connection_ref=? WHERE ticket=? AND phase='starting'")
        .run(owner.capture.ref, owner.ticket).changes);
      this.#moveRuntime(slot, claim, "bound");
      return this.#requestView(this.#request(owner.userId, owner.requestId));
    });
  }
  /** No execution grant: manager must assert this exact parent connection before operation APIs. */
  assertRuntimeConnection(handle: PersonalRuntimeClaim, connection: object): PersonalRuntimeConnectionScope {
    const owner = this.#runtimeOwner(handle);
    return this.#decision(owner.userId, undefined, () => this.#runtimeConnection(owner, connection));
  }
  #fenceRuntime(row: RequestRow): PersonalRuntimeFence {
    const { slot, claim } = this.#runtimeResource(row);
    if (slot.phase === "closed") fail("CONFLICT");
    // Task recovery must not poison a reusable provider claim or modify closed intent history.
    this.#db.query("UPDATE personal_process_intents SET cancel=1 WHERE (request_id=? OR consumer_request_id=?) AND closed_at IS NULL").run(row.request_id,row.request_id);
    return slot.phase === "cleanup_pending" ? Object.freeze({ generation: slot.generation, revision: slot.revision })
      : this.#moveRuntime(slot, claim, "cleanup_pending");
  }
  /** Fence BEFORE cleanup, even for a graceful restart. Disabled/revoked owners may only clean up. */
  beginRuntimeRecovery(userId: string, requestId: string, expectedGeneration: number, expectedTaskRevision: number, now?: number): PersonalRuntimeFence {
    return this.#cleanupDecision(userId, now, () => {
      integer(expectedGeneration, 1); integer(expectedTaskRevision);
      const row = this.#request(userId, requestId);
      if (row.revision !== expectedTaskRevision || this.#runtimeSlot(row)?.generation !== expectedGeneration) fail("CONFLICT");
      const fence = this.#fenceRuntime(row);
      this.#changed(this.#db.query("UPDATE personal_requests SET revision=? WHERE request_id=? AND revision=?")
        .run(next(row.revision), requestId, row.revision).changes);
      return fence;
    });
  }
  /** Terminal owner cleanup: atomic fence without an enabled-user gate or caller revision race. */
  fenceRuntimeConsumers(handle:PersonalRuntimeClaim):void {
    const owner=this.#runtimeOwner(handle);
    this.#cleanupDecision(owner.userId,undefined,()=>{
      const {request,slot}=this.#ownedRuntime(owner);if(slot.phase==="closed")return;
      this.#fenceRuntime(request);
    });
  }
  /** Cleanup-only phase read; opaque owner handles never cross the wire. */
  runtimeClaimPhase(handle:PersonalRuntimeClaim):RuntimePhase {
    const owner=this.#runtimeOwner(handle);
    return this.#cleanupDecision(owner.userId,undefined,()=>this.#ownedRuntime(owner).slot.phase);
  }
  /**
   * Read-only: whether this owner's round can be closed right now, i.e. the precondition `acknowledgeRuntimeClosed` (bound / starting)
   * or `cancelReservedRuntime` (never started) will check after the fence: the claim is this owner's, still open, and no process
   * intent of the request is open. Decide with this BEFORE fencing: the fence cancels open intents and cannot be undone.
   */
  runtimeRoundClosable(handle: PersonalRuntimeClaim): boolean {
    const owner = this.#runtimeOwner(handle);
    return this.#cleanupDecision(owner.userId, undefined, () => {
      const { slot } = this.#ownedRuntime(owner);
      if (slot.phase !== "reserved" && slot.phase !== "starting" && slot.phase !== "bound") return false;
      return !this.#db.query("SELECT nonce FROM personal_process_intents WHERE (request_id=? OR consumer_request_id=?) AND closed_at IS NULL").get(owner.requestId, owner.requestId);
    });
  }
  /**
   * TRUSTED MANAGER ONLY: positive wait/IPC closure assertion for THIS retained process, after ALL
   * task effects are positively closed. Never expose as an HTTP boolean. New stores cannot assert
   * an old owner's closure, even after a guardian physically killed it; attestation is a future gate.
   */
  acknowledgeRuntimeClosed(handle: PersonalRuntimeClaim): void {
    const owner = this.#runtimeOwner(handle);
    this.#cleanupDecision(owner.userId, undefined, (time) => {
      const { slot, claim } = this.#ownedRuntime(owner);
      if (!owner.attempted || claim.phase !== "cleanup_pending") fail("CONFLICT");
      if (this.#db.query("SELECT nonce FROM personal_process_intents WHERE (request_id=? OR consumer_request_id=?) AND closed_at IS NULL").get(owner.requestId,owner.requestId)) fail("CONFLICT");
      this.#moveRuntime(slot, claim, "closed", time);
    });
    // Invalidate only AFTER durable COMMIT. Retain the WeakSet tombstone to prohibit connection reuse.
    delete owner.capture;
  }
  /** No OS assertion needed ONLY when this owner never attempted start. Rollback is not that proof. */
  cancelReservedRuntime(handle: PersonalRuntimeClaim): void {
    const owner = this.#runtimeOwner(handle);
    this.#cleanupDecision(owner.userId, undefined, (time) => {
      const { slot, claim } = this.#ownedRuntime(owner);
      if (owner.attempted || claim.process_ref !== null || claim.connection_ref !== null
        || (claim.phase !== "reserved" && claim.phase !== "cleanup_pending")) fail("CONFLICT");
      this.#moveRuntime(slot, claim, "closed", time);
    });
  }
  revokeRequest(userId: string, requestId: string, now?: number): PersonalAdmittedRequest {
    return this.#decision(userId, now, (time) => {
      const row = this.#request(userId, requestId);
      if (row.revoked_at !== null) return this.#requestView(row);
      this.#changed(this.#db.query("UPDATE personal_requests SET revoked_at=?,revision=? WHERE request_id=? AND revision=?")
        .run(time, next(row.revision), requestId, row.revision).changes);
      this.#clearApprovals(requestId);
      // A provider claim can serve another task after positive closure; never poison its slot.
      const runtime = this.#runtimeSlot(row);
      if (runtime && runtime.phase !== "closed") this.#fenceRuntime(row);
      this.#db.query("UPDATE personal_process_intents SET cancel=1 WHERE (request_id=? OR consumer_request_id=?) AND closed_at IS NULL").run(requestId,requestId);
      return this.#requestView(this.#request(userId, requestId));
    });
  }
  /** Cleanup-only twin access: a disabled owner can be fenced, never granted new authority. */
  twinCleanupState(userId: string, requestId: string): { request: PersonalAdmittedRequest; phase: "reserved" | "starting" | "bound" | "cleanup_pending" | "closed" | null } {
    return this.#cleanupDecision(userId, undefined, () => {
      const row = this.#request(userId, requestId);
      const request = this.#requestView(row);
      if (request.source.provider !== "digital_twin" || request.source.digitalTwin?.identity.ownerAccountId !== userId) fail("NOT_FOUND");
      return { request, phase: this.#runtimeSlot(row)?.phase ?? null };
    });
  }
  revokeTwinForCleanup(userId: string, requestId: string): void {
    this.#cleanupDecision(userId, undefined, time => {
      const row = this.#request(userId, requestId);
      const request = this.#requestView(row);
      if (request.source.provider !== "digital_twin" || request.source.digitalTwin?.identity.ownerAccountId !== userId) fail("NOT_FOUND");
      if (row.revoked_at !== null) return;
      this.#changed(this.#db.query("UPDATE personal_requests SET revoked_at=?,revision=? WHERE request_id=? AND revision=?").run(time,next(row.revision),requestId,row.revision).changes);
      this.#clearApprovals(requestId);
      const runtime = this.#runtimeSlot(row);
      if (runtime && runtime.phase !== "closed") this.#fenceRuntime(row);
      this.#db.query("UPDATE personal_process_intents SET cancel=1 WHERE (request_id=? OR consumer_request_id=?) AND closed_at IS NULL").run(requestId,requestId);
    });
  }
  /** Trusted manager: durable runtime slot phase of a request (null when none was ever reserved). */
  runtimeSlotPhase(userId: string, requestId: string): "reserved" | "starting" | "bound" | "cleanup_pending" | "closed" | null {
    return this.#decision(userId, undefined, () => this.#runtimeSlot(this.#request(userId, requestId))?.phase ?? null);
  }
  /** A run that ended or was interrupted leaves nothing decidable: drop approvals that are neither consumed nor rejected. */
  clearOpenApprovals(userId: string, requestId: string): void {
    this.#cleanupDecision(userId, undefined, () => { this.#request(userId, requestId); this.#clearApprovals(requestId); });
  }
  #updatePin(userId: string, requestId: string, expectedRevision: number, p: PersonalProvider, generation: number, revalidate: boolean): PersonalAdmittedRequest {
    integer(expectedRevision); provider(p); integer(generation, 1);
    const row = this.#request(userId, requestId); this.#live(row);
    // A rehearsal row never holds a real account pin, whatever mode this store is in: pinning would make it a live row.
    if (isRehearsalSource(JSON.parse(row.source_json) as PersonalRequestSource)) fail("CONFLICT");
    p = this.#actionSlot(row, p);
    const pin = this.#pin(requestId, p);
    if (row.revision !== expectedRevision || (revalidate ? pin.generation === null : pin.generation !== null)) fail("CONFLICT");
    const account = this.#binding(userId, p, generation);
    const identity = JSON.stringify(account.identity);
    if (revalidate && !samePrincipal(pin.identity_json, identity)) fail("CONFLICT");
    // Generation always comes from the current parent account, never from model-selected authority.
    this.#changed(this.#db.query("UPDATE personal_request_accounts SET generation=?,identity_json=? WHERE request_id=? AND provider=?")
      .run(account.generation, identity, requestId, p).changes);
    const operations = this.#db.query<OperationRow, [string, string]>(
      "SELECT * FROM personal_operations WHERE request_id=? AND provider=? AND released_at IS NULL",
    ).all(requestId, p);
    for (const operation of operations) {
      if (!revalidate && operation.binding_generation !== null) fail("CONFLICT");
      this.#changed(this.#db.query("UPDATE personal_operations SET binding_generation=?,identity_json=?,revision=? WHERE operation_id=? AND revision=? AND released_at IS NULL")
        .run(account.generation, identity, next(operation.revision), operation.operation_id, operation.revision).changes);
    }
    this.#changed(this.#db.query("UPDATE personal_requests SET revision=? WHERE request_id=? AND revision=?")
      .run(next(row.revision), requestId, row.revision).changes);
    this.#clearApprovals(requestId, p);
    return this.#requestView(this.#request(userId, requestId));
  }
  /** First null pin only; atomically makes waiting operations eligible for current-account checks. */
  bindRequestAccount(userId: string, requestId: string, expectedRequestRevision: number, p: PersonalProvider, generation: number): PersonalAdmittedRequest {
    return this.#decision(userId, undefined, () => this.#updatePin(userId, requestId, expectedRequestRevision, p, generation, false));
  }
  /** Same subject+organization only. Released operations and consumed approvals are never repinned. */
  revalidateRequestAccount(userId: string, requestId: string, expectedRequestRevision: number, p: PersonalProvider, generation: number): PersonalAdmittedRequest {
    return this.#decision(userId, undefined, () => this.#updatePin(userId, requestId, expectedRequestRevision, p, generation, true));
  }

  /**
   * Step 3, park path of `pre` only. Called after `assertRunActionGrant` refused: is the refusal exactly "the pinned account is not the
   * connected one right now", so that waiting for the owner can end well? `wait` only when everything else still holds (live request,
   * installation grant, the pin descends from what the snapshot froze, an account row exists) and the account is disconnected or is
   * the SAME principal under a newer generation. A connected account of another principal is `identity_changed`; anything else is `denied`.
   * Read-only; it never grants anything (the grant is re-made by `assertRunActionGrant` after `repinParkedAccount`).
   */
  accountParkState(userId: string, requestId: string, actionId: PersonalActionId): "wait" | "identity_changed" | "denied" {
    return this.#decision(userId, undefined, () => {
      const row = this.#request(userId, requestId), descriptor = this.#descriptor(row, actionId);
      if (this.#rehearsalRow(row) || isRehearsalSource(JSON.parse(row.source_json) as PersonalRequestSource)) return "denied";
      if (row.revoked_at !== null) return "denied";
      let entry: ReturnType<PluginSnapshotStore["assertGrant"]>;
      try { entry = this.snapshots().assertGrant(row.request_id, descriptor.provider); } catch { return "denied"; }
      if (entry.accountGeneration === null || this.plugins().version(entry.ref).pkg.definition.auth === null) return "denied";
      const pin = this.#pin(row.request_id, this.#actionSlot(row, descriptor.provider));
      if (pin.generation === null || pin.identity_json === null || pin.generation !== entry.accountGeneration) return "denied";
      const account = this.#account(userId, pin.provider);
      if (!account) return "denied";
      if (account.state === "connected") {
        if (account.generation === pin.generation) return "denied"; // the account is the pinned one: the refusal is something else
        return account.identity_json !== null && samePrincipal(pin.identity_json, account.identity_json) ? "wait" : "identity_changed";
      }
      return "wait";
    });
  }
  /**
   * Step 3: the owner reconnected the account a parked call waits for. One transaction, one revision CAS: the request's pin AND the run's
   * plugin-snapshot binding move from the old generation to the current connected one, but only for the same principal (subject and
   * organization) and a live request whose installation grant still holds. A different principal changes nothing (`identity_changed`).
   * The re-pin grants nothing by itself: the resumed call still goes through `pre`/`post`, which re-check everything against the new pin.
   */
  repinParkedAccount(userId: string, requestId: string, expectedRequestRevision: number, p: PersonalProvider, now: number = Date.now()):
    { status: "repinned"; request: PersonalAdmittedRequest } | { status: "identity_changed" } | { status: "not_ready" } {
    return this.#decision(userId, undefined, () => {
      integer(expectedRequestRevision); provider(p);
      const row = this.#request(userId, requestId); this.#live(row);
      if (isRehearsalSource(JSON.parse(row.source_json) as PersonalRequestSource)) fail("CONFLICT");
      p = this.#actionSlot(row, p);
      const pin = this.#pin(requestId, p);
      if (row.revision !== expectedRequestRevision || pin.generation === null || pin.identity_json === null) fail("CONFLICT");
      const account = this.#account(userId, p);
      if (!account || account.state !== "connected" || !account.identity_json || account.generation === pin.generation) return { status: "not_ready" };
      if (!samePrincipal(pin.identity_json, account.identity_json)) return { status: "identity_changed" };
      this.snapshots().repinAccount(requestId, packageForSlot(p), pin.generation, account.generation, now);
      return { status: "repinned", request: this.#updatePin(userId, requestId, expectedRequestRevision, p, account.generation, true) };
    });
  }

  registerOperation(userId: string, requestId: string, assignment: PersonalRuntimeAssignment, input: PersonalOperationInput, now?: number): PersonalOperationView {
    return this.#decision(userId, now, (time) => {
      const row = this.#request(userId, requestId); this.#assigned(row, assignment);
      const value = validateOperation(input); const descriptor = this.#descriptor(row, value.descriptor.actionId);
      if(!this.#rehearsalRow(row))this.#runActionGrant(row,descriptor);
      const existing = this.#db.query<OperationRow, [string, string]>("SELECT * FROM personal_operations WHERE request_id=? AND call_id=?").get(requestId, value.callId);
      if (existing) {
        if (existing.admission_json !== value.admission) fail("CONFLICT");
        // Metadata replay after pin changes or release is not new spawn permission.
        return operationView(existing);
      }
      const pin = this.#pin(requestId, this.#actionSlot(row, descriptor.provider));
      if (!this.#rehearsalRow(row) && this.#account(userId, pin.provider)?.state === "revoking") fail("CONFLICT");
      if (pin.generation !== null) this.#usable(row, descriptor, pin);
      const operationId = randomUUID();
      this.#db.query(`INSERT INTO personal_operations(operation_id,request_id,call_id,admission_json,action_id,provider,
        catalog_revision,descriptor_json,runtime_json,arguments_json,digest,binding_generation,identity_json,approval_class,
        target_summary,effect_summary,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(operationId, requestId, value.callId, value.admission, descriptor.actionId, pin.provider,
          row.catalog_revision, JSON.stringify(descriptor), row.runtime_json!, value.args, value.prepared.argumentsDigest,
          pin.generation, pin.identity_json, descriptor.approvalClass, value.prepared.targetSummary, value.prepared.effectSummary, time);
      return operationView(this.#operation(row, operationId));
    });
  }
  readOperation(userId: string, requestId: string, operationId: string): PersonalOperationView {
    return this.#decision(userId, undefined, () => operationView(this.#operation(this.#request(userId, requestId), operationId)));
  }
  /** Step 3: the operation a Runtime call id registered for this request (the parked call), or null. Read-only. */
  operationForCall(userId: string, requestId: string, callId: string): PersonalOperationView | null {
    return this.#decision(userId, undefined, () => {
      const row = this.#request(userId, requestId);
      const operation = this.#db.query<OperationRow, [string, string]>("SELECT * FROM personal_operations WHERE request_id=? AND call_id=?").get(row.request_id, callId);
      return operation === null ? null : operationView(operation);
    });
  }
  /** How many operations of this owner's request the parent has let execute (released), i.e. whether the task touched personal data. */
  countReleasedOperations(userId: string, requestId: string): number {
    return this.#decision(userId, undefined, () => {
      const row = this.#request(userId, requestId);
      return this.#db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM personal_operations WHERE request_id=? AND released_at IS NOT NULL").get(row.request_id)?.n ?? 0;
    });
  }
  authoritativeOperation(userId: string, requestId: string, operationId: string): PersonalAuthoritativeOperation {
    return this.#decision(userId, undefined, () => authoritativeOperation(this.#operation(this.#request(userId, requestId), operationId)));
  }
  /** Current principal check for BOTH reads/writes, including released metadata. Not spawn permission. */
  assertOperationActive(userId: string, requestId: string, operationId: string, assignment: PersonalRuntimeAssignment): PersonalAuthoritativeOperation {
    return this.#decision(userId, undefined, () => {
      const row = this.#request(userId, requestId); const operation = this.#operation(row, operationId);
      this.#assigned(row, assignment); this.#activeOperation(row, operation);
      return authoritativeOperation(operation);
    });
  }
  /**
   * Read-disclosure authority ONLY for released historical operations. Never release, arm, spawn,
   * retry or repin the historical row. Only this read check ignores its old process generation;
   * current task pins still need explicit same-principal revalidation after account reconnect.
   */
  authorizeOperationReplay(userId: string, requestId: string, operationId: string, handle: PersonalRuntimeClaim,
    connection: object): Readonly<PersonalAuthoritativeOperation> {
    const owner = this.#runtimeOwner(handle);
    return this.#decision(userId, undefined, () => {
      const row = this.#request(userId, requestId);
      if (owner.userId !== userId || owner.requestId !== requestId) fail("CONFLICT");
      const scope = this.#runtimeConnection(owner, connection);
      const operation = this.#operation(row, operationId);
      if (operation.released_at === null || operation.binding_generation === null) fail("CONFLICT");
      const historical = validateRuntime(JSON.parse(operation.runtime_json));
      if (historical.runtimeRunId !== scope.assignment.runtimeRunId || historical.executionRunId !== scope.assignment.executionRunId) fail("CONFLICT");
      const descriptor = this.#operationDescriptor(row, operation); const pin = this.#pin(requestId, this.#actionSlot(row, descriptor.provider));
      this.#usable(row, descriptor, pin);
      if (!samePrincipal(operation.identity_json, pin.identity_json)) fail("CONFLICT");
      return Object.freeze(authoritativeOperation(operation));
    });
  }
  #approval(row: RequestRow, approvalId: string): ApprovalRow {
    uuid(approvalId);
    const approval = this.#db.query<ApprovalRow, [string, string]>("SELECT * FROM personal_approvals WHERE request_id=? AND approval_id=?").get(row.request_id, approvalId);
    if (!approval) fail("NOT_FOUND");
    return approval;
  }
  #matchApproval(operation: OperationRow, approval: ApprovalRow, time: number): void {
    if (operation.released_at !== null || operation.approval_class !== "caller_exact"
      || approval.operation_id !== operation.operation_id || approval.operation_revision !== operation.revision
      || approval.operation_json !== operationTuple(operation) || time < approval.created_at || time >= approval.expires_at) fail("CONFLICT");
  }
  /** One unconsumed review per write; expired reviews may be replaced only before release. */
  createApproval(userId: string, requestId: string, operationId: string, assignment: PersonalRuntimeAssignment, now?: number, pendingTtlMs?: number): PersonalApprovalView {
    return this.#decision(userId, now, (time) => {
      if (pendingTtlMs !== undefined) { integer(pendingTtlMs, 1); if (pendingTtlMs > MAX_PENDING_APPROVAL_TTL) fail("INVALID_INPUT"); }
      const row = this.#request(userId, requestId); const operation = this.#operation(row, operationId);
      this.#assigned(row, assignment); this.#activeOperation(row, operation);
      if (operation.approval_class !== "caller_exact" || operation.released_at !== null) fail("CONFLICT");
      const existing = this.#db.query<ApprovalRow, [string]>("SELECT * FROM personal_approvals WHERE operation_id=?").get(operationId);
      if (existing) {
        if (existing.state === "consumed" || existing.state === "rejected" || time < existing.created_at) fail("CONFLICT");
        if (time < existing.expires_at) { this.#matchApproval(operation, existing, time); return approvalView(existing); }
        this.#changed(this.#db.query("DELETE FROM personal_approvals WHERE approval_id=? AND state NOT IN ('consumed','rejected')").run(existing.approval_id).changes);
      }
      const approvalId = randomUUID(); const expiresAt = integer(time + (pendingTtlMs ?? APPROVAL_TTL));
      this.#db.query(`INSERT INTO personal_approvals(approval_id,request_id,operation_id,operation_revision,operation_json,created_at,expires_at)
        VALUES(?,?,?,?,?,?,?)`).run(approvalId, requestId, operationId, operation.revision, operationTuple(operation), time, expiresAt);
      return approvalView(this.#approval(row, approvalId));
    });
  }
  /** Owner-private retained review metadata (including durable rejections); no current execution or approval authority implied. */
  listApprovals(userId: string, requestId: string, limit: number): PersonalApprovalView[] {
    return this.#decision(userId, undefined, () => {
      const row = this.#request(userId, requestId);
      integer(limit, 1); if (limit > 100) fail("INVALID_INPUT");
      return this.#db.query<ApprovalRow, [string, number]>(
        "SELECT * FROM personal_approvals WHERE request_id=? ORDER BY created_at DESC,approval_id ASC LIMIT ?",
      ).all(row.request_id, limit).map(approvalView);
    });
  }
  /** Browser-authenticated caller CAS, never a model confirmation flag. Clock is sampled inside lock. */
  approve(userId: string, requestId: string, approvalId: string, expectedApprovalRevision: number, now?: number, parked = false): PersonalApprovalView {
    return this.#decision(userId, now, (time) => {
      integer(expectedApprovalRevision);
      const row = this.#request(userId, requestId); this.#live(row);
      const approval = this.#approval(row, approvalId); const operation = this.#operation(row, approval.operation_id);
      this.#activeOperation(row, operation, parked); this.#matchApproval(operation, approval, time);
      if (approval.state !== "pending" || approval.revision !== expectedApprovalRevision) fail("CONFLICT");
      // A granted approval is valid for APPROVAL_TTL from the decision at most: a long-pending review (parked run) does not buy a long-lived grant.
      const grantedUntil = Math.min(approval.expires_at, integer(time + APPROVAL_TTL));
      this.#changed(this.#db.query("UPDATE personal_approvals SET state='approved',revision=?,expires_at=? WHERE approval_id=? AND revision=? AND state='pending'")
        .run(next(approval.revision), grantedUntil, approvalId, expectedApprovalRevision).changes);
      return approvalView({ ...approval, state: "approved", revision: next(approval.revision), expires_at: grantedUntil });
    });
  }
  /** Caller CAS pending -> rejected. Durable: never re-approved, replaced, or cleared by repin/revoke cleanup. */
  rejectApproval(userId: string, requestId: string, approvalId: string, expectedApprovalRevision: number, now?: number): void {
    this.#decision(userId, now, (time) => {
      integer(expectedApprovalRevision);
      const row = this.#request(userId, requestId); this.#live(row);
      const approval = this.#approval(row, approvalId); const operation = this.#operation(row, approval.operation_id);
      this.#matchApproval(operation, approval, time);
      if (approval.state !== "pending" || approval.revision !== expectedApprovalRevision) fail("CONFLICT");
      this.#changed(this.#db.query("UPDATE personal_approvals SET state='rejected',revision=? WHERE approval_id=? AND revision=? AND state='pending'")
        .run(next(approval.revision), approvalId, expectedApprovalRevision).changes);
    });
  }
  /** Owner-private state of this operation's single approval row (including rejected), or null. */
  approvalForOperation(userId: string, requestId: string, operationId: string): PersonalApprovalDecisionView | null {
    return this.#decision(userId, undefined, () => {
      const row = this.#request(userId, requestId); this.#operation(row, operationId);
      const approval = this.#db.query<ApprovalRow, [string, string]>("SELECT * FROM personal_approvals WHERE request_id=? AND operation_id=?").get(requestId, operationId);
      return approval ? { approvalId: approval.approval_id, operationRevision: approval.operation_revision, revision: approval.revision,
        state: approval.state, expiresAt: approval.expires_at } : null;
    });
  }
  /**
   * Burn one authorization fence before execution, atomically with write approval consumption.
   * A second release ALWAYS conflicts. Ledger primitive ONLY, not spawn permission. Production
   * ProcessHost must use armOperation + startClaimedProcess and never retry released operations.
   */
  releaseOperation(userId: string, requestId: string, operationId: string, assignment: PersonalRuntimeAssignment,
    expectedOperationRevision: number, approvalId: string | null, now?: number): PersonalOperationView {
    return this.#decision(userId, now, (time) => {
      integer(expectedOperationRevision);
      if (approvalId !== null) uuid(approvalId);
      const row = this.#request(userId, requestId); const operation = this.#operation(row, operationId);
      this.#assigned(row, assignment); this.#activeOperation(row, operation);
      if (operation.released_at !== null || operation.revision !== expectedOperationRevision) fail("CONFLICT");
      if (operation.approval_class === "caller_exact") {
        if (approvalId === null) fail("CONFLICT");
        const approval = this.#approval(row, approvalId); this.#matchApproval(operation, approval, time);
        if (approval.state !== "approved") fail("CONFLICT");
        this.#changed(this.#db.query("UPDATE personal_approvals SET state='consumed',revision=? WHERE approval_id=? AND revision=? AND state='approved'")
          .run(next(approval.revision), approvalId, approval.revision).changes);
      } else if (approvalId !== null) fail("CONFLICT");
      this.#changed(this.#db.query("UPDATE personal_operations SET released_at=?,revision=? WHERE operation_id=? AND revision=? AND released_at IS NULL")
        .run(time, next(operation.revision), operationId, expectedOperationRevision).changes);
      return operationView({ ...operation, released_at: time, revision: next(operation.revision) });
    });
  }
}
