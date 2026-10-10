import { describe, test, expect } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";
import { fakeAgent } from "./support/app-harness.ts";
import {
  autoRoleName, confirmationText, dutySummary, optionRange, parseCheck, parseLimits, parseTeam, rulesSummary, runLabel, teamPurpose, teamsOfAgent, validateTeamDraft, emptyTeamDraft,
} from "../../src/admin/console/client/features/teams/model.ts";
import { parseAgent } from "../../src/admin/console/client/features/agents/model.ts";

const OWNER = "11111111-1111-4111-8111-111111111111", FOREIGN = "22222222-2222-4222-8222-222222222222";
const TASK = "33333333-3333-4333-8333-333333333333", TEAM = "44444444-4444-4444-8444-444444444444", TEAM2 = "55555555-5555-4555-8555-555555555555";
const profile = (intro: string) => ({ portrait: "engineering", specialty: "", tagline: "", intro, example: "" });
const limits = (maxTaskRuntimeSeconds: number | null) => ({ maxConcurrentTasks: null, maxChildAgentsPerTask: null, maxTaskRuntimeSeconds, maxChildRuntimeSeconds: null, maxToolCallsPerTask: null });
const agentRows = () => [
  fakeAgent({ agentId: "agent_c", displayName: "协调", limits: limits(300), serviceProfile: profile("统筹分工并汇总") }),
  fakeAgent({ agentId: "agent_r", displayName: "研究员", limits: limits(400), serviceProfile: profile("做资料调研") }),
  fakeAgent({ agentId: "agent_w", displayName: "写作员", limits: limits(400) }),
  fakeAgent({ agentId: "agent_x", displayName: "外部", kind: "a2a", modelId: "a2a:remote", a2aCardUrl: "https://x.example/card.json" }),
];
const ref = (agentId: string, ownerAccountId = OWNER) => ({ ownerAccountId, agentId });
const member = (agentId: string, role: string, extra: Record<string, unknown> = {}) => ({ ref: ref(agentId), role, brief: "", whenToCall: "", expectedOutputs: "", suggestedWaitSeconds: null, ...extra });
const policy = (extra: Record<string, unknown> = {}) => ({ restrictCalls: true, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: false, ...extra });
const team = (extra: Record<string, unknown> = {}) => ({ teamId: TEAM, name: "PM 团队", description: "", enabled: true, coordinator: ref("agent_c"), members: [member("agent_r", "研究")], policy: policy(), instructionsAddendum: "", revision: 2, createdAt: 1, updatedAt: 1, ...extra });
const ready = (revision = 2, warnings: unknown[] = []) => ({ revision, status: "ready", blocking: [], warnings });
const teamLimits = { maxChildrenPerTask: 4, maxDepth: 2, maxMembers: 12, ceilings: { maxChildrenPerTask: 12, maxDepth: 4 } };
const checkPath = (id: string) => "/api/auth/v1/teams/" + id + "/check";
const runsPath = (id: string) => "/api/auth/v1/personal-tasks?teamId=" + id + "&limit=10";

type Handler = (path: string, options: any) => unknown;
async function open(handler?: Handler, teams: unknown[] = [team()], routeId?: string) {
  const h = await featureHarness("./features/teams/index.ts", "createTeamsPage", async (path, options) => {
    const custom = handler?.(path, options); if (custom !== undefined) return custom;
    if (path === "/agents") return agentRows();
    if (path === "/teams" && !options?.method) return teams;
    if (path === "/api/auth/v1/agents") return [{ ownerAccountId: FOREIGN, agentId: "agent_f", name: "外援", ownerDisplayName: "乙", kind: "local", revision: 1, serviceProfile: profile("外部支援") }];
    if (path === "/api/auth/v1/teams/limits") return teamLimits;
    if (/^\/api\/auth\/v1\/teams\/[^/]+\/check$/.test(path)) return ready();
    if (path.startsWith("/api/auth/v1/personal-tasks?teamId=")) return [];
    return {};
  }, false, [routeId], OWNER);
  await h.page.refresh(); await flush(); return h;
}
const writes = (h: any) => h.calls.filter((c: any) => c.options?.method && c.options.method !== "GET");
const click = async (h: any, text: string) => { h.button(text).click(); await flush(); };
const choose = (h: any, id: string, value: string) => { const node = h.byId(id); node.value = value; node.dispatch("change"); };
const text = (h: any): string => h.page.node.textContent;
const memberRow = (h: any, name: string) => h.page.node.querySelectorAll("button").find((b: any) => b.getAttribute("aria-label") === "选择成员 " + name);
const optionLabels = (h: any, id: string): string[] => h.byId(id).options.map((o: any) => o.textContent);
const conflict = (code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(code), { status: 409, code, ...extra });
const foldOf = (h: any, className: string) => h.page.node.querySelectorAll("details").find((d: any) => d.className === className);

