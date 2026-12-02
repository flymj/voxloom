import { expect, test } from "bun:test";
import { peerCardOf, type PeerCardProfile } from "../src/accounts/agent-capability.ts";
import { narrowCallables } from "../src/accounts/agent-teams.ts";
import {
  AGENT_CALL_INSTRUCTION, AGENT_CALL_LIST_BUDGET_BYTES, AGENT_CALL_OPERATIONS, agentCallArgsSchemas, agentCallDescribeResultSchema, agentCallFindResultSchema,
  agentCallInvocationSchema, agentCallListResultSchema, agentCallResultSchema, agentCallResultSchemaFor,
} from "../src/accounts/personal-tools/agent-call-protocol.ts";
import { AgentCallCoordinator, type AgentCallParent, type CallableAgent } from "../src/accounts/personal-tools/agent-calls.ts";
import { buildTeamSnapshot, roleOf } from "../src/accounts/personal-tools/team-snapshot.ts";
import type { AgentTeam } from "../src/domain.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const ref = (agentId: string, ownerAccountId = USER) => ({ ownerAccountId, agentId });
const SIGNAL = new AbortController().signal;

interface Spec { id: string; name: string; owner?: string; profile?: PeerCardProfile; kind?: "local" | "a2a"; facts?: { skills?: string[]; knowledge?: string[]; tools?: string[] }; viewer?: "owner" | "other" }
function callable(spec: Spec): CallableAgent {
  const owner = spec.owner ?? USER;
  const summary = spec.profile?.intro || spec.profile?.tagline || spec.profile?.specialty || "尚未填写能力说明";
  return {
    ownerAccountId: owner, agentId: spec.id, revision: 1, name: spec.name, summary, maxTaskRuntimeSeconds: 300, kind: spec.kind ?? "local", ...(spec.kind === "a2a" ? { a2aCardUrl: "https://peer.example/card" } : {}),
    card: () => peerCardOf({ ownerAccountId: owner, agentId: spec.id, name: spec.name, kind: spec.kind ?? "local", serviceProfile: spec.profile, maxTaskRuntimeSeconds: 300, facts: spec.facts },
      { ownerDisplayName: owner === USER ? "我" : "王工", viewer: spec.viewer ?? (owner === USER ? "owner" : "other") }),
  };
}
const SQL = callable({ id: "sql", name: "数据库专家", profile: { specialty: "数据库", intro: "做 SQL 调优。", strengths: ["SQL 调优", "慢查询诊断"], whenToCall: "查询变慢、索引设计", notFor: "不做前端页面", examples: ["这条 SQL 为什么慢？"] },
  facts: { skills: ["sql-review"], knowledge: ["kb-warehouse"], tools: ["warehouse-mcp"] } });
const WRITER = callable({ id: "writer", name: "文档写手", profile: { specialty: "技术文档", strengths: ["发布说明", "API 文档"], whenToCall: "写文档和变更记录" } });
const BARE = callable({ id: "bare", name: "无名片" });
const SHARED = callable({ id: "shared", name: "共享分析师", owner: OTHER, profile: { specialty: "报表分析", strengths: ["报表分析"], cardFacts: "profile" }, facts: { skills: ["secret-skill"], knowledge: ["secret-kb"], tools: ["secret-tool"] } });
const REMOTE = callable({ id: "remote", name: "外部翻译", kind: "a2a", profile: { specialty: "翻译", strengths: ["中英翻译"] } });
const ALL = [SQL, WRITER, BARE, SHARED, REMOTE];

