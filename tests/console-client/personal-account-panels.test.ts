import { expect, test } from "bun:test";
import { featureHarness, flush, deferred } from "./support/feature-harness.ts";
const endpoint = "/api/auth/v1/personal-accounts";
const work = () => ["a1", "dws"].map(provider => ({ provider, generation: 0, state: "not_connected", identity: null, checkedAt: null, capabilities: (provider === "a1" ? ["a1", "acode"] : ["dws"]).map(id => ({ id, ready: false, reason: null })) }));
async function account(extra?: (path: string, options: any) => unknown) {
  return featureHarness("./features/personal-account/index.ts", "createPersonalAccountPage", async (path, options) => {
    const result = extra?.(path, options); if (result !== undefined) return result;
    if (path === "/integrations") return { qcaEndpoint: "https://safe.test", qcaTokenConfigured: false, exaApiKeyConfigured: false, braveApiKeyConfigured: false };
    if (path === "/api/auth/v1/dingtalk") return { challenge: null, bindings: [] };
    if (path === endpoint) return work(); if (path === "/api/auth/v1/tokens") return { tokens: [] }; throw new Error("unexpected route");
  });
}
test("personal account composes independent work and Key panels without losing integrations draft on read failure", async () => {
  let fail = false; const h = await account(path => path === endpoint && fail ? Promise.reject(new Error("PRIVATE_FAILURE")) : undefined);
  await h.page.refresh(); await flush(); expect(h.page.node.textContent).toContain("工作账号"); expect(h.page.node.textContent).toContain("个人访问 Key");
  const draft = h.input("integrations-qcaEndpoint", "https://draft.test"), secret = h.input("integrations-qcaToken", "draft-secret"); fail = true;
  h.button("重新读取工作账号").click(); await flush(); expect(h.page.node.textContent).toContain("工作账号读取失败"); expect(h.page.node.textContent).not.toContain("PRIVATE_FAILURE");
  expect(h.byId("integrations-qcaEndpoint") === draft).toBe(true); expect(draft.value).toBe("https://draft.test"); expect(secret.value).toBe("draft-secret"); expect(h.page.isDirty()).toBe(true);
  fail = false; h.button("重新读取工作账号").click(); await flush(); expect(draft.value).toBe("https://draft.test"); expect(h.calls.filter(c => c.options?.method)).toEqual([]); h.dispose();
});
test("work read cannot paint connected/disconnected after invalid partial metadata or late account change", async () => {
  const gate = deferred<unknown>(); let hold = false;
  const h = await featureHarness("./features/personal-account/working-accounts.ts", "createWorkingAccounts", async () => hold ? gate.promise : work().slice(0, 1));
  await h.page.refresh(); expect(h.page.node.textContent).toContain("读取失败"); expect(h.page.node.querySelectorAll(".personal-row")).toHaveLength(0);
  hold = true; const pending = h.page.refresh(); h.context.session.user.userId = "next"; gate.resolve(work()); await pending; expect(h.page.node.textContent).toBe(""); expect(await h.page.beforeLeave()).toBe(true); h.dispose();
});
test("Key action preserves a dirty integrations form and disposal scrubs the Key and draft together", async () => {
  const tokenId = "42f6a8ce-b9d9-4dab-9fb7-72cfed097928", key = "vlu_" + "x".repeat(43);
  const h = await account((path, options) => path === "/api/auth/v1/tokens" && options?.method === "POST" ? { token: key, tokenId, expiresAt: 1800000000000 } : undefined);
  await h.page.refresh(); await flush(); const draft = h.input("integrations-qcaEndpoint", "https://draft.test"), secret = h.input("integrations-qcaToken", "draft-secret");
  h.button("创建 Key").click(); await flush(); const once = h.byId("personal-key-once"); expect(once.value).toBe(key); expect(secret.value).toBe("draft-secret"); expect(draft.value).toBe("https://draft.test"); expect(h.document.body.querySelector("dialog")).toBeNull();
  h.dispose(); expect(once.value).toBe(""); expect(secret.value).toBe(""); expect(draft.value).toBe("");
});

test("dispose scrubs retained personal text nodes as well as controls", async () => {
  const h = await account(); await h.page.refresh(); const retained = h.document.createTextNode("PRIVATE_RETAINED_IDENTITY");
  h.byId("personal-working-accounts").append(retained); h.dispose(); expect(retained.textContent).toBe("");
});
test("gate reasons on a not-ready capability are shown as fixed Chinese text; unknown reasons stay plain", async () => {
  const reasons: Record<string, string | null> = { dws: "personal_executor_unavailable", a1: "personal_boundary_unverified", acode: "PRIVATE_UNKNOWN_REASON" };
  const rows = work().map(row => ({ ...row, capabilities: row.capabilities.map(cap => ({ ...cap, reason: reasons[cap.id] ?? null })) }));
  const h = await featureHarness("./features/personal-account/working-accounts.ts", "createWorkingAccounts", async () => rows);
  await h.page.refresh(); await flush(); const text = h.page.node.textContent ?? "";
  expect(text).toContain("dws：不可用（执行服务未在线）"); expect(text).toContain("a1：不可用（隔离边界未验证）");
  expect(text).toContain("acode：不可用"); expect(text).not.toContain("PRIVATE_UNKNOWN_REASON"); expect(text).not.toContain("acode：不可用（");
  expect(text).not.toContain("personal_executor_unavailable"); h.dispose();
});
