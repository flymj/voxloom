import { personalScheduleCreateSchema } from "../../src/accounts/personal-tools/http-contract.ts";
import { ApiError } from "../../src/admin/console/client/core/errors.ts";
import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";
import { harness as appHarness, tick } from "./support/app-harness.ts";

const owner = "c59e39d3-9e1a-4fd4-9fb3-23c9d2399cdd", scheduleId = "69e72947-4cc6-4ba9-a9ee-d9f6513906ae", other = "0f1e2d3c-4b5a-4968-8776-655443322110";
const schedulesPath = "/api/auth/v1/personal-schedules";
const schedule = (extra: Record<string, unknown> = {}, id = scheduleId): any => ({
  scheduleId: id, summary: "每天 09:00（Asia/Shanghai）", agent: { ownerAccountId: owner, agentId: "agent-one", name: "Helper" }, message: "run the nightly check",
  enabled: true, revision: 3, nextRunAt: new Date(Date.now() + 3 * 3_600_000).toISOString().replace(/\.\d+Z$/, "+00:00"), lastFiredAt: null, destination: { kind: "task_page" }, lastDeliveryOutcome: "pending", ...extra,
});
function server(state: { schedules: any[] | Error; runs?: any[]; detail?: any; patch?: (body: any) => unknown; agents?: unknown; post?: (path: string, body?: any) => unknown }) {
  return async (path: string, options?: any): Promise<unknown> => {
    if (path.startsWith(schedulesPath)) {
      if (options?.method === "PATCH") { const reply = state.patch?.(options.body); if (reply instanceof Error) throw reply; return reply; }
      if (options?.method === "POST") { const reply = state.post?.(path, options.body); if (reply instanceof Error) throw reply; return reply; }
      if (path.includes("/runs")) return { runs: state.runs ?? [] };
      if (state.schedules instanceof Error) throw state.schedules;
      if (path !== schedulesPath) return state.detail ?? state.schedules.find(item => path.endsWith(item.scheduleId));
      return { schedules: state.schedules };
    }
    if (path.endsWith("/summary")) return { all: 0, attention: 0, running: 0, done: 0 };
    if (path === "/api/auth/v1/agents") return state.agents ?? [];
    if (path.includes("personal-tasks")) return [];
    throw new Error("unexpected " + path);
  };
}
async function open(state: Parameters<typeof server>[0], operator = false) {
  const h = await featureHarness("./features/personal-tasks/index.ts", "createPersonalTasksPage", server(state), operator, [undefined, undefined, "schedules"], owner);
  await h.page.refresh(); await flush(); return h;
}
const posts = (h: any) => h.calls.filter((c: any) => c.options?.method === "POST");
const table = (h: any) => h.page.node.querySelector(".vl-table");
const rowsOf = (h: any) => h.page.node.querySelectorAll(".vl-row");
/** The row's 「…」 menu has to be opened before its items exist. */
const menu = (h: any, label: string, row = 0) => { rowsOf(h)[row].querySelectorAll("button").find((b: any) => b.getAttribute("aria-haspopup") === "menu").click(); return h.button(label); };
const reads = (h: any) => h.calls.filter((c: any) => c.path === schedulesPath && !c.options?.method).length;

