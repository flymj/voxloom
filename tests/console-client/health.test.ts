import { describe, expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";
import { harness, tick } from "./support/app-harness.ts";

const exception = (kind: string, accountId: string, accountDisplayName: string, objectId: string, label: string, link: string) => ({ kind, accountId, accountDisplayName, objectId, label, link, since: 1_700_000_000_000 });
const health = (extra: Record<string, unknown> = {}) => ({
  generatedAt: 1, accounts: 3, truncated: false, unknown: [], rooms: { pending: 0 },
  exceptions: [
    exception("connection_attention", "u1", "甲账号", "c1", "研发机器人：stopped", "#health/diagnostics"),
    exception("delivery_failed", "u1", "甲账号", "t1", "任务 abcd1234 的通知投递失败", "#health/runs"),
    exception("routine_stopped", "u2", "乙账号", "r1", "日报：最近一次运行失败", "#health/schedules"),
    exception("task_waiting_expired", "u2", "乙账号", "p1", "任务 99887766 在等待工作帐号", "#health/runs"),
    exception("repository_bindings_dropped", "u1", "甲账号", "i-9", "群「i-9」原先绑定的仓库：https://github.com/acme/app.git。如需让 Agent 默认使用它们，把这句话写进 Agent 指令：『本群常用仓库：https://github.com/acme/app.git』。", "#agents"),
  ],
  ...extra,
});
const accountsList = { accounts: [{ userId: "u1", displayName: "甲账号", enabled: true }, { userId: "u2", displayName: "乙账号", enabled: true }, { userId: "u3", displayName: "丙账号", enabled: false }] };
async function open(view: string, handler: (path: string, options?: any) => unknown = () => undefined) {
  const h = await featureHarness("./features/health/index.ts", "createHealthPage", async (path, options) => {
    const custom = handler(path, options); if (custom !== undefined) return custom;
    if (path === "/platform/accounts") return accountsList;
    if (path === "/platform/health") return health();
    return [];
  }, true, [view]);
  await h.page.refresh(); await flush(); return h;
}
const text = (h: any) => h.page.node.textContent;

test("log monitor flags low space and unavailable Linux journal metrics", async () => {
  const h = await featureHarness("./features/health/logs.ts", "createLogMonitor", async path => {
    expect(path).toBe("/platform/logs");
    return { platform: "linux", at: 1, disk: { available: 4, total: 100, inodesFree: 5 },
      totals: { logs: 1024, traces: 0, events: 0, audit: 0, archives: 0 }, suppressed: 9,
      journal: { usage: null, units: [{ unit: "voxloom-serve", count: 500 }] } };
  }, true);
  try {
    await h.page.refresh();
    for (const part of ["空间严重不足", "不可用", "1 KiB", "≥ 500 条", "9 条"]) expect(text(h)).toContain(part);
  } finally { h.dispose(); }
});

test("log monitor groups missing metrics but keeps a measured zero", async () => {
  const units: { unit: string; count: number | null }[] = ["a", "b"].map(unit => ({ unit, count: null }));
  const h = await featureHarness("./features/health/logs.ts", "createLogMonitor", async () => ({
    platform: "linux", at: 1, disk: null, suppressed: 1, journal: { usage: null, units },
    totals: { logs: 0, traces: 0, events: 0, audit: 0, archives: 0 },
  }), true);
  try {
    await h.page.refresh();
    expect(text(h).match(/不可用/g)).toHaveLength(1);
    expect(text(h)).toContain("journalctl");
    units[0]!.count = 0;
    await h.page.refresh();
    expect(text(h)).toContain("0 条");
    expect(text(h)).not.toContain("journalctl");
  } finally { h.dispose(); }
});

test("log volume and Top 10 switch together, persist across refresh and cap entries", async () => {
  const rows = Array.from({length: 11}, (_, i) => ({ id: String(i), date: "2026-12-21", name: "群组" + String(i).padStart(2, "0"), count: i + 1, bytes: (11 - i) * 100 }));
  const h = await featureHarness("./features/health/logs.ts", "createLogMonitor", async () => ({
    platform: "linux", at: 1, disk: null, suppressed: 0, journal: null,
    totals: { logs: 0, traces: 0, events: 0, audit: 0, archives: 0 },
    activity: { since: "2026-12-19", at: Date.parse("2026-12-21T03:00:00Z"), gap: false, groups: { rows, partial: false },
      daily: [{ date: "2026-12-20", count: 8, bytes: 600, warnings: 5, warningBytes: 500 }] },
  }), true);
  try {
    await h.page.refresh();
    expect(text(h)).toContain("系统警告500 B5 条");
    expect(text(h)).toContain("区间总量7 KiB74 条");
    const axis = () => h.page.node.querySelector(".log-plot").textContent;
    expect(axis()).toContain("累计 7 KiB");
    expect(axis()).not.toContain("条");
    expect(text(h)).toContain("群组00");
    const original = axis();
    h.button("条数").click();
    expect(axis()).toBe(original);
    expect(text(h)).toContain("群组10");
    expect(text(h)).not.toContain("群组00");
    expect(h.page.node.querySelectorAll(".log-point")).toHaveLength(3);
    expect(h.page.node.querySelectorAll("polyline")).toHaveLength(1);
    h.button("周").click();
    expect(h.page.node.querySelectorAll(".log-point")).toHaveLength(2);
    h.button("月").click(); h.button("字节数").click();
    await h.page.refresh();
    expect(h.page.node.querySelectorAll(".log-point")).toHaveLength(1);
    expect(text(h)).toContain("群组00");
    expect(text(h)).not.toContain("群组10");
    expect(h.page.node.querySelectorAll(".log-rank")).toHaveLength(10);
    h.input("log-end", "2026-12-20", "change");
    expect(text(h)).toContain("区间总量600 B");
    expect(h.page.node.querySelectorAll(".log-rank")).toHaveLength(0);
    h.input("log-start", "2026-12-21", "change");
    expect(text(h)).toContain("开始日期不能晚于结束日期");
    h.button("恢复默认").click();
    expect(h.page.node.querySelectorAll(".log-rank")).toHaveLength(10);
  } finally { h.dispose(); }
});

describe("exceptions", () => {
  test("lists exceptions grouped by kind with the account name", async () => {
    const h = await open("exceptions");
    for (const part of ["连接需要处理", "投递失败", "已停止的定时任务", "等待授权的个人任务", "原仓库绑定已移除", "群「i-9」原先绑定的仓库：https://github.com/acme/app.git", "本群常用仓库：https://github.com/acme/app.git", "甲账号", "乙账号", "研发机器人：stopped", "日报：最近一次运行失败"]) expect(text(h)).toContain(part);
    expect(text(h).indexOf("研发机器人：stopped")).toBeLessThan(text(h).indexOf("日报：最近一次运行失败"));
    expect(text(h)).not.toContain("当前没有需要处理的事项");
    h.dispose();
  });
  test("a link opens the evidence view for that account", async () => {
    const h = await open("exceptions");
    h.page.node.querySelectorAll("button").find((b: any) => b.textContent === "查看" )!.click(); await flush();
    expect(h.navigations).toEqual(["#health/diagnostics"]);
    h.dispose();
  });
  test("unknown accounts get their own panel and are never counted as healthy", async () => {
    const h = await open("exceptions", path => path === "/platform/health" ? health({ exceptions: [], unknown: [{ accountId: "u3", reason: "registry_unreadable" }, { accountId: "*", reason: "personal_tasks_unreadable" }] }) : undefined);
    expect(text(h)).toContain("未知"); expect(text(h)).toContain("丙账号"); expect(text(h)).toContain("无法读取");
    expect(text(h)).not.toContain("当前没有需要处理的事项");
    h.dispose();
  });
  test("the empty state shows only when there are no exceptions and nothing unknown", async () => {
    const h = await open("exceptions", path => path === "/platform/health" ? health({ exceptions: [] }) : undefined);
    expect(text(h)).toContain("当前没有需要处理的事项");
    h.dispose();
  });
  test("a failed read says so and does not claim everything is fine", async () => {
    const h = await featureHarness("./features/health/index.ts", "createHealthPage", async path => { if (path === "/platform/health") throw new Error("down"); return { accounts: [] }; }, true, ["exceptions"]);
    await h.page.refresh(); await flush();
    expect(text(h)).toContain("读取失败"); expect(text(h)).not.toContain("当前没有需要处理的事项");
    h.dispose();
  });
  test("a truncated list says so", async () => {
    const h = await open("exceptions", path => path === "/platform/health" ? health({ truncated: true }) : undefined);
    expect(text(h)).toContain("200");
    h.dispose();
  });
  test("non-operators make no request", async () => {
    const h = await featureHarness("./features/health/index.ts", "createHealthPage", async () => ({}), false, ["exceptions"]);
    await h.page.refresh(); await flush();
    expect(h.calls).toEqual([]);
    h.dispose();
  });
});

describe("account-scoped evidence views", () => {
  test.each([["runs", "运行记录"], ["diagnostics", "遥测"], ["schedules", "定时任务"], ["announcements", "主动广播"]])("%s asks for an account first and makes no evidence read until one is chosen", async (view, title) => {
    const h = await open(view);
    expect(h.calls.map((c: any) => c.path)).toEqual(["/platform/accounts"]);
    expect(text(h)).toContain("选择账号");
    expect(h.byId("health-account")).toBeTruthy();
    expect(text(h)).not.toContain(title === "遥测" ? "遥测数据" : "__never__");
    h.dispose();
  });
  test("choosing an account mounts the existing page and rewrites its reads to the account-scoped route", async () => {
    const h = await open("schedules");
    h.input("health-account", "u2", "change"); await flush();
    const reads = h.calls.map((c: any) => c.path).filter((p: string) => p !== "/platform/accounts");
    expect(reads.length).toBeGreaterThan(0);
    for (const path of reads) expect(path.startsWith("/platform/accounts/u2/")).toBe(true);
    expect(reads).toContain("/platform/accounts/u2/routines");
    expect(h.calls.every((c: any) => !c.options?.method)).toBe(true);
    expect(text(h)).toContain("定时任务");
    h.dispose();
  });
  test("the selection is remembered when the page is re-read, and switching accounts re-reads from the new one", async () => {
    const h = await open("runs");
    h.input("health-account", "u1", "change"); await flush();
    await h.page.refresh(); await flush();
    expect(h.byId("health-account").value).toBe("u1");
    expect(h.calls.map((c: any) => c.path)).toContain("/platform/accounts/u1/installations");
    h.input("health-account", "u2", "change"); await flush();
    expect(h.calls.map((c: any) => c.path)).toContain("/platform/accounts/u2/installations");
    h.dispose();
  });
  test("a write attempt is refused with the shell notice and never sent", async () => {
    const h = await open("announcements");
    h.input("health-account", "u1", "change"); await flush();
    const before = h.calls.length;
    await expect(h.page.platformRequest("/announcements/drafts", { method: "POST", body: {} })).rejects.toBeTruthy();
    expect(h.notices).toContain("平台视图只读，请使用该账号操作");
    expect(h.calls.length).toBe(before);
    await h.page.platformRequest("/announcements");
    expect(h.calls.at(-1)).toMatchObject({ path: "/platform/accounts/u1/announcements" });
    h.dispose();
  });
  test("write controls on the mounted page are hidden", async () => {
    const h = await open("schedules", path => path.endsWith("/routines") ? [{ routineId: "0f1e2d3c-4b5a-4968-8776-655443322110", displayName: "日报", agentId: "a", message: "m", everySeconds: 60, enabled: true, revision: 1, nextRunAt: 1, lastEnqueuedAt: null, schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" }, scheduleLabel: "每天 09:00", delivery: { kind: "none" }, owner: { kind: "console" }, status: "active" }] : undefined);
    h.input("health-account", "u1", "change"); await flush();
    const visible = h.page.node.querySelectorAll("button").filter((b: any) => !b.hidden && !b.ancestors().some((p: any) => p.hidden)).map((b: any) => b.textContent);
    for (const write of ["创建定时任务", "立即运行", "暂停", "删除", "保存"]) expect(visible.some((label: string) => label.includes(write))).toBe(false);
    h.dispose();
  });
});

describe("shell integration", () => {
  const sessionResponse = Response.json({ operator: true, user: null });
  async function operator(pending: unknown, hash = "") {
    const h = await harness({ stored: { "voxloom.console.token": "fixture-operator" }, transport: ((path: string) => {
      if (path.endsWith("/session")) return Promise.resolve(sessionResponse.clone());
      if (path.endsWith("/platform/health")) return pending instanceof Error ? Promise.reject(pending) : Promise.resolve(Response.json(health({ rooms: { pending } })));
      if (path.endsWith("/platform/accounts")) return Promise.resolve(Response.json(accountsList));
      return Promise.resolve(Response.json([]));
    }) as never });
    h.button("操作者令牌").click(); await tick(); h.button("使用本机已保存令牌").click(); await tick(); await tick();
    if (hash) { h.location.hash = hash; await tick(); await tick(); }
    return h;
  }
  const badge = (h: any) => h.root.querySelectorAll("*").find((node: any) => node.className === "nav-count" && node.parentNode?.textContent.startsWith("群接入"))!;
  test("an empty hash lands on 运行与健康 exceptions", async () => {
    const h = await operator(0);
    expect(h.location.hash).toBe("#health");
    expect(h.root.querySelectorAll("*").some((n: any) => n.getAttribute("data-feature") === "healthExceptions")).toBe(true);
  });
  test("the 群接入 badge shows rooms.pending and hides at 0", async () => {
    const shown = await operator(3);
    expect(badge(shown).hidden).toBe(false); expect(badge(shown).textContent).toContain("3");
    const none = await operator(0);
    expect(badge(none).hidden).toBe(true);
  });
  test("a failed health read hides the badge instead of showing 0", async () => {
    const h = await operator(new Error("down"));
    expect(badge(h).hidden).toBe(true); expect(badge(h).textContent).toBe("");
  });
  test("the badge is read once more when a page other than the health page is opened", async () => {
    const h = await operator(2, "#supply");
    expect(h.calls.filter((c: any) => c.path.endsWith("/platform/health")).length).toBeGreaterThan(0);
    expect(badge(h).textContent).toContain("2");
  });
});
