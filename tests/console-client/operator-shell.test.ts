import { describe, expect, test } from "bun:test";
import { harness, tick, fakeAgent } from "./support/app-harness.ts";

type H = Awaited<ReturnType<typeof harness>>;
const primary = (h: H) => h.root.querySelectorAll("nav").find((node: any) => node.getAttribute("aria-label") === "主要导航")!;
const navLabels = (h: H) => primary(h).querySelectorAll("button").map((b: any) => b.children.filter((c: any) => c.tagName === "#text" || c.className !== "nav-count").map((c: any) => c.textContent).join("") || b.textContent);
const mounted = (h: H) => h.root.querySelectorAll("*").filter((node: any) => node.getAttribute("data-feature")).map((node: any) => node.getAttribute("data-feature"));
const emptyRead = (path: string) => path.endsWith("/platform/rooms") ? Response.json({ pending: [], active: [], unknown: [], truncated: false }) : path.includes("/provisions") ? Response.json({ revision: 1, providers: [], channels: [], knowledge: [] }) : path.includes("/agent-catalog") ? Response.json({ agents: [] }) : Response.json([]);

async function operator(hash: string, extra?: (path: string, init: any) => Promise<Response> | undefined) {
  const h = await harness({ stored: { "voxloom.console.token": "fixture-operator" }, transport: (path, init) => path.endsWith("/session") ? Promise.resolve(Response.json({ operator: true, user: null })) : extra?.(path, init) ?? (path.includes("/admin/") || path.startsWith("/api/admin") ? Promise.resolve(emptyRead(path)) : undefined) });
  h.button("操作者令牌").click(); await tick(); h.button("使用本机已保存令牌").click(); await tick(); await tick();
  if (hash !== "") { h.location.hash = hash; await tick(); await tick(); await tick(); }
  return h;
}