describe("团队列表", () => {
  test("rows show name, purpose, coordinator, member count and lazily loaded readiness", async () => {
    const closed = team({ teamId: TEAM2, name: "关闭团队", enabled: false, description: "只在周五用" });
    const h = await open(path => path === checkPath(TEAM) ? ready(2, [{ code: "capability_missing", target: { kind: "team" }, message: "x" }]) : undefined, [team(), closed]);
    const body = text(h);
    for (const part of ["协作团队", "PM 团队", "统筹分工并汇总", "协调者 协调", "1 位成员", "可运行 · 1 条提醒", "关闭团队", "只在周五用", "已停用"]) expect(body).toContain(part);
    expect(h.byId("team-count").textContent).toBe("2");
    expect(h.calls.filter((c: any) => c.path === checkPath(TEAM))).toHaveLength(1);
    expect(h.calls.some((c: any) => c.path === "/api/auth/v1/teams/limits")).toBe(true);
    // The table header of the old list is gone: rows are cards.
    expect(h.page.node.querySelectorAll("table")).toHaveLength(0);
    h.dispose();
  });
  test("a failed check shows 未能检查, and a later filter change does not ask again", async () => {
    const h = await open(path => { if (path === checkPath(TEAM)) throw Object.assign(new Error("down"), { status: 503, code: "unavailable" }); return undefined; });
    expect(text(h)).toContain("未能检查");
    choose(h, "team-status-filter", "all"); choose(h, "team-status-filter", "disabled"); choose(h, "team-status-filter", "all");
    expect(h.calls.filter((c: any) => c.path === checkPath(TEAM))).toHaveLength(1);
    h.dispose();
  });
  test("the status filter and search narrow the rows", async () => {
    const blocked = team({ teamId: TEAM2, name: "阻断团队" });
    const h = await open(path => path === checkPath(TEAM2) ? { revision: 2, status: "blocked", blocking: [{ code: "no_members", target: { kind: "field", field: "members" }, message: "团队还没有成员" }], warnings: [] } : undefined, [team(), blocked, team({ teamId: "66666666-6666-4666-8666-666666666666", name: "停用团队", enabled: false })]);
    const names = () => h.page.node.querySelectorAll("article").map((a: any) => a.querySelector("strong").textContent);
    expect(names()).toEqual(["PM 团队", "阻断团队", "停用团队"]);
    choose(h, "team-status-filter", "blocked"); expect(names()).toEqual(["阻断团队"]);
    choose(h, "team-status-filter", "ready"); expect(names()).toEqual(["PM 团队"]);
    choose(h, "team-status-filter", "disabled"); expect(names()).toEqual(["停用团队"]);
    choose(h, "team-status-filter", "all"); h.input("team-search", "阻断"); expect(names()).toEqual(["阻断团队"]);
    h.input("team-search", "不存在"); expect(text(h)).toContain("没有匹配的团队");
    h.dispose();
  });
  test("运行 opens the team page, 打开 too, and 新建团队 goes to #teams/new", async () => {
    const h = await open();
    const row = h.page.node.querySelector("[data-team-id=" + TEAM + "]");
    row.querySelectorAll("button").find((b: any) => b.textContent === "运行").click();
    row.querySelectorAll("button").find((b: any) => b.textContent === "打开").click();
    await click(h, "新建团队");
    expect(h.navigations).toEqual(["#teams/" + TEAM, "#teams/" + TEAM, "#teams/new"]);
    h.dispose();
  });
  test("运行 leaves the cursor in the run box of the page it opens", async () => {
    const h = await open();
    h.page.node.querySelector("[data-team-id=" + TEAM + "]").querySelectorAll("button").find((b: any) => b.textContent === "运行").click();
    // The shell remounts the feature for the new hash; mount a second page of the same bundle the way it does.
    const next = h.window.testFeatureFactory(h.context, TEAM); h.document.body.append(next.node); await next.refresh(); await flush();
    expect(h.document.activeElement?.id).toBe("team-run-input");
    h.dispose();
  });
  test("an empty account gets one sentence and a create button, and no table header", async () => {
    const h = await open(undefined, []);
    expect(text(h)).toContain("还没有协作团队"); expect(h.page.node.querySelectorAll("article")).toHaveLength(0); expect(h.page.node.querySelectorAll("th")).toHaveLength(0);
    h.page.node.querySelectorAll("button").filter((b: any) => b.textContent === "新建团队").at(-1).click();
    expect(h.navigations.at(-1)).toBe("#teams/new"); h.dispose();
  });
  test("an unknown team id says so and offers the list", async () => {
    const h = await open(undefined, [team()], "77777777-7777-4777-8777-777777777777");
    expect(text(h)).toContain("未找到这个团队"); await click(h, "返回列表"); expect(h.navigations).toEqual(["#teams"]); h.dispose();
  });
});