type ParentOver = Partial<Pick<AgentCallParent, "team" | "role" | "allowRemote">> & { agentId?: string };
function setup(agents: CallableAgent[] = ALL, over: ParentOver = {}) {
  const team = over.team ?? null, role = over.role ?? null;
  const parent: AgentCallParent = { userId: USER, requestId: "req", agent: ref(over.agentId ?? "lead"), team, role, deadlineAt: () => Date.now() + 60_000, runRound: () => 1, isLive: () => true,
    ...(over.allowRemote === undefined ? {} : { allowRemote: over.allowRemote }) };
  const coordinator = new AgentCallCoordinator({
    store: null as never, callableAgents: (_user, identity) => narrowCallables(agents, { ref: identity.agent, team: identity.team, role: identity.role }),
    startChild: async () => { throw new Error("unused"); }, replyChild: async () => undefined, cancelChild: async () => undefined,
  });
  const invoke = (operation: (typeof AGENT_CALL_OPERATIONS)[number], args: Record<string, unknown>) => coordinator.port(parent).invoke(operation, args, { toolCallId: "t", signal: SIGNAL, deadlineAt: null });
  return { invoke, parent };
}
const ids = (result: Record<string, unknown>) => (result.targets as Array<{ agent_id: string }>).map(target => target.agent_id);
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

test("protocol: find and describe are operations with strict args and result schemas", () => {
  expect(AGENT_CALL_OPERATIONS).toEqual(["list", "find", "describe", "call", "submit", "wait", "get", "send_input", "cancel"]);
  expect(AGENT_CALL_OPERATIONS.length).toBeLessThanOrEqual(16);
  const find = agentCallArgsSchemas.find;
  expect(find.parse({ query: "慢查询" })).toEqual({ query: "慢查询" });
  expect(find.parse({ query: "x", limit: 8 })).toEqual({ query: "x", limit: 8 });
  for (const bad of [{}, { query: "" }, { query: "x".repeat(501) }, { query: "x", limit: 0 }, { query: "x", limit: 9 }, { query: "x", limit: 1.5 }, { query: "x", extra: 1 }]) expect(find.safeParse(bad).success).toBe(false);
  expect(find.safeParse({ query: "x".repeat(500) }).success).toBe(true);
  const describe = agentCallArgsSchemas.describe;
  expect(describe.parse({ target: { agent_id: "sql", owner_account_id: USER } })).toEqual({ target: { agent_id: "sql", owner_account_id: USER } });
  for (const bad of [{}, { target: {} }, { target: { agent_id: "" } }, { target: { agent_id: "a", owner_account_id: "nope" } }, { target: { agent_id: "a" }, extra: 1 }]) expect(describe.safeParse(bad).success).toBe(false);
  expect(agentCallInvocationSchema.safeParse({ operation: "find", args: { query: "q" } }).success).toBe(true);
  expect(agentCallInvocationSchema.safeParse({ operation: "describe", args: { target: { agent_id: "a" } } }).success).toBe(true);
  expect(agentCallInvocationSchema.safeParse({ operation: "find", args: {} }).success).toBe(false);
  expect(agentCallResultSchemaFor("find")).toBe(agentCallFindResultSchema);
  expect(agentCallResultSchemaFor("describe")).toBe(agentCallDescribeResultSchema);
  expect(agentCallResultSchemaFor("list")).toBe(agentCallListResultSchema);
  const target = { agent_id: "sql", owner_account_id: USER, name: "n", summary: "s", max_task_runtime_seconds: null };
  expect(agentCallResultSchema.parse({ targets: [{ ...target, strengths: ["a"], when_to_call: "w", not_for: "n" }] })).toEqual({ targets: [{ ...target, strengths: ["a"], when_to_call: "w", not_for: "n" }] });
  expect(agentCallFindResultSchema.parse({ targets: [{ ...target, score: 12, matched: ["strengths"] }] }).targets[0]!.score).toBe(12);
  expect(agentCallFindResultSchema.safeParse({ targets: [{ ...target, score: 0, matched: [] }] }).success).toBe(false);
  expect(agentCallFindResultSchema.safeParse({ targets: [target] }).success).toBe(false);
  expect(agentCallListResultSchema.safeParse({ targets: [], omitted: 0 }).success).toBe(false);
});

