/**
 * `voxloom personal intake` and `voxloom channel users`: the operator's view of DingTalk private tasks.
 *
 * `intake` is read-only (it opens the ledger read-only, creates nothing) and never prints message text, subject ids, corp
 * ids, client ids or conversation ids: only the sender's subject KIND. `channel users` edits the account task permission.
 */
import { ChannelLedgerError, ChannelTaskLedger } from "./channel-ledger.ts";
import type { VoxLoomPaths } from "../../config/paths.ts";
import { Registry } from '../../storage/registry.ts';
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { PersonalControlStore } from "./control-store.ts";
import { PersonalTraceStore, TRACE_STORE_LIMITS } from "../../trace/trace-store.ts";
import { counterTotal } from "../../telemetry/process-counters.ts";

export interface IntakeDeliveryRow { deliveryId: string; kind: string; targetKind: string; state: string; attempts: number; errorCode: string | null }
export interface IntakeStreamRow { mode: string; createState: string; targetVersion: number; ackedVersion: number; terminalVersion: number | null; degraded: boolean }
export interface IntakeRow {
  receivedAt: number; state: string; outcome: string | null; reason: string | null; conversationKind: string;
  senderKind: string; agentId: string; taskId: string | null; intakeId: string; correlationId: string; deliveries: IntakeDeliveryRow[]; streams: IntakeStreamRow[];
}
export type IntakeReport =
  | { ledger: "absent" } | { ledger: "unavailable" } | { ledger: "ok"; rows: IntakeRow[] };

export function runPersonalIntake(input: { root: string; limit?: number | undefined }): IntakeReport {
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 1000);
  let ledger: ChannelTaskLedger | null;
  try { ledger = ChannelTaskLedger.openReadOnly(input.root); }
  catch (error) { if (error instanceof ChannelLedgerError) return { ledger: "unavailable" }; throw error; }
  if (ledger === null) return { ledger: "absent" };
  try {
    const rows = ledger.listIntake({ limit }).map((view): IntakeRow => ({
      receivedAt: view.receivedAt, state: view.state, outcome: view.outcome, reason: view.reason,
      conversationKind: view.conversationKind, senderKind: view.sender.subjectKind, agentId: view.agentId, taskId: view.requestId, intakeId: view.intakeId, correlationId: view.correlationId,
      deliveries: ledger.listDeliveries({ intakeId: view.intakeId }).map((d) => ({
        deliveryId: d.deliveryId, kind: d.kind, targetKind: d.targetKind, state: d.state, attempts: d.attempts, errorCode: d.errorCode,
      })),
      streams: ledger.listStreamRecords(view.intakeId).map((s) => ({
        mode: s.mode, createState: s.createState, targetVersion: s.targetVersion, ackedVersion: s.ackedVersion,
        terminalVersion: s.terminalVersion, degraded: s.degraded,
      })),
    }));
    return { ledger: "ok", rows };
  } catch (error) {
    if (error instanceof ChannelLedgerError) return { ledger: "unavailable" };
    throw error;
  } finally { ledger.close(); }
}