describe("团队页：新建", () => {
  test("coordinator and member, auto role, inheritance hint, save and enable", async () => {
    const saved = team({ revision: 1, name: "新团队", members: [member("agent_r", "研究员")] });
    const h = await open((path, options) => path === "/teams" && options?.method === "POST" ? saved : path === checkPath(TEAM) ? ready(1) : undefined, [], "new");
    const hashes: string[] = []; h.context.replaceSubviewHash = (hash: string) => hashes.push(hash);
    expect(text(h)).toContain("保存后可运行"); expect(h.button("运行任务").disabled).toBe(true);
    h.input("team-name", "  新团队 ");
    choose(h, "team-coordinator", "agent_c"); expect(text(h)).toContain("能力：统筹分工并汇总");
    choose(h, "team-add-agent", "0"); await click(h, "添加成员");
    // The role defaults to the Agent's name; with no team-specific brief the duty is inherited and says where from.
    expect((h.byId("team-member-role") as any).value).toBe("研究员");
    expect(text(h)).toContain("继承：做资料调研"); expect(text(h)).toContain("来源：继承能力说明（做资料调研）");
    h.input("team-addendum", "先问题单，后回帖");
    await click(h, "保存并启用");
    expect(writes(h)).toEqual([{ path: "/teams", options: { method: "POST", body: {
      name: "新团队", description: "", enabled: true, coordinator: ref("agent_c"),
      members: [{ ref: ref("agent_r"), role: "研究员", brief: "", whenToCall: "", expectedOutputs: "", suggestedWaitSeconds: null }],
      policy: policy(), instructionsAddendum: "先问题单，后回帖",
    } } }]);
    expect(hashes).toEqual(["#teams/" + TEAM]);
    expect(h.calls.some((c: any) => c.path === checkPath(TEAM))).toBe(true);
    expect(h.page.isDirty()).toBe(false); expect(text(h)).toContain("v1"); expect(text(h)).toContain("已保存。");
    h.dispose();
  });
  test("a second member with the same name gets a numbered role; the picker excludes coordinator and offers granted foreign Agents", async () => {
    const h = await open(undefined, [], "new");
    choose(h, "team-coordinator", "agent_c");
    const labels = optionLabels(h, "team-add-agent");
    for (const label of ["研究员", "写作员", "外部（外部 A2A）", "外援（来自 乙）"]) expect(labels).toContain(label);
    expect(labels).not.toContain("协调");
    choose(h, "team-add-agent", "0"); await click(h, "添加成员");
    expect(autoRoleName("研究员", ["研究员"])).toBe("研究员 2"); expect(autoRoleName("  研究员 ", ["研究员", "研究员 2"])).toBe("研究员 3");
    expect(autoRoleName("x".repeat(80), [])).toHaveLength(60);
    h.dispose();
  });
  test("saving validates before any request", async () => {
    const h = await open(undefined, [], "new");
    await click(h, "保存并启用"); expect(text(h)).toContain("请填写团队名称");
    h.input("team-name", "T"); await click(h, "保存并启用"); expect(text(h)).toContain("请选择协调者");
    choose(h, "team-coordinator", "agent_c"); await click(h, "保存并启用"); expect(text(h)).toContain("1 到 12");
    expect(writes(h)).toHaveLength(0); h.dispose();
  });
});

