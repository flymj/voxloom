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