describe("operator shell", () => {
  test("the legacy log link opens the standalone sidebar page and Back restores it", async () => {
    const h = await operator("#health/logs");
    expect(h.location.hash).toBe("#logs");
    expect(mounted(h)).toEqual(["healthLogs"]);
    expect(h.button("日志监控").getAttribute("aria-current")).toBe("page");
    expect(h.button("平台设置").getAttribute("aria-current")).toBe("false");
    expect(h.root.querySelectorAll(".tab-row")).toHaveLength(0);
    h.button("平台设置").click(); await tick(); await tick();
    expect(h.location.hash).toBe("#config");
    h.history.back(); await tick(); await tick();
    expect(h.location.hash).toBe("#logs");
    h.button("运行与健康").click(); await tick(); await tick();
    expect(h.root.querySelectorAll("button").filter(b => b.textContent === "日志监控")).toHaveLength(1);
  });
  test.each(["#access/accounts", "#access/agents", "#supply", "#rooms", "#health", "#config"])("one navigation row precedes the page at %s", async hash => {
    const h = await operator(hash);
    const host = h.root.querySelectorAll("*").find(n => n.className === "shell-body")!;
    const rows = host.children.filter(n => n.className.split(" ").includes("tab-row"));
    expect(rows).toHaveLength(1);
    expect(host.children[0]).toBe(rows[0]);
    const active = rows[0]!.querySelectorAll("button").filter(n => n.getAttribute("aria-current") === "page" || n.getAttribute("aria-selected") === "true");
    expect(active).toHaveLength(1);
  });
  test("a group task deep link restores the operator's read-only trace without entering personal APIs", async () => {
    const taskId = "8cf9ccdc-2024-4b96-a681-e79d7bfbb7f8", hash = "#tasks/" + taskId;
    const h = await harness({ hash, stored: { "voxloom.console.token": "fixture-operator", "voxloom.console.auth-mode": "operator" }, transport: path => Promise.resolve(
      path.endsWith("/session") ? Response.json({ operator: true, user: null })
      : path.includes("/platform/tasks/" + taskId + "/trace") ? Response.json({ taskId, steps: [{ seq: 1, at: 1, origin: "host", kind: "task.finished", level: "info", title: "流水线诊断已完成", detail: { text: "共享 A1 调用成功" } }], nextAfter: 1, hasMore: false, total: 1 })
      : emptyRead(path)) });
    await tick(); await tick(); await tick();
    expect(h.location.hash).toBe(hash);
    expect(h.root.textContent).toContain("任务执行过程");
    expect(h.root.textContent).toContain("流水线诊断已完成");
    expect(h.root.textContent).toContain("平台操作者只读");
    expect(h.root.textContent).not.toContain("仅本人可见");
    expect(primary(h).querySelectorAll("button").find((b: any) => b.className.includes("active"))?.textContent).toContain("运行与健康");
    expect(h.calls.some(c => c.path.includes("/platform/tasks/" + taskId + "/trace"))).toBe(true);
    expect(h.calls.some(c => c.path.includes("/personal/"))).toBe(false);
    expect(h.calls.filter(c => c.init.method && c.init.method !== "GET")).toEqual([]);
    h.button("返回运行与健康").click(); await tick(); await tick();
    expect(h.location.hash).toBe("#health");
  });
  test.each(["#rooms", "#rooms/inbox", "#health", "#health/runs", "#access/agents"])("restoring an operator session preserves the direct link %s", async hash => {
    const h = await harness({ hash, stored: { "voxloom.console.token": "fixture-operator", "voxloom.console.auth-mode": "operator" }, transport: path => path.endsWith("/session") ? Promise.resolve(Response.json({ operator: true, user: null })) : Promise.resolve(emptyRead(path)) });
    await tick(); await tick();
    expect(h.location.hash).toBe(hash);
    expect(primary(h).textContent).toContain("群接入");
    expect(h.root.textContent).not.toContain("未找到页面");
  });
  test("the sidebar has exactly the six operator entries, in order, and none of the removed ones", async () => {
    const h = await operator("");
    const text = primary(h).textContent;
    const order = ["用户与授权", "供给", "群接入", "运行与健康", "平台设置", "日志监控"].map(label => text.indexOf(label));
    expect(order.every(index => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    for (const removed of ["Agents", "任务", "资源", "个人资源", "我的账号", "平台管理", "执行机器", "代码仓库", "协作团队", "入站连接", "推送机器人"]) expect(primary(h).querySelectorAll("button").map((b: any) => b.textContent).some((t: string) => t.includes(removed))).toBe(false);
    expect(primary(h).querySelectorAll("button")).toHaveLength(6);
  });
  test("the top bar names the operator, offers the personal-account switch and logout, and has no 我的账号", async () => {
    const h = await operator("");
    const bar = h.root.querySelectorAll("header")[0]!;
    expect(bar.textContent).toContain("平台操作者");
    const labels = bar.querySelectorAll("button").map((b: any) => b.textContent);
    expect(labels).toEqual(["切换到个人账号", "退出登录"]);
    expect(bar.textContent).toContain("平台管理");
  });
  test("an empty hash lands on 运行与健康 exceptions (what needs the operator now) and the matching feature mounts", async () => {
    const h = await operator("");
    expect(h.location.hash).toBe("#health");
    expect(mounted(h)).toContain("healthExceptions");
  });
  test.each([
    ["#groups", "#access/groups", "accessGroups"], ["#provisions", "#supply", "provisions"],
    ["#installations", "#rooms", "installations"], ["#overview", "#health", "healthExceptions"], ["#runs", "#health/runs", "healthRuns"],
  ])("the old operator link %s is replaced by %s", async (old, target, feature) => {
    const h = await operator(old);
    expect(h.location.hash).toBe(target);
    expect(mounted(h)).toContain(feature);
  });
  test("an old tenant route with no operator home is a recoverable not-found that links to 运行与健康", async () => {
    const h = await operator("#tasks");
    expect(h.root.textContent).toContain("未找到页面");
    const back = h.button("返回运行与健康"); back.click(); await tick(); await tick();
    expect(h.location.hash).toBe("#health");
  });
  test("the sidebar highlights the entry of the current root", async () => {
    const h = await operator("#health/runs");
    const active = primary(h).querySelectorAll("button").filter((b: any) => b.className.includes("active")).map((b: any) => b.textContent);
    expect(active).toHaveLength(1); expect(active[0]).toContain("运行与健康");
  });
  test("the account intake overview stays read-only, and its badge stays hidden at 0", async () => {
    const h = await operator("#rooms/inbox");
    expect(h.root.textContent).toContain("当前没有待分配或已接入的群");
    const reads = h.calls.filter(c => c.path.includes("/platform/"));
    expect(reads.some(c => c.path.endsWith("/platform/rooms"))).toBe(true);
    expect(h.calls.filter(c => c.init.method && c.init.method !== "GET" && !c.path.endsWith("/login"))).toEqual([]);
    const badge = h.root.querySelectorAll("*").find((node: any) => node.className === "nav-count" && node.parentNode?.textContent.startsWith("群接入"))!;
    expect(badge.hidden).toBe(true);
  });
  test("群接入 opens the administrator's platform conversation manager and preserves its overview tab", async () => {
    const h = await operator("#rooms");
    expect(mounted(h)).toContain("installations");
    expect(h.calls.some(c => c.path.endsWith("/installations"))).toBe(true);
    expect(h.root.textContent).toContain("会话管理");
    h.button("帐号接入概览").click(); await tick(); await tick();
    expect(h.location.hash).toBe("#rooms/inbox");
    expect(mounted(h)).toContain("rooms");
    h.button("会话管理").click(); await tick(); await tick();
    expect(h.location.hash).toBe("#rooms");
    expect(mounted(h)).toContain("installations");
  });
  test("the 运行与健康 switcher moves between its views", async () => {
    const h = await operator("#health");
    expect(mounted(h)).toContain("healthExceptions");
    h.button("运行记录").click(); await tick(); await tick();
    expect(h.location.hash).toBe("#health/runs"); expect(mounted(h)).toContain("healthRuns");
  });
  // R9: the pages that left the participant navigation live here.
  test.each([
    ["#supply/machines", "targets", "供给"], ["#rooms/connections", "connections", "群接入"], ["#rooms/robots", "robots", "群接入"],
    ["#health/boards", "healthBoards", "运行与健康"], ["#config", "settings", "平台设置"], ["#teams", "teams", "用户与授权"],
  ])("%s mounts %s under %s with a tab row", async (hash, feature, group) => {
    const h = await operator(hash);
    expect(h.location.hash).toBe(hash);
    expect(mounted(h)).toContain(feature);
    const active = primary(h).querySelectorAll("button").filter((b: any) => b.className.includes("active")).map((b: any) => b.textContent);
    expect(active).toHaveLength(1); expect(active[0]).toContain(group);
    expect(h.root.textContent).not.toContain("未找到页面");
  });
  test.each([
    ["#targets", "#supply/machines"], ["#personal/machines", "#supply/machines"], ["#workspaces", "#supply"], ["#resources/repositories", "#supply"], ["#supply/repositories", "#supply"],
    ["#connections", "#rooms/connections"], ["#channels/connections", "#rooms/connections"], ["#robots", "#rooms/robots"], ["#channels/robots", "#rooms/robots"],
    ["#ops", "#health/boards"], ["#tasks/boards", "#health/boards"], ["#tasks/history", "#health/runs"], ["#tasks/diagnostics", "#health/diagnostics"], ["#tasks/routines", "#health/schedules"],
    ["#tasks/announcements", "#health/announcements"], ["#tasks/overview", "#health"], ["#overview", "#health"],
    ["#settings", "#config"], ["#resources/models", "#config"], ["#access/teams", "#teams"],
    ["#platform/accounts", "#access/accounts"], ["#platform/user-groups", "#access/groups"], ["#platform/shared-resources", "#supply"],
    ["#personal/skills", "#supply/skill-library"], ["#personal/mcp", "#supply/mcp"], ["#personal/libraries", "#supply/knowledge"], ["#channels/sessions", "#rooms"],
  ])("the old participant link %s lands on %s in the operator shell", async (old, target) => {
    const h = await operator(old);
    expect(h.location.hash).toBe(target);
    expect(h.root.textContent).not.toContain("未找到页面");
  });
  test("the 用户与授权 tab row offers 协作团队, and a team deep link keeps its own hash", async () => {
    const h = await operator("#access/accounts");
    h.button("协作团队").click(); await tick(); await tick();
    expect(h.location.hash).toBe("#teams"); expect(mounted(h)).toContain("teams");
    h.location.hash = "#teams/new"; await tick(); await tick();
    expect(h.location.hash).toBe("#teams/new");
  });
  test("平台设置 is the operator's settings page: models, 运行设置 with every platform parameter, 网页访问", async () => {
    const h = await operator("#config", (path, init) => init.method ? undefined : path.endsWith("/models") ? Promise.resolve(Response.json({ providers: {}, catalog: {} })) : path.endsWith("/settings") ? Promise.resolve(Response.json({ schemaVersion: 1, webAccessEnabled: true, maxConcurrentInbox: 4, codingBriefTimeoutMs: 30000, codingBriefSettlementMarginMs: 2000, workspaceWriteWithoutSandbox: false, knowloomMcpUrl: "", isolation: { mode: "shared_host", localExecution: "allowed" }, dingtalkAutoProvision: { enabled: true, maxAccountsPerCorp: null }, skillRoots: [], skillSourceHosts: [] })) : path.endsWith("/integrations") ? Promise.resolve(Response.json({ qcaEndpoint: "", qcaToken: { configured: false }, exaApiKey: { configured: false }, braveApiKey: { configured: false } })) : path.endsWith("/knowloom/status") ? Promise.resolve(Response.json({ reachable: false })) : undefined);
    expect(h.root.textContent).toContain("平台设置"); expect(h.root.textContent).toContain("模型与供应商");
    h.button("运行设置").click(); await tick(); await tick(); await tick();
    for (const expected of ["并发与编程简报", "沙箱", "钉钉帐号", "隔离", "知识服务地址", "QCA 执行器", "Skill 来源"]) expect(h.root.textContent).toContain(expected);
    for (const id of ["settings-maxConcurrentInbox", "setting-workspace-write", "setting-dingtalk-auto-provision", "setting-isolation-mode"]) expect(h.root.querySelectorAll("*").some((n: any) => n.id === id), id).toBe(true);
    h.button("网页访问").click(); await tick(); await tick();
    expect(h.root.querySelectorAll("*").some((n: any) => n.id === "setting-web-access")).toBe(true);
  });
  test("切换到个人账号 signs out through the logout path and opens the account login", async () => {
    const h = await operator("");
    h.root.querySelectorAll("header").find((n: any) => n.className === "topbar")!.querySelectorAll("button").find((b: any) => b.textContent === "切换到个人账号")!.click(); await tick(); await tick(); await tick();
    expect(h.calls.some(c => c.path.endsWith("/logout"))).toBe(true);
    const login = h.root.querySelectorAll("button").find((b: any) => b.textContent === "帐号登录");
    expect(login!.getAttribute("aria-pressed")).toBe("true");
  });
  test("退出登录 returns to the sign-in screen", async () => {
    const h = await operator("");
    h.button("退出登录").click(); await tick(); await tick(); await tick();
    expect(h.calls.some(c => c.path.endsWith("/logout"))).toBe(true);
    expect(h.root.textContent).toContain("进入控制台");
  });
});

test("platform Agent keeps access tabs through selection, Back and sibling navigation", async () => {
  const record = fakeAgent();
  const h = await operator("#access/accounts", path => path.endsWith("/agents") ? Promise.resolve(Response.json([record])) : undefined);
  const tabs = () => h.root.querySelectorAll("nav").find(n => n.getAttribute("aria-label") === "用户与授权视图")!.querySelectorAll("button");
  const labels = tabs().map(b => b.textContent);
  const go = async (name: string) => { tabs().find(b => b.textContent === name)!.click(); await tick(); await tick(); };
  await go("平台 Agent");
  expect(tabs().map(b => b.textContent)).toEqual(labels);
  expect(tabs().find(b => b.textContent === "平台 Agent")!.getAttribute("aria-current")).toBe("page");
  h.root.querySelectorAll("tr").find(row => row.dataset.rowId === record.agentId)!.dispatch("click"); await tick();
  expect(h.location.hash).toBe("#access/agents?selected=" + record.agentId);
  await go("Agent 导入");
  expect(h.location.hash).toBe("#access/agent-imports");
  h.history.back(); await tick(); await tick();
  expect(h.location.hash).toBe("#access/agents?selected=" + record.agentId);
  await go("帐号");
  expect(h.location.hash).toBe("#access/accounts");
});

test("operator catalog opens platform agent management and its editor", async () => {
  const record = fakeAgent();
  const h = await operator("#access/agents", (path, init) => path.endsWith("/agents") && (!init.method || init.method === "GET") ? Promise.resolve(Response.json([record])) : undefined);
  expect(h.location.hash).toBe("#access/agents");
  expect(h.root.textContent).toContain("平台 Agent");
  expect(h.button("创建 Agent")).toBeTruthy();
  expect(h.root.textContent).toContain("Fake Agent");
  h.location.hash = "#agents/" + record.agentId + "/edit"; await tick(); await tick();
  expect(h.byId("field-displayName").value).toBe("Fake Agent");
  expect(h.byId("field-modelId")).toBeTruthy();
  expect(h.byId("field-knowloomKbs")).toBeTruthy();
  expect(h.button("保存配置")).toBeTruthy();
  h.input("field-displayName", "未保存的配置");
  h.button("Agent 导入").click(); await tick();
  h.button("继续编辑").click(); await tick();
  expect(h.byId("field-displayName").value).toBe("未保存的配置");
  h.button("Agent 导入").click(); await tick();
  h.button("放弃并离开").click(); await tick(); await tick();
  expect(h.location.hash).toBe("#access/agent-imports");
});

test("operator deletes only a disabled Agent after explicit confirmation", async () => {
  const record = fakeAgent({ enabled: false });
  const h = await operator("#access/agents", (path, init) => {
    if (path.endsWith("/agents") && (!init.method || init.method === "GET")) return Promise.resolve(Response.json([record]));
    if (path.endsWith("/agents/" + record.agentId) && init.method === "DELETE") return Promise.resolve(Response.json({ deleted: true }));
  });
  h.root.querySelectorAll("tr").find(row => row.dataset.rowId === record.agentId)!.dispatch("click"); await tick();
  h.button("删除 Agent").click(); await tick();
  expect(h.calls.filter(call => call.init.method === "DELETE")).toHaveLength(0);
  h.button("确认删除").click(); await tick(); await tick();
  const deleted = h.calls.find(call => call.init.method === "DELETE");
  expect(deleted?.path).toContain(record.agentId);
  expect(JSON.parse(deleted?.init.body)).toEqual({ expectedRevision: 3 });
  expect(h.root.textContent).toContain("Agent 已删除");
});

test("operator knowledge entry lists names and links to Agent configuration", async () => {
  const h = await operator("#supply/knowledge", path => path.endsWith("/knowledge/visible") ? Promise.resolve(Response.json({ kbs: [{ ref: "kb_internal", source: "self", sourceId: "self", label: "self", kbId: "kb_internal", name: "产品文档", docs: 8, queryable: true }], sources: [] })) : undefined);
  expect(h.root.textContent).toContain("产品文档");
  expect(h.root.textContent).toContain("配置 Agent");
  expect(h.root.textContent).not.toContain("kb_internal");
  expect(h.root.textContent).not.toContain("未找到页面");
});

test("Agent summary pane shows counts and never the stored knowledge IDs", async () => {
  const record = fakeAgent({ knowloomKbs: ["kb_internal"] });
  const h = await operator("#access/agents", path => path.endsWith("/agents") ? Promise.resolve(Response.json([record])) : path.endsWith("/knowledge/visible") ? Promise.resolve(Response.json({ kbs: [{ ref: "kb_internal", source: "self", name: "产品文档" }] })) : undefined);
  h.root.querySelectorAll("tr").find(row => row.dataset.rowId === record.agentId)!.dispatch("click"); await tick(); await tick();
  expect(h.root.textContent).toContain("知识库"); expect(h.root.textContent).toContain("1 个");
  expect(h.root.textContent).not.toContain("kb_internal");
});
