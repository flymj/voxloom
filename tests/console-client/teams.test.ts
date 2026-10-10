import { describe, test, expect } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";
import { fakeAgent } from "./support/app-harness.ts";
import { grantGaps, validateTeamDraft, emptyTeamDraft, runtimeWarning, teamsOfAgent, parseTeam } from "../../src/admin/console/client/features/teams/model.ts";
import { parseAgent } from "../../src/admin/console/client/features/agents/model.ts";

const OWNER = "11111111-1111-4111-8111-111111111111", FOREIGN = "22222222-2222-4222-8222-222222222222";
const TASK = "33333333-3333-4333-8333-333333333333", TEAM = "44444444-4444-4444-8444-444444444444";
const digest = "a".repeat(64), pin = { name: "search", digest };
const limits = (maxTaskRuntimeSeconds: number | null) => ({ maxConcurrentTasks: null, maxChildAgentsPerTask: null, maxTaskRuntimeSeconds, maxChildRuntimeSeconds: null, maxToolCallsPerTask: null });
const agentRows = () => [
  fakeAgent({ agentId: "agent_c", displayName: "协调", limits: limits(300) }),
  fakeAgent({ agentId: "agent_r", displayName: "研究员", limits: limits(400) }),
  fakeAgent({ agentId: "agent_w", displayName: "写作员", limits: limits(400) }),
  fakeAgent({ agentId: "agent_x", displayName: "外部", kind: "a2a", modelId: "a2a:remote", a2aCardUrl: "https://x.example/card.json" }),
];
const ref = (agentId: string, ownerAccountId = OWNER) => ({ ownerAccountId, agentId });
const member = (agentId: string, role: string, extra: Record<string, unknown> = {}) => ({ ref: ref(agentId), role, brief: "", whenToCall: "", expectedOutputs: "", suggestedWaitSeconds: null, ...extra });
const team = (extra: Record<string, unknown> = {}) => ({ teamId: TEAM, name: "PM 团队", description: "", enabled: true, coordinator: ref("agent_c"), members: [member("agent_r", "研究")], policy: { restrictCalls: true, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: false }, instructionsAddendum: "", revision: 2, createdAt: 1, updatedAt: 1, ...extra });
const scan = { rootId: "projects", relativePath: "", status: "ready", complete: true, discoveredCount: 1, plugins: [], entries: [{ id: "s1", rootId: "projects", relativePath: "kit/search", status: "valid", name: "search", description: "Find evidence", digest }] };

type Handler = (path: string, options: any) => unknown;
async function open(handler?: Handler, teams: unknown[] = [team()]) {
  const h = await featureHarness("./features/teams/index.ts", "createTeamsPage", async (path, options) => {
    const custom = handler?.(path, options); if (custom !== undefined) return custom;
    if (path === "/agents") return agentRows();
    if (path === "/teams" && !options?.method) return teams;
    if (path === "/api/auth/v1/agents") return [{ ownerAccountId: FOREIGN, agentId: "agent_f", name: "外援", ownerDisplayName: "乙", kind: "local", revision: 1 }];
    if (/\/skills$/.test(path)) return { skills: [], selected: path.includes("agent_r") ? [pin] : [] };
    if (path.endsWith("/skill-sources")) return { roots: [{ id: "projects", label: "Projects", status: "ready" }] };
    if (path.includes("/browse?")) return { rootId: "projects", relativePath: "", status: "ready", complete: true, directories: [] };
    if (path.includes("/scan?")) return scan;
    return {};
  }, false, [], OWNER);
  await h.page.refresh(); await flush(); return h;
}
const writes = (h: any) => h.calls.filter((c: any) => c.options?.method && c.options.method !== "GET");
const click = async (h: any, text: string) => { h.button(text).click(); await flush(); };
const choose = (h: any, id: string, value: string) => { const node = h.byId(id); node.value = value; node.dispatch("change"); };
const box = (h: any, label: string, checked = true) => { const node = h.document.body.querySelectorAll("input").find((n: any) => n.getAttribute("aria-label") === label); expect(node, label).toBeDefined(); node.checked = checked; node.dispatch("change"); };

