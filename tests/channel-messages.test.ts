import { expect, test } from "bun:test";
import {
  accountNeededText, approvalNeededText, BINDING_EXPIRED_TEXT, failureText, groupSafeStatus, questionText, rejectionText, resultText,
} from "../src/accounts/personal-tools/channel-messages.ts";

const REASONS = ["runtime_failed", "runtime_partial", "runtime_cancelled", "executor_disconnected", "executor_unavailable", "executor_run_failed",
  "personal_agent_unavailable", "personal_model_unavailable", "unanswerable_wait_waiting_approval", "bind_failed_refused", "console_restarted", "interrupted_by_restart", "park_record_failed",
  "owner_cancelled", "execution_not_configured", "personal_executor_unavailable", "personal_boundary_unverified", "unexpected_error"];
const GENERIC = failureText("zzz_unknown", "abcd1234").replace("zzz_unknown", "");

test("guard closures explain the stop without offering to reopen the same exhausted run", () => {
  for (const reason of ["no_effective_progress", "run_work_budget_exhausted", "forced_final_synthesis_missing_evidence"]) {
    const text = failureText(reason, "abcd1234");
    expect(text.replace(reason, "")).not.toBe(GENERIC);
    expect(text).not.toContain("回“继续”");
    expect(text).toContain("查看执行轨迹");
  }
  const unconfirmed = failureText("termination_goal_unconfirmed", "abcd1234");
  expect(unconfirmed).toContain("草稿");
  expect(unconfirmed).toContain("回“继续”");
  expect(unconfirmed).toContain("（termination_goal_unconfirmed）");
});

test("multi-user gate reasons have fixed honest texts ending with the code and the contact line", () => {
  for (const code of ["local_execution_enabled", "console_not_isolated", "ingress_not_isolated", "dedicated_executor_required",
    "dedicated_executor_unavailable", "dedicated_executor_unverified"]) {
    const text = rejectionText(code);
    expect(text).toContain(`（${code}）`);
    expect(text.endsWith("请联系管理员。")).toBe(true);
    expect(text).not.toContain("无法处理这条消息");
  }
});

test("every reason has a specific sentence with the code, the short id and the trace pointer", () => {
  for (const reason of REASONS) {
    const text = failureText(reason, "abcd1234");
    expect(text).toContain(`（${reason}）`);
    expect(text).toContain("任务 abcd1234，可在 Console「我的任务」查看执行轨迹。");
    expect(text).not.toContain("undefined");
    expect(text.replace(reason, "")).not.toBe(GENERIC);
    expect(text.includes("回“继续”可接着做。")).toBe(reason !== "owner_cancelled" && reason !== "execution_not_configured");
  }
  const unknown = failureText("zzz_unknown", "abcd1234");
  expect(unknown).toContain("zzz_unknown");
  expect(unknown).toContain("继续");
});

test("parked-task endings have their own honest sentences and offer no resume (the Runtime run is gone)", () => {
  for (const reason of ["question_expired", "park_scope_lost", "park_scope_revoked", "park_scope_pinned_before_upgrade", "park_continuation_lost"]) {
    const text = failureText(reason, "abcd1234");
    expect(text).toContain(`（${reason}）`);
    expect(text.replace(reason, "")).not.toBe(GENERIC);
    expect(text).not.toContain("回“继续”");
  }
  expect(failureText("question_expired", "abcd1234")).toContain("72 小时内没有收到回复");
  expect(failureText("park_scope_pinned_before_upgrade", "abcd1234")).toContain("升级前");
  expect(failureText("park_scope_pinned_before_upgrade", "abcd1234")).toContain("重新发起");
  expect(failureText("park_scope_pinned_before_upgrade", "abcd1234")).not.toContain("撤回");
  expect(failureText("interrupted_by_restart", "abcd1234")).toContain("部分步骤可能已经生效");
});

test("model refusal explains the missing answer without claiming backup or completion", () => {
  const text = failureText("model_refusal", "abcd1234");
  expect(text).toContain("模型拒绝回答，未生成有效答案");
  expect(text).toContain("备用模型配置");
  expect(text).toContain("（model_refusal）");
  expect(text).not.toContain("已切换");
});

test("rejections are fixed texts and an unknown code still shows the code", () => {
  for (const code of ["sender_not_allowed", "agent_unavailable", "agent_changed", "input_invalid", "rehearsal_mode", "service_unavailable"]) {
    expect(rejectionText(code)).not.toContain("undefined");
    expect(rejectionText(code)).not.toContain(code);
  }
  expect(rejectionText("sender_not_allowed")).toContain("管理员已关闭你的钉钉任务权限");
  expect(rejectionText("sender_not_allowed")).toContain("任务权限");
  expect(rejectionText("agent_changed")).toContain("Agent 配置刚更新，请重发");
  expect(rejectionText("weird_code")).toContain("weird_code");
});

test("group-safe and host texts never carry passed-in content", () => {
  expect(groupSafeStatus("result", "ab12")).not.toContain("undefined");
  expect(groupSafeStatus("question", "ab12")).toContain("ab12");
  expect(approvalNeededText("ab12")).toContain("ab12");
  expect(accountNeededText("ab12")).toContain("ab12");
  expect(questionText("Q?")).toContain("Q?");
  expect(resultText("R")).toBe("R");
  expect(groupSafeStatus("result", "ab12")).not.toContain("SECRET");
});

test("group safe status: the console variant points to the Console, the private variant says the full text went to the initiator", () => {
  for (const kind of ["question", "result"] as const) {
    expect(groupSafeStatus(kind, "ab12")).toContain("Console");
    expect(groupSafeStatus(kind, "ab12", "console")).toBe(groupSafeStatus(kind, "ab12"));
    expect(groupSafeStatus(kind, "ab12", "private")).toContain("私信");
    expect(groupSafeStatus(kind, "ab12", "private")).toContain("ab12");
  }
});

import { rejectionText as c7Rejection } from "../src/accounts/personal-tools/channel-messages.ts";
test("follow-up notices are fixed texts keyed by reason code", () => {
  expect(c7Rejection("task_in_progress")).toBe("上一个任务还在进行。发送“取消”可以终止它。");
  expect(c7Rejection("task_in_progress_approval")).toBe("上一个任务正在等你在 Console 确认一项操作。发送“取消”可以终止它。");
  expect(c7Rejection("task_in_progress_account")).toBe("上一个任务正在等你在 Console 连接工作账号。发送“取消”可以终止它。");
  expect(c7Rejection("nothing_to_cancel")).toBe("当前没有进行中的任务。");
  expect(c7Rejection("session_reset")).toBe("已开始新会话，之前的上下文不再使用。");
  expect(c7Rejection("reply_refused")).toContain("回复");
});

test("the binding-expired notice names the 30 minutes", () => {
  expect(BINDING_EXPIRED_TEXT).toBe("这条请求已作废：30 分钟内没有完成所需的步骤。完成后请重新 @ 我。");
});

test("execution timeout reasons state timeout explicitly and offer next steps", () => {
  for (const reason of ["personal_deadline_exceeded", "self_timed_out", "timeout"]) {
    const text = failureText(reason, "abcd1234");
    expect(text).toContain("执行超时");
    expect(text).toContain(`（${reason}）`);
    expect(text).toContain("任务 abcd1234，可在 Console「我的任务」查看执行轨迹。");
  }
});
