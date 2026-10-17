/**
 * `voxloom personal trace`: read-only access to the local step-trace files (see trace-store.ts). It opens nothing but
 * the trace directory, creates nothing, and works while the console is running.
 */
import { PersonalTraceStore, TRACE_STORE_LIMITS, type TraceFileInfo } from "./trace-store.ts";
import type { TraceStep } from "./run-trace.ts";

export interface TraceListReport { kind: "list"; traces: TraceFileInfo[] }
export interface TraceReadReport {
  kind: "trace"; taskId: string; userId: string; path: string;
  steps: TraceStep[]; total: number; nextAfter: number; hasMore: boolean;
}
export type TraceReport = TraceListReport | TraceReadReport;

/** Lists trace files (newest first), or reads one task's steps. `userId` is only needed to disambiguate or narrow. */
export function runPersonalTrace(input: {
  root: string; taskId?: string | undefined; userId?: string | undefined;
  after?: number | undefined; limit?: number | undefined; errorsOnly?: boolean | undefined;
}): TraceReport {
  const store = new PersonalTraceStore(input.root, { readonly: true });
  if (input.taskId === undefined) return { kind: "list", traces: store.list(input.userId).slice(0, input.limit ?? 50) };
  const file = store.list(input.userId).find(item => item.taskId === input.taskId);
  if (file === undefined) throw new Error("no trace recorded for this task");
  const page = store.read(file.userId, file.taskId, { after: input.after ?? 0, limit: input.limit ?? TRACE_STORE_LIMITS.pageMax });
  const steps = input.errorsOnly === true ? page.steps.filter(step => step.level !== "info") : page.steps;
  return { kind: "trace", taskId: file.taskId, userId: file.userId, path: file.path, steps, total: page.total, nextAfter: page.nextAfter, hasMore: page.hasMore };
}

const clock = (at: number): string => new Date(at).toISOString().slice(11, 23);
const mark: Record<TraceStep["level"], string> = { info: " ", warn: "!", error: "✗" };

export function renderPersonalTrace(report: TraceReport): string {
  if (report.kind === "list") {
    if (report.traces.length === 0) return "没有已记录的任务轨迹。";
    return ["最近的任务轨迹（新的在前）：", ...report.traces.map(item =>
      `${new Date(item.updatedAt).toISOString()}  task ${item.taskId}  user ${item.userId}  ${item.bytes} bytes\n    ${item.path}`)].join("\n");
  }
  const lines = [`任务 ${report.taskId} 的执行轨迹（共 ${report.total} 步，时间为 UTC）`, `文件：${report.path}`, ""];
  for (const step of report.steps) {
    lines.push(`${String(step.seq).padStart(4)} ${clock(step.at)} ${mark[step.level]} ${step.origin.padEnd(8)} ${step.kind.padEnd(28)} ${step.title}`);
    if (step.detail !== undefined) lines.push(`       ${JSON.stringify(step.detail)}`);
  }
  if (report.hasMore) lines.push("", `还有更多步骤：加上 --after ${report.nextAfter} 继续读取。`);
  return lines.join("\n");
}

// ---- by correlation id ----
import { ChannelTaskLedger } from "../accounts/personal-tools/channel-ledger.ts";
import { PersonalControlStore } from "../accounts/personal-tools/control-store.ts";
import { counterTotal } from "../telemetry/process-counters.ts";

export interface CorrelationTraceFile {
  layout: "personal" | "installation"; ownerId: string; fileId: string; path: string; steps: TraceStep[]; total: number;
}
export interface CorrelationTraceReport {
  kind: "correlation"; correlationId: string; files: CorrelationTraceFile[];
  /** `trace.append_failed` events counted by this process (read-only; a CLI run sees only its own, the daemons log theirs). */
  traceAppendFailed: number;
}

/** Every trace file of one inbound message: its task(s) in the personal layout and its group-run file in the installation layout. */
export function runPersonalTraceByCorrelation(input: { root: string; correlationId: string; errorsOnly?: boolean | undefined }): CorrelationTraceReport {
  const store = new PersonalTraceStore(input.root, { readonly: true });
  const tasks = new Map<string, string>(); // requestId -> userId
  try {
    const ledger = ChannelTaskLedger.openReadOnly(input.root);
    if (ledger !== null) {
      try { for (const intake of ledger.findIntakesByReference(input.correlationId)) if (intake.userId !== null && intake.requestId !== null) tasks.set(intake.requestId, intake.userId); }
      finally { ledger.close(); }
    }
  } catch { /* no ledger, or busy: fall through to the other sources */ }
  try {
    const control = PersonalControlStore.openReadOnly(input.root);
    try { for (const task of control.inspectTasks({ correlationId: input.correlationId })) tasks.set(task.requestId, task.userId); }
    finally { control.close(); }
  } catch { /* control store busy or not readable read-only: the ledger already named the channel tasks */ }
  const files: CorrelationTraceFile[] = [];
  const keep = (steps: TraceStep[]) => input.errorsOnly === true ? steps.filter(step => step.level !== "info") : steps;
  for (const [requestId, userId] of tasks) {
    try {
      const page = store.readFrom({ ownerKind: "user", ownerId: userId, fileId: requestId }, { limit: TRACE_STORE_LIMITS.pageMax });
      if (page.total > 0) files.push({ layout: "personal", ownerId: userId, fileId: requestId, path: store.ownerFile({ ownerKind: "user", ownerId: userId, fileId: requestId }), steps: keep(page.steps), total: page.total });
    } catch { /* unreadable file: skipped, never repaired */ }
  }
  try {
    for (const info of store.listOwners("installation").filter(item => item.fileId === input.correlationId)) {
      const page = store.readFrom({ ownerKind: "installation", ownerId: info.ownerId, fileId: info.fileId }, { limit: TRACE_STORE_LIMITS.pageMax });
      files.push({ layout: "installation", ownerId: info.ownerId, fileId: info.fileId, path: info.path, steps: keep(page.steps), total: page.total });
    }
  } catch { /* none */ }
  return { kind: "correlation", correlationId: input.correlationId, files, traceAppendFailed: counterTotal("trace.append_failed") };
}

export function renderCorrelationTrace(report: CorrelationTraceReport): string {
  const lines = [`消息 ${report.correlationId} 的轨迹（时间为 UTC）`];
  if (report.files.length === 0) lines.push("没有找到这个 correlation id 对应的轨迹文件。");
  for (const file of report.files) {
    lines.push("", `${file.layout === "personal" ? "个人任务" : "群运行/投递"} ${file.fileId}  owner ${file.ownerId}  共 ${file.total} 步`, `文件：${file.path}`);
    for (const step of file.steps) {
      lines.push(`${String(step.seq).padStart(4)} ${clock(step.at)} ${mark[step.level]} ${step.origin.padEnd(8)} ${step.kind.padEnd(28)} ${step.title}`);
      if (step.detail !== undefined) lines.push(`       ${JSON.stringify(step.detail)}`);
    }
  }
  lines.push("", `trace.append_failed（本进程计数）：${report.traceAppendFailed}`);
  return lines.join("\n");
}
