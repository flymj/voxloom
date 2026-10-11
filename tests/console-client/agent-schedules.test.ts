import { expect, test } from "bun:test";
import { fakeAgent } from "./support/app-harness.ts";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";

const owner = "c59e39d3-9e1a-4fd4-9fb3-23c9d2399cdd", foreign = "0f1e2d3c-4b5a-4968-8776-655443322110";
const scheduleId = "69e72947-4cc6-4ba9-a9ee-d9f6513906ae", schedulesPath = "/api/auth/v1/personal-schedules";
const agent = fakeAgent();
const schedule = (extra: Record<string, unknown> = {}, id = scheduleId) => ({
  scheduleId: id, summary: "每天 09:00（Asia/Shanghai）", agent: { ownerAccountId: owner, agentId: agent.agentId, name: agent.displayName },
  message: "整理项目进展", enabled: true, revision: 3, nextRunAt: "2026-10-12T09:00:00+08:00", lastFiredAt: null,
  destination: { kind: "task_page" }, ...extra,
});
type State = {
  schedules: unknown[] | Error; runs?: unknown[] | Error; discovery?: Error;
  agents?: unknown[];
  post?: (path: string, options: any) => unknown | Promise<unknown>;
  read?: () => Promise<unknown>;
  history?: (path: string) => Promise<unknown>;
};
async function open(state: State = { schedules: [] }, compact = true, operator = false) {
  const h = await featureHarness("./features/agents/workspace.ts", "createAgentWorkspace", async (path, options) => {
    if (path === "/agents") return state.agents ?? [agent];
    if (path === "/channels" && state.discovery) throw state.discovery;
    if (["/channels", "/conversations/discovered", "/installations", "/routines"].includes(path)) return [];
    if (path.startsWith(schedulesPath) && options?.method === "POST") return state.post?.(path, options);
    if (path.endsWith("/runs?limit=5")) {
      if (state.history) return state.history(path);
      if (state.runs instanceof Error) throw state.runs;
      return { runs: state.runs ?? [] };
    }
    if (path === schedulesPath) {
      if (state.read) return state.read();
      if (state.schedules instanceof Error) throw state.schedules;
      return { schedules: state.schedules };
    }
    throw new Error("unexpected " + path);
  }, operator, [agent.agentId, compact], owner);
  await h.page.refresh(); await flush(); return h;
}
const posts = (h: Awaited<ReturnType<typeof open>>) => h.calls.filter(call => call.options?.method === "POST");

test("saved Agent configuration always exposes scheduling and opens Home without creating a task", async () => {
  const h = await open();
  try {
    const section = h.page.node.querySelector(".agent-schedules");
    expect(section).not.toBeNull();
    for (const part of ["定时任务", "暂无定时任务", "每天 9 点", "选择此 Agent"]) expect(section!.textContent).toContain(part);
    h.button("到首页对话").click();
    expect(h.navigations).toEqual(["#home"]);
    expect(posts(h)).toEqual([]);
  } finally { h.dispose(); }
});

test("pause and resume use the displayed revision and reload independently of failed channel discovery", async () => {
  const state: State = { schedules: [schedule()], discovery: new Error("private discovery diagnostic"), post: path => {
    state.schedules = path.endsWith("/pause") ? [schedule({ enabled: false, revision: 4, nextRunAt: null })] : [schedule({ revision: 5 })];
  } };
  const h = await open(state);
  try {
    h.button("暂停").click(); await flush();
    expect(posts(h)).toEqual([{ path: `${schedulesPath}/${scheduleId}/pause`, options: { method: "POST", body: { expectedRevision: 3 } } }]);
    expect(h.page.node.querySelector(".agent-schedules")!.textContent).toContain("已暂停");
    h.button("恢复").click(); await flush();
    expect(posts(h)[1]).toEqual({ path: `${schedulesPath}/${scheduleId}/resume`, options: { method: "POST", body: { expectedRevision: 4 } } });
    expect(h.page.node.querySelector(".agent-schedules")!.textContent).toContain("运行中");
    expect(h.page.node.textContent).not.toContain("private discovery diagnostic");
  } finally { h.dispose(); }
});

test("deletion holds the workspace until a decision and requires confirmation with the row revision", async () => {
  const state: State = { schedules: [schedule()], post: () => { state.schedules = []; } };
  const h = await open(state);
  try {
    h.button("删除").click(); await flush();
    expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false);
    h.button("返回").click(); await flush();
    expect(posts(h)).toEqual([]); expect(h.page.isBusy()).toBe(false);
    h.button("删除").click(); await flush(); h.button("确认删除").click(); await flush();
    expect(posts(h)).toEqual([{ path: `${schedulesPath}/${scheduleId}/delete`, options: { method: "POST", body: { expectedRevision: 3 } } }]);
    expect(h.page.node.querySelectorAll(".schedule-row")).toHaveLength(0);
    expect(h.page.node.querySelector(".agent-schedules")!.textContent).toContain("暂无定时任务");
  } finally { h.dispose(); }
});

