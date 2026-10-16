import { expect, test } from "bun:test";
import { plugin } from "./support/plugin-fixtures.ts";
import { featureHarness, flush, deferred } from "./support/feature-harness.ts";
const endpoint = "/api/auth/v1/plugins";
const work = () => ["a1", "dws"].map(provider => ({ provider, generation: 0, state: "not_connected", identity: null, checkedAt: null, capabilities: (provider === "a1" ? ["a1", "acode"] : ["dws"]).map(id => ({ id, ready: false, reason: null })) }));
async function account(extra?: (path: string, options: any) => unknown) {
  return featureHarness("./features/personal-account/index.ts", "createPersonalAccountPage", async (path, options) => {
    const result = extra?.(path, options); if (result !== undefined) return result;
    if (path === "/integrations") return { qcaEndpoint: "https://safe.test", qcaTokenConfigured: false, exaApiKeyConfigured: false, braveApiKeyConfigured: false };
    if (path === "/api/auth/v1/dingtalk") return { challenge: null, bindings: [] };
    if (path === endpoint) return work(); if (path === "/api/auth/v1/tokens") return { tokens: [] }; throw new Error("unexpected route");
  });
}
test("identity and Key page no longer loads personal work resources", async () => {
  const h = await account(); await h.page.refresh();
  expect(h.page.node.textContent).toContain("访问 Key");
  expect(h.page.node.querySelector("#personal-working-accounts")).toBeNull();
  expect(h.calls.some(call => call.path === endpoint)).toBe(false);
  h.dispose();
});
test("work read cannot paint connected/disconnected after invalid partial metadata or late account change", async () => {
  const gate = deferred<unknown>(); let hold = false;
  const h = await featureHarness("./features/personal-account/working-accounts.ts", "createWorkingAccounts", async () => hold ? gate.promise : [{...plugin("dws"), installation: {}}]);
  await h.page.refresh(); expect(h.page.node.textContent).toContain("暂时无法读取插件"); expect(h.page.node.querySelectorAll(".plugin-row")).toHaveLength(0);
  hold = true; const pending = h.page.refresh(); h.context.session.user.userId = "next"; gate.resolve([plugin("dws")]); await pending; expect(h.page.node.textContent).toBe(""); expect(await h.page.beforeLeave()).toBe(true); h.dispose();
});
test("dispose scrubs retained personal text nodes as well as controls", async () => {
  const h = await account(); await h.page.refresh(); const retained = h.document.createTextNode("PRIVATE_RETAINED_IDENTITY");
  h.page.node.append(retained); h.dispose(); expect(retained.textContent).toBe("");
});
test("plugin dependency reasons use fixed Chinese text and never expose unknown reason text", async () => {
  for (const [reason, expected] of [["dependency_missing", "所需工具尚未准备好"], ["dependency_unavailable", "所需工具暂不可用"], ["private_unknown_reason", "暂不可用，请稍后重试"]]) {
    const item = plugin("dws"); item.availability.dependencies = {ready:false, reason};
    const h = await featureHarness("./features/personal-account/working-accounts.ts", "createWorkingAccounts", async () => [item]);
    await h.page.refresh(); h.button("管理").click(); await flush();
    expect(h.page.node.textContent).toContain(expected); expect(h.page.node.textContent).not.toContain(reason);
    expect(h.page.node.querySelectorAll("button").some((b:any)=>b.textContent === "连接账号")).toBe(false);
    expect(h.calls.some(c=>c.options?.method)).toBe(false); h.dispose();
  }
});
