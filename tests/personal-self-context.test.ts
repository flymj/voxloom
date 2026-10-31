import { expect, test } from "bun:test";
import { describeSelf, selfContextSection, selfOperationStatuses, type SelfContextInput } from "../src/accounts/personal-tools/self-context.ts";

const base: SelfContextInput = {
  displayName: "Mine", agentId: "agent-1", revision: 4, modelId: "genius.model", thinkingEffort: "high",
  skillNames: ["alpha-skill", "beta-skill"], knowledgeBaseCount: 2, owned: true, ownerDisplayName: null,
  sourceProvider: "web", machinesAvailable: true, defaultProviderSkills: true,
  operations: selfOperationStatuses({ owned: true, sourceProvider: "web" }),
};

test("owner section names identity, model, effort, skills, resources and source", () => {
  const text = selfContextSection(base);
  expect(text).toContain("关于你自己");
  expect(text).not.toContain("DWS/a1");
  for (const part of ["Mine", "agent-1", "4", "genius.model", "high", "alpha-skill", "beta-skill", "web"]) expect(text).toContain(part);
  expect(text).toContain("由你的使用者拥有");
  expect(text).toContain("2");
  expect(text).toMatch(/知识库/);
  expect(text).toContain("agent_self.describe");
});

test("schedule delivery awareness uses host-admitted group ownership and denied reasons", () => {
  const line = (input: SelfContextInput) => selfContextSection(input).split("\n").find(line => line.includes("本次可用的定时任务投递位置"));
  expect(line({ ...base, sourceProvider: "dingtalk", scheduleConversationKind: "group" })).toContain("conversation（本群共享身份所有者");
  const denied = line({ ...base, sourceProvider: "dingtalk", scheduleConversationKind: null, scheduleConversationReason: "你不是本群共享身份的成员" });
  expect(denied).toContain("task_page");
  expect(denied).toContain("你不是本群共享身份的成员");
  expect(denied).not.toContain("conversation");
  expect(line({ ...base, scheduleConversationKind: "direct" })).not.toContain("conversation");
});

test("an owner of an interactive run sees update_config available", () => {
  const view = describeSelf(base);
  expect(view.available_operations).toEqual(["describe", "update_config", "host_skills.info", "host_skills.list", "host_skills.install", "host_skills.enable", "schedule_create", "schedule_list", "schedule_get", "schedule_update", "schedule_pause", "schedule_resume", "schedule_delete", "schedule_history", "mcp_list", "mcp_tools"]);
  expect(selfContextSection(base)).toContain("update_config");
});

test.each(["web", "dingtalk", "workbench"] as const)("%s self context retains current permissions while common owns procedural guidance", sourceProvider => {
  const text = selfContextSection({ ...base, sourceProvider, operations: selfOperationStatuses({ owned: true, sourceProvider }) });
  expect(text).toContain("schedule_create");
  expect(text).toContain("agent_self.describe");
  expect(text).not.toContain("voxloom-self-management");
});

test("scheduling guidance is absent when schedule_create is unavailable", () => {
  for (const operations of [selfOperationStatuses({ owned: true, sourceProvider: "routine" }), selfOperationStatuses({ owned: true, sourceProvider: "web", implemented: new Set(["describe"]) })]) {
    expect(selfContextSection({ ...base, operations })).not.toContain("用户要求定时或周期执行");
  }
});

test("shared Agent names the owner and states it cannot be changed; operations carry reasons", () => {
  const input = { ...base, owned: false, ownerDisplayName: "Alice", operations: selfOperationStatuses({ owned: false, sourceProvider: "dingtalk" }), sourceProvider: "dingtalk" as const };
  const text = selfContextSection(input);
  expect(text).toContain("共享 Agent（所有者：Alice）");
  expect(text).toContain("不能修改");
  expect(text).toContain("self_not_owner");
  const view = describeSelf(input);
  expect(view.agent.ownership).toBe("shared");
  expect(view.agent.owner_display_name).toBe("Alice");
  expect(view.available_operations).toEqual(["describe", "schedule_create", "schedule_list", "schedule_get", "schedule_update", "schedule_pause", "schedule_resume", "schedule_delete", "schedule_history"]);
  expect(view.unavailable.find(row => row.op === "update_config")?.code).toBe("self_not_owner");
  expect(view.unavailable.find(row => row.op === "host_skills.install")?.code).toBe("self_not_owner");
});

