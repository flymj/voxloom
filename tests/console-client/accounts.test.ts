import { describe, test, expect } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";
const users = [{ userId: "u/1", username: "alice", displayName: "甲", enabled: true }, { userId: "u2", username: "bob", enabled: false }];
async function harness(extra?: (p: string, o: any) => unknown, operator = true) { return featureHarness("./features/accounts/index.ts", "createAccountsPage", async (p, o) => { const result = extra?.(p, o); if (result !== undefined) return result; if (p === "/users") return users; return {}; }, operator); }
async function click(h: any, text: string) { h.button(text).click(); await flush(); }
const writes = (h: any) => h.calls.filter((c: any) => c.options?.method);
describe("正式帐号管理", () => {
  test("failed post-save read does not resend reset on save-and-leave", async () => {
    let reads = 0; const h = await harness((p) => p === "/users" && ++reads > 1 ? Promise.reject(new Error("private")) : undefined); await h.page.refresh(); await click(h, "重置密码 alice"); h.input("reset-password", "new-password"); await click(h, "保存"); await click(h, "确认"); expect(writes(h)).toHaveLength(1); expect(h.page.node.textContent).toContain("读取失败"); expect(await h.page.beforeLeave()).toBe(true); expect(writes(h)).toHaveLength(1); h.dispose();
  });
  test("nonoperator direct entry is denied without any request; operator constructor is lazy", async () => { for (const operator of [false, true]) { const h = await harness(undefined, operator); expect(h.calls).toHaveLength(0); await h.page.refresh(); expect(h.calls.length).toBe(operator ? 1 : 0); if (!operator) expect(h.page.node.textContent).toContain("仅平台操作者"); h.dispose(); } });
  test("enable/disable explicitly confirm impact and encode IDs", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "停用 alice"); expect(h.document.body.textContent).toContain("会话失效"); await click(h, "取消"); expect(writes(h)).toHaveLength(0);
    await click(h, "停用 alice"); await click(h, "确认"); expect(writes(h).at(-1)).toEqual({ path: "/users/u%2F1/disable", options: { method: "POST", body: {} } });
    await click(h, "启用 bob"); await click(h, "确认"); expect(writes(h).at(-1).path).toBe("/users/u2/enable");
    h.dispose();
  });
  test("password validation, confirmation, failure clears secret and blocks automatic retry", async () => {
    const h = await harness((_p, o) => o?.method ? Promise.reject(new Error("top-secret")) : undefined); await h.page.refresh(); await click(h, "重置密码 alice");
    for (const value of ["short", "a".repeat(257)]) { h.input("reset-password", value); await click(h, "保存"); expect(writes(h)).toHaveLength(0); }
    const field = h.input("reset-password", "top-secret-new"); await click(h, "保存"); expect(h.document.body.textContent).toContain("会话失效"); await click(h, "确认"); expect(writes(h).at(-1).options.body).toEqual({ password: "top-secret-new" }); expect(field.value).toBe(""); expect(h.page.node.textContent).not.toContain("top-secret"); h.input("reset-password", "another-password"); await click(h, "保存"); expect(writes(h)).toHaveLength(1); h.dispose(); expect(field.value).toBe("");
  });
  test("dirty target switch has stay discard save and never submits secrets to next user", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "重置密码 alice"); const field = h.input("reset-password", "alice-new-password"); await click(h, "重置密码 bob"); await click(h, "继续编辑"); expect(field.value).toBe("alice-new-password"); await click(h, "重置密码 bob"); await click(h, "放弃并离开"); expect(field.value).toBe(""); expect(h.byId("reset-password").value).toBe(""); h.input("reset-password", "bob-new-password"); await click(h, "重置密码 alice"); await click(h, "保存并离开"); await click(h, "确认"); expect(writes(h).at(-1).path).toBe("/users/u2/reset-password"); expect(h.byId("reset-password").value).toBe(""); h.dispose();
  });
  test("late reset confirmation is discarded after dispose", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "重置密码 alice"); const field = h.input("reset-password", "new-password"); await click(h, "保存"); const confirm = h.button("确认"); h.dispose(); confirm.click(); await flush(); expect(writes(h)).toHaveLength(0); expect(field.value).toBe("");
  });
});

test("DingTalk permission displays status and confirms granting and revoking", async () => {
  let allowed = false;
  const h = await harness((path, options) => {
    if (path === "/users") return [{ ...users[0], channelTaskPermission: { enabled: allowed } }];
    if (path.endsWith("/channel-task-permission") && options?.method) { allowed = options.body.enabled; return { enabled: allowed }; }
  });
  await h.page.refresh();
  expect(h.page.node.textContent).toContain("未开通");
  expect(h.button("开通任务 alice").textContent).toBe("开通");
  expect(h.button("有效 Agent alice").textContent).toBe("有效 Agent");
  expect(h.button("重置密码 alice").textContent).toBe("重置密码");
  expect(h.button("停用 alice").textContent).toBe("停用");
  expect(h.page.node.textContent.match(/alice/g)).toHaveLength(1);
  await click(h, "开通任务 alice");
  expect(writes(h)).toHaveLength(0);
  await click(h, "确认");
  expect(writes(h).at(-1)).toEqual({ path: "/users/u%2F1/channel-task-permission", options: { method: "POST", body: { enabled: true } } });
  expect(h.page.node.textContent).toContain("已开通");
  expect(h.button("撤销任务 alice").textContent).toBe("撤销");
  await click(h, "撤销任务 alice");
  await click(h, "确认");
  expect(writes(h).at(-1).options.body).toEqual({ enabled: false });
  expect(h.page.node.textContent).toContain("未开通");
  h.dispose();
});

describe("R2 帐号来源", () => {
  test("the operator list shows how each account was created", async () => {
    const h = await harness(p => p === "/users" ? [{ ...users[0], origin: "dingtalk" }, { ...users[1], origin: "console" }, { userId: "u3", username: "old", enabled: true }] : undefined);
    await h.page.refresh();
    const text = h.page.node.textContent;
    expect(text).toContain("来源"); expect(text.match(/钉钉自动创建/gu)).toHaveLength(1); expect(text.match(/控制台注册/gu)).toHaveLength(2);
    h.dispose();
  });
});
