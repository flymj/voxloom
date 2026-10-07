import { describe, expect, test } from "bun:test";
import { deferred, fakeAgent, fakeCatalog, harness, tick } from "./support/app-harness.ts";
import { parseRoute, canonicalHash, routeHash, workspaceRoutes } from "../../src/admin/console/client/core/routes.ts";
import type { Routine } from "../../src/admin/console/client/features/routines/model.ts";

const mappings = [
  ["personalTasks", "tasks/mine", "我的任务"],
  ["overview", "tasks/overview", "概览"], ["ops", "tasks/boards", "任务看板"],
  ["runs", "tasks/history", "运行记录"], ["telemetry", "tasks/diagnostics", "诊断"],
  ["routines", "tasks/schedules", "定时任务"], ["announcements", "tasks/announcements", "主动广播"],
  ["workAccounts", "personal/accounts", "工作帐号"],
  ["library", "resources/libraries", "知识库"], ["knowledge", "resources/conversation-knowledge", "群知识"],
  ["connections", "resources/connections", "入站连接"], ["installations", "resources/destinations", "Agent 会话"],
  ["robots", "personal/delivery-robots", "推送机器人"], ["workspaces", "resources/repositories", "代码仓库"],
  ["targets", "personal/machines", "执行机器"], ["extensions", "resources/skills", "技能"],
  ["settings", "resources/models", "模型与运行"],
  ["accounts", "platform/accounts", "帐号管理"], ["groups", "platform/user-groups", "用户组"], ["provisions", "platform/shared-resources", "共享资源"],
] as const;
const primary = (h: Awaited<ReturnType<typeof harness>>) => h.root.querySelectorAll("nav").find(node => node.getAttribute("aria-label") === "主要导航")!;
// The nav badge reads the summary on every navigation; it is shell chrome, not page data.
const pageCalls = (h: Awaited<ReturnType<typeof harness>>, from: number) => h.calls.slice(from).filter(call => !call.path.endsWith("/personal-tasks/summary"));
const mounted = (h: Awaited<ReturnType<typeof harness>>) => h.root.querySelectorAll("*").filter(node => node.getAttribute("data-feature")).map(node => node.getAttribute("data-feature"));
const restored = { "voxloom.console.auth-mode": "" };
const uuid = "d3995b28-41da-4277-aa4b-ae7c2d6d11c3";
const lateRoutine: Routine = {
  routineId: "routine_previous_owner", displayName: "Obsolete private task", agentId: "agent_fake_one", message: "Previous owner's scheduled request",
  revision: 1, status: "active", enabled: true, schedule: { kind: "daily", time: "09:30", timezone: "Asia/Shanghai" },
  scheduleLabel: "每天 09:30", nextRunAt: 1800000000000, delivery: { kind: "none" }, owner: { kind: "console" },
};
const overview = { agents: { total: 0, enabled: 0 }, channels: { total: 0, enabled: 0, ready: 0, stale: 0, stopped: 0, connecting: 0, degraded: 0, needsAttention: 0 }, installations: { total: 0, active: 0 }, tasks: { total: 0, states: {} }, notificationFailures: 0, nextAction: "connect_channel" };

// Participants see no Task sub-view switcher, so shell mechanics that run through
// it (focus convergence, same-root leave guards) are exercised as the operator.
async function operatorHarness(extra?: (path: string) => Promise<Response> | undefined) {
  const h = await harness({ stored: { "voxloom.console.token": "fixture-operator" }, transport: path => path.endsWith("/session") ? Promise.resolve(Response.json({ operator: true, user: null })) : extra?.(path) });
  h.button("操作者令牌").click(); await tick(); h.button("使用本机已保存令牌").click(); await tick(); return h;
}

