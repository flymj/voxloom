import { describe, expect, test } from "bun:test";
import { ALL_SELF_OPERATIONS, IMPLEMENTED_SELF_OPERATIONS, isChatAdminOperation, describeSelf, selfContextSection, selfOperationStatuses, type SelfContextInput } from "../src/accounts/personal-tools/self-context.ts";
import { MEMORY_OPERATIONS, MEMORY_NOTE_REFUSED_PROVIDERS } from "../src/accounts/personal-tools/self-protocol.ts";
import type { AdminRefusal } from "../src/accounts/personal-tools/admin-protocol.ts";
import { selfDescribeResultSchema } from "../src/accounts/personal-tools/self-protocol.ts";
import { chatControlTools, chatNamespaceOf, chatOperatorTools } from "../src/control/catalog.ts";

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
  expect(view.available_operations).toEqual(["twin_context", ...MEMORY_OPERATIONS, "describe", "update_config", "host_skills.info", "host_skills.list", "host_skills.install", "host_skills.enable", "schedule_create", "schedule_list", "schedule_get", "schedule_update", "schedule_pause", "schedule_resume", "schedule_delete", "schedule_history", "run_in_background", "watch_create", "watch_list", "watch_get", "watch_cancel", "watch_resolve", "mcp_list", "mcp_tools"]);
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