test("instruction tells the lead to look before delegating and to respect not_for", () => {
  for (const needle of ["agent_call.find", "agent_call.list", "agent_call.describe", "when_to_call", "not_for", "说明哪些部分由谁完成"]) expect(AGENT_CALL_INSTRUCTION).toContain(needle);
  // Who answers the user: direct by default in app conversations (the callee's own message, never restated), private only when the user wants the caller's own answer.
  for (const needle of ["reply:\"direct\"", "在应用内对话里是默认值", "你不要复述、引用或改写", "reply_note", "NO_REPLY", "reply:\"private\"", "总结、对比、合并多个 Agent 的结果、翻译、评判", "中间输入"]) expect(AGENT_CALL_INSTRUCTION).toContain(needle);
  expect(AGENT_CALL_INSTRUCTION).not.toContain("用结果继续自己的工作");
});

test("list: existing fields are unchanged and the card fields appear only when filled in", async () => {
  const { invoke } = setup([SQL, BARE]);
  const result = await invoke("list", {});
  expect(result).toEqual({ targets: [
    { agent_id: "sql", owner_account_id: USER, name: "数据库专家", summary: "做 SQL 调优。", max_task_runtime_seconds: 300, strengths: ["SQL 调优", "慢查询诊断"], when_to_call: "查询变慢、索引设计", not_for: "不做前端页面" },
    { agent_id: "bare", owner_account_id: USER, name: "无名片", summary: "尚未填写能力说明", max_task_runtime_seconds: 300 },
  ] });
});

test("list: when_to_call and not_for are cut to 200 characters", async () => {
  const long = callable({ id: "long", name: "长", profile: { whenToCall: "甲".repeat(300), notFor: "乙".repeat(300) } });
  const [target] = (await setup([long]).invoke("list", {})).targets as Array<Record<string, string>>;
  expect([Array.from(target!.when_to_call!).length, Array.from(target!.not_for!).length]).toEqual([200, 200]);
});

test("list: a team member keeps the team's when_to_call and role fields", async () => {
  const team: AgentTeam = { teamId: "33333333-3333-4333-8333-333333333333", name: "T", description: "", enabled: true, revision: 1, createdAt: 1, updatedAt: 1, coordinator: ref("lead"),
    members: [{ ref: ref("sql"), role: "分析员", brief: "", whenToCall: "团队里先分析", expectedOutputs: "结论", suggestedWaitSeconds: 60 }, { ref: ref("writer"), role: "写手", brief: "", whenToCall: "", expectedOutputs: "", suggestedWaitSeconds: null }],
    policy: { restrictCalls: true, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: false }, instructionsAddendum: "" };
  const snapshot = buildTeamSnapshot(team, r => ({ agentRevision: 1, name: r.agentId, capability: "能力" }));
  const { invoke } = setup(ALL, { agentId: "lead", team: snapshot, role: roleOf(snapshot, ref("lead")) });
  const result = await invoke("list", {});
  expect(ids(result)).toEqual(["sql", "writer"]);
  const [sql, writer] = result.targets as Array<Record<string, unknown>>;
  expect(sql).toMatchObject({ role: "分析员", when_to_call: "团队里先分析", expected_outputs: "结论", suggested_wait_seconds: 60, strengths: ["SQL 调优", "慢查询诊断"], not_for: "不做前端页面" });
  // No team wording: the owner's own when_to_call is shown.
  expect(writer).toMatchObject({ role: "写手", when_to_call: "写文档和变更记录", strengths: ["发布说明", "API 文档"] });
});

