import { expect, test } from "bun:test";
import { featureHarness, flush, deferred } from "./support/feature-harness.ts";
import { catalogPath, plugin, connected } from "./support/plugin-fixtures.ts";
const modulePath = "./features/personal-account/resources.ts";
import { pluginRow, pluginRows } from "./support/plugin-fixtures.ts";
import { parseRoute, canonicalHash } from "../../src/admin/console/client/core/routes.ts";
const open = (rows: any, options: any = {}, request?: (path: string, options: any) => Promise<unknown>) => featureHarness(modulePath, "createPersonalResourcesPage", request ?? (async () => typeof rows === "function" ? rows() : rows), false, [options]);
const cell = (tr: any) => tr.textContent as string;
for (const count of [0, 1, 3, 4]) test(`single page lists all ${count} generic rows without sub-tabs`, async () => {
  const h = await open(Array.from({length: count}, (_, i) => plugin("tool-" + i, false)));
  try { await h.page.refresh(); await flush(); expect(pluginRows(h)).toHaveLength(count); expect(h.page.node.querySelector(".plugin-tabs")).toBeNull();
    for (const label of ["插件市场"]) expect(h.page.node.textContent).not.toContain(label);
    if (!count) expect(h.page.node.textContent).toContain("暂无可用插件"); } finally { h.dispose(); }
});
test("title, subtitle counts, installed-first ordering and the muted installable group", async () => {
  const h = await open([plugin("beta", false), plugin("alpha", true), plugin("gamma", false)]);
  try { await h.page.refresh(); await flush(); const node = h.page.node;
    expect(node.querySelector("h1").textContent).toBe("工作帐号"); expect(node.querySelector(".vl-page-subtitle").textContent).toBe("已安装 1 · 可安装 2");
    expect(node.querySelectorAll("th").map((n: any) => n.textContent).filter(Boolean)).toEqual(["名称", "状态 / 说明", "账号 / 操作"]);
    expect(node.querySelectorAll("tr").slice(1).map((tr: any) => tr.dataset.rowId)).toEqual(["group:installed", "alpha", "group:installable", "beta", "gamma"]);
    expect(cell(pluginRow(h, "alpha"))).not.toContain("安装"); expect(pluginRow(h, "beta").querySelector(".vr-muted")).not.toBeNull();
    expect(pluginRow(h, "beta").querySelectorAll("button").map((b: any) => b.textContent)).toEqual(["安装"]);
    expect(node.querySelectorAll("button").filter((b: any) => b.textContent === "…")).toHaveLength(1);
  } finally { h.dispose(); }
});
test("descriptions are Chinese: English catalog text becomes 连接个人账号, Chinese text is kept", async () => {
  const english = plugin("beta", false); english.display.description = "Connect a personal account"; const cn = plugin("gamma", false); cn.display.description = "读取并管理你的日程";
  const h = await open([english, cn]);
  try { await h.page.refresh(); await flush(); const text = h.page.node.textContent;
    expect(cell(pluginRow(h, "beta"))).toContain("连接个人账号"); expect(cell(pluginRow(h, "gamma"))).toContain("读取并管理你的日程");
    expect(text).not.toContain("Connect a personal account"); expect(text).not.toContain("A useful work tool");
  } finally { h.dispose(); }
});
test("status badges: 已连接 / 需授权 / 未连接 / 不可执行（原因）, never the internal 执行未就绪 wording", async () => {
  const ok = plugin("ok"); ok.account = connected("ok"); const need = plugin("need"); const gone = plugin("gone"); gone.account = {...connected("gone"), state: "not_connected", identity: null};
  const docs = plugin("docs"); docs.availability.global = "documents_only"; const dep = plugin("dep"); dep.availability.dependencies = {ready: false, reason: "dependency_missing"};
  const env = plugin("env"); env.availability.execution = {supported: false, reason: "execution_unsupported"}; const off = plugin("off"); off.availability.global = "disabled";
  const h = await open([ok, need, gone, docs, dep, env, off]);
  try { await h.page.refresh(); await flush(); const badge = (id: string) => pluginRow(h, id).querySelector(".vl-badge");
    expect([["ok", "ok"], ["need", "warn"], ["gone", "neutral"], ["docs", "error"], ["dep", "error"], ["env", "error"], ["off", "neutral"]].map(([id]) => badge(id!).textContent))
      .toEqual(["已连接", "需授权", "未连接", "不可执行：执行器未就绪", "不可执行：所需工具未就绪", "不可执行：当前环境不支持", "已停用"]);
    expect(badge("ok").dataset.kind).toBe("ok"); expect(badge("need").dataset.kind).toBe("warn"); expect(badge("docs").dataset.kind).toBe("error");
    expect(cell(pluginRow(h, "ok"))).toContain("Work User");
    expect(h.page.node.textContent).not.toContain("仅说明"); expect(h.page.node.textContent).not.toContain("执行未就绪");
  } finally { h.dispose(); }
});
test("install is explicit personal enablement, selects the plugin for 连接账号 and never authorizes; reinstall retains binding", async () => {
  let item = plugin("fourth", false);
  const h = await open(null, {}, async (path, options) => {
    if (path.endsWith("/installation")) { expect(options.body.expectedRevision).toBe(0); item = {...item, installation: {...item.installation, installed: true, revision: 1}}; return item; }
    if (path === catalogPath) return [item]; throw new Error("unexpected request");
  });
  try { await h.page.refresh(); await flush(); h.button("安装").click(); await flush(); expect(h.button("连接账号")).toBeTruthy(); expect(h.calls.filter(c => c.path.endsWith("/auth"))).toHaveLength(0);
    expect(pluginRow(h, "fourth").querySelectorAll("button").map((b: any) => b.textContent)).toEqual(["…"]);
    item.account = connected(); await h.page.refresh(); expect(cell(pluginRow(h, "fourth"))).toContain("已连接"); } finally { h.dispose(); }
});
test("documents-only, disabled and retained-removed plugins keep an understandable status and authorization management", async () => {
  const items = [plugin("docs"), plugin("disabled"), plugin("removed", false)]; items[0].availability.global = "documents_only"; items[1].availability.global = "disabled"; items[2].availability.global = "removed"; items[2].account = connected("removed");
  const h = await open(items);
  try { await h.page.refresh(); await flush(); expect(cell(pluginRow(h, "docs"))).toContain("不可执行"); expect(cell(pluginRow(h, "disabled"))).toContain("已停用");
    expect(h.page.node.querySelector("tr[data-row-id=group\\:installed]")).toBeNull();
    pluginRow(h, "removed").click(); await flush(); expect(h.button("断开账号")).toBeTruthy(); } finally { h.dispose(); }
});
test("the marketplace alias hash lands on the single page focused on the installable group", async () => {
  const h = await open([plugin("a"), plugin("b", false)], {view: "marketplace"});
  try { await h.page.refresh(); await flush(); expect(h.page.node.dataset.focus).toBe("marketplace"); expect(pluginRows(h)).toHaveLength(2); expect(h.page.node.querySelector(".plugin-tabs")).toBeNull(); } finally { h.dispose(); }
});
test("the plugin alias hash selects that row and opens its manage view; unknown ids fall back to a Chinese notice", async () => {
  const h = await open([plugin("a"), plugin("b")], {view: "manage", pluginId: "b"});
  try { await h.page.refresh(); await flush(); expect(pluginRow(h, "b").className).toContain("selected"); expect(h.page.node.querySelector(".plugin-management")).not.toBeNull(); expect(h.page.node.textContent).toContain("账号连接"); expect(h.navigations).toEqual([]); } finally { h.dispose(); }
  const gone = await open([plugin("a")], {pluginId: "zzz"});
  try { await gone.page.refresh(); await flush(); expect(gone.page.node.textContent).toContain("此插件暂不可用"); expect(gone.page.node.querySelector(".plugin-management")).toBeNull(); } finally { gone.dispose(); }
});
test("selecting a row keeps the canonical plugin hash in sync and the old alias hashes still parse to the page", async () => {
  const h = await open([plugin("a"), plugin("b")]);
  try { await h.page.refresh(); await flush(); pluginRow(h, "a").click(); await flush(); expect(h.navigations).toEqual(["#personal/accounts/plugins/a"]); } finally { h.dispose(); }
  for (const hash of ["#personal/accounts", "#personal/accounts/marketplace", "#personal/accounts/plugins/dws"]) {
    const route = parseRoute(hash); expect(route).toMatchObject({page: "feature", key: "workAccounts"}); expect(canonicalHash(hash, "participant")).toBe(hash);
  }
});
test("row menu: 授权 starts authorization on the selected plugin; 断开 and 卸载 ask first", async () => {
  const item = plugin("x"); item.account = connected("x"); let removed = false;
  const h = await open(null, {}, async (path, options) => {
    if (path === catalogPath) return [item];
    if (path.endsWith("/account") && options.method === "DELETE") { removed = true; item.account = {...connected("x"), state: "not_connected", identity: null}; return item.account; }
    throw new Error("unexpected " + path + options?.method);
  });
  try { await h.page.refresh(); await flush();
    h.button("…").click(); expect(h.document.querySelectorAll("button").filter((b: any) => b.textContent.length && ["重新授权", "断开", "卸载"].includes(b.textContent))).toHaveLength(3);
    h.button("断开").click(); await flush(); h.button("取消").click(); await flush(); expect(removed).toBe(false);
    h.button("…").click(); h.button("断开").click(); await flush(); h.button("确认").click(); await flush(); await flush(); expect(removed).toBe(true);
    expect(cell(pluginRow(h, "x"))).toContain("未连接"); } finally { h.dispose(); }
});
test("search narrows both groups and keeps the counts honest", async () => {
  const a = plugin("alpha"), b = plugin("beta", false); b.display.name = "Beta tool";
  const h = await open([a, b]);
  try { await h.page.refresh(); await flush(); const box = h.page.node.querySelector(".vl-search"); box.value = "beta"; box.dispatch("input");
    expect(pluginRows(h).map((tr: any) => tr.dataset.rowId)).toEqual(["beta"]); box.value = "zzz"; box.dispatch("input"); expect(pluginRows(h)).toHaveLength(0); } finally { h.dispose(); }
});
test("a failed catalog read is a Chinese error bar with retry and leaks nothing", async () => {
  const h = await open(null, {}, async () => { throw new Error("/private/path leaked"); });
  try { await h.page.refresh(); expect(h.page.node.textContent).toContain("暂时无法读取插件"); expect(h.page.node.textContent).not.toContain("/private/path"); expect(h.button("重试")).toBeTruthy(); } finally { h.dispose(); }
});
test("held catalog cannot transfer across owner change and signal is aborted", async () => {
  const wait = deferred<any>(); let signal: AbortSignal | undefined;
  const h = await featureHarness(modulePath, "createPersonalResourcesPage", async (_path, options) => { signal = options?.signal; return wait.promise; }, false, [{view: "marketplace"}]);
  const pending = h.page.refresh(); await flush(); h.context.session.user.userId = "other"; await h.page.refresh(); wait.resolve([plugin("private")]); await pending;
  expect(signal?.aborted).toBe(true); expect(h.page.node.textContent).not.toContain("Plugin private"); h.dispose();
});
test("zero installed items keeps a retained authorization separately manageable inside the installed group", async () => {
  const item = plugin("retained", false); item.account = connected("retained");
  const h = await open([item]); await h.page.refresh(); await flush(); expect(h.page.node.textContent).toContain("已安装 1 ·"); pluginRow(h, "retained").click(); await flush(); expect(h.button("断开账号")).toBeTruthy(); h.dispose();
});
test("nothing installed: the installed group says so and the installable group follows", async () => {
  const h = await open([plugin("beta", false)]); await h.page.refresh(); await flush(); expect(h.page.node.textContent).toContain("尚未安装插件"); expect(h.page.node.textContent).toContain("可安装"); h.dispose();
});

test("installation works over HTTP without crypto.randomUUID", async () => {
  let item = plugin("fourth", false);
  const h = await featureHarness(modulePath, "createPersonalResourcesPage", async (path, options) => {
    if (path.endsWith("/installation")) {
      expect(options.body.idempotencyKey).toBeString();
      item = {...item, installation: {...item.installation, installed: true, revision: 1}};
      return item;
    }
    return [item];
  }, false, [{view: "marketplace"}]);
  const original = Object.getOwnPropertyDescriptor(globalThis, "crypto")!;
  try {
    await h.page.refresh();
    Object.defineProperty(globalThis, "crypto", {configurable: true, value: {getRandomValues(bytes: Uint8Array) {bytes.fill(17); return bytes;}}});
    h.button("安装").click(); await flush();
    expect(h.calls.filter(call => call.path.endsWith("/installation"))).toHaveLength(1);
    expect(h.button("连接账号")).toBeTruthy();
  } finally { Object.defineProperty(globalThis, "crypto", original); h.dispose(); }
});