test("the table lists schedules with plan, Agent, next run, status and a row menu", async () => {
  const h = await open({ schedules: [schedule()] });
  expect(h.page.node.querySelectorAll("th").map((n: any) => n.textContent).filter(Boolean)).toEqual(["计划", "Agent", "下次运行", "状态"]);
  const text = rowsOf(h)[0].textContent;
  for (const part of ["每天 09:00", "Helper", "小时后", "运行中", "run the nightly check"]) expect(text).toContain(part);
  expect(rowsOf(h)[0].querySelectorAll(".vl-badge-ok")).toHaveLength(1);
  expect(h.page.node.querySelector(".schedules-section")).toBeNull();
  const items = (menu(h, "暂停"), h.page.node.querySelectorAll(".vl-menu-item").map((b: any) => b.textContent));
  expect(items).toEqual(["暂停", "删除"]);
  h.dispose();
});
test("a paused schedule shows its state and a resume menu item instead of pause", async () => {
  const h = await open({ schedules: [schedule({ enabled: false, nextRunAt: null })] });
  menu(h, "恢复");
  const labels = h.page.node.querySelectorAll(".vl-menu-item").map((b: any) => b.textContent);
  expect(labels).toEqual(["恢复", "删除"]); expect(rowsOf(h)[0].textContent).toContain("已暂停"); expect(rowsOf(h)[0].querySelectorAll(".vl-badge-neutral")).toHaveLength(1);
  h.dispose();
});
test("an unknown Agent name falls back to a neutral label, never an id", async () => {
  const h = await open({ schedules: [schedule({ agent: { ownerAccountId: owner, agentId: "agent-secret-id", name: null } })] });
  expect(table(h).textContent).not.toContain("agent-secret-id"); expect(table(h).textContent).toContain("助手"); h.dispose();
});
test("pause, resume and delete post the row's revision and reload the section", async () => {
  const state: any = { schedules: [schedule()], post: () => undefined };
  const h = await open(state);
  const before = reads(h);
  menu(h, "暂停").click(); await flush();
  expect(posts(h)).toEqual([{ path: `${schedulesPath}/${scheduleId}/pause`, options: { method: "POST", body: { expectedRevision: 3 } } }]);
  expect(reads(h)).toBeGreaterThan(before);
  state.schedules = [schedule({ enabled: false, revision: 4, nextRunAt: null })];
  await h.page.refresh(); await flush();
  menu(h, "恢复").click(); await flush();
  expect(posts(h)[1]).toEqual({ path: `${schedulesPath}/${scheduleId}/resume`, options: { method: "POST", body: { expectedRevision: 4 } } });
  h.dispose();
});
test("delete asks first; declining posts nothing, confirming posts delete", async () => {
  const h = await open({ schedules: [schedule()], post: () => undefined });
  menu(h, "删除").click(); await flush(); h.button("返回").click(); await flush();
  expect(posts(h)).toEqual([]);
  menu(h, "删除").click(); await flush(); h.button("确认删除").click(); await flush();
  expect(posts(h)).toEqual([{ path: `${schedulesPath}/${scheduleId}/delete`, options: { method: "POST", body: { expectedRevision: 3 } } }]);
  h.dispose();
});
test("a 409 reloads the section and says the schedule changed", async () => {
  let revision = 3;
  const session = Response.json({ operator: false, user: { userId: owner, username: "owner", enabled: true } });
  const h = await (appHarness as any)({ hash: "#tasks/schedules", stored: { "voxloom.console.auth-mode": "" }, transport: (p: string, init: any) => {
    if (p.endsWith("/session")) return Promise.resolve(session.clone());
    if (p.includes("personal-schedules")) {
      if (init.method === "POST") { revision = 4; return Promise.resolve(Response.json({ code: "revision_conflict", message: "PRIVATE", currentRevision: 4 }, { status: 409 })); }
      return Promise.resolve(Response.json({ schedules: [schedule({ revision })] }));
    }
    if (p.endsWith("/summary")) return Promise.resolve(Response.json({ all: 0, attention: 0, running: 0, done: 0 }));
    if (p.includes("personal-tasks") || p.endsWith("/agents")) return Promise.resolve(Response.json([]));
    return undefined;
  } });
  const reads = () => h.calls.filter((c: any) => c.path.includes("personal-schedules") && c.init.method === "GET").length;
  const before = reads();
  (h.root.querySelectorAll("tr")[1].querySelectorAll("button") as any[]).find((b: any) => b.getAttribute("aria-haspopup") === "menu").click();
  h.button("暂停").click(); await tick(); await tick();
  expect(h.root.textContent).toContain("定时任务已变化，已刷新"); expect(h.root.textContent).not.toContain("PRIVATE");
  expect(reads()).toBeGreaterThan(before);
  expect(h.calls.filter((c: any) => c.init.method === "POST")).toHaveLength(1);
});
test("selecting a schedule shows its last five runs", async () => {
  const runs = [{ scheduledFor: "2026-10-07T09:00:00+08:00", outcome: "created", reason: null, requestId: other, deliveryOutcome: "delivered" }, { scheduledFor: "2026-10-06T09:00:00+08:00", outcome: "skipped", reason: "agent_unavailable", requestId: null, deliveryOutcome: "pending" }, { scheduledFor: "2026-10-05T09:00:00+08:00", outcome: "pending", reason: null, requestId: null, deliveryOutcome: "pending" }];
  const h = await open({ schedules: [schedule()], runs });
  expect(h.page.node.querySelector(".vt-schedule-detail")).toBeNull();
  rowsOf(h)[0].click(); await flush();
  expect(h.calls.some((c: any) => c.path === `${schedulesPath}/${scheduleId}/runs?limit=5`)).toBe(true);
  const text = h.page.node.querySelector(".vt-schedule-detail").textContent;
  for (const part of ["最近运行", "已创建任务", "已跳过", "助手不可用", "处理中"]) expect(text).toContain(part);
  expect(rowsOf(h)[0].classList.contains("selected")).toBe(true);
  h.dispose();
});
test("an empty list keeps schedule creation discoverable without creating a task", async () => {
  const h = await open({ schedules: [] });
  expect(h.page.node.querySelector(".vl-empty")).not.toBeNull(); expect(rowsOf(h)).toHaveLength(0);
  for (const part of ["暂无定时任务", "创建一个计划"]) expect(h.page.node.querySelector(".vl-empty").textContent).toContain(part);
  h.button("新建定时任务").click(); await flush();
  expect(h.navigations).toEqual([]);
  expect(posts(h)).toEqual([]);
  expect(h.page.node.textContent).not.toContain("定时任务暂时无法读取"); h.dispose();
});
test("a failed read shows one short error line", async () => {
  const h = await open({ schedules: new Error("down") });
  expect(h.page.node.textContent.match(/定时任务暂时无法读取/g)).toHaveLength(1);
  expect(rowsOf(h)).toHaveLength(0); expect(h.page.node.querySelectorAll(".vl-bar-error")).toHaveLength(1); h.dispose();
});
test("a malformed schedule answer is the error line, not a guess", async () => {
  const h = await open({ schedules: [{ scheduleId, summary: 1 }] });
  expect(h.page.node.textContent).toContain("定时任务暂时无法读取"); h.dispose();
});
test("an operator session never requests the schedule routes", async () => {
  const h = await open({ schedules: [schedule()] }, true);
  expect(h.calls.filter((c: any) => c.path.includes("personal-schedules"))).toEqual([]);
  expect(h.page.node.textContent).toContain("平台模式不能读取个人任务"); h.dispose();
});

