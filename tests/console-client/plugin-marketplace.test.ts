import { expect, test } from "bun:test";
import { featureHarness, flush, deferred } from "./support/feature-harness.ts";
import { catalogPath, plugin, connected } from "./support/plugin-fixtures.ts";
const modulePath = "./features/personal-account/resources.ts";
for (const count of [0, 1, 3, 4]) test(`marketplace renders all ${count} generic rows`, async () => {
  const h = await featureHarness(modulePath, "createPersonalResourcesPage", async () => Array.from({length: count}, (_, i) => plugin("tool-" + i, false)), false, [{view: "marketplace"}]);
  try { await h.page.refresh(); await flush(); expect(h.page.node.querySelectorAll(".plugin-row")).toHaveLength(count); if (!count) expect(h.page.node.textContent).toContain("暂无可用插件"); } finally { h.dispose(); }
});
test("install is explicit personal enablement and never authorizes; reinstall retains binding", async () => {
  let item = plugin("fourth", false);
  const h = await featureHarness(modulePath, "createPersonalResourcesPage", async (path, options) => {
    if (path.endsWith("/installation")) { expect(options.body.expectedRevision).toBe(0); item = {...item, installation: {...item.installation, installed: true, revision: 1}}; return item; }
    if (path === catalogPath) return [item]; throw new Error("unexpected request");
  }, false, [{view: "marketplace"}]);
  try { await h.page.refresh(); h.button("安装").click(); await flush(); expect(h.button("连接账号")).toBeTruthy(); expect(h.calls.filter(c => c.path.endsWith("/auth"))).toHaveLength(0);
    item.account = connected(); await h.page.refresh(); expect(h.button("管理")).toBeTruthy(); } finally { h.dispose(); }
});
test("disabled/docs-only/removed retain understandable status and authorization management", async () => {
  const items = [plugin("docs"), plugin("disabled"), plugin("removed", false)]; items[0].availability.global = "documents_only"; items[1].availability.global = "disabled"; items[2].availability.global = "removed"; items[2].account = connected("removed");
  const h = await featureHarness(modulePath, "createPersonalResourcesPage", async () => items, false, [{view: "marketplace"}]);
  try { await h.page.refresh(); expect(h.page.node.textContent).toContain("仅说明"); expect(h.page.node.textContent).toContain("已停用"); expect(h.button("管理授权")).toBeTruthy(); } finally { h.dispose(); }
});
test("held catalog cannot transfer across owner change and signal is aborted", async () => {
  const wait = deferred<any>(); let signal: AbortSignal | undefined;
  const h = await featureHarness(modulePath, "createPersonalResourcesPage", async (_path, options) => { signal = options?.signal; return wait.promise; }, false, [{view: "marketplace"}]);
  const pending = h.page.refresh(); await flush(); h.context.session.user.userId = "other"; await h.page.refresh(); wait.resolve([plugin("private")]); await pending;
  expect(signal?.aborted).toBe(true); expect(h.page.node.textContent).not.toContain("Plugin private"); h.dispose();
});
test("unavailable endpoint never renders production fixture rows", async () => {
  const h = await featureHarness(modulePath, "createPersonalResourcesPage", async () => { throw new Error("/private/path leaked"); });
  try { await h.page.refresh(); expect(h.page.node.textContent).toContain("暂时无法读取插件"); expect(h.page.node.textContent).not.toContain("/private/path"); } finally { h.dispose(); }
});
test("zero installed items keeps retained authorization separately manageable", async () => {
  const item = plugin("retained", false); item.account = connected("retained");
  const h = await featureHarness(modulePath, "createPersonalResourcesPage", async () => [item]); await h.page.refresh(); expect(h.page.node.textContent).toContain("尚未安装插件"); expect(h.button("管理授权")).toBeTruthy(); h.dispose();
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