test("routine-origin runs mark every write unavailable as self_scheduled_run", () => {
  const ops = selfOperationStatuses({ owned: true, sourceProvider: "routine" });
  expect(ops.filter(op => op.available).map(op => op.op)).toEqual(["describe"]);
  for (const op of ops.filter(row => row.op !== "describe" && row.op !== "send_owner_message")) expect(op.code).toBe("self_scheduled_run");
});

test("a routine-origin section names the schedule id that produced the run", () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const text = selfContextSection({ ...base, sourceProvider: "routine", scheduleId: id, operations: selfOperationStatuses({ owned: true, sourceProvider: "routine" }) });
  expect(text).toContain(`定时任务 ${id}`);
  expect(selfContextSection(base)).not.toContain("定时任务 ");
});

test("text and projection never carry ids, scopes, message ids or paths", () => {
  const text = selfContextSection({ ...base, skillNames: [], defaultProviderSkills: false, machinesAvailable: false });
  expect(text).not.toMatch(/\/(home|workspace|tmp|users)\b/);
  expect(text).not.toMatch(/connectionScope|messageId|accountId|ownerAccountId/);
  expect(text).toContain("无");
  const json = JSON.stringify(describeSelf(base));
  expect(json).not.toMatch(/connection|message_id|account_id|\/workspace/);
  expect(describeSelf(base).resources).toEqual({ knowledge_bases: 2, knowledge_attached: false, machines_available: true });
});

test("describe carries the in-scope MCP servers (owner runs) and the section points to mcp_list/mcp_tools", () => {
  const input = { ...base, mcpServerIds: ["quotes"], mcpServers: [
    { id: "quotes", label: "Quotes", readOnly: false, mounted: true }, { id: "notes", label: "Notes", readOnly: true, mounted: false },
  ] };
  expect(describeSelf(input).resources.mcp_servers).toEqual([
    { id: "quotes", label: "Quotes", read_only: false, mounted: true }, { id: "notes", label: "Notes", read_only: true, mounted: false },
  ]);
  expect(describeSelf(base).resources.mcp_servers).toBeUndefined();
  const text = selfContextSection(input);
  expect(text).toContain("MCP 服务：已挂载 1 个");
  expect(text).toContain("mcp_list");
  expect(text).toContain("mcp_tools");
  expect(selfContextSection(base)).not.toContain("MCP 服务");
});

test("mcp_list and mcp_tools are owner-only reads: shared Agents and scheduled runs lose them, delegated runs keep them", () => {
  const codes = (owned: boolean, sourceProvider: "web" | "agent" | "routine") => Object.fromEntries(selfOperationStatuses({ owned, sourceProvider })
    .filter(row => row.op.startsWith("mcp_")).map(row => [row.op, row.code]));
  expect(codes(true, "web")).toEqual({ mcp_list: null, mcp_tools: null });
  expect(codes(false, "web")).toEqual({ mcp_list: "self_not_owner", mcp_tools: "self_not_owner" });
  expect(codes(true, "routine")).toEqual({ mcp_list: "self_scheduled_run", mcp_tools: "self_scheduled_run" });
  expect(codes(true, "agent")).toEqual({ mcp_list: null, mcp_tools: null });
  expect(selfOperationStatuses({ owned: true, sourceProvider: "web", implemented: new Set(["describe"]) }).find(row => row.op === "mcp_list")?.code).toBe("self_unavailable");
});


test("describe exposes only host-admitted private initiator destination without identity ids", () => {
  const input = { ...base, sourceProvider: 'dingtalk' as const, scheduleInitiatorAvailable: true, scheduleConversationKind: null };
  expect(describeSelf(input).source).toMatchObject({ schedule_destinations: ['task_page', 'initiator'] });
  expect(JSON.stringify(describeSelf(input))).not.toMatch(/user_id|subject_id/);
  expect(selfContextSection(input)).toContain('initiator（');
  expect(selfContextSection({ ...input, scheduleInitiatorAvailable: false })).not.toContain('initiator（');
});
