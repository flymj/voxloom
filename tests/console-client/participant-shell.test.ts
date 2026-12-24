import { describe, expect, test } from "bun:test";
import { harness, tick } from "./support/app-harness.ts";
import { parseRoute, canonicalHash, routeHash } from "../../src/admin/console/client/core/routes.ts";

type H = Awaited<ReturnType<typeof harness>>;
const restored = { "voxloom.console.auth-mode": "" };
const taskId = "d3995b28-41da-4277-aa4b-ae7c2d6d11c3";
const summaryPath = "/api/auth/v1/personal-tasks/summary";
const counter = (initial: number) => {
  const state = { attention: initial, fail: false };
  const transport = (path: string) => path.endsWith("/personal-tasks/summary")
    ? Promise.resolve(state.fail ? Response.json({ code: "x" }, { status: 503 }) : Response.json({ all: 9, attention: state.attention, running: 1, done: 4 })) : undefined;
  return { state, transport };
};
const nav = (h: H, label: string) => h.root.querySelectorAll("nav").find(node => node.getAttribute("aria-label") === label)!;
const primary = (h: H) => nav(h, "主要导航").querySelectorAll("button").map(node => node.textContent.replace(/\d+$/, ""));
const mounted = (h: H) => h.root.querySelectorAll("*").filter(node => node.getAttribute("data-feature")).map(node => node.getAttribute("data-feature"));
const crumb = (h: H) => h.root.querySelectorAll("*").find(node => node.className === "breadcrumbs")!.textContent;
const topbar = (h: H) => h.root.querySelectorAll("*").find(node => node.className === "topbar")!;
const badge = (h: H) => nav(h, "主要导航").querySelectorAll("*").find(node => node.className === "nav-count" && node.ancestors().some(p => p.textContent.startsWith("我的任务")) && node.parentNode?.textContent.startsWith("我的任务"))!;
const sidebar = (h: H) => h.root.querySelectorAll("*").find(node => node.className === "sidebar")!;
async function signedIn(options: { hash?: string; attention?: number } = {}) {
  const c = counter(options.attention ?? 0);
  const h = await harness({ hash: options.hash ?? "", stored: options.hash === undefined ? {} : restored, transport: c.transport });
  if (options.hash === undefined) await h.login("home");
  return { h, ...c };
}

describe("participant routes", () => {
  test("pure route table: operator is unchanged, participant adds home and #tasks", () => {
    for (const hash of ["", "#", "#agents"]) expect(parseRoute(hash)).toEqual({ page: "list", selected: null });
    expect(parseRoute("#home")).toEqual({ page: "not-found" });
    expect(canonicalHash("#tasks")).toBe("#tasks/mine");
    for (const hash of ["", "#", "#home"]) expect(parseRoute(hash, "participant")).toEqual({ page: "home" });
    expect(parseRoute("#home", "pending")).toEqual({ page: "home" });
    expect(parseRoute("", "pending")).toEqual({ page: "list", selected: null });
    for (const hash of ["#tasks", "#tasks/mine", "#personalTasks"]) {
      expect(parseRoute(hash, "participant")).toEqual({ page: "feature", root: "tasks", view: "mine", key: "personalTasks" });
      expect(canonicalHash(hash, "participant")).toBe("#tasks");
    }
    expect(routeHash({ page: "home" }, "participant")).toBe("#home");
    expect(canonicalHash("#tasks/" + taskId, "participant")).toBe("#tasks/" + taskId);
    expect(canonicalHash("#agents/x", "participant")).toBe("#agents/x/edit");
    expect(canonicalHash("#resources/models", "participant")).toBe("#settings");
    expect(canonicalHash("#tasks/OVERVIEW", "participant")).toBe("#not-found");
  });

  // R9: every hash of a page that moved to the operator shell lands on the nearest personal page for a participant.
  test.each([
    ["#personal/repositories", "#agents"], ["#resources/repositories", "#agents"], ["#workspaces", "#agents"],
    ["#personal/machines", "#personal/accounts"], ["#resources/machines", "#personal/accounts"], ["#targets", "#personal/accounts"],
    ["#teams", "#agents"], ["#teams/new", "#agents"], ["#teams/" + taskId, "#agents"],
    ["#channels/connections", "#channels/sessions"], ["#resources/connections", "#channels/sessions"], ["#connections", "#channels/sessions"],
    ["#channels/robots", "#channels/sessions"], ["#personal/delivery-robots", "#channels/sessions"], ["#resources/delivery-robots", "#channels/sessions"], ["#robots", "#channels/sessions"],
    ["#overview", "#home"], ["#tasks/overview", "#home"], ["#ops", "#tasks"], ["#tasks/boards", "#tasks"], ["#runs", "#tasks"], ["#tasks/history", "#tasks"],
    ["#telemetry", "#tasks"], ["#tasks/diagnostics", "#tasks"], ["#routines", "#tasks/schedules"], ["#tasks/routines", "#tasks/schedules"], ["#announcements", "#tasks"], ["#tasks/announcements", "#tasks"],
    ["#platform", "#account"], ["#platform/accounts", "#account"], ["#platform/user-groups", "#account"], ["#platform/shared-resources", "#personal/accounts"],
    ["#accounts", "#account"], ["#groups", "#account"], ["#provisions", "#personal/accounts"],
  ])("moved page %s has a participant alias to %s", (old, target) => {
    expect(canonicalHash(old, "participant")).toBe(target);
    expect(parseRoute(old, "participant").page).not.toBe("not-found");
  });
});