describe("协作团队列表", () => {
  test("lists name, coordinator, member count, badges and the remembered trial", async () => {
    const h = await open(undefined, [team(), team({ teamId: "55555555-5555-4555-8555-555555555555", name: "关闭团队", enabled: false, policy: { restrictCalls: false, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: false } })]);
    h.window.localStorage = { getItem: () => JSON.stringify({ [TEAM]: { taskId: TASK, at: Date.UTC(2026, 9, 9) } }), setItem() {} };
    await h.page.refresh(); await flush();
    const text = h.page.node.textContent as string;
    for (const part of ["PM 团队", "协调", "1 个", "已启用", "限定调用", "已停用", "不限定"]) expect(text).toContain(part);
    expect(h.page.node.querySelectorAll("a").some((a: any) => a.getAttribute("href") === "#tasks/" + TASK)).toBe(true);
    expect(() => { h.button("编辑 PM 团队"); h.button("试运行 PM 团队"); h.button("删除 PM 团队"); }).not.toThrow();
    h.dispose();
  });
  test("delete asks first and sends DELETE by id", async () => {
    const h = await open();
    await click(h, "删除 PM 团队"); expect(writes(h)).toHaveLength(0);
    await click(h, "取消"); expect(writes(h)).toHaveLength(0);
    await click(h, "删除 PM 团队"); await click(h, "确认删除");
    expect(writes(h)).toEqual([{ path: "/teams/" + TEAM, options: { method: "DELETE", body: { expectedRevision: 2 } } }]); h.dispose();
  });
});

describe("团队校验", () => {
  const agents = agentRows().map(parseAgent), base = () => ({ ...emptyTeamDraft(), name: "T", coordinator: ref("agent_c"), members: [{ ...member("agent_r", "研究") }] });
  test("each rule has its own message", () => {
    expect(validateTeamDraft({ ...base(), coordinator: null }, agents, OWNER)).toContain("协调者");
    expect(validateTeamDraft({ ...base(), members: [member("agent_r", "研究"), member("agent_w", "研究")] }, agents, OWNER)).toContain("角色名不能重复");
    expect(validateTeamDraft({ ...base(), members: [member("agent_c", "协调")] }, agents, OWNER)).toContain("协调者不能同时是成员");
    expect(validateTeamDraft({ ...base(), members: [member("agent_r", "甲"), member("agent_r", "乙")] }, agents, OWNER)).toContain("不能重复加入");
    expect(validateTeamDraft({ ...base(), members: [] }, agents, OWNER)).toContain("1 到 12");
    expect(validateTeamDraft({ ...base(), coordinator: ref("agent_x") }, agents, OWNER)).toContain("本地");
    expect(validateTeamDraft({ ...base(), policy: { ...base().policy, maxChildrenPerTask: 4 } }, agents, OWNER)).toContain("1–3");
    expect(validateTeamDraft({ ...base(), policy: { ...base().policy, maxDepth: 3 } }, agents, OWNER)).toContain("1–2");
    expect(validateTeamDraft({ ...base(), members: [member("agent_r", "研究", { suggestedWaitSeconds: 601 })] }, agents, OWNER)).toContain("1–600");
    expect(validateTeamDraft(base(), agents, OWNER)).toBeNull();
  });
  test("runtime warning compares coordinator to the sum of member limits and to 600 s", () => {
    const [c, r, w] = agents;
    expect(runtimeWarning(c, [member("agent_r", "a"), member("agent_w", "b")], agents, OWNER)).toBe("协调者单任务上限 300 秒低于成员上限之和 800 秒，多级调用可能先于子任务超时");
    expect(runtimeWarning(r, [], agents, OWNER)).toContain("低于 600 秒");
    expect(runtimeWarning(undefined, [], agents, OWNER)).toBe(""); void w;
  });
  test("teamsOfAgent and strict parse", () => {
    expect(teamsOfAgent([parseTeam(team())], "agent_r")[0]!.role).toBe("研究");
    expect(teamsOfAgent([parseTeam(team())], "agent_c")[0]!.role).toBe("协调者");
    expect(() => parseTeam({ ...team(), members: "x" })).toThrow();
  });
  test("grant gaps cover only caller groups holding the coordinator, skip owned members and flag unusable ones", () => {
    const names = (r: { agentId: string }) => r.agentId;
    const fact = (agentId: string, extra: Record<string, unknown>) => ({ ...ref(agentId), visible: true, ownedByCaller: false, groupIds: [], ...extra });
    const facts = { groups: [{ groupId: "g1", name: "研发" }, { groupId: "g2", name: "运营" }, { groupId: "g3", name: "全开" }], grants: [
      fact("agent_c", { groupIds: ["g1", "g3", "gX"] }), fact("agent_r", { groupIds: ["g3"] }), fact("agent_w", { ownedByCaller: true }), fact("agent_x", { visible: false })] };
    const draft = { ...base(), members: [member("agent_r", "研究"), member("agent_w", "写作"), member("agent_x", "外部")] };
    const result = grantGaps(draft as any, facts, names);
    expect(result.gaps.map(gap => gap.groupId + ":" + gap.member)).toEqual(["g1:agent_r"]);
    expect(result.unusable).toEqual(["agent_x"]);
  });
});

