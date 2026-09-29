import { Database } from "bun:sqlite";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { TELEMETRY_MIN_RETAINED_ROWS_PER_STREAM, TELEMETRY_PRUNE_INTERVAL_MS, TELEMETRY_RETENTION_WINDOW_MS, prunedGapReason, type TelemetryRun, type TelemetryStore } from "./store.ts";
import { resolveWorkspacePaths } from "../workspaces/workspace-store.ts";
import { ANNOUNCEMENT_EVENT_TYPES } from "../announcements/schema.ts";
import { appendProcessLog } from "../observability/process-log.ts";

/** One linkage value per evidence source. A single cross-source scalar let an ambiguous
 * conversation hide independently retained announcement records, and let "run" read as
 * retained evidence when nothing was attached. */
export type ConversationAssociation = "run" | "host_correlation" | "completion_request" | "ambiguous" | "unavailable";
export type CodingAssociation = "task_attempt" | "ambiguous" | "unavailable";
export type RoutineAssociation = "routine_execution" | "ambiguous" | "unavailable";
export type AnnouncementAssociation = "announcement" | "ambiguous" | "unavailable";
export interface DeliveryAssociation {
  conversation: ConversationAssociation;
  coding: CodingAssociation;
  routine: RoutineAssociation;
  announcement: AnnouncementAssociation;
}
export function unavailableAssociation(): DeliveryAssociation {
  return { conversation: "unavailable", coding: "unavailable", routine: "unavailable", announcement: "unavailable" };
}
export type DeliveryEvidence = "latest_snapshot" | "durable_event" | "immutable_link";
export interface DeliveryRecord {
  source: "outbound" | "message_effects" | "coding" | "announcement" | "routine";
  evidence: DeliveryEvidence;
  id: string;
  kind: string;
  state: string | null;
  occurredAt: number | null;
  timestampBasis: "producer_reported" | "host_recorded";
  sequence: number | null;
  attemptCount: number | null;
  providerSequence: number | null;
  receipt: string | null;
  receiptKind: "provider_id" | "host_generated" | "tracking_id" | null;
  errorCode: string | null;
  taskId: string | null;
  attemptId: string | null;
  announcementId: string | null;
  targetId: string | null;
  jobId: string | null;
  jobAttempt: number | null;
  allocationId: string | null;
  agentId: string | null;
  agentRevision: number | null;
}
export interface DeliveryReport {
  coverage: "partial" | "unavailable";
  association: DeliveryAssociation;
  evidence: DeliveryEvidence[];
  records: DeliveryRecord[];
  truncated: boolean;
  notes: string[];
}
export interface DeliveryReader { read(run: TelemetryRun, telemetry: TelemetryStore): DeliveryReport }
export function unavailableDelivery(note = "delivery_reader_unavailable"): DeliveryReport {
  return { coverage: "unavailable", association: unavailableAssociation(), evidence: [], records: [], truncated: false, notes: [note] };
}
const LIMIT = 200;
type Row = Record<string, unknown>;
// IDs/codes only. Free text, paths, JSON objects and presentation fields never cross this DTO boundary.
const id = (value: unknown): string | null => typeof value === "string" && /^[A-Za-z0-9_:@.-]{1,512}$/u.test(value) && !value.includes("..") ? value : null;
const number = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
/** Closed enum of the delivery reason codes the coding aggregate actually produces
 * (delivery-command-service, delivery-recovery, coding-event-repair and the legacy
 * importer's fixed fallback). The legacy importer also writes `lastError`/`errorText`
 * verbatim into reasonCode, and id() would pass any single-token text through, so an
 * unknown reason becomes one fixed safe code instead of producer text. */
const CODING_REASON_CODES: ReadonlySet<string> = new Set(["channel_transient", "channel_permanent", "provider_send_failed", "projection_registry_divergence", "operator_retry", "legacy_delivery_failed"]);
const CODING_REASON_UNAVAILABLE = "reason_unavailable";
function codingReasonCode(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === "string" && CODING_REASON_CODES.has(value) ? value : CODING_REASON_UNAVAILABLE;
}
function fact(source: DeliveryRecord["source"], evidence: DeliveryEvidence, key: unknown, kind: string, fields: Partial<DeliveryRecord> = {}): DeliveryRecord {
  if (!id(key)) throw new Error("invalid_metadata");
  return { source, evidence, id: id(key)!, kind, state: null, occurredAt: null, timestampBasis: "host_recorded", sequence: null,
    attemptCount: null, providerSequence: null, receipt: null, receiptKind: null, errorCode: null,
    taskId: null, attemptId: null, announcementId: null, targetId: null, jobId: null, jobAttempt: null, allocationId: null, agentId: null, agentRevision: null, ...fields };
}
/** The account root may itself be a symlink (`~/.voxloom` -> `/data/voxloom`) because
 * resolvePaths only resolves and never realpaths. Resolve the root once so a symlinked
 * installation keeps a working telemetry surface; every check below it is unchanged. */
