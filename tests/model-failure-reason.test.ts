import { expect, test } from "bun:test";
import { attemptFailureFromData, executorFailureReasonLine, ModelFailureTracker, modelFailureReasonLine, type AttemptFailure } from "../src/runtime/model-failure-reason.ts";

const a = (data: Record<string, unknown>): AttemptFailure => attemptFailureFromData(data);

test("local idle timeout", () => {
  const retry = { status: 0, retry_decision: "retry", transport_cause: { hop: "llm-proxy", name: "Error", code: "ECONNRESET", local_idle_timeout: true, elapsed_ms: 12000 } };
  expect(modelFailureReasonLine([a(retry), a(retry), a({ ...retry, retry_decision: "exhausted" })])).toBe("模型连接中断：本地代理空闲超时（已重试 2 次）");
});

test("transport reset names the hop, the code, the time and whether a token arrived", () => {
  const base = { status: 0, transport_cause: { hop: "llm-proxy", name: "Error", code: "ECONNRESET", elapsed_ms: 12040 }, stream_timing: { elapsed_ms: 12040, bytes: 676 } };
  expect(modelFailureReasonLine([a({ ...base, retry_decision: "retry" }), a({ ...base, retry_decision: "retry" }), a({ ...base, retry_decision: "exhausted" })]))
    .toBe("模型流中断：本地代理 ECONNRESET @12.0s，0 token（已重试 2 次）");
  expect(modelFailureReasonLine([a({ ...base, transport_cause: { ...base.transport_cause, hop: "executor-relay" }, retry_decision: "fail_fast" })])).toContain("模型流中断：执行服务中继 ECONNRESET");
  expect(modelFailureReasonLine([a({ ...base, transport_cause: { ...base.transport_cause, hop: "runtime" }, stream_timing: { first_token_ms: 900 }, retry_decision: "fail_fast" })]))
    .toBe("模型流中断：运行时 ECONNRESET @12.0s，已有部分输出（未重试）");
});

test("provider error and HTTP status", () => {
  expect(modelFailureReasonLine([a({ status: 0, retry_decision: "retry", upstream_error: { type: "overloaded_error", message: "Overloaded" } }), a({ status: 0, retry_decision: "exhausted", upstream_error: { type: "overloaded_error", message: "Overloaded" } })]))
    .toBe("模型服务返回错误：overloaded_error（已重试 1 次）");
  expect(modelFailureReasonLine([a({ status: 529, retry_decision: "exhausted" })])).toBe("模型服务返回 HTTP 529（未重试）");
});

test("HTTP status remains visible alongside a provider error type", () => {
  expect(modelFailureReasonLine([a({ status: 413, retry_decision: "fail_fast", upstream_error: { type: "invalid_request_error", message: "request rejected" } })]))
    .toBe("模型服务返回 HTTP 413（invalid_request_error；未重试）");
  expect(modelFailureReasonLine([a({ status: 429, retry_decision: "retry" }), a({ status: 429, retry_decision: "exhausted", upstream_error: { type: "rate_limit_error" } })]))
    .toBe("模型服务返回 HTTP 429（rate_limit_error；已重试 1 次）");
  expect(modelFailureReasonLine([a({ status: 503, upstream_error: { type: "overloaded_error" } })]))
    .toBe("模型服务返回 HTTP 503（overloaded_error；未重试）");
});

test("HTTP details still omit unsafe fields and the synthetic provider marker", () => {
  const evil = "sk-ant-SECRET https://h/p?key=1 \n stack at x";
  expect(modelFailureReasonLine([a({ status: 413, upstream_error: { type: evil, message: evil }, host: evil, headers: { authorization: evil } })]))
    .toBe("模型服务返回 HTTP 413（未重试）");
  expect(modelFailureReasonLine([a({ status: 502, upstream_error: { type: "upstream_error", message: evil } })]))
    .toBe("模型服务返回 HTTP 502（未重试）");
});

test("nothing known yields no line; the synthetic marker is not a provider error", () => {
  expect(modelFailureReasonLine([])).toBeNull();
  expect(modelFailureReasonLine([a({ status: 0, upstream_error: { type: "upstream_error", message: "x" } })])).toBeNull();
});

test("only identifiers and numbers reach the line", () => {
  const evil = "sk-ant-SECRET https://h/p?key=1 \n stack at x";
  const line = modelFailureReasonLine([a({ status: 0, upstream_error: { type: evil, message: evil }, transport_cause: { hop: evil, name: evil, code: evil, elapsed_ms: 1000 } }),
    a({ status: 0, transport_cause: { hop: "llm-proxy", name: evil, code: "ECONNRESET", elapsed_ms: 1000 }, upstream_error: { type: "api_error", message: evil } })]);
  expect(line).toBe("模型服务返回错误：api_error（已重试 1 次）");
  expect(JSON.stringify(line)).not.toMatch(/sk-ant|https|key=|stack/);
});

