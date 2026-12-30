import { normalizeRunPolicy, type InstallationRunPolicy } from "../conversations/run-policy.ts";
import { assertManagedModelSelection } from "../config/managed-model-selection.ts";
import { Database } from "bun:sqlite";
import { configureSqliteJournalMode } from "./sqlite-mode.ts";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import {
  agentCreateSchema,
  agentTeamCreateSchema,
  agentTeamSchema,
  type AgentTeam,
  type AgentTeamCreate,
  type AgentTeamCreateInput,
  channelConnectionIdentity,
  channelEventSchema,
  dreamTimeOverrideSchema,
  normalizePzoneBaseUrl,
  pzoneCursorScope,
  type AgentCreateInput,
  type AgentDefinition,
  type CardState,
  type ChannelConnection,
  type ChannelEvent,
  type CodingWorkspaceDefinition,
  type ContextManifest,
  type ConversationInstallation,
  type GroupShareMode,
  type InstallationSharedMcpServer,
  type InstallationTextGuards,
  parseTextGuards,
  type InstallationShareSource,
  type InstallationSharedKnowledge,
  type ShareConfirmation,
  type ShareLevel,
  type DiscoveredConversation,
  type MessageEffectRecord,
  type OutputDisposition,
  type OutboundMessage,
  type Provider,
  type ReactionState,
  type RuntimeOutputEvent,
  type RunReceipt,
} from "../domain.ts";
import type { CodingTaskMessageKind } from "../coding/task-model.ts";
import { AnnouncementStore } from "../announcements/store.ts";
import { WORKBENCH_PRIVATE_DDL, WorkbenchPrivateStore } from "../channels/workbench/private-store.ts";
import { ANNOUNCEMENT_INDEXES_DDL, ANNOUNCEMENT_MIGRATION_V43, ANNOUNCEMENT_MIGRATION_V50, ROBOT_TABLES_DDL } from "../announcements/schema.ts";
import { NotifyRobotStore } from "../notify/robot-store.ts";
import { TargetRegistry } from "../ops/target-registry.ts";
import { EXECUTION_TARGET_TABLES_DDL } from "../ops/target-schema.ts";
import { OpsTaskStore } from "../ops/ops-task-store.ts";
import { OPS_TASK_TABLES_DDL } from "../ops/ops-task-schema.ts";
import { TaskGrantStore, type TaskGrantAuthority } from "../ops/task-grant.ts";
import { TASK_GRANT_TABLES_DDL } from "../ops/task-grant-schema.ts";
import { RobotSubscriptionStore, ROBOT_SUBSCRIPTION_TABLES_DDL } from "../ops/robot-subscription.ts";
import { RobotOutboxStore, ROBOT_OUTBOX_TABLES_DDL } from "../ops/robot-outbox.ts";
import { KNOWLEDGE_OFFER_SCHEMA, KnowledgeOfferStore } from "../knowledge/knowledge-offer-store.ts";
import { KNOWLEDGE_SHARE_SCHEMA, KnowledgeShareStore } from "../knowledge/knowledge-share-store.ts";
import { AGENT_EXPORT_SCHEMA, AgentExportStore } from "../agents/agent-export-store.ts";
import { ACCOUNT_SCHEMA, AccountStore, upgradeAccountAccessTokensTable, upgradeAppUsersTable } from "../accounts/store.ts";
import { isBareKbId } from "../knowledge/kb-ref.ts";
import { knowledgeShareItem, parseSharedMcp, parseStringList, legacyViewOf, mcpShareItem, minShareLevel, parseShareSource, pendingShareItems, pluginShareItem, shareKnowledgeOf, shareLevelRank, shareSourceFromLegacy, type PendingShareItem } from "../share-source.ts";
import { assertConversationFacadeAgent, canFrontConversation } from "../qca/remote-agent.ts";
import {
  executionNodeCreateSchema,
  routineCreateSchema,
  workspacePoolCreateSchema,
  type AutomationJob,
  type ClaimedAutomationJob,
  type ExecutionNode,
  type ExecutionNodeCreate,
  type ResourceLease,
  type ResourcePlan,
  type Routine,
  type RoutineCreate,
  type RoutineCreateInput,
  type RoutineDelivery,
  type RoutineOwner,
  type RoutineRunGrant,
  type RoutineRequest,
  type RoutineRequestCreate,
  type WorkspacePool,
  type WorkspacePoolCreate,
} from "../automation/model.ts";

import { isInstallationWebAccess, type InstallationWebAccess } from "../web/resolve-web-access.ts";
import { nextRoutineOccurrence, normalizeRoutineSchedule, type RoutineSchedule } from "../automation/schedule.ts";

function foregroundInstallationId(scope: string): string | null {
  return /^([^:]+):foreground(?::|$)/u.exec(scope)?.[1] ?? null;
}

export const REGISTRY_SCHEMA_VERSION = 91;
const SCHEMA_VERSION = REGISTRY_SCHEMA_VERSION;
const ROUTINE_CONTROL_SCHEMA = `
CREATE TABLE IF NOT EXISTS routine_run_grants(
  client_request_id TEXT PRIMARY KEY,
  grant_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_routine_grants_created ON routine_run_grants(created_at);
CREATE TABLE IF NOT EXISTS routine_requests(
  request_id TEXT PRIMARY KEY,
  command_id TEXT NOT NULL UNIQUE,
  agent_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_display_name TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('create','update','pause','resume','delete','run_now')),
  payload_json TEXT NOT NULL,
  confirm_code TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','confirmed','cancelled','expired')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  prompted_at INTEGER,
  prompt_attempts INTEGER NOT NULL DEFAULT 0,
  next_prompt_at INTEGER NOT NULL,
  result_json TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_routine_requests_pending_code
  ON routine_requests(installation_id,sender_id,confirm_code) WHERE status='pending';
CREATE INDEX IF NOT EXISTS idx_routine_requests_prompt
  ON routine_requests(status,prompted_at,next_prompt_at,expires_at);
`;
export interface InboxRunAdmission {
  inboxId: string; installationId: string; bindingEpoch: number;
  agentId: string; agentRevision: number; sessionScopeId: string;
  runtimeSessionId: string; clientRequestId: string; frozenAt: number;
  acceptedRunId: string | null; acceptedAt: number | null;
  allowQuestionReply: boolean; legacy: boolean;
  /** L4 step 3: the forget epoch of the frozen input snapshot; null for pre-M2 callers. */
  sourceForgetEpoch: number | null;
  /**
   * M4 (plan 2.10.2 "M4 升级边界" step 4): rows frozen before the upgrade are
   * `legacy`; M4 writes `m4`. Recovery branches on this column only.
   */
  admissionFormat: "legacy" | "m4";
  /** M4 mode C: the workspace injection batch this admission refers to. */
  admissionSeq: number | null;
  /** M4 write-ahead log of the rows actually submitted; null until written. */
  submitManifest: { admission_seq: number; candidate_ids: string[] } | null;
}

/** L6: immutable per-run source epoch of a foreground Run (append-only). */
export interface RuntimeRunLineage {
  runtimeRunId: string; installationId: string; sessionScopeId: string;
  runtimeSessionId: string; sourceForgetEpoch: number; sourceKind: "foreground";
  inboxId: string | null; codingTaskId: string | null; createdAt: number;
}

export const RUN_LINEAGE_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const FORGOTTEN_PLACEHOLDER = "[已遗忘的内容已移除]";

const MEMORY_REGISTRY_SCHEMA_V47 = `
CREATE TABLE IF NOT EXISTS applied_memory_commands(
  command_id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL, result_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runtime_run_lineage(
  runtime_run_id TEXT PRIMARY KEY, installation_id TEXT NOT NULL, session_scope_id TEXT NOT NULL,
  runtime_session_id TEXT NOT NULL, source_forget_epoch INTEGER NOT NULL,
  source_kind TEXT NOT NULL CHECK(source_kind IN ('foreground')),
  inbox_id TEXT, coding_task_id TEXT, created_at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS runtime_run_lineage_append_only
  BEFORE UPDATE ON runtime_run_lineage
  BEGIN SELECT RAISE(ABORT, 'runtime_run_lineage is append-only'); END;
`;
/** Group memory M4: persistent completion markers of one-off upgrade steps. */
const MEMORY_UPGRADE_MARKERS_SCHEMA_V49 = `
CREATE TABLE IF NOT EXISTS memory_upgrade_markers(
  marker_key TEXT PRIMARY KEY, completed_at INTEGER NOT NULL
);
`;

/**
 * Group memory M6 (plan 2.10.2 M6; the plan's v49): host capability grants,
 * independent of robot_push grants. One row per (client_request_id,
 * capability), written before the run is submitted; binding_epoch and
 * source_forget_epoch are frozen from the run's admission (or the coding
 * task record) and never refreshed. A rebind revokes every open grant of
 * the installation in the same transaction that advances the epoch.
 */
const HOST_CAPABILITY_GRANTS_SCHEMA_V51 = `
CREATE TABLE IF NOT EXISTS host_capability_grants(
  client_request_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  binding_epoch INTEGER NOT NULL,
  source_forget_epoch INTEGER,
  sender_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('conversation','coding_task')),
  source_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  PRIMARY KEY(client_request_id, capability)
);
CREATE INDEX IF NOT EXISTS idx_host_capability_grants_installation ON host_capability_grants(installation_id, revoked_at);
`;

export interface HostCapabilityGrant {
  clientRequestId: string;
  capability: string;
  agentId: string;
  installationId: string;
  bindingEpoch: number;
  sourceForgetEpoch: number | null;
  senderId: string;
  source: "conversation" | "coding_task";
  sourceId: string;
  createdAt: number;
  revokedAt: number | null;
}

/** Group memory M5: installation setting `memoryPrompts`. */
export type MemoryPromptMode = "immediate" | "digest" | "off";
export const MEMORY_PROMPT_MODES: readonly MemoryPromptMode[] = ["immediate", "digest", "off"];

export const M4_PRE_SESSION_INVALIDATION_MARKER = "m4_pre_session_invalidation_v1";
const FOREGROUND_SESSION_SCOPE = /^[^:]+:foreground(?::|$)/u;

/** Group memory M3 (plan 2.10.2 M3, "管理人配置"): per-installation memory stewards. */
const MEMORY_STEWARDS_SCHEMA_V48 = `
CREATE TABLE IF NOT EXISTS installation_memory_stewards(
  installation_id TEXT NOT NULL, actor_id TEXT NOT NULL, added_by TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(installation_id, actor_id)
);
`;

export interface MemoryStewardRecord {
  installationId: string; actorId: string; addedBy: string; createdAt: number;
}

const ADMISSION_SCHEMA = `
CREATE TABLE IF NOT EXISTS inbox_run_admissions (
  inbox_id TEXT PRIMARY KEY, installation_id TEXT NOT NULL, binding_epoch INTEGER NOT NULL,
  agent_id TEXT NOT NULL, agent_revision INTEGER NOT NULL, session_scope_id TEXT NOT NULL,
  runtime_session_id TEXT NOT NULL, client_request_id TEXT NOT NULL UNIQUE,
  frozen_at INTEGER NOT NULL, accepted_run_id TEXT, accepted_at INTEGER,
  allow_question_reply INTEGER NOT NULL DEFAULT 0, legacy INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS invalidated_runtime_sessions(runtime_session_id TEXT PRIMARY KEY);`;
const SCHEMA = `
${ADMISSION_SCHEMA}

${ACCOUNT_SCHEMA}
${KNOWLEDGE_SHARE_SCHEMA}
${KNOWLEDGE_OFFER_SCHEMA}
${AGENT_EXPORT_SCHEMA}
${ROUTINE_CONTROL_SCHEMA}
CREATE TABLE IF NOT EXISTS schema_meta(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  version INTEGER NOT NULL
);
${WORKBENCH_PRIVATE_DDL}
CREATE TABLE IF NOT EXISTS agent_teams(
  team_id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  description TEXT NOT NULL DEFAULT '' CHECK(length(description) <= 2000),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  coordinator_owner_account_id TEXT NOT NULL,
  coordinator_agent_id TEXT NOT NULL,
  policy_json TEXT NOT NULL CHECK(json_valid(policy_json)),
  instructions_addendum TEXT NOT NULL DEFAULT '' CHECK(length(instructions_addendum) <= 8000),
  revision INTEGER NOT NULL CHECK(revision >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_teams_coordinator ON agent_teams(coordinator_owner_account_id,coordinator_agent_id);
CREATE TABLE IF NOT EXISTS agent_team_members(
  team_id TEXT NOT NULL REFERENCES agent_teams(team_id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK(position >= 0),
  owner_account_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK(length(role) BETWEEN 1 AND 60),
  brief TEXT NOT NULL DEFAULT '' CHECK(length(brief) <= 1000),
  when_to_call TEXT NOT NULL DEFAULT '' CHECK(length(when_to_call) <= 1000),
  expected_outputs TEXT NOT NULL DEFAULT '' CHECK(length(expected_outputs) <= 1000),
  suggested_wait_seconds INTEGER CHECK(suggested_wait_seconds IS NULL OR suggested_wait_seconds BETWEEN 1 AND 600),
  PRIMARY KEY(team_id,position),
  UNIQUE(team_id,owner_account_id,agent_id),
  UNIQUE(team_id,role)
);
CREATE INDEX IF NOT EXISTS idx_agent_team_members_agent ON agent_team_members(owner_account_id,agent_id);
CREATE TABLE IF NOT EXISTS agents(
  agent_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  pzone_access TEXT NOT NULL DEFAULT 'off' CHECK(pzone_access IN ('off','registered','public')),
  instructions TEXT NOT NULL,
  model_id TEXT NOT NULL,
  thinking_effort TEXT DEFAULT NULL,
  capability_packs TEXT NOT NULL,
  coding_execution_mode TEXT NOT NULL DEFAULT 'background',
  limits_json TEXT NOT NULL DEFAULT '{"maxConcurrentTasks":null,"maxChildAgentsPerTask":null,"maxTaskRuntimeSeconds":null,"maxChildRuntimeSeconds":null,"maxToolCallsPerTask":null}',
  knowloom_kb TEXT,
  knowloom_kbs TEXT NOT NULL DEFAULT '[]',
  dream_time TEXT,
  kind TEXT NOT NULL DEFAULT 'local',
  qca_agent_id TEXT NOT NULL DEFAULT '',
  qca_environment_id TEXT NOT NULL DEFAULT '',
  a2a_card_url TEXT NOT NULL DEFAULT '',
  a2a_auth TEXT NOT NULL DEFAULT 'none',
  a2a_skills_json TEXT NOT NULL DEFAULT '[]',
  a2a_cert_pin TEXT NOT NULL DEFAULT '',
  a2a_allow_private INTEGER NOT NULL DEFAULT 0 CHECK(a2a_allow_private IN (0,1)),
  a2a_peer_public_key TEXT NOT NULL DEFAULT '',
  a2a_relay_url TEXT NOT NULL DEFAULT '',
  a2a_relay_cert_pin TEXT NOT NULL DEFAULT '',
  a2a_published INTEGER NOT NULL DEFAULT 0 CHECK(a2a_published IN (0,1)),
  disclose_knowledge_sources INTEGER NOT NULL DEFAULT 0,
  disclose_code_paths INTEGER NOT NULL DEFAULT 0,
  skills_json TEXT NOT NULL DEFAULT '[]',
  workspace_directories_json TEXT NOT NULL DEFAULT '[]',
  mcp_servers_json TEXT NOT NULL DEFAULT '[]',
  continuous_task_enabled INTEGER NOT NULL DEFAULT 0 CHECK(continuous_task_enabled IN (0,1)),
  read_only INTEGER NOT NULL DEFAULT 0 CHECK(read_only IN (0,1)),
  enabled INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_revisions(
  agent_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  display_name TEXT NOT NULL,
  pzone_access TEXT NOT NULL DEFAULT 'off' CHECK(pzone_access IN ('off','registered','public')),
  instructions TEXT NOT NULL,
  model_id TEXT NOT NULL,
  thinking_effort TEXT DEFAULT NULL,
  capability_packs TEXT NOT NULL,
  coding_execution_mode TEXT NOT NULL DEFAULT 'background',
  limits_json TEXT NOT NULL,
  knowloom_kb TEXT,
  knowloom_kbs TEXT NOT NULL DEFAULT '[]',
  dream_time TEXT,
  kind TEXT NOT NULL DEFAULT 'local',
  qca_agent_id TEXT NOT NULL DEFAULT '',
  qca_environment_id TEXT NOT NULL DEFAULT '',
  a2a_card_url TEXT NOT NULL DEFAULT '',
  a2a_auth TEXT NOT NULL DEFAULT 'none',
  a2a_skills_json TEXT NOT NULL DEFAULT '[]',
  a2a_cert_pin TEXT NOT NULL DEFAULT '',
  a2a_allow_private INTEGER NOT NULL DEFAULT 0 CHECK(a2a_allow_private IN (0,1)),
  a2a_peer_public_key TEXT NOT NULL DEFAULT '',
  a2a_relay_url TEXT NOT NULL DEFAULT '',
  a2a_relay_cert_pin TEXT NOT NULL DEFAULT '',
  a2a_published INTEGER NOT NULL DEFAULT 0 CHECK(a2a_published IN (0,1)),
  disclose_knowledge_sources INTEGER NOT NULL DEFAULT 0,
  disclose_code_paths INTEGER NOT NULL DEFAULT 0,
  skills_json TEXT NOT NULL DEFAULT '[]',
  workspace_directories_json TEXT NOT NULL DEFAULT '[]',
  mcp_servers_json TEXT NOT NULL DEFAULT '[]',
  continuous_task_enabled INTEGER NOT NULL DEFAULT 0 CHECK(continuous_task_enabled IN (0,1)),
  read_only INTEGER NOT NULL DEFAULT 0 CHECK(read_only IN (0,1)),
  enabled INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(agent_id, revision)
);
CREATE TABLE IF NOT EXISTS coding_workspaces(
  coding_workspace_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  root_path TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS execution_nodes(
  node_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  labels_json TEXT NOT NULL,
  max_concurrent_runs INTEGER NOT NULL,
  is_local INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  last_heartbeat_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_execution_nodes_one_local
  ON execution_nodes(is_local) WHERE is_local=1;
CREATE TABLE IF NOT EXISTS workspace_pools(
  workspace_pool_id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  root_path TEXT NOT NULL UNIQUE,
  labels_json TEXT NOT NULL,
  max_concurrent_leases INTEGER NOT NULL,
  enabled INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workspace_pools_node
  ON workspace_pools(node_id,enabled,created_at,workspace_pool_id);
CREATE TABLE IF NOT EXISTS routines(
  routine_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  message TEXT NOT NULL,
  every_seconds INTEGER NOT NULL,
  workspace_pool_id TEXT,
  enabled INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  next_run_at INTEGER NOT NULL,
  last_enqueued_at INTEGER,
  schedule_json TEXT,
  owner_json TEXT NOT NULL DEFAULT '{"kind":"operator"}',
  delivery_json TEXT NOT NULL DEFAULT '{"kind":"none"}',
  workspace_write INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_routines_due
  ON routines(enabled,next_run_at,created_at,routine_id);
CREATE TABLE IF NOT EXISTS automation_jobs(
  job_id TEXT PRIMARY KEY,
  routine_id TEXT NOT NULL,
  routine_revision INTEGER NOT NULL,
  agent_id TEXT NOT NULL,
  agent_revision INTEGER NOT NULL,
  message TEXT NOT NULL,
  requested_workspace_pool_id TEXT,
  delivery_json TEXT NOT NULL DEFAULT '{"kind":"none"}',
  delivery_announcement_id TEXT NOT NULL DEFAULT '',
  delivery_error TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK(status IN (
    'queued','running','completed','failed','cancelled'
  )),
  revision INTEGER NOT NULL DEFAULT 1,
  attempt_count INTEGER NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER,
  scheduled_for INTEGER NOT NULL,
  available_at INTEGER NOT NULL,
  result_text TEXT NOT NULL DEFAULT '',
  error_text TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE(routine_id,scheduled_for)
);
CREATE INDEX IF NOT EXISTS idx_automation_jobs_claim
  ON automation_jobs(status,available_at,lease_until,created_at,job_id);
CREATE TABLE IF NOT EXISTS resource_leases(
  lease_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  workspace_pool_id TEXT NOT NULL,
  allocation_id TEXT NOT NULL UNIQUE,
  allocation_path TEXT NOT NULL UNIQUE,
  lease_owner TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('active','released','expired')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_resource_leases_active
  ON resource_leases(node_id,workspace_pool_id,state,lease_until);
CREATE TABLE IF NOT EXISTS connections(
  connection_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK(provider IN ('dingtalk','feishu','workbench','pzone','chat')),
  display_name TEXT NOT NULL,
  client_id TEXT NOT NULL,
  robot_code TEXT NOT NULL,
  secret_ref TEXT NOT NULL,
  secret_generation INTEGER NOT NULL,
  enabled INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  health TEXT NOT NULL DEFAULT 'stopped',
  health_detail TEXT NOT NULL DEFAULT '',
  default_agent_id TEXT,
  streaming_card_template_id TEXT,
  coding_card_template_id TEXT,
  streaming_card_content_key TEXT NOT NULL DEFAULT 'content',
  reaction_emotion_id TEXT,
  reaction_background_id TEXT,
  reaction_emoji TEXT,
  health_checked_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_cursors(
  connection_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  value INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(connection_id,scope)
);
CREATE TABLE IF NOT EXISTS discovered_conversations(
  provider TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  conversation_kind TEXT NOT NULL,
  display_name TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  setup_hint_at INTEGER,
  PRIMARY KEY(provider, connection_id, conversation_id)
);
-- Historical workspace ownership is retained when an installation switches Agents.
-- These bindings support immutable replay/history lookup, never current execution authorization.
CREATE TABLE IF NOT EXISTS installation_workspace_history(
  installation_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  through_binding_epoch INTEGER NOT NULL,
  PRIMARY KEY(installation_id,workspace_id)
);
CREATE TABLE IF NOT EXISTS installations(
  installation_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active',
  agent_revision_policy TEXT NOT NULL DEFAULT 'follow_latest',
  pinned_agent_revision INTEGER,
  coding_workspace_id TEXT,
  knowloom_kb TEXT,
  reply_mode TEXT NOT NULL DEFAULT 'mention_only',
  task_mode TEXT NOT NULL DEFAULT 'conversation',
  text_guards TEXT NOT NULL DEFAULT '{}',
  web_access_enabled INTEGER NOT NULL DEFAULT 0,
  web_access TEXT NOT NULL DEFAULT 'inherit',
  run_policy_json TEXT NOT NULL DEFAULT '{"extraPrompt":"","skillMode":"inherit","skills":[]}',
  shared_mcp_json TEXT NOT NULL DEFAULT '[]',
  group_share_mode TEXT NOT NULL DEFAULT 'none',
  share_source_account_id TEXT,
  shared_plugin_ids_json TEXT NOT NULL DEFAULT '[]',
  share_source_json TEXT,
  dream_time_override TEXT,
  enabled INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(provider, connection_id, conversation_id)
);
CREATE TABLE IF NOT EXISTS installation_repository_bindings(
  binding_id TEXT PRIMARY KEY,
  installation_id TEXT NOT NULL REFERENCES installations(installation_id),
  coding_workspace_id TEXT NOT NULL REFERENCES coding_workspaces(coding_workspace_id),
  ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
  revision INTEGER NOT NULL CHECK(revision > 0),
  access_mode TEXT NOT NULL CHECK(access_mode IN ('read_only','controlled_write')),
  is_default INTEGER NOT NULL CHECK(is_default IN (0,1)),
  UNIQUE(installation_id,coding_workspace_id),
  UNIQUE(installation_id,ordinal)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_installation_repository_default
  ON installation_repository_bindings(installation_id) WHERE is_default=1;
CREATE TABLE IF NOT EXISTS coding_repository_integration_leases(
  repository_identity TEXT PRIMARY KEY,
  lease_owner TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS inbox(
  inbox_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  transport_event_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  event_json TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until INTEGER,
  available_at INTEGER NOT NULL,
  last_error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(provider, connection_id, transport_event_id)
);
CREATE TABLE IF NOT EXISTS runtime_sessions(
  session_scope_id TEXT PRIMARY KEY,
  created_instruction_revision INTEGER NOT NULL,
  repository_id TEXT NOT NULL,
  runtime_session_id TEXT NOT NULL,
  requested_capabilities_digest TEXT NOT NULL,
  repository_root_digest TEXT NOT NULL,
  generation INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_skill_operations(
  subject_id TEXT NOT NULL,
  subject_revision INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('info','list','install','enable')),
  request_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('prepared','completed','failed')),
  prepared_json TEXT NOT NULL,
  result_json TEXT NOT NULL DEFAULT '',
  error_text TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(subject_id,run_id,call_id)
);
CREATE TABLE IF NOT EXISTS runs(
  inbox_id TEXT PRIMARY KEY,
  installation_id TEXT NOT NULL,
  runtime_session_id TEXT NOT NULL,
  runtime_run_id TEXT NOT NULL,
  client_request_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  result_text TEXT NOT NULL DEFAULT '',
  error_text TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS outbound(
  outbound_id TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL UNIQUE,
  connection_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  inbound_transport_event_id TEXT NOT NULL,
  body_json TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until INTEGER,
  available_at INTEGER NOT NULL,
  provider_receipt TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS message_effects(
  inbox_id TEXT PRIMARY KEY,
  reaction_state TEXT NOT NULL DEFAULT 'not_requested',
  reaction_receipt TEXT NOT NULL DEFAULT '',
  runtime_cursor INTEGER NOT NULL DEFAULT 0,
  output_id TEXT NOT NULL DEFAULT '',
  output_disposition TEXT NOT NULL DEFAULT 'none',
  out_track_id TEXT NOT NULL UNIQUE,
  card_state TEXT NOT NULL DEFAULT 'not_created',
  provider_sequence INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL DEFAULT '',
  content_digest TEXT NOT NULL,
  allowed_path_literals_json TEXT,
  last_error TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(inbox_id) REFERENCES inbox(inbox_id)
);
CREATE TABLE IF NOT EXISTS coding_task_schedule(
  task_id TEXT PRIMARY KEY,
  installation_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN (
    'queued','running','retry','cancel_requested','waiting',
    'completed','failed','cancelled'
  )),
  attempt_count INTEGER NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER,
  available_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coding_task_schedule_claim
  ON coding_task_schedule(status,available_at,lease_until,created_at,task_id);
CREATE TABLE IF NOT EXISTS coding_integration_leases(
  installation_id TEXT PRIMARY KEY,
  lease_owner TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS coding_notification_schedule(
  task_id TEXT PRIMARY KEY,
  installation_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN (
    'pending','processing','retry','completed','failed'
  )),
  attempt_count INTEGER NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER,
  available_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coding_notification_schedule_claim
  ON coding_notification_schedule(
    status,available_at,lease_until,created_at,task_id
  );
CREATE TABLE IF NOT EXISTS coding_task_message_schedule(
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN(
    'acceptance','completion_group','completion_direct'
  )),
  installation_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN(
    'pending','processing','retry','completed','failed','blocked'
  )),
  attempt_count INTEGER NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER,
  available_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(task_id,kind)
);
CREATE TABLE IF NOT EXISTS coding_attempt_schedule(
  attempt_id TEXT PRIMARY KEY,
  installation_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN (
    'queued','running','retry','cancel_requested','waiting_user',
    'completed','failed','cancelled'
  )),
  attempt_count INTEGER NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER,
  available_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coding_attempt_schedule_claim
  ON coding_attempt_schedule(
    status,available_at,lease_until,created_at,attempt_id
  );
CREATE TABLE IF NOT EXISTS coding_delivery_schedule(
  delivery_id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  response_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK(status IN (
    'pending','processing','retry','completed','dead_letter'
  )),
  attempt_count INTEGER NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER,
  available_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coding_delivery_schedule_claim
  ON coding_delivery_schedule(
    status,available_at,lease_until,created_at,delivery_id
  );
CREATE TABLE IF NOT EXISTS agent_announcement_events(
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  command_id TEXT NOT NULL UNIQUE,
  announcement_id TEXT NOT NULL,
  target_id TEXT,
  event_type TEXT NOT NULL CHECK(event_type IN(
    'draft_created','draft_edited','confirmed','target_claimed',
    'target_retry_scheduled','target_delivered','target_memory_retained',
    'target_dead_lettered',
    'target_retry_requested'
  )),
  payload_json TEXT NOT NULL,
  occurred_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_announcement_events_stream
  ON agent_announcement_events(announcement_id,sequence);
CREATE TABLE IF NOT EXISTS agent_announcements(
  announcement_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  agent_revision INTEGER NOT NULL,
  agent_display_name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN(
    'draft','queued','delivering','completed','partial','failed'
  )),
  revision INTEGER NOT NULL,
  target_count INTEGER NOT NULL,
  delivered_count INTEGER NOT NULL,
  failed_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_announcement_delivery_schedule(
  announcement_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  installation_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('dingtalk','feishu','workbench','pzone','chat')),
  connection_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  conversation_kind TEXT NOT NULL CHECK(conversation_kind IN ('group','direct')),
  sender_id TEXT NOT NULL,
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
  UNIQUE(announcement_id,installation_id)
);
CREATE INDEX IF NOT EXISTS idx_agent_announcement_delivery_claim
  ON agent_announcement_delivery_schedule(
    status,available_at,lease_until,created_at,announcement_id,ordinal
  );
${ROBOT_TABLES_DDL}
${EXECUTION_TARGET_TABLES_DDL}
${OPS_TASK_TABLES_DDL}
${TASK_GRANT_TABLES_DDL}
${ROBOT_SUBSCRIPTION_TABLES_DDL}
${ROBOT_OUTBOX_TABLES_DDL}
CREATE TABLE IF NOT EXISTS audit(
  audit_id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_entity_action
  ON audit(entity_type, entity_id, action, created_at);
`;

const MCP_AUDIT_DDL = `
CREATE TABLE IF NOT EXISTS mcp_audit(
  audit_id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  correlation_id TEXT,
  run_ref TEXT NOT NULL,
  server_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  tier TEXT NOT NULL,
  level TEXT NOT NULL,
  outcome TEXT NOT NULL,
  installation_id TEXT,
  sender_id TEXT,
  principal_account_id TEXT,
  requester_subject_id TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_mcp_audit_correlation ON mcp_audit(correlation_id, at);
CREATE INDEX IF NOT EXISTS idx_mcp_audit_installation ON mcp_audit(installation_id, at);
`;

/** R6-3: every delegated shared-plugin call (read via the sharer, or a sharer-confirmed write), one row per decision. */
const PLUGIN_AUDIT_DDL = `
CREATE TABLE IF NOT EXISTS plugin_audit(
  audit_id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  correlation_id TEXT,
  run_ref TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  level TEXT NOT NULL,
  outcome TEXT NOT NULL,
  principal_account_id TEXT,
  requester_subject_id TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_plugin_audit_correlation ON plugin_audit(correlation_id, at);
CREATE INDEX IF NOT EXISTS idx_plugin_audit_installation ON plugin_audit(installation_id, at);
`;

/** Per-Run context manifest (digests and sizes only, never block bodies). */
const RUN_CONTEXT_MANIFEST_DDL = `
CREATE TABLE IF NOT EXISTS run_context_manifests(
  inbox_id TEXT PRIMARY KEY,
  installation_id TEXT,
  runtime_session_id TEXT,
  runtime_run_id TEXT,
  manifest_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

/** Which sender a suspended Runtime question belongs to (binds Run + question + asker). */
const PENDING_QUESTION_BINDING_DDL = `
CREATE TABLE IF NOT EXISTS pending_question_bindings(
  runtime_run_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  runtime_session_id TEXT NOT NULL,
  inbox_id TEXT NOT NULL,
  asker_subject_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  settled_at INTEGER,
  PRIMARY KEY(runtime_run_id, question_id)
);
CREATE INDEX IF NOT EXISTS idx_pending_question_bindings_session ON pending_question_bindings(runtime_session_id);
`;

const GROUP_SHARING_ACTION = "installation.group_sharing";
const SHARED_MCP_WRITE_ACTION = "installation.shared_mcp.write";

export interface SharedMcpWriteDetail {
  outcome: string;
  senderId?: string | undefined;
  serverId: string;
  tool: string;
  inboxId?: string | undefined;
  argsSummary?: string | undefined;
  /** Risk level of the tool; rows from before levels existed have none (they were all write). */
  level?: "write" | "high" | undefined;
  /** Confirmation id of the held call (never the confirmation code) and a short digest of the code issued or typed. */
  approvalId?: string | undefined;
  codeDigest?: string | undefined;
}

/** Who made a configuration change: the operator token, a signed-in account, the host itself, or a source account withdrawing its share. */
/** Options of the single shareSource writer. */
export interface ShareSourceWriteOptions {
  actor?: AuditActor | undefined;
  acknowledged?: readonly string[] | undefined;
  /** The account id that counts as the platform owner: the operator may confirm shared writes of its identity. */
  platformOwnerAccountId?: string | undefined;
  /** Also write the legacy `installation.group_sharing` / `installation.shared_mcp` audit rows (the Console audit view reads them). */
  legacyAudit?: boolean | undefined;
}

export class ShareItemError extends Error {
  constructor(readonly code: "not_found" | "not_pending", readonly item?: string) {
    super(code === "not_found" ? "share not found" : `share item is not pending: ${item ?? ""}`);
    this.name = "ShareItemError";
  }
}

export interface AuditActor { kind: "operator" | "account" | "system" | "source_withdrawn"; id?: string | undefined }

/** One persisted MCP tool-call decision (`mcp_audit`): every outcome of every tier, written by the mount's audit sink. */
export interface McpAuditInput {
  correlationId?: string | undefined;
  runRef: string;
  serverId: string;
  tool: string;
  tier: string;
  level: string;
  outcome: string;
  installationId?: string | undefined;
  senderId?: string | undefined;
  principalAccountId?: string | undefined;
  requesterSubjectId?: string | undefined;
  detail?: Record<string, unknown> | undefined;
}
export type McpAuditRecord = McpAuditInput & { auditId: string; at: number };

/** One persisted delegated shared-plugin call decision (`plugin_audit`). `principalAccountId` is the sharer, `requesterSubjectId` the member. */
export interface PluginAuditInput {
  correlationId?: string | undefined;
  runRef: string;
  installationId: string;
  pluginId: string;
  actionId: string;
  level: string;
  outcome: string;
  principalAccountId?: string | undefined;
  requesterSubjectId?: string | undefined;
  detail?: Record<string, unknown> | undefined;
}
export type PluginAuditRecord = PluginAuditInput & { auditId: string; at: number };
export type SharedMcpWriteRecord = SharedMcpWriteDetail & { auditId: string; createdAt: number };

const COUNTABLE_TABLES = new Set([
  "agents",
  "agent_revisions",
  "coding_workspaces",
  "installation_repository_bindings",
  "coding_repository_integration_leases",
  "execution_nodes",
  "workspace_pools",
  "routines",
  "automation_jobs",
  "resource_leases",
  "connections",
  "discovered_conversations",
  "installations",
  "inbox",
  "runtime_sessions",
  "agent_skill_operations",
  "runs",
  "outbound",
  "message_effects",
  "coding_task_schedule",
  "coding_integration_leases",
  "coding_notification_schedule",
  "coding_task_message_schedule",
  "coding_attempt_schedule",
  "coding_delivery_schedule",
  "agent_announcement_events",
  "agent_announcements",
  "agent_announcement_delivery_schedule",
  "audit",
] as const);

export type CountableTable = (typeof COUNTABLE_TABLES extends Set<infer T> ? T : never);

export class RevisionConflictError extends Error {}
interface TeamRow { team_id: string; name: string; description: string; enabled: number; coordinator_owner_account_id: string; coordinator_agent_id: string; policy_json: string; instructions_addendum: string; revision: number; created_at: number; updated_at: number }
interface TeamMemberRow { owner_account_id: string; agent_id: string; role: string; brief: string; when_to_call: string; expected_outputs: string; suggested_wait_seconds: number | null }
export class PersistenceConflictError extends Error {}

export interface InstallationBindingOptions {
  agentRevisionPolicy?: ConversationInstallation["agentRevisionPolicy"];
  pinnedAgentRevision?: number | null;
  dreamTimeOverride?: string | null;
}

/** Fencing token of one claim: the claiming owner and the attempt_count that claim produced. */
export interface RowLease {
  owner: string;
  attempt: number;
}
export type InboxLease = RowLease;

export interface InboxRecord {
  inboxId: string;
  event: ChannelEvent;
  status: "pending" | "retry" | "processing" | "completed" | "dead";
  attemptCount: number;
  leaseOwner: string | null;
  leaseUntil: number | null;
  availableAt: number;
  lastError: string;
}

export interface RuntimeSessionRecord {
  boundEpoch: number | null;
  invalidatedAt: number | null;
  /**
   * M4: `legacy` rows predate injection tracking and are never reusable;
   * every session M4 code creates or replaces is `precise`. Only meaningful
   * for foreground scopes. Omitted on write means `precise`.
   */
  trackingMode?: "legacy" | "precise";
  /** L3: forget epoch of the input the session was created for; absent means 0 (history). */
  createdForgetEpoch?: number | null;
  sessionScopeId: string;
  createdInstructionRevision: number;
  repositoryId: string;
  runtimeSessionId: string;
  requestedCapabilitiesDigest: string;
  repositoryRootDigest: string;
  generation: number;
  /** `max_parallel_runs` the Runtime session was created with; absent means the serial default. */
  maxParallelRuns?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface AgentSkillOperationRecord {
  subjectId: string;
  subjectRevision: number;
  sessionId: string;
  runId: string;
  callId: string;
  operation: "info" | "list" | "install" | "enable";
  requestDigest: string;
  status: "prepared" | "completed" | "failed";
  prepared: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string;
  createdAt: number;
  updatedAt: number;
}

export interface OutboundCreate {
  /**
   * The queue key (UNIQUE). A host message about an earlier inbox (the M5
   * 👎 reply) uses its own key and names that inbox in replyToInboxId.
   */
  inboxId: string;
  /** Conversation facts (kind, sender) come from this inbox instead of inboxId. */
  replyToInboxId?: string;
  connectionId: string;
  conversationId: string;
  inboundTransportEventId: string;
  body: OutboundMessage;
  availableAt: number;
}

export interface CodingTaskScheduleRecord {
  taskId: string;
  installationId: string;
  status:
    | "queued"
    | "running"
    | "retry"
    | "cancel_requested"
    | "waiting"
    | "completed"
    | "failed"
    | "cancelled";
  attemptCount: number;
  leaseOwner: string | null;
  leaseUntil: number | null;
  availableAt: number;
  createdAt: number;
  updatedAt: number;
}

export type CodingTaskScheduleAdmission =
  | { disposition: "background_queued"; schedule: CodingTaskScheduleRecord }
  | { disposition: "foreground_owned"; schedule: CodingTaskScheduleRecord }
  | { disposition: "foreground_deferred"; schedule: CodingTaskScheduleRecord }
  | { disposition: "existing"; schedule: CodingTaskScheduleRecord };

export interface CodingIntegrationLeaseRecord {
  installationId: string;
  leaseOwner: string;
  leaseUntil: number;
  updatedAt: number;
}

export interface CodingRepositoryLeaseRecord {
  repositoryIdentity: string;
  leaseOwner: string;
  leaseUntil: number;
  updatedAt: number;
}

export interface CodingRepositoryLeaseRequest {
  repositoryIdentities: readonly string[];
  owner: string;
  now: number;
  leaseMs: number;
}

export interface CodingNotificationScheduleRecord {
  taskId: string;
  installationId: string;
  status: "pending" | "processing" | "retry" | "completed" | "failed";
  attemptCount: number;
  leaseOwner: string | null;
  leaseUntil: number | null;
  availableAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface CodingTaskMessageScheduleRecord {
  taskId: string;
  kind: CodingTaskMessageKind;
  installationId: string;
  status: "pending" | "processing" | "retry" | "completed" | "failed" | "blocked";
  attemptCount: number;
  leaseOwner: string | null;
  leaseUntil: number | null;
  availableAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface CodingAttemptScheduleRecord {
  attemptId: string;
  installationId: string;
  status:
    | "queued"
    | "running"
    | "retry"
    | "cancel_requested"
    | "waiting_user"
    | "completed"
    | "failed"
    | "cancelled";
  attemptCount: number;
  leaseOwner: string | null;
  leaseUntil: number | null;
  availableAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface CodingDeliveryScheduleRecord {
  deliveryId: string;
  attemptId: string;
  installationId: string;
  responseId: string;
  status: "pending" | "processing" | "retry" | "completed" | "dead_letter";
  attemptCount: number;
  leaseOwner: string | null;
  leaseUntil: number | null;
  availableAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface OutboundRecord extends OutboundCreate {
  outboundId: string;
  status: "pending" | "retry" | "processing" | "completed" | "dead";
  attemptCount: number;
  leaseOwner: string | null;
  leaseUntil: number | null;
  providerReceipt: string;
  lastError: string;
  /** How many times a claim took over a `processing` row whose lease had expired, i.e. the earlier send's outcome was unknown. */
  resentAfterUnknown: number;
}

interface AgentRow {
  agent_id: string;
  /** M5; absent on rows read before the v50 step runs. */
  memory_model_id?: string | null;
  backup_model_id?: string | null;
  pzone_access: AgentDefinition["pzoneAccess"];
  display_name: string;
  service_profile_json?: string;
  workspace_directories_json?: string;
  mcp_servers_json?: string;
  continuous_task_enabled?: number;
  read_only?: number;
  instructions: string;
  model_id: string;
  thinking_effort: AgentDefinition["thinkingEffort"];
  capability_packs: string;
  coding_execution_mode: "background" | "foreground";
  limits_json: string;
  knowloom_kb: string | null;
  knowloom_kbs: string | null;
  dream_time: string | null;
  kind: string;
  qca_agent_id: string;
  qca_environment_id: string;
  a2a_card_url?: string;
  a2a_auth?: string;
  a2a_skills_json?: string;
  a2a_cert_pin?: string;
  a2a_allow_private?: number;
  a2a_peer_public_key?: string;
  a2a_relay_url?: string;
  a2a_relay_cert_pin?: string;
  a2a_published?: number;
  disclose_knowledge_sources: number;
  disclose_code_paths: number;
  skills_json: string;
  enabled: number;
  revision: number;
}

interface CodingWorkspaceRow {
  coding_workspace_id: string;
  display_name: string;
  root_path: string;
  enabled: number;
  revision: number;
}

interface ExecutionNodeRow {
  node_id: string;
  display_name: string;
  labels_json: string;
  max_concurrent_runs: number;
  is_local: number;
  enabled: number;
  revision: number;
  last_heartbeat_at: number;
}

interface WorkspacePoolRow {
  workspace_pool_id: string;
  node_id: string;
  display_name: string;
  root_path: string;
  labels_json: string;
  max_concurrent_leases: number;
  enabled: number;
  revision: number;
}

interface RoutineRow {
  routine_id: string;
  display_name: string;
  agent_id: string;
  message: string;
  every_seconds: number;
  workspace_pool_id: string | null;
  enabled: number;
  revision: number;
  next_run_at: number;
  last_enqueued_at: number | null;
  schedule_json: string | null;
  owner_json: string;
  delivery_json: string;
  workspace_write?: number;
  deleted_at: number | null;
  message_truncated?: number;
}

interface RoutineRequestRow {
  request_id: string;
  command_id: string;
  agent_id: string;
  installation_id: string;
  sender_id: string;
  sender_display_name: string;
  operation: RoutineRequest["operation"];
  payload_json: string;
  confirm_code: string;
  status: RoutineRequest["status"];
  created_at: number;
  expires_at: number;
  prompted_at: number | null;
  prompt_attempts: number;
  next_prompt_at: number;
  result_json: string | null;
}

interface AutomationJobRow {
  job_id: string;
  routine_id: string;
  routine_revision: number;
  agent_id: string;
  agent_revision: number;
  message: string;
  requested_workspace_pool_id: string | null;
  delivery_json: string;
  delivery_announcement_id: string;
  delivery_error: string;
  message_truncated?: number;
  error_text_truncated?: number;
  status: AutomationJob["status"];
  revision: number;
  attempt_count: number;
  lease_owner: string | null;
  lease_until: number | null;
  scheduled_for: number;
  available_at: number;
  result_text: string;
  error_text: string;
  created_at: number;
  started_at: number | null;
  completed_at: number | null;
  updated_at: number;
}

interface ResourceLeaseRow {
  lease_id: string;
  job_id: string;
  node_id: string;
  workspace_pool_id: string;
  allocation_id: string;
  allocation_path: string;
  lease_owner: string;
  lease_until: number;
  state: ResourceLease["state"];
  created_at: number;
  updated_at: number;
}

interface ConnectionRow {
  connection_id: string;
  provider: string;
  display_name: string;
  client_id: string;
  robot_code: string;
  secret_ref: string;
  secret_generation: number;
  enabled: number;
  revision: number;
  health: string;
  health_detail: string;
  default_agent_id: string | null;
  health_checked_at: number;
  streaming_card_template_id: string | null;
  coding_card_template_id: string | null;
  streaming_card_content_key: string;
  reaction_emotion_id: string | null;
  reaction_background_id: string | null;
  reaction_emoji: string | null;
}

interface DiscoveryRow {
  provider: string;
  connection_id: string;
  conversation_id: string;
  conversation_kind: string;
  display_name: string;
  first_seen_at: number;
  last_seen_at: number;
  setup_hint_at: number | null;
}

interface InstallationRow {
  binding_epoch: number;
  installation_id: string;
  workspace_id: string;
  provider: string;
  connection_id: string;
  conversation_id: string;
  agent_id: string;
  state: string;
  agent_revision_policy: string;
  pinned_agent_revision: number | null;
  coding_workspace_id: string | null;
  reply_mode: string;
  task_mode: string;
  text_guards?: string | null;
  web_access_enabled: number;
  web_access: string | null;
  run_policy_json: string;
  shared_mcp_json: string;
  group_share_mode: string;
  share_source_account_id: string | null;
  shared_plugin_ids_json: string;
  share_source_json: string | null;
  dream_time_override: string | null;
  enabled: number;
  revision: number;
}

interface InboxRow {
  inbox_id: string;
  event_json: string;
  status: InboxRecord["status"];
  attempt_count: number;
  lease_owner: string | null;
  lease_until: number | null;
  available_at: number;
  last_error: string;
}

interface RuntimeSessionRow {
  max_parallel_runs?: number | null;
  created_forget_epoch?: number | null;
  tracking_mode?: "legacy" | "precise";
  bound_epoch: number | null;
  invalidated_at: number | null;
  session_scope_id: string;
  created_instruction_revision: number;
  repository_id: string;
  runtime_session_id: string;
  requested_capabilities_digest: string;
  repository_root_digest: string;
  generation: number;
  created_at: number;
  updated_at: number;
}

interface AgentSkillOperationRow {
  subject_id: string;
  subject_revision: number;
  session_id: string;
  run_id: string;
  call_id: string;
  operation: AgentSkillOperationRecord["operation"];
  request_digest: string;
  status: AgentSkillOperationRecord["status"];
  prepared_json: string;
  result_json: string;
  error_text: string;
  created_at: number;
  updated_at: number;
}

interface RunRow {
  inbox_id: string;
  installation_id: string;
  runtime_session_id: string;
  runtime_run_id: string;
  status: RunReceipt["status"];
  result_text: string;
  error_text: string;
}

interface CodingTaskScheduleRow {
  task_id: string;
  installation_id: string;
  status: CodingTaskScheduleRecord["status"];
  attempt_count: number;
  lease_owner: string | null;
  lease_until: number | null;
  available_at: number;
  created_at: number;
  updated_at: number;
}

interface CodingNotificationScheduleRow {
  task_id: string;
  installation_id: string;
  status: CodingNotificationScheduleRecord["status"];
  attempt_count: number;
  lease_owner: string | null;
  lease_until: number | null;
  available_at: number;
  created_at: number;
  updated_at: number;
}

interface CodingTaskMessageScheduleRow {
  task_id: string;
  kind: CodingTaskMessageKind;
  installation_id: string;
  status: CodingTaskMessageScheduleRecord["status"];
  attempt_count: number;
  lease_owner: string | null;
  lease_until: number | null;
  available_at: number;
  created_at: number;
  updated_at: number;
}

const CODING_ATTEMPT_CLAIMABLE = `(
  (status IN ('queued','retry') AND available_at<=? AND lease_until IS NULL)
  OR (status='running' AND lease_until<?)
  OR (status='cancel_requested' AND available_at<=?
      AND (lease_until IS NULL OR lease_until<?))
)`;

const CLAIM_CODING_ATTEMPT = `UPDATE coding_attempt_schedule
  SET status=CASE WHEN status='cancel_requested' THEN 'cancel_requested' ELSE 'running' END,
      attempt_count=attempt_count+1,lease_owner=?,lease_until=?,updated_at=?
  WHERE attempt_id=?`;

interface CodingAttemptScheduleRow {
  attempt_id: string;
  installation_id: string;
  status: CodingAttemptScheduleRecord["status"];
  attempt_count: number;
  lease_owner: string | null;
  lease_until: number | null;
  available_at: number;
  created_at: number;
  updated_at: number;
}

interface CodingDeliveryScheduleRow {
  delivery_id: string;
  attempt_id: string;
  installation_id: string;
  response_id: string;
  status: CodingDeliveryScheduleRecord["status"];
  attempt_count: number;
  last_recovery_sequence: number;
  lease_owner: string | null;
  lease_until: number | null;
  available_at: number;
  created_at: number;
  updated_at: number;
}

interface OutboundRow {
  outbound_id: string;
  inbox_id: string;
  reply_inbox_id?: string | null;
  connection_id: string;
  conversation_id: string;
  inbound_transport_event_id: string;
  body_json: string;
  status: OutboundRecord["status"];
  attempt_count: number;
  lease_owner: string | null;
  lease_until: number | null;
  available_at: number;
  provider_receipt: string;
  last_error: string;
  resent_after_unknown?: number | null;
}

interface MessageEffectRow {
  inbox_id: string;
  reaction_state: ReactionState;
  reaction_receipt: string;
  runtime_cursor: number;
  output_id: string;
  output_disposition: OutputDisposition;
  out_track_id: string;
  card_state: CardState;
  provider_sequence: number;
  content: string;
  content_digest: string;
  allowed_path_literals_json: string | null;
  last_error: string;
}

function nextKnowloomKbs(
  current: readonly string[],
  patch: Partial<AgentCreateInput>,
): string[] {
  if (patch.knowloomKbs !== undefined) return [...patch.knowloomKbs];
  if (patch.knowloomKb !== undefined) {
    const single = patch.knowloomKb?.trim() || "";
    return single === "" ? [] : [single];
  }
  return [...current];
}

function parsePersistedKnowloomKbs(
  rawJson: string | null | undefined,
  legacy: string | null | undefined,
): string[] {
  if (typeof rawJson === "string" && rawJson.trim() !== "") {
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      if (Array.isArray(parsed)) {
        return [...new Set(
          parsed.map((item) => String(item).trim()).filter((item) => item !== ""),
        )];
      }
    } catch {
      // Fall through to the legacy single-KB column.
    }
  }
  const single = legacy?.trim() || "";
  return single === "" ? [] : [single];
}

// R11: the capability_packs / coding_execution_mode columns stay for old databases but are no longer read; new rows get these constants.
const LEGACY_CAPABILITY_PACKS_JSON = '["assistant"]';

function agentFromRow(row: AgentRow): AgentDefinition {
  const parsed = agentCreateSchema.parse({
    displayName: row.display_name,
    serviceProfile: row.service_profile_json === undefined ? undefined : JSON.parse(row.service_profile_json),
    pzoneAccess: row.pzone_access,
    instructions: row.instructions,
    modelId: row.model_id,
    memoryModelId: row.memory_model_id ?? null,
    backupModelId: row.backup_model_id ?? null,
    thinkingEffort: row.thinking_effort,
    limits: JSON.parse(row.limits_json),
    knowloomKbs: parsePersistedKnowloomKbs(row.knowloom_kbs, row.knowloom_kb),
    dreamTime: row.dream_time ?? null,
    kind: row.kind,
    qcaAgentId: row.qca_agent_id,
    qcaEnvironmentId: row.qca_environment_id,
    a2aCardUrl: row.a2a_card_url ?? "",
    a2aAuth: row.a2a_auth ?? "none",
    a2aSkills: JSON.parse(row.a2a_skills_json ?? "[]"),
    a2aCertPin: row.a2a_cert_pin ?? "",
    a2aAllowPrivate: (row.a2a_allow_private ?? 0) === 1,
    a2aPeerPublicKey: row.a2a_peer_public_key ?? "",
    a2aRelayUrl: row.a2a_relay_url ?? "",
    a2aRelayCertPin: row.a2a_relay_cert_pin ?? "",
    a2aPublished: (row.a2a_published ?? 0) === 1,
    discloseKnowledgeSources: row.disclose_knowledge_sources === 1,
    discloseCodePaths: row.disclose_code_paths === 1,
    skills: JSON.parse(row.skills_json),
    workspaceDirectories: JSON.parse(row.workspace_directories_json ?? "[]"),
    mcpServers: JSON.parse(row.mcp_servers_json ?? "[]"),
    continuousTask: { enabled: row.continuous_task_enabled === 1 },
    readOnly: (row.read_only ?? 0) === 1,
  });
  return {
    agentId: row.agent_id,
    ...parsed,
    enabled: row.enabled === 1,
    revision: row.revision,
  };
}

function codingWorkspaceFromRow(row: CodingWorkspaceRow): CodingWorkspaceDefinition {
  return {
    codingWorkspaceId: row.coding_workspace_id,
    displayName: row.display_name,
    rootPath: row.root_path,
    enabled: row.enabled === 1,
    revision: row.revision,
  };
}

function executionNodeFromRow(row: ExecutionNodeRow): ExecutionNode {
  return {
    nodeId: row.node_id,
    displayName: row.display_name,
    labels: JSON.parse(row.labels_json) as string[],
    maxConcurrentRuns: row.max_concurrent_runs,
    local: row.is_local === 1,
    enabled: row.enabled === 1,
    revision: row.revision,
    lastHeartbeatAt: row.last_heartbeat_at,
  };
}

function workspacePoolFromRow(row: WorkspacePoolRow): WorkspacePool {
  return {
    workspacePoolId: row.workspace_pool_id,
    nodeId: row.node_id,
    displayName: row.display_name,
    rootPath: row.root_path,
    labels: JSON.parse(row.labels_json) as string[],
    maxConcurrentLeases: row.max_concurrent_leases,
    enabled: row.enabled === 1,
    revision: row.revision,
  };
}

function automationListPagination(input: { limit?: number; offset?: number }): [number, number] {
  if (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 1_000)) {
    throw new Error("automation list limit must be an integer between 1 and 1000");
  }
  if (input.offset !== undefined && (!Number.isSafeInteger(input.offset) || input.offset < 0 || input.offset > 1_000_000)) {
    throw new Error("automation list offset must be an integer between 0 and 1000000");
  }
  // SQLite's -1 limit preserves the original unlimited behavior when omitted.
  return [input.limit ?? -1, input.offset ?? 0];
}

function routineFromRow(row: RoutineRow): Routine {
  return {
    routineId: row.routine_id,
    displayName: row.display_name,
    agentId: row.agent_id,
    message: row.message,
    everySeconds: row.every_seconds,
    workspacePoolId: row.workspace_pool_id,
    enabled: row.enabled === 1,
    revision: row.revision,
    nextRunAt: row.next_run_at,
    lastEnqueuedAt: row.last_enqueued_at,
    schedule: row.schedule_json === null ? null : JSON.parse(row.schedule_json) as RoutineSchedule,
    owner: JSON.parse(row.owner_json) as RoutineOwner,
    delivery: JSON.parse(row.delivery_json) as RoutineDelivery,
    workspaceWrite: (row.workspace_write ?? 0) === 1,
    deletedAt: row.deleted_at,
    ...(row.message_truncated === undefined ? {} : { messageTruncated: row.message_truncated === 1 }),
  };
}

function routineRequestFromRow(row: RoutineRequestRow): RoutineRequest {
  return {
    requestId: row.request_id, commandId: row.command_id, agentId: row.agent_id,
    installationId: row.installation_id, senderId: row.sender_id, senderDisplayName: row.sender_display_name,
    operation: row.operation, payload: JSON.parse(row.payload_json), confirmCode: row.confirm_code,
    status: row.status, createdAt: row.created_at, expiresAt: row.expires_at,
    promptedAt: row.prompted_at, promptAttempts: row.prompt_attempts, nextPromptAt: row.next_prompt_at,
    result: row.result_json === null ? null : JSON.parse(row.result_json),
  };
}

function automationJobFromRow(row: AutomationJobRow): AutomationJob {
  return {
    jobId: row.job_id,
    routineId: row.routine_id,
    routineRevision: row.routine_revision,
    agentId: row.agent_id,
    agentRevision: row.agent_revision,
    message: row.message,
    requestedWorkspacePoolId: row.requested_workspace_pool_id,
    delivery: JSON.parse(row.delivery_json) as RoutineDelivery,
    deliveryAnnouncementId: row.delivery_announcement_id,
    deliveryError: row.delivery_error,
    ...(row.message_truncated === undefined ? {} : { messageTruncated: row.message_truncated === 1 }),
    ...(row.error_text_truncated === undefined ? {} : { errorTextTruncated: row.error_text_truncated === 1 }),
    status: row.status,
    revision: row.revision,
    attemptCount: row.attempt_count,
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until,
    scheduledFor: row.scheduled_for,
    availableAt: row.available_at,
    resultText: row.result_text,
    errorText: row.error_text,
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    updatedAt: row.updated_at,
  };
}

function resourceLeaseFromRow(row: ResourceLeaseRow): ResourceLease {
  return {
    leaseId: row.lease_id,
    jobId: row.job_id,
    nodeId: row.node_id,
    workspacePoolId: row.workspace_pool_id,
    allocationId: row.allocation_id,
    allocationPath: row.allocation_path,
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function connectionFromRow(row: ConnectionRow): ChannelConnection {
  const health = row.health;
  if (!["stopped", "connecting", "ready", "degraded"].includes(health)) {
    throw new Error(`invalid persisted connection health ${health}`);
  }
  return {
    connectionId: row.connection_id,
    provider: row.provider as Provider,
    displayName: row.display_name,
    clientId: row.client_id,
    robotCode: row.robot_code,
    secretRef: row.secret_ref,
    secretGeneration: row.secret_generation,
    enabled: row.enabled === 1,
    revision: row.revision,
    healthState: health as ChannelConnection["healthState"],
    healthDetail: row.health_detail,
    healthCheckedAt: row.health_checked_at,
    defaultAgentId: row.default_agent_id,
    streamingCardTemplateId: row.streaming_card_template_id,
    codingCardTemplateId: row.coding_card_template_id,
    streamingCardContentKey: row.streaming_card_content_key,
    reactionEmoji: row.reaction_emoji,
  };
}

function discoveryFromRow(row: DiscoveryRow): DiscoveredConversation {
  return {
    provider: row.provider as Provider,
    connectionId: row.connection_id,
    conversationId: row.conversation_id,
    conversationKind: row.conversation_kind as ChannelEvent["conversationKind"],
    displayName: row.display_name,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  };
}

function installationFromRow(row: InstallationRow): ConversationInstallation {
  if (!['active', 'paused', 'unbound_retained'].includes(row.state)) {
    throw new Error(`invalid persisted installation state ${row.state}`);
  }
  if (!['follow_latest', 'pinned'].includes(row.agent_revision_policy)) {
    throw new Error(
      `invalid persisted Agent revision policy ${row.agent_revision_policy}`,
    );
  }
  // A row written only through the legacy columns (an older binary, a raw update) still reads as the same share.
  const legacyMode: GroupShareMode = row.group_share_mode === "mcp" || row.group_share_mode === "mcp_shared_only" || row.group_share_mode === "account" ? row.group_share_mode : "none";
  const shareSource = row.share_source_json !== null && row.share_source_json !== undefined
    ? parseShareSource(row.share_source_json)
    : shareSourceFromLegacy({
      mode: legacyMode, sourceAccountId: row.share_source_account_id ?? null, pluginIds: parseStringList(row.shared_plugin_ids_json),
      sharedMcp: parseSharedMcp(row.shared_mcp_json), now: 0,
    });
  return {
    installationId: row.installation_id,
    bindingEpoch: row.binding_epoch,
    workspaceId: row.workspace_id,
    provider: row.provider as Provider,
    connectionId: row.connection_id,
    conversationId: row.conversation_id,
    agentId: row.agent_id,
    state: row.state as ConversationInstallation["state"],
    agentRevisionPolicy:
      row.agent_revision_policy as ConversationInstallation["agentRevisionPolicy"],
    pinnedAgentRevision: row.pinned_agent_revision,
    replyMode: row.reply_mode === "adaptive" ? "adaptive" : "mention_only",
    taskMode: row.task_mode === "private_task" || row.task_mode === "answer_only" ? row.task_mode : "conversation",
    textGuards: parseTextGuards(row.text_guards ?? null),
    webAccess: isInstallationWebAccess(row.web_access) ? row.web_access : "inherit",
    runPolicy: normalizeRunPolicy(JSON.parse(row.run_policy_json)),
    shareSource,
    ...legacyViewOf(shareSource),
    dreamTimeOverride: row.dream_time_override,
    enabled: row.state === "active" && row.enabled === 1,
    revision: row.revision,
  };
}

function parseAllowedPathLiterals(raw: string | null): string[] | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const values: string[] = [];
    let bytes = 0;
    for (const item of parsed) {
      if (typeof item !== "string" || item === "" || Buffer.byteLength(item, "utf8") > 2_048) {
        return [];
      }
      bytes += Buffer.byteLength(item, "utf8");
      if (values.length >= 256 || bytes > 64 * 1_024) return [];
      values.push(item);
    }
    return [...new Set(values)];
  } catch {
    return [];
  }
}

function messageEffectFromRow(row: MessageEffectRow): MessageEffectRecord {
  return {
    inboxId: row.inbox_id,
    reactionState: row.reaction_state,
    reactionReceipt: row.reaction_receipt,
    runtimeCursor: row.runtime_cursor,
    outputId: row.output_id,
    outputDisposition: row.output_disposition,
    outTrackId: row.out_track_id,
    cardState: row.card_state,
    providerSequence: row.provider_sequence,
    content: row.content,
    contentDigest: row.content_digest,
    allowedPathLiterals: parseAllowedPathLiterals(row.allowed_path_literals_json),
    lastError: row.last_error,
  };
}

function inboxFromRow(row: InboxRow): InboxRecord {
  return {
    inboxId: row.inbox_id,
    event: channelEventSchema.parse(JSON.parse(row.event_json)),
    status: row.status,
    attemptCount: row.attempt_count,
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until,
    availableAt: row.available_at,
    lastError: row.last_error,
  };
}

function runtimeSessionFromRow(row: RuntimeSessionRow): RuntimeSessionRecord {
  return {
    sessionScopeId: row.session_scope_id,
    boundEpoch: row.bound_epoch,
    invalidatedAt: row.invalidated_at,
    createdInstructionRevision: row.created_instruction_revision,
    repositoryId: row.repository_id,
    runtimeSessionId: row.runtime_session_id,
    requestedCapabilitiesDigest: row.requested_capabilities_digest,
    repositoryRootDigest: row.repository_root_digest,
    generation: row.generation,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.created_forget_epoch === null || row.created_forget_epoch === undefined
      ? {}
      : { createdForgetEpoch: row.created_forget_epoch }),
    trackingMode: row.tracking_mode ?? "legacy",
    ...(row.max_parallel_runs === null || row.max_parallel_runs === undefined ? {} : { maxParallelRuns: row.max_parallel_runs }),
  };
}

function agentSkillOperationFromRow(row: AgentSkillOperationRow): AgentSkillOperationRecord {
  return {
    subjectId: row.subject_id,
    subjectRevision: row.subject_revision,
    sessionId: row.session_id,
    runId: row.run_id,
    callId: row.call_id,
    operation: row.operation,
    requestDigest: row.request_digest,
    status: row.status,
    prepared: JSON.parse(row.prepared_json) as Record<string, unknown>,
    result: row.result_json === "" ? null : JSON.parse(row.result_json) as Record<string, unknown>,
    error: row.error_text,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function runFromRow(row: RunRow): RunReceipt {
  return {
    inboxId: row.inbox_id,
    installationId: row.installation_id,
    runtimeSessionId: row.runtime_session_id,
    runtimeRunId: row.runtime_run_id,
    status: row.status,
    resultText: row.result_text,
    errorText: row.error_text,
  };
}

function codingTaskScheduleFromRow(
  row: CodingTaskScheduleRow,
): CodingTaskScheduleRecord {
  return {
    taskId: row.task_id,
    installationId: row.installation_id,
    status: row.status,
    attemptCount: row.attempt_count,
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until,
    availableAt: row.available_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function codingNotificationScheduleFromRow(
  row: CodingNotificationScheduleRow,
): CodingNotificationScheduleRecord {
  return {
    taskId: row.task_id,
    installationId: row.installation_id,
    status: row.status,
    attemptCount: row.attempt_count,
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until,
    availableAt: row.available_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function codingTaskMessageScheduleFromRow(
  row: CodingTaskMessageScheduleRow,
): CodingTaskMessageScheduleRecord {
  return {
    taskId: row.task_id,
    kind: row.kind,
    installationId: row.installation_id,
    status: row.status,
    attemptCount: row.attempt_count,
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until,
    availableAt: row.available_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function codingAttemptScheduleFromRow(
  row: CodingAttemptScheduleRow,
): CodingAttemptScheduleRecord {
  return {
    attemptId: row.attempt_id,
    installationId: row.installation_id,
    status: row.status,
    attemptCount: row.attempt_count,
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until,
    availableAt: row.available_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function codingDeliveryScheduleFromRow(
  row: CodingDeliveryScheduleRow,
): CodingDeliveryScheduleRecord {
  return {
    deliveryId: row.delivery_id,
    attemptId: row.attempt_id,
    installationId: row.installation_id,
    responseId: row.response_id,
    status: row.status,
    attemptCount: row.attempt_count,
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until,
    availableAt: row.available_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function outboundFromRow(row: OutboundRow): OutboundRecord {
  return {
    outboundId: row.outbound_id,
    inboxId: row.inbox_id,
    connectionId: row.connection_id,
    conversationId: row.conversation_id,
    inboundTransportEventId: row.inbound_transport_event_id,
    body: JSON.parse(row.body_json) as OutboundMessage,
    status: row.status,
    attemptCount: row.attempt_count,
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until,
    availableAt: row.available_at,
    providerReceipt: row.provider_receipt,
    lastError: row.last_error,
    resentAfterUnknown: row.resent_after_unknown ?? 0,
    ...(row.reply_inbox_id === null || row.reply_inbox_id === undefined ? {} : { replyToInboxId: row.reply_inbox_id }),
  };
}

function sameRecord(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function contentDigest(content: string): string {
  return `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`;
}

function safeErrorDetail(error: string): string {
  return error
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[redacted-url]")
    .replace(/\b(access_token|token|secret|ticket)=\S+/gi, "$1=[redacted]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, 500);
}

function addColumnIfMissing(
  db: Database,
  table:
    | "audit"
    | "agents"
    | "agent_revisions"
    | "connections"
    | "installations"
    | "runtime_sessions"
    | "message_effects"
    | "routines"
    | "automation_jobs"
    | "coding_delivery_schedule"
    | "outbound"
    | "robot_push_grants"
    | "account_access_tokens"
    | "account_dingtalk_bindings",
  column: string,
  definition: string,
): void {
  const columns = db.query(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  if (columns.some((item) => item.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function dropColumnIfPresent(db: Database, table: "account_access_tokens", column: string): void {
  const columns = db.query(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  if (!columns.some((item) => item.name === column)) return;
  db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
}

function enableRegistryWal(db: Database, path: string): void {
  configureSqliteJournalMode(db, { path });
}

function canonicalRepositoryIdentities(values: readonly string[], allowMissing = false): string[] {
  if (!Array.isArray(values) || values.length === 0) throw new Error("repository lease identities are required");
  const canonical = values.map((value) => {
    if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0")) {
      throw new Error("repository lease identity must be an absolute directory path");
    }
    const info = lstatSync(value, { throwIfNoEntry: false });
    if (info === undefined && allowMissing) return resolve(value);
    const identity = realpathSync(value);
    if (!lstatSync(identity).isDirectory()) throw new Error("repository lease identity must be a directory");
    return identity;
  });
  return [...new Set(canonical)].sort();
}

function assertInstallationAgent(agent: AgentDefinition, provider: Provider): void {
  if (provider === "board") {
    if (agent.kind !== "local") throw new Error("Board bindings require a local Agent");
    return;
  }
  assertConversationFacadeAgent(agent, "a conversation binding");
}

export class Registry {
  private constructor(private readonly db: Database,private readonly filePath:string) {}

  /** The managed-model check createAgent and updateAgent run inside their write, without writing: throws `platform_model_unavailable` / `platform_models_pending`. */
  assertModelSelection(selection: { kind?: string; modelId?: string | null; memoryModelId?: string | null; backupModelId?: string | null }): void {
    assertManagedModelSelection(dirname(this.filePath), selection);
  }
  /** Test seam: runs inside the v48 → v49 migration transaction (M4 crash case (a)). */
  static onMigrationV49: ((db: Database) => void) | undefined;
  /** Test seam: runs inside invalidatePreM4Sessions' transaction (M4 crash case (c)). */
  static onPreM4Invalidation: (() => void) | undefined;

  /**
   * Read-only handle for cross-tenant reads. No migration, no PRAGMA writes, no file creation.
   * Returns null for schemas outside the current read compatibility window.
   */
  static openReadOnly(path: string): Registry | null {
    let db: Database | undefined;
    try {
      db = new Database(path, { readonly: true, create: false });
      // Connection-local read wait (no DB write): prevents spurious null under concurrent WAL writes/checkpoints.
      db.exec("PRAGMA busy_timeout=5000");
      const row = db.query("SELECT version FROM schema_meta WHERE singleton=1").get() as { version: number } | null;
      // v90 only adds a delivery recovery marker and v91 only adds optional P2P A2A columns.
      // Dormant v89/v90 tenant databases can still serve read-only queries before their next writable open.
      if (row?.version === SCHEMA_VERSION || row?.version === 90 || row?.version === 89) {
        return new Registry(db, path);
      }
    } catch { /* absent, locked or unreadable: no handle */ }
    db?.close();
    return null;
  }

  static open(path: string): Registry {
    mkdirSync(dirname(path), { recursive: true });
    const db = new Database(path, { create: true, strict: true });
    db.exec("PRAGMA busy_timeout=5000");
    try {
      enableRegistryWal(db, path);
    } catch (error) {
      db.close();
      throw error;
    }
    db.exec("PRAGMA foreign_keys=ON");
    // G3 C9: rewrites zero the freed bytes instead of leaving them in free pages.
    db.exec("PRAGMA secure_delete=ON");
    // v69 -> v70 rebuilds app_users (nullable password_hash, origin); it needs foreign keys OFF, so it runs before the migration transaction.
    upgradeAppUsersTable(db);
    // The inbound MCP scope widens account_access_tokens.scope; same foreign-keys-OFF rebuild, before SCHEMA.
    upgradeAccountAccessTokensTable(db);
    db.transaction(() => {
      db.exec(SCHEMA);
      const version = db
        .query("SELECT version FROM schema_meta WHERE singleton=1")
        .get() as { version: number } | null;
      if (version === null) {
        // SCHEMA creates every table at its v42 shape; a fresh registry then
        // runs the same 42→43 announcement rebuild as an upgraded one.
        db.query("INSERT INTO schema_meta(singleton, version) VALUES(1, ?)").run(42);
      }
      {
        const stored = version ?? { version: 42 };
        let current = stored.version;
        if (current < 1 || current > SCHEMA_VERSION) {
          throw new Error(`unsupported registry schema version ${current}`);
        }
        if (current === 1) {
          addColumnIfMissing(db, "connections", "default_agent_id", "TEXT");
          addColumnIfMissing(
            db,
            "connections",
            "streaming_card_template_id",
            "TEXT",
          );
          addColumnIfMissing(
            db,
            "connections",
            "streaming_card_content_key",
            "TEXT NOT NULL DEFAULT 'content'",
          );
          addColumnIfMissing(db, "connections", "reaction_emotion_id", "TEXT");
          addColumnIfMissing(db, "connections", "reaction_background_id", "TEXT");
          current = 3;
        }
        if (current === 2) {
          addColumnIfMissing(db, "connections", "reaction_emotion_id", "TEXT");
          addColumnIfMissing(db, "connections", "reaction_background_id", "TEXT");
          current = 3;
        }
        if (current === 3) {
          addColumnIfMissing(
            db,
            "agents",
            "limits_json",
            `TEXT NOT NULL DEFAULT '{"maxConcurrentTasks":null,"maxChildAgentsPerTask":null,"maxTaskRuntimeSeconds":null,"maxChildRuntimeSeconds":null,"maxToolCallsPerTask":null}'`,
          );
          current = 4;
        }
        if (current === 4) {
          addColumnIfMissing(
            db,
            "installations",
            "state",
            "TEXT NOT NULL DEFAULT 'active'",
          );
          addColumnIfMissing(
            db,
            "installations",
            "agent_revision_policy",
            "TEXT NOT NULL DEFAULT 'follow_latest'",
          );
          addColumnIfMissing(db, "installations", "pinned_agent_revision", "INTEGER");
          addColumnIfMissing(db, "installations", "coding_workspace_id", "TEXT");
          db.exec(`
            INSERT OR IGNORE INTO agent_revisions(
              agent_id,revision,display_name,instructions,model_id,
              capability_packs,limits_json,enabled,created_at
            )
            SELECT agent_id,revision,display_name,instructions,model_id,
                   capability_packs,limits_json,enabled,updated_at
            FROM agents;
          `);
          current = 5;
        }
        if (current === 5) {
          addColumnIfMissing(
            db,
            "runtime_sessions",
            "requested_capabilities_digest",
            "TEXT NOT NULL DEFAULT ''",
          );
          addColumnIfMissing(
            db,
            "runtime_sessions",
            "repository_root_digest",
            "TEXT NOT NULL DEFAULT ''",
          );
          current = 6;
        }
        if (current === 6) {
          current = 7;
        }
        if (current === 7) {
          db.exec(`
            DROP INDEX IF EXISTS idx_coding_task_schedule_claim;
            ALTER TABLE coding_task_schedule RENAME TO coding_task_schedule_v7;
            CREATE TABLE coding_task_schedule(
              task_id TEXT PRIMARY KEY,
              installation_id TEXT NOT NULL,
              status TEXT NOT NULL CHECK(status IN (
                'queued','running','retry','cancel_requested',
                'completed','failed','cancelled'
              )),
              attempt_count INTEGER NOT NULL,
              lease_owner TEXT,
              lease_until INTEGER,
              available_at INTEGER NOT NULL,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
            INSERT INTO coding_task_schedule SELECT * FROM coding_task_schedule_v7;
            DROP TABLE coding_task_schedule_v7;
            CREATE INDEX idx_coding_task_schedule_claim
              ON coding_task_schedule(
                status,available_at,lease_until,created_at,task_id
              );
          `);
          current = 8;
        }
        if (current === 8) {
          current = 9;
        }
        if (current === 9) {
          current = 10;
        }
        if (current === 10) {
          // One user-facing emoji replaces the tenant emotion/background ID
          // pair; reactions default to on for every existing channel.
          addColumnIfMissing(db, "connections", "reaction_emoji", "TEXT");
          db.exec(
            "UPDATE connections SET reaction_emoji='👀' WHERE reaction_emoji IS NULL",
          );
          current = 11;
        }
        if (current === 11) {
          // KnowLoom MCP federation: an installation may bind one KB
          // selector for query-time retrieval (no local copy).
          addColumnIfMissing(db, "installations", "knowloom_kb", "TEXT");
          current = 12;
        }
        if (current === 12) {
          // The KnowLoom binding belongs to the Agent definition (different
          // Agents carry different KBs); carry any per-installation binding
          // over to its Agent and retire the installation-level knob.
          addColumnIfMissing(db, "agents", "knowloom_kb", "TEXT");
          addColumnIfMissing(db, "agent_revisions", "knowloom_kb", "TEXT");
          db.exec(
            `UPDATE agents SET knowloom_kb = (
               SELECT i.knowloom_kb FROM installations i
               WHERE i.agent_id = agents.agent_id AND i.knowloom_kb IS NOT NULL
               ORDER BY i.updated_at DESC LIMIT 1
             ) WHERE knowloom_kb IS NULL`,
          );
          db.exec("UPDATE installations SET knowloom_kb = NULL");
          current = 13;
        }
        if (current === 13) {
          // Durable automation and local resource placement. The tables are
          // created by SCHEMA before migrations run; the version step records
          // that older registries now carry the new control-plane surface.
          current = 14;
        }
        if (current === 14) {
          addColumnIfMissing(
            db,
            "installations",
            "reply_mode",
            "TEXT NOT NULL DEFAULT 'mention_only'",
          );
          current = 15;
        }
        if (current === 15) {
          // Feishu joins DingTalk as a channel provider; SQLite cannot relax
          // a CHECK constraint in place, so the connections table is rebuilt
          // with an explicit column list (older registries appended columns
          // via ALTER, so their physical order differs from SCHEMA).
          db.exec(`
            ALTER TABLE connections RENAME TO connections_v15;
            CREATE TABLE connections(
              connection_id TEXT PRIMARY KEY,
              provider TEXT NOT NULL CHECK(provider IN ('dingtalk','feishu')),
              display_name TEXT NOT NULL,
              client_id TEXT NOT NULL UNIQUE,
              robot_code TEXT NOT NULL,
              secret_ref TEXT NOT NULL,
              secret_generation INTEGER NOT NULL,
              enabled INTEGER NOT NULL,
              revision INTEGER NOT NULL,
              health TEXT NOT NULL DEFAULT 'stopped',
              health_detail TEXT NOT NULL DEFAULT '',
              default_agent_id TEXT,
              streaming_card_template_id TEXT,
              streaming_card_content_key TEXT NOT NULL DEFAULT 'content',
              reaction_emotion_id TEXT,
              reaction_background_id TEXT,
              reaction_emoji TEXT,
              updated_at INTEGER NOT NULL
            );
            INSERT INTO connections(
              connection_id,provider,display_name,client_id,robot_code,
              secret_ref,secret_generation,enabled,revision,health,
              health_detail,default_agent_id,streaming_card_template_id,
              streaming_card_content_key,reaction_emotion_id,
              reaction_background_id,reaction_emoji,updated_at
            )
            SELECT connection_id,provider,display_name,client_id,robot_code,
                   secret_ref,secret_generation,enabled,revision,health,
                   health_detail,default_agent_id,streaming_card_template_id,
                   streaming_card_content_key,reaction_emotion_id,
                   reaction_background_id,reaction_emoji,updated_at
            FROM connections_v15;
            DROP TABLE connections_v15;
          `);
          current = 16;
        }
        if (current === 16) {
          addColumnIfMissing(
            db,
            "agents",
            "coding_execution_mode",
            "TEXT NOT NULL DEFAULT 'background'",
          );
          addColumnIfMissing(
            db,
            "agent_revisions",
            "coding_execution_mode",
            "TEXT NOT NULL DEFAULT 'background'",
          );
          current = 17;
        }
        if (current === 17) {
          const runtimeSessionColumns = db
            .query("PRAGMA table_info(runtime_sessions)")
            .all() as Array<{ name: string }>;
          if (runtimeSessionColumns.some((item) => item.name === "instruction_revision")) {
            db.exec(`
              ALTER TABLE runtime_sessions RENAME TO runtime_sessions_v17;
              CREATE TABLE runtime_sessions(
                session_scope_id TEXT PRIMARY KEY,
                created_instruction_revision INTEGER NOT NULL,
                repository_id TEXT NOT NULL,
                runtime_session_id TEXT NOT NULL,
                requested_capabilities_digest TEXT NOT NULL,
                repository_root_digest TEXT NOT NULL,
                generation INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
              );
              INSERT INTO runtime_sessions(
                session_scope_id,created_instruction_revision,repository_id,
                runtime_session_id,requested_capabilities_digest,
                repository_root_digest,generation,created_at,updated_at
              )
              SELECT old.session_scope_id,old.instruction_revision,
                     old.repository_id,old.runtime_session_id,
                     old.requested_capabilities_digest,
                     old.repository_root_digest,1,old.created_at,old.created_at
              FROM runtime_sessions_v17 old
              WHERE old.instruction_revision = (
                SELECT MAX(candidate.instruction_revision)
                FROM runtime_sessions_v17 candidate
                WHERE candidate.session_scope_id=old.session_scope_id
              );
              DROP TABLE runtime_sessions_v17;
            `);
          }
          current = 18;
        }
        if (current === 18) {
          db.exec(`
            DROP INDEX IF EXISTS idx_coding_task_schedule_claim;
            ALTER TABLE coding_task_schedule RENAME TO coding_task_schedule_v18;
            CREATE TABLE coding_task_schedule(
              task_id TEXT PRIMARY KEY,
              installation_id TEXT NOT NULL,
              status TEXT NOT NULL CHECK(status IN (
                'queued','running','retry','cancel_requested','waiting',
                'completed','failed','cancelled'
              )),
              attempt_count INTEGER NOT NULL,
              lease_owner TEXT,
              lease_until INTEGER,
              available_at INTEGER NOT NULL,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
            INSERT INTO coding_task_schedule
            SELECT task_id,installation_id,
              CASE WHEN status='partial' THEN 'completed' ELSE status END,
              attempt_count,lease_owner,lease_until,available_at,created_at,updated_at
            FROM coding_task_schedule_v18;
            DROP TABLE coding_task_schedule_v18;
            CREATE INDEX idx_coding_task_schedule_claim
              ON coding_task_schedule(
                status,available_at,lease_until,created_at,task_id
              );
          `);
          current = 19;
        }
        if (current === 19) {
          // Attempt and delivery scheduling are keyed by immutable workspace
          // records. SCHEMA has already created the additive v20 tables; this
          // version step deliberately leaves the legacy task scheduler intact
          // while installations are cut over through the durable outbox.
          current = 20;
        }
        if (current === 20) {
          addColumnIfMissing(
            db,
            "coding_delivery_schedule",
            "response_id",
            "TEXT NOT NULL DEFAULT ''",
          );
          const rows = db.query(
            "SELECT delivery_id FROM coding_delivery_schedule WHERE response_id=''",
          ).all() as Array<{ delivery_id: string }>;
          for (const row of rows) {
            db.query(
              "UPDATE coding_delivery_schedule SET response_id=? WHERE delivery_id=?",
            ).run(crypto.randomUUID(), row.delivery_id);
          }
          db.exec(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_coding_delivery_response ON coding_delivery_schedule(response_id)",
          );
          current = 21;
        }
        if (current === 21) {
          db.exec(`
            UPDATE coding_task_schedule
              SET status='completed',lease_owner=NULL,lease_until=NULL
              WHERE status='partial';
            DROP INDEX IF EXISTS idx_coding_task_schedule_claim;
            ALTER TABLE coding_task_schedule RENAME TO coding_task_schedule_v21;
            CREATE TABLE coding_task_schedule(
              task_id TEXT PRIMARY KEY,
              installation_id TEXT NOT NULL,
              status TEXT NOT NULL CHECK(status IN (
                'queued','running','retry','cancel_requested','waiting',
                'completed','failed','cancelled'
              )),
              attempt_count INTEGER NOT NULL,
              lease_owner TEXT,
              lease_until INTEGER,
              available_at INTEGER NOT NULL,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
            INSERT INTO coding_task_schedule SELECT * FROM coding_task_schedule_v21;
            DROP TABLE coding_task_schedule_v21;
            CREATE INDEX idx_coding_task_schedule_claim
              ON coding_task_schedule(
                status,available_at,lease_until,created_at,task_id
              );
          `);
          current = 22;
        }
        if (current === 22) {
          addColumnIfMissing(
            db,
            "message_effects",
            "reaction_receipt",
            "TEXT NOT NULL DEFAULT ''",
          );
          current = 23;
        }
        if (current === 23) {
          // Agent announcements are event-sourced; SCHEMA has already
          // created their immutable stream and rebuildable projections.
          current = 24;
        }
        if (current === 24) {
          addColumnIfMissing(db, "connections", "coding_card_template_id", "TEXT");
          current = 25;
        }
        if (current === 25) {
          addColumnIfMissing(db, "agents", "dream_time", "TEXT");
          addColumnIfMissing(db, "agent_revisions", "dream_time", "TEXT");
          addColumnIfMissing(db, "installations", "dream_time_override", "TEXT");
          current = 26;
        }
        if (current === 26) {
          // Local workbench joins DingTalk and Feishu. SQLite cannot relax a
          // CHECK in place, so the constrained tables are rebuilt.
          db.exec(`
            ALTER TABLE connections RENAME TO connections_v26;
            CREATE TABLE connections(
              connection_id TEXT PRIMARY KEY,
              provider TEXT NOT NULL CHECK(provider IN ('dingtalk','feishu','workbench')),
              display_name TEXT NOT NULL,
              client_id TEXT NOT NULL UNIQUE,
              robot_code TEXT NOT NULL,
              secret_ref TEXT NOT NULL,
              secret_generation INTEGER NOT NULL,
              enabled INTEGER NOT NULL,
              revision INTEGER NOT NULL,
              health TEXT NOT NULL DEFAULT 'stopped',
              health_detail TEXT NOT NULL DEFAULT '',
              default_agent_id TEXT,
              streaming_card_template_id TEXT,
              coding_card_template_id TEXT,
              streaming_card_content_key TEXT NOT NULL DEFAULT 'content',
              reaction_emotion_id TEXT,
              reaction_background_id TEXT,
              reaction_emoji TEXT,
              updated_at INTEGER NOT NULL
            );
            INSERT INTO connections(
              connection_id,provider,display_name,client_id,robot_code,
              secret_ref,secret_generation,enabled,revision,health,
              health_detail,default_agent_id,streaming_card_template_id,
              coding_card_template_id,streaming_card_content_key,
              reaction_emotion_id,reaction_background_id,reaction_emoji,updated_at
            )
            SELECT connection_id,provider,display_name,client_id,robot_code,
                   secret_ref,secret_generation,enabled,revision,health,
                   health_detail,default_agent_id,streaming_card_template_id,
                   coding_card_template_id,streaming_card_content_key,
                   reaction_emotion_id,reaction_background_id,reaction_emoji,updated_at
            FROM connections_v26;
            DROP TABLE connections_v26;
            DROP INDEX IF EXISTS idx_agent_announcement_delivery_claim;
            ALTER TABLE agent_announcement_delivery_schedule
              RENAME TO agent_announcement_delivery_schedule_v26;
            CREATE TABLE agent_announcement_delivery_schedule(
              announcement_id TEXT NOT NULL,
              target_id TEXT NOT NULL,
              ordinal INTEGER NOT NULL,
              installation_id TEXT NOT NULL,
              provider TEXT NOT NULL CHECK(provider IN ('dingtalk','feishu','workbench')),
              connection_id TEXT NOT NULL,
              conversation_id TEXT NOT NULL,
              conversation_kind TEXT NOT NULL CHECK(conversation_kind IN ('group','direct')),
              sender_id TEXT NOT NULL,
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
              UNIQUE(announcement_id,installation_id)
            );
            INSERT INTO agent_announcement_delivery_schedule
            SELECT * FROM agent_announcement_delivery_schedule_v26;
            DROP TABLE agent_announcement_delivery_schedule_v26;
            CREATE INDEX idx_agent_announcement_delivery_claim
              ON agent_announcement_delivery_schedule(
                status,available_at,lease_until,created_at,announcement_id,ordinal
              );
          `);
          current = 27;
        }
        if (current === 27) {
          addColumnIfMissing(
            db,
            "agents",
            "knowloom_kbs",
            "TEXT NOT NULL DEFAULT '[]'",
          );
          addColumnIfMissing(
            db,
            "agent_revisions",
            "knowloom_kbs",
            "TEXT NOT NULL DEFAULT '[]'",
          );
          db.exec(`
            UPDATE agents
               SET knowloom_kbs = json_array(knowloom_kb)
             WHERE knowloom_kb IS NOT NULL AND trim(knowloom_kb) != ''
               AND (knowloom_kbs IS NULL OR knowloom_kbs = '[]');
            UPDATE agent_revisions
               SET knowloom_kbs = json_array(knowloom_kb)
             WHERE knowloom_kb IS NOT NULL AND trim(knowloom_kb) != ''
               AND (knowloom_kbs IS NULL OR knowloom_kbs = '[]');
          `);
          current = 28;
        }
        if (current === 28) {
          for (const table of ["agents", "agent_revisions"] as const) {
            addColumnIfMissing(db, table, "kind", "TEXT NOT NULL DEFAULT 'local'");
            addColumnIfMissing(db, table, "qca_agent_id", "TEXT NOT NULL DEFAULT ''");
            addColumnIfMissing(db, table, "qca_environment_id", "TEXT NOT NULL DEFAULT ''");
          }
          current = 29;
        }
        if (current === 29) {
          // PZone joins the channel fleet. SQLite cannot relax a CHECK in
          // place, so the constrained tables are rebuilt.
          db.exec(`
            ALTER TABLE connections RENAME TO connections_v29;
            CREATE TABLE connections(
              connection_id TEXT PRIMARY KEY,
              provider TEXT NOT NULL CHECK(provider IN ('dingtalk','feishu','workbench','pzone')),
              display_name TEXT NOT NULL,
              client_id TEXT NOT NULL UNIQUE,
              robot_code TEXT NOT NULL,
              secret_ref TEXT NOT NULL,
              secret_generation INTEGER NOT NULL,
              enabled INTEGER NOT NULL,
              revision INTEGER NOT NULL,
              health TEXT NOT NULL DEFAULT 'stopped',
              health_detail TEXT NOT NULL DEFAULT '',
              default_agent_id TEXT,
              streaming_card_template_id TEXT,
              coding_card_template_id TEXT,
              streaming_card_content_key TEXT NOT NULL DEFAULT 'content',
              reaction_emotion_id TEXT,
              reaction_background_id TEXT,
              reaction_emoji TEXT,
              updated_at INTEGER NOT NULL
            );
            INSERT INTO connections(
              connection_id,provider,display_name,client_id,robot_code,
              secret_ref,secret_generation,enabled,revision,health,
              health_detail,default_agent_id,streaming_card_template_id,
              coding_card_template_id,streaming_card_content_key,
              reaction_emotion_id,reaction_background_id,reaction_emoji,updated_at
            )
            SELECT connection_id,provider,display_name,client_id,robot_code,
                   secret_ref,secret_generation,enabled,revision,health,
                   health_detail,default_agent_id,streaming_card_template_id,
                   coding_card_template_id,streaming_card_content_key,
                   reaction_emotion_id,reaction_background_id,reaction_emoji,updated_at
            FROM connections_v29;
            DROP TABLE connections_v29;
            DROP INDEX IF EXISTS idx_agent_announcement_delivery_claim;
            ALTER TABLE agent_announcement_delivery_schedule
              RENAME TO agent_announcement_delivery_schedule_v29;
            CREATE TABLE agent_announcement_delivery_schedule(
              announcement_id TEXT NOT NULL,
              target_id TEXT NOT NULL,
              ordinal INTEGER NOT NULL,
              installation_id TEXT NOT NULL,
              provider TEXT NOT NULL CHECK(provider IN ('dingtalk','feishu','workbench','pzone')),
              connection_id TEXT NOT NULL,
              conversation_id TEXT NOT NULL,
              conversation_kind TEXT NOT NULL CHECK(conversation_kind IN ('group','direct')),
              sender_id TEXT NOT NULL,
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
              UNIQUE(announcement_id,installation_id)
            );
            INSERT INTO agent_announcement_delivery_schedule
            SELECT * FROM agent_announcement_delivery_schedule_v29;
            DROP TABLE agent_announcement_delivery_schedule_v29;
            CREATE INDEX idx_agent_announcement_delivery_claim
              ON agent_announcement_delivery_schedule(
                status,available_at,lease_until,created_at,announcement_id,ordinal
              );
          `);
          current = 30;
        }
        if (current === 30) {
          // A gateway hosts multiple PZone bots. Rebuild without the global
          // client_id constraint before canonicalizing existing bot identities.
          db.exec(`
            ALTER TABLE connections RENAME TO connections_v30;
            CREATE TABLE connections(
              connection_id TEXT PRIMARY KEY,
              provider TEXT NOT NULL CHECK(provider IN ('dingtalk','feishu','workbench','pzone')),
              display_name TEXT NOT NULL,
              client_id TEXT NOT NULL,
              robot_code TEXT NOT NULL,
              secret_ref TEXT NOT NULL,
              secret_generation INTEGER NOT NULL,
              enabled INTEGER NOT NULL,
              revision INTEGER NOT NULL,
              health TEXT NOT NULL DEFAULT 'stopped',
              health_detail TEXT NOT NULL DEFAULT '',
              default_agent_id TEXT,
              streaming_card_template_id TEXT,
              coding_card_template_id TEXT,
              streaming_card_content_key TEXT NOT NULL DEFAULT 'content',
              reaction_emotion_id TEXT,
              reaction_background_id TEXT,
              reaction_emoji TEXT,
              updated_at INTEGER NOT NULL
            );
            INSERT INTO connections(
              connection_id,provider,display_name,client_id,robot_code,
              secret_ref,secret_generation,enabled,revision,health,
              health_detail,default_agent_id,streaming_card_template_id,
              coding_card_template_id,streaming_card_content_key,
              reaction_emotion_id,reaction_background_id,reaction_emoji,updated_at
            )
            SELECT connection_id,provider,display_name,client_id,robot_code,
                   secret_ref,secret_generation,enabled,revision,health,
                   health_detail,default_agent_id,streaming_card_template_id,
                   coding_card_template_id,streaming_card_content_key,
                   reaction_emotion_id,reaction_background_id,reaction_emoji,updated_at
            FROM connections_v30;
            DROP TABLE connections_v30;
          `);
          const pzoneConnections = db.query(
            "SELECT connection_id,client_id,robot_code FROM connections WHERE provider='pzone'",
          ).all() as Array<{ connection_id: string; client_id: string; robot_code: string }>;
          const identities = new Set<string>();
          for (const connection of pzoneConnections) {
            const clientId = normalizePzoneBaseUrl(connection.client_id);
            const robotCode = connection.robot_code.trim();
            const identity = channelConnectionIdentity({ provider: "pzone", clientId, robotCode });
            if (identities.has(identity)) {
              throw new Error("Duplicate PZone bot identity prevents registry migration; resolve gateway URL aliases first");
            }
            identities.add(identity);
            db.query(`
              UPDATE connections SET client_id=?,robot_code=?,
                streaming_card_template_id=CASE
                  WHEN streaming_card_template_id IS NULL OR trim(streaming_card_template_id)=''
                  THEN 'pzone-stream' ELSE streaming_card_template_id END
              WHERE connection_id=?
            `).run(clientId, robotCode, connection.connection_id);
            for (const scope of ["events", "feed"] as const) {
              db.query(`
                INSERT INTO channel_cursors(connection_id,scope,value,updated_at)
                SELECT connection_id,?,value,updated_at FROM channel_cursors
                WHERE connection_id=? AND scope=?
                ON CONFLICT(connection_id,scope) DO UPDATE SET
                  value=MAX(channel_cursors.value,excluded.value),
                  updated_at=MAX(channel_cursors.updated_at,excluded.updated_at)
              `).run(pzoneCursorScope(clientId, robotCode, scope), connection.connection_id, scope);
              db.query("DELETE FROM channel_cursors WHERE connection_id=? AND scope=?")
                .run(connection.connection_id, scope);
            }
          }
          current = 31;
        }
        if (current === 31) {
          addColumnIfMissing(
            db,
            "connections",
            "health_checked_at",
            "INTEGER NOT NULL DEFAULT 0",
          );
          current = 32;
        }
        if (current === 32) {
          addColumnIfMissing(
            db,
            "installations",
            "web_access_enabled",
            "INTEGER NOT NULL DEFAULT 0",
          );
          current = 33;
        }
        if (current === 33) {
          // SCHEMA adds shared account identity tables. Agent data is isolated
          // by each worker's data root, not by resource ownership rows.
          current = 34;
        }
        if (current === 34) {
          // Per-Agent path disclosure. DEFAULT 0 keeps every existing Agent on
          // the pre-v35 behavior: nothing new becomes visible on upgrade.
          for (const table of ["agents", "agent_revisions"] as const) {
            addColumnIfMissing(
              db,
              table,
              "disclose_knowledge_sources",
              "INTEGER NOT NULL DEFAULT 0",
            );
            addColumnIfMissing(db, table, "disclose_code_paths", "INTEGER NOT NULL DEFAULT 0");
          }
          current = 35;
        }
        if (current === 35) {
          addColumnIfMissing(db, "message_effects", "allowed_path_literals_json", "TEXT");
          db.query(
            "UPDATE message_effects SET allowed_path_literals_json='[]' WHERE allowed_path_literals_json IS NULL",
          ).run();
          current = 36;
        }
        if (current === 36) {
          for (const table of ["agents", "agent_revisions"] as const) {
            addColumnIfMissing(db, table, "pzone_access", "TEXT NOT NULL DEFAULT 'off' CHECK(pzone_access IN ('off','private','public'))");
          }
          // System chat is an internal provider. SQLite CHECK constraints need
          // rebuilding; preserve existing rows and their stable identities.
          db.exec(`
            ALTER TABLE connections RENAME TO connections_v36;
            CREATE TABLE connections(
              connection_id TEXT PRIMARY KEY,
              provider TEXT NOT NULL CHECK(provider IN ('dingtalk','feishu','workbench','pzone','chat')),
              display_name TEXT NOT NULL,
              client_id TEXT NOT NULL,
              robot_code TEXT NOT NULL,
              secret_ref TEXT NOT NULL,
              secret_generation INTEGER NOT NULL,
              enabled INTEGER NOT NULL,
              revision INTEGER NOT NULL,
              health TEXT NOT NULL DEFAULT 'stopped',
              health_detail TEXT NOT NULL DEFAULT '',
              default_agent_id TEXT,
              streaming_card_template_id TEXT,
              coding_card_template_id TEXT,
              streaming_card_content_key TEXT NOT NULL DEFAULT 'content',
              reaction_emotion_id TEXT,
              reaction_background_id TEXT,
              reaction_emoji TEXT,
              health_checked_at INTEGER NOT NULL DEFAULT 0,
              updated_at INTEGER NOT NULL
            );
            INSERT INTO connections(connection_id,provider,display_name,client_id,robot_code,secret_ref,secret_generation,enabled,revision,health,health_detail,default_agent_id,streaming_card_template_id,coding_card_template_id,streaming_card_content_key,reaction_emotion_id,reaction_background_id,reaction_emoji,health_checked_at,updated_at)
              SELECT connection_id,provider,display_name,client_id,robot_code,secret_ref,secret_generation,enabled,revision,health,health_detail,default_agent_id,streaming_card_template_id,coding_card_template_id,streaming_card_content_key,reaction_emotion_id,reaction_background_id,reaction_emoji,health_checked_at,updated_at FROM connections_v36;
            DROP TABLE connections_v36;
            ALTER TABLE agent_announcement_delivery_schedule RENAME TO agent_announcement_delivery_schedule_v36;
            CREATE TABLE agent_announcement_delivery_schedule(
              announcement_id TEXT NOT NULL,
              target_id TEXT NOT NULL,
              ordinal INTEGER NOT NULL,
              installation_id TEXT NOT NULL,
              provider TEXT NOT NULL CHECK(provider IN ('dingtalk','feishu','workbench','pzone','chat')),
              connection_id TEXT NOT NULL,
              conversation_id TEXT NOT NULL,
              conversation_kind TEXT NOT NULL CHECK(conversation_kind IN ('group','direct')),
              sender_id TEXT NOT NULL,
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
              UNIQUE(announcement_id,installation_id)
            );
            INSERT INTO agent_announcement_delivery_schedule(announcement_id,target_id,ordinal,installation_id,provider,connection_id,conversation_id,conversation_kind,sender_id,display_name,status,attempt_count,lease_owner,lease_until,available_at,provider_message_id,last_error,delivered_at,memory_retained,created_at,updated_at)
              SELECT announcement_id,target_id,ordinal,installation_id,provider,connection_id,conversation_id,conversation_kind,sender_id,display_name,status,attempt_count,lease_owner,lease_until,available_at,provider_message_id,last_error,delivered_at,memory_retained,created_at,updated_at FROM agent_announcement_delivery_schedule_v36;
            DROP TABLE agent_announcement_delivery_schedule_v36;
            CREATE INDEX idx_agent_announcement_delivery_claim
              ON agent_announcement_delivery_schedule(
                status,available_at,lease_until,created_at,announcement_id,ordinal
              );
          `);
          current = 37;
        }
        if (current === 37) {
          addColumnIfMissing(
            db,
            "agents",
            "skills_json",
            "TEXT NOT NULL DEFAULT '[]'",
          );
          addColumnIfMissing(
            db,
            "agent_revisions",
            "skills_json",
            "TEXT NOT NULL DEFAULT '[]'",
          );
          current = 38;
        }
        if (current === 38) {
          // Preserve historical/disabled bindings without consulting current paths.
          const legacy = db.query(`SELECT installation_id,coding_workspace_id
            FROM installations WHERE coding_workspace_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM installation_repository_bindings b
              WHERE b.installation_id=installations.installation_id)`).all() as Array<{
            installation_id: string; coding_workspace_id: string;
          }>;
          const insert = db.query(`INSERT INTO installation_repository_bindings
            (binding_id,installation_id,coding_workspace_id,ordinal,revision,access_mode,is_default)
            VALUES(?,?,?,0,1,'controlled_write',1)`);
          for (const row of legacy) insert.run(crypto.randomUUID(), row.installation_id, row.coding_workspace_id);
          current = 39;
        }
        if (current === 39) {
          // The schema declaration above creates the additive durable host-Skill
          // operation journal before migrations are evaluated.
          current = 40;
        }
        if (current === 40) {
          // Old "private" was owner-only and old "public" still required a
          // signed-in account. Preserve those grants when introducing an
          // explicitly anonymous "public" option. Rebuild CHECK constraints
          // and both current/historical rows within this migration transaction.
          db.exec(`
            CREATE TABLE agents_v41(
              agent_id TEXT PRIMARY KEY,
              display_name TEXT NOT NULL,
              pzone_access TEXT NOT NULL DEFAULT 'off' CHECK(pzone_access IN ('off','registered','public')),
              instructions TEXT NOT NULL,
              model_id TEXT NOT NULL,
              capability_packs TEXT NOT NULL,
              coding_execution_mode TEXT NOT NULL DEFAULT 'background',
              limits_json TEXT NOT NULL DEFAULT '{"maxConcurrentTasks":null,"maxChildAgentsPerTask":null,"maxTaskRuntimeSeconds":null,"maxChildRuntimeSeconds":null,"maxToolCallsPerTask":null}',
              knowloom_kb TEXT,
              knowloom_kbs TEXT NOT NULL DEFAULT '[]',
              dream_time TEXT,
              kind TEXT NOT NULL DEFAULT 'local',
              qca_agent_id TEXT NOT NULL DEFAULT '',
              qca_environment_id TEXT NOT NULL DEFAULT '',
              disclose_knowledge_sources INTEGER NOT NULL DEFAULT 0,
              disclose_code_paths INTEGER NOT NULL DEFAULT 0,
              skills_json TEXT NOT NULL DEFAULT '[]',
              enabled INTEGER NOT NULL,
              revision INTEGER NOT NULL,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
            INSERT INTO agents_v41(
              agent_id,display_name,pzone_access,instructions,model_id,capability_packs,
              coding_execution_mode,limits_json,knowloom_kb,knowloom_kbs,dream_time,
              kind,qca_agent_id,qca_environment_id,disclose_knowledge_sources,
              disclose_code_paths,skills_json,enabled,revision,created_at,updated_at
            )
            SELECT agent_id,display_name,
              CASE pzone_access WHEN 'private' THEN 'off' WHEN 'public' THEN 'registered' ELSE pzone_access END,
              instructions,model_id,capability_packs,coding_execution_mode,limits_json,
              knowloom_kb,knowloom_kbs,dream_time,kind,qca_agent_id,qca_environment_id,
              disclose_knowledge_sources,disclose_code_paths,skills_json,enabled,revision,
              created_at,updated_at FROM agents;
            DROP TABLE agents;
            ALTER TABLE agents_v41 RENAME TO agents;

            CREATE TABLE agent_revisions_v41(
              agent_id TEXT NOT NULL,
              revision INTEGER NOT NULL,
              display_name TEXT NOT NULL,
              pzone_access TEXT NOT NULL DEFAULT 'off' CHECK(pzone_access IN ('off','registered','public')),
              instructions TEXT NOT NULL,
              model_id TEXT NOT NULL,
              capability_packs TEXT NOT NULL,
              coding_execution_mode TEXT NOT NULL DEFAULT 'background',
              limits_json TEXT NOT NULL,
              knowloom_kb TEXT,
              knowloom_kbs TEXT NOT NULL DEFAULT '[]',
              dream_time TEXT,
              kind TEXT NOT NULL DEFAULT 'local',
              qca_agent_id TEXT NOT NULL DEFAULT '',
              qca_environment_id TEXT NOT NULL DEFAULT '',
              disclose_knowledge_sources INTEGER NOT NULL DEFAULT 0,
              disclose_code_paths INTEGER NOT NULL DEFAULT 0,
              skills_json TEXT NOT NULL DEFAULT '[]',
              enabled INTEGER NOT NULL,
              created_at INTEGER NOT NULL,
              PRIMARY KEY(agent_id, revision)
            );
            INSERT INTO agent_revisions_v41(
              agent_id,revision,display_name,pzone_access,instructions,model_id,
              capability_packs,coding_execution_mode,limits_json,knowloom_kb,knowloom_kbs,
              dream_time,kind,qca_agent_id,qca_environment_id,disclose_knowledge_sources,
              disclose_code_paths,skills_json,enabled,created_at
            )
            SELECT agent_id,revision,display_name,
              CASE pzone_access WHEN 'private' THEN 'off' WHEN 'public' THEN 'registered' ELSE pzone_access END,
              instructions,model_id,capability_packs,coding_execution_mode,limits_json,
              knowloom_kb,knowloom_kbs,dream_time,kind,qca_agent_id,qca_environment_id,
              disclose_knowledge_sources,disclose_code_paths,skills_json,enabled,created_at
            FROM agent_revisions;
            DROP TABLE agent_revisions;
            ALTER TABLE agent_revisions_v41 RENAME TO agent_revisions;
          `);
          current = 41;
        }
        if (current === 41) {
          addColumnIfMissing(db, "agents", "thinking_effort", "TEXT DEFAULT NULL");
          addColumnIfMissing(db, "agent_revisions", "thinking_effort", "TEXT DEFAULT NULL");
          current = 42;
        }
        if (current === 42) {
          // Robot delivery targets: widen announcement CHECKs and add robot
          // target columns (spec 2026-09-27). New robot tables come from SCHEMA.
          db.exec(ANNOUNCEMENT_MIGRATION_V43);
          current = 43;
        }
        if (current === 43) {
          addColumnIfMissing(db, "routines", "schedule_json", "TEXT");
          addColumnIfMissing(db, "routines", "owner_json", `TEXT NOT NULL DEFAULT '{"kind":"operator"}'`);
          addColumnIfMissing(db, "routines", "delivery_json", `TEXT NOT NULL DEFAULT '{"kind":"none"}'`);
          addColumnIfMissing(db, "routines", "deleted_at", "INTEGER");
          addColumnIfMissing(db, "automation_jobs", "delivery_json", `TEXT NOT NULL DEFAULT '{"kind":"none"}'`);
          addColumnIfMissing(db, "automation_jobs", "delivery_announcement_id", "TEXT NOT NULL DEFAULT ''");
          addColumnIfMissing(db, "automation_jobs", "delivery_error", "TEXT NOT NULL DEFAULT ''");
          db.exec(ROUTINE_CONTROL_SCHEMA);
          current = 44;
        }
        if (current === 44) {
          addColumnIfMissing(db, "installations", "binding_epoch", "INTEGER NOT NULL DEFAULT 1");
          addColumnIfMissing(db, "runtime_sessions", "bound_epoch", "INTEGER");
          addColumnIfMissing(db, "runtime_sessions", "invalidated_at", "INTEGER");
          const sessions = db.query("SELECT session_scope_id,created_at FROM runtime_sessions").all() as { session_scope_id: string; created_at: number }[];
          for (const session of sessions) {
            const installationId = foregroundInstallationId(session.session_scope_id);
            if (installationId === null) continue;
            const installation = db.query("SELECT 1 FROM installations WHERE installation_id=?").get(installationId);
            const rebound = db.query("SELECT 1 FROM audit WHERE entity_type='installation' AND entity_id=? AND action='installation.rebind' AND created_at>=? LIMIT 1")
              .get(installationId, session.created_at);
            if (installation === null || rebound !== null) {
              db.query("UPDATE runtime_sessions SET invalidated_at=? WHERE session_scope_id=?").run(Date.now(), session.session_scope_id);
            } else {
              db.query("UPDATE runtime_sessions SET bound_epoch=1 WHERE session_scope_id=?").run(session.session_scope_id);
            }
          }
          current = 45;
        }
        if (current === 45) {
          db.exec(ADMISSION_SCHEMA);
          // v45 only considered installation.rebind. Bind/unbind transitions
          // must also fence sessions created before the audit entry.
          const sessions = db.query("SELECT session_scope_id,created_at FROM runtime_sessions").all() as {session_scope_id:string;created_at:number}[];
          for (const session of sessions) {
            const installationId=foregroundInstallationId(session.session_scope_id);
            if (installationId === null) continue;
            const changed=db.query("SELECT 1 FROM audit WHERE entity_type='installation' AND entity_id=? AND (action IN ('installation.rebind','installation.unbind') OR (action='group.bind' AND json_extract(detail_json,'$.revision')>1)) AND created_at>=? LIMIT 1").get(installationId,session.created_at);
            if (changed !== null) db.query("UPDATE runtime_sessions SET invalidated_at=COALESCE(invalidated_at,?) WHERE session_scope_id=?").run(Date.now(),session.session_scope_id);
          }
          current = 46;
        }
        if (current === 46) {
          // Group memory M2 (plan 2.10.2): applied outbox commands, per-run
          // lineage and forget-epoch columns. Existing admissions predate
          // any forget, so their frozen input epoch is exactly 0.
          db.exec(MEMORY_REGISTRY_SCHEMA_V47);
          if (!(db.query("PRAGMA table_info(runtime_sessions)").all() as { name: string }[]).some(c => c.name === "created_forget_epoch")) {
            db.exec("ALTER TABLE runtime_sessions ADD COLUMN created_forget_epoch INTEGER");
          }
          if (!(db.query("PRAGMA table_info(inbox_run_admissions)").all() as { name: string }[]).some(c => c.name === "source_forget_epoch")) {
            db.exec("ALTER TABLE inbox_run_admissions ADD COLUMN source_forget_epoch INTEGER");
            db.exec("UPDATE inbox_run_admissions SET source_forget_epoch=0");
          }
          current = 47;
        }
        if (current === 47) {
          // Group memory M3: stewards. Registry only; no workspace row
          // (legacy_auto included) is touched by this migration.
          db.exec(MEMORY_STEWARDS_SCHEMA_V48);
          current = 48;
        }
        if (current === 48) {
          // Group memory M4 (plan 2.10.2 "M4 升级边界" step 0; the plan's v47).
          // Existing sessions and admissions predate injection tracking.
          db.exec(MEMORY_UPGRADE_MARKERS_SCHEMA_V49);
          const sessionColumns = new Set((db.query("PRAGMA table_info(runtime_sessions)").all() as { name: string }[]).map(c => c.name));
          if (!sessionColumns.has("tracking_mode")) {
            db.exec("ALTER TABLE runtime_sessions ADD COLUMN tracking_mode TEXT NOT NULL DEFAULT 'legacy' CHECK(tracking_mode IN ('legacy','precise'))");
          }
          const admissionColumns = new Set((db.query("PRAGMA table_info(inbox_run_admissions)").all() as { name: string }[]).map(c => c.name));
          if (!admissionColumns.has("admission_format")) {
            db.exec("ALTER TABLE inbox_run_admissions ADD COLUMN admission_format TEXT NOT NULL DEFAULT 'legacy' CHECK(admission_format IN ('legacy','m4'))");
          }
          if (!admissionColumns.has("admission_seq")) db.exec("ALTER TABLE inbox_run_admissions ADD COLUMN admission_seq INTEGER");
          if (!admissionColumns.has("submit_manifest_json")) db.exec("ALTER TABLE inbox_run_admissions ADD COLUMN submit_manifest_json TEXT");
          Registry.onMigrationV49?.(db);
          current = 49;
        }
        if (current === 49) {
          // Group memory M5 (plan 2.10.2 M5; the plan's v48). Every existing
          // installation keeps immediate prompts ("已定默认" 2): the column
          // default is the value, no row is rewritten.
          addColumnIfMissing(db, "installations", "memory_prompts",
            "TEXT NOT NULL DEFAULT 'immediate' CHECK(memory_prompts IN ('immediate','digest','off'))");
          addColumnIfMissing(db, "agents", "memory_model_id", "TEXT DEFAULT NULL");
          addColumnIfMissing(db, "agent_revisions", "memory_model_id", "TEXT DEFAULT NULL");
          // 👎 replies are host messages about an earlier inbox (see enqueueOutbound).
          addColumnIfMissing(db, "outbound", "reply_inbox_id", "TEXT");
          db.exec(ANNOUNCEMENT_MIGRATION_V50);
          current = 50;
        }
        if (current === 50) {
          // Group memory M6: independent host capability grants. Runs from
          // before this step have no grant, so they never see group_memory.
          db.exec(HOST_CAPABILITY_GRANTS_SCHEMA_V51);
          current = 51;
        }
        if (current === 51) {
          // Aerie → VoxLoom robot push via Chat (design 2026-09-28, D1–D5):
          // a token scope for push-intent envelopes, and grant policy that
          // the broker enforces (forced confirmation, pinned destination).
          addColumnIfMissing(db, "account_access_tokens", "push_initiate",
            "INTEGER NOT NULL DEFAULT 0 CHECK (push_initiate IN (0,1))");
          addColumnIfMissing(db, "robot_push_grants", "origin",
            "TEXT NOT NULL DEFAULT 'channel' CHECK (origin IN ('channel','chat_push_intent'))");
          addColumnIfMissing(db, "robot_push_grants", "confirm_always", "INTEGER NOT NULL DEFAULT 0 CHECK (confirm_always IN (0,1))");
          addColumnIfMissing(db, "robot_push_grants", "destination_robot_id", "TEXT");
          current = 52;
        }
        if (current === 52) {
          // Push intents carry no token scope any more: the envelope is a
          // semantic trigger only, so the v52 scope column goes away.
          dropColumnIfPresent(db, "account_access_tokens", "push_initiate");
          current = 53;
        }
        if (current === 53) {
          // Board is a distinct internal channel. Keep historical migrations
          // unchanged and preserve every existing connection identity/value.
          db.exec(`
            ALTER TABLE connections RENAME TO connections_v53;
            CREATE TABLE connections(
              connection_id TEXT PRIMARY KEY,
              provider TEXT NOT NULL CHECK(provider IN ('dingtalk','feishu','workbench','pzone','chat','board')),
              display_name TEXT NOT NULL,
              client_id TEXT NOT NULL,
              robot_code TEXT NOT NULL,
              secret_ref TEXT NOT NULL,
              secret_generation INTEGER NOT NULL,
              enabled INTEGER NOT NULL,
              revision INTEGER NOT NULL,
              health TEXT NOT NULL DEFAULT 'stopped',
              health_detail TEXT NOT NULL DEFAULT '',
              default_agent_id TEXT,
              streaming_card_template_id TEXT,
              coding_card_template_id TEXT,
              streaming_card_content_key TEXT NOT NULL DEFAULT 'content',
              reaction_emotion_id TEXT,
              reaction_background_id TEXT,
              reaction_emoji TEXT,
              health_checked_at INTEGER NOT NULL DEFAULT 0,
              updated_at INTEGER NOT NULL
            );
            INSERT INTO connections(connection_id,provider,display_name,client_id,robot_code,secret_ref,secret_generation,enabled,revision,health,health_detail,default_agent_id,streaming_card_template_id,coding_card_template_id,streaming_card_content_key,reaction_emotion_id,reaction_background_id,reaction_emoji,health_checked_at,updated_at)
              SELECT connection_id,provider,display_name,client_id,robot_code,secret_ref,secret_generation,enabled,revision,health,health_detail,default_agent_id,streaming_card_template_id,coding_card_template_id,streaming_card_content_key,reaction_emotion_id,reaction_background_id,reaction_emoji,health_checked_at,updated_at FROM connections_v53;
            DROP TABLE connections_v53;
          `);
          current = 54;
        }
        if (current === 54) {
          db.exec(ROBOT_SUBSCRIPTION_TABLES_DDL);
          db.exec(ROBOT_OUTBOX_TABLES_DDL);
          current = 55;
        }
        if (current === 55) {
          // Additive public profile: preserve all current and historical records.
          for (const table of ["agents", "agent_revisions"] as const) {
            addColumnIfMissing(db, table, "service_profile_json",
              `TEXT NOT NULL DEFAULT '{"portrait":"engineering","specialty":"","tagline":"","intro":"","example":""}'`);
          }
          current = 56;
        }
        if (current === 56) {
          // Administrator-only installation task mode; existing rows keep today's
          // conversation behaviour through the column default.
          addColumnIfMissing(db, "installations", "task_mode", "TEXT NOT NULL DEFAULT 'conversation'");
          current = 57;
        }
        if (current === 57) {
          // External A2A Agents: additive columns; kind has no CHECK constraint.
          for (const table of ["agents", "agent_revisions"] as const) {
            addColumnIfMissing(db, table, "a2a_card_url", "TEXT NOT NULL DEFAULT ''");
            addColumnIfMissing(db, table, "a2a_auth", "TEXT NOT NULL DEFAULT 'none'");
            addColumnIfMissing(db, table, "a2a_skills_json", "TEXT NOT NULL DEFAULT '[]'");
          }
          current = 58;
        }
        if (current === 58) {
          // Publishing flag for inbound A2A, and A2A-scoped user access tokens.
          for (const table of ["agents", "agent_revisions"] as const) {
            addColumnIfMissing(db, table, "a2a_published", "INTEGER NOT NULL DEFAULT 0 CHECK(a2a_published IN (0,1))");
          }
          const tokenColumns = db.query("PRAGMA table_info(account_access_tokens)").all() as Array<{ name: string }>;
          if (!tokenColumns.some(item => item.name === "agents_json")) {
            // The scope CHECK widens, so rebuild; a fresh registry already has the final shape.
            db.exec(`
              DROP INDEX IF EXISTS account_access_tokens_user;
              ALTER TABLE account_access_tokens RENAME TO account_access_tokens_v58;
              CREATE TABLE account_access_tokens (
                token_id TEXT PRIMARY KEY NOT NULL,
                user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
                token_digest TEXT NOT NULL UNIQUE CHECK (length(token_digest) = 64 AND token_digest NOT GLOB '*[^0-9a-f]*'),
                audience TEXT NOT NULL,
                scope TEXT NOT NULL CHECK (scope IN ('chat','a2a','mcp')),
                preset TEXT NOT NULL DEFAULT 'management' CHECK (preset IN ('usage','management')),
                agents_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(agents_json)),
                created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991),
                expires_at INTEGER NOT NULL CHECK (typeof(expires_at) = 'integer' AND expires_at BETWEEN 0 AND 9007199254740991 AND expires_at > created_at),
                revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1))
              );
              INSERT INTO account_access_tokens(token_id,user_id,token_digest,audience,scope,created_at,expires_at,revoked)
                SELECT token_id,user_id,token_digest,audience,scope,created_at,expires_at,revoked FROM account_access_tokens_v58;
              DROP TABLE account_access_tokens_v58;
              CREATE INDEX IF NOT EXISTS account_access_tokens_user ON account_access_tokens(user_id);
            `);
          }
          current = 59;
        }
        if (current === 59) {
          // Agent teams: both tables are created by SCHEMA above (IF NOT EXISTS); nothing to rebuild or backfill.
          current = 60;
        }
        if (current === 60) {
          // Workbench private-task messages: created by SCHEMA above (IF NOT EXISTS); nothing to rebuild or backfill.
          current = 61;
        }
        if (current === 61) {
          // Account authorization fencing: SCHEMA installs the additive singleton
          // and triggers on user/group tables, which older migrations never rebuild.
          current = 62;
        }
        if (current === 62) {
          // Agent working directories ('[]' parses to the default home entry) and the per-routine write switch.
          for (const table of ["agents", "agent_revisions"] as const) {
            addColumnIfMissing(db, table, "workspace_directories_json", "TEXT NOT NULL DEFAULT '[]'");
          }
          addColumnIfMissing(db, "routines", "workspace_write", "INTEGER NOT NULL DEFAULT 0");
          current = 63;
        }
        if (current === 63) {
          // Per-Agent MCP server mounts (ids of settings `mcpServers` entries; '[]' = none).
          for (const table of ["agents", "agent_revisions"] as const) {
            addColumnIfMissing(db, table, "mcp_servers_json", "TEXT NOT NULL DEFAULT '[]'");
          }
          current = 64;
        }
        if (current === 64) {
          // Group-shared MCP tools per installation ('[]' = none shared).
          addColumnIfMissing(db, "installations", "shared_mcp_json", "TEXT NOT NULL DEFAULT '[]'");
          current = 65;
        }
        if (current === 65) {
          // Audit lookups by entity and action (group-shared write quota and the audit view).
          db.exec("CREATE INDEX IF NOT EXISTS idx_audit_entity_action ON audit(entity_type, entity_id, action, created_at)");
          current = 66;
        }
        if (current === 66) {
          // Group sharing mode, source account and shared plugin ids; installs that already share MCP tools become mode 'mcp'.
          addColumnIfMissing(db, "installations", "group_share_mode", "TEXT NOT NULL DEFAULT 'none'");
          addColumnIfMissing(db, "installations", "share_source_account_id", "TEXT");
          addColumnIfMissing(db, "installations", "shared_plugin_ids_json", "TEXT NOT NULL DEFAULT '[]'");
          db.exec("UPDATE installations SET group_share_mode='mcp' WHERE shared_mcp_json != '[]' AND group_share_mode='none'");
          current = 67;
        }
        if (current === 67) {
          // Three-state web access. The old boolean was effective only together with the operator flag, so the faithful mapping is
          // 1 -> 'inherit' (follows the operator setting) and 0 -> 'off'; web_access_enabled stays for downgrades.
          addColumnIfMissing(db, "installations", "web_access", "TEXT NOT NULL DEFAULT 'inherit'");
          db.exec("UPDATE installations SET web_access='off' WHERE web_access_enabled=0");
          current = 68;
        }
        if (current === 68) {
          // Who changed a configuration (audit actor) and the persisted MCP tool-call audit (every outcome, every tier).
          addColumnIfMissing(db, "audit", "actor_kind", "TEXT");
          addColumnIfMissing(db, "audit", "actor_id", "TEXT");
          db.exec(MCP_AUDIT_DDL);
          current = 69;
        }
        if (current === 69) {
          // app_users (nullable password_hash, origin) was rebuilt by upgradeAppUsersTable before this transaction; account_audit comes from SCHEMA.
          current = 70;
        }
        if (current === 70) {
          // R6-1: one shareSource per installation. Today's mode/source/plugins/shared MCP map 1:1 (none -> NULL); the legacy columns stay,
          // kept in sync by the single writer, for downgrades.
          addColumnIfMissing(db, "installations", "share_source_json", "TEXT");
          const now = Date.now();
          const rows = db.query("SELECT installation_id,group_share_mode,share_source_account_id,shared_plugin_ids_json,shared_mcp_json FROM installations").all() as
            { installation_id: string; group_share_mode: string; share_source_account_id: string | null; shared_plugin_ids_json: string; shared_mcp_json: string }[];
          for (const row of rows) {
            const mode: GroupShareMode = row.group_share_mode === "mcp" || row.group_share_mode === "mcp_shared_only" || row.group_share_mode === "account" ? row.group_share_mode : "none";
            const source = shareSourceFromLegacy({
              mode, sourceAccountId: row.share_source_account_id, pluginIds: parseStringList(row.shared_plugin_ids_json),
              sharedMcp: parseSharedMcp(row.shared_mcp_json), now,
            });
            db.query("UPDATE installations SET share_source_json=? WHERE installation_id=?").run(source === null ? null : JSON.stringify(source), row.installation_id);
          }
          current = 71;
        }
        if (current === 71) {
          // R6-3: persisted audit of delegated shared-plugin calls (principal = the sharer, requester = the member).
          db.exec(PLUGIN_AUDIT_DDL);
          current = 72;
        }
        if (current === 72) {
          // R5: how a DingTalk identity came to be bound. Rows of DingTalk-origin accounts are 'auto'; every row that existed before
          // (a console account's old binding or an R4 link) stays 'legacy' and may be unbound. The challenge table is dropped by SCHEMA.
          addColumnIfMissing(db, "account_dingtalk_bindings", "kind", "TEXT NOT NULL DEFAULT 'legacy' CHECK (kind IN ('auto','linked','legacy'))");
          db.exec("UPDATE account_dingtalk_bindings SET kind='auto' WHERE user_id IN (SELECT user_id FROM app_users WHERE origin='dingtalk')");
          current = 73;
        }
        if (current === 73) {
          // R13: read-only (Q&A) Agents.
          for (const table of ["agents", "agent_revisions"] as const) {
            addColumnIfMissing(db, table, "read_only", "INTEGER NOT NULL DEFAULT 0 CHECK(read_only IN (0,1))");
          }
          current = 74;
        }
        if (current === 74) {
          addColumnIfMissing(db, "installations", "run_policy_json", `TEXT NOT NULL DEFAULT '{"extraPrompt":"","skillMode":"inherit","skills":[]}'`);
          current = 75;
        }
        if (current === 75) {
          // Per-installation Runtime text-wording guards (off by default).
          addColumnIfMissing(db, "installations", "text_guards", "TEXT NOT NULL DEFAULT '{}'");
          current = 76;
        }
        if (current === 76) {
          db.exec(RUN_CONTEXT_MANIFEST_DDL);
          current = 77;
        }
        if (current === 77) {
          db.exec(PENDING_QUESTION_BINDING_DDL);
          current = 78;
        }
        if (current === 78) {
          // Group session merge: a session created with parallel Runs records its limit; NULL is the serial default.
          addColumnIfMissing(db, "runtime_sessions", "max_parallel_runs", "INTEGER");
          current = 79;
        }
        if (current === 79) {
          // Repair of the first v68 step, which mapped a group's old web_access_enabled=0 to 'inherit' (turning web on when the operator flag is on).
          // Provable only for rows that cannot have been created after the 68 migration existed (created before the commit that introduced it,
          // 2026-10-17 12:17 +08:00) and that no one has set since (no installation.web_access audit row of the three-state shape): their
          // stored state is still the pre-68 'off'. Later-created rows with web_access_enabled=0 look identical to a default 'inherit' and are left alone.
          db.exec(`UPDATE installations SET web_access='off'
            WHERE web_access='inherit' AND web_access_enabled=0 AND created_at < 1792210630000
              AND NOT EXISTS (SELECT 1 FROM audit WHERE audit.action='installation.web_access' AND audit.entity_type='installation'
                AND audit.entity_id=installations.installation_id AND audit.detail_json LIKE '%"webAccess":%')`);
          current = 80;
        }
        if (current === 80) {
          // ACCOUNT_SCHEMA creates the durable link/history relation without rewriting any task data.
          current = 81;
        }
        if (current === 81) {
          // QA-lane design S2: 「仅问答」 moves from the Agent (read_only) to the conversation. Every installation bound to a
          // read-only Agent keeps its behaviour as task_mode='answer_only'; the Agent flag is deprecated and stops routing in S4.
          db.query(`UPDATE installations SET task_mode='answer_only', updated_at=?
            WHERE task_mode!='answer_only' AND agent_id IN (SELECT agent_id FROM agents WHERE read_only=1)`).run(Date.now());
          current = 82;
        }
        if (current === 82) {
          // QA-lane S4: the Agent read_only flag is deprecated (accepted, ignored). v82 already moved its meaning to the
          // installations; the stored value is cleared so nothing can read it back as a role.
          db.exec("UPDATE agents SET read_only=0 WHERE read_only=1");
          current = 83;
        }
        if (current === 83) {
          for (const table of ["agents", "agent_revisions"] as const) {
            addColumnIfMissing(db, table, "continuous_task_enabled", "INTEGER NOT NULL DEFAULT 0 CHECK(continuous_task_enabled IN (0,1))");
          }
          current = 84;
        }
        if (current === 84) {
          // K1: knowledge_shares is created by KNOWLEDGE_SHARE_SCHEMA (CREATE TABLE IF NOT EXISTS); no data to move.
          current = 85;
        }
        if (current === 85) {
          // E1: agent_exports is created by AGENT_EXPORT_SCHEMA (CREATE TABLE IF NOT EXISTS); no data to move.
          current = 86;
        }
        if (current === 86) {
          addColumnIfMissing(db, "agents", "backup_model_id", "TEXT DEFAULT NULL");
          addColumnIfMissing(db, "agent_revisions", "backup_model_id", "TEXT DEFAULT NULL");
          current = 87;
        }
        if (current === 87) {
          // Outbound re-claims of an expired `processing` row are counted: the earlier send may have reached the channel.
          addColumnIfMissing(db, "outbound", "resent_after_unknown", "INTEGER NOT NULL DEFAULT 0");
          current = 88;
        }
        if (current === 88) {
          for (const table of ["agents", "agent_revisions"] as const) {
            addColumnIfMissing(db, table, "a2a_cert_pin", "TEXT NOT NULL DEFAULT ''");
            addColumnIfMissing(db, table, "a2a_allow_private", "INTEGER NOT NULL DEFAULT 0 CHECK(a2a_allow_private IN (0,1))");
          }
          addColumnIfMissing(db, "account_access_tokens", "last_used_at", "INTEGER CHECK (last_used_at IS NULL OR typeof(last_used_at) = 'integer')");
          addColumnIfMissing(db, "account_access_tokens", "revoked_at", "INTEGER CHECK (revoked_at IS NULL OR typeof(revoked_at) = 'integer')");
          current = 89;
        }
        if (current === 89) {
          addColumnIfMissing(db, "coding_delivery_schedule", "last_recovery_sequence", "INTEGER NOT NULL DEFAULT 0");
          current = 90;
        }
        if (current === 90) {
          for (const table of ["agents", "agent_revisions"] as const) {
            addColumnIfMissing(db, table, "a2a_peer_public_key", "TEXT NOT NULL DEFAULT ''");
            addColumnIfMissing(db, table, "a2a_relay_url", "TEXT NOT NULL DEFAULT ''");
            addColumnIfMissing(db, table, "a2a_relay_cert_pin", "TEXT NOT NULL DEFAULT ''");
          }
          current = 91;
        }
        if (current !== stored.version) {
          db.query("UPDATE schema_meta SET version=? WHERE singleton=1").run(current);
        }
      }
      // Announcement indexes reference v43 columns; install after migration.
      db.exec(ANNOUNCEMENT_INDEXES_DDL);
      // Install only after old connections have been rebuilt and normalized.
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_connections_client_id
          ON connections(client_id) WHERE provider!='pzone';
        CREATE UNIQUE INDEX IF NOT EXISTS idx_connections_pzone_identity
          ON connections(client_id,robot_code) WHERE provider='pzone';
      `);
    }).exclusive();
    const registry = new Registry(db,path);
    // M4 upgrade boundary step 2: after the migration committed and before
    // any caller (service, tick, CLI) proceeds. A failure leaves the marker
    // missing: precise reuse stays off, DreamScheduler retries, doctor reports.
    try {
      registry.invalidatePreM4Sessions(Date.now());
    } catch {
      // Intentionally non-fatal (plan: "标记不存在时…每次 tick 都重试一次").
    }
    return registry;
  }

  close(): void {
    this.db.close();
  }

  schemaVersion(): number {
    const row = this.db
      .query("SELECT version FROM schema_meta WHERE singleton=1")
      .get() as { version: number };
    return row.version;
  }

  getChannelCursor(connectionId: string, scope: string): number | null {
    const row = this.db
      .query(
        "SELECT value FROM channel_cursors WHERE connection_id=? AND scope=?",
      )
      .get(connectionId, scope) as { value: number } | null;
    return row === null ? null : row.value;
  }

  setChannelCursor(connectionId: string, scope: string, value: number): void {
    this.db
      .query(
        `INSERT INTO channel_cursors(connection_id,scope,value,updated_at)
         VALUES(?,?,?,?)
         ON CONFLICT(connection_id,scope) DO UPDATE SET
           value=excluded.value, updated_at=excluded.updated_at`,
      )
      .run(connectionId, scope, value, Date.now());
  }

  announcements(): AnnouncementStore {
    return new AnnouncementStore(this.db);
  }

  /** Tenant-local messages, running state and approval cards of workbench private-task conversations. */
  workbenchPrivate(): WorkbenchPrivateStore {
    return new WorkbenchPrivateStore(this.db);
  }

  notifyRobots(): NotifyRobotStore {
    return new NotifyRobotStore(this.db);
  }

  executionTargets(): TargetRegistry {
    return new TargetRegistry(this.db);
  }

  opsTasks(now: () => number = Date.now): OpsTaskStore {
    return new OpsTaskStore(this.db, { now });
  }

  taskGrants(authority: TaskGrantAuthority, now: () => number = Date.now): TaskGrantStore {
    return new TaskGrantStore(this.db, { now, authority });
  }

  robotSubscriptions(): RobotSubscriptionStore {
    return new RobotSubscriptionStore(this.db);
  }

  robotOutbox(): RobotOutboxStore {
    return new RobotOutboxStore(this.db);
  }

  /** Compose synchronous domain-store writes; never perform external I/O here. */
  atomic<T>(operation: () => T & (T extends PromiseLike<unknown> ? never : unknown)): T {
    return this.db.transaction(operation).immediate();
  }

  accounts(): AccountStore {
    return new AccountStore(this.db);
  }

  knowledgeOffers(): KnowledgeOfferStore { return new KnowledgeOfferStore(this.db); }

  knowledgeShares(): KnowledgeShareStore {
    return new KnowledgeShareStore(this.db);
  }

  agentExports(): AgentExportStore {
    return new AgentExportStore(this.db);
  }

  /** Internal persistence port for the additive platform and worker chat tables. */
  chatDatabase(): Database {
    return this.db;
  }

  count(table: CountableTable): number {
    if (!COUNTABLE_TABLES.has(table)) throw new Error("unsupported count table");
    const row = this.db.query(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
      count: number;
    };
    return Number(row.count);
  }

  createAgent(input: AgentCreateInput, agentId: string = crypto.randomUUID()): AgentDefinition {
    const parsed = agentCreateSchema.parse(input);
    if (parsed.pzoneAccess !== "off" && !canFrontConversation(parsed)) {
      throw new Error("only Agents that can front a conversation may publish chat access");
    }
    const now = Date.now();
    this.db.transaction(() => {
      assertManagedModelSelection(dirname(this.filePath),parsed);
      this.db
        .query(
          "INSERT INTO agents(agent_id,display_name,instructions,model_id,memory_model_id,thinking_effort,capability_packs,coding_execution_mode,limits_json,knowloom_kb,knowloom_kbs,dream_time,kind,qca_agent_id,qca_environment_id,a2a_card_url,a2a_auth,a2a_skills_json,a2a_cert_pin,a2a_allow_private,a2a_peer_public_key,a2a_relay_url,a2a_relay_cert_pin,a2a_published,disclose_knowledge_sources,disclose_code_paths,skills_json,pzone_access,service_profile_json,workspace_directories_json,mcp_servers_json,continuous_task_enabled,read_only,enabled,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,1,?,?)",
        )
        .run(
          agentId,
          parsed.displayName,
          parsed.instructions,
          parsed.modelId,
          parsed.memoryModelId,
          parsed.thinkingEffort,
          LEGACY_CAPABILITY_PACKS_JSON,
          "background",
          JSON.stringify(parsed.limits),
          parsed.knowloomKbs[0] ?? null,
          JSON.stringify(parsed.knowloomKbs),
          parsed.dreamTime,
          parsed.kind,
          parsed.qcaAgentId,
          parsed.qcaEnvironmentId,
          parsed.a2aCardUrl,
          parsed.a2aAuth,
          JSON.stringify(parsed.a2aSkills),
          parsed.a2aCertPin,
          parsed.a2aAllowPrivate ? 1 : 0,
          parsed.a2aPeerPublicKey,
          parsed.a2aRelayUrl,
          parsed.a2aRelayCertPin,
          parsed.a2aPublished ? 1 : 0,
          parsed.discloseKnowledgeSources ? 1 : 0,
          parsed.discloseCodePaths ? 1 : 0,
          JSON.stringify(parsed.skills),
          parsed.pzoneAccess,
          JSON.stringify(parsed.serviceProfile),
          JSON.stringify(parsed.workspaceDirectories),
          JSON.stringify(parsed.mcpServers),
          parsed.continuousTask.enabled ? 1 : 0,
          parsed.readOnly ? 1 : 0,
          now,
          now,
        );
      this.db.query("UPDATE agents SET backup_model_id=? WHERE agent_id=?").run(parsed.backupModelId, agentId);
      this.#recordCurrentAgentRevision(agentId, now);
    }).immediate();
    return this.getAgent(agentId)!;
  }

  getAgent(agentId: string): AgentDefinition | null {
    const row = this.db.query("SELECT * FROM agents WHERE agent_id=?").get(agentId) as
      | AgentRow
      | null;
    return row === null ? null : agentFromRow(row);
  }

  listAgents(): AgentDefinition[] {
    return (this.db.query("SELECT * FROM agents ORDER BY created_at,agent_id").all() as AgentRow[]).map(
      agentFromRow,
    );
  }

  /* ---- Agent teams (design 2026-10-08 §2.1). Members are replaced wholesale on every update. ---- */
  #teamFromRow(row: TeamRow): AgentTeam {
    const members = (this.db.query("SELECT * FROM agent_team_members WHERE team_id=? ORDER BY position").all(row.team_id) as TeamMemberRow[]).map(member => ({
      ref: { ownerAccountId: member.owner_account_id, agentId: member.agent_id }, role: member.role, brief: member.brief,
      whenToCall: member.when_to_call, expectedOutputs: member.expected_outputs, suggestedWaitSeconds: member.suggested_wait_seconds,
    }));
    return agentTeamSchema.parse({
      teamId: row.team_id, name: row.name, description: row.description, enabled: row.enabled === 1,
      coordinator: { ownerAccountId: row.coordinator_owner_account_id, agentId: row.coordinator_agent_id },
      members, policy: JSON.parse(row.policy_json), instructionsAddendum: row.instructions_addendum,
      revision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at,
    });
  }

  #writeTeamMembers(teamId: string, members: AgentTeamCreate["members"]): void {
    this.db.query("DELETE FROM agent_team_members WHERE team_id=?").run(teamId);
    const insert = this.db.query("INSERT INTO agent_team_members(team_id,position,owner_account_id,agent_id,role,brief,when_to_call,expected_outputs,suggested_wait_seconds) VALUES(?,?,?,?,?,?,?,?,?)");
    members.forEach((member, position) => insert.run(teamId, position, member.ref.ownerAccountId, member.ref.agentId, member.role, member.brief, member.whenToCall, member.expectedOutputs, member.suggestedWaitSeconds));
  }

  createTeam(input: AgentTeamCreateInput): AgentTeam {
    const parsed = agentTeamCreateSchema.parse(input);
    const teamId = crypto.randomUUID();
    const now = Date.now();
    this.db.transaction(() => {
      this.db.query("INSERT INTO agent_teams(team_id,name,description,enabled,coordinator_owner_account_id,coordinator_agent_id,policy_json,instructions_addendum,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,1,?,?)")
        .run(teamId, parsed.name, parsed.description, parsed.enabled ? 1 : 0, parsed.coordinator.ownerAccountId, parsed.coordinator.agentId, JSON.stringify(parsed.policy), parsed.instructionsAddendum, now, now);
      this.#writeTeamMembers(teamId, parsed.members);
    }).immediate();
    return this.getTeam(teamId)!;
  }

  getTeam(teamId: string): AgentTeam | null {
    const row = this.db.query("SELECT * FROM agent_teams WHERE team_id=?").get(teamId) as TeamRow | null;
    return row === null ? null : this.#teamFromRow(row);
  }

  listTeams(): AgentTeam[] {
    return (this.db.query("SELECT * FROM agent_teams ORDER BY created_at,rowid").all() as TeamRow[]).map(row => this.#teamFromRow(row));
  }

  /** Compare-and-swap on `revision`; a stale or unknown team throws RevisionConflictError. `members`, when given, replaces the whole list. */
  updateTeam(teamId: string, expectedRevision: number, patch: Partial<AgentTeamCreateInput>): AgentTeam {
    if (Object.keys(patch).length === 0) throw new Error("Team update requires at least one field");
    return this.db.transaction(() => {
      const current = this.getTeam(teamId);
      if (current === null || current.revision !== expectedRevision) throw new RevisionConflictError(`team ${teamId} revision conflict`);
      const parsed = agentTeamCreateSchema.parse({
        name: patch.name ?? current.name, description: patch.description ?? current.description, enabled: patch.enabled ?? current.enabled,
        coordinator: patch.coordinator ?? current.coordinator, members: patch.members ?? current.members,
        policy: patch.policy === undefined ? current.policy : { ...current.policy, ...patch.policy },
        instructionsAddendum: patch.instructionsAddendum ?? current.instructionsAddendum,
      });
      const changed = this.db.query("UPDATE agent_teams SET name=?,description=?,enabled=?,coordinator_owner_account_id=?,coordinator_agent_id=?,policy_json=?,instructions_addendum=?,revision=revision+1,updated_at=? WHERE team_id=? AND revision=?")
        .run(parsed.name, parsed.description, parsed.enabled ? 1 : 0, parsed.coordinator.ownerAccountId, parsed.coordinator.agentId, JSON.stringify(parsed.policy), parsed.instructionsAddendum, Date.now(), teamId, expectedRevision);
      if (Number(changed.changes) !== 1) throw new RevisionConflictError(`team ${teamId} revision conflict`);
      this.#writeTeamMembers(teamId, parsed.members);
      return this.getTeam(teamId)!;
    }).immediate();
  }

  /** Compare-and-swap on `revision`; a stale or unknown team throws RevisionConflictError and nothing is deleted. */
  deleteTeam(teamId: string, expectedRevision: number): void {
    this.db.transaction(() => {
      const current = this.getTeam(teamId);
      if (current === null || current.revision !== expectedRevision) throw new RevisionConflictError(`team ${teamId} revision conflict`);
      this.db.query("DELETE FROM agent_teams WHERE team_id=? AND revision=?").run(teamId, expectedRevision);
    }).immediate();
  }

  /** Teams (enabled or not, creation order) that the Agent coordinates. `ownerAccountId` omitted = any owner (single-tenant callers). */
  teamsCoordinatedBy(ownerAccountId: string | undefined, agentId: string): AgentTeam[] {
    const rows = ownerAccountId === undefined
      ? this.db.query("SELECT * FROM agent_teams WHERE coordinator_agent_id=? ORDER BY created_at,rowid").all(agentId)
      : this.db.query("SELECT * FROM agent_teams WHERE coordinator_owner_account_id=? AND coordinator_agent_id=? ORDER BY created_at,rowid").all(ownerAccountId, agentId);
    return (rows as TeamRow[]).map(row => this.#teamFromRow(row));
  }

  teamsWithMember(ref: { ownerAccountId: string; agentId: string }): AgentTeam[] {
    const rows = this.db.query("SELECT t.* FROM agent_teams t WHERE t.team_id IN (SELECT team_id FROM agent_team_members WHERE owner_account_id=? AND agent_id=?) ORDER BY t.created_at,t.team_id").all(ref.ownerAccountId, ref.agentId);
    return (rows as TeamRow[]).map(row => this.#teamFromRow(row));
  }

  getAgentRevision(agentId: string, revision: number): AgentDefinition | null {
    const row = this.db
      .query("SELECT * FROM agent_revisions WHERE agent_id=? AND revision=?")
      .get(agentId, revision) as AgentRow | null;
    return row === null ? null : agentFromRow(row);
  }

  updateAgent(
    agentId: string,
    expectedRevision: number,
    patch: Partial<AgentCreateInput>,
    audit?: { action: "agent.update" | "agent.restore"; detail: Record<string, unknown> },
  ): AgentDefinition {
    if (Object.keys(patch).length === 0) {
      throw new Error("Agent update requires at least one field");
    }
    return this.db.transaction(() => {
      const current = this.getAgent(agentId);
      if (current === null || current.revision !== expectedRevision) {
        throw new RevisionConflictError(`agent ${agentId} revision conflict`);
      }
      const parsed = agentCreateSchema.parse({
        displayName: patch.displayName ?? current.displayName,
        serviceProfile: patch.serviceProfile === undefined ? current.serviceProfile : patch.serviceProfile,
        pzoneAccess: patch.pzoneAccess ?? current.pzoneAccess,
        instructions: patch.instructions ?? current.instructions,
        modelId: patch.modelId ?? current.modelId,
        memoryModelId: patch.memoryModelId === undefined ? current.memoryModelId : patch.memoryModelId,
        backupModelId: patch.backupModelId === undefined ? current.backupModelId : patch.backupModelId,
        thinkingEffort: patch.thinkingEffort === undefined ? current.thinkingEffort : patch.thinkingEffort,
        limits:
          patch.limits === undefined
            ? current.limits
            : { ...current.limits, ...patch.limits },
        knowloomKbs: nextKnowloomKbs(current.knowloomKbs, patch),
        dreamTime:
          patch.dreamTime === undefined ? current.dreamTime : patch.dreamTime,
        kind: patch.kind ?? current.kind,
        qcaAgentId: patch.qcaAgentId ?? current.qcaAgentId,
        qcaEnvironmentId: patch.qcaEnvironmentId ?? current.qcaEnvironmentId,
        a2aCardUrl: patch.a2aCardUrl ?? current.a2aCardUrl,
        a2aAuth: patch.a2aAuth ?? current.a2aAuth,
        a2aSkills: patch.a2aSkills ?? current.a2aSkills,
        a2aCertPin: patch.a2aCertPin ?? current.a2aCertPin,
        a2aAllowPrivate: patch.a2aAllowPrivate ?? current.a2aAllowPrivate,
        a2aPeerPublicKey: patch.a2aPeerPublicKey ?? current.a2aPeerPublicKey,
        a2aRelayUrl: patch.a2aRelayUrl ?? current.a2aRelayUrl,
        a2aRelayCertPin: patch.a2aRelayCertPin ?? current.a2aRelayCertPin,
        a2aPublished: patch.a2aPublished ?? current.a2aPublished,
        discloseKnowledgeSources:
          patch.discloseKnowledgeSources ?? current.discloseKnowledgeSources,
        discloseCodePaths: patch.discloseCodePaths ?? current.discloseCodePaths,
        skills: patch.skills ?? current.skills,
        workspaceDirectories: patch.workspaceDirectories ?? current.workspaceDirectories,
        mcpServers: patch.mcpServers ?? current.mcpServers,
        continuousTask: patch.continuousTask ?? current.continuousTask,
        readOnly: patch.readOnly ?? current.readOnly,
      });
      if(current.enabled || patch.modelId!==undefined || patch.memoryModelId!==undefined || patch.backupModelId!==undefined || patch.kind!==undefined) assertManagedModelSelection(dirname(this.filePath),parsed);
      if (parsed.pzoneAccess !== "off" && !canFrontConversation(parsed)) {
        throw new Error("only Agents that can front a conversation may publish chat access");
      }
      if (parsed.kind !== "local" && current.kind === "local") {
        this.#assertAgentFrontsNoConversation(agentId);
      }
      const now = Date.now();
      const changed = this.db
        .query(
          `UPDATE agents
           SET display_name=?,instructions=?,model_id=?,memory_model_id=?,backup_model_id=?,thinking_effort=?,limits_json=?,
               knowloom_kb=?,knowloom_kbs=?,dream_time=?,kind=?,qca_agent_id=?,qca_environment_id=?,a2a_card_url=?,a2a_auth=?,a2a_skills_json=?,a2a_cert_pin=?,a2a_allow_private=?,a2a_peer_public_key=?,a2a_relay_url=?,a2a_relay_cert_pin=?,a2a_published=?,
               disclose_knowledge_sources=?,disclose_code_paths=?,skills_json=?,pzone_access=?,service_profile_json=?,workspace_directories_json=?,mcp_servers_json=?,continuous_task_enabled=?,read_only=?,
               revision=revision+1,updated_at=?
           WHERE agent_id=? AND revision=?`,
        )
        .run(
          parsed.displayName,
          parsed.instructions,
          parsed.modelId,
          parsed.memoryModelId,
          parsed.backupModelId,
          parsed.thinkingEffort,
          JSON.stringify(parsed.limits),
          parsed.knowloomKbs[0] ?? null,
          JSON.stringify(parsed.knowloomKbs),
          parsed.dreamTime,
          parsed.kind,
          parsed.qcaAgentId,
          parsed.qcaEnvironmentId,
          parsed.a2aCardUrl,
          parsed.a2aAuth,
          JSON.stringify(parsed.a2aSkills),
          parsed.a2aCertPin,
          parsed.a2aAllowPrivate ? 1 : 0,
          parsed.a2aPeerPublicKey,
          parsed.a2aRelayUrl,
          parsed.a2aRelayCertPin,
          parsed.a2aPublished ? 1 : 0,
          parsed.discloseKnowledgeSources ? 1 : 0,
          parsed.discloseCodePaths ? 1 : 0,
          JSON.stringify(parsed.skills),
          parsed.pzoneAccess,
          JSON.stringify(parsed.serviceProfile),
          JSON.stringify(parsed.workspaceDirectories),
          JSON.stringify(parsed.mcpServers),
          parsed.continuousTask.enabled ? 1 : 0,
          parsed.readOnly ? 1 : 0,
          now,
          agentId,
          expectedRevision,
        );
      if (Number(changed.changes) !== 1) {
        throw new RevisionConflictError(`agent ${agentId} revision conflict`);
      }
      this.#recordCurrentAgentRevision(agentId, now);
      const updated = this.getAgent(agentId)!;
      if (audit !== undefined) this.audit(audit.action, "agent", agentId, { ...audit.detail, revision: updated.revision });
      return updated;
    }).immediate();
  }

  /** Deletion only: remove one self reference without revalidating unrelated
   * model/skill configuration. Stale editors still conflict and history survives. */
  detachDeletedKnowledge(agentId: string, expectedRevision: number, kbId: string): void {
    if (!isBareKbId(kbId)) throw new Error("expected a self knowledge base");
    this.db.transaction(() => {
      const agent = this.getAgent(agentId);
      if (agent === null || agent.revision !== expectedRevision) throw new RevisionConflictError(`agent ${agentId} revision conflict`);
      if (!agent.knowloomKbs.includes(kbId)) return;
      const remaining = agent.knowloomKbs.filter(id => id !== kbId), now = Date.now();
      const changed = this.db.query("UPDATE agents SET knowloom_kb=?,knowloom_kbs=?,revision=revision+1,updated_at=? WHERE agent_id=? AND revision=?")
        .run(remaining[0] ?? null, JSON.stringify(remaining), now, agentId, expectedRevision);
      if (changed.changes !== 1) throw new RevisionConflictError(`agent ${agentId} revision conflict`);
      this.#recordCurrentAgentRevision(agentId, now);
      this.audit("agent.update", "agent", agentId, { source: "knowledge.delete", kbId, revision: expectedRevision + 1 });
    }).immediate();
  }

  /** Newest first, plus one extra older row (when it exists) so the caller can diff the oldest returned revision. */
  agentRevisionHistory(agentId: string, limit: number): Array<{ revision: number; createdAt: number; definition: AgentDefinition; source: string | null }> {
    const rows = this.db
      .query("SELECT * FROM agent_revisions WHERE agent_id=? ORDER BY revision DESC LIMIT ?")
      .all(agentId, limit + 1) as Array<AgentRow & { created_at: number }>;
    const sources = new Map<number, string>();
    const audits = this.db
      .query("SELECT detail_json FROM audit WHERE entity_type='agent' AND entity_id=? AND action IN ('agent.update','agent.restore') ORDER BY created_at")
      .all(agentId) as Array<{ detail_json: string }>;
    for (const row of audits) {
      try {
        const detail = JSON.parse(row.detail_json) as { revision?: unknown; source?: unknown };
        if (typeof detail.revision === "number" && typeof detail.source === "string") sources.set(detail.revision, detail.source);
      } catch { /* unreadable audit detail carries no source */ }
    }
    return rows.map(row => ({
      revision: Number(row.revision), createdAt: Number(row.created_at), definition: agentFromRow(row),
      source: sources.get(Number(row.revision)) ?? null,
    }));
  }

  /** Remove only the live definition. Historical revisions and task records remain readable. */
  deleteAgent(agentId: string, expectedRevision: number): void {
    this.accounts();
    this.db.transaction(() => {
      const agent = this.getAgent(agentId);
      if (agent === null || agent.revision !== expectedRevision) throw new RevisionConflictError(`agent ${agentId} revision conflict`);
      if (agent.enabled) throw new Error("agent_delete_enabled");
      const references = [
        "SELECT 1 FROM installations WHERE agent_id=? AND state IN ('active','paused') LIMIT 1",
        "SELECT 1 FROM connections WHERE default_agent_id=? LIMIT 1",
        "SELECT 1 FROM agent_teams WHERE coordinator_agent_id=? LIMIT 1",
        "SELECT 1 FROM agent_team_members WHERE agent_id=? LIMIT 1",
        "SELECT 1 FROM account_group_agents WHERE agent_id=? LIMIT 1",
        "SELECT 1 FROM routines WHERE agent_id=? AND deleted_at IS NULL LIMIT 1",
      ];
      if (references.some(sql => this.db.query(sql).get(agentId) !== null)) throw new Error("agent_delete_referenced");
      this.db.query("DELETE FROM agents WHERE agent_id=? AND revision=?").run(agentId, expectedRevision);
    }).immediate();
  }

  setAgentEnabled(
    agentId: string,
    enabled: boolean,
    expectedRevision: number,
  ): AgentDefinition {
    return this.db.transaction(() => {
      if(enabled){const agent=this.getAgent(agentId);if(agent)assertManagedModelSelection(dirname(this.filePath),agent);}
      const now = Date.now();
      const changed = this.db
        .query(
          "UPDATE agents SET enabled=?,revision=revision+1,updated_at=? WHERE agent_id=? AND revision=?",
        )
        .run(enabled ? 1 : 0, now, agentId, expectedRevision);
      if (Number(changed.changes) !== 1) {
        throw new RevisionConflictError(`agent ${agentId} revision conflict`);
      }
      this.#recordCurrentAgentRevision(agentId, now);
      return this.getAgent(agentId)!;
    }).immediate();
  }

  #assertAgentFrontsNoConversation(agentId: string): void {
    const installation = this.db
      .query(
        "SELECT COUNT(*) AS count FROM installations WHERE agent_id=? AND state IN ('active','paused')",
      )
      .get(agentId) as { count: number };
    if (Number(installation.count) > 0) {
      throw new Error(
        `agent ${agentId} still fronts a conversation and cannot become a remote Agent`,
      );
    }
    const connection = this.db
      .query("SELECT COUNT(*) AS count FROM connections WHERE default_agent_id=?")
      .get(agentId) as { count: number };
    if (Number(connection.count) > 0) {
      throw new Error(
        `agent ${agentId} is a connection's default Agent and cannot become a remote Agent`,
      );
    }
  }

  #recordCurrentAgentRevision(agentId: string, createdAt: number): void {
    this.db
      .query(
        `INSERT INTO agent_revisions(
           agent_id,revision,display_name,instructions,model_id,memory_model_id,backup_model_id,thinking_effort,
           capability_packs,coding_execution_mode,limits_json,knowloom_kb,knowloom_kbs,dream_time,
           kind,qca_agent_id,qca_environment_id,a2a_card_url,a2a_auth,a2a_skills_json,a2a_cert_pin,a2a_allow_private,a2a_peer_public_key,a2a_relay_url,a2a_relay_cert_pin,a2a_published,disclose_knowledge_sources,disclose_code_paths,skills_json,pzone_access,service_profile_json,workspace_directories_json,mcp_servers_json,continuous_task_enabled,read_only,
           enabled,created_at
         )
         SELECT agent_id,revision,display_name,instructions,model_id,memory_model_id,backup_model_id,thinking_effort,
                capability_packs,coding_execution_mode,limits_json,knowloom_kb,knowloom_kbs,dream_time,
                kind,qca_agent_id,qca_environment_id,a2a_card_url,a2a_auth,a2a_skills_json,a2a_cert_pin,a2a_allow_private,a2a_peer_public_key,a2a_relay_url,a2a_relay_cert_pin,a2a_published,disclose_knowledge_sources,disclose_code_paths,skills_json,pzone_access,service_profile_json,workspace_directories_json,mcp_servers_json,continuous_task_enabled,read_only,
                enabled,?
         FROM agents WHERE agent_id=?`,
      )
      .run(createdAt, agentId);
  }

  createCodingWorkspace(input: {
    displayName: string;
    rootPath: string;
  }): CodingWorkspaceDefinition {
    const displayName = input.displayName.trim();
    const requestedRoot = input.rootPath.trim();
    if (displayName === "") throw new Error("coding workspace name is required");
    if (!isAbsolute(requestedRoot)) {
      throw new Error("coding workspace path must be absolute");
    }
    const rootPath = realpathSync(requestedRoot);
    if (!lstatSync(rootPath).isDirectory()) {
      throw new Error("coding workspace path must be a directory");
    }
    const codingWorkspaceId = crypto.randomUUID();
    const now = Date.now();
    this.db
      .query(
        `INSERT INTO coding_workspaces(
           coding_workspace_id,display_name,root_path,enabled,revision,created_at,updated_at
         ) VALUES(?,?,?,1,1,?,?)`,
      )
      .run(codingWorkspaceId, displayName, rootPath, now, now);
    return this.getCodingWorkspace(codingWorkspaceId)!;
  }

  getCodingWorkspace(codingWorkspaceId: string): CodingWorkspaceDefinition | null {
    const row = this.db
      .query("SELECT * FROM coding_workspaces WHERE coding_workspace_id=?")
      .get(codingWorkspaceId) as CodingWorkspaceRow | null;
    return row === null ? null : codingWorkspaceFromRow(row);
  }

  listCodingWorkspaces(): CodingWorkspaceDefinition[] {
    return (this.db
      .query("SELECT * FROM coding_workspaces ORDER BY created_at,coding_workspace_id")
      .all() as CodingWorkspaceRow[]).map(codingWorkspaceFromRow);
  }

  setCodingWorkspaceEnabled(
    codingWorkspaceId: string,
    enabled: boolean,
    expectedRevision: number,
  ): CodingWorkspaceDefinition {
    const changed = this.db
      .query(
        `UPDATE coding_workspaces
         SET enabled=?,revision=revision+1,updated_at=?
         WHERE coding_workspace_id=? AND revision=?`,
      )
      .run(enabled ? 1 : 0, Date.now(), codingWorkspaceId, expectedRevision);
    if (Number(changed.changes) !== 1) {
      throw new RevisionConflictError("coding workspace revision conflict");
    }
    return this.getCodingWorkspace(codingWorkspaceId)!;
  }

  ensureLocalExecutionNode(
    displayName = "Local VoxLoom node",
    now = Date.now(),
  ): ExecutionNode {
    const existing = this.db
      .query("SELECT * FROM execution_nodes WHERE is_local=1")
      .get() as ExecutionNodeRow | null;
    if (existing !== null) {
      this.db
        .query(
          "UPDATE execution_nodes SET last_heartbeat_at=?,updated_at=? WHERE node_id=?",
        )
        .run(now, now, existing.node_id);
      return this.getExecutionNode(existing.node_id)!;
    }
    const parsed = executionNodeCreateSchema.parse({
      displayName,
      labels: ["local", process.platform, process.arch],
      maxConcurrentRuns: 1,
    });
    const nodeId = crypto.randomUUID();
    this.db
      .query(
        `INSERT INTO execution_nodes(
           node_id,display_name,labels_json,max_concurrent_runs,is_local,
           enabled,revision,last_heartbeat_at,created_at,updated_at
         ) VALUES(?,?,?,?,1,1,1,?,?,?)`,
      )
      .run(
        nodeId,
        parsed.displayName,
        JSON.stringify(parsed.labels),
        parsed.maxConcurrentRuns,
        now,
        now,
        now,
      );
    this.audit("execution_node.create", "execution_node", nodeId, {
      local: true,
    });
    return this.getExecutionNode(nodeId)!;
  }

  getLocalExecutionNode(): ExecutionNode | null {
    const row = this.db
      .query("SELECT * FROM execution_nodes WHERE is_local=1")
      .get() as ExecutionNodeRow | null;
    return row === null ? null : executionNodeFromRow(row);
  }

  getExecutionNode(nodeId: string): ExecutionNode | null {
    const row = this.db
      .query("SELECT * FROM execution_nodes WHERE node_id=?")
      .get(nodeId) as ExecutionNodeRow | null;
    return row === null ? null : executionNodeFromRow(row);
  }

  listExecutionNodes(): ExecutionNode[] {
    return (this.db
      .query("SELECT * FROM execution_nodes ORDER BY created_at,node_id")
      .all() as ExecutionNodeRow[]).map(executionNodeFromRow);
  }

  updateExecutionNode(
    nodeId: string,
    expectedRevision: number,
    patch: Partial<ExecutionNodeCreate>,
  ): ExecutionNode {
    const current = this.getExecutionNode(nodeId);
    if (current === null || current.revision !== expectedRevision) {
      throw new RevisionConflictError("execution node revision conflict");
    }
    const parsed = executionNodeCreateSchema.parse({
      displayName: patch.displayName ?? current.displayName,
      labels: patch.labels ?? current.labels,
      maxConcurrentRuns:
        patch.maxConcurrentRuns ?? current.maxConcurrentRuns,
    });
    const changed = this.db
      .query(
        `UPDATE execution_nodes
         SET display_name=?,labels_json=?,max_concurrent_runs=?,
             revision=revision+1,updated_at=?
         WHERE node_id=? AND revision=?`,
      )
      .run(
        parsed.displayName,
        JSON.stringify(parsed.labels),
        parsed.maxConcurrentRuns,
        Date.now(),
        nodeId,
        expectedRevision,
      );
    if (Number(changed.changes) !== 1) {
      throw new RevisionConflictError("execution node revision conflict");
    }
    return this.getExecutionNode(nodeId)!;
  }

  setExecutionNodeEnabled(
    nodeId: string,
    enabled: boolean,
    expectedRevision: number,
  ): ExecutionNode {
    const changed = this.db
      .query(
        `UPDATE execution_nodes SET enabled=?,revision=revision+1,updated_at=?
         WHERE node_id=? AND revision=?`,
      )
      .run(enabled ? 1 : 0, Date.now(), nodeId, expectedRevision);
    if (Number(changed.changes) !== 1) {
      throw new RevisionConflictError("execution node revision conflict");
    }
    return this.getExecutionNode(nodeId)!;
  }

  heartbeatExecutionNode(nodeId: string, now: number): ExecutionNode {
    const changed = this.db
      .query(
        "UPDATE execution_nodes SET last_heartbeat_at=?,updated_at=? WHERE node_id=?",
      )
      .run(now, now, nodeId);
    if (Number(changed.changes) !== 1) throw new Error("execution node not found");
    return this.getExecutionNode(nodeId)!;
  }

  createWorkspacePool(input: WorkspacePoolCreate): WorkspacePool {
    const parsed = workspacePoolCreateSchema.parse(input);
    if (this.getExecutionNode(parsed.nodeId) === null) {
      throw new Error("execution node not found");
    }
    if (!isAbsolute(parsed.rootPath)) {
      throw new Error("workspace pool path must be absolute");
    }
    const rootPath = realpathSync(parsed.rootPath);
    if (!lstatSync(rootPath).isDirectory()) {
      throw new Error("workspace pool path must be a directory");
    }
    const workspacePoolId = crypto.randomUUID();
    const now = Date.now();
    this.db
      .query(
        `INSERT INTO workspace_pools(
           workspace_pool_id,node_id,display_name,root_path,labels_json,
           max_concurrent_leases,enabled,revision,created_at,updated_at
         ) VALUES(?,?,?,?,?,?,1,1,?,?)`,
      )
      .run(
        workspacePoolId,
        parsed.nodeId,
        parsed.displayName,
        rootPath,
        JSON.stringify(parsed.labels),
        parsed.maxConcurrentLeases,
        now,
        now,
      );
    this.audit("workspace_pool.create", "workspace_pool", workspacePoolId, {
      nodeId: parsed.nodeId,
    });
    return this.getWorkspacePool(workspacePoolId)!;
  }

  ensureDefaultWorkspacePool(nodeId: string, rootPath: string): WorkspacePool {
    mkdirSync(rootPath, { recursive: true });
    const canonical = realpathSync(rootPath);
    const existing = this.db
      .query("SELECT * FROM workspace_pools WHERE root_path=?")
      .get(canonical) as WorkspacePoolRow | null;
    if (existing !== null) return workspacePoolFromRow(existing);
    return this.createWorkspacePool({
      nodeId,
      displayName: "Default local workspaces",
      rootPath: canonical,
      labels: ["local", "managed"],
      maxConcurrentLeases: 1,
    });
  }

  getWorkspacePool(workspacePoolId: string): WorkspacePool | null {
    const row = this.db
      .query("SELECT * FROM workspace_pools WHERE workspace_pool_id=?")
      .get(workspacePoolId) as WorkspacePoolRow | null;
    return row === null ? null : workspacePoolFromRow(row);
  }

  listWorkspacePools(): WorkspacePool[] {
    return (this.db
      .query("SELECT * FROM workspace_pools ORDER BY created_at,workspace_pool_id")
      .all() as WorkspacePoolRow[]).map(workspacePoolFromRow);
  }

  updateWorkspacePool(
    workspacePoolId: string,
    expectedRevision: number,
    patch: Partial<Omit<WorkspacePoolCreate, "nodeId" | "rootPath">>,
  ): WorkspacePool {
    const current = this.getWorkspacePool(workspacePoolId);
    if (current === null || current.revision !== expectedRevision) {
      throw new RevisionConflictError("workspace pool revision conflict");
    }
    const parsed = workspacePoolCreateSchema.parse({
      nodeId: current.nodeId,
      rootPath: current.rootPath,
      displayName: patch.displayName ?? current.displayName,
      labels: patch.labels ?? current.labels,
      maxConcurrentLeases:
        patch.maxConcurrentLeases ?? current.maxConcurrentLeases,
    });
    const changed = this.db
      .query(
        `UPDATE workspace_pools
         SET display_name=?,labels_json=?,max_concurrent_leases=?,
             revision=revision+1,updated_at=?
         WHERE workspace_pool_id=? AND revision=?`,
      )
      .run(
        parsed.displayName,
        JSON.stringify(parsed.labels),
        parsed.maxConcurrentLeases,
        Date.now(),
        workspacePoolId,
        expectedRevision,
      );
    if (Number(changed.changes) !== 1) {
      throw new RevisionConflictError("workspace pool revision conflict");
    }
    return this.getWorkspacePool(workspacePoolId)!;
  }

  setWorkspacePoolEnabled(
    workspacePoolId: string,
    enabled: boolean,
    expectedRevision: number,
  ): WorkspacePool {
    const changed = this.db
      .query(
        `UPDATE workspace_pools SET enabled=?,revision=revision+1,updated_at=?
         WHERE workspace_pool_id=? AND revision=?`,
      )
      .run(enabled ? 1 : 0, Date.now(), workspacePoolId, expectedRevision);
    if (Number(changed.changes) !== 1) {
      throw new RevisionConflictError("workspace pool revision conflict");
    }
    return this.getWorkspacePool(workspacePoolId)!;
  }

  createRoutine(input: RoutineCreateInput, now = Date.now()): Routine {
    return this.db.transaction(() => {
      const parsed = routineCreateSchema.parse({ ...input, schedule: input.schedule === undefined ? undefined : normalizeRoutineSchedule(input.schedule, now) });
      const agent = this.getAgent(parsed.agentId);
      if (agent === null || !agent.enabled) throw new Error("active Agent not found");
      if (parsed.workspacePoolId !== null && this.getWorkspacePool(parsed.workspacePoolId) === null) {
        throw new Error("workspace pool not found");
      }
      const routineId = crypto.randomUUID();
      const nextRunAt = parsed.schedule ? nextRoutineOccurrence(parsed.schedule, now) : parsed.firstRunAt;
      if (nextRunAt === null) throw new Error("schedule has no future occurrence");
      this.db.query(
        `INSERT INTO routines(
           routine_id,display_name,agent_id,message,every_seconds,
           workspace_pool_id,enabled,revision,next_run_at,last_enqueued_at,
           schedule_json,owner_json,delivery_json,workspace_write,created_at,updated_at
         ) VALUES(?,?,?,?,?,?,1,1,?,NULL,?,?,?,?,?,?)`,
      ).run(
        routineId, parsed.displayName, parsed.agentId, parsed.message,
        parsed.everySeconds, parsed.workspacePoolId, nextRunAt,
        parsed.schedule ? JSON.stringify(parsed.schedule) : null,
        JSON.stringify(parsed.owner ?? { kind: "operator" }),
        JSON.stringify(parsed.delivery ?? { kind: "none" }), parsed.workspaceWrite ? 1 : 0, now, now,
      );
      this.audit("routine.create", "routine", routineId, { agentId: parsed.agentId, everySeconds: parsed.everySeconds });
      return this.getRoutine(routineId)!;
    }).immediate();
  }

  getRoutine(routineId: string): Routine | null {
    const row = this.db
      .query("SELECT * FROM routines WHERE routine_id=?")
      .get(routineId) as RoutineRow | null;
    return row === null ? null : routineFromRow(row);
  }

  listRoutines(input: {
    includeDeleted?: boolean;
    limit?: number;
    offset?: number;
    summary?: boolean;
    owner?: { agentId: string; installationId: string; senderId: string };
  } = {}): Routine[] {
    const [limit, offset] = automationListPagination(input);
    const conditions: string[] = input.includeDeleted ? [] : ["deleted_at IS NULL"];
    const parameters: (string | number)[] = [];
    if (input.owner !== undefined) {
      conditions.push("agent_id=?", "json_extract(owner_json,'$.kind')='conversation'",
        "json_extract(owner_json,'$.installationId')=?", "json_extract(owner_json,'$.senderId')=?");
      parameters.push(input.owner.agentId, input.owner.installationId, input.owner.senderId);
    }
    // Do not cut raw text before caller-side redaction: a partial secret could
    // evade exact matching. Summary lists omit task text instead of previewing it.
    const projection = input.summary
      ? `routine_id,display_name,agent_id,'' AS message,every_seconds,workspace_pool_id,
         enabled,revision,next_run_at,last_enqueued_at,schedule_json,owner_json,delivery_json,workspace_write,
         deleted_at,created_at,updated_at,message!='' AS message_truncated`
      : "*";
    return (this.db.query(
      `SELECT ${projection} FROM routines ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
       ORDER BY created_at,routine_id LIMIT ? OFFSET ?`,
    ).all(...parameters, limit, offset) as RoutineRow[]).map(routineFromRow);
  }

  updateRoutine(
    routineId: string,
    expectedRevision: number,
    patch: Partial<Omit<RoutineCreate, "firstRunAt" | "owner">> & { nextRunAt?: number },
    now = Date.now(),
  ): Routine {
    return this.db.transaction(() => {
      const current = this.getRoutine(routineId);
      if (current === null || current.revision !== expectedRevision) throw new RevisionConflictError("routine revision conflict");
      if (current.deletedAt !== null) throw new Error("routine is deleted");
      if (Object.hasOwn(patch, "owner")) throw new Error("routine owner is immutable");
      const parsed = routineCreateSchema.parse({
        displayName: patch.displayName ?? current.displayName,
        agentId: patch.agentId ?? current.agentId,
        message: patch.message ?? current.message,
        everySeconds: patch.everySeconds ?? current.everySeconds,
        workspacePoolId: patch.workspacePoolId === undefined ? current.workspacePoolId : patch.workspacePoolId,
        firstRunAt: patch.nextRunAt ?? current.nextRunAt,
        // Do not revalidate a stored once/interval start against today's clock.
        schedule: patch.schedule === undefined ? undefined : normalizeRoutineSchedule(patch.schedule, now),
        delivery: patch.delivery ?? current.delivery,
        workspaceWrite: patch.workspaceWrite ?? current.workspaceWrite,
      });
      const agent = this.getAgent(parsed.agentId);
      if (agent === null || !agent.enabled) {
        throw new Error("background routines require an active Agent");
      }
      if (parsed.workspacePoolId !== null && this.getWorkspacePool(parsed.workspacePoolId) === null) throw new Error("workspace pool not found");
      const schedule = parsed.schedule ?? current.schedule;
      const scheduleChanged = JSON.stringify(schedule) !== JSON.stringify(current.schedule);
      const nextRunAt = scheduleChanged && schedule ? nextRoutineOccurrence(schedule, now) : parsed.firstRunAt;
      if (nextRunAt === null) throw new Error("schedule has no future occurrence");
      const obsolete = scheduleChanged || parsed.agentId !== current.agentId || parsed.message !== current.message ||
        parsed.everySeconds !== current.everySeconds || parsed.workspacePoolId !== current.workspacePoolId ||
        nextRunAt !== current.nextRunAt || JSON.stringify(parsed.delivery) !== JSON.stringify(current.delivery) ||
        parsed.workspaceWrite !== current.workspaceWrite;
      const changed = this.db.query(
        `UPDATE routines SET display_name=?,agent_id=?,message=?,every_seconds=?,
          workspace_pool_id=?,next_run_at=?,schedule_json=?,delivery_json=?,workspace_write=?,last_enqueued_at=?,
          revision=revision+1,updated_at=? WHERE routine_id=? AND revision=? AND deleted_at IS NULL`,
      ).run(parsed.displayName, parsed.agentId, parsed.message, parsed.everySeconds,
        parsed.workspacePoolId, nextRunAt, schedule ? JSON.stringify(schedule) : null,
        JSON.stringify(parsed.delivery), parsed.workspaceWrite ? 1 : 0, scheduleChanged ? null : current.lastEnqueuedAt,
        now, routineId, expectedRevision);
      if (Number(changed.changes) !== 1) throw new RevisionConflictError("routine revision conflict");
      if (obsolete) this.#cancelQueuedRoutineJobs(routineId, "routine configuration changed", now);
      return this.getRoutine(routineId)!;
    }).immediate();
  }

  setRoutineEnabled(routineId: string, enabled: boolean, expectedRevision: number): Routine {
    return this.db.transaction(() => {
      const now = Date.now();
      const changed = this.db.query(
        `UPDATE routines SET enabled=?,revision=revision+1,updated_at=?
         WHERE routine_id=? AND revision=? AND deleted_at IS NULL`,
      ).run(enabled ? 1 : 0, now, routineId, expectedRevision);
      if (Number(changed.changes) !== 1) throw new RevisionConflictError("routine revision conflict or deleted");
      if (!enabled) this.#cancelQueuedRoutineJobs(routineId, "routine paused", now);
      return this.getRoutine(routineId)!;
    }).immediate();
  }

  deleteRoutine(routineId: string, expectedRevision: number): Routine {
    return this.db.transaction(() => {
      const now = Date.now();
      const changed = this.db.query(
        `UPDATE routines SET enabled=0,deleted_at=?,revision=revision+1,updated_at=?
         WHERE routine_id=? AND revision=? AND deleted_at IS NULL`,
      ).run(now, now, routineId, expectedRevision);
      if (Number(changed.changes) !== 1) throw new RevisionConflictError("routine revision conflict or deleted");
      this.#cancelQueuedRoutineJobs(routineId, "routine deleted", now);
      return this.getRoutine(routineId)!;
    }).immediate();
  }

  #cancelQueuedRoutineJobs(routineId: string, reason: string, now: number): void {
    this.db.query(
      `UPDATE automation_jobs SET status='cancelled',error_text=?,revision=revision+1,completed_at=?,updated_at=?
       WHERE routine_id=? AND status='queued'`,
    ).run(reason, now, now, routineId);
  }

  #activeRoutineJob(routineId: string): AutomationJob | null {
    const row = this.db.query(
      `SELECT * FROM automation_jobs WHERE routine_id=? AND status IN ('queued','running')
       ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END,created_at,job_id LIMIT 1`,
    ).get(routineId) as AutomationJobRow | null;
    return row ? automationJobFromRow(row) : null;
  }

  recordRoutineGrant(input: Omit<RoutineRunGrant, "createdAt"> & { createdAt?: number }): RoutineRunGrant {
    return this.db.transaction(() => {
      const current = this.getRoutineGrant(input.clientRequestId);
      if (current !== null) {
        if (current.agentId !== input.agentId || current.agentRevision !== input.agentRevision ||
            current.installationId !== input.installationId || current.senderId !== input.senderId ||
            current.requestText !== input.requestText) throw new Error("routine grant identity conflict");
        return current;
      }
      const grant: RoutineRunGrant = { ...input, createdAt: input.createdAt ?? Date.now() };
      if ([grant.clientRequestId, grant.agentId, grant.installationId, grant.senderId].some((id) => typeof id !== "string" || id.trim() === "")) throw new Error("routine grant identity is required");
      if (!Number.isSafeInteger(grant.createdAt) || grant.createdAt < 0 || !Number.isSafeInteger(grant.agentRevision) || grant.agentRevision < 1) throw new Error("invalid routine grant");
      this.db.query("INSERT INTO routine_run_grants(client_request_id,grant_json,created_at) VALUES(?,?,?)").run(grant.clientRequestId, JSON.stringify(grant), grant.createdAt);
      return grant;
    }).immediate();
  }

  getRoutineGrant(clientRequestId: string): RoutineRunGrant | null {
    const row = this.db.query("SELECT grant_json FROM routine_run_grants WHERE client_request_id=?").get(clientRequestId) as { grant_json: string } | null;
    return row ? JSON.parse(row.grant_json) as RoutineRunGrant : null;
  }

  pruneRoutineGrants(before: number): void {
    this.db.query("DELETE FROM routine_run_grants WHERE created_at<?").run(before);
  }

  createRoutineRequest(input: RoutineRequestCreate): RoutineRequest {
    return this.db.transaction(() => {
      const existing = this.db.query("SELECT * FROM routine_requests WHERE command_id=?").get(input.commandId) as RoutineRequestRow | null;
      if (existing !== null) {
        if (existing.installation_id !== input.installationId || existing.sender_id !== input.senderId || existing.agent_id !== input.agentId) throw new Error("routine request identity conflict");
        return routineRequestFromRow(existing);
      }
      if ([input.commandId, input.agentId, input.installationId, input.senderId, input.confirmCode].some((id) => typeof id !== "string" || id.trim() === "")) throw new Error("routine request identity and code are required");
      if (!Number.isSafeInteger(input.now) || input.now < 0 || !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= input.now) throw new Error("invalid routine request expiry");
      if (input.payload === null || typeof input.payload !== "object" || Array.isArray(input.payload)) throw new Error("routine request payload must be an object");
      const requestId = input.requestId ?? crypto.randomUUID();
      this.db.query(
        `INSERT INTO routine_requests(request_id,command_id,agent_id,installation_id,sender_id,sender_display_name,
           operation,payload_json,confirm_code,status,created_at,expires_at,next_prompt_at)
         VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?,?)`,
      ).run(requestId, input.commandId, input.agentId, input.installationId, input.senderId, input.senderDisplayName,
        input.operation, JSON.stringify(input.payload), input.confirmCode, input.now, input.expiresAt, input.now);
      return this.getRoutineRequest(requestId)!;
    }).immediate();
  }

  getRoutineRequest(requestId: string): RoutineRequest | null {
    const row = this.db.query("SELECT * FROM routine_requests WHERE request_id=?").get(requestId) as RoutineRequestRow | null;
    return row ? routineRequestFromRow(row) : null;
  }

  findRoutineRequestByCode(input: { installationId: string; senderId: string; code: string }): RoutineRequest | null {
    const row = this.db.query(
      `SELECT * FROM routine_requests WHERE installation_id=? AND sender_id=? AND confirm_code=?
       ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END,created_at DESC,request_id DESC LIMIT 1`,
    ).get(input.installationId, input.senderId, input.code) as RoutineRequestRow | null;
    return row ? routineRequestFromRow(row) : null;
  }

  listPendingRoutineRequests(now: number, limit = 5): RoutineRequest[] {
    return (this.db.query(
      `SELECT * FROM routine_requests WHERE status='pending' AND expires_at>?
       AND prompted_at IS NULL AND next_prompt_at<=? ORDER BY next_prompt_at,created_at,request_id LIMIT ?`,
    ).all(now, now, Math.max(0, Math.floor(limit))) as RoutineRequestRow[]).map(routineRequestFromRow);
  }

  claimRoutineRequestPrompt(requestId: string, now: number, leaseMs: number): number | null {
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw new Error("invalid prompt lease");
    const reserved = this.db.query(
      `UPDATE routine_requests SET next_prompt_at=?,prompt_attempts=prompt_attempts+1
       WHERE request_id=? AND status='pending' AND expires_at>? AND prompted_at IS NULL AND next_prompt_at<=?
       RETURNING prompt_attempts`,
    ).get(now + leaseMs, requestId, now, now) as { prompt_attempts: number } | null;
    return reserved?.prompt_attempts ?? null;
  }

  recordRoutineRequestPrompt(input: { requestId: string; expectedAttempt: number; now: number; outcome: "sent" | "retry" | "failed"; nextAt?: number }): void {
    // Only the current reservation may settle; an expired worker cannot alter
    // a successor's lease or mark its confirmation prompt as already sent.
    this.db.query(
      `UPDATE routine_requests SET prompted_at=?,next_prompt_at=?
       WHERE request_id=? AND status='pending' AND prompted_at IS NULL AND expires_at>?
       AND prompt_attempts=?`,
    ).run(input.outcome === "retry" ? null : input.now, input.nextAt ?? input.now,
      input.requestId, input.now, input.expectedAttempt);
  }

  expireRoutineRequests(now: number): void {
    this.db.query("UPDATE routine_requests SET status='expired' WHERE status='pending' AND expires_at<=?").run(now);
  }

  resolveRoutineRequest(
    input: { requestId: string; installationId: string; senderId: string; decision: "confirm" | "cancel"; now: number },
    apply: (request: RoutineRequest) => { routineId: string; jobId?: string },
  ): RoutineRequest {
    return this.db.transaction(() => {
      const request = this.getRoutineRequest(input.requestId);
      if (request === null) throw new Error("routine request not found");
      if (request.installationId !== input.installationId || request.senderId !== input.senderId) throw new Error("routine request identity mismatch");
      if (request.status !== "pending") return request;
      if (request.expiresAt <= input.now) {
        this.db.query("UPDATE routine_requests SET status='expired' WHERE request_id=? AND status='pending'").run(request.requestId);
      } else if (input.decision === "cancel") {
        this.db.query("UPDATE routine_requests SET status='cancelled' WHERE request_id=? AND status='pending'").run(request.requestId);
      } else {
        const result = apply(request);
        if (!result || typeof result.routineId !== "string" || !result.routineId || (result.jobId !== undefined && typeof result.jobId !== "string")) throw new Error("invalid routine request result");
        this.db.query("UPDATE routine_requests SET status='confirmed',result_json=? WHERE request_id=? AND status='pending'").run(JSON.stringify(result), request.requestId);
      }
      return this.getRoutineRequest(request.requestId)!;
    }).immediate();
  }

  materializeDueRoutines(now: number): AutomationJob[] {
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid routine time");
    return this.db.transaction(() => {
      const due = this.db
        .query(
          `SELECT * FROM routines
           WHERE enabled=1 AND deleted_at IS NULL AND next_run_at<=?
           ORDER BY next_run_at,created_at,routine_id`,
        )
        .all(now) as RoutineRow[];
      const jobs: AutomationJob[] = [];
      for (const row of due) {
        const routine = routineFromRow(row);
        if (routine.schedule?.kind === "once" && routine.lastEnqueuedAt !== null) continue;
        const active = this.#activeRoutineJob(routine.routineId);
        // A busy once is deferred, not consumed. Recurring schedules advance
        // even while busy so a long run cannot build a catch-up queue.
        if (active !== null && routine.schedule?.kind === "once") continue;
        const nextRunAt = routine.schedule
          ? nextRoutineOccurrence(routine.schedule, now) ?? routine.nextRunAt
          : routine.nextRunAt + (Math.floor(Math.max(0, now - routine.nextRunAt) / (routine.everySeconds * 1_000)) + 1) * routine.everySeconds * 1_000;
        if (active !== null) {
          this.db.query("UPDATE routines SET next_run_at=?,updated_at=? WHERE routine_id=?").run(nextRunAt, now, routine.routineId);
          continue;
        }
        const agent = this.getAgent(routine.agentId);
        const jobId = crypto.randomUUID();
        const scheduledFor = routine.nextRunAt;
        const runnable =
          agent !== null &&
          agent.enabled;
        this.db
          .query(
            `INSERT OR IGNORE INTO automation_jobs(
               job_id,routine_id,routine_revision,agent_id,agent_revision,
               message,requested_workspace_pool_id,status,attempt_count,
               scheduled_for,available_at,error_text,created_at,completed_at,updated_at,delivery_json
             ) VALUES(?,?,?,?,?,?,?, ?,0,?,?,?, ?,?,?,?)`,
          )
          .run(
            jobId,
            routine.routineId,
            routine.revision,
            routine.agentId,
            agent?.revision ?? 0,
            routine.message,
            routine.workspacePoolId,
            runnable ? "queued" : "failed",
            scheduledFor,
            scheduledFor,
            runnable ? "" : "routine Agent is unavailable",
            now,
            runnable ? null : now,
            now,
            JSON.stringify(routine.delivery),
          );
        this.db
          .query(
            `UPDATE routines SET next_run_at=?,last_enqueued_at=?,updated_at=?
             WHERE routine_id=?`,
          )
          .run(nextRunAt, scheduledFor, now, routine.routineId);
        const job = this.getAutomationJob(jobId);
        if (job !== null) jobs.push(job);
      }
      return jobs;
    }).immediate();
  }

  enqueueRoutineNow(routineId: string, now = Date.now(), expectedRevision?: number): AutomationJob {
    return this.db.transaction(() => {
      const routine = this.getRoutine(routineId);
      if (routine === null) throw new Error("routine not found");
      if (expectedRevision !== undefined && routine.revision !== expectedRevision) throw new RevisionConflictError("routine revision conflict");
      if (routine.deletedAt !== null || !routine.enabled) throw new Error("routine is deleted or paused");
      const active = this.#activeRoutineJob(routineId);
      if (active !== null) return active;
      if (routine.schedule?.kind === "once" && routine.lastEnqueuedAt !== null) {
        const latest = this.db.query("SELECT * FROM automation_jobs WHERE routine_id=? ORDER BY created_at DESC,scheduled_for DESC LIMIT 1").get(routineId) as AutomationJobRow | null;
        if (latest?.status === "completed") return automationJobFromRow(latest);
      }
      const agent = this.getAgent(routine.agentId);
      if (
        agent === null ||
        !agent.enabled
      ) {
        throw new Error("routine Agent is unavailable");
      }
      const latest = this.db
        .query(
          `SELECT MAX(scheduled_for) AS scheduled_for FROM automation_jobs
           WHERE routine_id=?`,
        )
        .get(routineId) as { scheduled_for: number | null };
      const scheduledFor = Math.max(now, (latest.scheduled_for ?? now - 1) + 1);
      const jobId = crypto.randomUUID();
      this.db
        .query(
          `INSERT INTO automation_jobs(
             job_id,routine_id,routine_revision,agent_id,agent_revision,
             message,requested_workspace_pool_id,status,attempt_count,
             scheduled_for,available_at,created_at,updated_at,delivery_json
           ) VALUES(?,?,?,?,?,?,?,'queued',0,?,?,?,?,?)`,
        )
        .run(
          jobId,
          routine.routineId,
          routine.revision,
          routine.agentId,
          agent.revision,
          routine.message,
          routine.workspacePoolId,
          scheduledFor,
          now,
          now,
          now,
          JSON.stringify(routine.delivery),
        );
      if (routine.schedule?.kind === "once") {
        this.db.query("UPDATE routines SET last_enqueued_at=?,updated_at=? WHERE routine_id=?").run(now, now, routineId);
      }
      return this.getAutomationJob(jobId)!;
    }).immediate();
  }

  getAutomationJob(jobId: string): AutomationJob | null {
    const row = this.db
      .query("SELECT * FROM automation_jobs WHERE job_id=?")
      .get(jobId) as AutomationJobRow | null;
    return row === null ? null : automationJobFromRow(row);
  }

  listAutomationJobs(input: {
    routineId?: string | null;
    status?: AutomationJob["status"] | null;
    limit?: number;
    offset?: number;
    summary?: boolean;
  } = {}): AutomationJob[] {
    const [limit, offset] = automationListPagination(input);
    const conditions: string[] = [];
    const parameters: (string | number)[] = [];
    if (input.routineId != null) {
      conditions.push("routine_id=?");
      parameters.push(input.routineId);
    }
    if (input.status != null) {
      conditions.push("status=?");
      parameters.push(input.status);
    }
    // Large result bodies never cross the SQLite boundary for history summaries.
    // Keep complete errors so the service can redact before clipping public text.
    const projection = input.summary
      ? `job_id,routine_id,routine_revision,agent_id,agent_revision,'' AS message,
         requested_workspace_pool_id,delivery_json,delivery_announcement_id,delivery_error,
         status,revision,attempt_count,lease_owner,lease_until,scheduled_for,available_at,
         '' AS result_text,error_text,created_at,started_at,completed_at,updated_at,
         message!='' AS message_truncated,0 AS error_text_truncated`
      : "*";
    return (this.db.query(
      `SELECT ${projection} FROM automation_jobs ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
       ORDER BY created_at DESC,job_id DESC LIMIT ? OFFSET ?`,
    ).all(...parameters, limit, offset) as AutomationJobRow[]).map(automationJobFromRow);
  }

  listUnpublishedAutomationJobs(limit = 10): AutomationJob[] {
    return (this.db.query(
      `SELECT * FROM automation_jobs WHERE status IN ('completed','failed')
       AND json_extract(delivery_json,'$.kind')!='none'
       AND delivery_announcement_id='' AND delivery_error=''
       ORDER BY completed_at,created_at,job_id LIMIT ?`,
    ).all(Math.max(0, Math.floor(limit))) as AutomationJobRow[]).map(automationJobFromRow);
  }

  recordAutomationDelivery(jobId: string, expectedAttempt: number, announcementId: string, error = ""): boolean {
    // Manual retry reuses jobId, so both first settlement and identical replay
    // must be fenced by the attempt the publisher actually observed.
    const changed = this.db.query(
      `UPDATE automation_jobs SET delivery_announcement_id=?,delivery_error=?
       WHERE job_id=? AND attempt_count=? AND status IN ('completed','failed')
       AND ((delivery_announcement_id='' AND delivery_error='')
         OR (delivery_announcement_id=? AND delivery_error=?))`,
    ).run(announcementId, error, jobId, expectedAttempt, announcementId, error);
    return Number(changed.changes) === 1;
  }

  planAutomationJob(jobId: string, nodeId: string, now = Date.now()): ResourcePlan {
    const job = this.getAutomationJob(jobId);
    if (job === null) throw new Error("automation job not found");
    const node = this.getExecutionNode(nodeId);
    if (node === null || !node.enabled) {
      return { jobId, runnable: false, reason: "execution node is unavailable", nodeId, workspacePoolId: null };
    }
    const activeNodeLeases = Number(
      (this.db
        .query(
          `SELECT COUNT(*) AS count FROM resource_leases
           WHERE node_id=? AND state='active' AND lease_until>?`,
        )
        .get(nodeId, now) as { count: number }).count,
    );
    if (activeNodeLeases >= node.maxConcurrentRuns) {
      return { jobId, runnable: false, reason: "execution node is at capacity", nodeId, workspacePoolId: null };
    }
    const recoveryLease = job.status === "running" ? this.getActiveResourceLease(jobId) : null;
    const requestedPoolId = recoveryLease?.workspacePoolId ?? job.requestedWorkspacePoolId;
    const pools = (this.db
      .query(
        `SELECT * FROM workspace_pools
         WHERE node_id=? AND enabled=1 ORDER BY created_at,workspace_pool_id`,
      )
      .all(nodeId) as WorkspacePoolRow[]).map(workspacePoolFromRow);
    for (const pool of pools) {
      if (
        requestedPoolId !== null &&
        pool.workspacePoolId !== requestedPoolId
      ) continue;
      const activePoolLeases = Number(
        (this.db
          .query(
            `SELECT COUNT(*) AS count FROM resource_leases
             WHERE workspace_pool_id=? AND state='active' AND lease_until>?`,
          )
          .get(pool.workspacePoolId, now) as { count: number }).count,
      );
      if (activePoolLeases < pool.maxConcurrentLeases) {
        return {
          jobId,
          runnable: true,
          reason: "resource lease is available",
          nodeId,
          workspacePoolId: pool.workspacePoolId,
        };
      }
    }
    return {
      jobId,
      runnable: false,
      reason:
        job.requestedWorkspacePoolId === null
          ? "no workspace pool has capacity"
          : "requested workspace pool is unavailable",
      nodeId,
      workspacePoolId: null,
    };
  }

  claimAutomationJob(
    workerId: string,
    nodeId: string,
    now: number,
    leaseMs: number,
  ): ClaimedAutomationJob | null {
    if (workerId.trim() === "") throw new Error("automation worker is required");
    return this.db.transaction(() => {
      this.heartbeatExecutionNode(nodeId, now);
      const candidates = this.db
        .query(
          `SELECT * FROM automation_jobs
           WHERE available_at<=? AND (
             status='queued' OR (status='running' AND lease_until<?)
           ) ORDER BY available_at,created_at,job_id`,
        )
        .all(now, now) as AutomationJobRow[];
      for (const row of candidates) {
        const job = automationJobFromRow(row);
        if (job.status === "queued") {
          const routine = this.getRoutine(job.routineId);
          const agent = this.getAgent(job.agentId);
          const reason = routine === null || routine.deletedAt !== null ? "routine deleted" : !routine.enabled ? "routine paused" :
            agent === null || !agent.enabled ? "routine Agent is unavailable" : null;
          if (reason !== null) {
            this.#cancelQueuedRoutineJobs(job.routineId, reason, now);
            continue;
          }
        }
        if (this.db.query("SELECT 1 FROM automation_jobs WHERE routine_id=? AND job_id!=? AND status='running' LIMIT 1").get(job.routineId, job.jobId)) continue;
        const previous = this.getActiveResourceLease(job.jobId);
        // Respect either side of a live lease, even if persisted timestamps
        // became inconsistent. An expired attempt recovers its same workspace.
        if (previous !== null && previous.leaseUntil > now) continue;
        const plan = this.planAutomationJob(job.jobId, nodeId, now);
        if (!plan.runnable || plan.workspacePoolId === null) continue;
        const pool = this.getWorkspacePool(plan.workspacePoolId)!;
        const recovery = job.status === "running" ? previous : null;
        const leaseId = recovery?.leaseId ?? crypto.randomUUID();
        const allocationId = recovery?.allocationId ?? crypto.randomUUID();
        const allocationPath = recovery?.allocationPath ?? join(pool.rootPath, `run-${allocationId}`);
        const leaseUntil = now + leaseMs;
        const changed = this.db
          .query(
            `UPDATE automation_jobs
             SET status='running',revision=revision+1,
                 attempt_count=attempt_count+1,lease_owner=?,
                 lease_until=?,started_at=COALESCE(started_at,?),updated_at=?
             WHERE job_id=? AND (
               status='queued' OR (status='running' AND lease_until<?)
             )`,
          )
          .run(workerId, leaseUntil, now, now, job.jobId, now);
        if (Number(changed.changes) !== 1) continue;
        this.db
          .query(
            `INSERT INTO resource_leases(
               lease_id,job_id,node_id,workspace_pool_id,allocation_id,
               allocation_path,lease_owner,lease_until,state,created_at,updated_at
             ) VALUES(?,?,?,?,?,?,?,?, 'active',?,?)
             ON CONFLICT(lease_id) DO UPDATE SET
               lease_owner=excluded.lease_owner,lease_until=excluded.lease_until,
               state='active',updated_at=excluded.updated_at`,
          )
          .run(
            leaseId,
            job.jobId,
            nodeId,
            pool.workspacePoolId,
            allocationId,
            allocationPath,
            workerId,
            leaseUntil,
            now,
            now,
          );
        return {
          job: this.getAutomationJob(job.jobId)!,
          lease: this.getResourceLease(leaseId)!,
        };
      }
      return null;
    }).immediate();
  }

  heartbeatAutomationJob(
    jobId: string,
    workerId: string,
    now: number,
    leaseMs: number,
  ): void {
    this.db.transaction(() => {
      const leaseUntil = now + leaseMs;
      const changed = this.db
        .query(
          `UPDATE automation_jobs SET lease_until=?,updated_at=?
           WHERE job_id=? AND status='running' AND lease_owner=?`,
        )
        .run(leaseUntil, now, jobId, workerId);
      if (Number(changed.changes) !== 1) {
        throw new PersistenceConflictError("automation job lease lost");
      }
      this.db
        .query(
          `UPDATE resource_leases SET lease_until=?,updated_at=?
           WHERE job_id=? AND lease_owner=? AND state='active'`,
        )
        .run(leaseUntil, now, jobId, workerId);
      this.heartbeatExecutionNode(
        this.getActiveResourceLease(jobId)!.nodeId,
        now,
      );
    }).immediate();
  }

  completeAutomationJob(
    jobId: string,
    workerId: string,
    resultText: string,
    now: number,
  ): AutomationJob {
    return this.#finishAutomationJob(jobId, workerId, "completed", resultText, "", now);
  }

  failAutomationJob(
    jobId: string,
    workerId: string,
    errorText: string,
    now: number,
  ): AutomationJob {
    return this.#finishAutomationJob(jobId, workerId, "failed", "", errorText, now);
  }

  cancelAutomationJob(
    jobId: string,
    expectedRevision: number,
    now = Date.now(),
  ): AutomationJob {
    return this.db.transaction(() => {
      const current = this.getAutomationJob(jobId);
      if (current === null || current.revision !== expectedRevision) {
        throw new RevisionConflictError("automation job revision conflict");
      }
      if (current.status === "cancelled") return current;
      if (current.status !== "queued") {
        throw new Error("only a queued automation job can be cancelled");
      }
      const changed = this.db
        .query(
          `UPDATE automation_jobs
           SET status='cancelled',revision=revision+1,completed_at=?,updated_at=?
           WHERE job_id=? AND revision=? AND status='queued'`,
        )
        .run(now, now, jobId, expectedRevision);
      if (Number(changed.changes) !== 1) {
        throw new RevisionConflictError("automation job revision conflict");
      }
      this.audit("automation_job.cancelled", "automation_job", jobId, {});
      return this.getAutomationJob(jobId)!;
    }).immediate();
  }

  retryAutomationJob(
    jobId: string,
    expectedRevision: number,
    now = Date.now(),
  ): AutomationJob {
    return this.db.transaction(() => {
      const current = this.getAutomationJob(jobId);
      if (current === null || current.revision !== expectedRevision) {
        throw new RevisionConflictError("automation job revision conflict");
      }
      if (current.status !== "failed" && current.status !== "cancelled") {
        throw new Error("only a failed or cancelled automation job can be retried");
      }
      const routine = this.getRoutine(current.routineId);
      if (routine === null || !routine.enabled || routine.deletedAt !== null) throw new Error("routine is deleted or paused");
      if (this.#activeRoutineJob(current.routineId) !== null) throw new Error("routine already has an active job");
      const changed = this.db
        .query(
          `UPDATE automation_jobs
           SET status='queued',revision=revision+1,lease_owner=NULL,
               lease_until=NULL,available_at=?,result_text='',error_text='',
               delivery_announcement_id='',delivery_error='',
               started_at=NULL,completed_at=NULL,updated_at=?
           WHERE job_id=? AND revision=? AND status IN ('failed','cancelled')`,
        )
        .run(now, now, jobId, expectedRevision);
      if (Number(changed.changes) !== 1) {
        throw new RevisionConflictError("automation job revision conflict");
      }
      this.audit("automation_job.retry", "automation_job", jobId, {});
      return this.getAutomationJob(jobId)!;
    }).immediate();
  }

  getResourceLease(leaseId: string): ResourceLease | null {
    const row = this.db
      .query("SELECT * FROM resource_leases WHERE lease_id=?")
      .get(leaseId) as ResourceLeaseRow | null;
    return row === null ? null : resourceLeaseFromRow(row);
  }

  getActiveResourceLease(jobId: string): ResourceLease | null {
    const row = this.db
      .query(
        `SELECT * FROM resource_leases
         WHERE job_id=? AND state='active' ORDER BY created_at DESC LIMIT 1`,
      )
      .get(jobId) as ResourceLeaseRow | null;
    return row === null ? null : resourceLeaseFromRow(row);
  }

  listResourceLeases(input: { jobId?: string | null } = {}): ResourceLease[] {
    const rows = this.db
      .query("SELECT * FROM resource_leases ORDER BY created_at DESC,lease_id DESC")
      .all() as ResourceLeaseRow[];
    return rows
      .map(resourceLeaseFromRow)
      .filter((lease) => input.jobId == null || lease.jobId === input.jobId);
  }

  private assertConnectionIdentityAvailable(
    input: Pick<ChannelConnection, "provider" | "clientId" | "robotCode">,
    exceptConnectionId?: string,
  ): void {
    const identity = channelConnectionIdentity(input);
    if (this.listConnections().some((item) =>
      item.connectionId !== exceptConnectionId && channelConnectionIdentity(item) === identity
    )) {
      throw new Error(input.provider === "pzone"
        ? "PZone bot handle already exists for this gateway"
        : input.provider === "feishu"
        ? "Feishu App ID already exists"
        : input.provider === "workbench"
        ? "Workbench client ID already exists"
        : "DingTalk ClientID already exists");
    }
  }

  createConnection(input: {
    connectionId?: string;
    provider?: Provider;
    displayName: string;
    clientId: string;
    robotCode: string;
    secretRef: string;
    secretGeneration: number;
  }): ChannelConnection {
    const values = Object.fromEntries(
      Object.entries(input).map(([key, value]) => [
        key,
        typeof value === "string" ? value.trim() : value,
      ]),
    ) as typeof input;
    const provider: Provider = values.provider ?? "dingtalk";
    if (provider === "pzone") values.clientId = normalizePzoneBaseUrl(values.clientId);
    if (
      !values.displayName ||
      !values.clientId ||
      !values.robotCode ||
      !values.secretRef ||
      !Number.isInteger(values.secretGeneration) ||
      values.secretGeneration < 1
    ) {
      throw new Error(provider === "pzone" ? "invalid PZone connection (bot handle and credentials are required)" : "invalid DingTalk connection");
    }
    this.assertConnectionIdentityAvailable({ ...values, provider });
    // Only DingTalk needs a tenant-configured streaming template; the other
    // providers use their built-in presentation implementations.
    const streamingCardTemplateId = provider === "feishu"
      ? "cardkit"
      : provider === "workbench"
      ? "workbench-stream"
      : provider === "pzone"
      ? "pzone-stream"
      : provider === "chat"
      ? "chat-stream"
      : null;
    const reactionEmoji = provider === "feishu"
      ? "Typing"
      : provider === "workbench" || provider === "chat"
      ? null
      : "👀";
    const connectionId = values.connectionId || crypto.randomUUID();
    this.db
      .query(
        "INSERT INTO connections(connection_id,provider,display_name,client_id,robot_code,secret_ref,secret_generation,enabled,revision,health,health_detail,streaming_card_template_id,reaction_emoji,updated_at) VALUES(?,?,?,?,?,?,?,1,1,'stopped','',?,?,?)",
      )
      .run(
        connectionId,
        provider,
        values.displayName,
        values.clientId,
        values.robotCode,
        values.secretRef,
        values.secretGeneration,
        streamingCardTemplateId,
        reactionEmoji,
        Date.now(),
      );
    return this.getConnection(connectionId)!;
  }

  getConnection(connectionId: string): ChannelConnection | null {
    const row = this.db
      .query("SELECT * FROM connections WHERE connection_id=?")
      .get(connectionId) as ConnectionRow | null;
    return row === null ? null : connectionFromRow(row);
  }

  listConnections(): ChannelConnection[] {
    return (this.db
      .query("SELECT * FROM connections ORDER BY updated_at,connection_id")
      .all() as ConnectionRow[]).map(connectionFromRow);
  }

  setConnectionEnabled(
    connectionId: string,
    enabled: boolean,
    expectedRevision: number,
  ): ChannelConnection {
    const changed = this.db
      .query(
        "UPDATE connections SET enabled=?,revision=revision+1,updated_at=? WHERE connection_id=? AND revision=?",
      )
      .run(enabled ? 1 : 0, Date.now(), connectionId, expectedRevision);
    if (Number(changed.changes) !== 1) {
      throw new RevisionConflictError(`connection ${connectionId} revision conflict`);
    }
    return this.getConnection(connectionId)!;
  }

  configureConnection(
    connectionId: string,
    configuration: {
      defaultAgentId: string | null;
      displayName?: string;
      clientId?: string;
      robotCode?: string;
      secretGeneration?: number;
      streamingCardTemplateId: string | null;
      codingCardTemplateId?: string | null;
      streamingCardContentKey: string;
      reactionEmoji?: string | null;
    },
    expectedRevision: number,
  ): ChannelConnection {
    return this.db.transaction(() => {
      const defaultAgentId = configuration.defaultAgentId?.trim() || null;
      const contentKey = configuration.streamingCardContentKey.trim();
      const current = this.getConnection(connectionId);
      if (current === null) throw new Error(`connection ${connectionId} not found`);
      const templateId = configuration.streamingCardTemplateId?.trim() ||
        (current.provider === "pzone" ? "pzone-stream" : null);
      const codingTemplateId = configuration.codingCardTemplateId === undefined
        ? current.codingCardTemplateId
        : configuration.codingCardTemplateId?.trim() || null;
      const displayName =
        configuration.displayName === undefined
          ? current.displayName
          : configuration.displayName.trim();
      const rawClientId = configuration.clientId ?? current.clientId;
      const clientId = current.provider === "pzone"
        ? normalizePzoneBaseUrl(rawClientId)
        : rawClientId.trim();
      const reactionEmoji =
        configuration.reactionEmoji === undefined
          ? current.reactionEmoji
          : configuration.reactionEmoji?.trim() || null;
      const robotCode =
        configuration.robotCode === undefined
          ? current.robotCode
          : configuration.robotCode.trim();
      const secretGeneration =
        configuration.secretGeneration === undefined
          ? current.secretGeneration
          : configuration.secretGeneration;
      if (displayName === "" || displayName.length > 200) {
        throw new Error("invalid DingTalk connection name");
      }
      if (clientId === "" || clientId.length > 500) {
        throw new Error(current.provider === "pzone" ? "invalid PZone base URL" : "invalid DingTalk ClientID");
      }
      if (robotCode === "" || robotCode.length > 500) {
        throw new Error(current.provider === "pzone" ? "invalid PZone bot handle" : "invalid DingTalk robot code");
      }
      this.assertConnectionIdentityAvailable({ ...current, clientId, robotCode }, connectionId);
      if (
        !Number.isInteger(secretGeneration) ||
        secretGeneration < 1
      ) {
        throw new Error("invalid DingTalk credential generation");
      }
      if (!/^[A-Za-z][A-Za-z0-9_.-]{0,99}$/.test(contentKey)) {
        throw new Error("invalid streaming card content key");
      }
      if (templateId !== null && templateId.length > 500) {
        throw new Error("invalid streaming card template id");
      }
      if (codingTemplateId !== null && codingTemplateId.length > 500) {
        throw new Error("invalid coding card template id");
      }
      if (reactionEmoji !== null && reactionEmoji.length > 64) {
        throw new Error("invalid DingTalk reaction emoji");
      }
      if (defaultAgentId !== null) {
        const agent = this.getAgent(defaultAgentId);
        if (agent === null || !agent.enabled) {
          throw new Error("active default Agent not found");
        }
        assertConversationFacadeAgent(agent, "a connection's default Agent");
      }
      const changed = this.db
        .query(
          `UPDATE connections
           SET display_name=?,client_id=?,robot_code=?,secret_generation=?,
               default_agent_id=?,streaming_card_template_id=?,coding_card_template_id=?,
               streaming_card_content_key=?,reaction_emoji=?,
               revision=revision+1,updated_at=?
           WHERE connection_id=? AND revision=?`,
        )
        .run(
          displayName,
          clientId,
          robotCode,
          secretGeneration,
          defaultAgentId,
          templateId,
          codingTemplateId,
          contentKey,
          reactionEmoji,
          Date.now(),
          connectionId,
          expectedRevision,
        );
      if (Number(changed.changes) !== 1) {
        throw new RevisionConflictError(`connection ${connectionId} revision conflict`);
      }
      const connection = this.getConnection(connectionId)!;
      this.audit("connection.configure", "connection", connectionId, {
        displayName,
        clientId,
        robotCode,
        secretGeneration,
        defaultAgentId,
        hasStreamingCardTemplate: templateId !== null,
        hasCodingCardTemplate: codingTemplateId !== null,
        streamingCardContentKey: contentKey,
        hasReactionEmotion: reactionEmoji !== null,
        revision: connection.revision,
      });
      return connection;
    }).immediate();
  }

  updateConnectionHealth(connectionId: string, health: ChannelConnection["healthState"], detail: string): void {
    const now = Date.now();
    const changed = this.db
      .query("UPDATE connections SET health=?,health_detail=?,health_checked_at=?,updated_at=? WHERE connection_id=?")
      .run(health, detail.slice(0, 2_000), now, now, connectionId);
    if (Number(changed.changes) !== 1) throw new Error(`connection ${connectionId} not found`);
  }

  deleteConnection(connectionId: string, expectedRevision: number): void {
    this.db.transaction(() => {
      const current = this.getConnection(connectionId);
      if (current === null) throw new Error(`connection ${connectionId} not found`);
      const bound = this.db
        .query("SELECT COUNT(*) AS count FROM installations WHERE connection_id=? AND state IN ('active','paused')")
        .get(connectionId) as { count: number };
      if (Number(bound.count) > 0) {
        throw new Error(`connection ${connectionId} still has bound conversations; unbind before deleting`);
      }
      this.db.query("DELETE FROM installation_repository_bindings WHERE installation_id IN (SELECT installation_id FROM installations WHERE connection_id=?)").run(connectionId);
      this.db.query("DELETE FROM installation_memory_stewards WHERE installation_id IN (SELECT installation_id FROM installations WHERE connection_id=?)").run(connectionId);
      this.db.query("DELETE FROM installations WHERE connection_id=?").run(connectionId);
      this.db.query("DELETE FROM agent_announcement_delivery_schedule WHERE connection_id=?").run(connectionId);
      this.db.query("DELETE FROM outbound WHERE connection_id=?").run(connectionId);
      this.db.query("DELETE FROM inbox WHERE connection_id=?").run(connectionId);
      this.db.query("DELETE FROM discovered_conversations WHERE connection_id=?").run(connectionId);
      this.db.query("DELETE FROM channel_cursors WHERE connection_id=?").run(connectionId);
      const changed = this.db
        .query("DELETE FROM connections WHERE connection_id=? AND revision=?")
        .run(connectionId, expectedRevision);
      if (Number(changed.changes) !== 1) {
        throw new RevisionConflictError(`connection ${connectionId} revision conflict`);
      }
      this.audit("connection.delete", "connection", connectionId, {
        provider: current.provider,
        displayName: current.displayName,
        revision: current.revision,
      });
    }).immediate();
  }

  discover(input: {
    provider: Provider;
    connectionId: string;
    conversationId: string;
    conversationKind: ChannelEvent["conversationKind"];
    displayName: string;
    seenAt: number;
  }): DiscoveredConversation {
    this.db
      .query(
        `INSERT INTO discovered_conversations(provider,connection_id,conversation_id,conversation_kind,display_name,first_seen_at,last_seen_at)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(provider,connection_id,conversation_id) DO UPDATE SET
           conversation_kind=excluded.conversation_kind,
           display_name=CASE WHEN excluded.display_name='' THEN discovered_conversations.display_name ELSE excluded.display_name END,
           last_seen_at=MAX(discovered_conversations.last_seen_at,excluded.last_seen_at)`,
      )
      .run(
        input.provider,
        input.connectionId,
        input.conversationId,
        input.conversationKind,
        input.displayName.slice(0, 500),
        input.seenAt,
        input.seenAt,
      );
    return this.getDiscovered(input.connectionId, input.conversationId)!;
  }

  getDiscovered(connectionId: string, conversationId: string): DiscoveredConversation | null {
    const row = this.db
      .query(
        "SELECT * FROM discovered_conversations WHERE connection_id=? AND conversation_id=?",
      )
      .get(connectionId, conversationId) as DiscoveryRow | null;
    return row === null ? null : discoveryFromRow(row);
  }

  listDiscovered(): DiscoveredConversation[] {
    return (this.db
      .query("SELECT * FROM discovered_conversations ORDER BY last_seen_at DESC")
      .all() as DiscoveryRow[]).map(discoveryFromRow);
  }

  discoverAndInstallDirect(event: ChannelEvent): {
    conversation: DiscoveredConversation;
    installation: ConversationInstallation | null;
  } {
    const parsed = channelEventSchema.parse(event);
    if (parsed.conversationKind !== "direct") {
      throw new Error("direct conversation event required");
    }
    return this.#discoverAndAutoBind(parsed, {
      displayName: parsed.conversationTitle || parsed.senderDisplayName,
      autoBind: true,
    });
  }

  discoverAndInstallPzone(event: ChannelEvent): {
    conversation: DiscoveredConversation;
    installation: ConversationInstallation | null;
  } {
    const parsed = channelEventSchema.parse(event);
    if (parsed.provider !== "pzone" || parsed.conversationKind !== "group") {
      throw new Error("pzone group event required");
    }
    return this.#discoverAndAutoBind(parsed, {
      displayName: parsed.conversationTitle || parsed.conversationId,
      autoBind: parsed.mentioned,
    });
  }

  #discoverAndAutoBind(
    parsed: ChannelEvent,
    options: { displayName: string; autoBind: boolean },
  ): {
    conversation: DiscoveredConversation;
    installation: ConversationInstallation | null;
  } {
    return this.db.transaction(() => {
      const conversation = this.discover({
        provider: parsed.provider,
        connectionId: parsed.connectionId,
        conversationId: parsed.conversationId,
        conversationKind: parsed.conversationKind,
        displayName: options.displayName,
        seenAt: parsed.receivedAt,
      });
      const existing = this.findInstallation(
        parsed.provider,
        parsed.connectionId,
        parsed.conversationId,
      );
      if (existing !== null || !options.autoBind) {
        return { conversation, installation: existing };
      }
      const connection = this.getConnection(parsed.connectionId);
      if (connection === null || !connection.enabled || connection.defaultAgentId === null) {
        return { conversation, installation: null };
      }
      const agent = this.getAgent(connection.defaultAgentId);
      if (agent === null || !agent.enabled) {
        return { conversation, installation: null };
      }
      const installationId = crypto.randomUUID();
      const now = Date.now();
      this.db
        .query(
          `INSERT INTO installations(
             installation_id,workspace_id,provider,connection_id,
             conversation_id,agent_id,state,agent_revision_policy,
             pinned_agent_revision,
             enabled,revision,created_at,updated_at
           ) VALUES(?,?,?,?,?,?,'active','follow_latest',NULL,1,1,?,?)`,
        )
        .run(
          installationId,
          crypto.randomUUID(),
          parsed.provider,
          parsed.connectionId,
          parsed.conversationId,
          agent.agentId,
          now,
          now,
        );
      const installation = this.getInstallation(installationId)!;
      this.audit("conversation.auto_bind", "installation", installationId, {
        connectionId: parsed.connectionId,
        conversationKind: parsed.conversationKind,
        provider: parsed.provider,
        agentId: agent.agentId,
        revision: installation.revision,
      });
      return { conversation, installation };
    }).immediate();
  }

  claimSetupHint(
    provider: Provider,
    connectionId: string,
    conversationId: string,
    now: number,
    windowMs: number,
  ): boolean {
    return this.db.transaction(() => {
      const row = this.db
        .query(
          "SELECT setup_hint_at FROM discovered_conversations WHERE provider=? AND connection_id=? AND conversation_id=?",
        )
        .get(provider, connectionId, conversationId) as { setup_hint_at: number | null } | null;
      if (row === null) return false;
      if (row.setup_hint_at !== null && row.setup_hint_at > now - windowMs) return false;
      this.db
        .query(
          "UPDATE discovered_conversations SET setup_hint_at=? WHERE provider=? AND connection_id=? AND conversation_id=?",
        )
        .run(now, provider, connectionId, conversationId);
      return true;
    }).immediate();
  }

  bindGroup(
    connectionId: string,
    conversationId: string,
    agentId: string,
    expectedRevision: number | null,
    options: InstallationBindingOptions = {},
  ): ConversationInstallation {
    return this.db.transaction(() => {
      const connection = this.getConnection(connectionId);
      const agent = this.getAgent(agentId);
      const discovery = this.getDiscovered(connectionId, conversationId);
      if (connection === null || !connection.enabled) throw new Error("active connection not found");
      if (agent === null || !agent.enabled) throw new Error("active Agent not found");
      assertInstallationAgent(agent, connection.provider);
      if (discovery === null) throw new Error("discovered conversation not found");
      const existing = this.findInstallation(connection.provider, connectionId, conversationId);
      const binding = this.#validateBinding(agentId, options, existing);
      const now = Date.now();
      let installationId: string;
      if (existing === null) {
        if (expectedRevision !== null) throw new RevisionConflictError("binding revision conflict");
        installationId = crypto.randomUUID();
        this.db
          .query(
            `INSERT INTO installations(
               installation_id,workspace_id,provider,connection_id,conversation_id,
               agent_id,state,agent_revision_policy,pinned_agent_revision,
               dream_time_override,enabled,revision,created_at,updated_at
             ) VALUES(?,?,?,?,?,?,'active',?,?,?,1,1,?,?)`,
          )
          .run(
            installationId,
            crypto.randomUUID(),
            connection.provider,
            connectionId,
            conversationId,
            agentId,
            binding.agentRevisionPolicy,
            binding.pinnedAgentRevision,
            binding.dreamTimeOverride,
            now,
            now,
          );
      } else {
        if (expectedRevision !== existing.revision) {
          throw new RevisionConflictError("binding revision conflict");
        }
        installationId = existing.installationId;
        this.#archiveInstallationWorkspace(existing, agentId);
        this.db
          .query(
            `UPDATE installations
             SET agent_id=?,workspace_id=?,binding_epoch=binding_epoch+1,state='active',agent_revision_policy=?,
                 pinned_agent_revision=?,dream_time_override=?,enabled=1,
                 shared_mcp_json='[]',group_share_mode='none',share_source_account_id=NULL,shared_plugin_ids_json='[]',share_source_json=NULL,revision=revision+1,updated_at=?
             WHERE installation_id=? AND revision=?`,
          )
          .run(
            agentId,
            // An Agent switch must not inherit the prior Agent's group memory. Keep its store on disk for history.
            existing.agentId === agentId ? existing.workspaceId : crypto.randomUUID(),
            binding.agentRevisionPolicy,
            binding.pinnedAgentRevision,
            binding.dreamTimeOverride,
            now,
            installationId,
            expectedRevision,
          );
        this.#invalidateForegroundSessions(installationId, now);
        this.#revokeHostCapabilityGrants(installationId, now);
      }
      const installation = this.getInstallation(installationId)!;
      this.audit("group.bind", "installation", installationId, {
        connectionId,
        conversationId,
        agentId,
        revision: installation.revision,
        workspaceId: installation.workspaceId,
        ...(existing === null || existing.workspaceId === installation.workspaceId ? {} : { previousWorkspaceId: existing.workspaceId }),
      });
      return installation;
    }).immediate();
  }

  unbindGroup(
    installationId: string,
    expectedRevision: number,
  ): ConversationInstallation {
    return this.unbindInstallation(installationId, expectedRevision);
  }

  pauseInstallation(
    installationId: string,
    expectedRevision: number,
  ): ConversationInstallation {
    return this.#transitionInstallationState(
      installationId,
      expectedRevision,
      ["active"],
      "paused",
      "installation.pause",
    );
  }

  resumeInstallation(
    installationId: string,
    expectedRevision: number,
  ): ConversationInstallation {
    return this.#transitionInstallationState(
      installationId,
      expectedRevision,
      ["paused"],
      "active",
      "installation.resume",
    );
  }

  unbindInstallation(
    installationId: string,
    expectedRevision: number,
  ): ConversationInstallation {
    return this.#transitionInstallationState(
      installationId,
      expectedRevision,
      ["active", "paused"],
      "unbound_retained",
      "installation.unbind",
    );
  }

  setInstallationReplyMode(
    installationId: string,
    replyMode: "mention_only" | "adaptive",
    expectedRevision: number,
  ): ConversationInstallation {
    return this.db.transaction(() => {
      const current = this.getInstallation(installationId);
      if (current === null || current.revision !== expectedRevision) {
        throw new RevisionConflictError("binding revision conflict");
      }
      const changed = this.db
        .query(
          `UPDATE installations
           SET reply_mode=?,revision=revision+1,updated_at=?
           WHERE installation_id=? AND revision=?`,
        )
        .run(replyMode, Date.now(), installationId, expectedRevision);
      if (Number(changed.changes) !== 1) {
        throw new RevisionConflictError("binding revision conflict");
      }
      const installation = this.getInstallation(installationId)!;
      this.audit("installation.reply_mode", "installation", installationId, {
        replyMode,
        revision: installation.revision,
      });
      return installation;
    }).immediate();
  }

  setInstallationTextGuards(
    installationId: string,
    textGuards: InstallationTextGuards,
    expectedRevision: number,
  ): ConversationInstallation {
    const normalized = parseTextGuards(textGuards);
    return this.db.transaction(() => {
      const current = this.getInstallation(installationId);
      if (current === null || current.revision !== expectedRevision) {
        throw new RevisionConflictError("binding revision conflict");
      }
      const changed = this.db
        .query(
          `UPDATE installations
           SET text_guards=?,revision=revision+1,updated_at=?
           WHERE installation_id=? AND revision=?`,
        )
        .run(JSON.stringify(normalized), Date.now(), installationId, expectedRevision);
      if (Number(changed.changes) !== 1) {
        throw new RevisionConflictError("binding revision conflict");
      }
      const installation = this.getInstallation(installationId)!;
      this.audit("installation.text_guards", "installation", installationId, {
        textGuards: normalized,
        revision: installation.revision,
      });
      return installation;
    }).immediate();
  }

  setInstallationTaskMode(
    installationId: string,
    taskMode: "conversation" | "private_task" | "answer_only",
    expectedRevision: number,
  ): ConversationInstallation {
    if (taskMode !== "conversation" && taskMode !== "private_task" && taskMode !== "answer_only") {
      throw new Error("installation task mode is invalid");
    }
    return this.db.transaction(() => {
      const current = this.getInstallation(installationId);
      if (current === null || current.revision !== expectedRevision) {
        throw new RevisionConflictError("binding revision conflict");
      }
      const changed = this.db
        .query(
          `UPDATE installations
           SET task_mode=?,revision=revision+1,updated_at=?
           WHERE installation_id=? AND revision=?`,
        )
        .run(taskMode, Date.now(), installationId, expectedRevision);
      if (Number(changed.changes) !== 1) {
        throw new RevisionConflictError("binding revision conflict");
      }
      const installation = this.getInstallation(installationId)!;
      this.audit("installation.task_mode", "installation", installationId, {
        taskMode,
        revision: installation.revision,
      });
      return installation;
    }).immediate();
  }

  setInstallationRunPolicy(installationId: string, input: InstallationRunPolicy, expectedRevision: number, actor?: AuditActor): ConversationInstallation {
    const policy = normalizeRunPolicy(input);
    return this.db.transaction(() => {
      const current = this.getInstallation(installationId);
      if (current === null || current.revision !== expectedRevision) throw new RevisionConflictError("binding revision conflict");
      const changed = this.db.query("UPDATE installations SET run_policy_json=?,revision=revision+1,updated_at=? WHERE installation_id=? AND revision=?")
        .run(JSON.stringify(policy), Date.now(), installationId, expectedRevision);
      if (Number(changed.changes) !== 1) throw new RevisionConflictError("binding revision conflict");
      const result = this.getInstallation(installationId)!;
      this.audit("installation.run_policy", "installation", installationId, { promptChars: policy.extraPrompt.length, skillMode: policy.skillMode, skills: policy.skills, revision: result.revision }, actor);
      return result;
    }).immediate();
  }

  setInstallationWebAccess(
    installationId: string,
    webAccess: InstallationWebAccess,
    expectedRevision: number,
    actor?: AuditActor,
  ): ConversationInstallation {
    return this.db.transaction(() => {
      const current = this.getInstallation(installationId);
      if (current === null || current.revision !== expectedRevision) {
        throw new RevisionConflictError("binding revision conflict");
      }
      const changed = this.db
        .query(
          `UPDATE installations
           SET web_access=?,revision=revision+1,updated_at=?
           WHERE installation_id=? AND revision=?`,
        )
        .run(webAccess, Date.now(), installationId, expectedRevision);
      if (Number(changed.changes) !== 1) {
        throw new RevisionConflictError("binding revision conflict");
      }
      const installation = this.getInstallation(installationId)!;
      this.audit("installation.web_access", "installation", installationId, {
        webAccess,
        previous: current.webAccess,
        revision: installation.revision,
      }, actor);
      return installation;
    }).immediate();
  }

  /**
   * The single writer of an installation's sharing (R6-1). `input` states what is requested; the confirmed level of every item is
   * decided here, never taken from the caller:
   *  - an item keeps its previous confirmed level (capped at the new request) while the server fingerprint is unchanged, else `read`;
   *  - a raise to write/high is confirmed at once when it needs nobody else's consent (host scope, the acting account is the source,
   *    or the operator acting for the platform owner), otherwise it stays `requestedLevel > confirmedLevel` (pending) until the source
   *    account confirms through `confirmShareItems`.
   * The legacy columns are rewritten from the derived view in the same statement (until R6-2 removes their readers).
   */
  setInstallationShareSource(
    installationId: string,
    input: InstallationShareSource | null,
    expectedRevision: number,
    options: ShareSourceWriteOptions = {},
  ): ConversationInstallation {
    return this.db.transaction(() => this.#writeShareSource(installationId, input, expectedRevision, options).installation).immediate();
  }

  #writeShareSource(
    installationId: string,
    input: InstallationShareSource | null,
    expectedRevision: number,
    options: ShareSourceWriteOptions,
  ): { installation: ConversationInstallation; pending: PendingShareItem[] } {
    const current = this.getInstallation(installationId);
    if (current === null || current.revision !== expectedRevision) {
      throw new RevisionConflictError("binding revision conflict");
    }
    const now = Date.now();
    const actor = options.actor;
    const events: Array<{ action: string; detail: Record<string, unknown> }> = [];
    const by = { kind: actor?.kind ?? "system", ...(actor?.id === undefined ? {} : { id: actor.id }) };
    let next: InstallationShareSource | null = null;
    if (input !== null) {
      const prev = current.shareSource;
      const sameAccount = prev !== null && prev.accountId === input.accountId;
      const immediate = input.accountId === null
        || (actor?.kind === "account" && actor.id === input.accountId)
        || (actor?.kind === "operator" && options.platformOwnerAccountId !== undefined && input.accountId === options.platformOwnerAccountId);
      const confirmedBy: ShareConfirmation["confirmedBy"] = actor?.kind === "account" ? { kind: "account", ...(actor.id === undefined ? {} : { id: actor.id }) }
        : { kind: "operator", ...(actor?.id === undefined ? {} : { id: actor.id }) };
      const confirmations: ShareConfirmation[] = [];
      const keep = (item: string, level: ShareLevel, fingerprint: string): void => {
        // A lowered request keeps the original consent, re-stated at the lower level.
        const old = sameAccount ? prev!.confirmations.find((c) => c.item === item && c.fingerprint === fingerprint && shareLevelRank(c.level) >= shareLevelRank(level)) : undefined;
        if (old !== undefined) confirmations.push(old.level === level ? old : { ...old, level });
      };
      const mcp = input.mcp.map((entry) => {
        const before = sameAccount ? prev!.mcp.find((item) => item.serverId === entry.serverId) : undefined;
        const sameFingerprint = before !== undefined && before.fingerprint === entry.fingerprint;
        const tools = entry.tools.map((tool) => {
          const old = sameFingerprint ? before!.tools.find((item) => item.name === tool.name) : undefined;
          const item = mcpShareItem(entry.serverId, tool.name);
          let confirmedLevel: ShareLevel = old === undefined ? "read" : minShareLevel(old.confirmedLevel, tool.requestedLevel);
          if (shareLevelRank(tool.requestedLevel) > shareLevelRank(confirmedLevel)) {
            if (old?.requestedLevel !== tool.requestedLevel) {
              events.push({ action: "share.requested", detail: { item, level: tool.requestedLevel, by, fingerprint: entry.fingerprint } });
            }
            if (immediate) {
              confirmedLevel = tool.requestedLevel;
              confirmations.push({ item, level: confirmedLevel, confirmedBy, confirmedAt: now, fingerprint: entry.fingerprint });
              events.push({ action: "share.confirmed", detail: { item, level: confirmedLevel, confirmedBy, fingerprint: entry.fingerprint } });
            }
          }
          if (confirmedLevel !== "read" && !confirmations.some((c) => c.item === item)) keep(item, confirmedLevel, entry.fingerprint);
          return { name: tool.name, level: tool.level, requestedLevel: tool.requestedLevel, confirmedLevel };
        });
        return { serverId: entry.serverId, fingerprint: entry.fingerprint, ...(entry.confirmedAt === undefined ? {} : { confirmedAt: entry.confirmedAt }), tools };
      });
      const plugins = input.plugins.map((plugin) => {
        const old = sameAccount ? prev!.plugins.find((item) => item.pluginId === plugin.pluginId) : undefined;
        const item = pluginShareItem(plugin.pluginId);
        const requestedLevel: ShareLevel = plugin.requestedLevel ?? old?.requestedLevel ?? "read";
        let confirmedLevel: ShareLevel = old === undefined ? "read" : minShareLevel(old.confirmedLevel, requestedLevel);
        if (shareLevelRank(requestedLevel) > shareLevelRank(confirmedLevel)) {
          if ((old?.requestedLevel ?? "read") !== requestedLevel) events.push({ action: "share.requested", detail: { item, level: requestedLevel, by, fingerprint: "" } });
          if (immediate) {
            confirmedLevel = requestedLevel;
            confirmations.push({ item, level: confirmedLevel, confirmedBy, confirmedAt: now, fingerprint: "" });
            events.push({ action: "share.confirmed", detail: { item, level: confirmedLevel, confirmedBy, fingerprint: "" } });
          }
        }
        if (confirmedLevel !== "read" && !confirmations.some((c) => c.item === item)) keep(item, confirmedLevel, "");
        return { pluginId: plugin.pluginId, confirmedLevel, ...(requestedLevel === confirmedLevel && plugin.requestedLevel === undefined ? {} : { requestedLevel }) };
      });
      // K2: the operator grants knowledge outright, one installation-audience KnowledgeShare per entry created before this write, so
      // nothing is confirmed here. An entry is kept only while its share is live, belongs to this installation and its stated owner, and
      // covers the KBs; entries from different accounts all coexist, so they never depend on the source account above. An entry the
      // caller leaves out removes just itself.
      const prevKnowledge = shareKnowledgeOf(prev);
      const shares = this.knowledgeShares();
      const knowledge: InstallationSharedKnowledge[] = [];
      for (const entry of shareKnowledgeOf(input)) {
        const share = shares.get(entry.shareId) ?? null;
        if (share === null || share.state !== "active") continue;
        if (share.audience.kind !== "installation" || share.audience.installationId !== installationId) continue;
        if (share.ownerAccountId !== entry.accountId) continue;
        if (knowledge.some((item) => item.shareId === entry.shareId)) continue;
        const kbIds = [...new Set(entry.kbIds.filter((kbId) => isBareKbId(kbId) && share.kbIds.includes(kbId)))];
        if (kbIds.length === 0) continue;
        const before = prevKnowledge.find((item) => item.shareId === entry.shareId);
        knowledge.push({ accountId: entry.accountId, kbIds, shareId: entry.shareId, confirmedAt: before?.confirmedAt ?? now });
        if (before === undefined) {
          for (const kbId of kbIds) events.push({ action: "share.confirmed", detail: { item: knowledgeShareItem(kbId), level: "read", confirmedBy: by, fingerprint: "", shareId: entry.shareId, accountId: entry.accountId } });
          continue;
        }
        // Narrowing a saved grant only drops KBs from it; that is a withdrawal for each KB it leaves, though the share stays open.
        for (const kbId of before.kbIds) {
          if (kbIds.includes(kbId)) continue;
          events.push({ action: "share.withdrawn", detail: { item: knowledgeShareItem(kbId), level: "read", shareId: entry.shareId, by, accountId: entry.accountId } });
        }
      }
      for (const entry of prevKnowledge) {
        if (knowledge.some((item) => item.shareId === entry.shareId)) continue;
        for (const kbId of entry.kbIds) events.push({ action: "share.withdrawn", detail: { item: knowledgeShareItem(kbId), level: "read", shareId: entry.shareId, by, accountId: entry.accountId } });
      }
      next = { accountId: input.accountId, plugins, mcp, confirmations, ...(knowledge.length > 0 ? { knowledge } : {}), ...(input.sharedOnly === true ? { sharedOnly: true } : {}) };
    } else if (current.shareSource !== null) {
      events.push({ action: "share.withdrawn", detail: { by } });
      for (const entry of shareKnowledgeOf(current.shareSource)) {
        for (const kbId of entry.kbIds) events.push({ action: "share.withdrawn", detail: { item: knowledgeShareItem(kbId), level: "read", shareId: entry.shareId, by, accountId: entry.accountId } });
      }
    }
    const view = legacyViewOf(next);
    const changed = this.db
      .query(
        `UPDATE installations
         SET share_source_json=?,group_share_mode=?,share_source_account_id=?,shared_plugin_ids_json=?,shared_mcp_json=?,
             revision=revision+1,updated_at=?
         WHERE installation_id=? AND revision=?`,
      )
      .run(next === null ? null : JSON.stringify(next), view.groupShareMode, view.shareSourceAccountId, JSON.stringify(view.sharedPluginIds),
        JSON.stringify(view.sharedMcp), now, installationId, expectedRevision);
    if (Number(changed.changes) !== 1) {
      throw new RevisionConflictError("binding revision conflict");
    }
    const installation = this.getInstallation(installationId)!;
    for (const event of events) this.audit(event.action, "installation", installationId, { ...event.detail, revision: installation.revision }, actor);
    if (options.legacyAudit === true) {
      const acknowledged = [...(options.acknowledged ?? [])];
      this.audit(GROUP_SHARING_ACTION, "installation", installationId, {
        mode: view.groupShareMode, sourceAccountId: view.shareSourceAccountId, pluginIds: view.sharedPluginIds,
        by: actor?.id ?? actor?.kind ?? "operator", acknowledged, account_share: acknowledged.includes("account_share"), revision: installation.revision,
      }, actor);
      if (view.sharedMcp.length > 0 || current.sharedMcp.length > 0) {
        this.audit("installation.shared_mcp", "installation", installationId, {
          servers: (input?.mcp ?? []).map((entry) => ({ serverId: entry.serverId, tools: entry.tools.map((tool) => ({ name: tool.name, access: tool.requestedLevel })), fingerprint: entry.fingerprint, confirmedAt: entry.confirmedAt })),
          acknowledged, revision: installation.revision,
        }, actor);
      }
    }
    const before = new Set(pendingShareItems(current.shareSource).map((item) => `${item.item}:${item.level}`));
    return { installation, pending: pendingShareItems(installation.shareSource).filter((item) => !before.has(`${item.item}:${item.level}`)) };
  }

  /** Like `setInstallationShareSource`, also telling which items just became pending (for the owner notification). */
  setInstallationShareSourceDetailed(
    installationId: string,
    input: InstallationShareSource | null,
    expectedRevision: number,
    options: ShareSourceWriteOptions = {},
  ): { installation: ConversationInstallation; newlyPending: PendingShareItem[] } {
    const result = this.db.transaction(() => this.#writeShareSource(installationId, input, expectedRevision, options)).immediate();
    return { installation: result.installation, newlyPending: result.pending };
  }

  /** The source account's consent: pending items named in `items` (with exactly their requested level) become confirmed. */
  confirmShareItems(
    installationId: string,
    accountId: string,
    items: readonly { item: string; level: ShareLevel }[],
    options: { acknowledged?: readonly string[] | undefined } = {},
  ): ConversationInstallation {
    return this.db.transaction(() => {
      const current = this.getInstallation(installationId);
      const source = current?.shareSource ?? null;
      if (current === null || source === null || source.accountId !== accountId) throw new ShareItemError("not_found");
      const now = Date.now();
      const actor: AuditActor = { kind: "account", id: accountId };
      const confirmations = [...source.confirmations];
      const events: Array<{ action: string; detail: Record<string, unknown> }> = [];
      const wanted = new Map(items.map((item) => [item.item, item.level] as const));
      for (const [item, level] of wanted) {
        const pending = pendingShareItems(source).find((candidate) => candidate.item === item);
        // Knowledge grants are never pending (the operator's save makes them effective), so only plugin/MCP items arrive here.
        if (pending === undefined || pending.level !== level) throw new ShareItemError("not_pending", item);
      }
      const next: InstallationShareSource = {
        ...source,
        plugins: source.plugins.map((plugin) => {
          const level = wanted.get(pluginShareItem(plugin.pluginId));
          if (level === undefined) return plugin;
          confirmations.push({ item: pluginShareItem(plugin.pluginId), level, confirmedBy: { kind: "account", id: accountId }, confirmedAt: now, fingerprint: "" });
          events.push({ action: "share.confirmed", detail: { item: pluginShareItem(plugin.pluginId), level, confirmedBy: actor, fingerprint: "", acknowledged: [...(options.acknowledged ?? [])] } });
          return { ...plugin, confirmedLevel: level };
        }),
        mcp: source.mcp.map((entry) => ({
          ...entry,
          tools: entry.tools.map((tool) => {
            const item = mcpShareItem(entry.serverId, tool.name);
            const level = wanted.get(item);
            if (level === undefined) return tool;
            const at = confirmations.findIndex((c) => c.item === item);
            if (at >= 0) confirmations.splice(at, 1);
            confirmations.push({ item, level, confirmedBy: { kind: "account", id: accountId }, confirmedAt: now, fingerprint: entry.fingerprint });
            events.push({ action: "share.confirmed", detail: { item, level, confirmedBy: actor, fingerprint: entry.fingerprint, acknowledged: [...(options.acknowledged ?? [])] } });
            return { ...tool, confirmedLevel: level };
          }),
        })),
        confirmations,
      };
      return this.#storeShareSource(current, next, events, actor);
    }).immediate();
  }

  /** The source account refuses pending items: the request is withdrawn down to what is confirmed. */
  declineShareItems(installationId: string, accountId: string, items: readonly { item: string }[]): ConversationInstallation {
    return this.db.transaction(() => {
      const current = this.getInstallation(installationId);
      const source = current?.shareSource ?? null;
      if (current === null || source === null || source.accountId !== accountId) throw new ShareItemError("not_found");
      const actor: AuditActor = { kind: "account", id: accountId };
      const events: Array<{ action: string; detail: Record<string, unknown> }> = [];
      const wanted = new Set(items.map((item) => item.item));
      const pending = pendingShareItems(source);
      for (const item of wanted) if (!pending.some((candidate) => candidate.item === item)) throw new ShareItemError("not_pending", item);
      // K2: knowledge entries are never pending, so a decline leaves them alone (`...source` keeps them).
      const next: InstallationShareSource = {
        ...source,
        plugins: source.plugins.map((plugin) => {
          const item = pluginShareItem(plugin.pluginId);
          if (!wanted.has(item)) return plugin;
          events.push({ action: "share.declined", detail: { item, level: plugin.requestedLevel, by: actor } });
          return { pluginId: plugin.pluginId, confirmedLevel: plugin.confirmedLevel };
        }),
        mcp: source.mcp.map((entry) => ({
          ...entry,
          tools: entry.tools.map((tool) => {
            const item = mcpShareItem(entry.serverId, tool.name);
            if (!wanted.has(item)) return tool;
            events.push({ action: "share.declined", detail: { item, level: tool.requestedLevel, by: actor } });
            return { ...tool, requestedLevel: tool.confirmedLevel };
          }),
        })),
      };
      return this.#storeShareSource(current, next, events, actor);
    }).immediate();
  }

  /**
   * K2 reconciliation: knowledge entries whose KnowledgeShare is no longer active (withdrawn by the owner, the owner
   * disabled, the share row gone) leave their installation's shareSource. One rule serves every withdraw path. Returns the number of
   * entries removed.
   */
  pruneInactiveKnowledgeEntries(): number {
    return this.db.transaction(() => {
      const shares = this.knowledgeShares();
      let removed = 0;
      for (const installation of this.listInstallations()) {
        const source = installation.shareSource;
        const entries = shareKnowledgeOf(source);
        if (source === null) continue;
        const knowledge = entries.flatMap(entry => {
          const share = shares.get(entry.shareId);
          if (share?.state !== "active" || share.ownerAccountId !== entry.accountId) return [];
          const kbIds = entry.kbIds.filter(id => share.kbIds.includes(id));
          return kbIds.length ? [{ ...entry, kbIds }] : [];
        });
        const events = entries.flatMap(entry => {
          const retained = knowledge.find(item => item.shareId === entry.shareId)?.kbIds ?? [];
          return entry.kbIds.filter(id => !retained.includes(id)).map(kbId => ({
            action: "share.withdrawn", detail: { item: knowledgeShareItem(kbId), level: "read", shareId: entry.shareId, accountId: entry.accountId, by: { kind: "system" } },
          }));
        });
        if (events.length === 0) continue;
        removed += entries.length - knowledge.length;
        this.#storeShareSource(installation, { ...source, knowledge }, events, { kind: "system" });
      }
      return removed;
    }).immediate();
  }

  /**
   * A shared server's fingerprint no longer matches what its confirmations were given for: every confirmed write/high tool falls back to
   * `read`, its confirmation is dropped and `share.confirmation_invalidated` is audited. Returns the invalidated items (empty = nothing to do).
   */
  invalidateShareConfirmations(installationId: string, serverId: string, reason: string): { installation: ConversationInstallation; items: string[] } | null {
    return this.db.transaction(() => {
      const current = this.getInstallation(installationId);
      const source = current?.shareSource ?? null;
      const entry = source?.mcp.find((item) => item.serverId === serverId);
      if (current === null || source === null || entry === undefined || !entry.tools.some((tool) => tool.confirmedLevel !== "read")) return null;
      const events: Array<{ action: string; detail: Record<string, unknown> }> = [];
      const dropped = new Set<string>();
      const next: InstallationShareSource = {
        ...source,
        mcp: source.mcp.map((candidate) => candidate.serverId !== serverId ? candidate : {
          ...candidate,
          tools: candidate.tools.map((tool) => {
            if (tool.confirmedLevel === "read") return tool;
            const item = mcpShareItem(serverId, tool.name);
            dropped.add(item);
            events.push({ action: "share.confirmation_invalidated", detail: { item, reason, level: tool.confirmedLevel } });
            return { ...tool, confirmedLevel: "read" as ShareLevel };
          }),
        }),
      };
      next.confirmations = source.confirmations.filter((c) => !dropped.has(c.item));
      const installation = this.#storeShareSource(current, next, events, { kind: "system" });
      return { installation, items: [...dropped] };
    }).immediate();
  }

  /** Persists a changed shareSource (and its legacy mirror) for confirm/decline/invalidate; bumps the revision. */
  #storeShareSource(
    current: ConversationInstallation,
    next: InstallationShareSource,
    events: Array<{ action: string; detail: Record<string, unknown> }>,
    actor: AuditActor,
  ): ConversationInstallation {
    const view = legacyViewOf(next);
    const changed = this.db
      .query(
        `UPDATE installations
         SET share_source_json=?,group_share_mode=?,share_source_account_id=?,shared_plugin_ids_json=?,shared_mcp_json=?,
             revision=revision+1,updated_at=?
         WHERE installation_id=? AND revision=?`,
      )
      .run(JSON.stringify(next), view.groupShareMode, view.shareSourceAccountId, JSON.stringify(view.sharedPluginIds), JSON.stringify(view.sharedMcp),
        Date.now(), current.installationId, current.revision);
    if (Number(changed.changes) !== 1) throw new RevisionConflictError("binding revision conflict");
    const installation = this.getInstallation(current.installationId)!;
    for (const event of events) this.audit(event.action, "installation", current.installationId, { ...event.detail, revision: installation.revision }, actor);
    return installation;
  }

  /** Adapter: the old `shared_mcp` body (servers with per-tool access) as a shareSource write; keeps the legacy audit row. */
  setInstallationSharedMcp(
    installationId: string,
    servers: readonly (Omit<InstallationSharedMcpServer, "tools"> & { tools: Array<{ name: string; access: ShareLevel; level?: ShareLevel | undefined }> })[],
    expectedRevision: number,
    options: ShareSourceWriteOptions = {},
  ): ConversationInstallation {
    return this.db.transaction(() => {
      const current = this.getInstallation(installationId);
      if (current === null || current.revision !== expectedRevision) {
        throw new RevisionConflictError("binding revision conflict");
      }
      const base = current.shareSource;
      const input: InstallationShareSource = {
        accountId: base?.accountId ?? current.shareSourceAccountId,
        ...(base?.sharedOnly === true ? { sharedOnly: true as const } : {}),
        plugins: base?.plugins ?? [],
        mcp: servers.map((server) => ({
          serverId: server.serverId, fingerprint: server.fingerprint, confirmedAt: server.confirmedAt,
          tools: server.tools.map((tool) => ({
            name: tool.name, level: tool.level ?? base?.mcp.find((s) => s.serverId === server.serverId)?.tools.find((t) => t.name === tool.name)?.level ?? tool.access,
            requestedLevel: tool.access, confirmedLevel: "read" as ShareLevel,
          })),
        })),
        confirmations: base?.confirmations ?? [],
        ...(base?.knowledge === undefined ? {} : { knowledge: base.knowledge }),
      };
      const { installation } = this.#writeShareSource(installationId, input, expectedRevision, options);
      this.audit("installation.shared_mcp", "installation", installationId, {
        servers: servers.map((server) => ({ serverId: server.serverId, tools: server.tools.map((tool) => ({ name: tool.name, access: tool.access })), fingerprint: server.fingerprint, confirmedAt: server.confirmedAt })),
        acknowledged: [...(options.acknowledged ?? [])],
        revision: installation.revision,
      }, options.actor);
      return installation;
    }).immediate();
  }

  /** Adapter: the old group-sharing body (mode, source, plugin ids) as a shareSource write; keeps the legacy audit row. */
  setInstallationGroupSharing(
    installationId: string,
    sharing: { mode: GroupShareMode; sourceAccountId: string | null; pluginIds: readonly string[] },
    expectedRevision: number,
    by: string,
    options: ShareSourceWriteOptions = {},
  ): ConversationInstallation {
    return this.db.transaction(() => {
      const current = this.getInstallation(installationId);
      if (current === null || current.revision !== expectedRevision) {
        throw new RevisionConflictError("binding revision conflict");
      }
      const sourceAccountId = sharing.mode === "none" ? null : sharing.sourceAccountId;
      const pluginIds = sharing.mode === "account" ? [...new Set(sharing.pluginIds)] : [];
      const clearMcp = sharing.mode === "none" || sourceAccountId !== current.shareSourceAccountId;
      const base = current.shareSource;
      const keptKnowledge = shareKnowledgeOf(base);
      const input: InstallationShareSource | null = sharing.mode === "none" ? null : {
        accountId: sourceAccountId,
        ...(sharing.mode === "mcp_shared_only" ? { sharedOnly: true as const } : {}),
        plugins: pluginIds.map((pluginId) => {
          const old = base?.accountId === sourceAccountId ? base.plugins.find((plugin) => plugin.pluginId === pluginId) : undefined;
          return { pluginId, confirmedLevel: "read" as ShareLevel, ...(old?.requestedLevel === undefined ? {} : { requestedLevel: old.requestedLevel }) };
        }),
        mcp: clearMcp || base === null ? [] : base.mcp,
        confirmations: base?.confirmations ?? [],
        // K2: knowledge grants belong to their own accounts and never follow the plugin/MCP source, so a mode or plugin edit keeps
        // them (#writeShareSource re-validates each against its live share, and mode "none" still clears everything).
        ...(keptKnowledge.length > 0 ? { knowledge: keptKnowledge } : {}),
      };
      const { installation } = this.#writeShareSource(installationId, input, expectedRevision, options);
      this.audit(GROUP_SHARING_ACTION, "installation", installationId, {
        mode: sharing.mode,
        sourceAccountId,
        pluginIds,
        by,
        acknowledged: [...(options.acknowledged ?? [])],
        account_share: (options.acknowledged ?? []).includes("account_share"),
        revision: installation.revision,
      }, options.actor);
      return installation;
    }).immediate();
  }

  /** Latest group-sharing configuration audit row (who changed it last, and when). */
  latestGroupSharingChange(installationId: string): { by: string; at: number; mode: GroupShareMode } | null {
    const row = this.db
      .query("SELECT detail_json,created_at FROM audit WHERE entity_type='installation' AND entity_id=? AND action=? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(installationId, GROUP_SHARING_ACTION) as { detail_json: string; created_at: number } | null;
    if (row === null) return null;
    const detail = JSON.parse(row.detail_json) as { by?: unknown; mode?: unknown };
    return { by: typeof detail.by === "string" ? detail.by : "", at: row.created_at, mode: detail.mode === "mcp" || detail.mode === "mcp_shared_only" || detail.mode === "account" ? detail.mode : "none" };
  }

  /** Installations whose group sharing names `accountId` as the source or carries one of its knowledge grants, and is not 'none'. */
  listInstallationsSharedFrom(accountId: string): ConversationInstallation[] {
    return this.listInstallations().filter((i) => i.groupShareMode !== "none"
      && (i.shareSourceAccountId === accountId || shareKnowledgeOf(i.shareSource).some((entry) => entry.accountId === accountId)));
  }

  /** One group-shared write call (requested / approved / rejected / expired / hourly_limit / ok / upstream_error / budget_exceeded). */
  recordSharedMcpWrite(installationId: string, detail: SharedMcpWriteDetail): void {
    this.audit(SHARED_MCP_WRITE_ACTION, "installation", installationId, { ...detail });
  }

  countSharedMcpWrites(installationId: string, filter: { outcome: string; since: number; level?: "write" | "high" }): number {
    // A row without a level predates levels and was a write.
    const levelClause = filter.level === undefined ? "" : " AND COALESCE(json_extract(detail_json,'$.level'),'write')=?";
    const row = this.db
      .query(`SELECT COUNT(*) AS n FROM audit WHERE entity_type='installation' AND entity_id=? AND action=? AND created_at>=? AND json_extract(detail_json,'$.outcome')=?${levelClause}`)
      .get(installationId, SHARED_MCP_WRITE_ACTION, filter.since, filter.outcome, ...(filter.level === undefined ? [] : [filter.level])) as { n: number };
    return row.n;
  }

  listSharedMcpWrites(installationId: string, limit: number): SharedMcpWriteRecord[] {
    const rows = this.db
      .query("SELECT audit_id,detail_json,created_at FROM audit WHERE entity_type='installation' AND entity_id=? AND action=? ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(installationId, SHARED_MCP_WRITE_ACTION, Math.max(1, Math.min(200, Math.trunc(limit)))) as { audit_id: string; detail_json: string; created_at: number }[];
    return rows.map((row) => ({ auditId: row.audit_id, createdAt: row.created_at, ...(JSON.parse(row.detail_json) as SharedMcpWriteDetail) }));
  }

  rebindInstallation(
    installationId: string,
    agentId: string,
    expectedRevision: number,
    options: InstallationBindingOptions = {},
  ): ConversationInstallation {
    return this.db.transaction(() => {
      const current = this.getInstallation(installationId);
      const agent = this.getAgent(agentId);
      if (current === null || current.revision !== expectedRevision) {
        throw new RevisionConflictError("binding revision conflict");
      }
      if (agent === null || !agent.enabled) throw new Error("active Agent not found");
      assertInstallationAgent(agent, current.provider);
      const bindingInput: InstallationBindingOptions = {
        ...options,
        agentRevisionPolicy:
          options.agentRevisionPolicy ?? current.agentRevisionPolicy,
        dreamTimeOverride:
          options.dreamTimeOverride === undefined
            ? current.dreamTimeOverride
            : options.dreamTimeOverride,
      };
      if (
        options.agentRevisionPolicy === undefined &&
        options.pinnedAgentRevision === undefined
      ) {
        bindingInput.pinnedAgentRevision = current.pinnedAgentRevision;
      } else if (options.pinnedAgentRevision !== undefined) {
        bindingInput.pinnedAgentRevision = options.pinnedAgentRevision;
      }
      const binding = this.#validateBinding(agentId, bindingInput, current);
      this.#archiveInstallationWorkspace(current, agentId);
      const changed = this.db
        .query(
          `UPDATE installations
           SET agent_id=?,workspace_id=?,binding_epoch=binding_epoch+1,state='active',agent_revision_policy=?,
               pinned_agent_revision=?,dream_time_override=?,enabled=1,
               shared_mcp_json='[]',group_share_mode='none',share_source_account_id=NULL,shared_plugin_ids_json='[]',share_source_json=NULL,revision=revision+1,updated_at=?
           WHERE installation_id=? AND revision=?`,
        )
        .run(
          agentId,
          // Preserve same-Agent continuity; another Agent starts with its own memory store.
          current.agentId === agentId ? current.workspaceId : crypto.randomUUID(),
          binding.agentRevisionPolicy,
          binding.pinnedAgentRevision,
          binding.dreamTimeOverride,
          Date.now(),
          installationId,
          expectedRevision,
        );
      if (Number(changed.changes) !== 1) {
        throw new RevisionConflictError("binding revision conflict");
      }
      this.#invalidateForegroundSessions(installationId, Date.now());
      // M6: every open grant of this installation dies with the old epoch.
      this.#revokeHostCapabilityGrants(installationId, Date.now());
      const installation = this.getInstallation(installationId)!;
      this.audit("installation.rebind", "installation", installationId, {
        agentId,
        agentRevisionPolicy: binding.agentRevisionPolicy,
        revision: installation.revision,
        workspaceId: installation.workspaceId,
        ...(current.workspaceId === installation.workspaceId ? {} : { previousWorkspaceId: current.workspaceId }),
      });
      return installation;
    }).immediate();
  }

  #archiveInstallationWorkspace(current: ConversationInstallation, nextAgentId: string): void {
    if (current.agentId === nextAgentId) return;
    this.db.query(`INSERT INTO installation_workspace_history(installation_id,workspace_id,agent_id,through_binding_epoch)
      VALUES(?,?,?,?)`).run(current.installationId, current.workspaceId, current.agentId, current.bindingEpoch);
  }

  /** Host-only historical storage lookup. This does not authorize a run or restore revoked grants. */
  listInstallationWorkspaces(installationId: string): Array<{ installationId: string; workspaceId: string }> {
    const current = this.getInstallation(installationId);
    if (current === null) return [];
    if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='installation_workspace_history'").get()) {
      return [{ installationId, workspaceId: current.workspaceId }];
    }
    const old = this.db.query(`SELECT workspace_id AS workspaceId FROM installation_workspace_history
      WHERE installation_id=? ORDER BY through_binding_epoch`).all(installationId) as Array<{ workspaceId: string }>;
    return [...old, { workspaceId: current.workspaceId }].map(row => ({ installationId, workspaceId: row.workspaceId }));
  }

  installationWorkspaceAtEpoch(installationId: string, bindingEpoch: number): { installationId: string; workspaceId: string } | null {
    const current = this.getInstallation(installationId);
    if (current === null || !Number.isSafeInteger(bindingEpoch) || bindingEpoch < 0 || bindingEpoch > current.bindingEpoch) return null;
    if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='installation_workspace_history'").get()) {
      return { installationId, workspaceId: current.workspaceId };
    }
    const old = this.db.query(`SELECT workspace_id AS workspaceId FROM installation_workspace_history
      WHERE installation_id=? AND through_binding_epoch>=? ORDER BY through_binding_epoch LIMIT 1`)
      .get(installationId, bindingEpoch) as { workspaceId: string } | null;
    return { installationId, workspaceId: old?.workspaceId ?? current.workspaceId };
  }

  resolveInstallationAgent(
    installation: ConversationInstallation,
  ): AgentDefinition | null {
    const current = this.getAgent(installation.agentId);
    if (current === null || !current.enabled) return null;
    if (installation.agentRevisionPolicy === "follow_latest") return current;
    if (installation.pinnedAgentRevision === null) {
      throw new Error("pinned installation is missing its Agent revision");
    }
    const pinned = this.getAgentRevision(
      installation.agentId,
      installation.pinnedAgentRevision,
    );
    return pinned === null ? null : { ...pinned, enabled: current.enabled };
  }

  getInstallation(installationId: string): ConversationInstallation | null {
    const row = this.db
      .query("SELECT * FROM installations WHERE installation_id=?")
      .get(installationId) as InstallationRow | null;
    return row === null ? null : installationFromRow(row);
  }

  listInstallations(): ConversationInstallation[] {
    return (this.db
      .query("SELECT * FROM installations ORDER BY created_at,installation_id")
      .all() as InstallationRow[]).map((row) => installationFromRow(row));
  }

  /**
   * R12: conversation-level repository bindings are no longer read or written, but the stored rows are kept (no destructive
   * migration). This lists, read-only, every installation whose stored bindings are non-empty so the operator can be told
   * once what the conversation used to point at. Legacy single `coding_workspace_id` values count as one repository.
   */
  droppedRepositoryBindings(): Array<{ installationId: string; conversationId: string; agentId: string; repos: Array<{ displayName: string; rootPath: string }> }> {
    const byInstallation = new Map<string, Array<{ displayName: string; rootPath: string }>>();
    const add = (installationId: string, displayName: string, rootPath: string) => {
      const list = byInstallation.get(installationId) ?? [];
      if (!list.some((item) => item.rootPath === rootPath)) list.push({ displayName, rootPath });
      byInstallation.set(installationId, list);
    };
    try {
      const rows = this.db.query(
        `SELECT b.installation_id AS installation_id, w.display_name AS display_name, w.root_path AS root_path
         FROM installation_repository_bindings b JOIN coding_workspaces w ON w.coding_workspace_id=b.coding_workspace_id
         ORDER BY b.installation_id,b.ordinal`,
      ).all() as Array<{ installation_id: string; display_name: string; root_path: string }>;
      for (const row of rows) add(row.installation_id, row.display_name, row.root_path);
      const legacy = this.db.query(
        `SELECT i.installation_id AS installation_id, w.display_name AS display_name, w.root_path AS root_path
         FROM installations i JOIN coding_workspaces w ON w.coding_workspace_id=i.coding_workspace_id
         WHERE i.coding_workspace_id IS NOT NULL ORDER BY i.installation_id`,
      ).all() as Array<{ installation_id: string; display_name: string; root_path: string }>;
      for (const row of legacy) add(row.installation_id, row.display_name, row.root_path);
    } catch { return []; }
    const out: Array<{ installationId: string; conversationId: string; agentId: string; repos: Array<{ displayName: string; rootPath: string }> }> = [];
    for (const installation of this.listInstallations()) {
      const repos = byInstallation.get(installation.installationId);
      if (repos !== undefined && repos.length > 0) {
        out.push({ installationId: installation.installationId, conversationId: installation.conversationId, agentId: installation.agentId, repos });
      }
    }
    return out;
  }

  /** True when the one-time `repository_bindings_dropped` marker for this installation already exists in the audit table. */
  hasRepositoryBindingsDroppedMarker(installationId: string): boolean {
    return this.db.query("SELECT 1 AS one FROM audit WHERE action='installation.repository_bindings_dropped' AND entity_type='installation' AND entity_id=? LIMIT 1")
      .get(installationId) !== null;
  }

  /** Writes the idempotency marker; callers log the event only when this returns true. */
  markRepositoryBindingsDropped(installationId: string, detail: { repos: string[] }): boolean {
    return this.db.transaction(() => {
      if (this.hasRepositoryBindingsDroppedMarker(installationId)) return false;
      this.audit("installation.repository_bindings_dropped", "installation", installationId, detail);
      return true;
    }).immediate();
  }

  findInstallation(
    provider: Provider,
    connectionId: string,
    conversationId: string,
  ): ConversationInstallation | null {
    const row = this.db
      .query(
        "SELECT * FROM installations WHERE provider=? AND connection_id=? AND conversation_id=?",
      )
      .get(provider, connectionId, conversationId) as InstallationRow | null;
    return row === null ? null : installationFromRow(row);
  }

  acceptEvent(event: ChannelEvent): { inboxId: string; inserted: boolean } {
    const parsed = channelEventSchema.parse(event);
    return this.db.transaction(() => {
      const existing = this.db
        .query(
          "SELECT inbox_id FROM inbox WHERE provider=? AND connection_id=? AND transport_event_id=?",
        )
        .get(parsed.provider, parsed.connectionId, parsed.transportEventId) as
        | { inbox_id: string }
        | null;
      if (existing !== null) {
        this.audit(
          "inbox.duplicate_delivery",
          "inbox",
          existing.inbox_id,
          { provider: parsed.provider, connectionId: parsed.connectionId },
        );
        return { inboxId: existing.inbox_id, inserted: false };
      }
      const inboxId = crypto.randomUUID();
      this.db
        .query(
          "INSERT INTO inbox(inbox_id,provider,connection_id,transport_event_id,conversation_id,event_json,status,available_at,created_at,updated_at) VALUES(?,?,?,?,?,?,'pending',?,?,?)",
        )
        .run(
          inboxId,
          parsed.provider,
          parsed.connectionId,
          parsed.transportEventId,
          parsed.conversationId,
          JSON.stringify(parsed),
          parsed.receivedAt,
          parsed.receivedAt,
          parsed.receivedAt,
        );
      return { inboxId, inserted: true };
    }).immediate();
  }

  countDuplicateDeliveries(
    provider: Provider,
    connectionId: string,
    transportEventId: string,
  ): number {
    const row = this.db
      .query(
        `SELECT COUNT(*) AS count
         FROM audit JOIN inbox ON inbox.inbox_id=audit.entity_id
         WHERE audit.action='inbox.duplicate_delivery'
           AND audit.entity_type='inbox'
           AND inbox.provider=?
           AND inbox.connection_id=?
           AND inbox.transport_event_id=?`,
      )
      .get(provider, connectionId, transportEventId) as { count: number };
    return Number(row.count);
  }

  getInbox(inboxId: string): InboxRecord | null {
    const row = this.db.query("SELECT * FROM inbox WHERE inbox_id=?").get(inboxId) as
      | InboxRow
      | null;
    return row === null ? null : inboxFromRow(row);
  }

  getInboxByTransportEvent(provider: string, connectionId: string, transportEventId: string): InboxRecord | null {
    const row = this.db.query("SELECT * FROM inbox WHERE provider=? AND connection_id=? AND transport_event_id=?")
      .get(provider, connectionId, transportEventId) as InboxRow | null;
    return row === null ? null : inboxFromRow(row);
  }

  latestConversationInbox(
    connectionId: string,
    conversationId: string,
  ): InboxRecord | null {
    const row = this.db.query(
      `SELECT * FROM inbox
       WHERE connection_id=? AND conversation_id=?
       ORDER BY created_at DESC,rowid DESC LIMIT 1`,
    ).get(connectionId, conversationId) as InboxRow | null;
    return row === null ? null : inboxFromRow(row);
  }

  getInboxByResponseId(responseId: string): InboxRecord | null {
    const normalized = responseId.trim();
    if (normalized === "") throw new Error("responseId is required");
    const row = this.db
      .query(
        `SELECT inbox.* FROM inbox
         JOIN message_effects ON message_effects.inbox_id=inbox.inbox_id
         WHERE message_effects.out_track_id=?`,
      )
      .get(normalized) as InboxRow | null;
    return row === null ? null : inboxFromRow(row);
  }

  ensureMessageEffect(inboxId: string): MessageEffectRecord {
    const normalizedInboxId = inboxId.trim();
    if (normalizedInboxId === "") throw new Error("inboxId is required");
    this.db
      .query(
        `INSERT INTO message_effects(
           inbox_id,out_track_id,content_digest,updated_at
         ) VALUES(?,?,?,?)
         ON CONFLICT(inbox_id) DO NOTHING`,
      )
      .run(
        normalizedInboxId,
        crypto.randomUUID(),
        contentDigest(""),
        Date.now(),
      );
    const effect = this.getMessageEffect(normalizedInboxId);
    if (effect === null) throw new Error(`inbox ${normalizedInboxId} not found`);
    return effect;
  }

  getMessageEffect(inboxId: string): MessageEffectRecord | null {
    const row = this.db
      .query("SELECT * FROM message_effects WHERE inbox_id=?")
      .get(inboxId) as MessageEffectRow | null;
    return row === null ? null : messageEffectFromRow(row);
  }

  captureMessageAllowedPathLiterals(
    inboxId: string,
    allowedPathLiterals: readonly string[],
  ): MessageEffectRecord {
    const unique = [...new Set(allowedPathLiterals)];
    if (
      unique.length > 256 || unique.some((path) =>
        path === "" || path !== path.trim() || Buffer.byteLength(path, "utf8") > 2_048
      ) || Buffer.byteLength(JSON.stringify(unique), "utf8") > 64 * 1_024
    ) {
      throw new Error("message path allowance is invalid");
    }
    return this.db.transaction(() => {
      const current = this.ensureMessageEffect(inboxId);
      if (current.allowedPathLiterals !== null) return current;
      this.db.query(
        `UPDATE message_effects
         SET allowed_path_literals_json=?,updated_at=?
         WHERE inbox_id=? AND allowed_path_literals_json IS NULL`,
      ).run(JSON.stringify(unique), Date.now(), inboxId);
      return this.getMessageEffect(inboxId)!;
    }).immediate();
  }

  recordReactionState(
    inboxId: string,
    state: ReactionState,
    error = "",
    reactionReceipt = "",
  ): MessageEffectRecord {
    const states = new Set<ReactionState>([
      "not_requested",
      "requested",
      "applied",
      "apply_failed",
      "removal_requested",
      "removed",
      "removal_failed",
      "failed",
    ]);
    if (!states.has(state)) throw new Error("invalid reaction state");
    return this.db.transaction(() => {
      const current = this.ensureMessageEffect(inboxId);
      const nextReceipt = state === "applied"
        ? reactionReceipt
            .replace(/[\u0000-\u001f\u007f]/gu, "")
            .trim()
            .slice(0, 512)
        : state === "removed" || state === "apply_failed" || state === "failed"
        ? ""
        : current.reactionReceipt;
      this.db
        .query(
          "UPDATE message_effects SET reaction_state=?,reaction_receipt=?,last_error=?,updated_at=? WHERE inbox_id=?",
        )
        .run(
          state,
          nextReceipt,
          state === "apply_failed" ||
            state === "removal_failed" ||
            state === "failed"
            ? safeErrorDetail(error)
            : "",
          Date.now(),
          inboxId,
        );
      return this.getMessageEffect(inboxId)!;
    }).immediate();
  }

  recordOutputEvent(
    inboxId: string,
    event: RuntimeOutputEvent,
  ): MessageEffectRecord {
    return this.db.transaction(() => {
      const current = this.ensureMessageEffect(inboxId);
      if (!Number.isInteger(event.sequence) || event.sequence <= current.runtimeCursor) {
        throw new PersistenceConflictError("Runtime output cursor is not monotonic");
      }
      const outputId = event.outputId.trim();
      if (outputId === "") throw new Error("Runtime output id is required");

      let disposition: OutputDisposition = current.outputDisposition;
      let content = current.content;
      if (event.kind === "started") {
        if (current.outputDisposition === "started") {
          throw new PersistenceConflictError(
            "Runtime output candidate was replaced before discard",
          );
        }
        disposition = "started";
        content = "";
      } else {
        if (current.outputId !== outputId || current.outputDisposition !== "started") {
          throw new PersistenceConflictError("Runtime output candidate state differs");
        }
        if (event.kind === "delta") {
          content += event.delta;
        } else if (event.kind === "progress") {
          // The Runtime settled an intermediate tool-turn stream: keep its
          // content as visible progress without claiming final acceptance;
          // a later "started" may reopen a replacement candidate stream.
          // The optional delta is the filtered tail the delivery layer
          // released from its stream buffer at settle time; append it so the
          // persisted content keeps the full prose.
          disposition = "progressed";
          if (event.delta !== undefined && event.delta !== "") {
            content += event.delta;
          }
        } else if (event.kind === "discarded") {
          disposition = "discarded";
          content = "";
        } else {
          disposition = "accepted";
        }
      }
      this.db
        .query(
          `UPDATE message_effects
           SET runtime_cursor=?,output_id=?,output_disposition=?,content=?,
               content_digest=?,last_error='',updated_at=?
           WHERE inbox_id=?`,
        )
        .run(
          event.sequence,
          outputId,
          disposition,
          content,
          contentDigest(content),
          Date.now(),
          inboxId,
        );
      return this.getMessageEffect(inboxId)!;
    }).immediate();
  }

  recordCardState(
    inboxId: string,
    update: {
      status: CardState;
      providerSequence?: number;
      content?: string;
      error?: string;
    },
  ): MessageEffectRecord {
    const states = new Set<CardState>([
      "not_created",
      "creating",
      "delivered",
      "streaming",
      "finalized",
      "failed",
    ]);
    if (!states.has(update.status)) throw new Error("invalid card state");
    return this.db.transaction(() => {
      const current = this.ensureMessageEffect(inboxId);
      const providerSequence = update.providerSequence ?? current.providerSequence;
      if (!Number.isInteger(providerSequence) || providerSequence < current.providerSequence) {
        throw new PersistenceConflictError("provider sequence is not monotonic");
      }
      const content = update.content ?? current.content;
      this.db
        .query(
          `UPDATE message_effects
           SET card_state=?,provider_sequence=?,content=?,content_digest=?,
               last_error=?,updated_at=?
           WHERE inbox_id=?`,
        )
        .run(
          update.status,
          providerSequence,
          content,
          contentDigest(content),
          update.status === "failed" || update.error !== undefined
            ? safeErrorDetail(update.error ?? "")
            : "",
          Date.now(),
          inboxId,
        );
      return this.getMessageEffect(inboxId)!;
    }).immediate();
  }

  claimInbox(owner: string, now: number, leaseMs: number): InboxRecord | null {
    return this.db.transaction(() => {
      const row = this.db
        .query(
          `SELECT inbox_id FROM inbox
           WHERE ((status IN ('pending','retry') AND available_at<=? AND lease_until IS NULL)
              OR (status='processing' AND lease_until<?))
           ORDER BY created_at,rowid LIMIT 1`,
        )
        .get(now, now) as { inbox_id: string } | null;
      if (row === null) return null;
      this.db
        .query(
          "UPDATE inbox SET status='processing',lease_owner=?,lease_until=?,attempt_count=attempt_count+1,updated_at=? WHERE inbox_id=?",
        )
        .run(owner, now + leaseMs, now, row.inbox_id);
      return this.getInbox(row.inbox_id);
    }).immediate();
  }

  heartbeatInbox(
    inboxId: string,
    owner: string,
    now: number,
    leaseMs: number,
  ): InboxRecord {
    if (
      inboxId.trim() === "" ||
      owner.trim() === "" ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !Number.isSafeInteger(leaseMs) ||
      leaseMs < 1
    ) {
      throw new Error("inbox heartbeat is invalid");
    }
    const changed = this.db
      .query(
        `UPDATE inbox SET lease_until=?,updated_at=?
         WHERE inbox_id=? AND status='processing' AND lease_owner=?
           AND lease_until>=?`,
      )
      .run(now + leaseMs, now, inboxId, owner, now);
    if (Number(changed.changes) !== 1) {
      throw new PersistenceConflictError("inbox lease ownership changed");
    }
    return this.getInbox(inboxId)!;
  }

  /**
   * Terminal writes by a lease holder are fenced by (lease_owner, attempt_count): attempt_count rises on
   * every claim, so it is the fencing token even when the same owner string re-claims. They return false
   * (and change nothing) when the lease was lost; callers must not treat that as an error.
   */
  retryInbox(inboxId: string, lease: InboxLease, error: string, availableAt: number): boolean {
    return this.#fencedInboxWrite(inboxId, lease, "retry", error, availableAt);
  }

  completeInbox(inboxId: string, lease: InboxLease, options: { diagnostic?: string } = {}): boolean {
    return this.#fencedInboxWrite(inboxId, lease, "completed", options.diagnostic ?? "", Date.now());
  }

  deadLetterInbox(inboxId: string, lease: InboxLease, error: string): boolean {
    return this.#fencedInboxWrite(inboxId, lease, "dead", error, Date.now());
  }

  /**
   * Completes a row that was never claimed (status pending or retry), e.g. an event answered by the channel
   * adapter itself. Returns false when the row is in any other state, including processing.
   */
  completeUnclaimedInbox(inboxId: string, options: { diagnostic?: string } = {}): boolean {
    const changed = this.db
      .query(
        `UPDATE inbox SET status='completed',last_error=?,available_at=?,lease_owner=NULL,lease_until=NULL,updated_at=?
         WHERE inbox_id=? AND status IN ('pending','retry') AND lease_until IS NULL`,
      )
      .run((options.diagnostic ?? "").slice(0, 2_000), Date.now(), Date.now(), inboxId);
    return Number(changed.changes) === 1;
  }

  /**
   * Fixture/diagnostic entry point that puts a row back to retry without holding its lease (simulating a
   * lost worker). Refuses a row that is processing under a live lease; an expired lease is allowed.
   */
  requeueInboxWithoutLease(inboxId: string, error: string, availableAt: number, now: number = Date.now()): boolean {
    const changed = this.db
      .query(
        `UPDATE inbox SET status='retry',last_error=?,available_at=?,lease_owner=NULL,lease_until=NULL,updated_at=?
         WHERE inbox_id=? AND NOT (status='processing' AND lease_until>=?)`,
      )
      .run(error.slice(0, 2_000), availableAt, Date.now(), inboxId, now);
    return Number(changed.changes) === 1;
  }

  #fencedInboxWrite(
    inboxId: string,
    lease: InboxLease,
    status: InboxRecord["status"],
    error: string,
    availableAt: number,
  ): boolean {
    const changed = this.db
      .query(
        `UPDATE inbox SET status=?,last_error=?,available_at=?,lease_owner=NULL,lease_until=NULL,updated_at=?
         WHERE inbox_id=? AND status='processing' AND lease_owner=? AND attempt_count=?`,
      )
      .run(status, error.slice(0, 2_000), availableAt, Date.now(), inboxId, lease.owner, lease.attempt);
    return Number(changed.changes) === 1;
  }

  #revokeHostCapabilityGrants(installationId: string, now: number): void {
    this.db.query("UPDATE host_capability_grants SET revoked_at=? WHERE installation_id=? AND revoked_at IS NULL").run(now, installationId);
  }

  // ---- host capability grants (M6) ----

  /** Idempotent per (client_request_id, capability): a resubmission keeps the first grant. */
  recordHostCapabilityGrant(input: Omit<HostCapabilityGrant, "createdAt" | "revokedAt"> & { createdAt?: number }): HostCapabilityGrant {
    this.db.query(`INSERT INTO host_capability_grants(client_request_id,capability,agent_id,installation_id,binding_epoch,
        source_forget_epoch,sender_id,source,source_id,created_at,revoked_at) VALUES(?,?,?,?,?,?,?,?,?,?,NULL)
      ON CONFLICT(client_request_id,capability) DO NOTHING`)
      .run(input.clientRequestId, input.capability, input.agentId, input.installationId, input.bindingEpoch,
        input.sourceForgetEpoch, input.senderId, input.source, input.sourceId, input.createdAt ?? Date.now());
    return this.getHostCapabilityGrant(input.clientRequestId, input.capability)!;
  }

  getHostCapabilityGrant(clientRequestId: string, capability: string): HostCapabilityGrant | null {
    const row = this.db.query(`SELECT client_request_id AS clientRequestId, capability, agent_id AS agentId, installation_id AS installationId,
        binding_epoch AS bindingEpoch, source_forget_epoch AS sourceForgetEpoch, sender_id AS senderId, source, source_id AS sourceId,
        created_at AS createdAt, revoked_at AS revokedAt FROM host_capability_grants WHERE client_request_id=? AND capability=?`)
      .get(clientRequestId, capability) as HostCapabilityGrant | null;
    return row;
  }

  listHostCapabilityGrants(installationId: string): HostCapabilityGrant[] {
    return this.db.query(`SELECT client_request_id AS clientRequestId, capability, agent_id AS agentId, installation_id AS installationId,
        binding_epoch AS bindingEpoch, source_forget_epoch AS sourceForgetEpoch, sender_id AS senderId, source, source_id AS sourceId,
        created_at AS createdAt, revoked_at AS revokedAt FROM host_capability_grants WHERE installation_id=? ORDER BY created_at,client_request_id`)
      .all(installationId) as HostCapabilityGrant[];
  }

  /** The foreground admission a Runtime client_request_id belongs to (M6: tool-read session, grant epochs). */
  admissionByClientRequest(clientRequestId: string): InboxRunAdmission | null {
    const row = this.db.query("SELECT inbox_id FROM inbox_run_admissions WHERE client_request_id=?").get(clientRequestId) as { inbox_id: string } | null;
    return row === null ? null : this.getInboxRunAdmission(row.inbox_id);
  }

  #invalidateForegroundSessions(installationId: string, now: number): void {
    const prefix = `${installationId}:foreground`;
    this.db.query(`UPDATE runtime_sessions SET invalidated_at=?
      WHERE session_scope_id=? OR substr(session_scope_id,1,?)=?`)
      .run(now, prefix, prefix.length + 1, `${prefix}:`);
  }

  getInboxRunAdmission(inboxId: string): InboxRunAdmission | null {
    const row = this.db.query(`SELECT inbox_id AS inboxId, installation_id AS installationId,
      binding_epoch AS bindingEpoch, agent_id AS agentId, agent_revision AS agentRevision,
      session_scope_id AS sessionScopeId, runtime_session_id AS runtimeSessionId,
      client_request_id AS clientRequestId, frozen_at AS frozenAt,
      accepted_run_id AS acceptedRunId, accepted_at AS acceptedAt,
      allow_question_reply AS allowQuestionReply, legacy, source_forget_epoch AS sourceForgetEpoch,
      admission_format AS admissionFormat, admission_seq AS admissionSeq, submit_manifest_json AS submitManifestJson
      FROM inbox_run_admissions WHERE inbox_id=?`).get(inboxId) as (Omit<InboxRunAdmission, "submitManifest"> & { submitManifestJson: string | null }) | null;
    if (row === null) return null;
    const { submitManifestJson, ...rest } = row;
    return { ...rest, allowQuestionReply: Boolean(row.allowQuestionReply), legacy: Boolean(row.legacy),
      submitManifest: submitManifestJson === null ? null : JSON.parse(submitManifestJson) as InboxRunAdmission["submitManifest"] };
  }

  freezeInboxRunAdmission(raw: Omit<InboxRunAdmission, "frozenAt" | "acceptedRunId" | "acceptedAt" | "legacy" | "allowQuestionReply" | "sourceForgetEpoch" | "admissionFormat" | "admissionSeq" | "submitManifest"> & {
    allowQuestionReply?: boolean; sourceForgetEpoch?: number | null; admissionSeq?: number | null;
  }): InboxRunAdmission {
    // Every admission M4 code writes is `m4` (plan "M4 升级边界" step 4).
    const input = { ...raw, sourceForgetEpoch: raw.sourceForgetEpoch ?? null, admissionSeq: raw.admissionSeq ?? null, admissionFormat: "m4" as const };
    return this.db.transaction(() => {
      const existing = this.getInboxRunAdmission(input.inboxId);
      if (existing !== null) {
        if (Object.entries(input).some(([key, value]) => value !== undefined && existing[key as keyof InboxRunAdmission] !== value)) throw new Error("admission identity conflict");
        return existing;
      }
      const installation = this.getInstallation(input.installationId);
      const session = this.getRuntimeSession(input.sessionScopeId);
      if (!installation?.enabled || installation.state !== "active" || installation.agentId !== input.agentId ||
          installation.bindingEpoch !== input.bindingEpoch || session?.boundEpoch !== input.bindingEpoch ||
          session.invalidatedAt !== null || session.runtimeSessionId !== input.runtimeSessionId) throw new Error("admission binding changed; retry inbox");
      this.db.query(`INSERT INTO inbox_run_admissions(inbox_id,installation_id,binding_epoch,agent_id,agent_revision,
          session_scope_id,runtime_session_id,client_request_id,frozen_at,accepted_run_id,accepted_at,allow_question_reply,legacy,
          source_forget_epoch,admission_format,admission_seq,submit_manifest_json) VALUES(?,?,?,?,?,?,?,?,?,NULL,NULL,?,0,?,'m4',?,NULL)`)
        .run(input.inboxId,input.installationId,input.bindingEpoch,input.agentId,input.agentRevision,
          input.sessionScopeId,input.runtimeSessionId,input.clientRequestId,Date.now(),input.allowQuestionReply ? 1 : 0,
          input.sourceForgetEpoch,input.admissionSeq);
      return this.getInboxRunAdmission(input.inboxId)!;
    }).immediate();
  }

  recoverRecordedAdmission(inboxId: string, agentId: string, agentRevision: number): InboxRunAdmission {
    return this.db.transaction(() => {
      const run = this.getRun(inboxId);
      if (run === null || this.getAgentRevision(agentId,agentRevision) === null) throw new Error("legacy admission identity unavailable");
      const session = this.db.query("SELECT session_scope_id,bound_epoch,invalidated_at FROM runtime_sessions WHERE runtime_session_id=?").get(run.runtimeSessionId) as {session_scope_id:string;bound_epoch:number|null;invalidated_at:number|null}|null;
      const epoch = session?.invalidated_at === null && session.bound_epoch === this.getForegroundBindingEpoch(session.session_scope_id) ? session.bound_epoch ?? 0 : 0;
      // A legacy receipt predates M2 admissions: its source epoch cannot be
      // proven, so it stays unknown (null) and never feeds learning (L2(c)).
      this.db.query(`INSERT INTO inbox_run_admissions(inbox_id,installation_id,binding_epoch,agent_id,agent_revision,
          session_scope_id,runtime_session_id,client_request_id,frozen_at,accepted_run_id,accepted_at,allow_question_reply,legacy,
          source_forget_epoch) VALUES(?,?,?,?,?,?,?,?,?,?,?,0,1,NULL) ON CONFLICT(inbox_id) DO NOTHING`)
        .run(inboxId,run.installationId,epoch,agentId,agentRevision,session?.session_scope_id ?? `${run.installationId}:foreground`,run.runtimeSessionId,`voxloom:${inboxId}`,Date.now(),run.runtimeRunId,Date.now());
      const recovered = this.getInboxRunAdmission(inboxId)!;
      if (recovered.acceptedRunId !== run.runtimeRunId || recovered.runtimeSessionId !== run.runtimeSessionId ||
          recovered.agentId !== agentId || recovered.agentRevision !== agentRevision) throw new Error("legacy admission identity conflict");
      return recovered;
    }).immediate();
  }

  /**
   * M4 write-ahead log: the rows actually submitted, persisted before the
   * submission is sent. Only an unaccepted admission may be (re)written.
   */
  writeSubmitManifest(inboxId: string, clientRequestId: string, manifest: { admission_seq: number; candidate_ids: readonly string[] }): void {
    const changed = this.db.query(`UPDATE inbox_run_admissions SET submit_manifest_json=?
      WHERE inbox_id=? AND client_request_id=? AND accepted_run_id IS NULL AND admission_seq=?`)
      .run(JSON.stringify({ admission_seq: manifest.admission_seq, candidate_ids: [...manifest.candidate_ids] }), inboxId, clientRequestId, manifest.admission_seq);
    if (changed.changes !== 1) throw new Error("submit manifest conflict");
  }

  // ---- M4 upgrade boundary ----

  hasMemoryUpgradeMarker(markerKey: string): boolean {
    return this.db.query("SELECT 1 FROM memory_upgrade_markers WHERE marker_key=?").get(markerKey) !== null;
  }

  memoryUpgradeMarker(markerKey: string): { markerKey: string; completedAt: number } | null {
    const row = this.db.query("SELECT marker_key,completed_at FROM memory_upgrade_markers WHERE marker_key=?").get(markerKey) as
      { marker_key: string; completed_at: number } | null;
    return row === null ? null : { markerKey: row.marker_key, completedAt: row.completed_at };
  }

  /**
   * Plan "M4 升级边界" step 2: in ONE registry transaction, invalidate every
   * `legacy` foreground session (`${inst}:foreground` and
   * `${inst}:foreground:${sender}` only) and write the completion marker.
   * Registry only: no workspace is read. Idempotent.
   */
  invalidatePreM4Sessions(now: number): { invalidated: number; alreadyComplete: boolean } {
    return this.db.transaction(() => {
      const already = this.hasMemoryUpgradeMarker(M4_PRE_SESSION_INVALIDATION_MARKER);
      const legacy = (this.db.query("SELECT session_scope_id FROM runtime_sessions WHERE tracking_mode='legacy' AND invalidated_at IS NULL")
        .all() as { session_scope_id: string }[]).map(row => row.session_scope_id).filter(scope => FOREGROUND_SESSION_SCOPE.test(scope));
      const update = this.db.query("UPDATE runtime_sessions SET invalidated_at=? WHERE session_scope_id=? AND tracking_mode='legacy' AND invalidated_at IS NULL");
      for (const scope of legacy) update.run(now, scope);
      Registry.onPreM4Invalidation?.();
      if (!already) {
        this.db.query("INSERT INTO memory_upgrade_markers(marker_key,completed_at) VALUES(?,?)").run(M4_PRE_SESSION_INVALIDATION_MARKER, now);
      }
      if (legacy.length > 0 || !already) {
        this.audit("memory.m4_pre_session_invalidation", "registry", M4_PRE_SESSION_INVALIDATION_MARKER,
          { invalidated: legacy.length, reason: "invalidated_by_m4_migration" });
      }
      return { invalidated: legacy.length, alreadyComplete: already };
    }).immediate();
  }

  acceptInboxRunAdmission(inboxId: string, clientRequestId: string, runId: string, questionContinuation = false): void {
    this.db.transaction(() => {
      const changed = this.db.query(`UPDATE inbox_run_admissions SET accepted_run_id=?, accepted_at=COALESCE(accepted_at,?)
        WHERE inbox_id=? AND client_request_id=? AND (accepted_run_id IS NULL OR accepted_run_id=?)`)
        .run(runId,Date.now(),inboxId,clientRequestId,runId);
      if (changed.changes !== 1) throw new Error("admission acceptance conflict");
      const admission = this.getInboxRunAdmission(inboxId)!;
      // L6: lineage is written in the same transaction as accepted_run_id and
      // copies the frozen admission epoch, never the current one.
      if (admission.sourceForgetEpoch !== null) {
        const lineage = this.getRunLineage(runId);
        if (questionContinuation && lineage !== null && lineage.inboxId !== inboxId) {
          // Runtime verified this reply belongs to an existing question. Keep
          // the originating inbox/epoch immutable; the new inbox references it.
          const parent = lineage.inboxId === null ? null : this.getInboxRunAdmission(lineage.inboxId);
          if (!admission.allowQuestionReply || lineage.sourceKind !== "foreground" ||
              lineage.installationId !== admission.installationId || lineage.sessionScopeId !== admission.sessionScopeId ||
              lineage.runtimeSessionId !== admission.runtimeSessionId || lineage.sourceForgetEpoch !== admission.sourceForgetEpoch ||
              parent === null || parent.agentId !== admission.agentId || parent.agentRevision !== admission.agentRevision) {
            throw new PersistenceConflictError("runtime run lineage identity conflict");
          }
          return;
        }
        this.#appendRunLineage({
          runtimeRunId: runId, installationId: admission.installationId,
          sessionScopeId: admission.sessionScopeId, runtimeSessionId: admission.runtimeSessionId,
          sourceForgetEpoch: admission.sourceForgetEpoch, sourceKind: "foreground",
          inboxId, codingTaskId: null, createdAt: Date.now(),
        });
      }
    }).immediate();
  }

  #appendRunLineage(record: RuntimeRunLineage): void {
    const existing = this.getRunLineage(record.runtimeRunId);
    if (existing !== null) {
      const same = existing.installationId === record.installationId && existing.sessionScopeId === record.sessionScopeId &&
        existing.runtimeSessionId === record.runtimeSessionId && existing.sourceForgetEpoch === record.sourceForgetEpoch &&
        existing.sourceKind === record.sourceKind && existing.inboxId === record.inboxId && existing.codingTaskId === record.codingTaskId;
      if (!same) throw new PersistenceConflictError("runtime run lineage identity conflict");
      return;
    }
    this.db.query(`INSERT INTO runtime_run_lineage(runtime_run_id,installation_id,session_scope_id,runtime_session_id,
        source_forget_epoch,source_kind,inbox_id,coding_task_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(record.runtimeRunId, record.installationId, record.sessionScopeId, record.runtimeSessionId,
        record.sourceForgetEpoch, record.sourceKind, record.inboxId, record.codingTaskId, record.createdAt);
  }

  /** Test and recovery seam; normal writes go through acceptInboxRunAdmission. */
  appendRunLineage(record: RuntimeRunLineage): void {
    this.db.transaction(() => this.#appendRunLineage(record)).immediate();
  }

  /**
   * Only resolveSourceEpoch (src/knowledge/source-epoch.ts) may read this for
   * epoch decisions (plan L8 query order).
   */
  getRunLineage(runtimeRunId: string): RuntimeRunLineage | null {
    const row = this.db.query(`SELECT runtime_run_id AS runtimeRunId, installation_id AS installationId,
      session_scope_id AS sessionScopeId, runtime_session_id AS runtimeSessionId,
      source_forget_epoch AS sourceForgetEpoch, source_kind AS sourceKind, inbox_id AS inboxId,
      coding_task_id AS codingTaskId, created_at AS createdAt
      FROM runtime_run_lineage WHERE runtime_run_id=?`).get(runtimeRunId) as RuntimeRunLineage | null;
    return row;
  }

  /** Retention counts from the run's terminal time; unfinished runs are kept. */
  purgeRunLineage(now: number): number {
    const cutoff = now - RUN_LINEAGE_RETENTION_MS;
    const changed = this.db.query(`DELETE FROM runtime_run_lineage WHERE runtime_run_id IN (
        SELECT l.runtime_run_id FROM runtime_run_lineage l JOIN runs r ON r.runtime_run_id=l.runtime_run_id
        WHERE r.status IN ('completed','failed','cancelled','partial') AND r.updated_at<=?)`).run(cutoff);
    return Number(changed.changes);
  }

  /**
   * G3 registry side of host prompts (mode A command prompt_redact): the
   * outbound body and the finalized card content of the given inboxes carry
   * a quoted memory entry; both are replaced by a fixed placeholder.
   */
  redactPromptCopies(inboxIds: readonly string[]): { outbound: number; cards: number } {
    if (inboxIds.length === 0) return { outbound: 0, cards: 0 };
    const placeholders = inboxIds.map(() => "?").join(",");
    const outbound = this.db.query(`UPDATE outbound SET body_json=? WHERE inbox_id IN (${placeholders})
        OR (reply_inbox_id IN (${placeholders}) AND inbox_id GLOB '*~[0-9][0-9][0-9]')`)
      .run(JSON.stringify({ text: FORGOTTEN_PLACEHOLDER, format: "text" }), ...inboxIds, ...inboxIds);
    const cards = this.db.query(`UPDATE message_effects SET content=?,content_digest=? WHERE card_state='finalized' AND inbox_id IN (${placeholders})`)
      .run(FORGOTTEN_PLACEHOLDER, createHash("sha256").update(FORGOTTEN_PLACEHOLDER).digest("hex"), ...inboxIds);
    return { outbound: Number(outbound.changes), cards: Number(cards.changes) };
  }

  /** C9 after a registry rewrite: truncate the WAL so old pages leave the file. */
  checkpointTruncate(): void {
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  /** Test seam for "lineage missing before the reply was written" (plan 2.10 fixture). */
  deleteRunLineageForTest(runtimeRunId: string): void {
    this.db.query("DELETE FROM runtime_run_lineage WHERE runtime_run_id=?").run(runtimeRunId);
  }

  // ---- group memory stewards (M3) ----

  listMemoryStewards(installationId: string): MemoryStewardRecord[] {
    return (this.db.query(`SELECT installation_id,actor_id,added_by,created_at FROM installation_memory_stewards
      WHERE installation_id=? ORDER BY created_at,actor_id`).all(installationId) as Array<{
        installation_id: string; actor_id: string; added_by: string; created_at: number;
      }>).map(row => ({ installationId: row.installation_id, actorId: row.actor_id, addedBy: row.added_by, createdAt: row.created_at }));
  }

  isMemorySteward(installationId: string, actorId: string): boolean {
    return this.db.query("SELECT 1 FROM installation_memory_stewards WHERE installation_id=? AND actor_id=?")
      .get(installationId, actorId) !== null;
  }

  /** Every write is audited (M3); only the operator surfaces call this. */
  addMemorySteward(input: { installationId: string; actorId: string; addedBy: string; now?: number }): MemoryStewardRecord {
    const actorId = input.actorId.trim();
    if (actorId === "" || actorId.length > 256) throw new Error("steward actor ID is invalid");
    const now = input.now ?? Date.now();
    return this.db.transaction(() => {
      if (this.getInstallation(input.installationId) === null) throw new Error("installation not found");
      const changed = this.db.query(`INSERT OR IGNORE INTO installation_memory_stewards(installation_id,actor_id,added_by,created_at)
        VALUES(?,?,?,?)`).run(input.installationId, actorId, input.addedBy, now);
      this.audit(Number(changed.changes) === 1 ? "memory_steward.add" : "memory_steward.add_existing", "installation",
        input.installationId, { actorId, addedBy: input.addedBy });
      return this.listMemoryStewards(input.installationId).find(row => row.actorId === actorId)!;
    }).immediate();
  }

  removeMemorySteward(input: { installationId: string; actorId: string; removedBy: string }): boolean {
    return this.db.transaction(() => {
      const changed = this.db.query("DELETE FROM installation_memory_stewards WHERE installation_id=? AND actor_id=?")
        .run(input.installationId, input.actorId);
      this.audit(Number(changed.changes) === 1 ? "memory_steward.remove" : "memory_steward.remove_missing", "installation",
        input.installationId, { actorId: input.actorId, removedBy: input.removedBy });
      return Number(changed.changes) === 1;
    }).immediate();
  }

  memoryStewardAudit(installationId: string): Array<{ action: string; detail: Record<string, unknown>; createdAt: number }> {
    return (this.db.query(`SELECT action,detail_json,created_at FROM audit WHERE entity_type='installation' AND entity_id=?
      AND action LIKE 'memory_steward.%' ORDER BY created_at,rowid`).all(installationId) as Array<{ action: string; detail_json: string; created_at: number }>)
      .map(row => ({ action: row.action, detail: JSON.parse(row.detail_json) as Record<string, unknown>, createdAt: row.created_at }));
  }

  /** Conservative: only a discovered direct conversation counts as direct. */
  installationConversationKind(installation: { connectionId: string; conversationId: string }): "group" | "direct" {
    return this.getDiscovered(installation.connectionId, installation.conversationId)?.conversationKind === "direct" ? "direct" : "group";
  }

  // ---- group memory prompts, digest and redaction (M5) ----

  /** M5: how this installation proactively prompts about memory (default immediate, "已定默认" 2). */
  memoryPrompts(installationId: string): MemoryPromptMode {
    const row = this.db.query("SELECT memory_prompts FROM installations WHERE installation_id=?")
      .get(installationId) as { memory_prompts: string } | null;
    const mode = row?.memory_prompts;
    return mode === "digest" || mode === "off" ? mode : "immediate";
  }

  /** Operator only (CLI/console): `digest` is never switched on from a group message. */
  setMemoryPrompts(input: { installationId: string; mode: MemoryPromptMode; changedBy: string }): MemoryPromptMode {
    if (!MEMORY_PROMPT_MODES.includes(input.mode)) throw new Error("memory prompts must be immediate, digest or off");
    return this.db.transaction(() => {
      const before = this.getInstallation(input.installationId);
      if (before === null) throw new Error("installation not found");
      const previous = this.memoryPrompts(input.installationId);
      this.db.query("UPDATE installations SET memory_prompts=?,updated_at=? WHERE installation_id=?")
        .run(input.mode, Date.now(), input.installationId);
      this.audit("memory_prompts.set", "installation", input.installationId, { from: previous, to: input.mode, changedBy: input.changedBy });
      return input.mode;
    }).immediate();
  }

  /**
   * M5 mode A effect of `memory_digest`: one confirmed memory_digest
   * announcement to the installation's own conversation, unique by the
   * command ID (the events table's UNIQUE(command_id)). The body arrives
   * rendered by the workspace; the registry never reads workspace rows.
   */
  createMemoryDigestAnnouncement(input: {
    commandId: string; installationId: string; bindingEpoch: number; digestDay: string; body: string; now: number;
  }): { status: "created"; announcementId: string } | { status: "skipped_inactive" | "cancelled"; reason: string } {
    const store = this.announcements();
    const existing = store.forCommand(input.commandId, "draft_created");
    if (existing !== null) return { status: "created", announcementId: existing.announcementId };
    const installation = this.getInstallation(input.installationId);
    if (installation === null || installation.state !== "active" || !installation.enabled) {
      return { status: "skipped_inactive", reason: "installation_inactive" };
    }
    if (installation.bindingEpoch !== input.bindingEpoch) return { status: "cancelled", reason: "binding_epoch_changed" };
    const agent = this.resolveInstallationAgent(installation);
    if (agent === null || !agent.enabled) return { status: "skipped_inactive", reason: "agent_unavailable" };
    const inbox = this.latestConversationInbox(installation.connectionId, installation.conversationId);
    const discovered = this.getDiscovered(installation.connectionId, installation.conversationId);
    const conversationKind = discovered?.conversationKind ?? inbox?.event.conversationKind;
    if (inbox === null || (conversationKind !== "group" && conversationKind !== "direct")) {
      return { status: "skipped_inactive", reason: "no_conversation_context" };
    }
    const announcementId = `memory-digest-${createHash("sha256").update(input.commandId).digest("hex").slice(0, 32)}`;
    const draft = store.createDraft({
      commandId: input.commandId,
      announcementId,
      agentId: agent.agentId,
      agentRevision: agent.revision,
      agentDisplayName: agent.displayName,
      prompt: `群记忆每日汇总 ${input.digestDay}`,
      body: input.body,
      origin: "memory_digest",
      targets: [{
        kind: "conversation",
        targetId: installation.installationId,
        installationId: installation.installationId,
        provider: installation.provider,
        connectionId: installation.connectionId,
        conversationId: installation.conversationId,
        conversationKind,
        senderId: inbox.event.senderId,
        displayName: discovered?.displayName.trim() || (conversationKind === "group" ? "群聊" : "单聊"),
      }],
      now: input.now,
    });
    if (draft.status === "draft") {
      store.confirm({ commandId: `${input.commandId}:confirm`, announcementId, expectedRevision: draft.revision, now: input.now });
    }
    return { status: "created", announcementId };
  }

  /** M5, C6: announcements created by these digest commands get their event text rewritten. */
  redactDigestAnnouncements(input: { commandIds: readonly string[]; forgetId: string; now: number }): { announcements: string[]; events: number } {
    const store = this.announcements();
    const announcements: string[] = [];
    let events = 0;
    for (const commandId of input.commandIds) {
      const announcement = store.forCommand(commandId);
      if (announcement === null) continue;
      const result = store.redact({ commandId: `redact:${announcement.announcementId}:${input.forgetId}`,
        announcementId: announcement.announcementId, forgetId: input.forgetId, now: input.now });
      if (result.redacted) announcements.push(announcement.announcementId);
      events += result.events;
    }
    return { announcements, events };
  }

  getAppliedMemoryCommand(commandId: string): { appliedAt: number; resultJson: string } | null {
    return this.db.query("SELECT applied_at AS appliedAt, result_json AS resultJson FROM applied_memory_commands WHERE command_id=?")
      .get(commandId) as { appliedAt: number; resultJson: string } | null;
  }

  /** Mode A step 3: effect and applied marker commit together; a replay only reads the marker. */
  applyMemoryCommand(commandId: string, effect: () => unknown, now: number): { replayed: boolean; resultJson: string } {
    return this.db.transaction(() => {
      const existing = this.getAppliedMemoryCommand(commandId);
      if (existing !== null) return { replayed: true, resultJson: existing.resultJson };
      const resultJson = JSON.stringify(effect() ?? null);
      this.db.query("INSERT INTO applied_memory_commands(command_id,applied_at,result_json) VALUES(?,?,?)").run(commandId, now, resultJson);
      return { replayed: false, resultJson };
    }).immediate();
  }

  discardUnacceptedAdmission(inboxId: string, clientRequestId: string): void {
    const changed = this.db.query(`DELETE FROM inbox_run_admissions WHERE inbox_id=? AND client_request_id=? AND accepted_run_id IS NULL`)
      .run(inboxId,clientRequestId);
    if (changed.changes !== 1) throw new Error("admission replay conflict");
  }

  /** Missing historical admissions are handled by the grant's legacy audit fence. */
  isAdmissionAuthorityCurrent(clientRequestId: string): boolean {
    const row = this.db.query(`SELECT installation_id,binding_epoch,agent_id FROM inbox_run_admissions WHERE client_request_id=?`)
      .get(clientRequestId) as { installation_id: string; binding_epoch: number; agent_id: string } | null;
    if (row === null) return true;
    const installation = this.getInstallation(row.installation_id);
    return installation?.enabled === true && installation.state === "active" &&
      installation.agentId === row.agent_id && installation.bindingEpoch === row.binding_epoch;
  }

  isLegacyGrantCurrent(installationId: string, agentId: string, createdAt: number, clientRequestId?: string): boolean {
    if (clientRequestId !== undefined && this.db.query("SELECT 1 FROM inbox_run_admissions WHERE client_request_id=?").get(clientRequestId) !== null) return this.isAdmissionAuthorityCurrent(clientRequestId);
    const installation = this.getInstallation(installationId);
    return installation?.enabled === true && installation.state === "active" && installation.agentId === agentId &&
      this.db.query("SELECT 1 FROM audit WHERE entity_id=? AND (action IN ('installation.rebind','installation.unbind') OR (action='group.bind' AND json_extract(detail_json,'$.revision')>1)) AND created_at>=? LIMIT 1").get(installationId,createdAt) === null;
  }

  isHostSkillSessionCurrent(runtimeSessionId: string): boolean {
    if (this.db.query("SELECT 1 FROM invalidated_runtime_sessions WHERE runtime_session_id=?").get(runtimeSessionId) !== null) return false;
    // The session mapping is replaced on rebind. Admissions keep the old ID so
    // late tools and continuations remain fenced even after that replacement.
    const row = this.db.query("SELECT client_request_id FROM inbox_run_admissions WHERE runtime_session_id=? ORDER BY frozen_at LIMIT 1")
      .get(runtimeSessionId) as { client_request_id: string } | null;
    if (row !== null) return this.isAdmissionAuthorityCurrent(row.client_request_id);
    const session = this.db.query("SELECT invalidated_at,bound_epoch,session_scope_id FROM runtime_sessions WHERE runtime_session_id=?")
      .get(runtimeSessionId) as { invalidated_at: number | null; bound_epoch: number | null; session_scope_id: string } | null;
    if (session === null) return true; // Non-foreground sessions retain their own authority policy.
    const installationId = foregroundInstallationId(session.session_scope_id);
    if (installationId !== null) {
      const installation = this.getInstallation(installationId);
      if (!installation?.enabled || installation.state !== "active") return false;
    }
    return session.invalidated_at === null && session.bound_epoch === this.getForegroundBindingEpoch(session.session_scope_id);
  }

  /** G1 (b): fence one session whose reuse check failed (registry-only, mode B). */
  invalidateRuntimeSession(sessionScopeId: string, now: number): void {
    this.db.query("UPDATE runtime_sessions SET invalidated_at=COALESCE(invalidated_at,?) WHERE session_scope_id=?").run(now, sessionScopeId);
  }

  getForegroundBindingEpoch(sessionScopeId: string): number | null {
    const installationId = foregroundInstallationId(sessionScopeId);
    return installationId === null ? null : this.getInstallation(installationId)?.bindingEpoch ?? null;
  }

  getRuntimeSession(sessionScopeId: string): RuntimeSessionRecord | null {
    const row = this.db
      .query("SELECT * FROM runtime_sessions WHERE session_scope_id=?")
      .get(sessionScopeId) as RuntimeSessionRow | null;
    return row === null ? null : runtimeSessionFromRow(row);
  }

  recordRuntimeSession(record: RuntimeSessionRecord): RuntimeSessionRecord {
    return this.db.transaction(() => {
      const existing = this.getRuntimeSession(record.sessionScopeId);
      if (existing !== null) {
        const normalized: RuntimeSessionRecord = { ...record, trackingMode: record.trackingMode ?? "precise" };
        const keys = new Set([...Object.keys(existing), ...Object.keys(normalized)]) as Set<keyof RuntimeSessionRecord>;
        if (![...keys].every(key => (existing[key] ?? null) === (normalized[key] ?? null))) {
          throw new PersistenceConflictError("Runtime session replay differs");
        }
        return existing;
      }
      this.db
        .query(
          `INSERT INTO runtime_sessions(
             session_scope_id,created_instruction_revision,repository_id,
             runtime_session_id,requested_capabilities_digest,
             repository_root_digest,generation,created_at,updated_at,bound_epoch,invalidated_at,
             created_forget_epoch,tracking_mode,max_parallel_runs
           ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          record.sessionScopeId,
          record.createdInstructionRevision,
          record.repositoryId,
          record.runtimeSessionId,
          record.requestedCapabilitiesDigest,
          record.repositoryRootDigest,
          record.generation,
          record.createdAt,
          record.updatedAt,
          record.boundEpoch,
          record.invalidatedAt,
          record.createdForgetEpoch ?? null,
          record.trackingMode ?? "precise",
          record.maxParallelRuns ?? null,
        );
      return record;
    }).immediate();
  }

  replaceRuntimeSession(
    record: RuntimeSessionRecord,
    expectedGeneration: number,
  ): RuntimeSessionRecord {
    if (record.generation !== expectedGeneration + 1) {
      throw new PersistenceConflictError("Runtime session generation is invalid");
    }
    return this.db.transaction(() => {
      this.db.query(`INSERT OR IGNORE INTO invalidated_runtime_sessions SELECT runtime_session_id FROM runtime_sessions
        WHERE session_scope_id=? AND (invalidated_at IS NOT NULL OR bound_epoch IS NOT ?)`)
        .run(record.sessionScopeId,record.boundEpoch);
      const changed = this.db
        .query(
          `UPDATE runtime_sessions
           SET created_instruction_revision=?,repository_id=?,runtime_session_id=?,
               requested_capabilities_digest=?,repository_root_digest=?,
               generation=?,created_at=?,updated_at=?,bound_epoch=?,invalidated_at=NULL,
               created_forget_epoch=?,tracking_mode=?,max_parallel_runs=?
           WHERE session_scope_id=? AND generation=?`,
        )
        .run(
          record.createdInstructionRevision,
          record.repositoryId,
          record.runtimeSessionId,
          record.requestedCapabilitiesDigest,
          record.repositoryRootDigest,
          record.generation,
          record.createdAt,
          record.updatedAt,
          record.boundEpoch,
          record.createdForgetEpoch ?? null,
          record.trackingMode ?? "precise",
          record.maxParallelRuns ?? null,
          record.sessionScopeId,
          expectedGeneration,
        );
      if (Number(changed.changes) !== 1) {
        throw new PersistenceConflictError("Runtime session replacement conflict");
      }
      return this.getRuntimeSession(record.sessionScopeId)!;
    }).immediate();
  }

  getAgentSkillOperation(
    subjectId: string,
    runId: string,
    callId: string,
  ): AgentSkillOperationRecord | null {
    const row = this.db.query(
      `SELECT * FROM agent_skill_operations
       WHERE subject_id=? AND run_id=? AND call_id=?`,
    ).get(subjectId, runId, callId) as AgentSkillOperationRow | null;
    return row === null ? null : agentSkillOperationFromRow(row);
  }

  beginAgentSkillOperation(input: {
    subjectId: string;
    subjectRevision: number;
    sessionId: string;
    runId: string;
    callId: string;
    operation: AgentSkillOperationRecord["operation"];
    requestDigest: string;
    prepared: Record<string, unknown>;
  }): AgentSkillOperationRecord {
    if (!Number.isSafeInteger(input.subjectRevision) || input.subjectRevision < 1 ||
      !/^[0-9a-f]{64}$/u.test(input.requestDigest) ||
      [input.subjectId, input.sessionId, input.runId, input.callId].some(value => value.trim() === "")) {
      throw new Error("Invalid Agent Skill operation identity");
    }
    return this.db.transaction(() => {
      const existing = this.getAgentSkillOperation(input.subjectId, input.runId, input.callId);
      if (existing !== null) {
        if (existing.subjectRevision !== input.subjectRevision || existing.sessionId !== input.sessionId ||
          existing.operation !== input.operation || existing.requestDigest !== input.requestDigest) {
          throw new PersistenceConflictError("Agent Skill operation idempotency conflict: request differs");
        }
        return existing;
      }
      const now = Date.now();
      this.db.query(
        `INSERT INTO agent_skill_operations(
           subject_id,subject_revision,session_id,run_id,call_id,operation,
           request_digest,status,prepared_json,result_json,error_text,created_at,updated_at
         ) VALUES(?,?,?,?,?,?,?,'prepared',?,'','',?,?)`,
      ).run(
        input.subjectId,
        input.subjectRevision,
        input.sessionId,
        input.runId,
        input.callId,
        input.operation,
        input.requestDigest,
        JSON.stringify(input.prepared),
        now,
        now,
      );
      return this.getAgentSkillOperation(input.subjectId, input.runId, input.callId)!;
    }).immediate();
  }

  completeAgentSkillOperation(input: {
    subjectId: string;
    runId: string;
    callId: string;
    requestDigest: string;
    result: Record<string, unknown>;
  }): AgentSkillOperationRecord {
    return this.#settleAgentSkillOperation({ ...input, status: "completed", error: "" });
  }

  failAgentSkillOperation(input: {
    subjectId: string;
    runId: string;
    callId: string;
    requestDigest: string;
    error: string;
  }): AgentSkillOperationRecord {
    return this.#settleAgentSkillOperation({ ...input, status: "failed", result: null });
  }

  #settleAgentSkillOperation(input: {
    subjectId: string;
    runId: string;
    callId: string;
    requestDigest: string;
    status: "completed" | "failed";
    result: Record<string, unknown> | null;
    error: string;
  }): AgentSkillOperationRecord {
    return this.db.transaction(() => {
      const current = this.getAgentSkillOperation(input.subjectId, input.runId, input.callId);
      if (current === null || current.requestDigest !== input.requestDigest) {
        throw new PersistenceConflictError("Agent Skill operation idempotency conflict: receipt differs");
      }
      if (current.status !== "prepared") {
        const sameResult = JSON.stringify(current.result) === JSON.stringify(input.result);
        if (current.status !== input.status || current.error !== input.error || !sameResult) {
          throw new PersistenceConflictError("Agent Skill operation settlement conflict");
        }
        return current;
      }
      const resultJson = input.result === null ? "" : JSON.stringify(input.result);
      const changed = this.db.query(
        `UPDATE agent_skill_operations SET status=?,result_json=?,error_text=?,updated_at=?
         WHERE subject_id=? AND run_id=? AND call_id=? AND request_digest=? AND status='prepared'`,
      ).run(
        input.status,
        resultJson,
        input.error.slice(0, 2_000),
        Date.now(),
        input.subjectId,
        input.runId,
        input.callId,
        input.requestDigest,
      );
      if (Number(changed.changes) !== 1) {
        throw new PersistenceConflictError("Agent Skill operation settlement conflict");
      }
      return this.getAgentSkillOperation(input.subjectId, input.runId, input.callId)!;
    }).immediate();
  }

  ensureCodingTaskSchedule(input: {
    taskId: string;
    installationId: string;
    availableAt: number;
  }): CodingTaskScheduleRecord {
    if (
      input.taskId.trim() === "" ||
      input.installationId.trim() === "" ||
      !Number.isSafeInteger(input.availableAt) ||
      input.availableAt < 0
    ) {
      throw new Error("coding task schedule is invalid");
    }
    return this.db.transaction(() => {
      const existing = this.getCodingTaskSchedule(input.taskId);
      if (existing !== null) {
        if (existing.installationId !== input.installationId) {
          throw new PersistenceConflictError("coding task schedule replay differs");
        }
        return existing;
      }
      this.db
        .query(
          `INSERT INTO coding_task_schedule(
             task_id,installation_id,status,attempt_count,lease_owner,
             lease_until,available_at,created_at,updated_at
           ) VALUES(?,?,'queued',0,NULL,NULL,?,?,?)`,
        )
        .run(
          input.taskId,
          input.installationId,
          input.availableAt,
          input.availableAt,
          input.availableAt,
        );
      return this.getCodingTaskSchedule(input.taskId)!;
    }).immediate();
  }

  admitCodingTaskSchedule(input: {
    taskId: string;
    installationId: string;
    availableAt: number;
    claim?: {
      owner: string;
      now: number;
      leaseMs: number;
      maxConcurrentTasks: number | null;
    };
  }): CodingTaskScheduleAdmission {
    if (
      input.taskId.trim() === "" ||
      input.installationId.trim() === "" ||
      !Number.isSafeInteger(input.availableAt) ||
      input.availableAt < 0 ||
      (input.claim !== undefined && (
        input.claim.owner.trim() === "" ||
        !Number.isSafeInteger(input.claim.now) ||
        input.claim.now < 0 ||
        !Number.isSafeInteger(input.claim.leaseMs) ||
        input.claim.leaseMs < 1 ||
        (input.claim.maxConcurrentTasks !== null && (
          !Number.isSafeInteger(input.claim.maxConcurrentTasks) ||
          input.claim.maxConcurrentTasks < 1
        ))
      ))
    ) {
      throw new Error("coding task schedule admission is invalid");
    }
    return this.db.transaction(() => {
      const existing = this.getCodingTaskSchedule(input.taskId);
      if (existing !== null) {
        if (existing.installationId !== input.installationId) {
          throw new PersistenceConflictError("coding task schedule replay differs");
        }
        return { disposition: "existing", schedule: existing } as const;
      }
      const claim = input.claim;
      const atCapacity = claim !== undefined &&
        claim.maxConcurrentTasks !== null &&
        this.countLiveCodingTaskLeases(input.installationId, claim.now) >=
          claim.maxConcurrentTasks;
      const foregroundOwned = claim !== undefined && !atCapacity;
      this.db
        .query(
          `INSERT INTO coding_task_schedule(
             task_id,installation_id,status,attempt_count,lease_owner,
             lease_until,available_at,created_at,updated_at
           ) VALUES(?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          input.taskId,
          input.installationId,
          foregroundOwned ? "running" : "queued",
          foregroundOwned ? 1 : 0,
          foregroundOwned ? claim!.owner : null,
          foregroundOwned ? claim!.now + claim!.leaseMs : null,
          input.availableAt,
          input.availableAt,
          claim?.now ?? input.availableAt,
        );
      const schedule = this.getCodingTaskSchedule(input.taskId)!;
      return (claim === undefined
        ? { disposition: "background_queued", schedule }
        : foregroundOwned
        ? { disposition: "foreground_owned", schedule }
        : { disposition: "foreground_deferred", schedule }) as
        CodingTaskScheduleAdmission;
    }).immediate();
  }

  countLiveCodingTaskLeases(installationId: string, now: number): number {
    if (
      installationId.trim() === "" ||
      !Number.isSafeInteger(now) ||
      now < 0
    ) {
      throw new Error("coding task lease count is invalid");
    }
    return Number(
      (this.db
        .query(
          `SELECT COUNT(*) AS count FROM coding_task_schedule
           WHERE installation_id=?
             AND status IN ('running','cancel_requested')
             AND lease_until IS NOT NULL AND lease_until>=?`,
        )
        .get(installationId, now) as { count: number }).count,
    );
  }

  deferOwnedCodingTaskSchedule(
    taskId: string,
    owner: string,
    now: number,
  ): CodingTaskScheduleRecord {
    const changed = this.db
      .query(
        `UPDATE coding_task_schedule SET
           status='queued',attempt_count=MAX(0,attempt_count-1),
           lease_owner=NULL,lease_until=NULL,available_at=?,updated_at=?
         WHERE task_id=? AND status='running' AND lease_owner=?`,
      )
      .run(now, now, taskId, owner);
    if (Number(changed.changes) !== 1) {
      throw new PersistenceConflictError("foreground coding task lease changed");
    }
    return this.getCodingTaskSchedule(taskId)!;
  }

  getCodingTaskSchedule(taskId: string): CodingTaskScheduleRecord | null {
    const row = this.db
      .query("SELECT * FROM coding_task_schedule WHERE task_id=?")
      .get(taskId) as CodingTaskScheduleRow | null;
    return row === null ? null : codingTaskScheduleFromRow(row);
  }

  listCodingTaskSchedules(): CodingTaskScheduleRecord[] {
    return (this.db
      .query("SELECT * FROM coding_task_schedule ORDER BY created_at,task_id")
      .all() as CodingTaskScheduleRow[]).map(codingTaskScheduleFromRow);
  }

  requeueFailedCodingTask(input: {
    taskId: string;
    installationId: string;
    availableAt: number;
  }): CodingTaskScheduleRecord {
    if (
      input.taskId.trim() === "" ||
      input.installationId.trim() === "" ||
      !Number.isSafeInteger(input.availableAt) ||
      input.availableAt < 0
    ) {
      throw new Error("coding task retry is invalid");
    }
    return this.db.transaction(() => {
      const changed = this.db
        .query(
          `UPDATE coding_task_schedule SET
             status='queued',attempt_count=0,lease_owner=NULL,lease_until=NULL,
             available_at=?,updated_at=?
           WHERE task_id=? AND installation_id=?
             AND status IN ('failed','waiting','completed')`,
        )
        .run(
          input.availableAt,
          input.availableAt,
          input.taskId,
          input.installationId,
        );
      if (Number(changed.changes) !== 1) {
        throw new PersistenceConflictError(
          `coding task ${input.taskId} is not retryable`,
        );
      }
      this.db
        .query(
          `UPDATE coding_notification_schedule SET
             status='pending',attempt_count=0,lease_owner=NULL,lease_until=NULL,
             available_at=?,updated_at=?
           WHERE task_id=? AND installation_id=?`,
        )
        .run(
          input.availableAt,
          input.availableAt,
          input.taskId,
          input.installationId,
        );
      return this.getCodingTaskSchedule(input.taskId)!;
    }).immediate();
  }

  claimCodingTask(
    owner: string,
    now: number,
    leaseMs: number,
  ): CodingTaskScheduleRecord | null {
    if (
      owner.trim() === "" ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !Number.isSafeInteger(leaseMs) ||
      leaseMs < 1
    ) {
      throw new Error("coding task lease is invalid");
    }
    return this.db.transaction(() => {
      const row = this.db
        .query(
          `SELECT task_id FROM coding_task_schedule
           WHERE ((status IN ('queued','retry') AND available_at<=? AND lease_until IS NULL)
              OR (status='running' AND lease_until<?)
              OR (status='cancel_requested' AND available_at<=?
                  AND (lease_until IS NULL OR lease_until<?)))
           ORDER BY created_at,task_id LIMIT 1`,
        )
        .get(now, now, now, now) as { task_id: string } | null;
      if (row === null) return null;
      this.db
        .query(
          `UPDATE coding_task_schedule
           SET status=CASE WHEN status='cancel_requested'
                           THEN 'cancel_requested' ELSE 'running' END,
               attempt_count=attempt_count+1,
               lease_owner=?,lease_until=?,updated_at=?
           WHERE task_id=?`,
        )
        .run(owner, now + leaseMs, now, row.task_id);
      return this.getCodingTaskSchedule(row.task_id);
    }).immediate();
  }

  heartbeatCodingTask(
    taskId: string,
    owner: string,
    now: number,
    leaseMs: number,
  ): CodingTaskScheduleRecord {
    if (
      taskId.trim() === "" ||
      owner.trim() === "" ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !Number.isSafeInteger(leaseMs) ||
      leaseMs < 1
    ) {
      throw new Error("coding task heartbeat is invalid");
    }
    const changed = this.db
      .query(
        `UPDATE coding_task_schedule
         SET lease_until=?,updated_at=?
         WHERE task_id=? AND status IN ('running','cancel_requested') AND lease_owner=?
           AND lease_until>=?`,
      )
      .run(now + leaseMs, now, taskId, owner, now);
    if (Number(changed.changes) !== 1) {
      throw new PersistenceConflictError("coding task lease ownership changed");
    }
    return this.getCodingTaskSchedule(taskId)!;
  }

  retryCodingTaskSchedule(taskId: string, availableAt: number): void {
    const changed = this.db
      .query(
        `UPDATE coding_task_schedule
         SET status='retry',lease_owner=NULL,lease_until=NULL,
             available_at=?,updated_at=?
         WHERE task_id=? AND status IN ('running','cancel_requested')`,
      )
      .run(availableAt, Date.now(), taskId);
    if (Number(changed.changes) !== 1) {
      throw new Error(`claimable coding task ${taskId} not found`);
    }
  }

  retryCodingTaskCancellation(taskId: string, availableAt: number): void {
    const changed = this.db
      .query(
        `UPDATE coding_task_schedule
         SET lease_owner=NULL,lease_until=NULL,available_at=?,updated_at=?
         WHERE task_id=? AND status='cancel_requested'`,
      )
      .run(availableAt, Date.now(), taskId);
    if (Number(changed.changes) !== 1) {
      throw new Error(`cancelling coding task ${taskId} not found`);
    }
  }

  completeCodingTaskSchedule(
    taskId: string,
    status: "completed" | "waiting" | "failed" | "cancelled",
    now: number,
  ): void {
    const changed = this.db
      .query(
        `UPDATE coding_task_schedule
         SET status=?,lease_owner=NULL,lease_until=NULL,updated_at=?
         WHERE task_id=? AND status IN ('running','cancel_requested')`,
      )
      .run(status, now, taskId);
    if (Number(changed.changes) !== 1) {
      throw new Error(`running coding task ${taskId} not found`);
    }
  }

  requestCodingTaskCancellation(taskId: string, now: number): CodingTaskScheduleRecord {
    const changed = this.db
      .query(
        `UPDATE coding_task_schedule
         SET status=CASE WHEN status IN ('queued','retry') THEN 'cancelled'
                         ELSE 'cancel_requested' END,
             lease_owner=CASE WHEN status IN ('queued','retry') THEN NULL ELSE lease_owner END,
             lease_until=CASE WHEN status IN ('queued','retry') THEN NULL ELSE lease_until END,
             updated_at=?
         WHERE task_id=? AND status IN (
           'queued','retry','running','waiting'
         )`,
      )
      .run(now, taskId);
    if (Number(changed.changes) !== 1) {
      throw new Error(`cancellable coding task ${taskId} not found`);
    }
    return this.getCodingTaskSchedule(taskId)!;
  }

  ensureCodingAttemptSchedule(input: {
    attemptId: string;
    installationId: string;
    availableAt: number;
  }): CodingAttemptScheduleRecord {
    if (
      input.attemptId.trim() === "" ||
      input.installationId.trim() === "" ||
      !Number.isSafeInteger(input.availableAt) ||
      input.availableAt < 0
    ) {
      throw new Error("coding attempt schedule is invalid");
    }
    return this.db.transaction(() => {
      const existing = this.getCodingAttemptSchedule(input.attemptId);
      if (existing !== null) {
        if (existing.installationId !== input.installationId) {
          throw new PersistenceConflictError("coding attempt schedule replay differs");
        }
        return existing;
      }
      this.db.query(
        `INSERT INTO coding_attempt_schedule(
           attempt_id,installation_id,status,attempt_count,lease_owner,
           lease_until,available_at,created_at,updated_at
         ) VALUES(?,?,'queued',0,NULL,NULL,?,?,?)`,
      ).run(
        input.attemptId,
        input.installationId,
        input.availableAt,
        input.availableAt,
        input.availableAt,
      );
      return this.getCodingAttemptSchedule(input.attemptId)!;
    }).immediate();
  }

  getCodingAttemptSchedule(attemptId: string): CodingAttemptScheduleRecord | null {
    const row = this.db.query(
      "SELECT * FROM coding_attempt_schedule WHERE attempt_id=?",
    ).get(attemptId) as CodingAttemptScheduleRow | null;
    return row === null ? null : codingAttemptScheduleFromRow(row);
  }

  listCodingAttemptSchedules(): CodingAttemptScheduleRecord[] {
    return (this.db.query(
      "SELECT * FROM coding_attempt_schedule ORDER BY created_at,attempt_id",
    ).all() as CodingAttemptScheduleRow[]).map(codingAttemptScheduleFromRow);
  }

  countLiveCodingAttemptLeases(installationId: string, now: number): number {
    if (
      installationId.trim() === "" ||
      !Number.isSafeInteger(now) ||
      now < 0
    ) {
      throw new Error("coding attempt lease count is invalid");
    }
    return Number((this.db.query(
      `SELECT COUNT(*) AS count FROM coding_attempt_schedule
       WHERE installation_id=?
         AND status IN ('running','cancel_requested')
         AND lease_until IS NOT NULL AND lease_until>=?`,
    ).get(installationId, now) as { count: number }).count);
  }

  claimCodingAttempt(
    owner: string,
    now: number,
    leaseMs: number,
  ): CodingAttemptScheduleRecord | null {
    if (
      owner.trim() === "" ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !Number.isSafeInteger(leaseMs) ||
      leaseMs < 1
    ) {
      throw new Error("coding attempt lease is invalid");
    }
    return this.db.transaction(() => {
      const row = this.db.query(
        `SELECT attempt_id FROM coding_attempt_schedule
         WHERE ${CODING_ATTEMPT_CLAIMABLE}
         ORDER BY created_at,attempt_id LIMIT 1`,
      ).get(now, now, now, now) as { attempt_id: string } | null;
      if (row === null) return null;
      this.db.query(CLAIM_CODING_ATTEMPT).run(owner, now + leaseMs, now, row.attempt_id);
      return this.getCodingAttemptSchedule(row.attempt_id);
    }).immediate();
  }

  claimCodingAttemptFor(
    attemptId: string,
    owner: string,
    now: number,
    leaseMs: number,
  ): CodingAttemptScheduleRecord | null {
    if (
      attemptId.trim() === "" ||
      owner.trim() === "" ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !Number.isSafeInteger(leaseMs) ||
      leaseMs < 1
    ) {
      throw new Error("coding attempt lease is invalid");
    }
    return this.db.transaction(() => {
      const changed = this.db.query(
        `${CLAIM_CODING_ATTEMPT} AND ${CODING_ATTEMPT_CLAIMABLE}`,
      ).run(owner, now + leaseMs, now, attemptId, now, now, now, now);
      if (Number(changed.changes) !== 1) return null;
      return this.getCodingAttemptSchedule(attemptId);
    }).immediate();
  }

  heartbeatCodingAttempt(
    attemptId: string,
    owner: string,
    now: number,
    leaseMs: number,
  ): CodingAttemptScheduleRecord {
    if (
      attemptId.trim() === "" ||
      owner.trim() === "" ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !Number.isSafeInteger(leaseMs) ||
      leaseMs < 1
    ) {
      throw new Error("coding attempt heartbeat is invalid");
    }
    const changed = this.db.query(
      `UPDATE coding_attempt_schedule SET lease_until=?,updated_at=?
       WHERE attempt_id=? AND status IN ('running','cancel_requested')
         AND lease_owner=? AND lease_until>=?`,
    ).run(now + leaseMs, now, attemptId, owner, now);
    if (Number(changed.changes) !== 1) {
      throw new PersistenceConflictError("coding attempt lease ownership changed");
    }
    return this.getCodingAttemptSchedule(attemptId)!;
  }

  retryCodingAttemptSchedule(attemptId: string, availableAt: number): void {
    const changed = this.db.query(
      `UPDATE coding_attempt_schedule
       SET status='retry',lease_owner=NULL,lease_until=NULL,
           available_at=?,updated_at=?
       WHERE attempt_id=? AND status IN ('running','cancel_requested')`,
    ).run(availableAt, Date.now(), attemptId);
    if (Number(changed.changes) !== 1) {
      throw new Error(`claimable coding attempt ${attemptId} not found`);
    }
  }

  resumeCodingAttemptSchedule(
    attemptId: string,
    availableAt: number,
  ): CodingAttemptScheduleRecord {
    const changed = this.db.query(
      `UPDATE coding_attempt_schedule
       SET status='queued',lease_owner=NULL,lease_until=NULL,
           available_at=?,updated_at=?
       WHERE attempt_id=? AND status='waiting_user'`,
    ).run(availableAt, availableAt, attemptId);
    if (Number(changed.changes) !== 1) {
      throw new PersistenceConflictError("waiting coding attempt is not resumable");
    }
    return this.getCodingAttemptSchedule(attemptId)!;
  }

  completeCodingAttemptSchedule(
    attemptId: string,
    status: "waiting_user" | "completed" | "failed" | "cancelled",
    now: number,
    options: { expectedStatus?: CodingAttemptScheduleRecord["status"] } = {},
  ): CodingAttemptScheduleRecord {
    return this.db.transaction(() => {
      const existing = this.getCodingAttemptSchedule(attemptId);
      if (existing === null) {
        throw new Error(`coding attempt schedule ${attemptId} not found`);
      }
      if (existing.status === status) return existing;
      const expectedStatus = options.expectedStatus;
      if (expectedStatus !== undefined) {
        if (existing.status !== expectedStatus) {
          throw new PersistenceConflictError("coding attempt schedule status changed");
        }
      } else if (
        existing.status !== "running" && existing.status !== "cancel_requested"
      ) {
        throw new PersistenceConflictError("coding attempt schedule is not running");
      }
      const changed = this.db.query(
        `UPDATE coding_attempt_schedule
         SET status=?,lease_owner=NULL,lease_until=NULL,updated_at=?
         WHERE attempt_id=? AND status=?`,
      ).run(status, now, attemptId, existing.status);
      if (Number(changed.changes) !== 1) {
        throw new PersistenceConflictError("coding attempt schedule status changed");
      }
      return this.getCodingAttemptSchedule(attemptId)!;
    }).immediate();
  }

  requestCodingAttemptCancellation(
    attemptId: string,
    now: number,
  ): CodingAttemptScheduleRecord {
    const changed = this.db.query(
      `UPDATE coding_attempt_schedule
       SET status=CASE WHEN status IN ('queued','retry','waiting_user')
                       THEN 'cancelled' ELSE 'cancel_requested' END,
           lease_owner=CASE WHEN status IN ('queued','retry','waiting_user')
                            THEN NULL ELSE lease_owner END,
           lease_until=CASE WHEN status IN ('queued','retry','waiting_user')
                            THEN NULL ELSE lease_until END,
           updated_at=?
       WHERE attempt_id=? AND status IN (
         'queued','retry','running','cancel_requested','waiting_user'
       )`,
    ).run(now, attemptId);
    if (Number(changed.changes) !== 1) {
      throw new Error(`cancellable coding attempt ${attemptId} not found`);
    }
    return this.getCodingAttemptSchedule(attemptId)!;
  }

  ensureCodingDeliverySchedule(input: {
    deliveryId: string;
    attemptId: string;
    installationId: string;
    availableAt: number;
  }): CodingDeliveryScheduleRecord {
    if (
      input.deliveryId.trim() === "" ||
      input.attemptId.trim() === "" ||
      input.installationId.trim() === "" ||
      !Number.isSafeInteger(input.availableAt) ||
      input.availableAt < 0
    ) {
      throw new Error("coding delivery schedule is invalid");
    }
    return this.db.transaction(() => {
      const existing = this.getCodingDeliverySchedule(input.deliveryId);
      if (existing !== null) {
        if (
          existing.attemptId !== input.attemptId ||
          existing.installationId !== input.installationId
        ) {
          throw new PersistenceConflictError("coding delivery schedule replay differs");
        }
        return existing;
      }
      this.db.query(
        `INSERT INTO coding_delivery_schedule(
           delivery_id,attempt_id,installation_id,response_id,status,attempt_count,
           lease_owner,lease_until,available_at,created_at,updated_at
         ) VALUES(?,?,?,?,'pending',0,NULL,NULL,?,?,?)`,
      ).run(
        input.deliveryId,
        input.attemptId,
        input.installationId,
        crypto.randomUUID(),
        input.availableAt,
        input.availableAt,
        input.availableAt,
      );
      return this.getCodingDeliverySchedule(input.deliveryId)!;
    }).immediate();
  }

  getCodingDeliverySchedule(deliveryId: string): CodingDeliveryScheduleRecord | null {
    const row = this.db.query(
      "SELECT * FROM coding_delivery_schedule WHERE delivery_id=?",
    ).get(deliveryId) as CodingDeliveryScheduleRow | null;
    return row === null ? null : codingDeliveryScheduleFromRow(row);
  }

  getCodingDeliveryByResponseId(responseId: string): CodingDeliveryScheduleRecord | null {
    const row = this.db.query(
      "SELECT * FROM coding_delivery_schedule WHERE response_id=?",
    ).get(responseId) as CodingDeliveryScheduleRow | null;
    return row === null ? null : codingDeliveryScheduleFromRow(row);
  }

  listCodingDeliverySchedules(): CodingDeliveryScheduleRecord[] {
    return (this.db.query(
      "SELECT * FROM coding_delivery_schedule ORDER BY created_at,delivery_id",
    ).all() as CodingDeliveryScheduleRow[]).map(codingDeliveryScheduleFromRow);
  }

  claimCodingDelivery(
    owner: string,
    now: number,
    leaseMs: number,
  ): CodingDeliveryScheduleRecord | null {
    if (
      owner.trim() === "" ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !Number.isSafeInteger(leaseMs) ||
      leaseMs < 1
    ) {
      throw new Error("coding delivery lease is invalid");
    }
    return this.db.transaction(() => {
      const row = this.db.query(
        `SELECT delivery_id FROM coding_delivery_schedule
         WHERE ((status IN ('pending','retry') AND available_at<=?
                 AND lease_until IS NULL)
            OR (status='processing' AND lease_until<?))
         ORDER BY created_at,delivery_id LIMIT 1`,
      ).get(now, now) as { delivery_id: string } | null;
      if (row === null) return null;
      this.db.query(
        `UPDATE coding_delivery_schedule
         SET status='processing',attempt_count=attempt_count+1,
             lease_owner=?,lease_until=?,updated_at=?
         WHERE delivery_id=?`,
      ).run(owner, now + leaseMs, now, row.delivery_id);
      return this.getCodingDeliverySchedule(row.delivery_id);
    }).immediate();
  }

  claimCodingDeliveryFor(
    deliveryId: string,
    owner: string,
    now: number,
    leaseMs: number,
  ): CodingDeliveryScheduleRecord | null {
    if (
      deliveryId.trim() === "" ||
      owner.trim() === "" ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !Number.isSafeInteger(leaseMs) ||
      leaseMs < 1
    ) {
      throw new Error("coding delivery lease is invalid");
    }
    const changed = this.db.query(
      `UPDATE coding_delivery_schedule
       SET status='processing',attempt_count=attempt_count+1,
           lease_owner=?,lease_until=?,updated_at=?
       WHERE delivery_id=?
         AND ((status IN ('pending','retry') AND available_at<=?
               AND lease_until IS NULL)
           OR (status='processing' AND lease_until<?))`,
    ).run(owner, now + leaseMs, now, deliveryId, now, now);
    if (Number(changed.changes) !== 1) return null;
    return this.getCodingDeliverySchedule(deliveryId);
  }

  heartbeatCodingDelivery(
    deliveryId: string,
    owner: string,
    now: number,
    leaseMs: number,
  ): CodingDeliveryScheduleRecord {
    const changed = this.db.query(
      `UPDATE coding_delivery_schedule SET lease_until=?,updated_at=?
       WHERE delivery_id=? AND status='processing'
         AND lease_owner=? AND lease_until>=?`,
    ).run(now + leaseMs, now, deliveryId, owner, now);
    if (Number(changed.changes) !== 1) {
      throw new PersistenceConflictError("coding delivery lease ownership changed");
    }
    return this.getCodingDeliverySchedule(deliveryId)!;
  }

  retryCodingDeliverySchedule(deliveryId: string, availableAt: number): void {
    const changed = this.db.query(
      `UPDATE coding_delivery_schedule
       SET status='retry',lease_owner=NULL,lease_until=NULL,
           available_at=?,updated_at=?
       WHERE delivery_id=? AND status='processing'`,
    ).run(availableAt, Date.now(), deliveryId);
    if (Number(changed.changes) !== 1) {
      throw new Error(`processing coding delivery ${deliveryId} not found`);
    }
  }

  recoverDeadLetterCodingDeliverySchedule(input: {
    deliveryId: string;
    attemptId: string;
    installationId: string;
    availableAt: number;
    recoveredAt: number;
    expectedAttemptCount: number;
    recoverySequence: number;
  }): CodingDeliveryScheduleRecord {
    if (
      input.deliveryId.trim() === "" ||
      input.attemptId.trim() === "" ||
      input.installationId.trim() === "" ||
      !Number.isSafeInteger(input.availableAt) ||
      input.availableAt < 0 ||
      !Number.isSafeInteger(input.recoveredAt) ||
      input.recoveredAt < 0 ||
      !Number.isSafeInteger(input.expectedAttemptCount) ||
      input.expectedAttemptCount < 0 ||
      !Number.isSafeInteger(input.recoverySequence) ||
      input.recoverySequence < 1
    ) {
      throw new Error("coding delivery recovery schedule is invalid");
    }
    return this.db.transaction(() => {
      const row = this.db.query(
        "SELECT * FROM coding_delivery_schedule WHERE delivery_id=?",
      ).get(input.deliveryId) as CodingDeliveryScheduleRow | null;
      if (row === null) {
        throw new Error(`coding delivery schedule ${input.deliveryId} not found`);
      }
      const existing = codingDeliveryScheduleFromRow(row);
      if (
        existing.attemptId !== input.attemptId ||
        existing.installationId !== input.installationId
      ) {
        throw new PersistenceConflictError("coding delivery recovery ownership differs");
      }
      if (
        row.last_recovery_sequence >= input.recoverySequence ||
        existing.status !== "dead_letter" ||
        existing.attemptCount !== input.expectedAttemptCount
      ) return existing;
      const changed = this.db.query(
        `UPDATE coding_delivery_schedule
         SET status='pending',lease_owner=NULL,lease_until=NULL,
             available_at=?,updated_at=?,last_recovery_sequence=?
         WHERE delivery_id=? AND attempt_id=? AND installation_id=?
           AND status='dead_letter' AND attempt_count=?`,
      ).run(
        input.availableAt,
        input.recoveredAt,
        input.recoverySequence,
        input.deliveryId,
        input.attemptId,
        input.installationId,
        input.expectedAttemptCount,
      );
      if (Number(changed.changes) !== 1) {
        throw new PersistenceConflictError("coding delivery recovery status changed");
      }
      return this.getCodingDeliverySchedule(input.deliveryId)!;
    }).immediate();
  }

  completeCodingDeliverySchedule(
    deliveryId: string,
    status: "completed" | "dead_letter",
    now: number,
  ): CodingDeliveryScheduleRecord {
    return this.db.transaction(() => {
      const existing = this.getCodingDeliverySchedule(deliveryId);
      if (existing === null) {
        throw new Error(`coding delivery schedule ${deliveryId} not found`);
      }
      if (existing.status === status) return existing;
      const changed = this.db.query(
        `UPDATE coding_delivery_schedule
         SET status=?,lease_owner=NULL,lease_until=NULL,updated_at=?
         WHERE delivery_id=? AND status='processing'`,
      ).run(status, now, deliveryId);
      if (Number(changed.changes) !== 1) {
        throw new PersistenceConflictError("coding delivery schedule is not processing");
      }
      return this.getCodingDeliverySchedule(deliveryId)!;
    }).immediate();
  }

  acquireCodingIntegrationLease(input: {
    installationId: string;
    owner: string;
    now: number;
    leaseMs: number;
  }): CodingIntegrationLeaseRecord | null {
    if (
      input.installationId.trim() === "" ||
      input.owner.trim() === "" ||
      !Number.isSafeInteger(input.now) ||
      input.now < 0 ||
      !Number.isSafeInteger(input.leaseMs) ||
      input.leaseMs < 1
    ) {
      throw new Error("coding integration lease is invalid");
    }
    this.db
      .query(
        `INSERT INTO coding_integration_leases(
           installation_id,lease_owner,lease_until,updated_at
         ) VALUES(?,?,?,?)
         ON CONFLICT(installation_id) DO UPDATE SET
           lease_owner=excluded.lease_owner,
           lease_until=excluded.lease_until,
           updated_at=excluded.updated_at
         WHERE coding_integration_leases.lease_until<?
            OR coding_integration_leases.lease_owner=excluded.lease_owner`,
      )
      .run(
        input.installationId,
        input.owner,
        input.now + input.leaseMs,
        input.now,
        input.now,
      );
    const row = this.db
      .query("SELECT * FROM coding_integration_leases WHERE installation_id=?")
      .get(input.installationId) as {
        installation_id: string;
        lease_owner: string;
        lease_until: number;
        updated_at: number;
      } | null;
    if (row === null || row.lease_owner !== input.owner) return null;
    return {
      installationId: row.installation_id,
      leaseOwner: row.lease_owner,
      leaseUntil: row.lease_until,
      updatedAt: row.updated_at,
    };
  }

  releaseCodingIntegrationLease(installationId: string, owner: string): void {
    this.db
      .query(
        `DELETE FROM coding_integration_leases
         WHERE installation_id=? AND lease_owner=?`,
      )
      .run(installationId, owner);
  }

  acquireCodingRepositoryLeases(input: CodingRepositoryLeaseRequest): CodingRepositoryLeaseRecord[] | null {
    return this.#changeCodingRepositoryLeases(input, false);
  }

  renewCodingRepositoryLeases(input: CodingRepositoryLeaseRequest): CodingRepositoryLeaseRecord[] | null {
    return this.#changeCodingRepositoryLeases(input, true);
  }

  releaseCodingRepositoryLeases(input: { repositoryIdentities: readonly string[]; owner: string }): void {
    if (typeof input.owner !== "string" || input.owner.trim() === "") throw new Error("repository lease owner is required");
    // Owners retain the canonical IDs returned by acquire. Missing repositories
    // can still release their existing lock after removal or failed preparation.
    const identities = canonicalRepositoryIdentities(input.repositoryIdentities, true);
    this.db.transaction(() => {
      const release = this.db.query(`DELETE FROM coding_repository_integration_leases
        WHERE repository_identity=? AND lease_owner=?`);
      for (const identity of identities) release.run(identity, input.owner);
    }).immediate();
  }

  #changeCodingRepositoryLeases(
    input: CodingRepositoryLeaseRequest,
    renew: boolean,
  ): CodingRepositoryLeaseRecord[] | null {
    if (typeof input.owner !== "string" || input.owner.trim() === "" ||
      !Number.isSafeInteger(input.now) || input.now < 0 ||
      !Number.isSafeInteger(input.leaseMs) || input.leaseMs < 1 ||
      !Number.isSafeInteger(input.now + input.leaseMs)) {
      throw new Error("repository lease request is invalid");
    }
    const identities = canonicalRepositoryIdentities(input.repositoryIdentities);
    return this.db.transaction(() => {
      const get = this.db.query(`SELECT lease_owner,lease_until FROM coding_repository_integration_leases
        WHERE repository_identity=?`);
      // Validate the whole sorted set before changing any lease: a failed set
      // cannot strand an unrelated lock or partly renew an expired operation.
      for (const identity of identities) {
        const row = get.get(identity) as { lease_owner: string; lease_until: number } | null;
        if (renew
          ? row === null || row.lease_owner !== input.owner || row.lease_until <= input.now
          : row !== null && row.lease_owner !== input.owner && row.lease_until > input.now) return null;
      }
      const leaseUntil = input.now + input.leaseMs;
      const put = this.db.query(`INSERT INTO coding_repository_integration_leases
        (repository_identity,lease_owner,lease_until,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(repository_identity) DO UPDATE SET
          lease_owner=excluded.lease_owner,lease_until=excluded.lease_until,updated_at=excluded.updated_at`);
      for (const identity of identities) put.run(identity, input.owner, leaseUntil, input.now);
      return identities.map((repositoryIdentity) => ({ repositoryIdentity,
        leaseOwner: input.owner, leaseUntil, updatedAt: input.now }));
    }).immediate();
  }

  ensureCodingTaskMessageSchedule(input: {
    taskId: string;
    kind: CodingTaskMessageKind;
    installationId: string;
    status: "pending" | "blocked";
    availableAt: number;
  }): CodingTaskMessageScheduleRecord {
    this.db
      .query(
        `INSERT INTO coding_task_message_schedule(
           task_id,kind,installation_id,status,attempt_count,lease_owner,
           lease_until,available_at,created_at,updated_at
         ) VALUES(?,?,?,?,0,NULL,NULL,?,?,?)
         ON CONFLICT(task_id,kind) DO NOTHING`,
      )
      .run(
        input.taskId,
        input.kind,
        input.installationId,
        input.status,
        input.availableAt,
        input.availableAt,
        input.availableAt,
      );
    const result = this.getCodingTaskMessageSchedule(input.taskId, input.kind)!;
    if (result.installationId !== input.installationId) {
      throw new PersistenceConflictError("coding task message schedule replay differs");
    }
    return result;
  }

  getCodingTaskMessageSchedule(
    taskId: string,
    kind: CodingTaskMessageKind,
  ): CodingTaskMessageScheduleRecord | null {
    const row = this.db
      .query(
        `SELECT * FROM coding_task_message_schedule
         WHERE task_id=? AND kind=?`,
      )
      .get(taskId, kind) as CodingTaskMessageScheduleRow | null;
    return row === null ? null : codingTaskMessageScheduleFromRow(row);
  }

  disableLegacyCodingTaskMessageSchedules(taskId: string, now: number): number {
    if (taskId.trim() === "" || !Number.isSafeInteger(now) || now < 0) {
      throw new Error("legacy coding message schedule disable input is invalid");
    }
    const changed = this.db.query(
      `UPDATE coding_task_message_schedule SET
         status='failed',lease_owner=NULL,lease_until=NULL,updated_at=?
       WHERE task_id=? AND status NOT IN ('completed','failed')`,
    ).run(now, taskId);
    return Number(changed.changes);
  }

  claimCodingTaskMessage(
    owner: string,
    now: number,
    leaseMs: number,
  ): CodingTaskMessageScheduleRecord | null {
    return this.db.transaction(() => {
      const row = this.db
        .query(
          `SELECT task_id,kind FROM coding_task_message_schedule
           WHERE ((status IN ('pending','retry') AND available_at<=?
                   AND lease_until IS NULL)
              OR (status='processing' AND lease_until<?))
           ORDER BY created_at,task_id,
             CASE kind WHEN 'acceptance' THEN 1 WHEN 'completion_group' THEN 2 ELSE 3 END
           LIMIT 1`,
        )
        .get(now, now) as { task_id: string; kind: CodingTaskMessageKind } | null;
      if (row === null) return null;
      this.db
        .query(
          `UPDATE coding_task_message_schedule SET
             status='processing',attempt_count=attempt_count+1,
             lease_owner=?,lease_until=?,updated_at=?
           WHERE task_id=? AND kind=?`,
        )
        .run(owner, now + leaseMs, now, row.task_id, row.kind);
      return this.getCodingTaskMessageSchedule(row.task_id, row.kind);
    }).immediate();
  }

  claimCodingTaskMessageFor(
    taskId: string,
    kind: CodingTaskMessageKind,
    owner: string,
    now: number,
    leaseMs: number,
  ): CodingTaskMessageScheduleRecord | null {
    return this.db.transaction(() => {
      const changed = this.db
        .query(
          `UPDATE coding_task_message_schedule SET
             status='processing',attempt_count=attempt_count+1,
             lease_owner=?,lease_until=?,updated_at=?
           WHERE task_id=? AND kind=?
             AND ((status IN ('pending','retry') AND available_at<=?
                   AND lease_until IS NULL)
                OR (status='processing' AND lease_until<?))`,
        )
        .run(owner, now + leaseMs, now, taskId, kind, now, now);
      if (Number(changed.changes) !== 1) return null;
      return this.getCodingTaskMessageSchedule(taskId, kind);
    }).immediate();
  }

  releaseCodingTaskCompletionSchedules(taskId: string, now: number): number {
    const changed = this.db
      .query(
        `UPDATE coding_task_message_schedule SET
           status='pending',available_at=MAX(available_at,?),updated_at=?
         WHERE task_id=? AND kind IN ('completion_group','completion_direct')
           AND status='blocked'`,
      )
      .run(now, now, taskId);
    return Number(changed.changes);
  }

  retryCodingTaskMessageSchedule(
    taskId: string,
    kind: CodingTaskMessageKind,
    availableAt: number,
  ): void {
    const changed = this.db
      .query(
        `UPDATE coding_task_message_schedule SET
           status='retry',lease_owner=NULL,lease_until=NULL,
           available_at=?,updated_at=?
         WHERE task_id=? AND kind=? AND status='processing'`,
      )
      .run(availableAt, Date.now(), taskId, kind);
    if (Number(changed.changes) !== 1) {
      throw new Error("processing coding task message schedule not found");
    }
  }

  completeCodingTaskMessageSchedule(
    taskId: string,
    kind: CodingTaskMessageKind,
    status: "completed" | "failed",
    now: number,
  ): void {
    const changed = this.db
      .query(
        `UPDATE coding_task_message_schedule SET
           status=?,lease_owner=NULL,lease_until=NULL,updated_at=?
         WHERE task_id=? AND kind=? AND status='processing'`,
      )
      .run(status, now, taskId, kind);
    if (Number(changed.changes) !== 1) {
      throw new Error("processing coding task message schedule not found");
    }
  }

  deleteCodingTaskCompletionSchedules(taskId: string): number {
    const changed = this.db
      .query(
        `DELETE FROM coding_task_message_schedule
         WHERE task_id=? AND kind IN ('completion_group','completion_direct')`,
      )
      .run(taskId);
    return Number(changed.changes);
  }

  ensureCodingNotificationSchedule(input: {
    taskId: string;
    installationId: string;
    availableAt: number;
  }): CodingNotificationScheduleRecord {
    this.db
      .query(
        `INSERT INTO coding_notification_schedule(
           task_id,installation_id,status,attempt_count,lease_owner,
           lease_until,available_at,created_at,updated_at
         ) VALUES(?,?,'pending',0,NULL,NULL,?,?,?)
         ON CONFLICT(task_id) DO NOTHING`,
      )
      .run(
        input.taskId,
        input.installationId,
        input.availableAt,
        input.availableAt,
        input.availableAt,
      );
    const result = this.getCodingNotificationSchedule(input.taskId)!;
    if (result.installationId !== input.installationId) {
      throw new PersistenceConflictError("coding notification schedule replay differs");
    }
    return result;
  }

  getCodingNotificationSchedule(
    taskId: string,
  ): CodingNotificationScheduleRecord | null {
    const row = this.db
      .query("SELECT * FROM coding_notification_schedule WHERE task_id=?")
      .get(taskId) as CodingNotificationScheduleRow | null;
    return row === null ? null : codingNotificationScheduleFromRow(row);
  }

  claimCodingNotification(
    owner: string,
    now: number,
    leaseMs: number,
  ): CodingNotificationScheduleRecord | null {
    return this.db.transaction(() => {
      const row = this.db
        .query(
          `SELECT task_id FROM coding_notification_schedule
           WHERE ((status IN ('pending','retry') AND available_at<=?
                   AND lease_until IS NULL)
              OR (status='processing' AND lease_until<?))
           ORDER BY created_at,task_id LIMIT 1`,
        )
        .get(now, now) as { task_id: string } | null;
      if (row === null) return null;
      this.db
        .query(
          `UPDATE coding_notification_schedule SET
             status='processing',attempt_count=attempt_count+1,
             lease_owner=?,lease_until=?,updated_at=? WHERE task_id=?`,
        )
        .run(owner, now + leaseMs, now, row.task_id);
      return this.getCodingNotificationSchedule(row.task_id);
    }).immediate();
  }

  retryCodingNotification(taskId: string, availableAt: number): void {
    const changed = this.db
      .query(
        `UPDATE coding_notification_schedule SET
           status='retry',lease_owner=NULL,lease_until=NULL,
           available_at=?,updated_at=?
         WHERE task_id=? AND status='processing'`,
      )
      .run(availableAt, Date.now(), taskId);
    if (Number(changed.changes) !== 1) {
      throw new Error(`processing coding notification ${taskId} not found`);
    }
  }

  completeCodingNotification(
    taskId: string,
    status: "completed" | "failed",
    now: number,
  ): void {
    const changed = this.db
      .query(
        `UPDATE coding_notification_schedule SET
           status=?,lease_owner=NULL,lease_until=NULL,updated_at=?
         WHERE task_id=? AND status='processing'`,
      )
      .run(status, now, taskId);
    if (Number(changed.changes) !== 1) {
      throw new Error(`processing coding notification ${taskId} not found`);
    }
  }

  /** Upserts the manifest of one Runtime run submission (keyed by inbox id; a retried submission replaces it). */
  recordRunContextManifest(input: { inboxId: string; installationId: string | null; manifest: ContextManifest }): void {
    this.db.query(
      `INSERT INTO run_context_manifests(inbox_id,installation_id,runtime_session_id,runtime_run_id,manifest_json,created_at)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(inbox_id) DO UPDATE SET installation_id=excluded.installation_id,runtime_session_id=excluded.runtime_session_id,
         runtime_run_id=excluded.runtime_run_id,manifest_json=excluded.manifest_json`,
    ).run(input.inboxId, input.installationId, input.manifest.runtimeSessionId, input.manifest.runtimeRunId, JSON.stringify(input.manifest), Date.now());
  }

  /** Idempotent: a re-observed suspension keeps the first asker. */
  recordPendingQuestionBinding(input: { runtimeRunId: string; questionId: string; installationId: string; runtimeSessionId: string; inboxId: string; askerSubjectId: string; now?: number }): void {
    this.db.query(
      `INSERT OR IGNORE INTO pending_question_bindings(runtime_run_id,question_id,installation_id,runtime_session_id,inbox_id,asker_subject_id,created_at)
       VALUES(?,?,?,?,?,?,?)`,
    ).run(input.runtimeRunId, input.questionId, input.installationId, input.runtimeSessionId, input.inboxId, input.askerSubjectId, input.now ?? Date.now());
  }

  /** Unsettled bindings of one Runtime session. */
  listPendingQuestionBindings(runtimeSessionId: string): Array<{ runtimeRunId: string; questionId: string; installationId: string; runtimeSessionId: string; inboxId: string; askerSubjectId: string; createdAt: number }> {
    const rows = this.db.query(
      "SELECT * FROM pending_question_bindings WHERE runtime_session_id=? AND settled_at IS NULL ORDER BY created_at, question_id",
    ).all(runtimeSessionId) as Array<{ runtime_run_id: string; question_id: string; installation_id: string; runtime_session_id: string; inbox_id: string; asker_subject_id: string; created_at: number }>;
    return rows.map(row => ({ runtimeRunId: row.runtime_run_id, questionId: row.question_id, installationId: row.installation_id,
      runtimeSessionId: row.runtime_session_id, inboxId: row.inbox_id, askerSubjectId: row.asker_subject_id, createdAt: row.created_at }));
  }

  settlePendingQuestionBinding(runtimeRunId: string, questionId: string, now: number): void {
    this.db.query("UPDATE pending_question_bindings SET settled_at=COALESCE(settled_at,?) WHERE runtime_run_id=? AND question_id=?").run(now, runtimeRunId, questionId);
  }

  /** The newest runs of one Runtime session, newest first. */
  listRecentRunsForRuntimeSession(runtimeSessionId: string, limit = 8): Array<{ inboxId: string; runtimeRunId: string }> {
    const rows = this.db.query(
      "SELECT inbox_id,runtime_run_id FROM runs WHERE runtime_session_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?",
    ).all(runtimeSessionId, limit) as Array<{ inbox_id: string; runtime_run_id: string }>;
    return rows.map(row => ({ inboxId: row.inbox_id, runtimeRunId: row.runtime_run_id }));
  }

  getRunContextManifest(inboxId: string): ContextManifest | null {
    const row = this.db.query("SELECT manifest_json FROM run_context_manifests WHERE inbox_id=?").get(inboxId) as { manifest_json: string } | null;
    return row === null ? null : JSON.parse(row.manifest_json) as ContextManifest;
  }

  /** How many of these Runtime runs belong to the given Runtime session. */
  countRunsInRuntimeSession(runtimeRunIds: readonly string[], runtimeSessionId: string): number {
    const ids = [...new Set(runtimeRunIds)];
    if (ids.length === 0) return 0;
    const row = this.db.query(
      `SELECT COUNT(DISTINCT runtime_run_id) AS n FROM runs WHERE runtime_session_id=? AND runtime_run_id IN (${ids.map(() => "?").join(",")})`,
    ).get(runtimeSessionId, ...ids) as { n: number };
    return Number(row.n);
  }

  getRun(inboxId: string): RunReceipt | null {
    const row = this.db.query("SELECT * FROM runs WHERE inbox_id=?").get(inboxId) as
      | RunRow
      | null;
    return row === null ? null : runFromRow(row);
  }

  recordRun(receipt: RunReceipt): RunReceipt {
    return this.db.transaction(() => {
      const existing = this.getRun(receipt.inboxId);
      if (existing !== null) {
        if (existing.status === "running" && receipt.status !== "running" &&
            existing.installationId === receipt.installationId && existing.runtimeSessionId === receipt.runtimeSessionId && existing.runtimeRunId === receipt.runtimeRunId) {
          this.db.query("UPDATE runs SET status=?,result_text=?,error_text=?,updated_at=? WHERE inbox_id=? AND status='running'")
            .run(receipt.status,receipt.resultText,receipt.errorText,Date.now(),receipt.inboxId);
          return this.getRun(receipt.inboxId)!;
        }
        if (!sameRecord(existing, receipt)) {
          throw new PersistenceConflictError("Runtime run replay differs");
        }
        return existing;
      }
      const now = Date.now();
      this.db
        .query(
          "INSERT INTO runs(inbox_id,installation_id,runtime_session_id,runtime_run_id,client_request_id,status,result_text,error_text,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          receipt.inboxId,
          receipt.installationId,
          receipt.runtimeSessionId,
          receipt.runtimeRunId,
          `voxloom:${receipt.inboxId}`,
          receipt.status,
          receipt.resultText,
          receipt.errorText,
          now,
          now,
        );
      return receipt;
    }).immediate();
  }

  /**
   * The messages of one reply that do not fit the first. `parts[0]` is message `firstPart` (1 when no card holds the
   * head). Rows are keyed `<inboxId>`, `<inboxId>~002`, … and are claimed strictly in that order.
   */
  enqueueReplyParts(input: OutboundCreate, parts: readonly OutboundCreate["body"][], firstPart = 1): void {
    this.db.transaction(() => {
      parts.forEach((body, index) => {
        const part = firstPart + index;
        const key = part === 1 ? input.inboxId : `${input.inboxId}~${String(part).padStart(3, "0")}`;
        this.enqueueOutbound({ ...input, inboxId: key, body, ...(part === 1 ? {} : { replyToInboxId: input.replyToInboxId ?? input.inboxId }) });
      });
    }).immediate();
  }

  enqueueOutbound(input: OutboundCreate): OutboundRecord {
    return this.db.transaction(() => {
      const existing = this.getOutboundByInbox(input.inboxId);
      if (existing !== null) {
        const comparable = {
          inboxId: existing.inboxId,
          connectionId: existing.connectionId,
          conversationId: existing.conversationId,
          inboundTransportEventId: existing.inboundTransportEventId,
          body: existing.body,
        };
        const replayIdentity = {
          inboxId: input.inboxId,
          connectionId: input.connectionId,
          conversationId: input.conversationId,
          inboundTransportEventId: input.inboundTransportEventId,
          body: input.body,
        };
        if (!sameRecord(comparable, replayIdentity) || (existing.replyToInboxId ?? null) !== (input.replyToInboxId ?? null)) {
          throw new PersistenceConflictError("outbound replay differs");
        }
        return existing;
      }
      const outboundId = crypto.randomUUID();
      const now = Date.now();
      this.db
        .query(
          "INSERT INTO outbound(outbound_id,inbox_id,reply_inbox_id,connection_id,conversation_id,inbound_transport_event_id,body_json,status,available_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'pending',?,?,?)",
        )
        .run(
          outboundId,
          input.inboxId,
          input.replyToInboxId ?? null,
          input.connectionId,
          input.conversationId,
          input.inboundTransportEventId,
          JSON.stringify(input.body),
          input.availableAt,
          now,
          now,
        );
      return this.getOutbound(outboundId)!;
    }).immediate();
  }

  getOutbound(outboundId: string): OutboundRecord | null {
    const row = this.db
      .query("SELECT * FROM outbound WHERE outbound_id=?")
      .get(outboundId) as OutboundRow | null;
    return row === null ? null : outboundFromRow(row);
  }

  getOutboundByInbox(inboxId: string): OutboundRecord | null {
    const row = this.db.query("SELECT * FROM outbound WHERE inbox_id=?").get(inboxId) as
      | OutboundRow
      | null;
    return row === null ? null : outboundFromRow(row);
  }

  codingTaskAcknowledgementState(
    sourceInboxId: string,
  ): "missing" | "pending" | "terminal" {
    const outbound = this.getOutboundByInbox(sourceInboxId);
    if (outbound === null) return "missing";
    return outbound.status === "completed" || outbound.status === "dead"
      ? "terminal"
      : "pending";
  }

  claimOutbound(owner: string, now: number, leaseMs: number, unavailableConnections: readonly string[] = []): OutboundRecord | null {
    return this.db.transaction(() => {
      const row = this.db
        .query(
          `SELECT outbound_id FROM outbound
           WHERE ((status IN ('pending','retry') AND available_at<=? AND lease_until IS NULL)
              OR (status='processing' AND lease_until<?))
             AND connection_id NOT IN (SELECT value FROM json_each(?))
             AND NOT (inbox_id GLOB '*~[0-9][0-9][0-9]' AND EXISTS (
               SELECT 1 FROM outbound p WHERE p.status<>'completed' AND p.inbox_id =
                 substr(outbound.inbox_id,1,length(outbound.inbox_id)-4) || CASE WHEN substr(outbound.inbox_id,-3)='002' THEN ''
                   ELSE printf('~%03d', CAST(substr(outbound.inbox_id,-3) AS INTEGER)-1) END))
           ORDER BY created_at,outbound_id LIMIT 1`,
        )
        .get(now, now, JSON.stringify(unavailableConnections)) as { outbound_id: string } | null;
      if (row === null) return null;
      this.db
        .query(
          `UPDATE outbound SET resent_after_unknown=resent_after_unknown+(CASE WHEN status='processing' THEN 1 ELSE 0 END),
             status='processing',lease_owner=?,lease_until=?,attempt_count=attempt_count+1,updated_at=? WHERE outbound_id=?`,
        )
        .run(owner, now + leaseMs, now, row.outbound_id);
      return this.getOutbound(row.outbound_id);
    }).immediate();
  }

  /**
   * Writes by the holder of a claim are fenced by (lease_owner, attempt_count), as for the inbox. They return false
   * and change nothing when the lease was lost (expired and re-claimed); callers must not treat that as an error.
   */
  retryOutbound(outboundId: string, lease: RowLease, error: string, availableAt: number, options: { outcomeUnknown?: boolean } = {}): boolean {
    // An unanswered send may have reached the channel: counted like a lease that expired mid-send (`resent_after_unknown`).
    return this.#fencedOutboundWrite(outboundId, lease, `status='retry',last_error=?,available_at=?${options.outcomeUnknown === true ? ",resent_after_unknown=resent_after_unknown+1" : ""}`, [error.slice(0, 2_000), availableAt]);
  }

  /** Puts a claimed row back without counting the attempt (the channel was not tried). Fenced like the other writes. */
  deferOutbound(outboundId: string, lease: RowLease, reason: string, availableAt: number): boolean {
    return this.#fencedOutboundWrite(outboundId, lease, "status='retry',attempt_count=MAX(0,attempt_count-1),last_error=?,available_at=?", [reason.slice(0, 2_000), availableAt]);
  }

  completeOutbound(outboundId: string, lease: RowLease, providerReceipt: string): boolean {
    return this.#fencedOutboundWrite(outboundId, lease, "status='completed',provider_receipt=?,last_error=''", [providerReceipt.slice(0, 1_000)]);
  }

  deadLetterOutbound(outboundId: string, lease: RowLease, error: string, options: { outcomeUnknown?: boolean } = {}): boolean {
    return this.db.transaction(() => {
      const row = this.getOutbound(outboundId);
      const written = this.#fencedOutboundWrite(outboundId, lease, `status='dead',last_error=?${options.outcomeUnknown === true ? ",resent_after_unknown=resent_after_unknown+1" : ""}`, [error.slice(0, 2_000)]);
      if (written && row !== null) {
        // Later messages of the same reply would arrive with a hole in front of them.
        const series = `${row.inboxId.replace(/~\d{3}$/u, "")}~`;
        const part = Number(/~(\d{3})$/u.exec(row.inboxId)?.[1] ?? 1);
        this.db.query("UPDATE outbound SET status='dead',last_error=?,updated_at=? WHERE status IN ('pending','retry') AND substr(inbox_id,1,?)=? AND CAST(substr(inbox_id,?) AS INTEGER)>?")
          .run(error.slice(0, 2_000), Date.now(), series.length, series, series.length + 1, part);
      }
      return written;
    }).immediate();
  }

  /**
   * Fixture/diagnostic entry point for a row that was never claimed through `claimOutbound` (or whose claim the
   * caller does not hold): completes a `pending`/`retry` row, or a `processing` row whose lease has expired.
   * Refuses a row under a live lease and any terminal row. Returns false then.
   */
  completeOutboundWithoutLease(outboundId: string, providerReceipt: string, now: number = Date.now()): boolean {
    const changed = this.db
      .query(
        `UPDATE outbound SET status='completed',provider_receipt=?,last_error='',lease_owner=NULL,lease_until=NULL,updated_at=?
         WHERE outbound_id=? AND (status IN ('pending','retry') OR (status='processing' AND lease_until<?))`,
      )
      .run(providerReceipt.slice(0, 1_000), Date.now(), outboundId, now);
    return Number(changed.changes) === 1;
  }

  #fencedOutboundWrite(outboundId: string, lease: RowLease, set: string, args: Array<string | number>): boolean {
    const changed = this.db
      .query(
        `UPDATE outbound SET ${set},lease_owner=NULL,lease_until=NULL,updated_at=?
         WHERE outbound_id=? AND status='processing' AND lease_owner=? AND attempt_count=?`,
      )
      .run(...args, Date.now(), outboundId, lease.owner, lease.attempt);
    return Number(changed.changes) === 1;
  }

  #validateBinding(
    agentId: string,
    options: InstallationBindingOptions,
    current: ConversationInstallation | null = null,
  ): {
    agentRevisionPolicy: ConversationInstallation["agentRevisionPolicy"];
    pinnedAgentRevision: number | null;
    dreamTimeOverride: string | null;
  } {
    const agentRevisionPolicy = options.agentRevisionPolicy ?? "follow_latest";
    let pinnedAgentRevision: number | null = null;
    if (agentRevisionPolicy === "pinned") {
      const requested = options.pinnedAgentRevision;
      if (!Number.isSafeInteger(requested) || Number(requested) < 1) {
        throw new Error("pinned Agent revision is required");
      }
      pinnedAgentRevision = Number(requested);
      if (this.getAgentRevision(agentId, pinnedAgentRevision) === null) {
        throw new Error("pinned Agent revision not found");
      }
    } else if (options.pinnedAgentRevision !== undefined && options.pinnedAgentRevision !== null) {
      throw new Error("latest Agent policy cannot pin a revision");
    }
    const dreamTimeOverride = dreamTimeOverrideSchema.parse(
      options.dreamTimeOverride ?? null,
    );
    return {
      agentRevisionPolicy,
      pinnedAgentRevision,
      dreamTimeOverride,
    };
  }

  #transitionInstallationState(
    installationId: string,
    expectedRevision: number,
    allowedStates: ConversationInstallation["state"][],
    state: ConversationInstallation["state"],
    action: string,
  ): ConversationInstallation {
    return this.db.transaction(() => {
      const current = this.getInstallation(installationId);
      if (
        current === null ||
        current.revision !== expectedRevision ||
        !allowedStates.includes(current.state)
      ) {
        throw new RevisionConflictError("binding revision conflict");
      }
      const changed = this.db
        .query(
          `UPDATE installations
           SET state=?,enabled=?,${state === "unbound_retained" ? "shared_mcp_json='[]',group_share_mode='none',share_source_account_id=NULL,shared_plugin_ids_json='[]',share_source_json=NULL," : ""}revision=revision+1,updated_at=?
           WHERE installation_id=? AND revision=?`,
        )
        .run(
          state,
          state === "active" ? 1 : 0,
          Date.now(),
          installationId,
          expectedRevision,
        );
      if (Number(changed.changes) !== 1) {
        throw new RevisionConflictError("binding revision conflict");
      }
      const installation = this.getInstallation(installationId)!;
      this.audit(action, "installation", installationId, {
        state,
        revision: installation.revision,
      });
      return installation;
    }).immediate();
  }

  #finishAutomationJob(
    jobId: string,
    workerId: string,
    status: "completed" | "failed",
    resultText: string,
    errorText: string,
    now: number,
  ): AutomationJob {
    return this.db.transaction(() => {
      const changed = this.db
        .query(
          `UPDATE automation_jobs
           SET status=?,revision=revision+1,result_text=?,error_text=?,lease_owner=NULL,
               lease_until=NULL,completed_at=?,updated_at=?
           WHERE job_id=? AND status='running' AND lease_owner=?`,
        )
        .run(status, resultText, safeErrorDetail(errorText), now, now, jobId, workerId);
      if (Number(changed.changes) !== 1) {
        throw new PersistenceConflictError("automation job lease lost");
      }
      this.db
        .query(
          `UPDATE resource_leases SET state='released',updated_at=?
           WHERE job_id=? AND lease_owner=? AND state='active'`,
        )
        .run(now, jobId, workerId);
      this.audit(`automation_job.${status}`, "automation_job", jobId, {});
      return this.getAutomationJob(jobId)!;
    }).immediate();
  }

  /** A user override of an MCP tool's risk level (`mcp.tool_level`); `from` / `to` are the previous and new override or "default". */
  recordMcpToolLevelChange(detail: { serverId: string; tool: string; from: string; to: string; principal?: string | undefined }): void {
    this.audit("mcp.tool_level", "mcp_server", detail.serverId, { ...detail });
  }

  private audit(
    action: string,
    entityType: string,
    entityId: string,
    detail: Record<string, unknown>,
    actor?: AuditActor,
  ): void {
    this.db
      .query(
        "INSERT INTO audit(audit_id,action,entity_type,entity_id,detail_json,created_at,actor_kind,actor_id) VALUES(?,?,?,?,?,?,?,?)",
      )
      .run(
        crypto.randomUUID(),
        action,
        entityType,
        entityId,
        JSON.stringify(detail),
        Date.now(),
        actor?.kind ?? null,
        actor?.id ?? null,
      );
  }

  /** Actor of the latest audit row of an entity/action (null when the row predates actors or none exists). */
  latestAuditActor(entityType: string, entityId: string, action: string): AuditActor | null {
    const row = this.db
      .query("SELECT actor_kind,actor_id FROM audit WHERE entity_type=? AND entity_id=? AND action=? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(entityType, entityId, action) as { actor_kind: string | null; actor_id: string | null } | null;
    if (row === null || row.actor_kind === null) return null;
    return { kind: row.actor_kind as AuditActor["kind"], ...(row.actor_id === null ? {} : { id: row.actor_id }) };
  }

  /** Persists one MCP tool-call decision. Never throws into the call path: the caller wraps it. */
  recordMcpAudit(input: McpAuditInput): string {
    const auditId = crypto.randomUUID();
    this.db
      .query("INSERT INTO mcp_audit(audit_id,at,correlation_id,run_ref,server_id,tool,tier,level,outcome,installation_id,sender_id,principal_account_id,requester_subject_id,detail_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(auditId, Date.now(), input.correlationId ?? null, input.runRef, input.serverId, input.tool, input.tier, input.level, input.outcome,
        input.installationId ?? null, input.senderId ?? null, input.principalAccountId ?? null, input.requesterSubjectId ?? null, JSON.stringify(input.detail ?? {}));
    return auditId;
  }

  /** Persists one delegated shared-plugin decision. Never throws into the call path: the caller wraps it. */
  recordPluginAudit(input: PluginAuditInput): string {
    const auditId = crypto.randomUUID();
    this.db
      .query("INSERT INTO plugin_audit(audit_id,at,correlation_id,run_ref,installation_id,plugin_id,action_id,level,outcome,principal_account_id,requester_subject_id,detail_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(auditId, Date.now(), input.correlationId ?? null, input.runRef, input.installationId, input.pluginId, input.actionId, input.level, input.outcome,
        input.principalAccountId ?? null, input.requesterSubjectId ?? null, JSON.stringify(input.detail ?? {}));
    return auditId;
  }

  listPluginAudit(filter: { correlationId?: string; runRef?: string; installationId?: string; limit?: number } = {}): PluginAuditRecord[] {
    const where: string[] = []; const args: string[] = [];
    if (filter.correlationId !== undefined) { where.push("correlation_id=?"); args.push(filter.correlationId); }
    if (filter.runRef !== undefined) { where.push("run_ref=?"); args.push(filter.runRef); }
    if (filter.installationId !== undefined) { where.push("installation_id=?"); args.push(filter.installationId); }
    const limit = Math.max(1, Math.min(1000, Math.trunc(filter.limit ?? 200)));
    const rows = this.db
      .query(`SELECT * FROM plugin_audit ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`} ORDER BY at ASC, rowid ASC LIMIT ${limit}`)
      .all(...args) as Record<string, any>[];
    return rows.map((r) => ({
      auditId: r.audit_id, at: r.at, correlationId: r.correlation_id ?? undefined, runRef: r.run_ref, installationId: r.installation_id, pluginId: r.plugin_id,
      actionId: r.action_id, level: r.level, outcome: r.outcome, principalAccountId: r.principal_account_id ?? undefined,
      requesterSubjectId: r.requester_subject_id ?? undefined, detail: JSON.parse(r.detail_json),
    }));
  }

  listMcpAudit(filter: { correlationId?: string; runRef?: string; installationId?: string; limit?: number } = {}): McpAuditRecord[] {
    const where: string[] = []; const args: string[] = [];
    if (filter.correlationId !== undefined) { where.push("correlation_id=?"); args.push(filter.correlationId); }
    if (filter.runRef !== undefined) { where.push("run_ref=?"); args.push(filter.runRef); }
    if (filter.installationId !== undefined) { where.push("installation_id=?"); args.push(filter.installationId); }
    const limit = Math.max(1, Math.min(1000, Math.trunc(filter.limit ?? 200)));
    const rows = this.db
      .query(`SELECT * FROM mcp_audit ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`} ORDER BY at ASC, rowid ASC LIMIT ${limit}`)
      .all(...args) as Record<string, any>[];
    return rows.map((r) => ({
      auditId: r.audit_id, at: r.at, correlationId: r.correlation_id ?? undefined, runRef: r.run_ref, serverId: r.server_id, tool: r.tool, tier: r.tier,
      level: r.level, outcome: r.outcome, installationId: r.installation_id ?? undefined, senderId: r.sender_id ?? undefined,
      principalAccountId: r.principal_account_id ?? undefined, requesterSubjectId: r.requester_subject_id ?? undefined, detail: JSON.parse(r.detail_json),
    }));
  }
}