describe("participant shell", () => {
  test("lands on the home placeholder with the seven-item nav and 设置 under the avatar menu", async () => {
    const { h } = await signedIn();
    expect(h.location.hash).toBe("#home");
    expect(primary(h)).toEqual(["首页", "我的任务", "Agents", "个人资源", "会话", "数字分身", "共享给群"]);
    expect(h.root.querySelectorAll("*").some(node => node.className === "workspace-label" && node.textContent === "参与者工作台")).toBe(true);
    expect(h.root.querySelectorAll("*").some(node => node.className === "rail-help")).toBe(true);
    const slot = h.root.querySelectorAll("*").find(node => node.getAttribute("data-slot") === "home")!;
    expect(slot.querySelectorAll("h1").map(node => node.textContent)).toEqual(["首页"]);
    expect(h.button("首页").getAttribute("aria-current")).toBe("page");
    expect(crumb(h)).toBe("个人工作空间/首页");
    // Identity and logout live in the avatar menu, not the topbar.
    expect(topbar(h).querySelectorAll("button").map(node => node.textContent)).toEqual([]);
    expect(sidebar(h).textContent).toContain("fake-user");
    expect(h.root.textContent).not.toContain("Agent 定义与会话授权相互独立");
  });

  test("topbar text follows the page for every participant destination", async () => {
    const { h } = await signedIn({ attention: 2 });
    h.button("我的任务").click(); await tick(); expect(h.location.hash).toBe("#tasks"); expect(crumb(h)).toBe("个人工作空间/我的任务 / 任务");
    expect(mounted(h)).toEqual(["personalTasks"]);
    h.menuButton("我的账号").click(); await tick(); expect(h.location.hash).toBe("#account"); expect(crumb(h)).toBe("个人工作空间/我的账号");
    expect(h.menuButton("我的账号").getAttribute("aria-current")).toBe("page");
    h.button("Agents").click(); await tick(); expect(crumb(h)).toBe("个人工作空间/Agents / 助手");
    h.button("个人资源").click(); await tick(); h.button("MCP").click(); await tick(); expect(crumb(h)).toBe("个人工作空间/个人资源 / MCP");
    h.button("共享给群").click(); await tick(); expect(h.location.hash).toBe("#shares"); expect(crumb(h)).toBe("个人工作空间/共享给群");
    h.menuButton("设置").click(); await tick(); expect(h.location.hash).toBe("#settings"); expect(crumb(h)).toBe("个人工作空间/设置");
    h.button("首页").click(); await tick(); expect(crumb(h)).toBe("个人工作空间/首页");
    h.location.hash = "#nowhere"; await tick(); expect(crumb(h)).toBe("个人工作空间/未找到页面");
  });

  test("operator gets the operator shell: six entries, 平台管理 breadcrumb and the personal-account switch", async () => {
    const h = await harness({ stored: { "voxloom.console.token": "fixture-operator" }, transport: path => path.endsWith("/session") ? Promise.resolve(Response.json({ operator: true, user: null })) : undefined });
    h.button("操作者令牌").click(); await tick(); h.button("使用本机已保存令牌").click(); await tick();
    expect(h.location.hash).toBe("#health"); expect(primary(h)).toEqual(["用户与授权", "供给", "群接入", "运行与健康", "平台设置", "日志监控"]);
    expect(crumb(h)).toBe("平台管理/运行与健康 / 需要处理");
    expect(topbar(h).querySelectorAll("button").map(node => node.textContent)).toEqual(["切换到个人账号", "退出登录"]);
    expect(h.root.querySelectorAll("button").filter(node => node.textContent === "切换到个人账号")).toHaveLength(1);
    expect(h.calls.some(call => call.path === summaryPath)).toBe(false);
  });
});