test("the 任务 tab no longer carries the schedules card or reads the schedule route", async () => {
  const h = await featureHarness("./features/personal-tasks/index.ts", "createPersonalTasksPage", server({ schedules: [schedule()] }), false, [], owner);
  await h.page.refresh(); await flush();
  expect(h.calls.some((c: any) => c.path.startsWith(schedulesPath))).toBe(false);
  expect(h.page.node.querySelector(".schedules-section")).toBeNull();
  expect(h.page.node.textContent).not.toContain("暂无定时任务"); h.dispose();
});
test("the 定时任务 tab reads only the schedule route", async () => {
  const h = await open({ schedules: [schedule()] });
  expect(h.calls.filter((c: any) => !c.path.startsWith(schedulesPath))).toEqual([]);
  expect(h.page.node.querySelector("h1").textContent).toBe("定时任务"); h.dispose();
});

for (const kind of ["direct", "group"] as const) test(`DingTalk ${kind} destination exposes redacted identity, consent and delivery state`, async () => {
  const h = await open({ schedules: [schedule({ destination: { kind: "conversation", provider: "dingtalk", conversationKind: kind, conversationId: "…1234", consentAt: 1791331200000 }, lastDeliveryOutcome: "delivered" })],
    runs: [{ scheduledFor: "2026-10-07T09:00:00+08:00", outcome: "created", reason: null, requestId: other, deliveryOutcome: "delivered" }] });
  const row = rowsOf(h)[0];
  expect(row.textContent).toContain((kind === "direct" ? "钉钉私聊" : "钉钉群") + " …1234");
  expect(row.textContent).toContain("已投递");
  expect(row.textContent).toContain("授权时间：2026-10-07T00:00:00.000Z");
  row.click(); await flush();
  const detail = h.page.node.querySelector(".vt-schedule-detail").textContent;
  expect(detail).toContain("授权时间：2026-10-07T00:00:00.000Z");
  expect(detail).toContain("不重试"); expect(detail).toContain("排队及发送中的后续投递");
  if (kind === "group") expect(detail).toContain("仅当前群共享身份所有者");
  h.dispose();
});
for (const [outcome, label] of [
  ["fallback:binding_invalid:recipient_unbound", "钉钉身份已解绑"],
  ["fallback:binding_invalid:not_shared_identity_owner", "已不是当前群共享身份所有者"],
  ["fallback:send_rejected:http_400", "发送被拒绝"],
  ["fallback:private_result", "结果含私人资源"],
] as const) test(`delivery fallback ${outcome} has safe Chinese explanation`, async () => {
  const h = await open({ schedules: [schedule({ lastDeliveryOutcome: outcome })], runs: [{ scheduledFor: "2026-10-07T09:00:00+08:00", outcome: "created", reason: null, requestId: other, deliveryOutcome: outcome }] });
  expect(rowsOf(h)[0].textContent).toContain("已回退任务页："); expect(rowsOf(h)[0].textContent).toContain(label);
  rowsOf(h)[0].click(); await flush();
  const detail = h.page.node.querySelector(".vt-schedule-detail").textContent;
  expect(detail).toContain(label); expect(detail).toContain("不重试"); expect(detail).not.toContain("http_400");
  h.dispose();
});
for (const [outcome, label] of [["silent", "无需通知"], ["suppressed", "未重复发送"], ["deferred", "已推迟"], ["merged:1792368900000", "已合并"]] as const) test(`pacing outcome ${outcome} is a readable delivery state, not a fallback`, async () => {
  const h = await open({ schedules: [schedule({ lastDeliveryOutcome: outcome })], runs: [{ scheduledFor: "2026-10-07T09:00:00+08:00", outcome: "created", reason: null, requestId: other, deliveryOutcome: outcome }] });
  expect(rowsOf(h)[0].textContent).toContain(label); expect(rowsOf(h)[0].textContent).not.toContain("已回退任务页");
  h.dispose();
});
test("unredacted conversation ids are rejected before rendering", async () => {
  const h = await open({ schedules: [schedule({ destination: { kind: "conversation", provider: "dingtalk", conversationKind: "direct", conversationId: "private-conversation-id", consentAt: 1791331200000 } })] });
  expect(h.page.node.textContent).toContain("定时任务暂时无法读取");
  expect(h.page.node.textContent).not.toContain("private-conversation-id"); h.dispose();
});