function realRoot(root: string): string {
  if (!isAbsolute(root)) throw new Error("unsafe_source");
  const base = realpathSync(resolve(root));
  if (!lstatSync(base).isDirectory()) throw new Error("unsafe_source");
  return base;
}
/** Only existing, contained regular files; reject symlinks including SQLite sidecars. */
function safePath(root: string, path: string): string {
  const base = realRoot(root), rel = relative(resolve(root), resolve(path));
  if (rel === "" || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) throw new Error("unsafe_source");
  let current = base;
  const parts = rel.split(sep);
  for (const [index, part] of parts.entries()) {
    current = join(current, part); const stat = lstatSync(current);
    if (stat.isSymbolicLink() || (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())) throw new Error("unsafe_source");
  }
  return current;
}
/** Returns the validated real path so callers open exactly what was checked. */
export function assertSafeTelemetryDatabase(root: string, path: string): string {
  const target = safePath(root, path);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try { safePath(root, path + suffix); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return target;
}
/** Like safePath, but the leaf may be absent because the caller is about to create it:
 * every interior segment must still be a real contained directory, and the returned
 * target is the resolved location under the realpath'd root, never the caller's
 * pre-validation path. Exported so tests can assert writes open exactly this target. */
export function safeTelemetryWriteTarget(root: string, path: string): string {
  const base = realRoot(root), rel = relative(resolve(root), resolve(path));
  if (rel === "" || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) throw new Error("unsafe_source");
  const parts = rel.split(sep);
  let current = base;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    let stat;
    try { stat = lstatSync(current); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (index !== parts.length - 1) throw new Error("unsafe_source");
      return current;
    }
    if (stat.isSymbolicLink() || (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())) throw new Error("unsafe_source");
  }
  return current;
}
function openRead(root: string, path: string): Database {
  const db = new Database(assertSafeTelemetryDatabase(root, path), { readonly: true });
  db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=100;");
  return db;
}
function rootIdentity(root: string): string | null {
  const path = safePath(root, join(root, "runtime/runtime-state.json"));
  if (lstatSync(path).size > 16_384) return null;
  return id((JSON.parse(readFileSync(path, "utf8")) as Row).data_identity);
}

/** Authenticated account-root reader, independent of model-stage pagination and counters.
 * Registry is opened with raw readonly SQL, never Registry.open (which migrates).
 */