test("find: ranks the callable set, reports score and matched fields, and honours limit", async () => {
  const { invoke } = setup();
  const result = await invoke("find", { query: "这条 SQL 查询很慢，帮忙调优" });
  expect(ids(result)[0]).toBe("sql");
  const [first] = result.targets as Array<Record<string, unknown>>;
  expect(first).toMatchObject({ agent_id: "sql", strengths: ["SQL 调优", "慢查询诊断"], not_for: "不做前端页面" });
  expect(first!.score).toBeGreaterThan(0);
  expect(first!.matched).toEqual(expect.arrayContaining(["strengths", "whenToCall"]));
  expect(ids(await invoke("find", { query: "写发布说明和 API 文档" }))).toEqual(["writer"]);
  expect(ids(await invoke("find", { query: "报表分析", limit: 1 }))).toEqual(["shared"]);
  expect(await invoke("find", { query: "火星地质学 zzqq" })).toEqual({ targets: [] });
  expect(await invoke("find", { query: "。。。" })).toEqual({ targets: [] });
  await expect(invoke("find", { query: "" })).rejects.toMatchObject({ code: "agent_call_invalid_input" });
  await expect(invoke("find", { query: "x", limit: 9 })).rejects.toMatchObject({ code: "agent_call_invalid_input" });
});

test("find and describe never go beyond what list shows", async () => {
  const set = [SQL, SHARED];
  const { invoke } = setup(set);
  expect(ids(await invoke("list", {}))).toEqual(["sql", "shared"]);
  // WRITER matches the query perfectly but is outside the callable set.
  expect(ids(await invoke("find", { query: "写文档和变更记录 发布说明" }))).toEqual([]);
  await expect(invoke("describe", { target: { agent_id: "writer", owner_account_id: USER } })).rejects.toMatchObject({ code: "agent_call_not_permitted" });
  await expect(invoke("describe", { target: { agent_id: "nobody" } })).rejects.toMatchObject({ code: "agent_call_not_permitted" });
  await expect(invoke("describe", { target: { agent_id: "sql", owner_account_id: OTHER } })).rejects.toMatchObject({ code: "agent_call_not_permitted" });
});

test("a caller that may not call anyone (collaborator, restricted member) gets nothing from list, find and describe", async () => {
  const team: AgentTeam = { teamId: "33333333-3333-4333-8333-333333333333", name: "T", description: "", enabled: true, revision: 1, createdAt: 1, updatedAt: 1, coordinator: ref("lead"),
    members: [{ ref: ref("sql"), role: "分析员", brief: "", whenToCall: "", expectedOutputs: "", suggestedWaitSeconds: null }, { ref: ref("writer"), role: "写手", brief: "", whenToCall: "", expectedOutputs: "", suggestedWaitSeconds: null }],
    policy: { restrictCalls: true, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: false }, instructionsAddendum: "" };
  const snapshot = buildTeamSnapshot(team, r => ({ agentRevision: 1, name: r.agentId, capability: "能力" }));
  for (const agentId of ["sql", "someone-else"]) {
    const { invoke } = setup(ALL, { agentId, team: snapshot, role: roleOf(snapshot, ref(agentId)) });
    expect(await invoke("list", {})).toEqual({ targets: [] });
    expect(await invoke("find", { query: "SQL 调优 写文档" })).toEqual({ targets: [] });
    await expect(invoke("describe", { target: { agent_id: "writer" } })).rejects.toMatchObject({ code: "agent_call_not_permitted" });
  }
  // The coordinator of a restricted team sees exactly its members, in find and describe as in list.
  const lead = setup(ALL, { agentId: "lead", team: snapshot, role: "coordinator" });
  expect(ids(await lead.invoke("list", {}))).toEqual(["sql", "writer"]);
  expect(ids(await lead.invoke("find", { query: "报表分析 翻译 SQL 文档" }))).toEqual(expect.not.arrayContaining(["shared", "remote", "bare"]));
  await expect(lead.invoke("describe", { target: { agent_id: "shared", owner_account_id: OTHER } })).rejects.toMatchObject({ code: "agent_call_not_permitted" });
});

