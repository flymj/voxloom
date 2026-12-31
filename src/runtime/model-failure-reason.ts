import { acpFailureLine } from "./acp-failure.ts";

/**
 * The one short, content-free line a failure card shows when the model connection failed.
 * Pure: reads the Runtime's `model.request.attempt.failed` / `model.error` facts (or the same facts as persisted in a trace
 * step) and prints identifiers and numbers only. Never upstream messages, hosts, URLs, headers or keys.
 */
export interface AttemptFailure {
  status?: number | undefined;
  code?: string | undefined;
  retryDecision?: string | undefined;
  providerAttempt?: number | undefined;
  hop?: string | undefined;
  name?: string | undefined;
  causeCode?: string | undefined;
  phase?: string | undefined;
  localIdleTimeout?: boolean | undefined;
  elapsedMs?: number | undefined;
  firstTokenMs?: number | undefined;
  bytes?: number | undefined;
  upstreamType?: string | undefined;
}

const SAFE = /^[A-Za-z0-9_.:-]{1,64}$/u;
const safe = (value: unknown): string | undefined => typeof value === "string" && SAFE.test(value) ? value : undefined;
const num = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const rec = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Event kinds after which earlier failures no longer explain a later failure (the model worked again). */
const RESET_KINDS = new Set(["run.started", "model.request.attempt.completed", "model.usage", "model.stop"]);
const FAILURE_KINDS = new Set(["model.request.attempt.failed", "model.error"]);

/** Reads the allowlisted fields of one event's data (raw Runtime data or a trace step detail: same shape). */
export function attemptFailureFromData(data: unknown): AttemptFailure {
  const d = rec(data), cause = rec(d.transport_cause), timing = rec(d.stream_timing), upstream = rec(d.upstream_error);
  return {
    status: num(d.status) ?? num(d.status_code), code: safe(d.code), retryDecision: safe(d.retry_decision), providerAttempt: num(d.provider_attempt),
    hop: safe(cause.hop), name: safe(cause.name), causeCode: safe(cause.code),
    phase: safe(cause.phase),
    localIdleTimeout: cause.local_idle_timeout === true ? true : undefined,
    elapsedMs: num(cause.elapsed_ms) ?? num(timing.elapsed_ms), firstTokenMs: num(timing.first_token_ms), bytes: num(cause.bytes) ?? num(timing.bytes),
    upstreamType: safe(upstream.type),
  };
}

