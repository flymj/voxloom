import { describe, test, expect } from "bun:test";
import { featureHarness, flush, deferred } from "./support/feature-harness.ts";
const users = [{ userId: "u/1", username: "alice", displayName: "甲", enabled: true }, { userId: "u2", username: "bob", enabled: false }];
async function harness(extra?: (p: string, o: any) => unknown, operator = true) { return featureHarness("./features/accounts/index.ts", "createAccountsPage", async (p, o) => { const result = extra?.(p, o); if (result !== undefined) return result; if (p === "/users") return users; if (p === "/invitations" && !o?.method) return [{ invitationId: "i/1", maxUses: 2, uses: 1, expiresAt: Date.now() + 100000, revoked: false }]; return {}; }, operator); }
async function click(h: any, text: string) { h.button(text).click(); await flush(); }
const writes = (h: any) => h.calls.filter((c: any) => c.options?.method);
describe("正式帐号管理", () => {
  test("identity invalidation clears a one-time code without copying it", async () => {
    const h = await harness((p, o) => p === "/invitations" && o?.method ? { code: "OLD-ACCOUNT" } : undefined); await h.page.refresh(); await click(h, "创建邀请码"); await click(h, "保存"); const code = h.byId("invitation-code"); h.context.session.operator = false; await click(h, "复制邀请码"); expect(code.value).toBe(""); h.dispose();
  });
  test("failed post-save read does not resend reset on save-and-leave", async () => {
    let reads = 0; const h = await harness((p) => p === "/users" && ++reads > 1 ? Promise.reject(new Error("private")) : undefined); await h.page.refresh(); await click(h, "重置密码 alice"); h.input("reset-password", "new-password"); await click(h, "保存"); await click(h, "确认"); expect(writes(h)).toHaveLength(1); expect(h.page.node.textContent).toContain("读取失败"); expect(await h.page.beforeLeave()).toBe(true); expect(writes(h)).toHaveLength(1); h.dispose();
  });
  test("nonoperator direct entry is denied without any request; operator constructor is lazy", async () => { for (const operator of [false, true]) { const h = await harness(undefined, operator); expect(h.calls).toHaveLength(0); await h.page.refresh(); expect(h.calls.length).toBe(operator ? 2 : 0); if (!operator) expect(h.page.node.textContent).toContain("仅平台操作者"); h.dispose(); } });
  test("enable/disable and revoke explicitly confirm impact and encode IDs", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "停用 alice"); expect(h.document.body.textContent).toContain("会话失效"); await click(h, "取消"); expect(writes(h)).toHaveLength(0);
    await click(h, "停用 alice"); await click(h, "确认"); expect(writes(h).at(-1)).toEqual({ path: "/users/u%2F1/disable", options: { method: "POST", body: {} } });
    await click(h, "启用 bob"); await click(h, "确认"); expect(writes(h).at(-1).path).toBe("/users/u2/enable");
    await click(h, "撤销邀请 i/1"); expect(h.document.body.textContent).toContain("不会删除"); await click(h, "确认"); expect(writes(h).at(-1).path).toBe("/invitations/i%2F1/revoke"); h.dispose();
  });
  test("password validation, confirmation, failure clears secret and blocks automatic retry", async () => {
    const h = await harness((_p, o) => o?.method ? Promise.reject(new Error("top-secret")) : undefined); await h.page.refresh(); await click(h, "重置密码 alice");
    for (const value of ["short", "a".repeat(257)]) { h.input("reset-password", value); await click(h, "保存"); expect(writes(h)).toHaveLength(0); }
    const field = h.input("reset-password", "top-secret-new"); await click(h, "保存"); expect(h.document.body.textContent).toContain("会话失效"); await click(h, "确认"); expect(writes(h).at(-1).options.body).toEqual({ password: "top-secret-new" }); expect(field.value).toBe(""); expect(h.page.node.textContent).not.toContain("top-secret"); h.input("reset-password", "another-password"); await click(h, "保存"); expect(writes(h)).toHaveLength(1); h.dispose(); expect(field.value).toBe("");
  });
  test("one-time invitation has exact body, explicit clipboard copy and cleanup", async () => {
    const h = await harness((p, o) => p === "/invitations" && o?.method ? { code: "ONCE-ONLY", invitationId: "new" } : undefined); await h.page.refresh(); await click(h, "创建邀请码"); h.input("invitation-maxUses", "3"); h.input("invitation-expiresAt", "2099-01-02T03:04"); await click(h, "保存");
    expect(writes(h).at(-1).options.body).toEqual({ maxUses: 3, expiresAt: new Date("2099-01-02T03:04").getTime() }); const code = h.byId("invitation-code"); expect(code.value).toBe("ONCE-ONLY");
    const original = Object.getOwnPropertyDescriptor(globalThis, "navigator"); const copied: string[] = []; Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async (v: string) => { copied.push(v); } } } });
    try { await click(h, "复制邀请码"); expect(copied).toEqual(["ONCE-ONLY"]); } finally { if (original) Object.defineProperty(globalThis, "navigator", original); else Reflect.deleteProperty(globalThis, "navigator"); }
    await click(h, "关闭邀请码"); expect(code.value).toBe(""); expect(h.page.node.textContent).not.toContain("ONCE-ONLY"); h.dispose();
  });
  test("invitation validation and one-time value cleared on leaving and account change", async () => {
    const h = await harness((p, o) => p === "/invitations" && o?.method ? { code: "ONCE" } : undefined); await h.page.refresh(); await click(h, "创建邀请码"); h.input("invitation-maxUses", "1001"); await click(h, "保存"); expect(writes(h)).toHaveLength(0); h.input("invitation-maxUses", "1"); h.input("invitation-expiresAt", "2000-01-01T00:00"); await click(h, "保存"); expect(writes(h)).toHaveLength(0); h.input("invitation-expiresAt", "2099-01-01T00:00"); await click(h, "保存"); const code = h.byId("invitation-code"); expect(await h.page.beforeLeave()).toBe(true); expect(code.value).toBe(""); h.dispose();
  });
  test("dirty target switch has stay discard save and never submits secrets to next user", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "重置密码 alice"); const field = h.input("reset-password", "alice-new-password"); await click(h, "重置密码 bob"); await click(h, "继续编辑"); expect(field.value).toBe("alice-new-password"); await click(h, "重置密码 bob"); await click(h, "放弃并离开"); expect(field.value).toBe(""); expect(h.byId("reset-password").value).toBe(""); h.input("reset-password", "bob-new-password"); await click(h, "创建邀请码"); await click(h, "保存并离开"); await click(h, "确认"); expect(writes(h).at(-1).path).toBe("/users/u2/reset-password"); expect(h.byId("invitation-maxUses").value).toBe("1"); h.dispose();
  });
  test("late reset confirmation and invitation response are discarded after dispose", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "重置密码 alice"); const field = h.input("reset-password", "new-password"); await click(h, "保存"); const confirm = h.button("确认"); h.dispose(); confirm.click(); await flush(); expect(writes(h)).toHaveLength(0); expect(field.value).toBe("");
    const gate = deferred<unknown>(); const h2 = await harness((p, o) => p === "/invitations" && o?.method ? gate.promise : undefined); await h2.page.refresh(); await click(h2, "创建邀请码"); await click(h2, "保存"); expect(h2.page.isBusy()).toBe(true); h2.dispose(); gate.resolve({ code: "LATE" }); await flush(); expect(h2.document.body.textContent).not.toContain("LATE");
  });
});

test("DingTalk permission displays status and confirms granting and revoking", async () => {
  let allowed = false;
  const h = await harness((path, options) => {
    if (path === "/users") return [{ ...users[0], channelTaskPermission: { mode: "allowlist", enabled: allowed } }];
    if (path.endsWith("/channel-task-permission") && options?.method) { allowed = options.body.enabled; return { enabled: allowed }; }
  });
  await h.page.refresh();
  expect(h.page.node.textContent).toContain("未开通");
  await click(h, "开通任务 alice");
  expect(writes(h)).toHaveLength(0);
  await click(h, "确认");
  expect(writes(h).at(-1)).toEqual({ path: "/users/u%2F1/channel-task-permission", options: { method: "POST", body: { enabled: true } } });
  expect(h.page.node.textContent).toContain("已开通");
  await click(h, "撤销任务 alice");
  await click(h, "确认");
  expect(writes(h).at(-1).options.body).toEqual({ enabled: false });
  expect(h.page.node.textContent).toContain("未开通");
  h.dispose();
});
