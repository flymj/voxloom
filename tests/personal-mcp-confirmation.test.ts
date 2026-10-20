import { expect, test } from "bun:test";

import { mcpConfirmationGroupSafeText, mcpConfirmationText } from "../src/accounts/personal-tools/channel-messages.ts";
import { McpApprovalError, McpApprovals, newMcpConfirmationCode, normalizeMcpConfirmationCode, parseMcpConfirmationReply } from "../src/accounts/personal-tools/mcp-approvals.ts";

const input = { userId: "u1", requestId: "r1", agentName: "flymj-runner", serverId: "quotes", tool: "submit_order", argsSummary: '{"symbol":"AAPL"}' };

test("an approval carries a 6-character uppercase alphanumeric code and the exact DingTalk text", () => {
  const approvals = new McpApprovals();
  const { view } = approvals.create(input);
  expect(view).toMatchObject({ kind: "mcp_tool", serverId: "quotes", tool: "submit_order", state: "pending", agentName: "flymj-runner" });
  expect(view.code).toMatch(/^[A-Z0-9]{6}$/u);
  expect(newMcpConfirmationCode()).toMatch(/^[A-Z0-9]{6}$/u);
  const text = mcpConfirmationText({ ...input, code: view.code, minutes: 4 });
  expect(text).toBe(`flymj-runner 请求执行 quotes 的 submit_order（写操作）：{"symbol":"AAPL"}。回复「确认 ${view.code}」执行，回复「取消 ${view.code}」拒绝，4 分钟内有效。`);
  expect(mcpConfirmationGroupSafeText("abcd1234")).not.toContain(view.code);
});

test("reply grammar: 确认/取消 plus code; robot-push replies and a bare cancel do not match", () => {
  expect(parseMcpConfirmationReply("确认 ab12cd")).toEqual({ decision: "approve", code: "AB12CD" });
  expect(parseMcpConfirmationReply("取消 AB12CD。")).toEqual({ decision: "reject", code: "AB12CD" });
  for (const text of ["取消", "确认推送 AB12CD", "确认AB12CD", "确认 AB12C", "好的确认 AB12CD", "确认 AB12CD 吧"]) expect(parseMcpConfirmationReply(text)).toBeNull();
  expect(normalizeMcpConfirmationCode(" ab12cd ")).toBe("AB12CD");
});

test("approve by code settles approved; only the requester and task can decide", async () => {
  const approvals = new McpApprovals();
  const { view, settled } = approvals.create(input);
  expect(approvals.hasPending("r1")).toBe(true);
  expect(approvals.decideByCode("other-user", "r1", view.code, "approve")).toBeNull();
  expect(approvals.decideByCode("u1", "other-task", view.code, "approve")).toBeNull();
  expect(approvals.decideByCode("u1", "r1", "WRONG1", "approve")).toBeNull();
  expect(approvals.decideByCode("u1", "r1", view.code.toLowerCase(), "approve")?.state).toBe("approved");
  expect(await settled).toBe("approved");
  expect(approvals.hasPending("r1")).toBe(false);
  expect(approvals.decideByCode("u1", "r1", view.code, "approve")).toBeNull();
});

test("reject by code and the CAS route both settle rejected", async () => {
  const approvals = new McpApprovals();
  const first = approvals.create(input);
  approvals.decideByCode("u1", "r1", first.view.code, "reject");
  expect(await first.settled).toBe("rejected");
  const second = approvals.create(input);
  expect(() => approvals.decide("u1", "r1", second.view.approvalId, 99, "approve")).toThrow(McpApprovalError);
  expect(() => approvals.decide("u2", "r1", second.view.approvalId, 1, "approve")).toThrow(McpApprovalError);
  approvals.decide("u1", "r1", second.view.approvalId, 1, "reject");
  expect(await second.settled).toBe("rejected");
});

test("an unanswered approval expires, later decisions conflict, and a task end or abandon expires it", async () => {
  const approvals = new McpApprovals({ ttlMs: 40 });
  const { view, settled } = approvals.create(input);
  expect(await settled).toBe("expired");
  expect(approvals.list("u1", "r1")[0]!.state).toBe("expired");
  expect(approvals.decideByCode("u1", "r1", view.code, "approve")).toBeNull();
  const long = new McpApprovals();
  const a = long.create(input);
  long.expireTask("r1");
  expect(await a.settled).toBe("expired");
  const b = long.create(input);
  long.abandon(b.view.approvalId);
  expect(await b.settled).toBe("expired");
});

test("a high-risk approval carries level and reason; the text is marked, names the reason and has no approve-all wording", () => {
  const approvals = new McpApprovals();
  const plain = approvals.create(input).view;
  expect(plain.level).toBe("write");
  expect(plain.reason).toBeUndefined();
  const { view } = approvals.create({ ...input, level: "high", reason: "destructive" });
  expect(view).toMatchObject({ level: "high", reason: "destructive", state: "pending" });
  const text = mcpConfirmationText({ ...input, code: view.code, minutes: 4, level: "high", reason: "destructive" });
  expect(text).toBe(`【高风险】flymj-runner 请求执行 quotes 的 submit_order（高风险：破坏性，执行后可能无法撤回）：{"symbol":"AAPL"}。每次都需要你单独确认：回复「确认 ${view.code}」执行，回复「取消 ${view.code}」拒绝，4 分钟内有效。`);
  expect(mcpConfirmationText({ ...input, code: "ABCDEF", minutes: 4, level: "high", reason: "external_send" })).toContain("高风险：对外发送");
  expect(mcpConfirmationText({ ...input, code: "ABCDEF", minutes: 4, level: "high" })).toContain("不可逆或影响较大");
  for (const wording of ["本次任务", "全部同意", "总是", "approve all"]) expect(text).not.toContain(wording);
  expect(mcpConfirmationGroupSafeText("abcd1234", "high")).toContain("高风险操作");
  expect(mcpConfirmationGroupSafeText("abcd1234")).toContain("写操作");
  // Deciding one call never settles another: each high call needs its own code.
  const other = approvals.create({ ...input, level: "high", reason: "destructive" });
  approvals.decideByCode("u1", "r1", view.code, "approve");
  expect(approvals.list("u1", "r1").find(item => item.approvalId === other.view.approvalId)!.state).toBe("pending");
});