export class TelemetryDeliveryReader implements DeliveryReader {
  constructor(private readonly root: string) {}
  read(run: TelemetryRun, telemetry: TelemetryStore): DeliveryReport {
    const report = unavailableDelivery("no_retained_delivery_link");
    let registry: Database | undefined;
    try {
      const identity = rootIdentity(this.root);
      if (!identity || ![identity, `${identity}:complete-prompt-v1`].includes(run.runtimeIdentity)) return unavailableDelivery("runtime_identity_unverified");
      registry = openRead(this.root, join(this.root, "registry.sqlite"));
      // A missing/old source cannot hide independent retained evidence from another source.
      const source = (read: () => void) => { try { read(); } catch { report.notes.push("source_unavailable"); } };
      if (run.source === "conversation" || run.source === "chat") source(() => this.conversation(registry!, run, telemetry, report));
      if (run.source === "coding") source(() => this.coding(registry!, run, report));
      if (run.source === "routine") source(() => this.routine(registry!, run, report));
      source(() => this.announcements(registry!, run, telemetry, report));
    } catch { report.notes.push("source_unavailable"); }
    finally { registry?.close(); }
    if (report.records.length) {
      report.coverage = "partial";
      report.notes = report.notes.filter(note => note !== "no_retained_delivery_link");
      report.notes.push("partial_history", "counts_are_not_physical_sends", "model_completion_is_not_delivery");
    }
    report.truncated ||= report.records.length > LIMIT;
    report.records = report.records.slice(0, LIMIT);
    report.evidence = [...new Set(report.records.map(record => record.evidence))];
    report.notes = [...new Set(report.notes)];
    return report;
  }
  private conversation(db: Database, run: TelemetryRun, telemetry: TelemetryStore, report: DeliveryReport): void {
    if (!run.installationId || !run.agentId) return;
    const installation = db.query("SELECT provider FROM installations WHERE installation_id=? AND agent_id=?").get(run.installationId, run.agentId) as Row | null;
    if (!installation || (run.source === "chat") !== (installation.provider === "chat")) return;
    let publicRunId = run.publicRunId;
    const completion = run.runtimeIdentity.endsWith(":complete-prompt-v1");
    if (completion) {
      if (run.source !== "chat" || !run.correlationId) return;
      const invocation = telemetry.db.query(`SELECT request_id FROM telemetry_completion_invocations WHERE runtime_identity=? AND 'complete-prompt:' || invocation_id=? AND observation_id IS NOT NULL`)
        .get(run.runtimeIdentity, run.publicRunId) as Row | null;
      if (!id(invocation?.request_id)) return;
      publicRunId = invocation!.request_id as string;
    }
    const rows = db.query("SELECT inbox_id FROM runs WHERE runtime_run_id=? AND installation_id=? LIMIT 2").all(publicRunId, run.installationId) as Row[];
    let inbox: string | null = null;
    if (rows.length > 1) { report.association.conversation = "ambiguous"; return; }
    if (rows.length === 1) {
      inbox = id(rows[0]!.inbox_id);
      if (completion && inbox !== run.correlationId) return;
      report.association.conversation = completion ? "completion_request" : "run";
    }
    else if (run.source === "conversation" && run.correlationId && !run.runtimeIdentity.endsWith(":complete-prompt-v1")) {
      const count = telemetry.db.query(`SELECT COUNT(*) AS n FROM telemetry_runs WHERE runtime_identity=? AND correlation_id=? AND installation_id=? AND source=?`)
        .get(run.runtimeIdentity, run.correlationId, run.installationId, run.source) as { n: number };
      if (count.n !== 1) { report.association.conversation = "ambiguous"; return; }
      // Only a still-live registration without a Registry receipt may use host correlation.
      if (!["pending", "running"].includes(run.status)) return;
      const pending = db.query(`SELECT i.inbox_id FROM inbox i JOIN installations x ON x.provider=i.provider AND x.connection_id=i.connection_id AND x.conversation_id=i.conversation_id
        WHERE x.installation_id=? AND i.inbox_id=? AND NOT EXISTS(SELECT 1 FROM runs r WHERE r.inbox_id=i.inbox_id)`).get(run.installationId, run.correlationId) as Row | null;
      if (pending) { inbox = id(pending.inbox_id); report.association.conversation = "host_correlation"; }
    }
    if (!inbox) return;
    const outbound = db.query("SELECT outbound_id,status,attempt_count,provider_receipt,updated_at FROM outbound WHERE inbox_id=?").get(inbox) as Row | null;
    if (outbound) report.records.push(fact("outbound", "latest_snapshot", outbound.outbound_id, "outbound", {
      state: id(outbound.status), attemptCount: number(outbound.attempt_count), occurredAt: number(outbound.updated_at),
      receipt: id(outbound.provider_receipt), receiptKind: id(outbound.provider_receipt) ? "provider_id" : null,
    }));
    const effect = db.query("SELECT card_state,provider_sequence,out_track_id,updated_at FROM message_effects WHERE inbox_id=?").get(inbox) as Row | null;
    if (effect) report.records.push(fact("message_effects", "latest_snapshot", inbox, "card", {
      state: id(effect.card_state), occurredAt: number(effect.updated_at), providerSequence: number(effect.provider_sequence),
      receipt: id(effect.out_track_id), receiptKind: id(effect.out_track_id) ? "tracking_id" : null,
    }));
    report.notes.push("registry_latest_snapshots_only");
    if (run.source === "chat") report.notes.push("worker_dispatcher_projection_not_platform_publication");
  }

