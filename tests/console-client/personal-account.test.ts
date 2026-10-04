import { describe, expect, test } from "bun:test";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";

const snapshot = () => ({ qcaEndpoint: "https://qca.test", qcaTokenConfigured: true, exaApiKeyConfigured: true, braveApiKeyConfigured: false });
const root = "/api/auth/v1/dingtalk";
async function harness(extra?: (path: string, options: any) => unknown, operator = false) {
  return featureHarness("./features/personal-account/index.ts", "createPersonalAccountPage", async (path, options) => {
    const result = extra?.(path, options); if (result !== undefined) return result;
    if (path === "/integrations") return snapshot();
    if (path === "/api/auth/v1/tokens") return { tokens: [] };
    if (path === "/api/auth/v1/personal-accounts") return ["a1", "dws"].map(provider => ({ provider, generation: 0, state: "not_connected", identity: null, checkedAt: null, capabilities: (provider === "a1" ? ["a1", "acode"] : ["dws"]).map(id => ({ id, ready: false, reason: null })) }));
    if (path === root) return { challenge: null, bindings: [] };
    throw new Error("Unexpected request " + path);
  }, operator);
}
async function click(h: any, label: string) { h.button(label).click(); await flush(); }
const confirm = (h: any) => click(h, "确认");
const writes = (h: any) => h.calls.filter((call: any) => call.options?.method);