export function renderPersonalIntake(report: IntakeReport): string {
  if (report.ledger === "absent") return "还没有钉钉私有任务的入口记录（账本不存在，首次使用前正常）。";
  if (report.ledger === "unavailable") return "暂时无法只读打开入口账本（正忙或版本不受支持），稍后重试；持续失败时查看 Console 日志。";
  if (report.rows.length === 0) return "入口账本里没有记录。";
  const lines: string[] = [];
  for (const row of report.rows) {
    lines.push([
      new Date(row.receivedAt).toISOString(), `state=${row.state}`, `outcome=${row.outcome ?? "-"}`, `reason=${row.reason ?? "-"}`,
      `conversation=${row.conversationKind}`, `sender=${row.senderKind}`, `agent=${row.agentId}`, `task=${row.taskId ?? "-"}`, `intake=${row.intakeId}`, `correlation=${row.correlationId}`,
    ].join("  "));
    for (const d of row.deliveries) {
      lines.push(`    delivery ${d.deliveryId} ${d.kind} -> ${d.targetKind}  state=${d.state}  attempts=${d.attempts}  error=${d.errorCode ?? "-"}`);
    }
    for (const s of row.streams) {
      lines.push(`    stream ${s.mode}  create=${s.createState}  target=${s.targetVersion}  acked=${s.ackedVersion}  terminal=${s.terminalVersion ?? "-"}  degraded=${s.degraded}`);
    }
  }
  return lines.join("\n");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export interface ChannelUserRow { userId: string; username: string; accountEnabled: boolean; taskPermission: "enabled" | "disabled"; source: "row" | "default" }

/**
 * `voxloom channel users list|enable <id>|disable <id>` (R7): the DingTalk task permission of each account. The account's
 * database row is the only source; an account without a row is enabled by default. `list` opens the registry read-only.
 */
export function runChannelUsers(input: { paths: VoxLoomPaths; action: "list" | "enable" | "disable"; user?: string | undefined }): { users: ChannelUserRow[] } {
  const rowsOf = (registry: Registry): ChannelUserRow[] => {
    const accounts = registry.accounts();
    return accounts.listUsers().map((user) => {
      const row = accounts.channelTaskPermission(user.userId);
      return { userId: user.userId, username: user.username, accountEnabled: user.enabled, taskPermission: (row ?? true) ? "enabled" : "disabled", source: row === null ? "default" : "row" };
    });
  };
  if (input.action === "list") {
    const snapshot = Registry.openReadOnly(input.paths.registryDb);
    try { return { users: snapshot === null ? [] : rowsOf(snapshot) }; } finally { snapshot?.close(); }
  }
  if (input.user === undefined) throw new Error(`user id is required for ${input.action}`);
  const user = input.user.toLowerCase();
  if (!UUID.test(user)) throw new Error("the user must be a UUID (the VoxLoom account id)");
  const registry = Registry.open(input.paths.registryDb);
  try {
    if (registry.accounts().getUser(user) === null) throw new Error("account not found");
    registry.accounts().setChannelTaskPermission(user, input.action === "enable");
    return { users: rowsOf(registry).filter((row) => row.userId === user) };
  } finally { registry.close(); }
}

export function renderChannelUsers(report: { users: ChannelUserRow[] }): string {
  if (report.users.length === 0) return "还没有任何帐号。";
  return ["钉钉任务权限（帐号上的开关；没有记录的帐号默认开启）：",
    ...report.users.map((u) => `  ${u.userId}  ${u.username}  ${u.taskPermission === "enabled" ? "已开通" : "已关闭"}（${u.source === "row" ? "管理员设置" : "默认"}）${u.accountEnabled ? "" : "  帐号已停用"}`)].join("\n");
}

// ---- channel inspect: one timeline for one message ----
export interface InspectEvent {
  at: number;
  /** inbox | intake | task | trace | outbox | attempt */
  source: string;
  id: string;
  text: string;
  detail?: Record<string, unknown> | undefined;
}
export interface InspectReport {
  reference: string;
  ledger: "ok" | "absent" | "unavailable";
  /** Correlation ids of every intake the reference resolved to. */
  correlationIds: string[];
  events: InspectEvent[];
  notes: string[];
  /** `trace.append_failed` events counted by this process (read-only; a CLI run sees only its own, the daemons log theirs). */
  traceAppendFailed: number;
}

/** The inbox row (never its event body) from the root registry, opened read-only; null when absent or unreadable. */
function readInbox(registryDb: string, refs: { inboxIds: string[]; reference: string }): Array<{ inboxId: string; connectionId: string; transportEventId: string; status: string; attempts: number; lastError: string; createdAt: number; updatedAt: number }> | null {
  if (!existsSync(registryDb)) return null;
  let db: Database | undefined;
  try {
    db = new Database(registryDb, { readonly: true, create: false });
    db.exec("PRAGMA busy_timeout=500");
    const ids = [...new Set([...refs.inboxIds, refs.reference])];
    const marks = ids.map(() => "?").join(",");
    return db.query(`SELECT inbox_id, connection_id, transport_event_id, status, attempt_count, last_error, created_at, updated_at FROM inbox
      WHERE inbox_id IN (${marks}) OR transport_event_id IN (${marks}) ORDER BY created_at LIMIT 20`).all(...ids, ...ids)
      .map((row) => { const r = row as Record<string, string | number>; return { inboxId: String(r.inbox_id), connectionId: String(r.connection_id), transportEventId: String(r.transport_event_id), status: String(r.status),
        attempts: Number(r.attempt_count), lastError: String(r.last_error), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) }; });
  } catch { return null; }
  finally { try { db?.close(); } catch { /* ignore */ } }
}