  private coding(registry: Database, run: TelemetryRun, report: DeliveryReport): void {
    if (!run.taskId || !run.attemptId || !run.installationId || !run.agentId) return;
    const installation = registry.query("SELECT workspace_id FROM installations WHERE installation_id=? AND agent_id=?").get(run.installationId, run.agentId) as Row | null;
    if (!installation || !id(installation.workspace_id)) return;
    const paths = resolveWorkspacePaths(join(this.root, "workspaces"), installation.workspace_id as string);
    const db = openRead(this.root, paths.database);
    try {
      if (!db.query("SELECT 1 FROM workspace_meta WHERE singleton=1 AND workspace_id=? AND installation_id=?").get(installation.workspace_id as string, run.installationId)) return;
      if (!db.query(`SELECT 1 FROM coding_task_attempts a JOIN coding_tasks_v2 t ON t.task_id=a.task_id
        WHERE a.attempt_id=? AND t.task_id=? AND t.installation_id=?`).get(run.attemptId, run.taskId, run.installationId)) return;
      // Scope is the task attempt, NOT a one-to-one mapping from model runs to sends.
      const rows = db.query(`WITH requested AS (
        SELECT aggregate_id FROM domain_events WHERE aggregate_type='coding_delivery' AND installation_id=? AND event_schema_version=1
        AND event_type IN ('AcceptanceDeliveryRequested','TerminalDeliveryRequested')
        AND json_valid(payload_json) AND json_extract(payload_json,'$.delivery.attemptId')=?
        AND json_extract(payload_json,'$.delivery.deliveryId')=aggregate_id
      ) SELECT e.aggregate_id,e.global_position,e.event_type,e.occurred_at,
        json_extract(e.payload_json,'$.attemptNumber') AS attempt_count,
        json_extract(e.payload_json,'$.providerMessageId') AS provider_message_id,
        json_extract(e.payload_json,'$.reasonCode') AS reason_code
        FROM domain_events e WHERE e.aggregate_type='coding_delivery' AND e.installation_id=? AND e.event_schema_version=1
        AND e.aggregate_id IN (SELECT aggregate_id FROM requested) AND json_valid(e.payload_json)
        AND e.event_type IN ('AcceptanceDeliveryRequested','TerminalDeliveryRequested','CodingDeliveryStarted','CodingDeliverySucceeded','CodingDeliveryFailed','CodingDeliveryRecoveryRequested')
        ORDER BY e.global_position LIMIT ?`).all(run.installationId, run.attemptId, run.installationId, LIMIT + 1) as Row[];
      if (!rows.length) return;
      report.association.coding = "task_attempt";
      report.notes.push("task_attempt_not_one_model_run", "producer_timestamps_not_latency");
      const states: Record<string, string> = { AcceptanceDeliveryRequested: "requested", TerminalDeliveryRequested: "requested", CodingDeliveryStarted: "started", CodingDeliverySucceeded: "succeeded", CodingDeliveryFailed: "failed", CodingDeliveryRecoveryRequested: "recovery_requested" };
      for (const row of rows) {
        const kind = row.event_type as string, succeeded = kind === "CodingDeliverySucceeded";
        // Coding's providerReceipt is receipt.mode, not a provider message ID.
        const receipt = succeeded ? id(row.provider_message_id) : null;
        report.records.push(fact("coding", "durable_event", row.aggregate_id, kind, {
          state: states[kind]!, occurredAt: number(row.occurred_at), timestampBasis: "producer_reported", sequence: number(row.global_position),
          taskId: run.taskId, attemptId: run.attemptId, attemptCount: kind === "CodingDeliveryStarted" ? number(row.attempt_count) : null,
          receipt, receiptKind: receipt ? "provider_id" : null,
          errorCode: ["CodingDeliveryFailed", "CodingDeliveryRecoveryRequested"].includes(kind) ? codingReasonCode(row.reason_code) : null,
        }));
      }
    } finally { db.close(); }
  }