// The integration safety cases formerly lived in settings.test.ts. Only their
// home changes: field IDs, exact requests and write-only semantics stay pinned.
describe("我的账号", () => {
  test("personal home renders the session identity and existing safe DTO without automatic writes", async () => {
    const h = await harness();
    h.context.session.user.displayName = "Current person";
    expect(h.calls).toEqual([]); await h.page.refresh(); await flush();
    expect(h.page.node.dataset.design).toBe("v2");
    expect(h.page.node.textContent).toContain("我的账号"); expect(h.page.node.textContent).toContain("Current person");
    expect(h.page.node.textContent).toContain("当前模式：个人账号"); expect(h.page.node.textContent).toContain("user_test");
    expect(h.calls.map(call => call.path)).toEqual(["/integrations", "/api/auth/v1/tokens", "/api/auth/v1/personal-accounts", root]); expect(writes(h)).toEqual([]);
    expect(h.byId("integrations-qcaEndpoint").value).toBe("https://qca.test");
    for (const key of ["qcaToken", "exaApiKey", "braveApiKey"]) { expect(h.byId("integrations-" + key).value).toBe(""); expect(h.byId("integrations-" + key).type).toBe("password"); }
    expect(h.page.node.querySelectorAll("form")).toHaveLength(1);
    expect(h.page.node.querySelectorAll("button").some((button: any) => /a1|DWS/.test(button.textContent))).toBe(false);
    h.dispose();
  });

  test("operator home shows the mode and safe logout guidance without any personal API or auth action", async () => {
    const h = await harness(undefined, true); await h.page.refresh(); await flush();
    expect(h.page.node.textContent).toContain("当前模式：平台模式");
    expect(h.page.node.textContent).toContain("平台模式不能管理个人授权，请退出平台模式后使用个人账号登录");
    expect(h.page.node.querySelectorAll("form")).toHaveLength(0); expect(h.calls).toEqual([]);
    expect(h.page.isBusy()).toBe(false); expect(await h.page.beforeLeave()).toBe(true);
    expect(h.navigations).toEqual([]); h.dispose();
  });

  test("personal integrations never scroll past identity and binding panels, including reload", async () => {
    const h = await harness(); await h.page.refresh(); await flush();
    expect(h.byId("dingtalk-binding").isConnected).toBe(true);
    expect(h.byId("integrations").scrollIntoViewCalls).toEqual([]);
    const nodes = h.page.node.querySelectorAll("*");
    expect(nodes.indexOf(h.byId("dingtalk-binding"))).toBeLessThan(nodes.indexOf(h.byId("integrations")));
    await click(h, "重新读取"); expect(h.byId("integrations").scrollIntoViewCalls).toEqual([]);
    expect(h.calls.map(call => call.path)).toEqual(["/integrations", "/api/auth/v1/tokens", "/api/auth/v1/personal-accounts", root, "/integrations", "/api/auth/v1/tokens", "/api/auth/v1/personal-accounts", root]); expect(writes(h)).toEqual([]); h.dispose();
  });

  test("integrations preserve blank secrets, endpoint clearing, explicit secret clearing and HTTPS validation", async () => {
    const h = await harness(); await h.page.refresh(); await flush(); expect(h.byId("integrations-qcaToken").value).toBe("");
    for (const address of ["http://bad.test", "https://qca.test?token=no", "https://user:secret@qca.test", "https://qca.test/#private", "not-a-url"]) {
      h.input("integrations-qcaEndpoint", address); const secret = h.input("integrations-qcaToken", "do-not-send");
      await click(h, "保存"); expect(writes(h)).toHaveLength(0); expect(secret.value).toBe("");
    }
    h.input("integrations-qcaEndpoint", ""); await click(h, "保存"); expect(h.document.body.textContent).toContain("重新连接"); await confirm(h);
    expect(writes(h).at(-1)).toEqual({ path: "/integrations", options: { method: "PATCH", body: { qcaEndpoint: "" } } });
    for (const [key, label] of [["qcaToken", "QCA Token"], ["exaApiKey", "Exa API Key"], ["braveApiKey", "Brave API Key"]]) {
      const count = writes(h).length; await click(h, "清除 " + label); expect(writes(h)).toHaveLength(count);
      expect(h.document.body.querySelector("dialog")!.textContent).toContain("当前帐号的 " + label); await confirm(h);
      expect(writes(h).at(-1)).toEqual({ path: "/integrations", options: { method: "PATCH", body: { [key!]: "" } } });
    }
    h.dispose();
  });

  test("Escape on the integrations confirmation clears the typed secret and cannot submit", async () => {
    const h = await harness(); await h.page.refresh(); await flush();
    const secret = h.input("integrations-qcaToken", "private-token"); await click(h, "保存");
    const dialog = h.document.body.querySelector("dialog"); expect(dialog).toBeTruthy(); expect(dialog!.textContent).toContain("后台会重新连接");
    expect(dialog!.dispatch("cancel").defaultPrevented).toBe(true); await flush();
    expect(h.document.body.querySelector("dialog")).toBeNull(); expect(writes(h)).toEqual([]); expect(secret.value).toBe("");
    expect(h.page.node.textContent).toContain("已取消，输入的密钥已清空。"); expect(h.byId("integrations-qcaEndpoint").value).toBe("https://qca.test"); h.dispose();
  });

  test("account identity change during confirmation clears draft without sending", async () => {
    const h = await harness(); await h.page.refresh(); await flush(); const secret = h.input("integrations-qcaToken", "old-account-token");
    await click(h, "保存"); h.context.session.user.userId = "other-account"; await confirm(h);
    expect(writes(h)).toHaveLength(0); expect(secret.value).toBe(""); expect(h.page.node.textContent).toBe(""); h.dispose();
  });

  test("returned secrets, unsafe endpoints and arbitrary fields are never retained or echoed", async () => {
    const h = await harness(path => path === "/integrations" ? { ...snapshot(), qcaEndpoint: "https://user:private@qca.test/?token=private", qcaToken: "PRIVATE_QCA", exaApiKey: "PRIVATE_EXA", braveApiKey: "PRIVATE_BRAVE", secret: "PRIVATE_EXTRA" } : undefined);
    await h.page.refresh(); await flush(); expect(h.byId("integrations-qcaEndpoint").value).toBe("");
    expect(h.page.node.textContent).not.toContain("PRIVATE"); expect(h.page.node.textContent).not.toContain("user:private");
    expect(h.page.node.querySelectorAll("input").every((input: any) => input.value === "")).toBe(true); h.dispose();
  });

  test("unknown PATCH outcomes clear secrets and lock all retries until an explicit successful GET", async () => {
    let fail = true;
    const h = await harness((_path, options) => options?.method && fail ? Promise.reject(new Error("PRIVATE_ERROR")) : undefined);
    await h.page.refresh(); await flush(); h.input("integrations-qcaEndpoint", "https://new.test"); const secret = h.input("integrations-qcaToken", "PRIVATE_TOKEN");
    await click(h, "保存"); await confirm(h);
    expect(secret.value).toBe(""); expect(h.page.node.textContent).not.toContain("PRIVATE"); expect(h.page.node.textContent).toContain("结果未确认");
    await click(h, "保存"); expect(writes(h)).toHaveLength(1); expect(h.document.body.querySelector("dialog")).toBeNull();
    const refresh = h.page.refresh(); await flush(); await click(h, "继续编辑"); await refresh;
    expect(h.byId("integrations-qcaEndpoint").value).toBe("https://new.test"); expect(h.calls.filter(call => call.path === "/integrations" && !call.options?.method)).toHaveLength(1);
    fail = false; const reload = h.page.refresh(); await flush(); await click(h, "放弃并离开"); await reload; await flush();
    expect(writes(h)).toHaveLength(1); h.input("integrations-qcaToken", "new-key"); await click(h, "保存"); await confirm(h);
    expect(writes(h)).toHaveLength(2); expect(h.page.isDirty()).toBe(false); h.dispose();
  });

  test("a failed clear stays locked and a cancelled clear never writes", async () => {
    const h = await harness((_path, options) => options?.method ? Promise.reject(new Error("PRIVATE_ERROR")) : undefined);
    await h.page.refresh(); await flush(); await click(h, "清除 QCA Token"); await click(h, "取消"); expect(writes(h)).toEqual([]);
    await click(h, "清除 QCA Token"); await confirm(h); expect(writes(h)).toHaveLength(1);
    await click(h, "清除 Exa API Key"); expect(writes(h)).toHaveLength(1); expect(h.document.body.querySelector("dialog")).toBeNull();
    expect(h.page.node.textContent).not.toContain("PRIVATE_ERROR"); h.dispose();
  });

  test("dirty leave retains on stay and scrubs all old DOM controls on discard", async () => {
    const h = await harness(); await h.page.refresh(); await flush();
    const endpoint = h.input("integrations-qcaEndpoint", "https://draft.test"), secret = h.input("integrations-qcaToken", "draft-key");
    const stay = h.page.beforeLeave(); await flush(); expect(h.page.isBusy()).toBe(true); await click(h, "继续编辑"); expect(await stay).toBe(false);
    expect(endpoint.value).toBe("https://draft.test"); expect(secret.value).toBe("draft-key");
    const discard = h.page.beforeLeave(); await flush(); await click(h, "放弃并离开"); expect(await discard).toBe(true);
    expect(endpoint.value).toBe(""); expect(secret.value).toBe(""); expect(writes(h)).toEqual([]); h.dispose();
  });

  test("save-and-leave waits for PATCH and reread and does not re-send", async () => {
    const gate = deferred<unknown>(); let saved = false;
    const h = await harness((path, options) => { if (options?.method) { saved = true; return {}; } if (path === "/integrations" && saved) return gate.promise; return undefined; });
    await h.page.refresh(); await flush(); const secret = h.input("integrations-qcaToken", "new-key");
    const leave = h.page.beforeLeave(); await flush(); await click(h, "保存并离开"); expect(writes(h)).toEqual([]); await confirm(h);
    expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false); expect(secret.value).toBe("");
    gate.resolve(snapshot()); expect(await leave).toBe(true); await flush(); expect(writes(h)).toHaveLength(1); expect(h.page.isBusy()).toBe(false); h.dispose();
  });

  for (const action of ["read", "write"] as const) for (const invalidate of ["account", "operator", "dispose"] as const) test(`late ${action} cannot restore personal state after ${invalidate}`, async () => {
    const gate = deferred<unknown>(); let hold = action === "read";
    const h = await harness((path, options) => path === "/integrations" && hold && (!!options?.method === (action === "write")) ? gate.promise : undefined);
    const pending = h.page.refresh(); let secret: any;
    if (action === "write") { await pending; await flush(); secret = h.input("integrations-qcaToken", "old-key"); hold = true; await click(h, "保存"); await confirm(h); }
    expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false); const count = h.calls.length;
    if (invalidate === "account") h.context.session.user.userId = "other";
    else if (invalidate === "operator") h.context.session.operator = true;
    else h.dispose();
    gate.resolve(snapshot()); await pending; await flush();
    expect(h.page.node.textContent).toBe(""); expect(h.calls).toHaveLength(count); expect(h.page.isBusy()).toBe(false); expect(await h.page.beforeLeave()).toBe(true);
    if (secret) expect(secret.value).toBe(""); expect(h.notices).toEqual([]); h.dispose();
  });

  test("initial read failure is local and reload recovers without any write", async () => {
    let fail = true; const h = await harness(path => path === "/integrations" && fail ? Promise.reject(new Error("PRIVATE_ERROR")) : undefined);
    await h.page.refresh(); expect(h.page.node.textContent).toContain("读取失败"); expect(h.page.node.textContent).not.toContain("PRIVATE_ERROR");
    expect(h.page.isBusy()).toBe(false); expect(h.page.node.querySelector("form")).toBeNull();
    fail = false; await click(h, "重新读取"); expect(h.byId("integrations-qcaEndpoint").value).toBe("https://qca.test"); expect(writes(h)).toEqual([]); h.dispose();
  });

  test("stale clear and save controls cannot act after reload", async () => {
    const h = await harness(); await h.page.refresh(); await flush(); const clear = h.button("清除 QCA Token"), save = h.button("保存"), form = h.byId("integrations");
    await click(h, "重新读取"); clear.dispatch("click"); save.dispatch("click"); form.dispatch("submit"); await flush();
    expect(writes(h)).toEqual([]); expect(h.document.body.querySelector("dialog")).toBeNull(); h.dispose();
  });
});
