import type { Database } from "bun:sqlite";

import type { DomainEventEnvelope, EventProjector } from "../events/domain-event.ts";
import { assertCodingTaskResult } from "./task-attempt-model.ts";
import { canonicalDigest } from "./canonical-digest.ts";
import {
  CODING_EVENT_TYPES,
  type CodingAttemptCreatedV1,
  type CodingAttemptQueuedV1,
  type CodingActivationResendApprovedV1,
  type CodingAttemptTerminalV1,
  type CodingAttemptWaitingV1,
  type CodingDeliveryFailedV1,
  type CodingDeliveryRecoveryRequestedV1,
  type CodingDeliveryRequestedV1,
  type CodingDeliveryStartedV1,
  type CodingDeliverySucceededV1,
  type CodingFeedbackRecordedV1,
  type CodingResultPublishedV1,
  type CodingRunStartedV1,
  type CodingRunTerminalObservedV1,
  type CodingTaskAdmittedV1,
  type CodingWaitingReplyAcceptedV1,
  type FinalizedCodingPresentation,
} from "./coding-events.ts";

const CODING_MEMORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;

function objectPayload<T>(event: DomainEventEnvelope): T {
  if (typeof event.payload !== "object" || event.payload === null) {
    throw new Error(`coding event ${event.eventType} payload is invalid`);
  }
  return event.payload as T;
}