describe("participant nav badge", () => {
  test("shows summary.attention and is hidden at 0", async () => {
    const shown = await signedIn({ attention: 3 });
    expect(shown.h.calls.some(call => call.path === summaryPath)).toBe(true);
    expect(badge(shown.h).textContent).toBe("3，3 件待处理"); expect(badge(shown.h).querySelectorAll("*").find(node => node.className === "visually-hidden")!.textContent).toBe("，3 件待处理"); expect(badge(shown.h).hidden).toBe(false);
    expect(shown.h.button("我的任务").textContent).toBe("我的任务3，3 件待处理");
    const none = await signedIn({ attention: 0 });
    expect(badge(none.h).hidden).toBe(true); expect(badge(none.h).textContent).toBe("");
  });

  test("opening My tasks reads the summary once (the page's read also feeds the badge)", async () => {
    const owner = "c59e39d3-9e1a-4fd4-9fb3-23c9d2399cdd", state = { attention: 2 };
    const h = await harness({ hash: "#tasks", stored: restored, transport: path => path.endsWith("/session") ? Promise.resolve(Response.json({ operator: false, user: { userId: owner, username: "owner", enabled: true } }))
      : path.endsWith("/personal-tasks/summary") ? Promise.resolve(Response.json({ all: 2, attention: state.attention, running: 0, done: 0 }))
      : path.includes("/personal-tasks?") || path.endsWith("/api/auth/v1/agents") ? Promise.resolve(Response.json([])) : undefined });
    for (let i = 0; i < 20; i++) await tick();
    expect(h.calls.filter(call => call.path === summaryPath)).toHaveLength(1);
    expect(badge(h).textContent).toBe("2，2 件待处理");
  });

  test("refreshes on navigation and hides again when the count drops or the read fails", async () => {
    const { h, state } = await signedIn({ attention: 2 });
    expect(badge(h).textContent).toBe("2，2 件待处理");
    state.attention = 5; h.menuButton("我的账号").click(); await tick(); expect(badge(h).textContent).toBe("5，5 件待处理");
    state.attention = 0; h.button("首页").click(); await tick(); expect(badge(h).hidden).toBe(true);
    state.attention = 4; h.button("我的任务").click(); await tick(); expect(h.location.hash).toBe("#tasks");
    state.fail = true; h.button("首页").click(); await tick(); expect(badge(h).hidden).toBe(true); expect(badge(h).textContent).toBe("");
  });

  test("an out-of-order older summary cannot overwrite a newer one", async () => {
    const gates: Array<(value: Response) => void> = [];
    const h = await harness({ transport: path => path.endsWith("/personal-tasks/summary") ? new Promise<Response>(resolve => gates.push(resolve)) : undefined });
    await h.login("home"); h.menuButton("我的账号").click(); await tick();
    expect(gates.length).toBe(2);
    gates[1]!(Response.json({ all: 1, attention: 7, running: 0, done: 0 })); await tick();
    gates[0]!(Response.json({ all: 1, attention: 1, running: 0, done: 0 })); await tick();
    expect(badge(h).textContent).toBe("7，7 件待处理");
  });
});

