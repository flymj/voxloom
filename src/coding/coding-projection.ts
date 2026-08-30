import type { Database } from "bun:sqlite";

import type { DomainEventEnvelope, EventProjector } from "../events/domain-event.ts";
import { assertCodingTaskResult } from "./task-attempt-model.ts";
import { canonicalDigest } from "./canonical-digest.ts";
import {
  CODING_EVENT_TYPES,
  type CodingAttemptCreatedV1,
  type CodingAttemptQueuedV1,
  type CodingAttemptTerminalV1,
  type CodingAttemptWaitingV1,
  type CodingDeliveryFailedV1,
  type CodingDeliveryRequestedV1,
  type CodingDeliveryStartedV1,
  type CodingDeliverySucceededV1,
  type CodingResultPublishedV1,
  type CodingRunStartedV1,
  type CodingRunTerminalObservedV1,
  type CodingTaskAdmittedV1,
  type CodingWaitingReplyAcceptedV1,
  type FinalizedCodingPresentation,
} from "./coding-events.ts";

function objectPayload<T>(event: DomainEventEnvelope): T {
  if (typeof event.payload !== "object" || event.payload === null) {
    throw new Error(`coding event ${event.eventType} payload is invalid`);
  }
  return event.payload as T;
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
  const attempts = protocolThreeAttemptIds(database);
  if (attempts.length === 0) return;
  const placeholders = attempts.map(() => "?").join(",");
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

function applyRunStarted(database: Database, event: DomainEventEnvelope): void {
  const { run } = objectPayload<CodingRunStartedV1>(event);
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
}

function applyDeliveryRequested(database: Database, event: DomainEventEnvelope): void {
  const { delivery } = objectPayload<CodingDeliveryRequestedV1>(event);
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
}

function applyDeliveryStarted(database: Database, event: DomainEventEnvelope): void {
  const payload = objectPayload<CodingDeliveryStartedV1>(event);
  const changed = database.query(
    `UPDATE coding_task_deliveries SET state='delivering',attempt_count=?,
       revision=revision+1,updated_at=?
     WHERE delivery_id=? AND state IN ('pending','retry')`,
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
  const state = payload.classification === "permanent" ? "dead_letter" : "retry";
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

function projectionRows(database: Database): Record<string, unknown> {
  const tasks = database.query(
    "SELECT * FROM coding_tasks_v2 WHERE protocol_version=3 ORDER BY task_id",
  ).all();
  const attempts = protocolThreeAttemptIds(database);
  if (attempts.length === 0) return { tasks, attempts: [] };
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
  };
}

export const codingEventProjector: EventProjector = {
  name: "coding-live-v1",
  version: 1,
  reset: resetCodingProjection,
  apply(database, event) {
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
      case "CodingAttemptCreated":
        applyAttemptCreated(database, event);
        return;
      case "CodingAttemptQueued":
        applyAttemptQueued(database, event);
        return;
      case "CodingWaitingReplyAccepted":
        applyWaitingReplyAccepted(database, event);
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
      case "CodingFeedbackRecorded":
        return;
    }
  },
  digest(database) {
    return canonicalDigest(projectionRows(database));
  },
};
