import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";
import { catalogPath, connected, plugin, session, stepId } from "./support/plugin-fixtures.ts";
for (const provider of ["a1", "github"] as const) {
  test(`${provider} explicitly connects through generic plugin authorization endpoint`, async () => {
    const item = plugin(provider), prompt = session(provider);
    if (provider === "a1") prompt.step = {kind: "browser_authorization", id: stepId, revision: 1, expiresAt: prompt.expiresAt, authorizationUrl: "https://login.example.com/auth", acceptsCallback: true};
    const h = await featureHarness("./features/personal-account/resources.ts", "createPersonalResourcesPage", async path => {
      if (path === catalogPath) return [item]; if (path === catalogPath + "/" + provider + "/auth") return prompt; throw new Error("unexpected request");
    }, false, [{view: "manage", pluginId: provider}]);
    try { await h.page.refresh(); expect(h.calls.filter(c => c.options?.method === "POST")).toHaveLength(0); h.button("连接账号").click(); await flush();
      expect(h.calls.some(c => c.path === catalogPath + "/" + provider + "/auth" && c.options.body && Object.keys(c.options.body).length === 0)).toBe(true);
      const panel = h.page.node.querySelector(".plugin-auth-step"); expect(panel).not.toBeNull(); expect(panel.querySelector("a").getAttribute("href")).toBe(provider === "a1" ? "https://login.example.com/auth" : "https://example.com/verify"); if (provider === "github") expect(panel.textContent).toContain("CODE-OLD");
    } finally { h.dispose(); }
  });
}
test("retained connected GitHub can be checked and disconnected when CLI dependency is unavailable", async () => {
  const item = plugin("github", false); item.account = connected("github"); item.availability.dependencies = {ready: false, reason: "dependency_missing"}; item.availability.global = "removed";
  const h = await featureHarness("./features/personal-account/resources.ts", "createPersonalResourcesPage", async (path, options) => {
    if (path === catalogPath) return [item]; if (path.endsWith("/check")) return item.account; if (path.endsWith("/account") && options.method === "DELETE") { item.account = {...connected("github"), state: "not_connected", identity: null}; return item.account; } throw new Error("unexpected request");
  }, false, [{view: "manage", pluginId: "github"}]);
  try { await h.page.refresh(); expect(h.button("检查连接").disabled).toBe(false); expect(h.button("断开账号").disabled).toBe(false); h.button("检查连接").click(); await flush(); h.button("断开账号").click(); await flush(); expect(h.calls.some(c => c.path === catalogPath + "/github/account" && c.options.method === "DELETE")).toBe(true); } finally { h.dispose(); }
});