describe("团队页：已有团队", () => {
  test("dirty blocks the run with a reason, and saving state is reflected in the head", async () => {
    const h = await open(undefined, [team()], TEAM);
    expect(text(h)).toContain("可运行"); expect(text(h)).toContain("v2");
    h.input("team-run-input", "做一次调研"); expect(h.button("运行任务").disabled).toBe(false);
    h.input("team-name", "改名"); expect(h.button("运行任务").disabled).toBe(true); expect(text(h)).toContain("先保存再运行");
    expect(h.page.isDirty()).toBe(true); h.dispose();
  });
  test("a blocking check disables the run with its first message and shows next to the member; warnings are amber", async () => {
    const blocked = { revision: 2, status: "blocked", blocking: [
      { code: "member_unavailable", target: { kind: "member", ref: ref("agent_r") }, message: "成员「研究」对应的 Agent 不可用" },
      { code: "coordinator_invalid", target: { kind: "field", field: "coordinator", ref: ref("agent_c") }, message: "协调者无效" }],
    warnings: [{ code: "capability_missing", target: { kind: "member", ref: ref("agent_r") }, message: "成员「研究」尚未填写能力说明" }] };
    const h = await open(path => path === checkPath(TEAM) ? blocked : undefined, [team()], TEAM);
    h.input("team-run-input", "做一次调研");
    expect(h.button("运行任务").disabled).toBe(true); expect(text(h)).toContain("有阻断");
    const reason = h.page.node.querySelector(".team-run-reason"); expect(reason.textContent).toBe("成员「研究」对应的 Agent 不可用");
    const marks = h.page.node.querySelectorAll(".team-check-mark");
    expect(marks.some((m: any) => m.className.includes("blocking") && m.textContent === "成员「研究」对应的 Agent 不可用")).toBe(true);
    expect(marks.some((m: any) => m.className.includes("blocking") && m.textContent === "协调者无效")).toBe(true);
    expect(marks.some((m: any) => m.className.includes("warning") && m.textContent.includes("尚未填写能力说明"))).toBe(true);
    // Member marks live inside the member row, not in a separate check panel.
    expect(memberRow(h, "研究员").querySelectorAll(".team-check-mark").length).toBeGreaterThan(0);
    expect(h.calls.filter((c: any) => c.path === checkPath(TEAM))).toHaveLength(1);
    h.dispose();
  });
  test("a disabled team cannot run and the reason says so", async () => {
    const h = await open(path => path === checkPath(TEAM) ? { revision: 2, status: "disabled", blocking: [{ code: "team_disabled", target: { kind: "team" }, message: "团队已停用，启用后才能运行。" }], warnings: [] } : undefined, [team({ enabled: false })], TEAM);
    h.input("team-run-input", "x"); expect(h.button("运行任务").disabled).toBe(true); expect(text(h)).toContain("团队已停用，启用后才能运行。"); expect(text(h)).toContain("已停用"); h.dispose();
  });
  test("switching members keeps each member's draft", async () => {
    const h = await open(undefined, [team({ members: [member("agent_r", "研究"), member("agent_w", "写作")] })], TEAM);
    expect((h.byId("team-member-role") as any).value).toBe("研究");
    h.input("team-member-role", "资深研究"); h.input("team-member-brief", "负责找证据");
    memberRow(h, "写作员").click();
    expect((h.byId("team-member-role") as any).value).toBe("写作");
    h.input("team-member-brief", "负责成文"); expect(text(h)).toContain("来源：本队覆盖");
    memberRow(h, "研究员").click();
    expect((h.byId("team-member-role") as any).value).toBe("资深研究"); expect((h.byId("team-member-brief") as any).value).toBe("负责找证据");
    expect(text(h)).toContain("负责成文");
    await click(h, "保存更改");
    const members = writes(h)[0].options.body.members;
    expect(members.map((m: any) => [m.role, m.brief])).toEqual([["资深研究", "负责找证据"], ["写作", "负责成文"]]);
    h.dispose();
  });
  test("an inherited duty reads 继承：…; the optional fields sit in a fold; managing skills links to the Agent; move and remove work", async () => {
    const h = await open(undefined, [team({ members: [member("agent_r", "研究"), member("agent_w", "写作")] })], TEAM);
    expect(text(h)).toContain("继承：做资料调研"); expect(text(h)).toContain("继承：" + "尚未填写能力说明");
    const fold = h.page.node.querySelector(".team-member-detail").querySelector("details");
    expect(fold.textContent).toContain("调用时机"); expect(fold.textContent).toContain("期望产出"); expect(fold.textContent).toContain("建议等待");
    expect(h.page.node.querySelectorAll("a").some((a: any) => a.getAttribute("href") === "#agents/agent_r" && a.textContent === "管理技能")).toBe(true);
    await click(h, "下移"); expect(h.page.node.querySelectorAll(".team-member-row")[1].textContent).toContain("研究");
    await click(h, "移除"); expect(memberRow(h, "研究员")).toBeUndefined(); expect(memberRow(h, "写作员")).toBeDefined();
    expect(h.page.isDirty()).toBe(true); h.dispose();
  });
  test("the advanced fold summarises the effective rules and takes its ranges from /teams/limits", async () => {
    const h = await open(undefined, [team()], TEAM);
    const summary = () => h.page.node.querySelectorAll("summary").find((s: any) => s.textContent.startsWith("高级设置")).textContent;
    expect(summary()).toBe("高级设置 · 限定调用 开 · 成员互调 关 · 子调用 4 / 深度 2（默认）");
    expect(optionLabels(h, "team-max-children")).toEqual(["默认", "1", "2", "3", "4"]); expect(optionLabels(h, "team-max-depth")).toEqual(["默认", "1", "2"]);
    h.byId("team-restrict").checked = false; h.byId("team-restrict").dispatch("change");
    h.byId("team-member-to-member").checked = true; h.byId("team-member-to-member").dispatch("change");
    choose(h, "team-max-children", "3");
    expect(summary()).toBe("高级设置 · 限定调用 关 · 成员互调 开 · 子调用 3 / 深度 2");
    h.dispose();
  });
  test("a stored value above the global setting stays selectable and a missing limits answer offers only the default", async () => {
    const h = await open(undefined, [team({ policy: policy({ maxChildrenPerTask: 6 }) })], TEAM);
    expect(optionLabels(h, "team-max-children")).toEqual(["默认", "1", "2", "3", "4", "5", "6"]); expect(h.byId("team-max-children").value).toBe("6"); h.dispose();
    const none = await open(path => { if (path === "/api/auth/v1/teams/limits") throw Object.assign(new Error("x"), { status: 503, code: "unavailable" }); return undefined; }, [team()], TEAM);
    expect(optionLabels(none, "team-max-children")).toEqual(["默认"]); expect(text(none)).toContain("全局上限暂时读取失败"); none.dispose();
  });
  test("the injection preview loads the saved revision only when its fold opens", async () => {
    const h = await open(path => path.startsWith("/api/auth/v1/teams/" + TEAM + "/preview") ? { revision: 2, coordinator: { ref: ref("agent_c"), text: "COORD TEXT" }, members: [{ ref: ref("agent_r"), role: "研究", text: "MEMBER TEXT" }] } : undefined, [team()], TEAM);
    expect(h.calls.some((c: any) => c.path.includes("/preview"))).toBe(false);
    const fold = foldOf(h, "team-preview-fold"); fold.open = true; fold.dispatch("toggle"); await flush();
    expect(h.calls.filter((c: any) => c.path.includes("/preview")).map((c: any) => c.path)).toEqual(["/api/auth/v1/teams/" + TEAM + "/preview?revision=2"]);
    expect(text(h)).toContain("COORD TEXT"); expect(text(h)).toContain("MEMBER TEXT"); expect(text(h)).toContain("成员 研究（研究员）");
    fold.dispatch("toggle"); await flush(); expect(h.calls.filter((c: any) => c.path.includes("/preview"))).toHaveLength(1);
    h.dispose();
  });
  test("running posts the saved team revision with the coordinator and goes to the collaboration tab", async () => {
    const h = await open((path, options) => path === "/api/auth/v1/personal-tasks" && options?.method === "POST" ? { request: { requestId: TASK } } : undefined, [team()], TEAM);
    h.input("team-run-input", "  调研竞品  "); await click(h, "运行任务");
    const post = writes(h).find((c: any) => c.path === "/api/auth/v1/personal-tasks")!;
    expect(post.options.body).toMatchObject({ agent: { ownerAccountId: OWNER, agentId: "agent_c", revision: 3 }, input: "调研竞品", team: { teamId: TEAM, revision: 2 } });
    expect(typeof post.options.body.idempotencyKey).toBe("string");
    expect(h.navigations).toEqual(["#tasks/" + TASK + "/collab"]); h.dispose();
  });
  test("an uncertain failure keeps the idempotency key for the same submit; a refusal is shown", async () => {
    let attempts = 0;
    const h = await open((path, options) => { if (path === "/api/auth/v1/personal-tasks" && options?.method === "POST") { attempts++; if (attempts === 1) throw Object.assign(new Error("net"), { status: 502, code: "request_failed" }); throw Object.assign(new Error("denied"), { status: 403, code: "operator_required" }); } return undefined; }, [team()], TEAM);
    h.input("team-run-input", "x"); await click(h, "运行任务"); expect(text(h)).toContain("任务未能创建"); await click(h, "运行任务");
    const keys = writes(h).map((c: any) => c.options.body.idempotencyKey); expect(keys[0]).toBe(keys[1]);
    expect(text(h)).toContain("不能创建个人任务"); expect(h.navigations).toEqual([]); h.dispose();
  });
  test("a stale team revision answer from the host is shown, not hidden", async () => {
    const h = await open((path, options) => { if (path === "/api/auth/v1/personal-tasks" && options?.method === "POST") throw conflict("team_unavailable", { message: "团队已变化，请重新读取" }); return undefined; }, [team()], TEAM);
    h.input("team-run-input", "x"); await click(h, "运行任务"); expect(text(h)).toContain("任务未能创建"); h.dispose();
  });
  test("recent runs list state, time, revision and a link to the collaboration tab; unknown reads 未知", async () => {
    const run = (id: string, status: string, revision: number | null, extra: Record<string, unknown> = {}) => ({ request: { requestId: id, createdAt: Date.UTC(2026, 9, 9), ...(revision === null ? {} : { team: { ownerAccountId: OWNER, teamId: TEAM, revision, name: "PM 团队" } }) }, status, ...extra });
    const R2 = "88888888-8888-4888-8888-888888888888";
    const h = await open(path => path === runsPath(TEAM) ? [run(TASK, "completed", 2), run(R2, "unknown", 1), run("99999999-9999-4999-8999-999999999999", "running", null, { attention: "reply" })] : undefined, [team()], TEAM);
    const items = h.page.node.querySelectorAll(".team-run");
    expect(items).toHaveLength(3);
    expect(items[0].textContent).toContain("运行已结束"); expect(items[0].textContent).toContain("v2");
    expect(items[1].textContent).toContain("未知"); expect(items[1].textContent).toContain("v1");
    expect(items[2].textContent).toContain("待回复"); expect(items[2].textContent).toContain("版本未记录");
    const hrefs = items.map((item: any) => item.querySelector("a").getAttribute("href"));
    expect(hrefs[0]).toBe("#tasks/" + TASK + "/collab");
    items[0].querySelector("a").click(); expect(h.navigations).toEqual(["#tasks/" + TASK + "/collab"]);
    h.dispose();
  });
  test("recent runs say so when empty or unreadable", async () => {
    const empty = await open(undefined, [team()], TEAM); expect(text(empty)).toContain("还没有运行记录"); empty.dispose();
    const bad = await open(path => { if (path === runsPath(TEAM)) throw Object.assign(new Error("x"), { status: 500, code: "request_failed" }); return undefined; }, [team()], TEAM);
    expect(text(bad)).toContain("运行记录暂时无法读取"); bad.dispose();
  });
  test("widening the call policy asks, and a confirmed resend carries the server's keys", async () => {
    let first = true;
    const items = [{ key: "policy~:restrictCalls", field: "policy", tier: "confirm", before: true, after: false }];
    const h = await open((path, options) => {
      if (options?.method === "PATCH") { if (first) { first = false; throw conflict("confirmation_required", { extra: { items } }); } return team({ revision: 3, policy: policy({ restrictCalls: false }) }); }
      return undefined;
    }, [team()], TEAM);
    h.byId("team-restrict").checked = false; h.byId("team-restrict").dispatch("change");
    await click(h, "保存更改");
    expect(h.document.body.textContent).toContain("取消“限定调用”");
    expect(writes(h)).toHaveLength(1); expect("acknowledged" in writes(h)[0].options.body).toBe(false);
    await click(h, "确认并保存");
    expect(writes(h)).toHaveLength(2); expect(writes(h)[1].options.body.acknowledged).toEqual(["policy~:restrictCalls"]); expect(writes(h)[1].options.body.expectedRevision).toBe(2);
    expect(text(h)).toContain("v3"); expect(h.page.isDirty()).toBe(false); h.dispose();
  });
  test("declining the confirmation saves nothing and keeps the draft", async () => {
    const h = await open((_path, options) => { if (options?.method === "PATCH") throw conflict("confirmation_required", { extra: { items: [{ key: "policy~:allowMemberToMember", field: "policy", tier: "confirm", before: false, after: true }] } }); return undefined; }, [team()], TEAM);
    h.byId("team-member-to-member").checked = true; h.byId("team-member-to-member").dispatch("change");
    await click(h, "保存更改"); expect(h.document.body.textContent).toContain("成员互调");
    await click(h, "返回修改"); expect(writes(h)).toHaveLength(1); expect(text(h)).toContain("未保存"); expect(h.page.isDirty()).toBe(true); h.dispose();
  });
  test("a revision conflict keeps the draft and offers the reload", async () => {
    const h = await open((_path, options) => { if (options?.method === "PATCH") throw conflict("revision_conflict"); return undefined; }, [team()], TEAM);
    h.input("team-name", "我的改名"); await click(h, "保存更改");
    expect(writes(h)[0].path).toBe("/teams/" + TEAM); expect(writes(h)[0].options.body.expectedRevision).toBe(2);
    expect(text(h)).toContain("请重新读取最新版本后再保存"); expect(h.button("重新读取最新版本").hidden).toBe(false);
    expect((h.byId("team-name") as any).value).toBe("我的改名"); expect(h.page.isDirty()).toBe(true);
    h.dispose();
  });
  test("reloading after a conflict takes the server's version", async () => {
    let revision = 2;
    const h = await open((path, options) => { if (options?.method === "PATCH") { revision = 3; throw conflict("revision_conflict"); } if (path === "/teams") return [team({ revision, name: revision === 3 ? "他人改名" : "PM 团队" })]; return undefined; }, [team()], TEAM);
    h.input("team-name", "我的改名"); await click(h, "保存更改"); await click(h, "重新读取最新版本");
    expect((h.byId("team-name") as any).value).toBe("他人改名"); expect(text(h)).toContain("v3"); expect(h.page.isDirty()).toBe(false); h.dispose();
  });
  test("delete asks first and sends the revision, then returns to the list", async () => {
    const h = await open(undefined, [team()], TEAM);
    await click(h, "删除团队"); expect(writes(h)).toHaveLength(0);
    await click(h, "取消"); expect(writes(h)).toHaveLength(0);
    await click(h, "删除团队"); await click(h, "确认删除");
    expect(writes(h)).toEqual([{ path: "/teams/" + TEAM, options: { method: "DELETE", body: { expectedRevision: 2 } } }]);
    expect(h.navigations).toEqual(["#teams"]); h.dispose();
  });
  test("leaving with a draft asks first", async () => {
    const h = await open(undefined, [team()], TEAM);
    expect(await h.page.beforeLeave()).toBe(true);
    h.input("team-name", "改"); const pending = h.page.beforeLeave(); await flush(); await click(h, "放弃修改"); expect(await pending).toBe(true);
    const again = h.page.beforeLeave(); await flush(); await click(h, "继续编辑"); expect(await again).toBe(false); h.dispose();
  });
  test("the old skills drawers, batch assignment, grant check, preview button and trial history are gone", async () => {
    const h = await open(undefined, [team()], TEAM);
    for (const label of ["批量分配技能", "检查授权", "刷新预览", "试运行", "保存团队"]) expect(() => h.button(label)).toThrow();
    expect(h.calls.some((c: any) => c.path.includes("/skills") || c.path.includes("agent-grants"))).toBe(false); h.dispose();
  });
});