describe("团队编辑器", () => {
  async function create(h: any) {
    await click(h, "新建团队");
    h.input("team-name", "  新团队 ");
    choose(h, "team-coordinator", "agent_c");
    choose(h, "team-add-agent", "0"); await click(h, "添加成员");
    h.input("team-member-0-role", " 研究 "); h.input("team-member-0-brief", "做调研");
    h.input("team-member-0-wait", "120");
  }
  test("the save button validates before any request", async () => {
    const h = await open();
    await click(h, "新建团队"); await click(h, "保存团队"); expect(h.page.node.textContent).toContain("请填写团队名称");
    h.input("team-name", "T"); await click(h, "保存团队"); expect(h.page.node.textContent).toContain("请选择协调者");
    choose(h, "team-coordinator", "agent_c"); await click(h, "保存团队"); expect(h.page.node.textContent).toContain("1 到 12");
    expect(writes(h)).toHaveLength(0); h.dispose();
  });
  test("the member picker excludes the coordinator and offers granted foreign Agents with the owner", async () => {
    const h = await open();
    await click(h, "新建团队"); choose(h, "team-coordinator", "agent_c");
    const labels = h.byId("team-add-agent").options.map((o: any) => o.textContent);
    expect(labels).toContain("研究员"); expect(labels).toContain("写作员"); expect(labels).toContain("外部（外部 A2A）"); expect(labels).toContain("外援（来自 乙）");
    expect(labels).not.toContain("协调"); h.dispose();
  });
  test("coordinator below the member sum shows the exact warning", async () => {
    const h = await open();
    await click(h, "新建团队"); choose(h, "team-coordinator", "agent_c");
    choose(h, "team-add-agent", "0"); await click(h, "添加成员"); choose(h, "team-add-agent", "0"); await click(h, "添加成员");
    expect(h.page.node.textContent).toContain("协调者单任务上限 300 秒低于成员上限之和 800 秒，多级调用可能先于子任务超时"); h.dispose();
  });
  test("create posts the exact body and then loads the preview", async () => {
    const saved = team({ revision: 1, name: "新团队", members: [member("agent_r", "研究", { brief: "做调研", suggestedWaitSeconds: 120 })] });
    const h2 = await open((path, options) => path === "/teams" && options?.method === "POST" ? saved : path === "/teams/" + TEAM + "/preview" ? { coordinator: "COORD TEXT", members: { agent_r: "MEMBER TEXT" } } : undefined, []);
    await create(h2); await click(h2, "保存团队");
    expect(writes(h2)[0]).toEqual({ path: "/teams", options: { method: "POST", body: {
      name: "新团队", description: "", enabled: true, coordinator: ref("agent_c"),
      members: [{ ref: ref("agent_r"), role: "研究", brief: "做调研", whenToCall: "", expectedOutputs: "", suggestedWaitSeconds: 120 }],
      policy: { restrictCalls: true, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: false }, instructionsAddendum: "",
    } } });
    const text = h2.page.node.textContent as string;
    expect(text).toContain("COORD TEXT"); expect(text).toContain("MEMBER TEXT"); expect(text).toContain("成员 研究（研究员）");
    h2.dispose();
  });
  test("edit patches with expectedRevision and a 409 asks for a reload", async () => {
    const h = await open((path, options) => { if (options?.method === "PATCH") throw Object.assign(new Error("conflict"), { status: 409, code: "revision_conflict" }); return undefined; });
    await click(h, "编辑 PM 团队"); h.input("team-name", "改名"); await click(h, "保存团队");
    expect(writes(h)[0]!.path).toBe("/teams/" + TEAM); expect(writes(h)[0]!.options.body.expectedRevision).toBe(2);
    expect(h.page.node.textContent).toContain("请重新读取最新版本后再保存"); expect(h.button("重新读取最新版本").hidden).toBe(false);
    expect(h.page.isDirty()).toBe(true); h.dispose();
  });
  test("member skills drawer mounts the picker and applies for that Agent only", async () => {
    const h = await open((path, options) => path === "/agents/agent_r/skills/apply" ? { agentId: "agent_r", revision: 4, skills: [pin], installed: [pin], reused: [] } : undefined);
    await click(h, "编辑 PM 团队");
    expect(h.page.node.textContent).toContain("1 项：search");
    await click(h, "选技能 研究员");
    expect(h.calls.some((c: any) => c.path.includes("/agents/agent_r/skill-sources/scan?"))).toBe(true);
    box(h, "选择 search"); await click(h, "应用到 研究员");
    expect(writes(h)).toEqual([{ path: "/agents/agent_r/skills/apply", options: { method: "POST", body: { expectedRevision: 3, sources: [{ rootId: "projects", relativePath: "kit/search", digest }], retained: [] } } }]);
    h.dispose();
  });
  test("batch assignment applies per selected member, keeps existing skills and reports one failure", async () => {
    const h = await open((path, options) => {
      if (path === "/agents/agent_r/skills/apply") return { agentId: "agent_r", revision: 4, skills: [pin], installed: [pin], reused: [] };
      if (path === "/agents/agent_w/skills/apply") throw Object.assign(new Error("源已变化"), { status: 409, code: "source_changed" });
      return undefined;
    }, [team({ members: [member("agent_r", "研究"), member("agent_w", "写作")] })]);
    await click(h, "编辑 PM 团队"); await click(h, "批量分配技能");
    expect(h.calls.some((c: any) => c.path.includes("/agents/agent_r/skill-sources/scan?"))).toBe(true);
    box(h, "选择 search"); await click(h, "分配给所选成员");
    expect(writes(h).map((c: any) => c.path)).toEqual(["/agents/agent_r/skills/apply", "/agents/agent_w/skills/apply"]);
    expect(writes(h)[0]!.options.body.sources).toHaveLength(1);
    const text = h.page.node.textContent as string;
    expect(text).toContain("研究员：成功"); expect(text).toContain("写作员：source_changed"); h.dispose();
  });
  const grantFact = (agentId: string, extra: Record<string, unknown> = {}) => ({ ...ref(agentId), visible: true, ownedByCaller: false, groupIds: [], ...extra });
  const grantsHandler = (facts: unknown) => (path: string) => path.startsWith("/api/auth/v1/agent-grants?agents=") ? facts : undefined;
  test("grant check asks the participant endpoint and lists the gap with a link to the groups page", async () => {
    const h = await open(grantsHandler({ groups: [{ groupId: "g1", name: "研发" }], grants: [grantFact("agent_c", { groupIds: ["g1"] }), grantFact("agent_r")] }));
    await click(h, "编辑 PM 团队"); await click(h, "检查授权");
    expect(h.calls.some((c: any) => c.path === "/api/auth/v1/agent-grants?agents=" + encodeURIComponent(OWNER + "/agent_c") + "," + encodeURIComponent(OWNER + "/agent_r"))).toBe(true);
    expect(h.calls.some((c: any) => c.path === "/groups")).toBe(false);
    expect(h.page.node.textContent).toContain("组 研发 可用协调者但不可用成员 研究员");
    expect(h.page.node.querySelectorAll("a").some((a: any) => a.getAttribute("href") === "#groups")).toBe(true); h.dispose();
  });
  test("grant check reports no gap when the member is granted to the same group", async () => {
    const h = await open(grantsHandler({ groups: [{ groupId: "g1", name: "研发" }], grants: [grantFact("agent_c", { groupIds: ["g1"] }), grantFact("agent_r", { groupIds: ["g1"] })] }));
    await click(h, "编辑 PM 团队"); await click(h, "检查授权");
    expect(h.page.node.textContent).toContain("未发现缺口"); expect(h.page.node.textContent).not.toContain("可用协调者但不可用成员"); h.dispose();
  });
  test("grant check flags a member the caller cannot use", async () => {
    const h = await open(grantsHandler({ groups: [], grants: [grantFact("agent_c"), grantFact("agent_r", { visible: false })] }));
    await click(h, "编辑 PM 团队"); await click(h, "检查授权");
    expect(h.page.node.textContent).toContain("研究员：你当前不能使用该 Agent"); h.dispose();
  });
  test("grant check refuses an off-shape response", async () => {
    const h = await open(grantsHandler({ groups: "x" }));
    await click(h, "编辑 PM 团队"); await click(h, "检查授权");
    expect(h.page.node.textContent).toContain("格式异常"); h.dispose();
  });
  test("preview refresh re-reads and renders both texts", async () => {
    let n = 0;
    const h = await open(path => path === "/teams/" + TEAM + "/preview" ? { coordinator: "C" + ++n, members: { agent_r: "M" + n } } : undefined);
    await click(h, "编辑 PM 团队"); expect(h.page.node.textContent).toContain("C1"); await click(h, "刷新预览");
    expect(h.page.node.textContent).toContain("C2"); expect(h.page.node.textContent).toContain("M2"); h.dispose();
  });
  test("trial posts a personal task with the coordinator revision and navigates", async () => {
    const h = await open((path, options) => path === "/api/auth/v1/personal-tasks" && options?.method === "POST" ? { request: { requestId: TASK } } : undefined);
    const store = new Map<string, string>(); h.window.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
    await click(h, "编辑 PM 团队"); await click(h, "试运行");
    const post = writes(h).find((c: any) => c.path === "/api/auth/v1/personal-tasks")!;
    expect(post.options.body).toMatchObject({ agent: { ownerAccountId: OWNER, agentId: "agent_c", revision: 3 }, input: "请用本团队完成一次演练：说明你将如何分工，并向每个成员发起一次最小调用。" });
    expect(typeof post.options.body.idempotencyKey).toBe("string");
    expect(h.navigations).toEqual(["#tasks/" + TASK]);
    expect(JSON.parse([...store.values()][0]!)[TEAM].taskId).toBe(TASK); h.dispose();
  });
  test("trial shows the refusal when the account cannot run tasks", async () => {
    const h = await open((path, options) => { if (options?.method === "POST") throw Object.assign(new Error("denied"), { status: 403, code: "operator_required" }); return undefined; });
    await click(h, "编辑 PM 团队"); await click(h, "试运行");
    expect(h.page.node.textContent).toContain("不能创建个人任务"); expect(h.navigations).toEqual([]); h.dispose();
  });
});