/**
 * `voxloom channel inspect <id>`: the whole path of one inbound message, read-only. The id may be a DingTalk message id, an
 * intake id, a correlation id, an inbox id or a delivery id. Never prints message text, only ids, codes and states.
 */
export function runChannelInspect(input: { root: string; registryDb?: string | undefined; reference: string }): InspectReport {
  const report: InspectReport = { reference: input.reference, ledger: "ok", correlationIds: [], events: [], notes: [], traceAppendFailed: counterTotal("trace.append_failed") };
  const add = (event: InspectEvent) => { report.events.push(event); };
  let ledger: ChannelTaskLedger | null;
  try { ledger = ChannelTaskLedger.openReadOnly(input.root); }
  catch (error) { if (error instanceof ChannelLedgerError) { report.ledger = "unavailable"; return report; } throw error; }
  if (ledger === null) { report.ledger = "absent"; return report; }
  try {
    let intakes = ledger.findIntakesByReference(input.reference);
    if (intakes.length === 0 && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(input.reference)) {
      const delivery = ledger.getDelivery(input.reference);
      const owner = delivery === null ? null : ledger.getIntake(delivery.intakeId);
      if (owner !== null) intakes = [owner];
    }
    report.correlationIds = [...new Set(intakes.map(i => i.correlationId))];
    const traces = new PersonalTraceStore(input.root, { readonly: true });
    let control: PersonalControlStore | null = null;
    try { control = PersonalControlStore.openReadOnly(input.root); } catch { report.notes.push("task table not readable right now (control store busy or needs migration): task/requester lines are omitted"); }
    try {
      const inbox = input.registryDb === undefined ? null : readInbox(input.registryDb, { inboxIds: intakes.flatMap(i => i.inboxId === null ? [] : [i.inboxId]), reference: input.reference });
      if (inbox === null) report.notes.push("inbox not reachable from the root registry (absent, locked or other process)");
      for (const row of inbox ?? []) add({ at: row.createdAt, source: "inbox", id: row.inboxId, text: `inbox status=${row.status} attempts=${row.attempts} message=${row.transportEventId} connection=${row.connectionId}${row.lastError === "" ? "" : ` last_error=${row.lastError.slice(0, 80)}`}` });
      for (const intake of intakes) {
        add({ at: intake.receivedAt, source: "intake", id: intake.intakeId, text: `intake received state=${intake.state} outcome=${intake.outcome ?? "-"} reason=${intake.reason ?? "-"} sender=${intake.sender.subjectKind} user=${intake.userId ?? "-"} message=${intake.messageId} correlation=${intake.correlationId} conversation=${intake.conversationKind}${intake.inboxId === null ? "" : ` inbox=${intake.inboxId}`}` });
        if (intake.state === "settled") add({ at: intake.updatedAt, source: "intake", id: intake.intakeId, text: `intake settled outcome=${intake.outcome ?? "-"} reason=${intake.reason ?? "-"}` });
        const iso = (at: number | null): string => at === null ? "-" : new Date(at).toISOString();
        if (intake.parkedAt !== null) add({ at: intake.parkedAt, source: "intake", id: intake.intakeId, text: `intake parked parked_at=${iso(intake.parkedAt)} reason=${intake.parkReason ?? "-"} expires=${iso(intake.expiresAt)} resumes=${intake.resumeCount}` });
        if (intake.requestId !== null && intake.userId !== null) {
          let task: ReturnType<PersonalControlStore["inspectTasks"]>[number] | undefined;
          try { task = control?.inspectTasks({ requestId: intake.requestId })[0]; } catch { task = undefined; }
          add({ at: task?.createdAt ?? intake.updatedAt, source: "task", id: intake.requestId, text: `task request_id=${intake.requestId} principal=${intake.userId}${task === undefined ? "" : ` requester=${task.requester === null ? "-" : JSON.stringify(task.requester)}`}` });
          try {
            const page = traces.readFrom({ ownerKind: "user", ownerId: intake.userId, fileId: intake.requestId }, { limit: TRACE_STORE_LIMITS.pageMax });
            for (const step of page.steps) add({ at: step.at, source: "trace", id: `${intake.requestId}#${step.seq}`, text: `${step.level === "info" ? "" : `[${step.level}] `}${step.kind} ${step.title}`, ...(step.detail === undefined ? {} : { detail: step.detail }) });
          } catch { report.notes.push(`task trace ${intake.requestId} unreadable`); }
        }
        for (const delivery of ledger.listDeliveries({ intakeId: intake.intakeId })) {
          add({ at: delivery.createdAt, source: "outbox", id: delivery.deliveryId, text: `outbox queued ${delivery.kind} -> ${delivery.targetKind} (${delivery.dedupeKey}) correlation=${delivery.correlationId ?? "-"}` });
          if (delivery.state === "sent" || delivery.state === "failed") add({ at: delivery.sentAt ?? delivery.nextAttemptAt, source: "outbox", id: delivery.deliveryId, text: `outbox ${delivery.state} attempts=${delivery.attempts} error=${delivery.errorCode ?? "-"}` });
          else add({ at: delivery.nextAttemptAt, source: "outbox", id: delivery.deliveryId, text: `outbox ${delivery.state} attempts=${delivery.attempts} error=${delivery.errorCode ?? "-"} next_attempt=${new Date(delivery.nextAttemptAt).toISOString()}` });
        }
        for (const attempt of ledger.listDeliveryAttempts({ intakeId: intake.intakeId })) {
          add({ at: attempt.at, source: "attempt", id: attempt.deliveryId, text: `attempt #${attempt.attempt} http=${attempt.httpStatus ?? "-"} dingtalk_code=${attempt.dingtalkCode ?? "-"} error=${attempt.errorCode ?? "-"} detail=${attempt.detail ?? "-"}` });
        }
      }
      // Group runs and task-less deliveries are filed under the installation layout by correlation id.
      for (const correlationId of report.correlationIds) {
        for (const info of traces.listOwners("installation").filter(item => item.fileId === correlationId)) {
          try {
            for (const step of traces.readFrom({ ownerKind: "installation", ownerId: info.ownerId, fileId: info.fileId }, { limit: TRACE_STORE_LIMITS.pageMax }).steps) {
              add({ at: step.at, source: "trace", id: `${info.ownerId}/${info.fileId}#${step.seq}`, text: `${step.level === "info" ? "" : `[${step.level}] `}${step.kind} ${step.title}`, ...(step.detail === undefined ? {} : { detail: step.detail }) });
            }
          } catch { report.notes.push(`installation trace ${info.ownerId}/${info.fileId} unreadable`); }
        }
      }
    } finally { try { control?.close(); } catch { /* ignore */ } }
    if (report.events.length === 0) report.notes.push("nothing found for this id");
    report.events.sort((a, b) => a.at - b.at);
    return report;
  } catch (error) {
    if (error instanceof ChannelLedgerError) { report.ledger = "unavailable"; return report; }
    throw error;
  } finally { ledger.close(); }
}

export function renderChannelInspect(report: InspectReport): string {
  if (report.ledger === "absent") return "入口账本不存在（还没有钉钉私有任务）。";
  if (report.ledger === "unavailable") return "暂时无法只读打开入口账本（正忙或版本不受支持），稍后重试。";
  const lines = [`消息时间线：${report.reference}${report.correlationIds.length === 0 ? "" : `  correlation ${report.correlationIds.join(",")}`}（时间为 UTC，每行一个事件）`];
  for (const event of report.events) {
    lines.push(`${new Date(event.at).toISOString()}  ${event.source.padEnd(7)} ${event.id}  ${event.text}${event.detail === undefined ? "" : `  ${JSON.stringify(event.detail)}`}`);
  }
  for (const note of report.notes) lines.push(`注：${note}`);
  lines.push(`trace.append_failed（本进程计数）：${report.traceAppendFailed}`);
  return lines.join("\n");
}
