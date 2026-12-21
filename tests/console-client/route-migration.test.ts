import { describe, expect, test } from "bun:test";
import { deferred, fakeAgent, fakeCatalog, harness, tick } from "./support/app-harness.ts";
import { parseRoute, canonicalHash, routeHash, workspaceRoutes } from "../../src/admin/console/client/core/routes.ts";
import type { Routine } from "../../src/admin/console/client/features/routines/model.ts";

/** [feature key, canonical `root/view`, tab or page label]. Every view of the participant route table. */
const mappings = [
  ["personalTasks", "tasks/mine", "任务"], ["personalSchedules", "tasks/schedules", "定时任务"],
  ["workAccounts", "personal/accounts", "工作帐号"], ["digitalTwins", "digital-twins/list", "数字分身"], ["personalMcp", "personal/mcp", "MCP"], ["skillLibrary", "personal/skills", "Skill"], ["library", "personal/libraries", "知识库"], ["personalMemory", "personal/memory", "记忆"],
  ["installations", "channels/sessions", "会话"], ["capabilityShares", "shares/groups", "共享给群"], ["settings", "settings/models", "设置"],
] as const;
/** The bare spelling of single-page roots and the short task-list spelling. */
const bareHash = (target: string) => target === "digital-twins/list" ? "#digital-twins" : target.startsWith("shares/") ? "#shares" : target.startsWith("settings/") ? "#settings" : "#" + target;
/** Every pre-U5 participant spelling: [old hash, canonical new hash, feature key, breadcrumb text]. */
const aliasMatrix = [
  ["#resources/skills", "#personal/skills", "skillLibrary", "个人资源 / Skill"], ["#resources/skill-library", "#personal/skills", "skillLibrary", "个人资源 / Skill"],
  ["#extensions", "#personal/skills", "skillLibrary", "个人资源 / Skill"], ["#skillLibrary", "#personal/skills", "skillLibrary", "个人资源 / Skill"],
  ["#resources/mcp", "#personal/mcp", "personalMcp", "个人资源 / MCP"], ["#personalMcp", "#personal/mcp", "personalMcp", "个人资源 / MCP"],
  ["#resources/libraries", "#personal/libraries", "library", "个人资源 / 知识库"], ["#resources", "#personal/libraries", "library", "个人资源 / 知识库"], ["#library", "#personal/libraries", "library", "个人资源 / 知识库"],
  ["#personal/accounts", "#personal/accounts", "workAccounts", "个人资源 / 工作帐号"], ["#workAccounts", "#personal/accounts", "workAccounts", "个人资源 / 工作帐号"],
  ["#resources/destinations", "#channels/sessions", "installations", "会话"], ["#installations", "#channels/sessions", "installations", "会话"],
  ["#resources/conversation-knowledge", "#channels/sessions", "installations", "会话"], ["#channels/sessions?knowledge=1", "#channels/sessions", "installations", "会话"], ["#channels/knowledge", "#channels/sessions", "installations", "会话"], ["#knowledge", "#channels/sessions", "installations", "会话"],
  ["#personal/capability-shares", "#shares", "capabilityShares", "共享给群"], ["#capabilityShares", "#shares", "capabilityShares", "共享给群"],
  ["#resources/models", "#settings", "settings", "设置"], ["#settings", "#settings", "settings", "设置"],
  ["#routines", "#tasks/schedules", "personalSchedules", "我的任务 / 定时任务"], ["#tasks/schedules", "#tasks/schedules", "personalSchedules", "我的任务 / 定时任务"],
  ["#personalTasks", "#tasks", "personalTasks", "我的任务 / 任务"], ["#tasks/mine", "#tasks", "personalTasks", "我的任务 / 任务"],
  // R9: pages that moved to the operator shell land on the nearest personal page.
  ["#resources/repositories", "#agents", "", ""], ["#workspaces", "#agents", "", ""], ["#teams", "#agents", "", ""],
  ["#personal/machines", "#personal/accounts", "workAccounts", "个人资源 / 工作帐号"], ["#targets", "#personal/accounts", "workAccounts", "个人资源 / 工作帐号"],
  ["#resources/connections", "#channels/sessions", "installations", "会话"], ["#connections", "#channels/sessions", "installations", "会话"],
  ["#personal/delivery-robots", "#channels/sessions", "installations", "会话"], ["#resources/delivery-robots", "#channels/sessions", "installations", "会话"], ["#robots", "#channels/sessions", "installations", "会话"],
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
  test("the participant route table is one closed descriptor and every view round-trips", () => {
    expect(Object.values(workspaceRoutes).flatMap(group => group.views.map(child => child.key)).sort()).toEqual(mappings.map(([key]) => key).sort());
    // At most six tabs per row, exact labels for the visible ones.
    for (const group of Object.values(workspaceRoutes)) expect(group.views.filter(child => !("hidden" in child)).length).toBeLessThanOrEqual(6);
    expect(workspaceRoutes.personal.views.map(child => child.label)).toEqual(["工作帐号", "MCP", "Skill", "知识库", "记忆"]);
    expect(workspaceRoutes.channels.views.map(child => child.label)).toEqual(["会话"]);
    expect(Object.keys(workspaceRoutes)).toEqual(["tasks", "personal", "channels", "digital-twins", "shares", "settings"]);
    expect(workspaceRoutes.tasks.views.map(child => child.label)).toEqual(["任务", "定时任务"]);
    for (const [key, target] of mappings) {
      const [root, view] = target.split("/");
      const parsed = parseRoute("#" + target);
      expect(parsed).toMatchObject({ page: "feature", root, view, key });
      expect(parseRoute(bareHash(target))).toEqual(parsed);
      const hash = routeHash(parsed);
      expect(hash).toBe(bareHash(target) === "#tasks/mine" ? "#tasks/mine" : bareHash(target));
      expect(canonicalHash(canonicalHash("#" + target))).toBe(hash); expect(canonicalHash(hash)).toBe(hash);
    }
  });
  test("every old participant hash is redirected to its new route, and the new hash is stable", () => {
    for (const [old, canonical, key] of aliasMatrix) {
      const parsed = parseRoute(old, "participant");
      if (key === "") expect(parsed.page).toBe("list"); else expect(parsed).toMatchObject({ page: "feature", key });
      const hash = canonicalHash(old, "participant");
      expect(hash).toBe(canonical); expect(canonicalHash(hash, "participant")).toBe(hash);
      expect(routeHash(parseRoute(hash, "participant"), "participant")).toBe(hash);
    }
    // Plugin sub-routes of 工作帐号 keep their own hashes.
    for (const hash of ["#personal/accounts/marketplace", "#personal/accounts/plugins/fourth"]) expect(canonicalHash(hash, "participant")).toBe(hash);
    // The Agent detail link is the editor now; the assistant link survives.
    expect(parseRoute("#agents/abc", "participant")).toEqual({ page: "edit", id: "abc" });
    expect(canonicalHash("#agents/abc", "participant")).toBe("#agents/abc/edit");
    expect(canonicalHash("#agents/abc/assistant", "participant")).toBe("#agents/abc/assistant");
    // R9: the retired task views and platform pages are operator pages; a participant lands on the nearest personal page.
    for (const [old, target] of [["#overview", "#home"], ["#ops", "#tasks"], ["#runs", "#tasks"], ["#telemetry", "#tasks"], ["#announcements", "#tasks"]] as const) expect(canonicalHash(old, "participant")).toBe(target);
    for (const [old, target] of [["#accounts", "#account"], ["#groups", "#account"], ["#provisions", "#personal/accounts"]] as const) expect(canonicalHash(old, "participant")).toBe(target);
  });
  test("#channels/sessions?agent= survives routing and the old spellings map onto it; knowledge folds into sessions", () => {
    const route = { page: "feature", root: "channels", view: "sessions", key: "installations", agent: "a b" } as const;
    const hash = "#channels/sessions?agent=a%20b";
    expect(parseRoute(hash, "participant")).toEqual(route);
    expect(routeHash(route, "participant")).toBe(hash);
    expect(canonicalHash(hash, "participant")).toBe(hash); expect(canonicalHash(canonicalHash(hash, "participant"), "participant")).toBe(hash);
    for (const old of ["#installations?agent=x", "#resources/destinations?agent=x", "#channels/sessions?agent=x"]) {
      expect(parseRoute(old, "participant")).toEqual({ page: "feature", root: "channels", view: "sessions", key: "installations", agent: "x" });
      expect(canonicalHash(old, "participant")).toBe("#channels/sessions?agent=x");
    }
    expect(parseRoute("#channels/sessions", "participant")).not.toHaveProperty("agent");
    expect(parseRoute("#channels/sessions?agent=", "participant")).not.toHaveProperty("agent");
    expect(parseRoute("#channels/sessions?agent=%2F", "participant")).toEqual({ page: "not-found" });
    expect(canonicalHash("#channels/sessions?agent=", "participant")).toBe("#channels/sessions");
    expect(parseRoute("#channels/sessions?agent=%FF", "participant")).toEqual({ page: "not-found" });
    for (const old of ["#channels/knowledge", "#resources/conversation-knowledge", "#knowledge", "#channels/sessions?knowledge=1"]) expect(canonicalHash(old, "participant")).toBe("#channels/sessions");
    expect(workspaceRoutes.channels.views.map(child => child.view as string).includes("knowledge")).toBe(false);
  });
  test("operator: ?agent= is stripped and lands on 会话管理 (#rooms)", () => {
    for (const old of ["#installations?agent=x", "#resources/destinations?agent=x", "#channels/sessions?agent=x"]) {
      expect(parseRoute(old, "operator")).toMatchObject({ page: "feature", root: "rooms", view: "manage" });
      expect(canonicalHash(old, "operator")).toBe("#rooms");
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
  test("team routes (operator): list, new and one team round-trip; nested or malformed team links are not-found; a participant lands on the Agent list", () => {
    expect(parseRoute("#teams", "operator")).toEqual({ page: "feature", root: "teams", key: "teams" });
    expect(parseRoute("#teams/new", "operator")).toEqual({ page: "feature", root: "teams", key: "teams", id: "new" });
    expect(parseRoute("#teams/team-1", "operator")).toEqual({ page: "feature", root: "teams", key: "teams", id: "team-1" });
    for (const hash of ["#teams", "#teams/new", "#teams/team-1", "#teams/" + encodeURIComponent("旧 team+1")]) {
      expect(canonicalHash(hash, "operator")).toBe(hash); expect(canonicalHash(hash, "participant")).toBe("#agents");
    }
    expect(canonicalHash("#access/teams", "operator")).toBe("#teams");
    for (const hash of ["#teams/a/b", "#teams/", "#teams/%", "#teams/%2f", "#teams/..", "#teams/ok?x=1", "#teams/ok\n"]) expect(parseRoute(hash, "operator")).toEqual({ page: "not-found" });
  });
  test("digital twins are a top-level owner page with typed instance links and explicit legacy entry", () => {
    for(const role of ["participant","operator"] as const){
      expect(parseRoute("#digital-twins",role)).toEqual({page:"feature",root:"digital-twins",view:"list",key:"digitalTwins"});
      expect(parseRoute("#digital-twins/"+uuid,role)).toEqual({page:"feature",root:"digital-twins",view:"list",key:"digitalTwins",twinId:uuid});
      expect(canonicalHash("#digital-twins/"+uuid,role)).toBe("#digital-twins/"+uuid);
      expect(parseRoute("#digital-twins/"+uuid+"/telemetry",role)).toEqual({page:"feature",root:"digital-twins",view:"list",key:"digitalTwins",twinId:uuid,tab:"telemetry"});
      expect(canonicalHash("#digital-twins/"+uuid+"/sharing",role)).toBe("#digital-twins/"+uuid+"/sharing");
      expect(parseRoute("#personal/digital-twin",role)).toEqual({page:"feature",root:"digital-twins",view:"list",key:"digitalTwins",legacy:true});
      expect(canonicalHash("#personal/digital-twin",role)).toBe("#personal/digital-twin");
    }
    expect(parseRoute("#digital-twins/not-a-uuid")).toEqual({page:"not-found"});
    expect(parseRoute("#digital-twins/"+uuid+"/unknown")).toEqual({page:"not-found"});
    expect(parseRoute("#digital-twins/"+uuid+"/telemetry/more")).toEqual({page:"not-found"});
    expect(canonicalHash("#digital-twins/"+uuid+"/runtime")).toBe("#digital-twins/"+uuid);
    expect(parseRoute("#digital-twins/"+uuid+"?owner=other")).toEqual({page:"not-found"});
  });
  test("task telemetry deep links are typed for participant and operator", () => {
    for(const role of ["participant","operator"] as const){expect(parseRoute("#tasks/"+uuid+"/telemetry",role)).toEqual({page:"task",id:uuid,tab:"telemetry"});expect(canonicalHash("#tasks/"+uuid+"/telemetry",role)).toBe("#tasks/"+uuid+"/telemetry");}
    for(const suffix of ["/telemetry/x","/telemetry?owner=other"])expect(parseRoute("#tasks/"+uuid+suffix)).toEqual({page:"not-found"});
    expect(parseRoute("#tasks/not-a-uuid/telemetry")).toEqual({page:"not-found"});
  });
  test("a task deep link may name the collaboration tab, nothing else", () => {
    expect(parseRoute("#tasks/" + uuid + "/collab")).toEqual({ page: "task", id: uuid, tab: "collab" });
    expect(canonicalHash("#tasks/" + uuid + "/collab", "participant")).toBe("#tasks/" + uuid + "/collab");
    expect(canonicalHash("#tasks/" + uuid)).toBe("#tasks/" + uuid);
    for (const hash of ["#tasks/" + uuid + "/process", "#tasks/" + uuid + "/collab/x", "#tasks/" + uuid + "/collab?x=1", "#tasks/not-a-uuid/collab"]) expect(parseRoute(hash)).toEqual({ page: "not-found" });
    expect(parseRoute("#tasks/" + uuid + "/collab", "operator")).toEqual({ page: "task", id: uuid, tab: "collab" });
    expect(parseRoute("#tasks/" + uuid, "operator")).toEqual({ page: "task", id: uuid });
    for (const hash of ["#tasks/not-a-uuid", "#tasks/" + uuid + "/extra", "#tasks/" + uuid + "?owner=other"]) expect(parseRoute(hash, "operator")).toEqual({ page: "not-found" });
  });
  test("the plain Agent link opens the editor with validated encoded IDs and never takes new or malformed links", () => {
    for (const id of ["agent_fake_one", "Legacy.Agent-01:local", "旧 Agent+one"]) {
      const hash = "#agents/" + encodeURIComponent(id);
      expect(parseRoute(hash)).toEqual({ page: "edit", id });
      expect(canonicalHash(hash)).toBe(hash + "/edit"); expect(canonicalHash(hash + "/edit")).toBe(hash + "/edit");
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
  test.each([["#health", "运行记录"], ["#personal", "MCP"], ["#access", "用户组"]])("focused secondary navigation survives a successful %s view replacement", async (hash, label) => {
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

  test("focused 用户与授权 tab row survives the 协作团队 transition (its own #teams hash) and back", async () => {
    const h = await operatorHarness(); h.location.hash = "#access/accounts"; await tick();
    const teams = h.button("协作团队"); teams.focus(); teams.click(); await tick();
    expect(teams.isConnected).toBe(false); expect(h.location.hash).toBe("#teams");
    expect(h.document.activeElement === h.button("协作团队")).toBe(true); expect(h.document.activeElement?.getAttribute("aria-current")).toBe("page");
    const accounts = h.button("帐号"); accounts.focus(); accounts.click(); await tick();
    expect(accounts.isConnected).toBe(false);
    expect(h.location.hash).toBe("#access/accounts");
    expect(h.document.activeElement === h.button("帐号")).toBe(true);
    expect(h.document.activeElement?.getAttribute("aria-current")).toBe("page");
  });

  test("a destination without secondary navigation gets a focused heading only from a focused secondary origin", async () => {
    const h = await operatorHarness(); h.location.hash = "#health"; await tick(); h.button("运行记录").focus();
    h.location.hash = "#unknown"; await tick();
    expect(h.document.activeElement?.isConnected).toBe(true); expect(h.document.activeElement?.tagName).toBe("H1");
    expect(h.document.activeElement?.textContent).toBe("未找到页面"); expect(h.document.activeElement?.tabIndex).toBe(-1);
  });

  test("initial load, refresh and navigation from outside secondary controls never claim focus", async () => {
    const h = await operatorHarness(path => path.endsWith("/users") ? Promise.resolve(Response.json([])) : undefined);
    h.location.hash = "#access/accounts"; await tick();
    expect(h.document.activeElement).toBeNull(); const outside = h.button("切换到个人账号"); outside.focus();
    h.button("用户组").click(); await tick(); expect(h.document.activeElement === outside).toBe(true);
    h.location.hash = "#access/accounts"; await tick(); const tab = h.button("帐号"); tab.focus();
    h.button("重新读取").click(); await tick(); expect(h.document.activeElement === tab).toBe(true); expect(tab.isConnected).toBe(true);
  });

  test("reset while a focused navigation awaits a leave answer cannot autofocus the next account", async () => {
    const h = await harness({ catalog: { ...fakeCatalog, providers: { p: { label: "Provider", base_url: "", api_format: "openai", credential_status: "available" } } } }); await h.login();
    h.location.hash = "#settings"; await tick(); h.button("编辑供应商 p").click(); await tick(); h.input("provider-label", "Old account draft");
    const tab = h.button("会话"); tab.focus(); tab.click(); await tick(); const question = h.document.body.querySelector("dialog")!;
    h.store.set("voxloom.console.logout-epoch", "focus-reset"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" }); await tick();
    const username = h.byId("auth-username"); username.focus(); await h.login(); const afterLogin = h.document.activeElement;
    question.dispatch("close"); await tick();
    expect(h.location.hash).toBe("#agents/agent_fake_one/edit"); expect(h.document.activeElement === afterLogin).toBe(true);
    expect(h.document.activeElement === username).toBe(true); expect(h.root.textContent).not.toContain("Old account draft");
  });

  test("unknown fragments are scrubbed even while a dirty history leave stays on its source", async () => {
    const h = await harness(); await h.login(); h.input("field-displayName", "Keep draft");
    h.location.hash = "#unknown?token=private-fixture"; await tick();
    expect(JSON.stringify(h.history.entries)).not.toContain("private-fixture"); h.button("继续编辑").click(); await tick();
    expect(h.location.hash).toBe("#agents/agent_fake_one/edit"); expect(h.byId("field-displayName").value).toBe("Keep draft");
    h.history.forward(); await tick(); h.button("放弃并离开").click(); await tick();
    expect(h.location.hash).toBe("#not-found"); expect(h.root.textContent).toContain("未找到页面");
  });

  // The operator's old platform rows land on the new roots (spec §4.6); every participant spelling lands on its new home.
  const operatorLanding: Record<string, [string, string, string]> = { accounts: ["access/accounts", "accessAccounts", "用户与授权 / 帐号"], groups: ["access/groups", "accessGroups", "用户与授权 / 用户组"], provisions: ["supply", "provisions", "供给"] };
  test.each(["accounts", "groups", "provisions"])("operator: legacy #%s lands on the operator root", async legacy => {
    const h = await operatorHarness();
    h.location.hash = "#" + legacy; await tick();
    const [hash, feature, crumbText] = operatorLanding[legacy]!;
    expect(h.location.hash).toBe("#" + hash); expect(mounted(h)).toEqual([feature]);
    expect(h.root.querySelectorAll("*").find(node => node.className === "breadcrumbs")!.textContent).toContain(crumbText);
    expect(h.calls.filter(call => call.init.method !== "GET" && !call.path.endsWith("/login"))).toEqual([]);
  });
  test.each(aliasMatrix.map(row => [...row] as [string, string, string, string]))("legacy %s redirects to %s and mounts %s", async (legacy, target, feature, crumbText) => {
    const h = await harness(); await h.login();
    h.location.hash = legacy; await tick();
    expect(h.location.hash).toBe(target);
    expect(mounted(h)).toEqual(feature === "" ? [] : [feature]);
    expect(h.root.querySelectorAll("*").find(node => node.className === "breadcrumbs")!.textContent).toContain(crumbText || "Agents");
    expect(h.calls.filter(call => call.init.method !== "GET" && !call.path.endsWith("/login"))).toEqual([]);
  });

  test.each([["tasks", "tasks", "personalTasks"], ["personal", "personal/accounts", "workAccounts"], ["channels", "channels/sessions", "installations"], ["shares", "shares", "capabilityShares"], ["settings", "settings", "settings"], ["access", "access/accounts", "accessAccounts"], ["config", "config", "settings"]])("#%s has an explicit default", async (root, target, feature) => {
    const operator = root === "access" || root === "config";
    const h = operator ? await operatorHarness() : await harness(); if (!operator) await h.login();
    h.location.hash = "#" + root; await tick(); expect(h.location.hash).toBe("#" + target); expect(mounted(h)).toEqual([feature]);
  });

  test("participant: seven main destinations, 设置 in the avatar menu; every resource tab is reachable from its group", async () => {
    const h = await harness(); await h.login("home");
    expect(primary(h).querySelectorAll("button").map(node => node.textContent.replace(/\d+$/, ""))).toEqual(["首页", "我的任务", "Agents", "个人资源", "会话", "数字分身", "共享给群"]);
    expect(h.menuButton("我的账号").ancestors().some(node => node.className === "topbar")).toBe(false);
    expect(h.root.querySelectorAll("nav").some(node => node.getAttribute("aria-label") === "平台管理")).toBe(false);
    for (const [group, root] of [["个人资源", "personal"], ["我的任务", "tasks"]] as const) {
      h.button(group).click(); await tick();
      const subnav = h.root.querySelectorAll("nav").find(node => node.getAttribute("aria-label") === group + "视图")!;
      const expected = mappings.filter(([, path]) => path.startsWith(root + "/"));
      expect(subnav.querySelectorAll("button").map(node => node.textContent)).toEqual(expected.map(([, , name]) => name));
      for (const [key, target, name] of expected) { h.button(name).click(); await tick(); expect(h.location.hash).toBe(root === "tasks" && target === "tasks/mine" ? "#tasks" : "#" + target); expect(mounted(h)).toEqual([key]); }
    }
  });

  test("operator: six primary destinations; complete secondary coverage including the moved pages", async () => {
    const h = await operatorHarness(path => path.endsWith("/overview") ? Promise.resolve(Response.json(overview)) : undefined);
    expect(primary(h).querySelectorAll("button").map(node => node.textContent.replace(/\d+$/, ""))).toEqual(["用户与授权", "供给", "群接入", "运行与健康", "平台设置", "日志监控"]);
    expect(h.root.querySelectorAll("button").some(node => node.textContent === "我的账号")).toBe(false);
    expect(h.root.querySelectorAll("nav").some(node => node.getAttribute("aria-label") === "平台管理")).toBe(false);
    const found: string[] = [];
    for (const [label, views] of [["用户与授权", [["帐号", "access/accounts", "accessAccounts"], ["用户组", "access/groups", "accessGroups"], ["平台 Agent", "access/agents", "accessAgents"], ["Agent 导入", "access/agent-imports", "agentImports"], ["协作团队", "teams", "teams"]]],
      ["运行与健康", [["需要处理", "health", "healthExceptions"], ["任务看板", "health/boards", "healthBoards"], ["运行记录", "health/runs", "healthRuns"], ["诊断", "health/diagnostics", "healthDiagnostics"], ["定时任务", "health/schedules", "healthSchedules"], ["主动广播", "health/announcements", "healthAnnouncements"]]],
      ["供给", [["平台供给", "supply", "provisions"], ["知识库", "supply/knowledge", "platformKnowledge"], ["MCP 服务", "supply/mcp", "platformMcp"], ["Skill 库", "supply/skill-library", "skillLibrary"], ["执行机器", "supply/machines", "targets"]]],
      ["群接入", [["会话管理", "rooms", "installations"], ["帐号接入概览", "rooms/inbox", "rooms"], ["入站连接", "rooms/connections", "connections"], ["推送机器人", "rooms/robots", "robots"]]]] as const) {
      h.button(label).click(); await tick();
      const subnav = h.root.querySelectorAll("nav").find(node => node.getAttribute("aria-label") === label + "视图")!;
      expect(subnav).toBeTruthy();
      expect(subnav.querySelectorAll("button").map(node => node.textContent)).toEqual(views.map(([name]) => name));
      // The Agent list page has no tab row of its own, so it is visited last.
      for (const [name, target, key] of [...views].sort((a, b) => Number(a[2] === "accessAgents") - Number(b[2] === "accessAgents"))) {
        h.button(name).click(); await tick(); expect(h.location.hash).toBe("#" + target); expect(mounted(h)).toEqual(key === "accessAgents" ? [] : [key]); found.push(key);
        expect(h.button(label).getAttribute("aria-current")).toBe("page");
      }
    }
    h.button("平台设置").click(); await tick(); expect(h.location.hash).toBe("#config"); expect(mounted(h)).toEqual(["settings"]); found.push("settings");
    const config = h.root.querySelectorAll("nav").find(node => node.getAttribute("aria-label") === "平台设置视图")!;
    expect(config.querySelectorAll("button").map(node => node.textContent)).toEqual(["模型与供应商", "运行设置", "网页访问"]);
    h.button("日志监控").click(); await tick();
    expect(h.location.hash).toBe("#logs"); expect(mounted(h)).toEqual(["healthLogs"]); found.push("healthLogs");
    h.button("平台设置").click(); await tick();
    expect(h.location.hash).toBe("#config");
    expect(new Set(found).size).toBe(found.length); expect(found.length).toBe(22);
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
    const before = h.calls.length; (h.root.querySelectorAll("button") as any[]).find((b: any) => b.getAttribute("aria-label") === "刷新").click(); await tick();
    expect(h.location.hash).toBe("#tasks/" + uuid); expect(h.calls.slice(before).map(call => call.path)).toEqual(["/api/auth/v1/personal-tasks/" + uuid, "/api/auth/v1/personal-tasks?limit=20", "/api/auth/v1/personal-tasks/summary", "/api/auth/v1/agents"]); // the page loads the list, counts and agent names beside the task; schedules live on the 定时任务 tab
    h.button("我的任务").click(); await tick(); expect(h.location.hash).toBe("#tasks"); expect(mounted(h)).toEqual(["personalTasks"]);
    expect(h.calls.some(call => /ops|boards/.test(call.path))).toBe(false);
  });

  test.each(["agent_fake_one", "Legacy.Agent-01:local", "旧 Agent+one"])("valid encoded Agent ID %s selects its row in the list and 编辑 opens the editor", async id => {
    const h = await harness({ hash: "#agents?selected=" + encodeURIComponent(id), stored: restored, agents: [fakeAgent({ agentId: id })] });
    expect(h.location.hash).toBe("#agents?selected=" + encodeURIComponent(id));
    expect(h.root.querySelectorAll("tr").find(row => row.dataset.rowId === id)).toBeTruthy();
    h.button("编辑").click(); await tick(); await tick();
    expect(h.location.hash).toBe("#agents/" + encodeURIComponent(id) + "/edit");
    expect(h.byId("field-displayName").value).toBe("Fake Agent");
  });

  test("same-root subview navigation retains the live draft on Stay, scrubs on Discard, and preserves Back/Forward", async () => {
    const h = await operatorHarness(path => path.endsWith("/groups") || path.endsWith("/users") ? Promise.resolve(Response.json([])) : undefined);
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
    const tab = h.button("会话"); tab.focus(); tab.click(); await tick(); expect(page.isConnected).toBe(true);
    h.button("继续编辑").click(); await tick(); expect(h.byId("provider-label").value).toBe("Saved model draft");
    expect(h.document.activeElement === tab).toBe(true); expect(tab.isConnected).toBe(true);
    h.button("会话").click(); await tick(); h.button("保存并离开").click(); await tick();
    expect(page.isConnected).toBe(true); expect(h.location.hash).toBe("#settings");
    const blocked = h.button("共享给群"); blocked.focus(); blocked.click(); await tick(); expect(h.location.hash).toBe("#settings");
    expect(h.document.activeElement === blocked).toBe(true); expect(blocked.isConnected).toBe(true);
    expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true);
    gate.resolve(Response.json({})); await tick();
    expect(h.location.hash).toBe("#channels/sessions"); expect(mounted(h)).toEqual(["installations"]); expect(page.isConnected).toBe(false);
    expect(h.document.activeElement?.isConnected).toBe(true);
    expect(h.calls.filter(call => call.init.method === "PUT")).toHaveLength(1);
    expect(h.history.entries.map(entry => entry.hash)).toEqual([...initialHistory, "#settings", "#channels/sessions"]);
    h.history.back(); await tick(); expect(mounted(h)).toEqual(["settings"]);
    h.history.forward(); await tick(); expect(mounted(h)).toEqual(["installations"]);
  });

  test("old secondary controls and delayed reads cannot transfer into another child or account", async () => {
    const pending = deferred<Response>(); let userId = "user_first";
    const lateSchedule = { schedules: [{ scheduleId: "11111111-1111-4111-8111-111111111111", summary: "Obsolete private plan", agent: { agentId: "agent_fake_one", ownerAccountId: "user_first", name: "Fake Agent" }, message: "old", enabled: true, revision: 1, nextRunAt: null }] };
    const h = await harness({ transport: path => path.endsWith("/session") ? Promise.resolve(Response.json({ operator: false, user: { userId, username: userId, enabled: true } })) : path.endsWith("/login") ? Promise.resolve(Response.json({ userId })) : path.endsWith("/personal-schedules") ? pending.promise : undefined });
    await h.login(); h.location.hash = "#tasks/schedules"; await tick(); const old = h.button("任务");
    h.store.set("voxloom.console.logout-epoch", "new-owner"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" }); await tick();
    userId = "user_second"; await h.login(); const after = h.calls.length;
    old.click(); pending.resolve(Response.json(lateSchedule)); await tick();
    expect(pageCalls(h, after)).toEqual([]); expect(h.location.hash).toBe("#agents/agent_fake_one/edit"); expect(h.root.textContent).not.toContain("Obsolete private plan");
  });
});

// ---- operator route mapping (operator console spec §4.6) ----
import snapshot from "./fixtures/route-tables.snapshot.json" with { type: "json" };

const op = (hash: string) => canonicalHash(hash, "operator");
test("log monitoring has a single operator-only destination", () => {
  for (const hash of ["#health/logs", "#config/logs", "#logs"]) {
    expect(op(hash)).toBe("#logs");
    expect(parseRoute(hash, "participant").page).toBe("not-found");
  }
});
/** [old or new spelling, canonical destination]. Every row of spec §4.6 plus the new roots themselves. */
export const operatorMatrix: ReadonlyArray<readonly [string, string]> = [
  ["", "#health"], ["#", "#health"],
  ["#agents", "#access/agents"], ["#agents/new", "#agents/new"], ["#agents/agent_one/edit", "#agents/agent_one/edit"], ["#agents/agent_one", "#agents/agent_one/edit"], ["#agents?selected=agent_one", "#access/agents?selected=agent_one"], ["#access/agents/manage", "#access/agents"],
  ["#platform", "#access/accounts"], ["#platform/accounts", "#access/accounts"], ["#accounts", "#access/accounts"],
  // R9: the platform settings, the moved resource pages and the retired hidden ops pages have operator homes.
  ["#config", "#config"], ["#settings", "#config"], ["#resources/models", "#config"], ["#teams", "#teams"], ["#access/teams", "#teams"], ["#teams/new", "#teams/new"],
  ["#supply/repositories", "#supply"], ["#supply/machines", "#supply/machines"], ["#rooms/connections", "#rooms/connections"], ["#rooms/robots", "#rooms/robots"], ["#health/boards", "#health/boards"],
  ["#tasks/boards", "#health/boards"], ["#ops", "#health/boards"], ["#tasks/routines", "#health/schedules"],
  ["#personal/delivery-robots", "#rooms/robots"], ["#resources/delivery-robots", "#rooms/robots"], ["#robots", "#rooms/robots"], ["#channels/robots", "#rooms/robots"], ["#connections", "#rooms/connections"], ["#channels/connections", "#rooms/connections"], ["#resources/connections", "#rooms/connections"],
  ["#personal/machines", "#supply/machines"], ["#resources/machines", "#supply/machines"], ["#targets", "#supply/machines"], ["#workspaces", "#supply"], ["#resources/repositories", "#supply"], ["#personal/repositories", "#supply"],
  ["#resources", "#supply/knowledge"], ["#resources/libraries", "#supply/knowledge"], ["#resources/skills", "#supply/skill-library"], ["#resources/conversation-knowledge", "#rooms"], ["#channels/sessions", "#rooms"],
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
  "#tasks", "#tasks/mine", "#personalTasks", "#account", "#home",
  "#personal", "#personal/accounts",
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
describe("participant, pending and default parsing are byte-for-byte what they were (except the U5 moves)", () => {
  // U5 moved these on purpose; the alias matrix above pins their new destinations.
  const moved = new Set(["#agents/abc", "#tasks/schedules", "#routines", "#resources", "#resources/libraries", "#resources/conversation-knowledge", "#resources/connections", "#resources/destinations", "#resources/repositories", "#resources/skills", "#resources/models", "#resources/delivery-robots", "#personal/delivery-robots", "#installations", "#resources/mcp",
    // R9 moved these pages to the operator shell; participant-shell.test.ts pins their new participant destinations.
    "#tasks/overview", "#tasks/boards", "#tasks/history", "#tasks/diagnostics", "#tasks/announcements", "#overview", "#runs", "#telemetry", "#announcements", "#ops", "#resources/machines", "#personal/machines",
    "#platform", "#platform/accounts", "#platform/user-groups", "#platform/shared-resources", "#accounts", "#groups", "#provisions", "#teams", "#teams/new", "#teams/abc"]);
  const table = snapshot as Record<string, Record<"participant" | "pending" | "default", { route: unknown; canonical: string }>>;
  test("snapshot size", () => { expect(Object.keys(table).length).toBeGreaterThanOrEqual(50); });
  test.each(Object.keys(table).filter(hash => !moved.has(hash)))("%j", (hash: string) => {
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