test.each([409, 404])("a %i mutation reloads current state and hides private diagnostics", async status => {
  const state: State = { schedules: [schedule()], post: () => {
    state.schedules = status === 409 ? [schedule({ enabled: false, revision: 4, nextRunAt: null })] : [];
    throw { status, message: "PRIVATE backend diagnostic" };
  } };
  const h = await open(state);
  try {
    h.button("暂停").click(); await flush();
    const copy = h.page.node.querySelector(".agent-schedules")!.textContent;
    expect(copy).toContain(status === 409 ? "已变化" : "无法访问");
    expect(copy).not.toContain("PRIVATE");
    expect(h.page.node.querySelectorAll(".schedule-row")).toHaveLength(status === 409 ? 1 : 0);
    expect(h.page.isBusy()).toBe(false);
  } finally { h.dispose(); }
});

test("history reads only the chosen current Agent plan and toggles without starting a task", async () => {
  const h = await open({ schedules: [schedule()], runs: [{ scheduledFor: "2026-10-10T09:00:00+08:00", outcome: "skipped", reason: "agent_unavailable" }] });
  try {
    h.button("查看记录").click(); await flush();
    expect(h.calls.some(call => call.path === `${schedulesPath}/${scheduleId}/runs?limit=5`)).toBe(true);
    expect(h.page.node.querySelector(".agent-schedules")!.textContent).toContain("已跳过：助手不可用");
    h.button("查看记录").click(); await flush();
    expect(h.page.node.querySelectorAll(".schedule-runs")).toHaveLength(0);
    expect(posts(h)).toEqual([]);
  } finally { h.dispose(); }
});

test("a pending mutation is single flight and blocks leaving until its refresh finishes", async () => {
  const gate = deferred<unknown>(), reload = deferred<unknown>(), state: State = { schedules: [schedule()], post: () => gate.promise };
  const h = await open(state);
  try {
    const pause = h.button("暂停"); pause.click(); await flush();
    pause.disabled = false; pause.click(); h.button("到首页对话").click(); await flush();
    expect(posts(h)).toHaveLength(1); expect(h.navigations).toEqual([]);
    expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false);
    state.read = () => reload.promise; gate.resolve(undefined); await flush();
    expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false);
    reload.resolve({ schedules: [schedule({ enabled: false, revision: 4, nextRunAt: null })] }); await flush();
    expect(h.page.isBusy()).toBe(false); expect(await h.page.beforeLeave()).toBe(true);
  } finally { h.dispose(); }
});

test("late history cannot overwrite another selection or repaint a refreshed or disposed workspace", async () => {
  for (const ending of ["selection", "refresh", "dispose"]) {
    const gate = deferred<unknown>(), secondId = "11111111-2222-4333-8444-555555555555";
    const state: State = { schedules: [schedule(), schedule({}, secondId)], history: path => path.includes(scheduleId) ? gate.promise
      : Promise.resolve({ runs: [{ scheduledFor: "2026-10-11T09:00:00+08:00", outcome: "created", reason: null }] }) };
    const h = await open(state);
    try {
      const buttons = h.page.node.querySelectorAll("button").filter((node: any) => node.textContent === "查看记录");
      buttons[0]!.click(); await flush();
      if (ending === "selection") { h.page.node.querySelectorAll("button").filter((node: any) => node.textContent === "查看记录")[1]!.click(); await flush(); }
      else if (ending === "refresh") await h.page.refresh();
      else h.page.dispose();
      gate.resolve({ runs: [{ scheduledFor: "2026-10-10T09:00:00+08:00", outcome: "skipped", reason: "agent_unavailable" }] }); await flush();
      expect(h.page.node.textContent).not.toContain("10-10 09:00");
      if (ending === "selection") expect(h.page.node.textContent).toContain("10-11 09:00");
      else expect(h.page.node.querySelectorAll(".schedule-runs")).toHaveLength(0);
      if (ending === "dispose") expect(h.page.node.textContent).toBe("");
      expect(posts(h)).toEqual([]);
    } finally { h.dispose(); }
  }
});