test("remote Agents are excluded from find and describe exactly where list excludes them", async () => {
  const { invoke } = setup(ALL, { allowRemote: false });
  expect(ids(await invoke("list", {}))).not.toContain("remote");
  expect(ids(await invoke("find", { query: "中英翻译" }))).toEqual([]);
  await expect(invoke("describe", { target: { agent_id: "remote" } })).rejects.toMatchObject({ code: "agent_call_not_permitted" });
});

test("the caller itself and members changed since the task started are neither listed nor found", async () => {
  const self = setup([SQL, WRITER], { agentId: "sql" });
  expect(ids(await self.invoke("list", {}))).toEqual(["writer"]);
  expect(ids(await self.invoke("find", { query: "SQL 调优" }))).toEqual([]);
  const team: AgentTeam = { teamId: "33333333-3333-4333-8333-333333333333", name: "T", description: "", enabled: true, revision: 1, createdAt: 1, updatedAt: 1, coordinator: ref("lead"),
    members: [{ ref: ref("sql"), role: "分析员", brief: "", whenToCall: "", expectedOutputs: "", suggestedWaitSeconds: null }],
    policy: { restrictCalls: true, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: false }, instructionsAddendum: "" };
  const snapshot = buildTeamSnapshot(team, r => ({ agentRevision: 1, name: r.agentId, capability: "能力" }));
  const changed = { ...SQL, revision: 2 };
  const { invoke } = setup([changed], { agentId: "lead", team: snapshot, role: "coordinator" });
  expect(await invoke("list", {})).toEqual({ targets: [] });
  expect(await invoke("find", { query: "SQL 调优" })).toEqual({ targets: [] });
  // describe fails as call would: the target changed.
  await expect(invoke("describe", { target: { agent_id: "sql" } })).rejects.toMatchObject({ code: "agent_call_target_changed" });
});

test("describe returns the full card; another account's cardFacts hides skills, knowledge and tools", async () => {
  const { invoke } = setup();
  const own = agentCallDescribeResultSchema.parse(await invoke("describe", { target: { agent_id: "sql", owner_account_id: USER } }));
  expect(own).toEqual({
    agent_id: "sql", owner_account_id: USER, name: "数据库专家", owner_name: "我", kind: "local", specialty: "数据库", tagline: "", intro: "做 SQL 调优。",
    strengths: ["SQL 调优", "慢查询诊断"], when_to_call: "查询变慢、索引设计", not_for: "不做前端页面", examples: ["这条 SQL 为什么慢？"],
    skills: ["sql-review"], knowledge: ["kb-warehouse"], tools: ["warehouse-mcp"], max_task_runtime_seconds: 300,
  });
  const shared = await invoke("describe", { target: { agent_id: "shared" } });
  expect(shared).toMatchObject({ owner_name: "王工", strengths: ["报表分析"], skills: [], knowledge: [], tools: [] });
  expect(JSON.stringify(shared)).not.toContain("secret");
  expect(await invoke("describe", { target: { agent_id: "bare" } })).toMatchObject({ strengths: [], examples: [], when_to_call: "", intro: "" });
  await expect(invoke("describe", { target: { agent_id: "sql" }, extra: 1 })).rejects.toMatchObject({ code: "agent_call_invalid_input" });
});

test("a row without a card (or whose card cannot be built) still lists, finds and describes from the directory row", async () => {
  const plain: CallableAgent = { ownerAccountId: USER, agentId: "p", revision: 1, name: "朴素", summary: "做报表分析", maxTaskRuntimeSeconds: null };
  const broken: CallableAgent = { ...plain, agentId: "q", name: "坏卡", summary: "做翻译", card: () => { throw new Error("registry unreadable"); } };
  const { invoke } = setup([plain, broken]);
  expect(await invoke("list", {})).toEqual({ targets: [
    { agent_id: "p", owner_account_id: USER, name: "朴素", summary: "做报表分析", max_task_runtime_seconds: null },
    { agent_id: "q", owner_account_id: USER, name: "坏卡", summary: "做翻译", max_task_runtime_seconds: null },
  ] });
  expect(ids(await invoke("find", { query: "报表分析" }))).toEqual(["p"]);
  expect(await invoke("describe", { target: { agent_id: "q" } })).toMatchObject({ name: "坏卡", intro: "做翻译", strengths: [] });
});

