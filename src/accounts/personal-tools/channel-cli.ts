/**
 * `voxloom personal intake` and `voxloom personal channel-users`: the operator's view of DingTalk private tasks.
 *
 * `intake` is read-only (it opens the ledger read-only, creates nothing) and never prints message text, subject ids, corp
 * ids, client ids or conversation ids: only the sender's subject KIND. `channel-users` edits the single-user-phase gate
 * (`channelTaskUsers` in settings.json).
 */
import { ChannelLedgerError, ChannelTaskLedger } from "./channel-ledger.ts";
import { readSettings, writeSettings } from "../../config/settings.ts";
import type { VoxLoomPaths } from "../../config/paths.ts";
import { Registry } from '../../storage/registry.ts';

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

export function runChannelUsers(input: { paths: VoxLoomPaths; action: "list" | "add" | "remove"; user?: string | undefined }): { users: string[] } {
  const current = readSettings(input.paths).channelTaskUsers;
  const snapshot = Registry.openReadOnly(input.paths.registryDb);
  let registered = false;
  let effective = [...current];
  try {
    if (snapshot !== null) {
      const accounts = snapshot.accounts();
      registered = input.user !== undefined && accounts.getUser(input.user.toLowerCase()) !== null;
      effective = [...new Set([...current.filter(id => accounts.channelTaskPermission(id) !== false),
        ...accounts.listUsers().filter(user => accounts.channelTaskPermission(user.userId) === true).map(user => user.userId)])];
    }
  } finally { snapshot?.close(); }
  if (input.action === "list") return { users: effective };
  if (input.user === undefined) throw new Error(`--user is required for ${input.action}`);
  const user = input.user.toLowerCase();
  if (!UUID.test(user)) throw new Error("--user must be a UUID (the VoxLoom account id)");
  if (registered) {
    const registry = Registry.open(input.paths.registryDb);
    try { registry.accounts().setChannelTaskPermission(user, input.action === 'add'); }
    finally { registry.close(); }
    return { users: input.action === 'add' ? [...new Set([...effective, user])] : effective.filter(id => id !== user) };
  }
  const next = input.action === "add" ? (current.includes(user) ? [...current] : [...current, user]) : current.filter((id) => id !== user);
  if (next.length === current.length && next.every((id, i) => id === current[i])) return { users: next };
  return { users: [...writeSettings(input.paths, { channelTaskUsers: next }).channelTaskUsers] };
}

export function renderChannelUsers(report: { users: string[] }): string {
  if (report.users.length === 0) return "钉钉私有任务名单为空：私有任务入口关闭（单用户阶段的准入名单）。用 voxloom personal channel-users add --user UUID 添加。";
  return ["钉钉私有任务准入名单（单用户阶段的闸门）：", ...report.users.map((id) => `  ${id}`)].join("\n");
}
