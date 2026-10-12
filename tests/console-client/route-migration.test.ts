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
  test("team routes: list, new and one team round-trip; nested or malformed team links are not-found", () => {
    expect(parseRoute("#teams")).toEqual({ page: "feature", root: "teams", key: "teams" });
    expect(parseRoute("#teams/new")).toEqual({ page: "feature", root: "teams", key: "teams", id: "new" });
    expect(parseRoute("#teams/team-1")).toEqual({ page: "feature", root: "teams", key: "teams", id: "team-1" });
    for (const hash of ["#teams", "#teams/new", "#teams/team-1", "#teams/" + encodeURIComponent("旧 team+1")]) {
      expect(canonicalHash(hash)).toBe(hash); expect(canonicalHash(hash, "participant")).toBe(hash);
    }
    for (const hash of ["#teams/a/b", "#teams/", "#teams/%", "#teams/%2f", "#teams/..", "#teams/ok?x=1", "#teams/ok\n"]) expect(parseRoute(hash)).toEqual({ page: "not-found" });
    expect(parseRoute("#teams/team-1", "operator")).toEqual({ page: "not-found" });
  });
  test("a task deep link may name the collaboration tab, nothing else", () => {
    expect(parseRoute("#tasks/" + uuid + "/collab")).toEqual({ page: "task", id: uuid, tab: "collab" });
    expect(canonicalHash("#tasks/" + uuid + "/collab", "participant")).toBe("#tasks/" + uuid + "/collab");
    expect(canonicalHash("#tasks/" + uuid)).toBe("#tasks/" + uuid);
    for (const hash of ["#tasks/" + uuid + "/process", "#tasks/" + uuid + "/collab/x", "#tasks/" + uuid + "/collab?x=1", "#tasks/not-a-uuid/collab"]) expect(parseRoute(hash)).toEqual({ page: "not-found" });
    expect(parseRoute("#tasks/" + uuid + "/collab", "operator")).toEqual({ page: "not-found" });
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
  test.each([["#health", "运行记录"], ["#resources", "入站连接"], ["#access", "用户组"]])("focused secondary navigation survives a successful %s view replacement", async (hash, label) => {
    const asOperator = hash === "#access" || hash === "#health";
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

  test("focused flat configuration navigation survives Agent-editor and resource transitions", async () => {
    const h = await harness(); await h.login();
    const incoming = h.button("入站连接"); incoming.focus(); incoming.click(); await tick();
    expect(incoming.isConnected).toBe(false);
    expect(h.document.activeElement === h.button("入站连接")).toBe(true);
    const agents = h.button("Agents"); agents.focus(); agents.click(); await tick();
    expect(agents.isConnected).toBe(false);
    expect(h.location.hash).toBe("#agents/" + encodeURIComponent(fakeAgent().agentId) + "/edit");
    expect(h.document.activeElement === h.button("Agents")).toBe(true);
    expect(h.document.activeElement?.getAttribute("aria-current")).toBe("page");
    const returning = h.button("入站连接"); returning.focus(); returning.click(); await tick();
    expect(returning.isConnected).toBe(false);
    expect(h.document.activeElement === h.button("入站连接")).toBe(true);
    expect(h.document.activeElement?.getAttribute("aria-current")).toBe("page");
  });

  test("a destination without secondary navigation gets a focused heading only from a focused secondary origin", async () => {
    const h = await operatorHarness(); h.location.hash = "#health"; await tick(); h.button("运行记录").focus();
    h.location.hash = "#unknown"; await tick();
    expect(h.document.activeElement?.isConnected).toBe(true); expect(h.document.activeElement?.tagName).toBe("H1");
    expect(h.document.activeElement?.textContent).toBe("未找到页面"); expect(h.document.activeElement?.tabIndex).toBe(-1);
  });

  test("initial load, refresh and navigation from outside secondary controls never claim focus", async () => {
    const h = await operatorHarness(path => path.endsWith("/users") || path.endsWith("/invitations") ? Promise.resolve(Response.json([])) : undefined);
    h.location.hash = "#access/accounts"; await tick();
    expect(h.document.activeElement).toBeNull(); const outside = h.button("切换到个人账号"); outside.focus();
    h.button("用户组").click(); await tick(); expect(h.document.activeElement === outside).toBe(true);
    h.location.hash = "#access/accounts"; await tick(); const tab = h.button("帐号"); tab.focus();
    h.button("重新读取").click(); await tick(); expect(h.document.activeElement === tab).toBe(true); expect(tab.isConnected).toBe(true);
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

  // The operator's old platform rows land on the new roots (spec §4.6); everything else keeps its participant child.
  const operatorLanding: Record<string, [string, string, string]> = { accounts: ["access/accounts", "accessAccounts", "用户与授权 / 帐号"], groups: ["access/groups", "accessGroups", "用户与授权 / 用户组"], provisions: ["supply", "provisions", "供给"] };
  test.each(mappings)("legacy #%s selects its exact canonical child %s", async (legacy, target, label) => {
    const platform = target.startsWith("platform/");
    const h = platform ? await operatorHarness() : await harness();
    if (!platform) await h.login();
    h.location.hash = "#" + legacy; await tick();
    const [hash, feature, crumbText] = platform ? operatorLanding[legacy]! : [legacy === "personalTasks" ? "tasks" : target, legacy, label];
    // Participants spell their own task list #tasks; every other row keeps the canonical child.
    expect(h.location.hash).toBe("#" + hash);
    expect(mounted(h)).toEqual([feature]);
    const crumb = h.root.querySelectorAll("*").find(node => node.className === "breadcrumbs")!;
    expect(crumb.textContent).toContain(crumbText);
    expect(h.calls.filter(call => call.init.method !== "GET" && !call.path.endsWith("/login"))).toEqual([]);
  });

  test.each([["tasks", "tasks/mine", "personalTasks"], ["resources", "resources/libraries", "library"], ["platform", "access/accounts", "accessAccounts"]])("#%s has an explicit default", async (root, target, feature) => {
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

  test("operator: four primary destinations; complete secondary coverage of 用户与授权 and 运行与健康", async () => {
    const h = await operatorHarness(path => path.endsWith("/overview") ? Promise.resolve(Response.json(overview)) : undefined);
    expect(primary(h).querySelectorAll("button").map(node => node.textContent.replace(/\d+$/, ""))).toEqual(["用户与授权", "供给", "群接入", "运行与健康"]);
    expect(h.root.querySelectorAll("button").some(node => node.textContent === "我的账号")).toBe(false);
    expect(h.root.querySelectorAll("nav").some(node => node.getAttribute("aria-label") === "平台管理")).toBe(false);
    const found: string[] = [];
    for (const [label, views] of [["用户与授权", [["帐号", "access/accounts", "accessAccounts"], ["用户组", "access/groups", "accessGroups"], ["平台 Agent", "access/agents", "accessAgents"]]],
      ["运行与健康", [["需要处理", "health", "healthExceptions"], ["运行记录", "health/runs", "healthRuns"], ["诊断", "health/diagnostics", "healthDiagnostics"], ["定时任务", "health/schedules", "healthSchedules"], ["主动广播", "health/announcements", "healthAnnouncements"]]]] as const) {
      h.button(label).click(); await tick();
      const subnav = h.root.querySelectorAll("nav").find(node => node.getAttribute("aria-label") === label + "视图")!;
      expect(subnav).toBeTruthy();
      expect(subnav.querySelectorAll("button").map(node => node.textContent)).toEqual(views.map(([name]) => name));
      for (const [name, target, key] of views) {
        h.button(name).click(); await tick(); expect(h.location.hash).toBe("#" + target); expect(mounted(h)).toEqual(key === "accessAgents" ? [] : [key]); found.push(key);
        expect(h.button(label).getAttribute("aria-current")).toBe("page");
      }
    }
    // 供给 and 群接入 are single pages: no secondary navigation, one feature each.
    for (const [label, target, key] of [["供给", "supply", "provisions"], ["群接入", "rooms", "rooms"]] as const) {
      h.button(label).click(); await tick(); expect(h.location.hash).toBe("#" + target); expect(mounted(h)).toEqual([key]);
      expect(h.root.querySelectorAll("nav").some(node => node.getAttribute("aria-label") === label + "视图")).toBe(false); found.push(key);
    }
    expect(new Set(found).size).toBe(found.length); expect(found.length).toBe(10);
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
    expect(h.location.hash).toBe("#tasks/" + uuid); expect(h.calls.slice(before).map(call => call.path)).toEqual(["/api/auth/v1/personal-tasks/" + uuid, "/api/auth/v1/personal-tasks?limit=20", "/api/auth/v1/personal-tasks/summary", "/api/auth/v1/agents", "/api/auth/v1/personal-schedules"]); // the page now loads the list, counts, agent names and the person's schedules beside the task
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
    const h = await operatorHarness(path => path.endsWith("/groups") || path.endsWith("/users") || path.endsWith("/invitations") ? Promise.resolve(Response.json([])) : undefined);
    h.button("用户与授权").click(); await tick(); h.button("用户组").click(); await tick();
    h.button("新建用户组").click(); await tick(); h.input("group-name", "Keep group draft");
    const page = h.root.querySelectorAll("*").find(node => node.getAttribute("data-feature") === "accessGroups")!;
    const tab = h.button("帐号"); tab.focus(); tab.click(); await tick(); h.button("继续编辑").click(); await tick();
    expect(h.document.activeElement === tab).toBe(true); expect(tab.isConnected).toBe(true);
    // The page may rebuild its own controls while asking; the host must retain
    // the authored page and draft rather than create another child instance.
    expect(h.location.hash).toBe("#access/groups"); expect(page.isConnected).toBe(true);
    const input = h.byId("group-name"); expect(input.value).toBe("Keep group draft");
    h.button("帐号").click(); await tick(); h.button("放弃并离开").click(); await tick();
    expect(mounted(h)).toEqual(["accessAccounts"]); expect(input.value).toBe(""); expect(page.isConnected).toBe(false);
    expect(h.document.activeElement?.isConnected).toBe(true); expect(h.document.activeElement === h.button("帐号")).toBe(true);
    const stack = h.history.entries; h.history.back(); await tick(); expect(mounted(h)).toEqual(["accessGroups"]);
    h.history.forward(); await tick(); expect(mounted(h)).toEqual(["accessAccounts"]); expect(h.history.entries).toEqual(stack);
  });

  test("same-root Save-and-leave keeps the authored editor mounted until its write settles", async () => {
    const gate = deferred<Response>();
    const h = await harness({ catalog: { providers: { p: { label: "Provider" } }, catalog: {} }, transport: (path, init) => path.endsWith("/models/providers/p") && init.method === "PUT" ? gate.promise : undefined });
    await h.login(); const initialHistory = h.history.entries.map(entry => entry.hash);
    h.location.hash = "#settings"; await tick(); h.button("编辑供应商 p").click(); await tick();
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
    expect(h.history.entries.map(entry => entry.hash)).toEqual([...initialHistory, "#resources/models", "#resources/connections"]);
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

// ---- operator route mapping (operator console spec §4.6) ----
import snapshot from "./fixtures/route-tables.snapshot.json" with { type: "json" };

const op = (hash: string) => canonicalHash(hash, "operator");
/** [old or new spelling, canonical destination]. Every row of spec §4.6 plus the new roots themselves. */
export const operatorMatrix: ReadonlyArray<readonly [string, string]> = [
  ["", "#health"], ["#", "#health"],
  ["#agents", "#access/agents"], ["#agents/new", "#agents/new"], ["#agents/agent_one/edit", "#agents/agent_one/edit"], ["#agents/agent_one", "#agents/agent_one/edit"], ["#agents?selected=agent_one", "#access/agents?selected=agent_one"], ["#access/agents/manage", "#access/agents"],
  ["#platform", "#access/accounts"], ["#platform/accounts", "#access/accounts"], ["#accounts", "#access/accounts"],
  ["#platform/user-groups", "#access/groups"], ["#groups", "#access/groups"],
  ["#platform/shared-resources", "#supply"], ["#provisions", "#supply"],
  ["#installations", "#rooms"], ["#resources/destinations", "#rooms"],
  ["#overview", "#health"], ["#tasks/overview", "#health"],
  ["#runs", "#health/runs"], ["#tasks/history", "#health/runs"],
  ["#telemetry", "#health/diagnostics"], ["#tasks/diagnostics", "#health/diagnostics"],
  ["#routines", "#health/schedules"], ["#tasks/schedules", "#health/schedules"],
  ["#announcements", "#health/announcements"], ["#tasks/announcements", "#health/announcements"],
  ["#access", "#access/accounts"], ["#access/accounts", "#access/accounts"], ["#access/groups", "#access/groups"], ["#access/agents", "#access/agents"],
  ["#supply", "#supply"], ["#rooms", "#rooms"],
  ["#health", "#health"], ["#health/exceptions", "#health"], ["#health/runs", "#health/runs"], ["#health/diagnostics", "#health/diagnostics"],
  ["#health/schedules", "#health/schedules"], ["#health/announcements", "#health/announcements"],
];
/** Old tenant-workspace routes with no operator destination: a recoverable not-found, never a silent reset. */
export const operatorNotFound: readonly string[] = [
  "#tasks", "#tasks/mine", "#personalTasks", "#tasks/boards", "#ops", "#tasks/" + uuid, "#account", "#home",
  "#personal", "#personal/accounts", "#personal/delivery-robots", "#personal/machines", "#resources", "#resources/libraries", "#resources/conversation-knowledge",
  "#resources/connections", "#resources/repositories", "#resources/skills", "#resources/models", "#resources/delivery-robots", "#resources/machines",
  "#health/bogus", "#access/bogus", "#bogus", "#agents/%FF", "#agents/%2f/edit",
];
describe("operator route mapping", () => {
  test.each(operatorMatrix.map(row => [...row] as [string, string]))("%s -> %s", (hash, target) => {
    expect(op(hash)).toBe(target);
    expect(op(target)).toBe(target); // canonical hashes are stable
    expect(parseRoute(hash, "operator").page).toBe(target === "#agents/new" ? "new" : target.startsWith("#agents/") ? "edit" : target.startsWith("#access/agents") ? "list" : "feature");
  });
  test.each([...operatorNotFound])("%s is a recoverable not-found", (hash: string) => {
    expect(parseRoute(hash, "operator")).toEqual({ page: "not-found" });
    expect(op(hash)).toBe("#not-found");
  });
  test("the operator routes carry root, view and a registered feature key", () => {
    expect(parseRoute("#access/groups", "operator")).toMatchObject({ page: "feature", root: "access", view: "groups", key: "accessGroups" });
    expect(parseRoute("#supply", "operator")).toMatchObject({ page: "feature", root: "supply", key: "provisions" });
    expect(parseRoute("#health", "operator")).toMatchObject({ page: "feature", root: "health", view: "exceptions" });
    expect(parseRoute("#rooms", "operator")).toMatchObject({ page: "feature", root: "rooms" });
  });
  test("the matrix covers every old operator spelling named in the spec (table size guard)", () => {
    expect(operatorMatrix.length + operatorNotFound.length).toBeGreaterThanOrEqual(60);
  });
});
describe("participant, pending and default parsing are byte-for-byte what they were", () => {
  const table = snapshot as Record<string, Record<"participant" | "pending" | "default", { route: unknown; canonical: string }>>;
  test("snapshot size", () => { expect(Object.keys(table).length).toBeGreaterThanOrEqual(50); });
  test.each(Object.keys(table))("%j", (hash: string) => {
    expect({ route: parseRoute(hash, "participant"), canonical: canonicalHash(hash, "participant") }).toEqual(table[hash]!.participant as never);
    expect({ route: parseRoute(hash, "pending"), canonical: canonicalHash(hash, "pending") }).toEqual(table[hash]!.pending as never);
    expect({ route: parseRoute(hash), canonical: canonicalHash(hash) }).toEqual(table[hash]!.default as never);
  });
});

describe("personal plugin route contract", () => {
  test("installed marketplace and exact plugin hashes round-trip, legacy workAccounts migrates and account stays login settings", () => {
    for (const hash of ["#personal/accounts", "#personal/accounts/marketplace", "#personal/accounts/plugins/fourth"]) { expect(canonicalHash(hash, "participant")).toBe(hash); expect(parseRoute(hash, "operator")).toEqual({page: "not-found"}); }
    expect(canonicalHash("#workAccounts", "participant")).toBe("#personal/accounts"); expect(canonicalHash("#account", "participant")).toBe("#account");
    expect(parseRoute("#personal/accounts/plugins/fourth", "participant")).toMatchObject({key: "workAccounts", pluginView: "manage", pluginId: "fourth"});
    for (const id of ["%66ourth", "%2f", "..", "x/y", "A1", "x?owner=other", "x\n", "a".repeat(65)]) expect(parseRoute("#personal/accounts/plugins/" + id, "participant")).toEqual({page: "not-found"});
  });
});