describe("pure route contract", () => {
  test("every old route round-trips through one closed workspace descriptor", () => {
    expect(Object.values(workspaceRoutes).flatMap(group => group.views.map(child => child.key)).sort()).toEqual(mappings.map(([key]) => key).sort());
    for (const [key, target] of mappings) {
      const parsed = parseRoute("#" + key);
      expect(parsed).toMatchObject({ page: "feature", root: target.split("/")[0], view: target.split("/")[1], key });
      expect(routeHash(parsed)).toBe("#" + target); expect(parseRoute("#" + target)).toEqual(parsed);
      expect(canonicalHash(canonicalHash("#" + key))).toBe("#" + target);
    }
  });
  test("Agent roots, new and encoded deep links remain identifiers, not permissions", () => {
    for (const hash of ["", "#", "#agents"]) expect(parseRoute(hash)).toEqual({ page: "list", selected: null });
    expect(parseRoute("#agents/new")).toEqual({ page: "new" });
    expect(parseRoute("#agents?selected=Legacy+Agent%2Bone")).toEqual({ page: "list", selected: "Legacy Agent+one" });
    expect(parseRoute("#agents/Legacy%20Agent%2Bone/edit")).toEqual({ page: "edit", id: "Legacy Agent+one" });
    expect(parseRoute("#account")).toEqual({ page: "feature", root: "account", key: "account" });
    expect(parseRoute("#tasks/" + uuid)).toEqual({ page: "task", id: uuid });
  });
  test("Agent workspace routes round-trip validated encoded IDs without taking new or malformed links", () => {
    for (const id of ["agent_fake_one", "Legacy.Agent-01:local", "旧 Agent+one"]) {
      const hash = "#agents/" + encodeURIComponent(id);
      expect(parseRoute(hash)).toEqual({ page: "feature", root: "agents", key: "agentWorkspace", id });
      expect(canonicalHash(hash)).toBe(hash);
    }
    expect(parseRoute("#agents/new")).toEqual({ page: "new" });
    for (const hash of ["#agents/%6eew", "#agents/", "#agents/%", "#agents/%FF", "#agents/%2f", "#agents/%5c", "#agents/..", "#agents/%00", "#agents/ok/extra", "#agents/ok?x=1", "#agents/ok\n"]) {
      expect(parseRoute(hash)).toEqual({ page: "not-found" });
    }
  });
  test.each(["#agents/ok/edit\n", "#tasks/" + uuid + "\n", "#tasks/" + uuid.toUpperCase(), "#agents/../edit", "#agents/./edit", "#agents/%C2%80/edit", "#agents/%/edit", "#agents/%FF/edit", "#agents?selected=a%2fb", "#agents?selected=a%5cb", "#agents?selected=..", "#agents?selected=ok&selected=other", "#agents?selected=ok&", "#agents?unknown=ok", "#agents?selected=", "#agents/new?selected=ok", "#tasks/overview/extra", "#resources/../models", "#platform/accounts?owner=other", "#account?return=https://evil.invalid", "#token=private-secret", "#constructor", "#toString", "#resources/__proto__"])("rejects malformed or non-allowlisted route %s", hash => {
    expect(parseRoute(hash)).toEqual({ page: "not-found" }); expect(canonicalHash(hash)).toBe("#not-found");
  });
});

