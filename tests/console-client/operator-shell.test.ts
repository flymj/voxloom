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
  test.each(["#rooms", "#rooms/inbox", "#health", "#health/runs", "#access/agents"])("restoring an operator session preserves the direct link %s", async hash => {
    const h = await harness({ hash, stored: { "voxloom.console.token": "fixture-operator", "voxloom.console.auth-mode": "operator" }, transport: path => path.endsWith("/session") ? Promise.resolve(Response.json({ operator: true, user: null })) : Promise.resolve(emptyRead(path)) });
    await tick(); await tick();
    expect(h.location.hash).toBe(hash);
    expect(primary(h).textContent).toContain("群接入");
    expect(h.root.textContent).not.toContain("未找到页面");
  });
  test("the sidebar has exactly the four operator entries, in order, and none of the removed ones", async () => {
    const h = await operator("");
    const text = primary(h).textContent;
    const order = ["用户与授权", "供给", "群接入", "运行与健康"].map(label => text.indexOf(label));
    expect(order.every(index => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    for (const removed of ["Agents", "任务", "资源", "个人资源", "我的账号", "平台管理"]) expect(primary(h).querySelectorAll("button").map((b: any) => b.textContent).some((t: string) => t.includes(removed))).toBe(false);
    expect(primary(h).querySelectorAll("button")).toHaveLength(4);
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
  test("切换到个人账号 signs out through the logout path and opens the account login", async () => {
    const h = await operator("");
    h.button("切换到个人账号").click(); await tick(); await tick(); await tick();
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

test("operator catalog opens platform agent management and its capability editor", async () => {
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
  expect(h.byId("field-capability-assistant").disabled).toBe(false);
  expect(h.byId("field-capability-exec").disabled).toBe(false);
  expect(h.button("保存配置")).toBeTruthy();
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
  const h = await operator("#supply/knowledge", path => path.endsWith("/knowledge/visible") ? Promise.resolve(Response.json({ kbs: [{ ref: "kb_internal", source: "self", name: "产品文档", docs: 8, queryable: true }], sources: [] })) : undefined);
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