test("detail fetches complete multiline prompt and saves exact draft with its detail revision", async () => {
  const original = "完整提示词\r\n\t" + "内容🙂".repeat(180) + "\n结束";
  const draft = original + "\n新增";
  const state: any = { schedules: [schedule({ message: "摘要" })], detail: schedule({ message: original, revision: 7 }), patch: (body: any) => schedule({ message: body.message, revision: 8 }) };
  const h = await open(state);
  rowsOf(h)[0].click(); await flush();
  expect(h.calls.some((c: any) => c.path === `${schedulesPath}/${scheduleId}`)).toBe(true);
  expect(h.page.node.querySelector(".vt-schedule-prompt").textContent).toBe(original);
  h.button("编辑提示词").click(); await flush();
  const input = h.page.node.querySelector("textarea"); expect(input.value).toBe(original);
  input.value = draft; input.dispatch("input"); expect(h.page.isDirty()).toBe(true);
  h.button("保存提示词").click(); await flush();
  expect(h.calls.find((c: any) => c.options?.method === "PATCH")).toEqual({ path: `${schedulesPath}/${scheduleId}`, options: { method: "PATCH", body: { expectedRevision: 7, message: draft } } });
  expect(h.page.node.querySelector(".vt-schedule-prompt").textContent).toBe(draft); expect(h.page.isDirty()).toBe(false);
  expect(rowsOf(h)[0].textContent).not.toContain("新增"); h.dispose();
});
test("draft survives list refresh and protects row selection and navigation", async () => {
  const h = await open({ schedules: [schedule(), schedule({}, other)] });
  rowsOf(h)[0].click(); await flush(); h.button("编辑提示词").click();
  const input = h.page.node.querySelector("textarea"); input.value = "保留草稿"; input.dispatch("input");
  await h.page.refresh(); await flush(); expect(h.page.node.querySelector("textarea").value).toBe("保留草稿");
  rowsOf(h)[1].click(); await flush(); h.button("继续编辑").click(); await flush();
  expect(h.page.node.querySelector("textarea").value).toBe("保留草稿");
  const leaving = h.page.beforeLeave(); await flush(); h.button("继续编辑").click(); expect(await leaving).toBe(false);
  h.button("取消编辑").click(); await flush(); h.button("放弃修改").click(); await flush();
  expect(h.page.isDirty()).toBe(false); expect(await h.page.beforeLeave()).toBe(true); h.dispose();
});
test("a failed detail read never exposes the list preview as editable full prompt", async () => {
  const h = await open({ schedules: [schedule()], detail: { invalid: true } });
  rowsOf(h)[0].click(); await flush();
  expect(h.page.node.textContent).toContain("完整提示词格式无效");
  expect(h.page.node.querySelector(".vt-schedule-prompt")).toBeNull();
  expect(h.page.node.querySelectorAll("button").some((b: any) => b.textContent === "编辑提示词")).toBe(false);
  h.dispose();
});
test("late detail and failed history responses cannot replace a newer selection", async () => {
  let reply!: (value: unknown) => void, fail!: (error: unknown) => void;
  const late = new Promise(resolve => { reply = resolve; }), failed = new Promise((_, reject) => { fail = reject; });
  const regular = server({ schedules: [schedule(), schedule({}, other)] });
  const h = await featureHarness("./features/personal-tasks/index.ts", "createPersonalTasksPage", async (path, init) => {
    if (path === `${schedulesPath}/${scheduleId}`) return late;
    if (path === `${schedulesPath}/${scheduleId}/runs?limit=5`) return failed;
    return regular(path, init);
  }, false, [undefined, undefined, "schedules"], owner);
  await h.page.refresh(); rowsOf(h)[0].click(); await flush(); rowsOf(h)[1].click(); await flush();
  expect(h.page.node.querySelector(".vt-schedule-prompt").textContent).toBe("run the nightly check");
  reply(schedule({ message: "STALE PROMPT" })); fail(new Error("late history failure")); await flush();
  expect(h.page.node.querySelector(".vt-schedule-prompt").textContent).not.toContain("STALE");
  expect(rowsOf(h)[1].classList.contains("selected")).toBe(true); h.dispose();
});
test("mobile drawer close protects the draft before removing the panel", async () => {
  const h = await open({ schedules: [schedule()] });
  h.window.innerWidth = 500; h.window.dispatch("resize");
  rowsOf(h)[0].click(); await flush(); h.button("编辑提示词").click();
  const editor = h.document.querySelector("textarea"); editor.value = "手机草稿"; editor.dispatch("input");
  h.button("×").click(); await flush();
  expect(h.document.querySelector(".vl-drawer")).not.toBeNull();
  h.button("继续编辑").click(); await flush(); expect(h.document.querySelector("textarea").value).toBe("手机草稿");
  h.button("×").click(); await flush(); h.button("放弃修改").click(); await flush();
  expect(h.document.querySelector(".vl-drawer")).toBeNull(); expect(h.page.isDirty()).toBe(false); h.dispose();
});
test("revision conflict preserves draft and requires explicit reload before another save", async () => {
  let revision = 3, saved = "original prompt", patchCount = 0;
  const h = await (appHarness as any)({ hash: "#tasks/schedules", stored: { "voxloom.console.auth-mode": "" }, transport: (path: string, init: any) => {
    if (path.endsWith("/session")) return Promise.resolve(Response.json({ operator: false, user: { userId: owner, username: "owner", enabled: true } }));
    if (path === schedulesPath) return Promise.resolve(Response.json({ schedules: [schedule({ message: "摘要", revision })] }));
    if (path.includes("/runs")) return Promise.resolve(Response.json({ runs: [] }));
    if (path === `${schedulesPath}/${scheduleId}`) {
      if (init.method === "PATCH") { patchCount++; revision++; saved = "remote changed"; return Promise.resolve(Response.json({ code: "revision_conflict" }, { status: 409 })); }
      return Promise.resolve(Response.json(schedule({ message: saved, revision })));
    }
    return undefined;
  } });
  h.root.querySelectorAll("tr")[1].click(); await tick(); h.button("编辑提示词").click();
  const editor = h.root.querySelector("textarea"); editor.value = "local draft"; editor.dispatch("input");
  h.button("保存提示词").click(); await tick(); await tick();
  expect(h.root.querySelector("textarea").value).toBe("local draft"); expect(h.root.textContent).toContain("草稿仍保留");
  expect(h.button("保存提示词").disabled).toBe(true); expect(patchCount).toBe(1);
  h.button("重新读取最新内容").click(); await tick(); h.button("继续编辑").click(); await tick();
  expect(h.root.querySelector("textarea").value).toBe("local draft");
  h.button("重新读取最新内容").click(); await tick(); h.button("放弃修改").click(); await tick(); await tick();
  expect(h.root.querySelector("pre").textContent).toBe("remote changed");
});
for (const invalid of ["   \r\n\t", "x".repeat(8193), "broken\ud800", "control\u0000"]) test(`invalid prompt is rejected locally (${invalid.length} code units)`, async () => {
  const h = await open({ schedules: [schedule()] }); rowsOf(h)[0].click(); await flush(); h.button("编辑提示词").click();
  const editor = h.page.node.querySelector("textarea"); editor.value = invalid; editor.dispatch("input");
  h.button("保存提示词").click(); await flush();
  expect(h.calls.some((c: any) => c.options?.method === "PATCH")).toBe(false);
  expect(h.page.node.textContent).toContain("请输入有效提示词"); expect(editor.value).toBe(invalid); h.dispose();
});
test("saving locks mobile editor and refuses refresh, selection and navigation until completion", async () => {
  let reply!: (value: unknown) => void;
  const pending = new Promise(resolve => { reply = resolve; });
  const h = await open({ schedules: [schedule(), schedule({}, other)], patch: () => pending });
  h.window.innerWidth = 500; h.window.dispatch("resize"); rowsOf(h)[0].click(); await flush(); h.button("编辑提示词").click();
  const editor = h.document.querySelector("textarea"); editor.value = "changed"; editor.dispatch("input"); h.button("保存提示词").click(); await flush();
  expect(editor.disabled).toBe(true); expect(await h.page.beforeLeave()).toBe(false);
  const count = reads(h); await h.page.refresh(); rowsOf(h)[1].click(); await flush();
  expect(reads(h)).toBe(count); expect(h.calls.filter((c: any) => c.path === `${schedulesPath}/${other}`)).toHaveLength(0);
  reply(schedule({ message: "changed", revision: 4 })); await flush();
  expect(h.document.querySelector(".vt-schedule-prompt").textContent).toBe("changed"); expect(h.page.isDirty()).toBe(false); h.dispose();
});
test("disposing a mobile editor removes its detached drawer and clears prompt controls", async () => {
  const h = await open({ schedules: [schedule()] }); h.window.innerWidth = 500; h.window.dispatch("resize");
  rowsOf(h)[0].click(); await flush(); h.button("编辑提示词").click();
  const editor = h.document.querySelector("textarea"); editor.value = "private local draft"; editor.dispatch("input");
  h.dispose(); expect(h.document.querySelector(".vl-drawer")).toBeNull(); expect(editor.value).toBe("");
});