describe("团队模型", () => {
  const agents = agentRows().map(parseAgent), base = () => ({ ...emptyTeamDraft(), name: "T", coordinator: ref("agent_c"), members: [{ ...member("agent_r", "研究") }] });
  test("each rule has its own message", () => {
    expect(validateTeamDraft({ ...base(), coordinator: null }, agents, OWNER)).toContain("协调者");
    expect(validateTeamDraft({ ...base(), members: [member("agent_r", "研究"), member("agent_w", "研究")] }, agents, OWNER)).toContain("角色名不能重复");
    expect(validateTeamDraft({ ...base(), members: [member("agent_c", "协调")] }, agents, OWNER)).toContain("协调者不能同时是成员");
    expect(validateTeamDraft({ ...base(), members: [member("agent_r", "甲"), member("agent_r", "乙")] }, agents, OWNER)).toContain("不能重复加入");
    expect(validateTeamDraft({ ...base(), members: [] }, agents, OWNER)).toContain("1 到 12");
    expect(validateTeamDraft({ ...base(), coordinator: ref("agent_x") }, agents, OWNER)).toContain("本地");
    expect(validateTeamDraft({ ...base(), members: [member("agent_r", "研究", { suggestedWaitSeconds: 601 })] }, agents, OWNER)).toContain("1–600");
    expect(validateTeamDraft(base(), agents, OWNER)).toBeNull();
  });
  test("call limits are validated against the server ceilings, not constants", () => {
    const parsed = parseLimits(teamLimits);
    expect(validateTeamDraft({ ...base(), policy: policy({ maxChildrenPerTask: 12 }) }, agents, OWNER, parsed)).toBeNull();
    expect(validateTeamDraft({ ...base(), policy: policy({ maxChildrenPerTask: 13 }) }, agents, OWNER, parsed)).toContain("1–12");
    expect(validateTeamDraft({ ...base(), policy: policy({ maxDepth: 5 }) }, agents, OWNER, parsed)).toContain("1–4");
    expect(() => parseLimits({ maxChildrenPerTask: 0 })).toThrow();
  });
  test("option ranges, rule summary, duty and purpose rules", () => {
    expect(optionRange(3, null)).toEqual([1, 2, 3]); expect(optionRange(3, 5)).toEqual([1, 2, 3, 4, 5]); expect(optionRange(0, null)).toEqual([]);
    expect(rulesSummary(policy(), null)).toBe("限定调用 开 · 成员互调 关 · 子调用 默认 / 深度 默认");
    expect(rulesSummary(policy({ maxDepth: 1 }), parseLimits(teamLimits))).toBe("限定调用 开 · 成员互调 关 · 子调用 4 / 深度 1");
    expect(dutySummary({ brief: " 写报告 " }, "能力")).toBe("写报告"); expect(dutySummary({ brief: "" }, "能力")).toBe("继承：能力"); expect(dutySummary({ brief: "" }, "")).toBe("继承：尚未填写能力说明");
    expect(teamPurpose({ description: " 说明 " }, { intro: "i" })).toBe("说明"); expect(teamPurpose({ description: "" }, { tagline: "t", specialty: "s" })).toBe("t"); expect(teamPurpose({ description: "" }, undefined)).toBe("尚未填写能力说明");
    expect(confirmationText({ key: "policy~:restrictCalls", field: "policy", tier: "confirm", before: true, after: false })).toContain("限定调用");
    expect(runLabel({ taskId: "a", state: "unavailable", attention: "reply", createdAt: 1, teamRevision: 1 })).toBe("未知");
  });
  test("teamsOfAgent and strict parse", () => {
    expect(teamsOfAgent([parseTeam(team())], "agent_r")[0]!.role).toBe("研究");
    expect(teamsOfAgent([parseTeam(team())], "agent_c")[0]!.role).toBe("协调者");
    expect(() => parseTeam({ ...team(), members: "x" })).toThrow();
  });
  test("a check answer is read strictly", () => {
    expect(parseCheck(ready(2)).status).toBe("ready");
    expect(parseCheck({ revision: 2, status: "blocked", blocking: [{ code: "c", target: { kind: "field", field: "members" }, message: "m" }], warnings: [] }).blocking[0]!.target).toEqual({ kind: "field", field: "members" });
    expect(() => parseCheck({ revision: 2, status: "weird", blocking: [], warnings: [] })).toThrow();
    expect(() => parseCheck({ revision: 2, status: "ready", blocking: [{ code: "c", target: { kind: "nope" }, message: "m" }], warnings: [] })).toThrow();
  });
});