describe("deep links and the secondary area", () => {
  test.each([
    ["#agents", "#agents", ["agents"]], ["#tasks/mine", "#tasks", ["personalTasks"]], ["#personalTasks", "#tasks", ["personalTasks"]],
    ["#resources/models", "#settings", ["settings"]], ["#resources", "#personal/libraries", ["library"]], ["#account", "#account", ["account"]],
  ] as const)("old deep link %s keeps working as %s", async (legacy, canonical, features) => {
    const { h } = await signedIn({ hash: legacy });
    expect(h.location.hash).toBe(canonical);
    if (features[0] === "agents") expect(h.root.querySelectorAll("tr").some(row => row.dataset.rowId === "agent_fake_one")).toBe(true); else expect(mounted(h)).toEqual([...features]);
    expect(h.root.textContent).not.toContain("未找到页面");
  });

  test("#home survives a reload and a fresh visit lands on it; #agents stays explicit", async () => {
    expect((await signedIn({ hash: "#home" })).h.location.hash).toBe("#home");
    expect((await signedIn({ hash: "#agents" })).h.location.hash).toBe("#agents");
    expect((await signedIn({ hash: "#tasks/" + taskId })).h.location.hash).toBe("#tasks/" + taskId);
  });

  test("a private task detail deep link selects 我的任务", async () => {
    const { h } = await signedIn({ hash: "#tasks/" + taskId });
    expect(mounted(h)).toEqual(["personalTasks"]); expect(h.button("我的任务").getAttribute("aria-current")).toBe("page");
    expect(crumb(h)).toBe("个人工作空间/我的任务 / 任务详情");
  });

  test("the account menu focuses its first action and supports arrows, Home and End", async () => {
    const { h } = await signedIn();
    const first = h.menuButton("我的账号");
    const person = first.ancestors().find(node => node.className === "rail-person")!;
    expect(h.document.activeElement).toBe(first);
    for (const [key, label] of [["ArrowDown", "设置"], ["End", "退出登录"], ["ArrowDown", "我的账号"], ["ArrowUp", "退出登录"], ["Home", "我的账号"]] as const) {
      person.dispatch("keydown", { key, target: h.document.activeElement });
      expect(h.document.activeElement?.textContent).toBe(label);
    }
  });
  test("设置 sits under the avatar menu; Agents and the resource groups are main entries", async () => {
    const { h } = await signedIn();
    const footer = h.root.querySelectorAll("*").find(node => node.className === "rail-bottom")!;
    expect(footer.ancestors().includes(sidebar(h))).toBe(true);
    expect(h.root.querySelectorAll("*").some(node => node.className === "rail-secondary")).toBe(false);
    const settings = h.menuButton("设置");
    expect(settings.ancestors().includes(footer)).toBe(true); expect(settings.className).toContain("rail-menu-item");
    const entries = nav(h, "主要导航").querySelectorAll("button").map(node => node.textContent.replace(/\d+$/, ""));
    expect(entries).not.toContain("创建与配置 Agent"); expect(entries).not.toContain("设置");
    expect(h.root.textContent).not.toContain("创建与配置 Agent");
    h.button("Agents").click(); await tick();
    expect(h.location.hash).toBe("#agents"); expect(h.root.querySelectorAll("tr").some(row => row.dataset.rowId === "agent_fake_one")).toBe(true);
    expect(h.button("Agents").getAttribute("aria-current")).toBe("page");
    for (const label of ["首页", "我的任务", "个人资源", "会话", "数字分身", "共享给群"]) expect(h.button(label).getAttribute("aria-current")).toBe("false");
    // R9: Agents has no 协作团队 tab any more.
    expect(h.root.querySelectorAll("nav").some(node => node.getAttribute("aria-label") === "Agents视图")).toBe(false);
    h.button("个人资源").click(); await tick();
    expect(h.location.hash).toBe("#personal/accounts"); expect(h.button("个人资源").getAttribute("aria-current")).toBe("page");
    h.button("知识库").click(); await tick();
    expect(h.location.hash).toBe("#personal/libraries"); expect(mounted(h)).toEqual(["library"]);
    expect(h.button("知识库").getAttribute("aria-current")).toBe("page");
    h.menuButton("设置").click(); await tick(); expect(h.location.hash).toBe("#settings"); expect(mounted(h)).toEqual(["settings"]);
    // 设置 keeps one route; its three tabs live inside the page: 模型, 联网搜索 key, 帐号与密码.
    const tabs = h.root.querySelectorAll("button").filter(node => node.getAttribute("role") === "tab");
    expect(tabs.map(node => node.textContent)).toEqual(["模型与供应商", "网页搜索", "帐号与密码"]);
    h.button("网页搜索").click(); await tick(); expect(h.location.hash).toBe("#settings");
    expect(h.root.querySelectorAll("button").find(node => node.getAttribute("role") === "tab" && node.textContent === "网页搜索")!.getAttribute("aria-selected")).toBe("true");
    expect(h.menuButton("设置").getAttribute("aria-current")).toBe("page");
    expect(crumb(h)).toBe("个人工作空间/设置");
    h.button("Agents").click(); await tick(); expect(h.location.hash).toBe("#agents");
    h.location.hash = "#agents/agent_fake_one"; await tick(); expect(h.location.hash).toBe("#agents/agent_fake_one/edit");
    expect(h.button("Agents").getAttribute("aria-current")).toBe("page");
  });

  test("tab rows: exact labels per group, never more than six, 我的任务 and 个人资源 only", async () => {
    const { h } = await signedIn();
    const expected: Array<[string, string, string[]]> = [
      ["我的任务", "我的任务视图", ["任务", "定时任务"]],
      ["个人资源", "个人资源视图", ["工作帐号", "MCP", "Skill", "知识库", "记忆"]],
    ];
    for (const [entry, label, tabs] of expected) {
      h.button(entry).click(); await tick();
      const labels = nav(h, label).querySelectorAll("button").map(node => node.textContent);
      expect(labels).toEqual(tabs); expect(labels.length).toBeLessThanOrEqual(6);
      expect(nav(h, label).querySelectorAll("button").filter(node => node.getAttribute("aria-current") === "page")).toHaveLength(1);
    }
    for (const entry of ["Agents", "会话", "共享给群", "首页"]) {
      h.button(entry).click(); await tick();
      expect(h.root.querySelectorAll("nav").filter(node => (node.getAttribute("aria-label") ?? "").endsWith("视图"))).toHaveLength(0);
    }
    h.menuButton("设置").click(); await tick();
    expect(h.root.querySelectorAll("nav").filter(node => (node.getAttribute("aria-label") ?? "").endsWith("视图"))).toHaveLength(0);
  });

  test("the avatar menu offers 我的账号, 设置 and 退出登录, and 创建与配置 Agent is gone", async () => {
    const { h } = await signedIn();
    const menu = h.root.querySelectorAll("div").find(node => node.getAttribute("role") === "menu")!;
    expect(menu.hidden).toBe(true);
    const trigger = h.root.querySelectorAll("button").find(node => node.getAttribute("aria-haspopup") === "menu")!;
    trigger.click(); expect(menu.hidden).toBe(false); expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(menu.querySelectorAll("button").map(node => node.textContent)).toEqual(["我的账号", "设置", "退出登录"]);
    h.button("我的账号").click(); await tick();
    expect(h.location.hash).toBe("#account"); expect(menu.hidden).toBe(true);
    expect(crumb(h)).toBe("个人工作空间/我的账号");
    expect(h.root.querySelectorAll("button").some(node => node.textContent === "创建与配置 Agent")).toBe(false);
  });

  test("我的任务 offers 任务 and 定时任务; 定时任务 reads only the schedules", async () => {
    const owner = "c59e39d3-9e1a-4fd4-9fb3-23c9d2399cdd";
    const h = await harness({ hash: "#tasks", stored: restored, transport: path => path.endsWith("/session") ? Promise.resolve(Response.json({ operator: false, user: { userId: owner, username: "owner", enabled: true } }))
      : path.endsWith("/personal-tasks/summary") ? Promise.resolve(Response.json({ all: 0, attention: 0, running: 0, done: 0 }))
      : path.endsWith("/personal-schedules") ? Promise.resolve(Response.json({ schedules: [] }))
      : path.includes("/personal-tasks?") || path.endsWith("/api/auth/v1/agents") ? Promise.resolve(Response.json([])) : undefined });
    for (let i = 0; i < 20; i++) await tick();
    // The 任务 tab no longer reads or shows the schedules card.
    expect(h.calls.some(call => call.path.endsWith("/personal-schedules"))).toBe(false);
    expect(h.root.querySelectorAll("*").some(node => node.className === "schedules-slot")).toBe(false);
    const before = h.calls.length;
    h.button("定时任务").click(); await tick(); await tick();
    expect(h.location.hash).toBe("#tasks/schedules"); expect(mounted(h)).toEqual(["personalSchedules"]);
    expect(h.calls.slice(before).filter(call => !call.path.endsWith("/summary")).map(call => call.path)).toEqual(["/api/auth/v1/personal-schedules"]);
    expect(h.root.textContent).toContain("暂无定时任务"); expect(crumb(h)).toBe("个人工作空间/我的任务 / 定时任务");
    expect(h.button("定时任务").getAttribute("aria-current")).toBe("page");
    h.button("任务").click(); await tick(); expect(h.location.hash).toBe("#tasks"); expect(mounted(h)).toEqual(["personalTasks"]);
  });

  test("the Agent list, create drawer and editor are part of the secondary area too", async () => {
    const { h } = await signedIn();
    h.button("Agents").click(); await tick(); h.button("创建 Agent").click(); await tick();
    expect(h.location.hash).toBe("#agents"); expect(h.byId("create-displayName")).toBeTruthy(); expect(h.button("Agents").getAttribute("aria-current")).toBe("page");
    expect(crumb(h)).toBe("个人工作空间/Agents / 助手");
    h.location.hash = "#agents/agent_fake_one/edit"; await tick(); await tick();
    expect(h.byId("field-displayName").value).toBe("Fake Agent"); expect(h.button("Agents").getAttribute("aria-current")).toBe("page");
    expect(crumb(h)).toBe("个人工作空间/Agents / 助手");
  });
});