  private routine(registry: Database, run: TelemetryRun, report: DeliveryReport): void {
    const db = openRead(this.root, join(this.root, "telemetry-delivery.sqlite"));
    try {
      // A pruned sidecar range is explicit: missing routine metadata for a run that
      // predates the range must never read as "no routine execution happened".
      try {
        const marker = db.query("SELECT pruned_before FROM routine_retention WHERE name='window'").get() as { pruned_before: number | null } | null;
        if (marker?.pruned_before != null && run.startedAt < marker.pruned_before) report.notes.push(prunedGapReason(marker.pruned_before));
      } catch { /* A sidecar predating retention has no marker table. */ }
      const executions = db.query(`SELECT job_id,job_attempt,allocation_id,agent_id,agent_revision,recorded_at FROM routine_executions
        WHERE runtime_identity=? AND public_run_id=? AND correlation_id=? AND agent_id=? AND installation_id=? LIMIT 2`)
        .all(run.runtimeIdentity, run.publicRunId, run.correlationId ?? "", run.agentId ?? "", run.installationId ?? "") as Row[];
      if (!executions.length) return;
      const execution = executions[0]!;
      const count = db.query("SELECT COUNT(*) AS n FROM routine_executions WHERE job_id=? AND job_attempt=?").get(execution.job_id as string, execution.job_attempt as number) as { n: number };
      if (executions.length !== 1 || count.n !== 1) { report.association.routine = "ambiguous"; return; }
      const fields = { jobId: id(execution.job_id), jobAttempt: number(execution.job_attempt), allocationId: id(execution.allocation_id), agentId: id(execution.agent_id), agentRevision: number(execution.agent_revision) };
      report.association.routine = "routine_execution";
      report.records.push(fact("routine", "immutable_link", run.publicRunId, "source_execution", { ...fields, occurredAt: number(execution.recorded_at) }));
      const links = db.query("SELECT announcement_id,recorded_at FROM routine_deliveries WHERE job_id=? AND job_attempt=? ORDER BY recorded_at,announcement_id LIMIT ?")
        .all(execution.job_id as string, execution.job_attempt as number, LIMIT + 1) as Row[];
      report.truncated ||= links.length > LIMIT;
      const ids: string[] = [];
      for (const link of links.slice(0, LIMIT)) {
        const announcementId = id(link.announcement_id);
        if (!announcementId || !registry.query("SELECT 1 FROM agent_announcements WHERE announcement_id=? AND agent_id=? AND origin='operator' AND confirmed_at IS NOT NULL")
          .get(announcementId, run.agentId!)) continue;
        ids.push(announcementId);
        report.records.push(fact("routine", "immutable_link", announcementId, "announcement_enqueued", { ...fields, announcementId, occurredAt: number(link.recorded_at) }));
      }
      if (!ids.length) report.notes.push("routine_delivery_link_unavailable");
      this.announcementFacts(registry, ids, report);
    } finally { db.close(); }
  }

  private announcements(db: Database, run: TelemetryRun, telemetry: TelemetryStore, report: DeliveryReport): void {
    if (!run.agentId) return;
    let ids: Row[] = [];
    // draft-service uses the actual announcement ID as correlationId (no prefix).
    if (run.source === "analysis" && run.correlationId) ids = db.query(`SELECT announcement_id FROM agent_announcements
      WHERE origin='operator' AND announcement_id=? AND agent_id=? LIMIT 2`).all(run.correlationId, run.agentId) as Row[];
    if (["conversation", "coding"].includes(run.source) && run.installationId) {
      const origin = run.source === "coding" ? run.taskId : run.correlationId;
      const links = telemetry.db.query("SELECT raw_run_id FROM telemetry_stream_links WHERE trace_id=? AND runtime_identity=? LIMIT ?")
        .all(run.traceId, run.runtimeIdentity, LIMIT + 1) as { raw_run_id: string }[];
      report.truncated ||= links.length > LIMIT;
      if (links.length && origin) ids = db.query(`SELECT announcement_id FROM agent_announcements WHERE origin='agent_request'
        AND agent_id=? AND requester_installation_id=? AND source_kind=? AND source_id=?
        AND source_run_id IN (${links.slice(0, LIMIT).map(() => "?").join(",")}) ORDER BY announcement_id LIMIT ?`)
        .all(run.agentId, run.installationId, run.source === "coding" ? "coding_task" : "conversation", origin, ...links.slice(0, LIMIT).map(link => link.raw_run_id), LIMIT + 1) as Row[];
    }
    if (!ids.length) return;
    report.truncated ||= ids.length > LIMIT;
    this.announcementFacts(db, ids.slice(0, LIMIT).map(row => row.announcement_id as string), report);
  }