test("run_in_background availability follows the schedule rules and the 长任务 line only appears when available", () => {
  expect(ALL_SELF_OPERATIONS).toContain("run_in_background");
  expect(IMPLEMENTED_SELF_OPERATIONS.has("run_in_background")).toBe(true);
  for (const provider of ["web", "dingtalk", "workbench", "agent", "a2a", "mcp"] as const) {
    const row = selfOperationStatuses({ owned: false, sourceProvider: provider }).find(r => r.op === "run_in_background");
    expect(row).toEqual({ op: "run_in_background", available: true, code: null });
  }
  expect(selfOperationStatuses({ owned: true, sourceProvider: "routine" }).find(r => r.op === "run_in_background")).toEqual({ op: "run_in_background", available: false, code: "self_scheduled_run" });
  expect(selfOperationStatuses({ owned: true, sourceProvider: "digital_twin" }).find(r => r.op === "run_in_background")).toEqual({ op: "run_in_background", available: false, code: "self_delegated_run" });
  expect(selfOperationStatuses({ owned: true, sourceProvider: "web", implemented: new Set(["describe"]) }).find(r => r.op === "run_in_background")).toMatchObject({ available: false, code: "self_unavailable" });
  expect(selfContextSection(base)).toContain("- 长任务：");
  expect(selfContextSection(base)).toContain("agent_self.run_in_background");
  for (const operations of [selfOperationStatuses({ owned: true, sourceProvider: "routine" }), selfOperationStatuses({ owned: true, sourceProvider: "web", implemented: new Set(["describe"]) })]) {
    expect(selfContextSection({ ...base, operations })).not.toContain("长任务");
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
  expect(view.available_operations).toEqual([...MEMORY_OPERATIONS, "describe", "schedule_create", "schedule_list", "schedule_get", "schedule_update", "schedule_pause", "schedule_resume", "schedule_delete", "schedule_history", "run_in_background", "watch_create", "watch_list", "watch_get", "watch_cancel", "watch_resolve"]);
  expect(view.unavailable.find(row => row.op === "update_config")?.code).toBe("self_not_owner");
  expect(view.unavailable.find(row => row.op === "host_skills.install")?.code).toBe("self_not_owner");
});

test("routine-origin runs mark every write unavailable as self_scheduled_run", () => {
  const ops = selfOperationStatuses({ owned: true, sourceProvider: "routine" });
  expect(ops.filter(op => op.available).map(op => op.op)).toEqual(["twin_context", ...MEMORY_OPERATIONS, "describe"]);
  for (const op of ops.filter(row => row.op !== "describe" && row.op !== "send_owner_message" && row.op !== "twin_context" && !(MEMORY_OPERATIONS as readonly string[]).includes(row.op))) expect(op.code).toBe("self_scheduled_run");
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

describe("voxloom_admin rows", () => {
  const tools = ["list_agents", "create_agent", "create_knowledge_base", "list_knowledge_jobs"];
  const withAdmin = (refusal: AdminRefusal | null, extra: { sourceProvider?: "web" | "routine" | "agent"; implemented?: ReadonlySet<string> } = {}) => {
    const sourceProvider = extra.sourceProvider ?? "web";
    const operations = selfOperationStatuses({ owned: true, sourceProvider,
      implemented: extra.implemented ?? new Set([...IMPLEMENTED_SELF_OPERATIONS, ...tools.map(tool => `${chatNamespaceOf(tool)}.${tool}`)]), admin: { refusal, tools } });
    return { operations, input: { ...base, sourceProvider, operations } };
  };
  const adminLine = (input: SelfContextInput) => selfContextSection(input).split("\n").find(line => line.startsWith("- 账号管理"));

  test("an eligible run lists the tools in one 账号管理 line and keeps them out of the generic lists", () => {
    const { operations, input } = withAdmin(null);
    expect(operations.filter(row => isChatAdminOperation(row.op)).map(row => [row.op, row.available, row.code])).toEqual(tools.map(tool => [`${chatNamespaceOf(tool)}.${tool}`, true, null]));
    expect(adminLine(input)).toBe("- 账号管理（以你的使用者本人账号执行）：voxloom_admin 可用 list_agents、create_agent；voxloom_knowledge 可用 create_knowledge_base、list_knowledge_jobs。用于列出、创建、修改、启停、删除本人账号的 Agent，用钉钉文档链接创建知识库并查看进度，管理 MCP 服务和持续任务；新增知识库、挂载 MCP、换模型等扩大能力的修改：先说明为什么需要、它会改什么，再调用工具；调用会一直等到本人确认（或确认超时）才返回真实结果，在此之前不要继续做依赖它的后续步骤。");
    const generic = selfContextSection(input).split("\n").find(line => line.startsWith("- 可用的自我管理操作"))!;
    expect(generic).not.toContain("voxloom_admin");
    expect(describeSelf(input).available_operations).toEqual(expect.arrayContaining(tools.map(tool => `${chatNamespaceOf(tool)}.${tool}`)));
  });

  test.each([
    ["scheduled_run", "admin_scheduled_run"], ["delegated_run", "admin_delegated_run"], ["not_account_owner", "admin_not_account_owner"],
    ["shared_group_run", "admin_shared_group_run"], ["rehearsal", "admin_rehearsal"], ["unavailable", "admin_unavailable"],
  ] as const)("refusal %s is reported with its code and reason", (refusal, code) => {
    const { operations, input } = withAdmin(refusal);
    expect(operations.filter(row => isChatAdminOperation(row.op)).every(row => !row.available && row.code === code)).toBe(true);
    const line = adminLine(input)!;
    expect(line.startsWith(`- 账号管理（voxloom_admin）：不可用（${code}：`)).toBe(true);
    expect(line).not.toContain("可用 list_agents");
    expect(describeSelf(input).unavailable).toEqual(expect.arrayContaining(tools.map(tool => ({ op: `${chatNamespaceOf(tool)}.${tool}`, code }))));
  });

  test("an eligible run on a deployment that does not implement the tools reports admin_unavailable", () => {
    const { input } = withAdmin(null, { implemented: new Set(["describe"]) });
    expect(adminLine(input)).toContain("admin_unavailable");
  });

  test("without the admin option nothing is added and the exact-array behavior is unchanged", () => {
    const plain = selfOperationStatuses({ owned: true, sourceProvider: "web" });
    expect(plain.some(row => isChatAdminOperation(row.op))).toBe(false);
    expect(plain.map(row => row.op)).toEqual([...ALL_SELF_OPERATIONS]);
    expect(adminLine(base)).toBeUndefined();
    expect(selfContextSection(base)).not.toContain("voxloom_admin");
  });

  test("the full catalog fits describe's bounds", () => {
    const all = chatControlTools().map(tool => tool.name);
    const operatorTools = chatOperatorTools().map(tool => tool.name);
    const implemented = new Set([...all, ...operatorTools].map(tool => `${chatNamespaceOf(tool)}.${tool}`));
    const operations = selfOperationStatuses({ owned: true, sourceProvider: "web", implemented, admin: { refusal: "rehearsal", tools: all, operatorTools, operator: true } });
    expect(() => selfDescribeResultSchema.parse(describeSelf({ ...base, operations }))).not.toThrow();
    const open = selfOperationStatuses({ owned: true, sourceProvider: "web", implemented, admin: { refusal: null, tools: all, operatorTools, operator: true } });
    expect(() => selfDescribeResultSchema.parse(describeSelf({ ...base, operations: open }))).not.toThrow();
  });

  describe("voxloom_operator rows", () => {
    const tools = ["list_agents"];
    const operatorTools = ["list_users", "set_user_enabled"];
    const implemented = new Set([...IMPLEMENTED_SELF_OPERATIONS, ...[...tools, ...operatorTools].map(tool => `${chatNamespaceOf(tool)}.${tool}`)]);
    const make = (refusal: AdminRefusal | null, operator: boolean) => {
      const operations = selfOperationStatuses({ owned: true, sourceProvider: "web", implemented, admin: { refusal, tools, operatorTools, operator } });
      return { operations, input: { ...base, sourceProvider: "web" as const, operations } };
    };
    const line = (input: SelfContextInput, prefix: string) => selfContextSection(input).split("\n").find(row => row.startsWith(prefix));

    test("an operator account gets available rows and its own 平台管理 line, apart from the account line", () => {
      const { operations, input } = make(null, true);
      expect(operations.filter(row => row.op.startsWith("voxloom_operator.")).map(row => [row.op, row.available, row.code]))
        .toEqual([["voxloom_operator.list_users", true, null], ["voxloom_operator.set_user_enabled", true, null]]);
      expect(line(input, "- 平台管理（voxloom_operator）：可用 list_users、set_user_enabled")).toBeDefined();
      expect(line(input, "- 账号管理")).toContain("voxloom_admin 可用 list_agents");
      expect(line(input, "- 账号管理")).not.toContain("voxloom_operator");
      expect(selfContextSection(input).split("\n").find(row => row.startsWith("- 可用的自我管理操作"))).not.toContain("voxloom_operator");
    });

    test("a non-operator account reports admin_not_operator with its reason while account tools stay available", () => {
      const { operations, input } = make(null, false);
      expect(operations.filter(row => row.op.startsWith("voxloom_operator.")).every(row => !row.available && row.code === "admin_not_operator")).toBe(true);
      expect(operations.find(row => row.op === "voxloom_admin.list_agents")).toMatchObject({ available: true });
      expect(line(input, "- 平台管理（voxloom_operator）：")).toBe("- 平台管理（voxloom_operator）：不可用（admin_not_operator：本账号不是平台 operator）。");
      expect(describeSelf(input).unavailable).toEqual(expect.arrayContaining(operatorTools.map(tool => ({ op: `voxloom_operator.${tool}`, code: "admin_not_operator" }))));
    });

    test("an ineligible run reports the run refusal for operator rows too, even for an operator account", () => {
      const { operations } = make("rehearsal", true);
      expect(operations.filter(row => row.op.startsWith("voxloom_operator.")).every(row => row.code === "admin_rehearsal")).toBe(true);
    });
  });
});

test("twin_context is owner-only, never delegated, available to routine runs, and its 数字分身观察 line follows availability", () => {
  expect(ALL_SELF_OPERATIONS).toContain("twin_context");
  expect(IMPLEMENTED_SELF_OPERATIONS.has("twin_context")).toBe(true);
  const row = (owned: boolean, sourceProvider: SelfContextInput["sourceProvider"], implemented?: ReadonlySet<string>) =>
    selfOperationStatuses({ owned, sourceProvider, ...(implemented ? { implemented } : {}) }).find(r => r.op === "twin_context");
  for (const provider of ["web", "dingtalk", "workbench", "routine", "mcp"] as const) expect(row(true, provider)).toEqual({ op: "twin_context", available: true, code: null });
  for (const provider of ["web", "dingtalk", "routine"] as const) expect(row(false, provider)).toEqual({ op: "twin_context", available: false, code: "self_not_owner" });
  for (const provider of ["agent", "a2a", "digital_twin"] as const) expect(row(true, provider)).toEqual({ op: "twin_context", available: false, code: "self_delegated_run" });
  expect(row(true, "web", new Set(["describe"]))).toEqual({ op: "twin_context", available: false, code: "self_unavailable" });
  expect(selfContextSection(base)).toContain("- 数字分身观察：agent_self.twin_context");
  for (const operations of [selfOperationStatuses({ owned: false, sourceProvider: "web" }), selfOperationStatuses({ owned: true, sourceProvider: "digital_twin" }), selfOperationStatuses({ owned: true, sourceProvider: "web", implemented: new Set(["describe"]) })]) {
    expect(selfContextSection({ ...base, operations })).not.toContain("数字分身观察");
  }
});

test("an Agent API management run is the owner's own app, not a remote MCP caller, and says where to put a Skill", () => {
  const source = (input: SelfContextInput) => selfContextSection(input).split("\n").find(line => line.includes("任务来源"))!;
  const mcp = { ...base, sourceProvider: "mcp" as const, operations: selfOperationStatuses({ owned: true, sourceProvider: "mcp" }) };
  expect(source(mcp)).toContain("远程 MCP 发布入口");
  const app = source({ ...mcp, ownerApp: true });
  expect(app).toContain("所有者本人的应用");
  expect(app).toContain("工作目录");
  expect(app).not.toContain("远程 MCP 发布入口");
  expect(app).not.toContain("不进入发布者历史");
});

test("memory operations: available per the deployment's answer, note refused for delegated sources, guidance only when held", () => {
  expect(ALL_SELF_OPERATIONS).toEqual(expect.arrayContaining([...MEMORY_OPERATIONS]));
  for (const op of MEMORY_OPERATIONS) expect(IMPLEMENTED_SELF_OPERATIONS.has(op)).toBe(true);
  const without = new Set([...IMPLEMENTED_SELF_OPERATIONS].filter(op => !(MEMORY_OPERATIONS as readonly string[]).includes(op)));
  const row = (provider: SelfContextInput["sourceProvider"], op: string, implemented?: ReadonlySet<string>) =>
    selfOperationStatuses({ owned: true, sourceProvider: provider, ...(implemented ? { implemented } : {}) }).find(r => r.op === op)!;
  // No bound store: not available, whoever asks.
  for (const provider of ["web", "dingtalk", "workbench", "routine", "agent", "a2a", "digital_twin", "mcp", "connector"] as const) {
    for (const op of MEMORY_OPERATIONS) expect(row(provider, op, without)).toEqual({ op, available: false, code: op === "memory_note" && MEMORY_NOTE_REFUSED_PROVIDERS.includes(provider) ? "self_delegated_run" : "self_memory_unavailable" });
  }
  // Bound store: owner or not, scheduled or not, the reads are available everywhere; the note is refused for delegated sources without L1.
  for (const provider of ["web", "dingtalk", "workbench", "routine", "a2a", "mcp", "connector"] as const) for (const op of MEMORY_OPERATIONS) expect(row(provider, op)).toEqual({ op, available: true, code: null });
  const a2aSection = selfContextSection({ ...base, sourceProvider: "a2a", a2aMemory: true });
  expect(a2aSection).toContain("- 独立记忆（外部调用方）");
  for (const provider of MEMORY_NOTE_REFUSED_PROVIDERS as readonly SelfContextInput["sourceProvider"][]) {
    expect(row(provider, "memory_search").available).toBe(true);
    expect(row(provider, "memory_get").available).toBe(true);
    expect(row(provider, "memory_note")).toEqual({ op: "memory_note", available: false, code: "self_delegated_run" });
  }
  expect(selfOperationStatuses({ owned: false, sourceProvider: "web" }).find(r => r.op === "memory_note")).toEqual({ op: "memory_note", available: true, code: null });
  // The guidance paragraph is present exactly when the operations are, names only what is held, and stays short.
  const held = selfContextSection(base);
  const paragraph = held.split("\n").find(line => line.startsWith("- 长期记忆"))!;
  expect(paragraph).toContain("agent_self.memory_search");
  expect(paragraph).toContain("memory_get");
  expect(paragraph).toContain("memory_note");
  expect(Array.from(paragraph).length).toBeLessThan(400);
  const readOnly = selfContextSection({ ...base, sourceProvider: "a2a", operations: selfOperationStatuses({ owned: true, sourceProvider: "a2a" }) });
  expect(readOnly).toContain("- 长期记忆");
  expect(readOnly).not.toContain("可用 memory_note 记一条");
  const none = selfContextSection({ ...base, operations: selfOperationStatuses({ owned: true, sourceProvider: "web", implemented: without }) });
  expect(none).not.toContain("- 长期记忆");
});