describe("navigation convergence", () => {
  test.each([["#tasks", "运行记录"], ["#resources", "入站连接"], ["#platform", "共享资源"]])("focused secondary navigation survives a successful %s view replacement", async (hash, label) => {
    const asOperator = hash === "#platform" || hash === "#tasks";
    const h = asOperator ? await operatorHarness() : await harness(); if (!asOperator) await h.login();
    h.location.hash = hash!; await tick(); const source = h.button(label!); source.focus(); source.click(); await tick();
    expect(source.isConnected).toBe(false);
    expect(h.document.activeElement?.isConnected).toBe(true);
    expect(h.document.activeElement === h.button(label!)).toBe(true);
    expect(h.document.activeElement.getAttribute("aria-current")).toBe("page");
    h.history.back(); await tick();
    expect(h.document.activeElement?.isConnected).toBe(true); expect(h.document.activeElement.getAttribute("aria-current")).toBe("page");
    expect(h.document.activeElement.textContent).not.toBe(label);
    h.history.forward(); await tick(); expect(h.document.activeElement === h.button(label!)).toBe(true);
  });

  test("a destination without secondary navigation gets a focused heading only from a focused secondary origin", async () => {
    const h = await operatorHarness(); h.location.hash = "#tasks"; await tick(); h.button("概览").focus();
    h.location.hash = "#unknown"; await tick();
    expect(h.document.activeElement?.isConnected).toBe(true); expect(h.document.activeElement?.tagName).toBe("H1");
    expect(h.document.activeElement?.textContent).toBe("未找到页面"); expect(h.document.activeElement?.tabIndex).toBe(-1);
  });

  test("initial load, refresh and navigation from outside secondary controls never claim focus", async () => {
    const h = await operatorHarness(path => path.endsWith("/overview") ? Promise.resolve(Response.json(overview)) : undefined);
    h.location.hash = "#tasks/overview"; await tick();
    expect(h.document.activeElement).toBeNull(); const account = h.button("我的账号"); account.focus();
    h.button("运行记录").click(); await tick(); expect(h.document.activeElement === account).toBe(true);
    h.location.hash = "#tasks/overview"; await tick(); const tab = h.button("概览"); tab.focus();
    h.button("重新读取概览").click(); await tick(); expect(h.document.activeElement === tab).toBe(true); expect(tab.isConnected).toBe(true);
  });

  test("reset while a focused navigation awaits a leave answer cannot autofocus the next account", async () => {
    const h = await harness({ catalog: { ...fakeCatalog, providers: { p: { label: "Provider", base_url: "", api_format: "openai", credential_status: "available" } } } }); await h.login();
    h.location.hash = "#settings"; await tick(); h.button("编辑供应商 p").click(); await tick(); h.input("provider-label", "Old account draft");
    const tab = h.button("入站连接"); tab.focus(); tab.click(); await tick(); const question = h.document.body.querySelector("dialog")!;
    h.store.set("voxloom.console.logout-epoch", "focus-reset"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" }); await tick();
    const username = h.byId("auth-username"); username.focus(); await h.login(); const afterLogin = h.document.activeElement;
    question.dispatch("close"); await tick();
    expect(h.location.hash).toBe("#agents"); expect(h.document.activeElement === afterLogin).toBe(true);
    expect(h.document.activeElement === username).toBe(true); expect(h.root.textContent).not.toContain("Old account draft");
  });

  test("unknown fragments are scrubbed even while a dirty history leave stays on its source", async () => {
    const h = await harness(); await h.login(); h.button("创建 Agent").click(); await tick(); h.input("field-displayName", "Keep draft");
    h.location.hash = "#unknown?token=private-fixture"; await tick();
    expect(JSON.stringify(h.history.entries)).not.toContain("private-fixture"); h.button("继续编辑").click(); await tick();
    expect(h.location.hash).toBe("#agents/new"); expect(h.byId("field-displayName").value).toBe("Keep draft");
    h.history.forward(); await tick(); h.button("放弃并离开").click(); await tick();
    expect(h.location.hash).toBe("#not-found"); expect(h.root.textContent).toContain("未找到页面");
  });

  test.each(mappings)("legacy #%s selects its exact canonical child %s", async (legacy, target, label) => {
    const h = target.startsWith("platform/") ? await operatorHarness() : await harness();
    if (!target.startsWith("platform/")) await h.login();
    h.location.hash = "#" + legacy; await tick();
    // Participants spell their own task list #tasks; every other row keeps the canonical child.
    expect(h.location.hash).toBe("#" + (legacy === "personalTasks" && !target.startsWith("platform/") ? "tasks" : target));
    expect(mounted(h)).toEqual([legacy]);
    const crumb = h.root.querySelectorAll("*").find(node => node.className === "breadcrumbs")!;
    expect(crumb.textContent).toContain(label);
    expect(h.calls.filter(call => call.init.method !== "GET" && !call.path.endsWith("/login"))).toEqual([]);
  });

  test.each([["tasks", "tasks/mine", "personalTasks"], ["resources", "resources/libraries", "library"], ["platform", "platform/accounts", "accounts"]])("#%s has an explicit default", async (root, target, feature) => {
    const h = root === "platform" ? await operatorHarness() : await harness(); if (root !== "platform") await h.login();
    h.location.hash = "#" + root; await tick(); expect(h.location.hash).toBe("#" + (root === "tasks" ? "tasks" : target)); expect(mounted(h)).toEqual([feature]);
  });

  test("participant: three destinations, no platform nav; resources stay reachable from the secondary area", async () => {
    const h = await harness(); await h.login("home");
    expect(primary(h).querySelectorAll("button").map(node => node.textContent.replace(/\d+$/, ""))).toEqual(["首页", "我的任务", "个人资源", "我的账号"]);
    expect(h.button("我的账号").ancestors().some(node => node.className === "topbar")).toBe(false);
    expect(h.root.querySelectorAll("nav").some(node => node.getAttribute("aria-label") === "平台管理")).toBe(false);
    h.button("创建与配置 Agent").click(); await tick(); h.button("资源").click(); await tick();
    const subnav = h.root.querySelectorAll("nav").find(node => node.getAttribute("aria-label") === "资源视图")!;
    const expected = mappings.filter(([, path]) => path.startsWith("resources/"));
    expect(subnav.querySelectorAll("button").map(node => node.textContent)).toEqual(expected.map(([, , name]) => name));
    for (const [key, target, name] of expected) { h.button(name).click(); await tick(); expect(h.location.hash).toBe("#" + target); expect(mounted(h)).toEqual([key]); }
  });

  for (const operator of [true]) test(`only three primary destinations; complete secondary coverage (operator=${operator})`, async () => {
    const h = operator ? await operatorHarness() : await harness(); if (!operator) await h.login();
    expect(primary(h).querySelectorAll("button").map(node => node.textContent.replace(/\d+$/, ""))).toEqual(["Agents", "任务", "资源", "个人资源"]);
    expect(h.button("我的账号").ancestors().some(node => node.className === "topbar")).toBe(true);
    const platform = h.root.querySelectorAll("nav").find(node => node.getAttribute("aria-label") === "平台管理");
    expect(Boolean(platform)).toBe(operator);
    if (platform) expect(platform.querySelectorAll("button").map(node => node.textContent)).toEqual(["平台管理"]);
    const found: string[] = [];
    for (const [root, label] of [["tasks", "任务"], ["resources", "资源"], ["personal", "个人资源"], ...(operator ? [["platform", "平台管理"]] : [])]) {
      h.button(label!).click(); await tick();
      const subnav = h.root.querySelectorAll("nav").find(node => node.getAttribute("aria-label") === label + "视图")!;
      expect(subnav).toBeTruthy();
      const expected = mappings.filter(([, path]) => path.startsWith(root + "/"));
      expect(subnav.querySelectorAll("button").map(node => node.textContent)).toEqual(expected.map(([, , name]) => name));
      for (const [key, target, name] of expected) {
        h.button(name).click(); await tick(); expect(h.location.hash).toBe("#" + target); expect(mounted(h)).toEqual([key]); found.push(key);
        expect(h.button(label!).getAttribute("aria-current")).toBe("page");
      }
    }
    expect(new Set(found).size).toBe(found.length); expect(found.length).toBe(operator ? 20 : 17);
  });

  test.each(["#platform", "#platform/accounts", "#platform/shared-resources", "#platform/user-groups", "#accounts", "#groups", "#provisions"])("personal %s is denied before platform reads", async hash => {
    const h = await harness(); await h.login(); const before = h.calls.length; h.location.hash = hash; await tick();
    expect(h.root.textContent).toContain("无权访问"); expect(mounted(h)).toEqual([]); expect(pageCalls(h, before)).toEqual([]);
    h.button("返回首页").click(); await tick(); expect(h.location.hash).toBe("#home");
  });

  test.each(["#unknown?token=private-fixture", "#resources/unknown", "#tasks/OVERVIEW", "#agents/%2f/edit", "#agents/%5c/edit", "#agents/%00/edit", "#agents/%2e%2e/edit", "#agents/%zz/edit", "#agents?selected=ok&token=private-fixture", "#runs?token=private-fixture", "#account/extra"])("invalid %s never falls back or reflects URL input", async hash => {
    const h = await harness(); await h.login(); const before = h.calls.length; h.location.hash = hash; await tick();
    expect(h.location.hash).toBe("#not-found"); expect(h.root.textContent).toContain("未找到页面"); expect(mounted(h)).toEqual([]);
    expect(h.document.getElementById("agent-search")).toBeNull(); expect(h.root.textContent).not.toContain("private-fixture");
    expect(h.root.querySelectorAll("*").some(node => [...node.attributes.values()].some(value => value.includes("private-fixture")))).toBe(false);
    expect(pageCalls(h, before)).toEqual([]); expect(JSON.stringify(h.history.entries)).not.toContain("private-fixture");
    h.button("返回首页").click(); await tick(); expect(h.location.hash).toBe("#home");
  });

  test("a saved private task ID loads the owner API and retries GET without substituting Ops", async () => {
    const h = await harness({ hash: "#tasks/" + uuid, stored: restored, transport: path => path.endsWith("/session") ? Promise.resolve(Response.json({ operator: false, user: { userId: uuid, username: "person", enabled: true } })) : path.endsWith("/personal-tasks/" + uuid) ? Promise.resolve(Response.json({ code: "not_found" }, { status: 404 })) : path.endsWith("/personal-tasks?limit=20") ? Promise.resolve(Response.json([])) : undefined });
    expect(h.location.hash).toBe("#tasks/" + uuid); expect(h.root.textContent).toContain("未找到此任务或无法访问");
    expect(mounted(h)).toEqual(["personalTasks"]); expect(h.document.getElementById("agent-search")).toBeNull();
    const before = h.calls.length; h.button("重新读取我的任务").click(); await tick();
    expect(h.location.hash).toBe("#tasks/" + uuid); expect(h.calls.slice(before).map(call => call.path)).toEqual(["/api/auth/v1/personal-tasks/" + uuid, "/api/auth/v1/personal-tasks?limit=20", "/api/auth/v1/personal-tasks/summary", "/api/auth/v1/agents"]); // the page now loads the list, counts and agent names beside the task
    h.button("我的任务").click(); await tick(); expect(h.location.hash).toBe("#tasks"); expect(mounted(h)).toEqual(["personalTasks"]);
    expect(h.calls.some(call => /ops|boards/.test(call.path))).toBe(false);
  });

  test.each(["agent_fake_one", "Legacy.Agent-01:local", "旧 Agent+one"])("valid encoded Agent ID %s keeps selected and edit links", async id => {
    const h = await harness({ hash: "#agents?selected=" + encodeURIComponent(id), stored: restored, agents: [fakeAgent({ agentId: id })] });
    expect(h.location.hash).toBe("#agents?selected=" + encodeURIComponent(id));
    h.button("完整配置").click(); await tick(); expect(h.location.hash).toBe("#agents/" + encodeURIComponent(id) + "/edit");
    expect(h.byId("field-displayName").value).toBe("Fake Agent");
  });

  test("legacy feature-owned actions route through the host and load only the chosen child", async () => {
    const h = await harness({ transport: path => path.endsWith("/overview") ? Promise.resolve(Response.json(overview)) : path.endsWith("/channels") ? Promise.resolve(Response.json([])) : undefined });
    await h.login(); const before = h.calls.length;
    h.location.hash = "#overview"; await tick(); expect(pageCalls(h, before).map(call => call.path)).toEqual(["/api/admin/v1/overview"]);
    h.button("接入连接").click(); await tick(); expect(h.location.hash).toBe("#resources/connections"); expect(mounted(h)).toEqual(["connections"]);
    expect(h.calls.slice(before).every(call => call.init.headers.get("x-voxloom-account-id") === "user_fake")).toBe(true);
    expect(h.calls.slice(before).some(call => call.path.includes("knowledge/manage") || call.path.endsWith("/robots"))).toBe(false);
  });

  test("same-root subview navigation retains the live draft on Stay, scrubs on Discard, and preserves Back/Forward", async () => {
    const h = await operatorHarness(path => path.endsWith("/routines") ? Promise.resolve(Response.json([])) : undefined);
    h.button("任务").click(); await tick(); h.button("定时任务").click(); await tick();
    h.button("创建定时任务").click(); await tick(); h.input("routine-name", "Keep task draft");
    const page = h.root.querySelectorAll("*").find(node => node.getAttribute("data-feature") === "routines")!;
    const tab = h.button("运行记录"); tab.focus(); tab.click(); await tick(); h.button("留在此页").click(); await tick();
    expect(h.document.activeElement === tab).toBe(true); expect(tab.isConnected).toBe(true);
    // Routines may rebuild its own controls while asking; the host must retain
    // the authored page and draft rather than create another child instance.
    expect(h.location.hash).toBe("#tasks/schedules"); expect(page.isConnected).toBe(true);
    const input = h.byId("routine-name"); expect(input.value).toBe("Keep task draft");
    h.button("运行记录").click(); await tick(); h.button("放弃修改").click(); await tick();
    expect(mounted(h)).toEqual(["runs"]); expect(input.value).toBe(""); expect(page.isConnected).toBe(false);
    expect(h.document.activeElement?.isConnected).toBe(true); expect(h.document.activeElement === h.button("运行记录")).toBe(true);
    const stack = h.history.entries; h.history.back(); await tick(); expect(mounted(h)).toEqual(["routines"]);
    h.history.forward(); await tick(); expect(mounted(h)).toEqual(["runs"]); expect(h.history.entries).toEqual(stack);
  });

  test("same-root Save-and-leave keeps the authored editor mounted until its write settles", async () => {
    const gate = deferred<Response>();
    const h = await harness({ catalog: { providers: { p: { label: "Provider" } }, catalog: {} }, transport: (path, init) => path.endsWith("/models/providers/p") && init.method === "PUT" ? gate.promise : undefined });
    await h.login(); h.location.hash = "#settings"; await tick(); h.button("编辑供应商 p").click(); await tick();
    h.input("provider-label", "Saved model draft");
    const page = h.root.querySelectorAll("*").find(node => node.getAttribute("data-feature") === "settings")!;
    const tab = h.button("入站连接"); tab.focus(); tab.click(); await tick(); expect(page.isConnected).toBe(true);
    h.button("继续编辑").click(); await tick(); expect(h.byId("provider-label").value).toBe("Saved model draft");
    expect(h.document.activeElement === tab).toBe(true); expect(tab.isConnected).toBe(true);
    h.button("入站连接").click(); await tick(); h.button("保存并离开").click(); await tick();
    expect(page.isConnected).toBe(true); expect(h.location.hash).toBe("#resources/models");
    const blocked = h.button("群知识"); blocked.focus(); blocked.click(); await tick(); expect(h.location.hash).toBe("#resources/models");
    expect(h.document.activeElement === blocked).toBe(true); expect(blocked.isConnected).toBe(true);
    expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true);
    gate.resolve(Response.json({})); await tick();
    expect(h.location.hash).toBe("#resources/connections"); expect(mounted(h)).toEqual(["connections"]); expect(page.isConnected).toBe(false);
    expect(h.document.activeElement?.isConnected).toBe(true); expect(h.document.activeElement === h.button("入站连接")).toBe(true);
    expect(h.calls.filter(call => call.init.method === "PUT")).toHaveLength(1);
    expect(h.history.entries.map(entry => entry.hash)).toEqual(["#agents", "#resources/models", "#resources/connections"]);
    h.history.back(); await tick(); expect(mounted(h)).toEqual(["settings"]);
    h.history.forward(); await tick(); expect(mounted(h)).toEqual(["connections"]);
  });

  test("the late Routine sentinel renders when its request is still current", async () => {
    const pending = deferred<Response>();
    const h = await harness({ transport: path => path.endsWith("/routines") ? pending.promise : undefined }); await h.login();
    h.location.hash = "#routines"; await tick(); expect(h.root.textContent).not.toContain(lateRoutine.displayName);
    pending.resolve(Response.json([lateRoutine])); await tick();
    expect(h.root.textContent).toContain(lateRoutine.displayName); expect(h.button(lateRoutine.displayName).isConnected).toBe(true);
  });

  test("old secondary controls and delayed reads cannot transfer into another child or account", async () => {
    const pending = deferred<Response>(); let userId = "user_first";
    const lateRobot = { robotId: "r_old", provider: "dingtalk_robot", createdAt: 0, updatedAt: 0, lastError: "", sendsLastMinute: 0, displayName: "Obsolete private robot", aliases: [], enabled: true, revision: 1, securityMode: "sign", credentialStatus: "ok", credentialGeneration: 1, ratePerMinute: 15, health: "unknown", blockedUntil: 0, bindingCount: 0 };
    const h = await harness({ transport: path => path.endsWith("/session") ? Promise.resolve(Response.json({ operator: false, user: { userId, username: userId, enabled: true } })) : path.endsWith("/login") ? Promise.resolve(Response.json({ userId })) : path.endsWith("/robots") ? pending.promise : undefined });
    await h.login(); h.location.hash = "#robots"; await tick(); const old = h.button("执行机器");
    h.button("创建与配置 Agent").click(); await tick(); h.button("资源").click(); await tick(); h.button("入站连接").click(); await tick(); const before = h.calls.length; old.click(); await tick();
    expect(h.location.hash).toBe("#resources/connections"); expect(h.calls.length).toBe(before);
    h.store.set("voxloom.console.logout-epoch", "new-owner"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" }); await tick();
    userId = "user_second"; await h.login(); const after = h.calls.length;
    old.click(); pending.resolve(Response.json([lateRobot])); await tick();
    expect(pageCalls(h, after)).toEqual([]); expect(h.location.hash).toBe("#agents"); expect(h.root.textContent).not.toContain(lateRobot.displayName);
    expect(h.calls.slice(before).filter(call => call.path.endsWith("/agents")).every(call => call.init.headers.get("x-voxloom-account-id") === "user_second")).toBe(true);
  });
});