  private announcementFacts(db: Database, ids: string[], report: DeliveryReport): void {
    if (!ids.length) return;
    const placeholders = ids.map(() => "?").join(",");
    const targets = db.query(`SELECT s.announcement_id,s.target_id,s.target_kind,s.status,s.attempt_count,s.provider_message_id,s.updated_at,
      (SELECT CASE WHEN substr(json_extract(e.payload_json,'$.error'),1,16)='outcome_unknown:' THEN 1 ELSE 0 END
       FROM agent_announcement_events e WHERE e.announcement_id=s.announcement_id AND e.target_id=s.target_id
       AND e.event_type='target_dead_lettered' AND json_valid(e.payload_json) ORDER BY e.sequence DESC LIMIT 1) AS outcome_unknown
      FROM agent_announcement_delivery_schedule s WHERE s.announcement_id IN (${placeholders}) ORDER BY s.announcement_id,s.ordinal LIMIT ?`)
      .all(...ids, LIMIT + 1) as Row[];
    // Reserve bounded space for current target snapshots even when old event history is long.
    const targetLimit = Math.min(targets.length, Math.max(0, LIMIT - report.records.length));
    const historyLimit = Math.max(0, LIMIT - report.records.length - targetLimit);
    // Extract only safe scalar metadata in SQL. The error text is never selected;
    // only the producer's explicit outcome_unknown prefix becomes a fixed code.
    const rows = db.query(`SELECT e.event_id,e.announcement_id,e.target_id,e.sequence,e.event_type,e.occurred_at,s.target_kind,
      json_extract(e.payload_json,'$.attemptCount') AS attempt_count,
      json_extract(e.payload_json,'$.providerMessageId') AS receipt,
      CASE WHEN substr(json_extract(e.payload_json,'$.error'),1,16)='outcome_unknown:' THEN 1 ELSE 0 END AS outcome_unknown
      FROM agent_announcement_events e LEFT JOIN agent_announcement_delivery_schedule s
      ON s.announcement_id=e.announcement_id AND s.target_id=e.target_id
      WHERE e.announcement_id IN (${placeholders}) AND json_valid(e.payload_json)
      ORDER BY e.sequence LIMIT ?`).all(...ids, historyLimit + 1) as Row[];
    report.truncated ||= rows.length > historyLimit || targets.length > targetLimit;
    const attached = report.records.length;
    for (const row of rows.slice(0, historyLimit)) {
      const kind = row.event_type as typeof ANNOUNCEMENT_EVENT_TYPES[number];
      if (!ANNOUNCEMENT_EVENT_TYPES.includes(kind)) continue;
      const unknown = row.outcome_unknown === 1, receipt = kind === "target_delivered" ? id(row.receipt) : null;
      report.records.push(fact("announcement", "durable_event", row.event_id, kind, {
        state: unknown ? "outcome_unknown" : kind, occurredAt: number(row.occurred_at), sequence: number(row.sequence),
        announcementId: id(row.announcement_id), targetId: id(row.target_id), attemptCount: number(row.attempt_count),
        receipt, receiptKind: receipt ? row.target_kind === "robot" ? "host_generated" : "provider_id" : null,
        errorCode: unknown ? "outcome_unknown" : null,
      }));
    }
    for (const row of targets.slice(0, targetLimit)) {
      const receipt = id(row.provider_message_id), unknown = row.status === "dead_letter" && row.outcome_unknown === 1;
      report.records.push(fact("announcement", "latest_snapshot", row.target_id, "target_projection", {
        state: unknown ? "outcome_unknown" : id(row.status), occurredAt: number(row.updated_at), announcementId: id(row.announcement_id), targetId: id(row.target_id),
        attemptCount: number(row.attempt_count), receipt, receiptKind: receipt ? row.target_kind === "robot" ? "host_generated" : "provider_id" : null,
        errorCode: unknown ? "outcome_unknown" : null,
      }));
    }
    // Only an attached record may claim the announcement linkage: known ids without
    // retained history or target snapshots leave the scope unavailable.
    if (report.records.length > attached && report.association.announcement === "unavailable") report.association.announcement = "announcement";
    report.notes.push("announcement_history_and_latest_target_projection");
  }
}

