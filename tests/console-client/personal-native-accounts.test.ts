import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";
const id = "aaaaaaaa-1111-4222-8333-444444444444";
const accountsPath = "/api/auth/v1/personal-accounts";
function account(provider: "a1" | "dws" | "github", ready = true, connected = false) {
  return { provider, generation: connected ? 1 : 0, state: connected ? "connected" : "not_connected", identity: connected ? { subjectId: "123", displayName: "Fixture", organizationId: null } : null,
    checkedAt: null, capabilities: (provider === "a1" ? ["a1", "acode"] : [provider]).map(id => ({ id, ready: connected, reason: null })),
    runtime: { runMode: "unsandboxed", ready, reason: ready ? null : `${provider}_binary_mismatch` } };
}
function button(row: any, label: string) { return row.querySelectorAll("button").find((b: any) => b.textContent === label); }
function row(h: any, name: string) { return h.page.node.querySelectorAll(".account-row").find((n: any) => n.textContent.includes(name)); }
for (const provider of ["a1", "github"] as const) {
  test(`${provider} connects through its own native authorization endpoint`, async () => {
    const prompt = { sessionId: id, provider, status: "awaiting_user", expiresAt: Date.now() + 600_000, errorCode: null,
      step: provider === "a1" ? { kind: "a1_callback", authorizationUrl: "https://login.alibaba-inc.com/oauth2/auth.htm?state=fixture" }
        : { kind: "github_device", verificationUrl: "https://github.com/login/device", userCode: "ABCD-1234" } };
    const h = await featureHarness("./features/personal-account/working-accounts.ts", "createWorkingAccounts", async (path: string) => {
      if (path === accountsPath) return [account("a1"), account("dws"), account("github")];
      if (path === accountsPath + "/" + provider + "/authorize" || path.endsWith(id)) return prompt;
      throw new Error("unexpected request");
    }, false, [() => true, { pollMs: 1000 }], "user_test");
    try {
      await h.page.refresh(); await flush(); button(row(h, provider === "a1" ? "a1 + acode" : "GitHub"), "连接账号").click(); await flush();
      expect(h.calls.some((call: any) => call.path === accountsPath + "/" + provider + "/authorize")).toBe(true);
      const panel = h.page.node.querySelector(".device-panel");
      expect(panel).not.toBeNull();
      const link = panel.querySelector("a"); expect(link.getAttribute("href")).toBe(provider === "a1" ? prompt.step.authorizationUrl : "https://github.com/login/device");
      if (provider === "github") expect(panel.textContent).toContain("ABCD-1234");
    } finally { h.dispose(); }
  });
}
test("a connected GitHub can be revoked even when its CLI pin is no longer valid", async () => {
  const h = await featureHarness("./features/personal-account/working-accounts.ts", "createWorkingAccounts", async (path: string) => {
    if (path === accountsPath) return [account("a1"), account("dws"), account("github", false, true)];
    if (path === accountsPath + "/github") return account("github", false);
    throw new Error("unexpected request");
  }, false, [() => true], "user_test");
  try {
    await h.page.refresh(); await flush(); const github = row(h, "GitHub");
    expect(button(github, "更新").disabled).toBe(true); expect(button(github, "断开").disabled).toBe(false);
    h.context.dialogs.ask = async () => "confirm";
    button(github, "断开").click(); await flush();
    expect(h.calls.some((call: any) => call.path === accountsPath + "/github" && call.options.method === "DELETE")).toBe(true);
  } finally { h.dispose(); }
});