describe("task sub-views are not participant navigation", () => {
  const subviews = [["概览", "tasks/overview"], ["任务看板", "tasks/boards"], ["运行记录", "tasks/history"], ["诊断", "tasks/diagnostics"], ["会话推送计划", "tasks/routines"], ["主动广播", "tasks/announcements"]] as const;
  test("no nav, footer or page switcher offers them from any participant destination", async () => {
    const { h } = await signedIn({ attention: 1 });
    const offered = () => h.root.querySelectorAll("button").map(node => node.textContent.replace(/\d+$/, ""));
    for (const hash of ["#home", "#account", "#agents", "#personal/libraries", "#channels/sessions"]) {
      h.location.hash = hash; await tick();
      for (const [label] of subviews) expect(offered()).not.toContain(label);
      expect(offered()).not.toContain("任务看板"); expect(offered()).not.toContain("主动广播"); expect(offered()).not.toContain("诊断");
      for (const moved of ["执行机器", "代码仓库", "协作团队", "入站连接", "推送机器人"]) expect(offered()).not.toContain(moved);
      expect(h.root.querySelectorAll("nav").some(node => node.getAttribute("aria-label") === "我的任务视图")).toBe(false);
    }
  });

  // R9: the six hidden ops pages moved to the operator shell; an old participant link lands on the nearest personal page.
  test.each([
    ["概览", "tasks/overview", "#home", "首页"], ["任务看板", "tasks/boards", "#tasks", "我的任务"], ["运行记录", "tasks/history", "#tasks", "我的任务"],
    ["诊断", "tasks/diagnostics", "#tasks", "我的任务"], ["会话推送计划", "tasks/routines", "#tasks/schedules", "我的任务"], ["主动广播", "tasks/announcements", "#tasks", "我的任务"],
  ] as const)("deep link %s lands on %s without a sub-view switcher", async (_label, target, landing, entry) => {
    const { h } = await signedIn();
    h.location.hash = "#" + target; await tick();
    expect(h.location.hash).toBe(landing);
    expect(mounted(h)).toHaveLength(1); expect(h.root.textContent).not.toContain("未找到页面");
    expect(h.button(entry).getAttribute("aria-current")).toBe("page");
    expect(h.root.querySelectorAll("nav").some(node => node.getAttribute("aria-label") === "我的任务视图" && landing === "#home")).toBe(false);
  });

  test("platform pages are not participant pages: their hashes land on 我的账号 with a way home", async () => {
    const { h } = await signedIn();
    h.location.hash = "#platform"; await tick();
    expect(h.location.hash).toBe("#account"); expect(mounted(h)).toEqual(["account"]);
    h.button("首页").click(); await tick(); expect(h.location.hash).toBe("#home");
  });
});