export type DeliveryDiagnostic = (code: "routine_delivery_metadata_failed") => void | Promise<void>;
export interface RoutineExecutionMetadata {
  jobId: string; jobAttempt: number; allocationId: string; runtimeIdentity: string; publicRunId: string;
  correlationId: string; agentId: string; agentRevision: number; installationId: string | null; recordedAt: number;
}
export interface RoutineDeliveryMetadata { jobId: string; jobAttempt: number; announcementId: string; recordedAt: number }
export function reportRoutineMetadataFailure(onError?: DeliveryDiagnostic): void {
  try { void Promise.resolve(onError?.("routine_delivery_metadata_failed")).catch(() => {}); } catch { /* Observer diagnostics cannot affect execution or sends. */ }
}
/** Fixed-code observer sink for the routine sidecar. Only the code is written: never a
 * path, message body or credential. appendProcessLog swallows its own failures. */
export function routineMetadataDiagnostic(root: string): DeliveryDiagnostic {
  return code => { appendProcessLog(root, `ERROR telemetry ${code}`); };
}
function requiredId(value: unknown): string { const result = id(value); if (!result) throw new Error("invalid_metadata"); return result; }
function requiredNumber(value: unknown): number { const result = number(value); if (result === null) throw new Error("invalid_metadata"); return result; }
/** The sidecar shares the account root with readonly telemetry readers and with the sibling
 * process serving the console. 100ms lost metadata to SQLITE_BUSY; the budget is still
 * bounded so a stuck lock cannot stall a job tick for long. */
const SIDECAR_BUSY_TIMEOUT_MS = 2_000;
const SIDECAR_SCHEMA_CACHE_LIMIT = 32;
const ROUTINE_SCHEMA = `
      CREATE TABLE IF NOT EXISTS routine_executions(
        job_id TEXT NOT NULL,job_attempt INTEGER NOT NULL,allocation_id TEXT NOT NULL,runtime_identity TEXT NOT NULL,
        public_run_id TEXT NOT NULL,correlation_id TEXT NOT NULL,agent_id TEXT NOT NULL,agent_revision INTEGER NOT NULL,
        installation_id TEXT NOT NULL,recorded_at INTEGER NOT NULL,
        PRIMARY KEY(job_id,job_attempt,allocation_id,runtime_identity,public_run_id,correlation_id,agent_id,agent_revision,installation_id));
      CREATE INDEX IF NOT EXISTS routine_execution_run ON routine_executions(runtime_identity,public_run_id);
      CREATE TABLE IF NOT EXISTS routine_deliveries(job_id TEXT NOT NULL,job_attempt INTEGER NOT NULL,announcement_id TEXT NOT NULL,recorded_at INTEGER NOT NULL,
        PRIMARY KEY(job_id,job_attempt,announcement_id));
      CREATE TABLE IF NOT EXISTS routine_retention(name TEXT PRIMARY KEY,last_checked_at INTEGER NOT NULL,pruned_before INTEGER);`;
/** Resolved account root -> inode of the sidecar whose schema this process already created.
 * DDL is itself a write, so re-running it per append doubles the lock acquisitions and fails
 * non-retryably (SQLITE_IOERR_LOCK) while a reader holds the database. Keyed by inode so a
 * deleted or replaced sidecar is re-initialized instead of failing forever. */
const initializedSidecars = new Map<string, number>();
function sidecarInode(path: string): number | null { try { return statSync(path).ino; } catch { return null; } }
/** Lock contention is retryable by the busy handler; anything else (a dropped or replaced
 * schema) is repaired by re-running the DDL once in the same call. */
function lockContention(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && (["SQLITE_BUSY", "SQLITE_LOCKED"].includes(code) || code.startsWith("SQLITE_IOERR_LOCK"))) return true;
  return (error as Error)?.message === "database is locked";
}
/** `write` must stay idempotent: a schema repair re-runs it in the same call. */
function appendRoutine(key: string, path: string, schemaReady: boolean, write: (db: Database) => void): void {
  let db: Database | undefined;
  try {
    db = new Database(path, { create: true });
    db.exec(`PRAGMA busy_timeout=${SIDECAR_BUSY_TIMEOUT_MS}; PRAGMA synchronous=FULL;` + (schemaReady ? "" : ROUTINE_SCHEMA));
    write(db);
    retainRoutine(db, Date.now());
    if (!schemaReady) {
      if (initializedSidecars.size >= SIDECAR_SCHEMA_CACHE_LIMIT) initializedSidecars.clear();
      initializedSidecars.set(key, sidecarInode(path) ?? -1);
    }
  } finally { db?.close(); }
}
/** Hourly retention gate for the routine sidecar, same window and per-partition minimum
 * as the main telemetry store. Only query/transaction work: steady-state appends must
 * never pay DDL or fail because of housekeeping. */