test("create schedule from an empty page, keep full prompt and open the created detail", async () => {
  const full = "每天核对仓库\n" + "详细报告".repeat(70);
  const state:any = {schedules:[],agents:[{ownerAccountId:owner,agentId:"agent-one",revision:4,name:"Helper",serviceProfile:null}],post:(_p:string,b:any)=> {const created=schedule({message:b.message,revision:1});state.schedules=[created];return created;}};
  const h=await open(state); h.button("新建定时任务").click(); await flush();
  h.input("schedule-message",full); h.input("schedule-time","09:30");
  h.button("创建定时任务").click(); await flush();
  expect(posts(h)).toHaveLength(1);
  expect(posts(h)[0].path).toBe(schedulesPath);
  expect(posts(h)[0].options.body).toMatchObject({agent:{ownerAccountId:owner,agentId:"agent-one",revision:4},message:full,schedule:{kind:"daily",time:"09:30",timezone:"Asia/Shanghai"}});
  expect(h.page.node.textContent).toContain(full); h.dispose();
});
test("invalid once time keeps the draft; request failure preserves draft and retry key", async () => {
  const state:any = {schedules:[],agents:[{ownerAccountId:owner,agentId:"agent-one",revision:4,name:"Helper"}],post:()=>new ApiError(503,"unavailable","PRIVATE")};
  const h=await open(state);h.button("新建定时任务").click();await flush();h.input("schedule-message","草稿");
  const kind=h.byId("schedule-kind");kind.value="once";kind.dispatch("change");h.input("schedule-at","2020-01-01T15:00");h.button("创建定时任务").click();await flush();expect(posts(h)).toHaveLength(0);
  kind.value="daily";kind.dispatch("change");h.button("创建定时任务").click();await flush();h.button("创建定时任务").click();await flush();
  expect(posts(h)).toHaveLength(2);expect(posts(h)[0].options.body.idempotencyKey).toBe(posts(h)[1].options.body.idempotencyKey);expect(h.byId("schedule-message").value).toBe("草稿");expect(h.page.node.textContent).not.toContain("PRIVATE");h.dispose();
});