test("refresh invalidates retained row actions, and malformed or failed reads never leave actionable stale plans", async () => {
  const state: State = { schedules: [schedule()] }, h = await open(state);
  try {
    const old = h.button("暂停"); state.schedules = [schedule({ revision: 4 })];
    await h.page.refresh(); old.click(); await flush(); expect(posts(h)).toEqual([]);
    for (const failure of [new Error("PRIVATE read diagnostic"), [{ scheduleId, summary: 1 }]]) {
      state.schedules = failure; await h.page.refresh(); await flush();
      const section = h.page.node.querySelector(".agent-schedules")!;
      expect(section.textContent).toContain("暂时无法读取"); expect(section.textContent).not.toContain("PRIVATE");
      expect(section.querySelectorAll(".schedule-row")).toHaveLength(0);
    }
    state.schedules = [schedule()]; h.button("刷新定时任务").click(); await flush();
    expect(h.page.node.querySelectorAll(".schedule-row")).toHaveLength(1);
  } finally { h.dispose(); }
});

test("disposed or changed-principal workspaces scrub plans and fence retained controls and late reads", async () => {
  for (const changedPrincipal of [false, true]) {
    const state: State = { schedules: [schedule()] }, h = await open(state), gate = deferred<unknown>();
    try {
      const old = h.button("暂停"); state.read = () => gate.promise;
      const refreshing = h.page.refresh(); await flush();
      if (changedPrincipal) h.context.session.user.userId = foreign;
      else h.page.dispose();
      old.disabled = false; old.click();
      gate.resolve({ schedules: [schedule({ message: "Late private schedule" })] }); await refreshing; await flush();
      expect(posts(h)).toEqual([]); expect(h.page.node.textContent).toBe("");
      expect(await h.page.beforeLeave()).toBe(true);
    } finally { h.dispose(); }
  }
});

test("full workspace keeps personal schedules lazy and visible beside separately managed legacy plans", async () => {
  const h = await open({ schedules: [schedule()] }, false);
  try {
    expect(h.calls.some(call => call.path === schedulesPath)).toBe(false);
    h.button("定时任务").click(); await flush();
    expect(h.page.node.querySelector(".agent-schedules")!.textContent).toContain("整理项目进展");
    expect(h.page.node.textContent).toContain("会话推送计划");
    expect(h.page.node.textContent).not.toContain("个人只读任务的定时保存尚未接入");
    expect(h.calls.some(call => call.path === "/routines")).toBe(true);
    expect(posts(h)).toEqual([]);
  } finally { h.dispose(); }
});

test("operators never request personal schedules, even on the full workspace schedules tab", async () => {
  const h = await open({ schedules: [schedule()] }, false, true);
  try {
    h.button("定时任务").click(); await flush();
    expect(h.calls.filter(call => call.path.includes("personal-schedules"))).toEqual([]);
    expect(h.page.node.querySelectorAll(".agent-schedules")).toHaveLength(0);
  } finally { h.dispose(); }
});

test.each(["disabled", "a2a", "qca", "coding-only", "missing"])("%s Agent keeps old plans manageable without promising conversation scheduling", async unavailable => {
  const agents = unavailable === "missing" ? [] : [fakeAgent(unavailable === "disabled" ? { enabled: false } : unavailable === "coding-only" ? { capabilityPacks: ["coding"] } : unavailable === "a2a"
    ? { kind: "a2a", a2aCardUrl: "https://example.invalid/card", a2aAuth: "none", a2aSkills: [], skills: [], modelId: "a2a:remote", capabilityPacks: [] }
    : { kind: "qca", qcaAgentId: "agent_remote", qcaEnvironmentId: "env_remote", skills: [], modelId: "qca:remote", capabilityPacks: ["coding"] })];
  const h = await open({ schedules: [schedule()], agents });
  try {
    expect(h.button("到首页对话").disabled).toBe(true);
    expect(h.button("暂停").disabled).toBe(false); expect(h.button("删除").disabled).toBe(false);
    expect(h.page.node.querySelector(".agent-schedules")!.textContent).not.toContain("每天 9 点");
    h.button("到首页对话").disabled = false; h.button("到首页对话").click();
    expect(h.navigations).toEqual([]);
  } finally { h.dispose(); }
});

test("Agent schedule list matches both owner and Agent id, never names or just one key", async () => {
  const h = await open({ schedules: [
    schedule(),
    schedule({ agent: { ownerAccountId: foreign, agentId: agent.agentId, name: agent.displayName }, message: "Foreign owner secret" }, foreign),
    schedule({ agent: { ownerAccountId: owner, agentId: "other-agent", name: agent.displayName }, message: "Other Agent secret" }, "11111111-2222-4333-8444-555555555555"),
  ] });
  try {
    expect(h.page.node.textContent).toContain("整理项目进展");
    expect(h.page.node.textContent).not.toContain("Foreign owner secret");
    expect(h.page.node.textContent).not.toContain("Other Agent secret");
    expect(h.page.node.querySelectorAll(".schedule-row")).toHaveLength(1);
  } finally { h.dispose(); }
});
