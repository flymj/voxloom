import { expect, test } from "bun:test";
import {
  accountNeededText, approvalNeededText, BINDING_EXPIRED_TEXT, PENDING_BINDING_TEXT, failureText, groupSafeStatus, questionText, rejectionText, resultText,
} from "../src/accounts/personal-tools/channel-messages.ts";

const REASONS = ["runtime_failed", "runtime_partial", "runtime_cancelled", "executor_disconnected", "executor_unavailable", "executor_run_failed",
  "personal_agent_unavailable", "personal_model_unavailable", "unanswerable_wait_waiting_approval", "bind_failed_refused", "console_restarted",
  "owner_cancelled", "execution_not_configured", "personal_executor_unavailable", "personal_boundary_unverified", "unexpected_error"];
const GENERIC = failureText("zzz_unknown", "abcd1234").replace("zzz_unknown", "");

test("multi-user gate reasons have fixed honest texts ending with the code and the contact line", () => {
  for (const code of ["local_execution_enabled", "console_not_isolated", "ingress_not_isolated", "dedicated_executor_required",
    "dedicated_executor_unavailable", "dedicated_executor_unverified", "task_mode_not_approved"]) {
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

test("rejections are fixed texts and an unknown code still shows the code", () => {
  for (const code of ["sender_unbound", "sender_not_allowed", "agent_unavailable", "agent_changed", "input_invalid", "rehearsal_mode", "service_unavailable"]) {
    expect(rejectionText(code)).not.toContain("undefined");
    expect(rejectionText(code)).not.toContain(code);
  }
  expect(rejectionText("sender_unbound")).toContain("绑定 vlb_");
  expect(rejectionText("sender_not_allowed")).toContain("你的身份已绑定");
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

test("parked-intake notices name the 15 minutes and only Console labels that exist", () => {
  expect(PENDING_BINDING_TEXT).toContain("15 分钟");
  expect(PENDING_BINDING_TEXT).toContain("自动继续");
  expect(BINDING_EXPIRED_TEXT).toContain("15 分钟");
  expect(BINDING_EXPIRED_TEXT).toContain("重新发送");
  expect(PENDING_BINDING_TEXT).not.toContain("「设置」");
  for (const label of ["我的账号", "钉钉身份绑定", "生成绑定码"]) {
    expect(PENDING_BINDING_TEXT).toContain(`「${label}」`);
    expect(Bun.spawnSync(["grep", "-rlF", `"${label}"`, "src/admin/console/client"]).stdout.toString().trim()).not.toBe("");
  }
});