function ensureDeferredCodingEvents(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS coding_projection_deferred_events(
      event_id TEXT PRIMARY KEY,
      aggregate_id TEXT NOT NULL,
      global_position INTEGER NOT NULL,
      envelope_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_coding_projection_deferred_attempt
      ON coding_projection_deferred_events(aggregate_id,global_position);
  `);
}

function deferCodingEvent(database: Database, event: DomainEventEnvelope): void {
  ensureDeferredCodingEvents(database);
  database.query(
    `INSERT INTO coding_projection_deferred_events(
       event_id,aggregate_id,global_position,envelope_json
     ) VALUES(?,?,?,?) ON CONFLICT(event_id) DO NOTHING`,
  ).run(
    event.eventId,
    event.aggregateId,
    event.globalPosition,
    JSON.stringify(event),
  );
}

function drainDeferredAttemptEvents(database: Database, attemptId: string): void {
  ensureDeferredCodingEvents(database);
  const rows = database.query(
    `SELECT event_id,envelope_json FROM coding_projection_deferred_events
     WHERE aggregate_id=? ORDER BY global_position,event_id`,
  ).all(attemptId) as Array<{ event_id: string; envelope_json: string }>;
  for (const row of rows) {
    const event = JSON.parse(row.envelope_json) as DomainEventEnvelope;
    if (event.eventType === "CodingRunStarted") {
      applyRunStarted(database, event);
    } else if (event.eventType === "CodingRunTerminalObserved") {
      applyRunTerminal(database, event);
    } else {
      throw new Error(`unsupported deferred coding event ${event.eventType}`);
    }
    database.query(
      "DELETE FROM coding_projection_deferred_events WHERE event_id=?",
    ).run(row.event_id);
  }
}

function presentationText(presentation: FinalizedCodingPresentation): string {
  return presentation.kind === "text" ? presentation.text : presentation.body;
}

function protocolThreeAttemptIds(database: Database): string[] {
  return (database.query(
    `SELECT a.attempt_id FROM coding_task_attempts a
     JOIN coding_tasks_v2 t ON t.task_id=a.task_id
     WHERE t.protocol_version=3 ORDER BY a.attempt_id`,
  ).all() as Array<{ attempt_id: string }>).map((row) => row.attempt_id);
}

function resetCodingProjection(database: Database): void {
  ensureDeferredCodingEvents(database);
  database.query("DELETE FROM coding_projection_deferred_events").run();
  const attempts = protocolThreeAttemptIds(database);
  database.exec(`
    DELETE FROM conversation_messages
      WHERE retention_key IN (
        SELECT 'coding-feedback:' || aggregate_id FROM domain_events
        WHERE aggregate_type='coding_feedback' AND event_type='CodingFeedbackRecorded'
      );
    DELETE FROM response_feedback
      WHERE EXISTS (
        SELECT 1 FROM feedback_events feedback
        JOIN domain_events event ON event.aggregate_id=feedback.provider_event_id
        WHERE event.aggregate_type='coding_feedback'
          AND event.event_type='CodingFeedbackRecorded'
          AND feedback.response_id=response_feedback.response_id
          AND feedback.actor_id=response_feedback.actor_id
      );
    DELETE FROM feedback_events
      WHERE provider_event_id IN (
        SELECT aggregate_id FROM domain_events
        WHERE aggregate_type='coding_feedback' AND event_type='CodingFeedbackRecorded'
      );
  `);
  if (attempts.length === 0) return;
  const placeholders = attempts.map(() => "?").join(",");
  database.query(
    `DELETE FROM conversation_messages WHERE retention_key IN (
       SELECT 'inbound:' || source_inbox_id FROM coding_tasks_v2 WHERE protocol_version=3
       UNION ALL SELECT 'coding-ack:' || attempt_id FROM coding_task_attempts
         WHERE attempt_id IN (${placeholders})
       UNION ALL SELECT 'coding-result:' || result_id FROM coding_task_results
         WHERE attempt_id IN (${placeholders})
       UNION ALL SELECT 'coding-terminal:' || attempt_id FROM coding_task_attempts
         WHERE attempt_id IN (${placeholders})
     )`,
  ).run(...attempts, ...attempts, ...attempts);
  for (const table of [
    "coding_delivery_schedule_outbox",
    "coding_attempt_schedule_outbox",
    "coding_waiting_prompts",
    "coding_task_deliveries",
    "coding_execution_runs",
    "coding_attempt_inputs",
    "coding_task_references",
    "coding_task_results",
    "coding_task_specs",
    "coding_permission_snapshots",
    "coding_task_attempts",
  ]) {
    const column = table === "coding_task_results" ||
        table === "coding_task_specs" ||
        table === "coding_permission_snapshots" ||
        table === "coding_task_attempts"
      ? "attempt_id"
      : "attempt_id";
    database.query(`DELETE FROM ${table} WHERE ${column} IN (${placeholders})`)
      .run(...attempts);
  }
  database.query("DELETE FROM coding_tasks_v2 WHERE protocol_version=3").run();
}

function applyTaskAdmitted(database: Database, event: DomainEventEnvelope): void {
  const payload = objectPayload<CodingTaskAdmittedV1>(event);
  if (payload.protocolVersion !== 3) {
    throw new Error("coding task event protocol version is invalid");
  }
  const task = payload.task;
  database.query(
    `INSERT INTO coding_tasks_v2(
       task_id,installation_id,conversation_session_id,source_inbox_id,
       connection_id,conversation_id,conversation_kind,actor_id,
       actor_display_name,intention,intention_digest,coding_workspace_id,
       execution_mode,protocol_version,source_transport_message_id,
       source_message_digest,status,latest_attempt_id,created_at,closed_at
     ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    task.taskId,
    task.installationId,
    task.conversationSessionId,
    task.sourceInboxId,
    task.connectionId,
    task.conversationId,
    task.conversationKind,
    task.actorId,
    task.actorDisplayName,
    task.intention,
    task.intentionDigest,
    task.codingWorkspaceId,
    task.executionMode,
    3,
    payload.sourceTransportMessageId,
    payload.sourceMessageDigest,
    task.status,
    task.latestAttemptId,
    task.createdAt,
    task.closedAt,
  );
  retainInboundCodingMemory(database, {
    retentionKey: `inbound:${task.sourceInboxId}`,
    inboxId: task.sourceInboxId,
    actorId: task.actorId,
    actorDisplayName: task.actorDisplayName,
    text: task.intention,
    occurredAt: task.createdAt,
    recordedAt: event.recordedAt,
  });
}

function taskMemoryActor(database: Database, attemptId: string): {
  actorId: string;
  actorDisplayName: string;
} {
  const row = database.query(
    `SELECT legacy.agent_id,legacy.agent_snapshot_json
     FROM coding_task_attempts attempt
     JOIN coding_tasks_v2 task ON task.task_id=attempt.task_id
     LEFT JOIN coding_tasks legacy ON legacy.task_id=task.task_id
     WHERE attempt.attempt_id=?`,
  ).get(attemptId) as { agent_id: string | null; agent_snapshot_json: string | null } | null;
  let actorDisplayName = "Coding Agent";
  try {
    const snapshot = JSON.parse(row?.agent_snapshot_json ?? "{}") as {
      displayName?: unknown;
    };
    if (
      typeof snapshot.displayName === "string" &&
      snapshot.displayName.trim() !== ""
    ) actorDisplayName = snapshot.displayName.slice(0, 500);
  } catch {
    // A malformed legacy snapshot must not block deterministic event replay.
  }
  return {
    actorId: row?.agent_id?.trim() || "coding-agent",
    actorDisplayName,
  };
}

function taskIntention(database: Database, attemptId: string): string {
  const row = database.query(
    `SELECT task.intention,input.content FROM coding_task_attempts attempt
     JOIN coding_tasks_v2 task ON task.task_id=attempt.task_id
     LEFT JOIN coding_attempt_inputs input
       ON input.attempt_id=attempt.attempt_id AND input.ordinal=1
     WHERE attempt.attempt_id=?`,
  ).get(attemptId) as { intention: string; content: string | null } | null;
  return row?.content?.trim() || row?.intention.trim() || "（没有公开请求摘要）";
}

function retainInboundCodingMemory(database: Database, input: {
  retentionKey: string;
  inboxId: string;
  actorId: string;
  actorDisplayName: string;
  text: string;
  occurredAt: number;
  recordedAt: number;
}): void {
  const updated = database.query(
    "UPDATE conversation_messages SET retention_key=? WHERE inbox_id=?",
  ).run(input.retentionKey, input.inboxId);
  if (Number(updated.changes) > 0) return;
  database.query(
    `INSERT INTO conversation_messages(
       message_id,retention_key,inbox_id,runtime_run_id,direction,message_type,
       actor_id,actor_display_name,text,occurred_at,recorded_at,expires_at
     ) VALUES(?,?,?,?,?,'coding_request',?,?,?,?,?,?)
     ON CONFLICT DO NOTHING`,
  ).run(
    input.retentionKey,
    input.retentionKey,
    input.inboxId,
    null,
    "inbound",
    input.actorId,
    input.actorDisplayName.slice(0, 500),
    input.text.slice(0, 64_000),
    input.occurredAt,
    input.recordedAt,
    input.recordedAt + CODING_MEMORY_RETENTION_MS,
  );
}

function retainCodingContext(database: Database, input: {
  retentionKey: string;
  attemptId: string;
  text: string;
  occurredAt: number;
  recordedAt: number;
}): void {
  const actor = taskMemoryActor(database, input.attemptId);
  database.query(
    `INSERT INTO conversation_messages(
       message_id,retention_key,inbox_id,runtime_run_id,direction,message_type,
       actor_id,actor_display_name,text,occurred_at,recorded_at,expires_at,source_forget_epoch
     ) VALUES(?,?,?,?,?,'coding_context',?,?,?,?,?,?,
       (SELECT task.source_forget_epoch FROM coding_task_attempts attempt
          JOIN coding_tasks task ON task.task_id=attempt.task_id WHERE attempt.attempt_id=?))
     ON CONFLICT DO NOTHING`,
  ).run(
    input.retentionKey,
    input.retentionKey,
    null,
    `coding-context:${input.retentionKey}`,
    "assistant",
    actor.actorId,
    actor.actorDisplayName,
    input.text.slice(0, 64_000),
    input.occurredAt,
    input.recordedAt,
    input.recordedAt + CODING_MEMORY_RETENTION_MS,
    // L8: synthesized coding context inherits the logical task's frozen epoch.
    input.attemptId,
  );
}

function applyAttemptCreated(database: Database, event: DomainEventEnvelope): void {
  const payload = objectPayload<CodingAttemptCreatedV1>(event);
  const { attempt, permissionSnapshot, taskSpec, initialInput } = payload;
  const { snapshotDigest: _snapshotDigest, ...permissionWithoutDigest } =
    permissionSnapshot;
  if (canonicalDigest(permissionWithoutDigest) !== permissionSnapshot.snapshotDigest) {
    throw new Error("coding permission snapshot digest mismatch");
  }
  const { specDigest: _specDigest, ...specWithoutDigest } = taskSpec;
  if (canonicalDigest(specWithoutDigest) !== taskSpec.specDigest) {
    throw new Error("coding task specification digest mismatch");
  }
  const existing = database.query(
    `SELECT attempt_id,task_id,attempt_number,continues_attempt_id,
            task_spec_id,permission_snapshot_id
     FROM coding_task_attempts WHERE attempt_id=?`,
  ).get(attempt.attemptId) as {
    attempt_id: string;
    task_id: string;
    attempt_number: number;
    continues_attempt_id: string | null;
    task_spec_id: string;
    permission_snapshot_id: string;
  } | null;
  if (existing !== null) {
    const permissionRow = database.query(
      `SELECT snapshot_digest FROM coding_permission_snapshots
       WHERE permission_snapshot_id=? AND attempt_id=?`,
    ).get(attempt.permissionSnapshotId, attempt.attemptId) as {
      snapshot_digest: string;
    } | null;
    const specRow = database.query(
      `SELECT spec_digest FROM coding_task_specs
       WHERE task_spec_id=? AND attempt_id=?`,
    ).get(attempt.taskSpecId, attempt.attemptId) as { spec_digest: string } | null;
    const inputRow = database.query(
      `SELECT content_digest FROM coding_attempt_inputs
       WHERE attempt_id=? AND ordinal=?`,
    ).get(initialInput.attemptId, initialInput.ordinal) as {
      content_digest: string;
    } | null;
    if (
      existing.task_id !== attempt.taskId ||
      existing.attempt_number !== attempt.attemptNumber ||
      existing.continues_attempt_id !== attempt.continuesAttemptId ||
      existing.task_spec_id !== attempt.taskSpecId ||
      existing.permission_snapshot_id !== attempt.permissionSnapshotId ||
      permissionRow?.snapshot_digest !== permissionSnapshot.snapshotDigest ||
      specRow?.spec_digest !== taskSpec.specDigest ||
      inputRow?.content_digest !== initialInput.contentDigest
    ) {
      throw new Error("late coding attempt repair differs from its durable projection");
    }
    database.query(
      `UPDATE coding_tasks_v2 SET latest_attempt_id=?,status='open',closed_at=NULL
       WHERE task_id=?`,
    ).run(attempt.attemptId, attempt.taskId);
    drainDeferredAttemptEvents(database, attempt.attemptId);
    return;
  }
  database.query(
    `INSERT INTO coding_task_attempts(
       attempt_id,task_id,attempt_number,continues_attempt_id,status,
       task_spec_id,permission_snapshot_id,executor_kind,executor_identity,
       current_run_id,result_id,waiting_prompt_id,revision,queued_at,
       started_at,ended_at,updated_at
     ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    attempt.attemptId,
    attempt.taskId,
    attempt.attemptNumber,
    attempt.continuesAttemptId,
    attempt.status,
    attempt.taskSpecId,
    attempt.permissionSnapshotId,
    attempt.executorKind,
    attempt.executorIdentity,
    attempt.currentRunId,
    attempt.resultId,
    attempt.waitingPromptId,
    attempt.revision,
    attempt.queuedAt,
    attempt.startedAt,
    attempt.endedAt,
    attempt.updatedAt,
  );
  database.query(
    `INSERT INTO coding_permission_snapshots(
       permission_snapshot_id,attempt_id,snapshot_json,snapshot_digest
     ) VALUES(?,?,?,?)`,
  ).run(
    permissionSnapshot.permissionSnapshotId,
    attempt.attemptId,
    JSON.stringify(permissionSnapshot),
    permissionSnapshot.snapshotDigest,
  );
  database.query(
    `INSERT INTO coding_task_specs(task_spec_id,attempt_id,spec_json,spec_digest)
     VALUES(?,?,?,?)`,
  ).run(
    taskSpec.taskSpecId,
    attempt.attemptId,
    JSON.stringify(taskSpec),
    taskSpec.specDigest,
  );
  for (const [index, reference] of payload.references.entries()) {
    database.query(
      `INSERT INTO coding_task_references(
         attempt_id,ordinal,task_id,result_id,result_digest,projection_json
       ) VALUES(?,?,?,?,?,?)`,
    ).run(
      attempt.attemptId,
      index + 1,
      reference.taskId,
      reference.resultId,
      reference.resultDigest,
      JSON.stringify(reference),
    );
  }
  database.query(
    `INSERT INTO coding_attempt_inputs(
       attempt_id,ordinal,kind,waiting_prompt_id,source_inbox_id,content,
       content_digest,created_at
     ) VALUES(?,?,?,?,?,?,?,?)`,
  ).run(
    initialInput.attemptId,
    initialInput.ordinal,
    initialInput.kind,
    initialInput.waitingPromptId,
    initialInput.sourceInboxId,
    initialInput.content,
    initialInput.contentDigest,
    initialInput.createdAt,
  );
  const taskUpdated = database.query(
    `UPDATE coding_tasks_v2 SET latest_attempt_id=?,status='open',closed_at=NULL
     WHERE task_id=?`,
  ).run(attempt.attemptId, attempt.taskId);
  if (Number(taskUpdated.changes) !== 1) {
    throw new Error("coding attempt has no logical task");
  }
  drainDeferredAttemptEvents(database, attempt.attemptId);
}

function applyAttemptQueued(database: Database, event: DomainEventEnvelope): void {
  const payload = objectPayload<CodingAttemptQueuedV1>(event);
  const owner = database.query(
    `SELECT t.installation_id FROM coding_task_attempts a
     JOIN coding_tasks_v2 t ON t.task_id=a.task_id WHERE a.attempt_id=?`,
  ).get(payload.attemptId) as { installation_id: string } | null;
  if (owner === null) throw new Error("queued coding attempt has no task");
  database.query(
    `INSERT INTO coding_attempt_schedule_outbox(
       attempt_id,installation_id,available_at,state,created_at,updated_at
     ) VALUES(?,?,?,'pending',?,?)
     ON CONFLICT(attempt_id) DO UPDATE SET
       installation_id=excluded.installation_id,
       available_at=excluded.available_at,
       state='pending',
       updated_at=excluded.updated_at`,
  ).run(
    payload.attemptId,
    owner.installation_id,
    payload.availableAt,
    event.occurredAt,
    event.occurredAt,
  );
}

function applyWaitingReplyAccepted(
  database: Database,
  event: DomainEventEnvelope,
): void {
  const payload = objectPayload<CodingWaitingReplyAcceptedV1>(event);
  const input = payload.input;
  const prompt = database.query(
    `SELECT state,expected_attempt_revision FROM coding_waiting_prompts
     WHERE waiting_prompt_id=? AND attempt_id=?`,
  ).get(payload.waitingPromptId, payload.attemptId) as {
    state: string;
    expected_attempt_revision: number;
  } | null;
  if (
    prompt === null ||
    prompt.state !== "active" ||
    Number(prompt.expected_attempt_revision) !== payload.expectedAttemptRevision
  ) {
    throw new Error("coding waiting reply has no active prompt");
  }
  const changed = database.query(
    `UPDATE coding_task_attempts SET status='queued',waiting_prompt_id=NULL,
       revision=revision+1,updated_at=?
     WHERE attempt_id=? AND status='waiting_user' AND revision=?`,
  ).run(
    payload.answeredAt,
    payload.attemptId,
    payload.expectedAttemptRevision,
  );
  if (Number(changed.changes) !== 1) {
    throw new Error("coding waiting reply attempt revision conflict");
  }
  database.query(
    `UPDATE coding_waiting_prompts SET state='answered',answered_by_inbox_id=?,
       updated_at=? WHERE waiting_prompt_id=?`,
  ).run(input.sourceInboxId, payload.answeredAt, payload.waitingPromptId);
  database.query(
    `INSERT INTO coding_attempt_inputs(
       attempt_id,ordinal,kind,waiting_prompt_id,source_inbox_id,content,
       content_digest,created_at
     ) VALUES(?,?,?,?,?,?,?,?)`,
  ).run(
    input.attemptId,
    input.ordinal,
    input.kind,
    input.waitingPromptId,
    input.sourceInboxId,
    input.content,
    input.contentDigest,
    input.createdAt,
  );
}

function applyActivationResendApproved(
  database: Database,
  event: DomainEventEnvelope,
): void {
  const payload = objectPayload<CodingActivationResendApprovedV1>(event);
  if (event.actor.kind !== "operator") {
    throw new Error("activation resend approval actor is invalid");
  }
  const row = database.query(
    `SELECT a.status,a.revision,a.waiting_prompt_id,a.current_run_id,
            p.snapshot_digest,
            json_extract(p.snapshot_json,'$.expiresAt') AS permission_expires_at,
            w.state,w.expected_attempt_revision,
            w.expires_at,r.status AS run_status,r.runtime_run_id,r.authority_digest
     FROM coding_task_attempts a
     JOIN coding_permission_snapshots p
       ON p.permission_snapshot_id=a.permission_snapshot_id
     JOIN coding_waiting_prompts w
       ON w.waiting_prompt_id=a.waiting_prompt_id AND w.attempt_id=a.attempt_id
     JOIN coding_execution_runs r
       ON r.run_id=a.current_run_id AND r.attempt_id=a.attempt_id
     WHERE a.attempt_id=?`,
  ).get(payload.attemptId) as {
    status: string;
    revision: number;
    waiting_prompt_id: string;
    current_run_id: string;
    snapshot_digest: string;
    permission_expires_at: number | null;
    state: string;
    expected_attempt_revision: number;
    expires_at: number;
    run_status: string;
    runtime_run_id: string;
    authority_digest: string;
  } | null;
  if (
    row === null ||
    row.status !== "waiting_user" ||
    Number(row.revision) !== payload.expectedAttemptRevision ||
    row.waiting_prompt_id !== payload.waitingPromptId ||
    row.state !== "active" ||
    Number(row.expected_attempt_revision) !== payload.expectedAttemptRevision ||
    Number(row.expires_at) < payload.approvedAt ||
    (row.permission_expires_at !== null &&
      Number(row.permission_expires_at) < payload.approvedAt) ||
    row.run_status !== "waiting_input" ||
    row.runtime_run_id !== payload.approvedSourceRunId ||
    row.snapshot_digest !== payload.authorityDigest ||
    row.authority_digest !== payload.authorityDigest
  ) {
    throw new Error("activation resend approval projection violates frozen authority");
  }
  const changed = database.query(
    `UPDATE coding_task_attempts SET status='queued',waiting_prompt_id=NULL,
       revision=revision+1,updated_at=?
     WHERE attempt_id=? AND status='waiting_user' AND revision=?`,
  ).run(payload.approvedAt, payload.attemptId, payload.expectedAttemptRevision);
  if (Number(changed.changes) !== 1) {
    throw new Error("activation resend approval attempt revision conflict");
  }
  const promptChanged = database.query(
    `UPDATE coding_waiting_prompts SET state='answered',answered_by_inbox_id=NULL,
       updated_at=? WHERE waiting_prompt_id=? AND state='active'`,
  ).run(payload.approvedAt, payload.waitingPromptId);
  if (Number(promptChanged.changes) !== 1) {
    throw new Error("activation resend approval prompt transition conflict");
  }
}

function applyRunStarted(database: Database, event: DomainEventEnvelope): void {
  const { run } = objectPayload<CodingRunStartedV1>(event);
  const attempt = database.query(
    "SELECT attempt_id FROM coding_task_attempts WHERE attempt_id=?",
  ).get(run.attemptId);
  if (attempt === null) {
    deferCodingEvent(database, event);
    return;
  }
  database.query(
    `INSERT INTO coding_execution_runs(
       run_id,attempt_id,generation,replaces_run_id,runtime_session_id,
       runtime_run_id,role,status,authority_digest,effective_input_digest,
       receipt_json,created_at,updated_at,ended_at
     ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    run.runId,
    run.attemptId,
    run.generation,
    run.replacesRunId,
    run.runtimeSessionId,
    run.runtimeRunId,
    run.role,
    run.status,
    run.authorityDigest,
    run.effectiveInputDigest,
    JSON.stringify(run.receipt),
    run.createdAt,
    run.updatedAt,
    run.endedAt,
  );
  database.query(
    `UPDATE coding_task_attempts SET
       status='running',current_run_id=?,revision=revision+1,
       started_at=COALESCE(started_at,?),updated_at=?
     WHERE attempt_id=? AND status='queued'`,
  ).run(run.runId, run.createdAt, run.updatedAt, run.attemptId);
}

function applyRunTerminal(database: Database, event: DomainEventEnvelope): void {
  const payload = objectPayload<CodingRunTerminalObservedV1>(event);
  const run = database.query(
    "SELECT run_id FROM coding_execution_runs WHERE run_id=? AND attempt_id=?",
  ).get(payload.runId, payload.attemptId);
  if (run === null) {
    deferCodingEvent(database, event);
    return;
  }
  const changed = database.query(
    `UPDATE coding_execution_runs SET status=?,receipt_json=?,updated_at=?,ended_at=?
     WHERE run_id=? AND attempt_id=?`,
  ).run(
    payload.status,
    JSON.stringify({
      terminalContentId: payload.terminalContentId,
      terminalDigest: payload.terminalDigest,
    }),
    payload.observedAt,
    payload.observedAt,
    payload.runId,
    payload.attemptId,
  );
  if (Number(changed.changes) !== 1) {
    throw new Error("terminal coding run is unavailable");
  }
}

function applyResultPublished(database: Database, event: DomainEventEnvelope): void {
  const { result } = objectPayload<CodingResultPublishedV1>(event);
  assertCodingTaskResult(result);
  database.query(
    `INSERT INTO coding_task_results(
       result_id,attempt_id,quality,summary,facts_json,evidence_json,
       artifacts_json,gaps_json,result_digest,created_at
     ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    result.resultId,
    result.attemptId,
    result.quality,
    result.summary,
    JSON.stringify(result.facts),
    JSON.stringify(result.evidence),
    JSON.stringify(result.artifacts),
    JSON.stringify(result.gaps),
    result.resultDigest,
    result.createdAt,
  );
  retainCodingContext(database, {
    retentionKey: `coding-result:${result.resultId}`,
    attemptId: result.attemptId,
    text: [
      "状态: completed",
      `质量: ${result.quality}`,
      `执行结果摘要: ${result.summary}`,
      ...(result.facts.length === 0 ? [] : [`已确认事实: ${result.facts.join("；")}`]),
      ...(result.gaps.length === 0 ? [] : [`已知缺口: ${result.gaps.join("；")}`]),
      ...(result.artifacts.length === 0
        ? []
        : [`交付物: ${result.artifacts.map((item) => item.label).join("；")}`]),
    ].join("\n"),
    occurredAt: result.createdAt,
    recordedAt: event.recordedAt,
  });
}

function applyAttemptTerminal(
  database: Database,
  event: DomainEventEnvelope,
  status: "completed" | "failed" | "cancelled",
): void {
  const payload = objectPayload<CodingAttemptTerminalV1>(event);
  const result = status === "completed"
    ? database.query(
        "SELECT result_id FROM coding_task_results WHERE attempt_id=?",
      ).get(payload.attemptId) as { result_id: string } | null
    : null;
  if (status === "completed" && result === null) {
    throw new Error("completed coding attempt has no result");
  }
  const changed = database.query(
    `UPDATE coding_task_attempts SET
       status=?,result_id=?,waiting_prompt_id=NULL,revision=revision+1,
       ended_at=?,updated_at=?
     WHERE attempt_id=? AND status IN ('queued','running','waiting_user')`,
  ).run(
    status,
    result?.result_id ?? null,
    payload.endedAt,
    payload.endedAt,
    payload.attemptId,
  );
  if (Number(changed.changes) !== 1) {
    throw new Error("coding attempt terminal transition is invalid");
  }
  database.query(
    `UPDATE coding_tasks_v2 SET status='closed',closed_at=?
     WHERE task_id=(SELECT task_id FROM coding_task_attempts WHERE attempt_id=?)`,
  ).run(payload.endedAt, payload.attemptId);
  if (status !== "completed") {
    retainCodingContext(database, {
      retentionKey: `coding-terminal:${payload.attemptId}`,
      attemptId: payload.attemptId,
      text: [
        `状态: ${status}`,
        `已理解意图: ${taskIntention(database, payload.attemptId)}`,
        `原因: ${payload.reasonCode}`,
      ].join("\n"),
      occurredAt: payload.endedAt,
      recordedAt: event.recordedAt,
    });
  }
}

function applyAttemptWaiting(database: Database, event: DomainEventEnvelope): void {
  const payload = objectPayload<CodingAttemptWaitingV1>(event);
  const prompt = payload.waitingPrompt;
  database.query(
    `INSERT INTO coding_waiting_prompts(
       waiting_prompt_id,attempt_id,prompt,prompt_digest,state,
       expected_attempt_revision,expires_at,answered_by_inbox_id,
       created_at,updated_at
     ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    prompt.waitingPromptId,
    prompt.attemptId,
    prompt.prompt,
    prompt.promptDigest,
    prompt.state,
    prompt.expectedAttemptRevision,
    prompt.expiresAt,
    prompt.answeredByInboxId,
    prompt.createdAt,
    prompt.updatedAt,
  );
  database.query(
    `UPDATE coding_task_attempts SET status='waiting_user',waiting_prompt_id=?,
       revision=revision+1,updated_at=?
     WHERE attempt_id=? AND status='running'`,
  ).run(prompt.waitingPromptId, prompt.updatedAt, payload.attemptId);
  retainCodingContext(database, {
    retentionKey: `coding-terminal:${payload.attemptId}`,
    attemptId: payload.attemptId,
    text: [
      "状态: waiting_user",
      `已理解意图: ${taskIntention(database, payload.attemptId)}`,
      `需要用户补充: ${prompt.prompt}`,
    ].join("\n"),
    occurredAt: prompt.updatedAt,
    recordedAt: event.recordedAt,
  });
}

function applyDeliveryRequested(database: Database, event: DomainEventEnvelope): void {
  const { delivery } = objectPayload<CodingDeliveryRequestedV1>(event);
  const existing = database.query(
    `SELECT attempt_id,content_digest FROM coding_task_deliveries
     WHERE delivery_id=?`,
  ).get(delivery.deliveryId) as {
    attempt_id: string;
    content_digest: string;
  } | null;
  if (existing !== null) {
    if (
      existing.attempt_id !== delivery.attemptId ||
      existing.content_digest !== delivery.contentDigest
    ) {
      throw new Error("late coding delivery repair differs from its durable projection");
    }
    return;
  }
  const target = database.query(
    `SELECT t.installation_id,t.conversation_kind FROM coding_task_attempts a
     JOIN coding_tasks_v2 t ON t.task_id=a.task_id WHERE a.attempt_id=?`,
  ).get(delivery.attemptId) as {
    installation_id: string;
    conversation_kind: "group" | "direct";
  } | null;
  if (target === null) throw new Error("coding delivery has no task target");
  const kind = delivery.stage === "acceptance"
    ? "acceptance"
    : target.conversation_kind === "direct"
    ? "completion_direct"
    : "completion_group";
  database.query(
    `INSERT INTO coding_task_deliveries(
       delivery_id,attempt_id,result_id,terminal_status,kind,stage,channel,
       target_conversation_id,source_transport_message_id,
       provider_idempotency_key,presentation_json,state,content,
       content_digest,provider_receipt,provider_message_id,attempt_count,
       last_error,revision,created_at,updated_at
     ) VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?,0,'',1,?,?)`,
  ).run(
    delivery.deliveryId,
    delivery.attemptId,
    delivery.resultId,
    delivery.terminalStatus,
    kind,
    delivery.stage,
    delivery.channel,
    delivery.targetConversationId,
    delivery.sourceTransportMessageId,
    delivery.providerIdempotencyKey,
    JSON.stringify(delivery.presentation),
    presentationText(delivery.presentation),
    delivery.contentDigest,
    "",
    "",
    delivery.createdAt,
    delivery.createdAt,
  );
  database.query(
    `INSERT INTO coding_delivery_schedule_outbox(
       delivery_id,attempt_id,installation_id,available_at,state,created_at,updated_at
     ) VALUES(?,?,?,?,'pending',?,?)`,
  ).run(
    delivery.deliveryId,
    delivery.attemptId,
    target.installation_id,
    delivery.createdAt,
    delivery.createdAt,
    delivery.createdAt,
  );
  if (delivery.stage === "acceptance") {
    retainCodingContext(database, {
      retentionKey: `coding-ack:${delivery.attemptId}`,
      attemptId: delivery.attemptId,
      text: presentationText(delivery.presentation),
      occurredAt: delivery.createdAt,
      recordedAt: event.recordedAt,
    });
  }
}

function applyDeliveryStarted(database: Database, event: DomainEventEnvelope): void {
  const payload = objectPayload<CodingDeliveryStartedV1>(event);
  const changed = database.query(
    `UPDATE coding_task_deliveries SET state='delivering',attempt_count=?,
       revision=revision+1,updated_at=?
     WHERE delivery_id=? AND state IN ('pending','retry','delivering')`,
  ).run(payload.attemptNumber, payload.startedAt, payload.deliveryId);
  if (Number(changed.changes) !== 1) {
    throw new Error("coding delivery start transition is invalid");
  }
}

function applyDeliverySucceeded(database: Database, event: DomainEventEnvelope): void {
  const payload = objectPayload<CodingDeliverySucceededV1>(event);
  const changed = database.query(
    `UPDATE coding_task_deliveries SET state='delivered',provider_receipt=?,
       provider_message_id=?,last_error='',revision=revision+1,updated_at=?
     WHERE delivery_id=? AND state='delivering'`,
  ).run(
    payload.providerReceipt,
    payload.providerMessageId,
    payload.deliveredAt,
    payload.deliveryId,
  );
  if (Number(changed.changes) !== 1) {
    throw new Error("coding delivery success transition is invalid");
  }
  database.query(
    `UPDATE coding_delivery_schedule_outbox SET state='materialized',updated_at=?
     WHERE delivery_id=?`,
  ).run(payload.deliveredAt, payload.deliveryId);
}

function applyDeliveryFailed(database: Database, event: DomainEventEnvelope): void {
  const payload = objectPayload<CodingDeliveryFailedV1>(event);
  const state = payload.retryAt === null ? "dead_letter" : "retry";
  const changed = database.query(
    `UPDATE coding_task_deliveries SET state=?,last_error=?,revision=revision+1,
       updated_at=? WHERE delivery_id=? AND state='delivering'`,
  ).run(state, payload.reasonCode, payload.failedAt, payload.deliveryId);
  if (Number(changed.changes) !== 1) {
    throw new Error("coding delivery failure transition is invalid");
  }
  database.query(
    `UPDATE coding_delivery_schedule_outbox SET state=?,available_at=?,updated_at=?
     WHERE delivery_id=?`,
  ).run(
    payload.retryAt === null ? "materialized" : "pending",
    payload.retryAt ?? payload.failedAt,
    payload.failedAt,
    payload.deliveryId,
  );
}

function applyDeliveryRecoveryRequested(
  database: Database,
  event: DomainEventEnvelope,
): void {
  const payload = objectPayload<CodingDeliveryRecoveryRequestedV1>(event);
  const changed = database.query(
    `UPDATE coding_task_deliveries
     SET state='pending',attempt_count=0,last_error='',revision=revision+1,updated_at=?
     WHERE delivery_id=? AND attempt_id=? AND state IN ('pending','retry','dead_letter')`,
  ).run(
    payload.recoveredAt,
    payload.deliveryId,
    payload.attemptId,
  );
  if (Number(changed.changes) !== 1) {
    throw new Error("coding delivery recovery transition is invalid");
  }
  database.query(
    `UPDATE coding_delivery_schedule_outbox
     SET state='pending',available_at=?,updated_at=? WHERE delivery_id=?`,
  ).run(payload.availableAt, payload.recoveredAt, payload.deliveryId);
}

function applyFeedbackRecorded(database: Database, event: DomainEventEnvelope): void {
  const { feedback } = objectPayload<CodingFeedbackRecordedV1>(event);
  database.query(
    `INSERT INTO feedback_events(
       provider_event_id,response_id,source_inbox_id,provider,actor_id,
       sentiment,attempt_id,result_id,delivery_id,comment_content,
       comment_digest,occurred_at,recorded_at
     ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(provider_event_id) DO NOTHING`,
  ).run(
    feedback.providerEventId,
    feedback.responseId,
    feedback.sourceInboxId,
    feedback.provider,
    feedback.actorId,
    feedback.reaction,
    feedback.attemptId,
    feedback.resultId,
    feedback.deliveryId,
    feedback.comment?.content ?? null,
    feedback.comment?.contentDigest ?? null,
    feedback.createdAt,
    feedback.createdAt,
  );
  database.query(
    `INSERT INTO response_feedback(
       response_id,actor_id,source_inbox_id,provider,sentiment,
       attempt_id,result_id,delivery_id,updated_at
     ) VALUES(?,?,?,?,?,?,?,?,?)
     ON CONFLICT(response_id,actor_id) DO UPDATE SET
       source_inbox_id=excluded.source_inbox_id,
       provider=excluded.provider,
       sentiment=excluded.sentiment,
       attempt_id=excluded.attempt_id,
       result_id=excluded.result_id,
       delivery_id=excluded.delivery_id,
       updated_at=excluded.updated_at
     WHERE excluded.updated_at>=response_feedback.updated_at`,
  ).run(
    feedback.responseId,
    feedback.actorId,
    feedback.sourceInboxId,
    feedback.provider,
    feedback.reaction,
    feedback.attemptId,
    feedback.resultId,
    feedback.deliveryId,
    feedback.createdAt,
  );
  database.query(
    `INSERT INTO conversation_messages(
       message_id,retention_key,inbox_id,runtime_run_id,direction,message_type,
       actor_id,actor_display_name,text,occurred_at,recorded_at,expires_at
     ) VALUES(?,?,?,?,?,'feedback',?,?,?,?,?,?)
     ON CONFLICT DO NOTHING`,
  ).run(
    `coding-feedback:${feedback.feedbackId}`,
    `coding-feedback:${feedback.providerEventId}`,
    null,
    null,
    "inbound",
    feedback.actorId,
    "用户反馈",
    feedback.reaction === "positive" ? "用户反馈：👍" : "用户反馈：👎",
    feedback.createdAt,
    feedback.createdAt,
    feedback.createdAt + CODING_MEMORY_RETENTION_MS,
  );
}

function projectionRows(database: Database): Record<string, unknown> {
  const tasks = database.query(
    "SELECT * FROM coding_tasks_v2 WHERE protocol_version=3 ORDER BY task_id",
  ).all();
  const attempts = protocolThreeAttemptIds(database);
  const feedbackEvents = database.query(
    `SELECT * FROM feedback_events WHERE delivery_id IS NOT NULL
     ORDER BY occurred_at,provider_event_id`,
  ).all();
  const currentFeedback = database.query(
    `SELECT * FROM response_feedback WHERE delivery_id IS NOT NULL
     ORDER BY response_id,actor_id`,
  ).all();
  if (attempts.length === 0) return { tasks, attempts: [], feedbackEvents, currentFeedback };
  const placeholders = attempts.map(() => "?").join(",");
  const rows = (table: string, order: string) => database.query(
    `SELECT * FROM ${table} WHERE attempt_id IN (${placeholders}) ORDER BY ${order}`,
  ).all(...attempts);
  return {
    tasks,
    attempts: rows("coding_task_attempts", "attempt_id"),
    permissions: rows("coding_permission_snapshots", "permission_snapshot_id"),
    specs: rows("coding_task_specs", "task_spec_id"),
    references: rows("coding_task_references", "attempt_id,ordinal"),
    inputs: rows("coding_attempt_inputs", "attempt_id,ordinal"),
    runs: rows("coding_execution_runs", "run_id"),
    results: rows("coding_task_results", "result_id"),
    deliveries: rows("coding_task_deliveries", "delivery_id"),
    waitingPrompts: rows("coding_waiting_prompts", "waiting_prompt_id"),
    feedbackEvents,
    currentFeedback,
  };
}

export const codingEventProjector: EventProjector = {
  name: "coding-live-v1",
  version: 1,
  reset: resetCodingProjection,
  apply(database, event) {
    if (event.aggregateType === "intake") return;
    if (event.eventSchemaVersion !== 1) {
      throw new Error("unsupported coding event schema version");
    }
    if (!CODING_EVENT_TYPES.has(event.eventType as never)) {
      throw new Error(`unsupported coding event type ${event.eventType}`);
    }
    switch (event.eventType) {
      case "CodingTaskAdmitted":
        applyTaskAdmitted(database, event);
        return;
      case "CodingTaskDelegated":
        return;
      case "CodingAttemptCreated":
        applyAttemptCreated(database, event);
        return;
      case "CodingAttemptQueued":
        applyAttemptQueued(database, event);
        return;
      case "CodingWaitingReplyAccepted":
        applyWaitingReplyAccepted(database, event);
        return;
      case "CodingActivationResendApproved":
        applyActivationResendApproved(database, event);
        return;
      case "CodingRunStarted":
        applyRunStarted(database, event);
        return;
      case "CodingRunTerminalObserved":
        applyRunTerminal(database, event);
        return;
      case "CodingResultPublished":
        applyResultPublished(database, event);
        return;
      case "CodingAttemptCompleted":
        applyAttemptTerminal(database, event, "completed");
        return;
      case "CodingAttemptFailed":
        applyAttemptTerminal(database, event, "failed");
        return;
      case "CodingAttemptCancelled":
        applyAttemptTerminal(database, event, "cancelled");
        return;
      case "CodingAttemptWaitingForUser":
        applyAttemptWaiting(database, event);
        return;
      case "AcceptanceDeliveryRequested":
      case "TerminalDeliveryRequested":
        applyDeliveryRequested(database, event);
        return;
      case "CodingDeliveryStarted":
        applyDeliveryStarted(database, event);
        return;
      case "CodingDeliverySucceeded":
        applyDeliverySucceeded(database, event);
        return;
      case "CodingDeliveryFailed":
        applyDeliveryFailed(database, event);
        return;
      case "CodingDeliveryRecoveryRequested":
        applyDeliveryRecoveryRequested(database, event);
        return;
      case "CodingFeedbackRecorded":
        applyFeedbackRecorded(database, event);
        return;
    }
  },
  digest(database) {
    return canonicalDigest(projectionRows(database));
  },
};