function retainRoutine(db: Database, now: number): void {
  try {
    const marker = db.query("SELECT last_checked_at FROM routine_retention WHERE name='window'").get() as { last_checked_at: number } | null;
    if (marker !== null && now - marker.last_checked_at < TELEMETRY_PRUNE_INTERVAL_MS) return;
    const cutoff = now - TELEMETRY_RETENTION_WINDOW_MS;
    db.transaction(() => {
      const executions = db.query(`DELETE FROM routine_executions WHERE rowid IN (SELECT rowid FROM (
          SELECT rowid, recorded_at, ROW_NUMBER() OVER (PARTITION BY runtime_identity ORDER BY recorded_at DESC, rowid DESC) AS rn
          FROM routine_executions) WHERE recorded_at < ? AND rn > ?)`).run(cutoff, TELEMETRY_MIN_RETAINED_ROWS_PER_STREAM);
      const deliveries = db.query(`DELETE FROM routine_deliveries WHERE rowid IN (SELECT rowid FROM (
          SELECT rowid, recorded_at, ROW_NUMBER() OVER (PARTITION BY job_id, job_attempt ORDER BY recorded_at DESC, rowid DESC) AS rn
          FROM routine_deliveries) WHERE recorded_at < ? AND rn > ?)`).run(cutoff, TELEMETRY_MIN_RETAINED_ROWS_PER_STREAM);
      const pruned = executions.changes > 0 || deliveries.changes > 0 ? cutoff : null;
      db.query(`INSERT INTO routine_retention(name,last_checked_at,pruned_before) VALUES('window',?,?)
        ON CONFLICT(name) DO UPDATE SET last_checked_at=excluded.last_checked_at,
          pruned_before=CASE WHEN excluded.pruned_before IS NULL THEN routine_retention.pruned_before
            ELSE MAX(COALESCE(routine_retention.pruned_before, excluded.pruned_before), excluded.pruned_before) END`).run(now, pruned);
    }).immediate();
  } catch { /* Retention housekeeping can never fail the metadata append. */ }
}
function writeRoutine(root: string, write: (db: Database) => void, onError?: DeliveryDiagnostic): boolean {
  try {
    const path = join(root, "telemetry-delivery.sqlite");
    // Do not create roots, follow interior symlinks or write Registry schemas.
    const key = realRoot(root);
    // Open the validated resolved target, not the pre-validation path (the intent
    // documented on assertSafeTelemetryDatabase); refusals are unchanged.
    const target = safeTelemetryWriteTarget(root, path);
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      try { safePath(root, path + suffix); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    const inode = sidecarInode(target);
    try { appendRoutine(key, target, inode !== null && initializedSidecars.get(key) === inode, write); }
    catch (error) {
      initializedSidecars.delete(key);
      if (lockContention(error)) throw error;
      appendRoutine(key, target, false, write);
    }
    return true;
  } catch { reportRoutineMetadataFailure(onError); return false; }
}
/** Append immutable source execution facts before the completed job becomes visible to effects. */
export function recordRoutineExecution(root: string, input: RoutineExecutionMetadata, onError?: DeliveryDiagnostic): boolean {
  return writeRoutine(root, db => {
    db.query("INSERT OR IGNORE INTO routine_executions VALUES(?,?,?,?,?,?,?,?,?,?)").run(
      requiredId(input.jobId), requiredNumber(input.jobAttempt), requiredId(input.allocationId), requiredId(input.runtimeIdentity),
      requiredId(input.publicRunId), requiredId(input.correlationId), requiredId(input.agentId), requiredNumber(input.agentRevision),
      input.installationId === null ? "" : requiredId(input.installationId), requiredNumber(input.recordedAt));
  }, onError);
}
/** Called only AFTER the actual announcement enqueue, never when a target/refusal is synthesized. */
export function recordRoutineDelivery(root: string, input: RoutineDeliveryMetadata, onError?: DeliveryDiagnostic): boolean {
  return writeRoutine(root, db => {
    db.query("INSERT OR IGNORE INTO routine_deliveries VALUES(?,?,?,?)").run(requiredId(input.jobId), requiredNumber(input.jobAttempt), requiredId(input.announcementId), requiredNumber(input.recordedAt));
  }, onError);
}