test("the tracker forgets failures once the model worked again", () => {
  const t = new ModelFailureTracker();
  t.observe("model.request.attempt.failed", { status: 529, retry_decision: "retry" });
  t.observe("model.usage", {});
  expect(t.line()).toBeNull();
  t.observe("model.request.attempt.failed", { status: 502, retry_decision: "retry" });
  t.observe("model.error", { code: "provider_http_error", status: 502, retry_decision: "exhausted" });
  expect(t.line()).toBe("模型服务返回 HTTP 502（已重试 1 次）");
});

test("discarded-response harness retries are counted without double-counting gateway failures", () => {
  const t = new ModelFailureTracker();
  const failure = { code: "provider_error", retry_decision: "fail_fast", upstream_error: { type: "internal_server_error" } };
  t.observe("model.request.attempt.failed", failure);
  t.observe("model.error", failure);
  t.observe("model.retry", { code: "provider_error", scene: "provider_output_discarded", attempt: 1 });
  t.observe("model.request.attempt.failed", failure);
  t.observe("model.error", failure);
  expect(t.line()).toBe("模型服务返回错误：internal_server_error（已重试 1 次）");
  t.observe("model.request.attempt.completed", {});
  expect(t.line()).toBeNull();
});

test("model.error with a specific code produces a fallback line when status and transport cause are absent", () => {
  const t = new ModelFailureTracker();
  t.observe("model.error", { code: "provider_timeout" });
  expect(t.line()).toBe("模型调用失败：provider_timeout（未重试）");
});

test("headers timeout phase renders waiting-for-response copy distinct from mid-stream interruption", () => {
  const base = { status: 0, transport_cause: { hop: "runtime", name: "TimeoutError", phase: "headers", elapsed_ms: 30000 } };
  expect(modelFailureReasonLine([a({ ...base, retry_decision: "retry" }), a({ ...base, retry_decision: "retry" }), a({ ...base, retry_decision: "exhausted" })]))
    .toBe("等待模型响应超时：运行时 TimeoutError @30.0s，0 token（已重试 2 次）");
});

test("workspace contention survives the generic input rejection in the trace", () => {
  const busy = { kind: "executor.workspace_busy", detail: { reason: "workspace_busy" } };
  const expected = "工作区正被另一个运行占用（workspace_busy）";
  expect(executorFailureReasonLine([busy])).toBe(expected);
  expect(executorFailureReasonLine([busy, { kind: "executor.input_rejected", detail: { error: "workspace_busy" } }])).toBe(expected);
});

test("executorFailureReasonLine extracts safe static label and allowlisted error code only", () => {
  expect(executorFailureReasonLine([
    { kind: "executor.run.accepted" },
    { kind: "executor.input_rejected", detail: { error: "Error: workspace_binding_invalid at /mnt/nas/secret/path" } },
  ])).toBe("执行服务拒绝了运行输入（workspace_binding_invalid）");
  expect(executorFailureReasonLine([
    { kind: "executor.runtime_unavailable", detail: { error: "SQLiteError: SQLITE_IOERR_SHMOPEN /secret/db.sqlite sk-ant-SECRET" } },
  ])).toBe("执行服务内的 Runtime 未能启动（SQLITE_IOERR_SHMOPEN）");
  expect(executorFailureReasonLine([
    { kind: "executor.run.start_failed", detail: { error: "https://internal.host/secret?key=123" } },
  ])).toBe("Runtime 未能在时限内开始运行");
  expect(executorFailureReasonLine([{ kind: "executor.run.accepted" }])).toBeNull();
});

test("failed dispatch retains the last confirmed phase only when failure is confirmed", () => {
  expect(executorFailureReasonLine([{ kind: "executor.run.accepted" }, { kind: "run.error", detail: { code: "executor_run_failed" } }])).toBe("执行服务已接收任务，未返回具体失败原因");
});

test("runtime startup retains only known error codes from structured errors", () => {
  for (const error of ["model_not_authorized", "RuntimeHostError: runtime.coding.create_session failed (invalid_request): model_id is not authorized for coding"]) {
    expect(executorFailureReasonLine([{ kind: "executor.run.rejected", detail: { error } }])).toBe("执行器不允许当前模型用于编程会话，请检查 Agent 选择的模型及执行器可用模型列表（model_not_authorized）");
  }
  const error = Object.assign(new Error("open /secret/path"), { code: "EACCES" });
  expect(executorFailureReasonLine([{ kind: "executor.runtime_unavailable", detail: { error } }])).toBe("执行服务内的 Runtime 未能启动（EACCES）");
  expect(executorFailureReasonLine([{ kind: "executor.runtime_unavailable", detail: { error: "model_config" } }])).toBe("执行服务内的 Runtime 未能启动（model_config）");
  expect(executorFailureReasonLine([{ kind: "executor.run.rejected", detail: { error: "Error: acp_rpc_timeout:session/new" } }])).toBe("运行在执行服务内异常结束（acp_rpc_timeout）");
  expect(executorFailureReasonLine([{ kind: "executor.run.rejected", detail: { error: "Error: acp_process_exited:1" } }])).toBe("运行在执行服务内异常结束（acp_process_exited）");
  expect(executorFailureReasonLine([{ kind: "executor.run.rejected", detail: { error: "Error: acp_stdin_error:EPIPE" } }])).toBe("运行在执行服务内异常结束（acp_stdin_error）");
});