// ---------------------------------------------------------------- size

const FULL: PeerCardProfile = {
  specialty: "专".repeat(60), tagline: "标".repeat(100), intro: "介".repeat(600), strengths: Array.from({ length: 8 }, (_, i) => `${i}`.padEnd(40, "擅")),
  whenToCall: "何".repeat(300), notFor: "非".repeat(300), example: "例".repeat(250), examples: ["a".padEnd(250, "示"), "b".padEnd(250, "示"), "c".padEnd(250, "示")],
};
const FULL_FACTS = { skills: Array.from({ length: 64 }, (_, i) => `技${i}`.padEnd(80, "能")), knowledge: Array.from({ length: 16 }, (_, i) => `库${i}`.padEnd(80, "识")), tools: Array.from({ length: 16 }, (_, i) => `具${i}`.padEnd(80, "工")) };
const heavy = (count: number): CallableAgent[] => Array.from({ length: count }, (_, i) => ({
  ...callable({ id: `agent-${String(i).padStart(3, "0")}`, name: "名".repeat(400), profile: FULL, facts: FULL_FACTS }), summary: "述".repeat(400),
}));

test("list stays below the Runtime's 64 KiB result limit in the worst case, reports what it left out and keeps find reachable", async () => {
  const { invoke } = setup(heavy(256));
  const result = await invoke("list", {});
  expect(bytes(result)).toBeLessThanOrEqual(AGENT_CALL_LIST_BUDGET_BYTES);
  expect(AGENT_CALL_LIST_BUDGET_BYTES).toBeLessThanOrEqual(32 * 1024);
  const targets = result.targets as unknown[];
  expect(targets.length + (result.omitted as number)).toBe(256);
  expect(result.omitted).toBeGreaterThan(0);
  // The plain rows are what remains when even they do not all fit; nothing partial is emitted.
  expect(Object.keys(targets[0] as object)).not.toContain("strengths");
  const found = await invoke("find", { query: "擅".repeat(10) + " " + "专".repeat(20), limit: 8 });
  expect((found.targets as unknown[]).length).toBe(8);
  expect(bytes(found)).toBeLessThanOrEqual(AGENT_CALL_LIST_BUDGET_BYTES);
});

test("list keeps the card fields while the whole result fits, and falls back to plain rows only when it would not", async () => {
  const modest = Array.from({ length: 20 }, (_, i) => callable({ id: `m${i}`, name: `专家${i}`, profile: { intro: "介绍", strengths: ["擅长一", "擅长二"], whenToCall: "何时调用".repeat(10), notFor: "不适合" } }));
  const small = await setup(modest).invoke("list", {});
  expect(small.omitted).toBeUndefined();
  expect((small.targets as Array<Record<string, unknown>>).every(target => target.strengths !== undefined)).toBe(true);
  // 10 maximal rows: the enriched list is too large, the plain list is not.
  const mid = await setup(heavy(10)).invoke("list", {});
  expect(mid.omitted).toBeUndefined();
  expect(bytes(mid)).toBeLessThanOrEqual(AGENT_CALL_LIST_BUDGET_BYTES);
  expect((mid.targets as Array<Record<string, unknown>>).every(target => target.strengths === undefined)).toBe(true);
});

test("describe of a maximal card is far below the limit", async () => {
  const [agent] = heavy(1);
  const result = await setup([agent!]).invoke("describe", { target: { agent_id: agent!.agentId } });
  expect(agentCallDescribeResultSchema.safeParse(result).success).toBe(true);
  expect(bytes(result)).toBeLessThan(40 * 1024);
});
