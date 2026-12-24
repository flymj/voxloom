import { expect, test } from "bun:test";
import { AcpRpcError, acpFailureLine, classifyAcpFailure } from "../src/runtime/acp-failure.ts";
import { executorFailureReasonLine } from "../src/runtime/model-failure-reason.ts";

// The Aerie messages are what `aerie acp` 0.5.37 really answered.
test.each([
  ["Internal error: No usable model is configured; run `aerie config provider` and `aerie config model`", "acp_model_not_configured", false],
  ["Internal error: Provider rejected the model protocol probe (HTTP 401: bad key)", "acp_model_auth", false],
  ["Internal error: Provider rate limited the model protocol probe", "acp_model_rate_limited", true],
  ["Internal error: Provider wire protocol unresolved (openai:status=500,code=server_error,param=; openai-responses:status=500)", "acp_model_unreachable", true],
  ["Internal error: Provider returned HTTP 404", "acp_model_rejected", false],
  ["Internal error: Runtime Run ended with status partial", "acp_run_incomplete", false],
  ["Internal error: Run is waiting for a workspace (status waiting_workspace), which this ACP bridge cannot provide.", "acp_waiting_for_person", false],
  ["Internal error: Machine executor is starting or draining; retry after it settles (no replacement was started)", "acp_agent_busy", true],
  ["Authentication required", "acp_login_required", false],
  ["Internal error: model_empty_turn", "acp_failed", false],
  ["something nobody has seen before", "acp_failed", false],
])("%s", (message, code, transient) => {
  expect(classifyAcpFailure(new AcpRpcError(message, -32603))).toMatchObject({ code, transient });
});

test("a CLI that died is explained by its stderr only for known setup problems", () => {
  const exited = new Error("acp_process_exited:5");
  expect(classifyAcpFailure(exited, "aerie: Machine executor is starting or draining; retry after it settles")).toMatchObject({ code: "acp_agent_busy", transient: true });
  expect(classifyAcpFailure(exited, "Error: not logged in")).toMatchObject({ code: "acp_login_required", transient: false });
  expect(classifyAcpFailure(exited, "GET /x HTTP 401")).toMatchObject({ code: "acp_process_exited", transient: true });
  expect(classifyAcpFailure(new Error("acp_spawn_failed:spawn ENOENT"))).toMatchObject({ code: "acp_spawn_failed", transient: false });
  expect(classifyAcpFailure(new Error("acp_rpc_timeout:initialize"))).toMatchObject({ code: "acp_rpc_timeout", transient: false });
  // -32000 alone is any server error, not a login problem.
  expect(classifyAcpFailure(new AcpRpcError("session_closed", -32000)).code).toBe("acp_failed");
});

test("the line carries facts and never the CLI's own words", () => {
  expect(acpFailureLine({ code: "acp_model_auth", agent: "Aerie", http_status: 401, message: "key sk-secret at /home/me" }))
    .toBe("Aerie 使用的模型服务拒绝了认证（HTTP 401）");
  expect(acpFailureLine({ code: "acp_failed", agent: "Aerie", identifier: "model_empty_turn", retried: true }))
    .toBe("Aerie 报告了错误，原文见执行轨迹（model_empty_turn；已自动重试 1 次）");
  expect(acpFailureLine({ code: "acp_failed", agent: "/home/me", identifier: "sk secret", http_status: "401" })).toBe("报告了错误，原文见执行轨迹");
  expect(acpFailureLine({ code: "model_error" })).toBeNull();
  expect(acpFailureLine(null)).toBeNull();
});

test("the CLI's reason wins over the rejected start noted after it, and an earlier round's does not", () => {
  const failed = { kind: "run.failed", detail: { code: "acp_model_not_configured", agent: "Aerie" } };
  const rejected = { kind: "executor.run.rejected", detail: {} };
  expect(executorFailureReasonLine([failed, rejected])).toBe("Aerie 没有可用的模型，需要在运行它的电脑上配置");
  expect(executorFailureReasonLine([failed, { kind: "run.started" }, rejected])).toBe("运行在执行服务内异常结束");
});