test("mobile creation opens a visible drawer and protects an unsaved prompt", async () => {
 const h=await open({schedules:[],agents:[{ownerAccountId:owner,agentId:"agent-one",revision:4,name:"Helper"}]});
 h.window.innerWidth=500;h.window.dispatch("resize");h.button("新建定时任务").click();await flush();
 expect(h.document.querySelector(".vl-drawer")).not.toBeNull();h.input("schedule-message","未保存正文");
 const close=h.document.querySelector(".vl-drawer").querySelectorAll("button").find((b:any)=>b.getAttribute("aria-label")==="关闭");
 close.click();await flush();h.button("继续编辑").click();await flush();expect(h.document.querySelector(".vl-drawer")).not.toBeNull();expect(h.byId("schedule-message").value).toBe("未保存正文");
 close.click();await flush();h.button("放弃修改").click();await flush();expect(h.document.querySelector(".vl-drawer")).toBeNull();expect(h.page.isDirty()).toBe(false);h.dispose();
});

for (const mode of ["random-values", "no-methods", "no-crypto"] as const) test(`15-minute schedule creation honors server validation without randomUUID: ${mode}`, async () => {
  const state:any = {schedules:[],agents:[{ownerAccountId:owner,agentId:"agent-one",revision:4,name:"Jennifer"}],post:(_p:string, body:unknown) => {
    const input = personalScheduleCreateSchema.parse(body);
    expect(input.schedule).toEqual({kind:"interval",everySeconds:900,timezone:"Asia/Shanghai"});
    const created = schedule({message:input.message,revision:1}); state.schedules=[created]; return created;
  }};
  const h = await open(state);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis,"crypto");
  const fallback = {getRandomValues(bytes:Uint8Array){return bytes.fill(17);}};
  Object.defineProperty(globalThis,"crypto",{configurable:true,value:mode==="random-values"?fallback:mode==="no-methods"?{}:undefined});
  try {
    h.button("新建定时任务").click(); await flush();
    h.input("schedule-message","运行日常检查");
    const kind=h.byId("schedule-kind");kind.value="interval";kind.dispatch("change");h.input("schedule-interval","15");
    expect(posts(h)).toHaveLength(0);
    h.button("创建定时任务").click();await flush();
    expect(posts(h)).toHaveLength(1);expect(state.schedules).toHaveLength(1);
    expect(h.page.node.textContent).toContain("运行日常检查");
    expect(h.page.node.textContent).not.toContain("创建未成功");
    expect(h.page.node.querySelector(".vt-schedule-create")).toBeNull();
  } finally {
    if(descriptor)Object.defineProperty(globalThis,"crypto",descriptor);else Reflect.deleteProperty(globalThis,"crypto");h.dispose();
  }
});