/** Follows a run's events in order and keeps the failures since the model last worked. */
export class ModelFailureTracker {
  #attempts: AttemptFailure[] = [];
  observe(type: string, data: unknown): void {
    if (RESET_KINDS.has(type)) { this.#attempts = []; return; }
    if (type === "model.retry" && rec(data).scene === "provider_output_discarded") {
      this.#attempts.push({ retryDecision: "retry" });
      return;
    }
    if (FAILURE_KINDS.has(type)) this.#attempts.push({ ...attemptFailureFromData(data), ...(type === "model.error" ? { code: safe(rec(data).code) ?? "model_error" } : {}) });
  }
  get attempts(): readonly AttemptFailure[] { return this.#attempts; }
  line(): string | null { return modelFailureReasonLine(this.#attempts); }
}

const HOPS: Record<string, string> = { "llm-proxy": "本地代理", "executor-relay": "执行服务中继", runtime: "运行时", voxloom: "本地代理" };

export function modelFailureReasonLine(attempts: readonly AttemptFailure[]): string | null {
  if (attempts.length === 0) return null;
  // `model.error` repeats the final attempt: count each retry the Runtime actually took.
  const decided = attempts.some(a => a.retryDecision !== undefined);
  const retries = decided ? attempts.filter(a => a.retryDecision === "retry").length : Math.max(0, attempts.filter(a => a.code !== "model_error").length - 1);
  const retrySummary = retries === 0 ? "未重试" : `已重试 ${retries} 次`;
  const tail = `（${retrySummary}）`;
  const last = attempts[attempts.length - 1]!;
  const hop = last.hop === undefined ? "" : HOPS[last.hop] ?? "";
  if (last.localIdleTimeout === true) return `模型连接中断：${hop === "" ? "本地" : hop}空闲超时${tail}`;
  const upstreamType = last.upstreamType !== "upstream_error" ? last.upstreamType : undefined;
  if (last.status !== undefined && last.status > 0) return `模型服务返回 HTTP ${Math.trunc(last.status)}${upstreamType === undefined ? tail : `（${upstreamType}；${retrySummary}）`}`;
  if (upstreamType !== undefined) return `模型服务返回错误：${upstreamType}${tail}`;
  const what = last.causeCode ?? last.name;
  if (what === undefined) {
    if (last.code !== undefined && last.code !== "model_error") return `模型调用失败：${last.code}${tail}`;
    return null;
  }
  const at = last.elapsedMs === undefined ? "" : ` @${(last.elapsedMs / 1000).toFixed(1)}s`;
  const tokens = last.firstTokenMs === undefined ? "0 token" : "已有部分输出";
  if (last.phase === "headers") return `等待模型响应超时：${hop === "" ? "" : `${hop} `}${what}${at}，${tokens}${tail}`;
  return `模型流中断：${hop === "" ? "" : `${hop} `}${what}${at}，${tokens}${tail}`;
}

const EXECUTOR_FAILURE_LABELS: Readonly<Record<string, string>> = {
  "executor.runtime_unavailable": "执行服务内的 Runtime 未能启动",
  "executor.skill_fetch_failed": "执行服务未能取得本次运行的 Skill",
  "executor.input_rejected": "执行服务拒绝了运行输入",
  "executor.run.rejected": "运行在执行服务内异常结束",
  "executor.run.start_failed": "Runtime 未能在时限内开始运行",
  "executor.run.deadline_exceeded": "运行超出时限被执行服务终止",
};

const KNOWN_ERROR_CODE_RE = /\b(SQLITE_[A-Z0-9_]{2,32}|EACCES|EPERM|ENOENT|ENOSPC|EROFS|EINVAL|EOPNOTSUPP|ENOTSUP|EMFILE|ENFILE|EIO|EAGAIN|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTDIR|EISDIR|ENAMETOOLONG|EXDEV|ESTALE|ENOTFOUND|EAI_AGAIN|workspace_binding_invalid|workspace_binding_conflict|dws_gate_refused|plugin_command_refused|model_token_unavailable|personal_model_unavailable|session_conflict|link_closed|runtime_unavailable|acp_model_unavailable|acp_spawn_failed|acp_process_exited|acp_rpc_timeout|acp_stdin_error|acp_session_missing_id|acp_refused)\b/u;

export function executorErrorCode(error: unknown): string | undefined {
  const { code, message } = rec(error);
  for (const value of [code, message, error]) {
    if (typeof value !== "string") continue;
    if (value === "model_config" || value === "model_not_authorized" || value === "model_not_configured") return value;
    if (value.includes("model_id is not authorized for coding")) return "model_not_authorized";
    if (/\bworkspace_busy\b/u.test(value)) return "workspace_busy";
    const match = KNOWN_ERROR_CODE_RE.exec(value);
    if (match) return match[1];
  }
  return undefined;
}

/**
 * Extracts a short, content-free failure summary from persisted `executor.*` trace steps when a run failed
 * inside the executor before producing model failure events. Never emits raw paths, URLs, credentials or messages.
 */
export function executorFailureReasonLine(
  steps: ReadonlyArray<{ kind: string; detail?: unknown }>,
): string | null {
  // An ACP CLI that failed has said why in its own `run.failed`; a rejected start is noted after it and knows less.
  const ended = steps.findLast(step => step.kind === "run.failed" || step.kind === "run.started");
  const acpLine = ended?.kind === "run.failed" ? acpFailureLine(ended.detail) : null;
  if (acpLine !== null) return acpLine;
  let failed = false;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index]!;
    if (step.kind === "run.error" && rec(step.detail).code === "executor_run_failed") failed = true;
    if (failed && step.kind === "executor.run.accepted") return "执行服务已接收任务，未返回具体失败原因";
    const rawError = rec(step.detail).error;
    if (step.kind === "executor.workspace_busy" ||
        (step.kind === "executor.input_rejected" && typeof rawError === "string" && /\bworkspace_busy\b/u.test(rawError))) {
      return "工作区正被另一个运行占用（workspace_busy）";
    }
    const label = EXECUTOR_FAILURE_LABELS[step.kind];
    if (label === undefined) continue;
    const matched = executorErrorCode(rawError);
    if (matched === "model_not_authorized") return "执行器不允许当前模型用于编程会话，请检查 Agent 选择的模型及执行器可用模型列表（model_not_authorized）";
    return matched === undefined ? label : `${label}（${matched}）`;
  }
  return null;
}
