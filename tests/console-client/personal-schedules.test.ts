import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";
import { harness as appHarness, tick } from "./support/app-harness.ts";

const owner = "c59e39d3-9e1a-4fd4-9fb3-23c9d2399cdd", scheduleId = "69e72947-4cc6-4ba9-a9ee-d9f6513906ae", other = "0f1e2d3c-4b5a-4968-8776-655443322110";
const schedulesPath = "/api/auth/v1/personal-schedules";
const schedule = (extra: Record<string, unknown> = {}, id = scheduleId): any => ({
  scheduleId: id, summary: "每天 09:00（Asia/Shanghai）", agent: { ownerAccountId: owner, agentId: "agent-one", name: "Helper" }, message: "run the nightly check",
  enabled: true, revision: 3, nextRunAt: new Date(Date.now() + 3 * 3_600_000).toISOString().replace(/\.\d+Z$/, "+00:00"), lastFiredAt: null, destination: { kind: "task_page" }, lastDeliveryOutcome: "pending", ...extra,
});
function server(state: { schedules: any[] | Error; runs?: any[]; post?: (path: string) => unknown }) {
  return async (path: string, options?: any): Promise<unknown> => {
    if (path.startsWith(schedulesPath)) {
      if (options?.method === "POST") { const reply = state.post?.(path); if (reply instanceof Error) throw reply; return reply; }
      if (path.includes("/runs")) return { runs: state.runs ?? [] };
      if (state.schedules instanceof Error) throw state.schedules;
      return { schedules: state.schedules };
    }
    if (path.endsWith("/summary")) return { all: 0, attention: 0, running: 0, done: 0 };
    if (path === "/api/auth/v1/agents") return [];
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
test("an empty list keeps scheduling discoverable and opens a conversation without creating a task", async () => {
  const h = await open({ schedules: [] });
  expect(h.page.node.querySelector(".vl-empty")).not.toBeNull(); expect(rowsOf(h)).toHaveLength(0);
  for (const part of ["暂无定时任务", "每天 9 点", "到首页对话"]) expect(h.page.node.querySelector(".vl-empty").textContent).toContain(part);
  h.button("到首页对话").click();
  expect(h.navigations).toEqual(["#home"]);
  expect(posts(h)).toEqual([]);
  expect(h.page.node.textContent).not.toContain("定时任务暂时无法读取"); h.dispose();
});
test("a failed read shows one short error line", async () => {
  const h = await open({ schedules: new Error("down") });
  expect(h.page.node.textContent).toContain("定时任务暂时无法读取"); expect(rowsOf(h)).toHaveLength(0); expect(h.page.node.querySelectorAll(".vl-bar-error")).toHaveLength(1); h.dispose();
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
test("unredacted conversation ids are rejected before rendering", async () => {
  const h = await open({ schedules: [schedule({ destination: { kind: "conversation", provider: "dingtalk", conversationKind: "direct", conversationId: "private-conversation-id", consentAt: 1791331200000 } })] });
  expect(h.page.node.textContent).toContain("定时任务暂时无法读取");
  expect(h.page.node.textContent).not.toContain("private-conversation-id"); h.dispose();
});
