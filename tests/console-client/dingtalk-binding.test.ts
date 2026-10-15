import { describe, expect, test } from "bun:test";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";
import { responseError } from "../../src/admin/console/client/core/errors.ts";

const root = "/api/auth/v1/dingtalk";
const code = "vlb_" + "a".repeat(22), command = "绑定 " + code;
const identity = { clientId: "app:one", corpId: "corp:one", subjectKind: "staff", subjectId: "staff:one", displayName: "测试本人" };
const challenge = (status = "waiting", expiresAt = new Date(Date.now() + 600_000).toISOString()) => ({ challengeId: "challenge:one", createdAt: new Date().toISOString(), expiresAt, status, identity: status === "observed" ? { ...identity } : null, bindingId: null });
const binding = () => ({ bindingId: "binding:one", identity: { ...identity }, createdAt: new Date().toISOString() });
const issue = () => ({ challenge: challenge(), code, command });
const writes = (h: any) => h.calls.filter((call: any) => call.options?.method && call.options.method !== "GET");
const reads = (h: any) => h.calls.filter((call: any) => call.path === root && !call.options?.method);
async function click(h: any, label: string) { h.button(label).click(); await flush(); }
async function harness(extra?: (path: string, options: any) => unknown, operator = false) {
  return featureHarness("./features/personal-account/index.ts", "createPersonalAccountPage", async (path, options) => {
    const result = extra?.(path, options); if (result !== undefined) return result;
    if (path === "/integrations") return { qcaEndpoint: "https://qca.test", qcaTokenConfigured: true };
    if (path === root) return { challenge: null, bindings: [] };
    if (path === root + "/challenges") return issue();
    if (path.endsWith("/confirm")) return { binding: binding() };
    return {};
  }, operator);
}
/** The page shows one summary row; the binding controls live in the secondary panel it opens. */
async function openPanel(h: any) {
  const entry = h.byId("dingtalk-binding").querySelectorAll("button").find((b: any) => b.textContent === "绑定" || b.textContent === "管理");
  entry.click(); await flush();
}
async function open(extra?: (path: string, options: any) => unknown) {
  const h = await harness(extra); await h.page.refresh(); await flush();
  await openPanel(h);
  expect(h.page.node.textContent).toContain("钉钉身份绑定"); return h;
}

// These are real My account page interactions: only HTTP is replaced by fixtures.
describe("个人钉钉身份绑定", () => {
  test("issue, observe, explicitly confirm and unbind follow the exact protocol", async () => {
    let observed = false;
    const h = await open(path => path === root ? { challenge: observed ? challenge("observed") : null, bindings: [] } : undefined);
    expect(h.page.node.dataset.design).toBe("v2"); expect(h.page.node.textContent).toContain("尚未绑定");
    expect(h.byId("dingtalk-binding").querySelector(".summary-row")).not.toBeNull();
    expect(h.byId("dingtalk-binding").querySelector(".panel-dialog")!.open).toBe(true);
    expect(h.byId("integrations-qcaToken").value).toBe("");
    const nodes = h.page.node.querySelectorAll("*");
    expect(nodes.indexOf(h.byId("dingtalk-binding"))).toBeLessThan(nodes.indexOf(h.byId("integrations")));
    h.input("integrations-qcaToken", "unsaved-api-key");
    await click(h, "生成绑定码");
    expect(writes(h)).toEqual([{ path: root + "/challenges", options: { method: "POST", body: {} } }]);
    expect(h.page.node.textContent.split(command)).toHaveLength(2); expect(h.page.node.textContent).toContain("私聊");
    expect(h.page.node.textContent).toContain("截止时间"); expect(h.page.node.textContent).toContain("10 分钟");
    expect(() => h.button("确认绑定")).toThrow();
    observed = true; await click(h, "重新读取绑定状态");
    expect(h.page.node.textContent).not.toContain(code);
    for (const value of Object.values(identity)) expect(h.page.node.textContent).toContain(value);
    expect(h.page.node.textContent).toContain("待本人确认"); expect(writes(h)).toHaveLength(1);
    await click(h, "确认绑定");
    const question = h.document.body.querySelector(".confirm-dialog")!.textContent;
    for (const value of Object.values(identity)) expect(question).toContain(value);
    expect(question).toContain("仅建立身份关联"); expect(question).toContain("a1/DWS"); expect(question).toContain("Agent");
    expect(writes(h)).toHaveLength(1); await click(h, "确认");
    expect(writes(h)[1]).toEqual({ path: root + "/challenges/challenge%3Aone/confirm", options: { method: "POST", body: {} } });
    expect(h.page.node.textContent).toContain("已绑定的钉钉身份");
    expect(h.byId("integrations-qcaToken").value).toBe("unsaved-api-key"); expect(h.page.isDirty()).toBe(true);
    await click(h, "解绑"); const impact = h.document.body.querySelector(".confirm-dialog")!.textContent;
    expect(impact).toContain("删除身份映射"); expect(impact).toContain("不会登出 a1/DWS");
    expect(writes(h)).toHaveLength(2); await click(h, "确认");
    expect(writes(h)[2]).toEqual({ path: root + "/bindings/binding%3Aone", options: { method: "DELETE" } });
    expect(h.page.node.textContent).toContain("尚未绑定"); expect(h.notices).toEqual([]); expect(h.navigations).toEqual([]);
    h.dispose();
  });

  test("a binding ownership conflict displays the safe original-account recovery guidance", async () => {
    const h = await open(path => {
      if (path === root) return { challenge: challenge("observed"), bindings: [] };
      if (path.endsWith("/confirm")) throw responseError(409, { code: "BINDING_CONFLICT", message: "vlb_private owner-secret" });
      return undefined;
    });
    await click(h, "确认绑定"); await click(h, "确认");
    expect(h.page.node.textContent).toContain("原账号中解绑");
    expect(h.page.node.textContent).not.toContain("vlb_private");
    expect(h.page.node.textContent).not.toContain("owner-secret");
    expect(writes(h)).toHaveLength(1);
    expect(h.page.node.textContent).not.toContain("身份关联已确认");
    h.dispose();
  });

  test("unbinding cancels a newer observed challenge for that same identity in the displayed state", async () => {
    const h = await open(path => path === root ? { challenge: challenge("observed"), bindings: [binding()] } : undefined);
    await click(h, "解绑"); await click(h, "确认");
    expect(writes(h)).toHaveLength(1);
    expect(h.page.node.textContent).toContain("本次绑定已取消");
    expect(h.page.node.textContent).not.toContain("待本人确认");
    expect(() => h.button("确认绑定")).toThrow();
    h.dispose();
  });

  test("GET never restores a command and refresh scrubs detached command nodes", async () => {
    const h = await open(path => path === root ? { challenge: challenge(), bindings: [], code, command, unexpected: "UNKNOWN_SECRET" } : undefined);
    expect(h.page.node.textContent).not.toContain(code); await click(h, "生成绑定码");
    const displayed = h.page.node.querySelector("pre")!; expect(displayed.textContent).toBe(command);
    await click(h, "重新读取绑定状态");
    expect(displayed.textContent).toBe(""); expect(h.page.node.textContent).not.toContain(code);
    expect(h.page.node.textContent).not.toContain("UNKNOWN_SECRET"); expect(h.notices).toEqual([]);
    expect(h.window.location.search).toBe(""); expect(h.window.location.hash).toBe("");
    expect(JSON.stringify(h.calls)).not.toContain(code); h.dispose();
  });

  test("issuing another challenge never calls an already-bound account unbound", async () => {
    const h = await open(path => path === root ? { challenge: null, bindings: [binding()] } : undefined);
    await click(h, "生成绑定码");
    expect(h.page.node.textContent).toContain("已绑定的钉钉身份"); expect(h.page.node.textContent).not.toContain("尚未绑定");
    expect(h.page.node.textContent).toContain("收到“绑定成功”即完成认证"); h.dispose();
  });

  test("cancelling a waiting challenge clears the one-time command without binding", async () => {
    const h = await open(); await click(h, "生成绑定码"); const displayed = h.page.node.querySelector("pre")!;
    await click(h, "取消本次绑定");
    expect(writes(h)[1]).toEqual({ path: root + "/challenges/challenge%3Aone/cancel", options: { method: "POST", body: {} } });
    expect(h.page.node.textContent).not.toContain(code); expect(displayed.textContent).toBe("");
    expect(h.page.node.textContent).toContain("已取消"); expect(() => h.button("确认绑定")).toThrow(); h.dispose();
  });

  for (const state of ["waiting", "expired", "cancelled", "confirmed"]) test(`${state} challenge cannot confirm`, async () => {
    const h = await open(path => path === root ? { challenge: challenge(state), bindings: [] } : undefined);
    expect(() => h.button("确认绑定")).toThrow(); expect(writes(h)).toEqual([]); h.dispose();
  });

  test("expiry is checked both when rendering and after the confirmation dialog", async () => {
    const now = Date.now, started = now(); let clock = started; Date.now = () => clock;
    try {
      const h = await open(path => path === root ? { challenge: challenge("observed", new Date(started + 10_000).toISOString()), bindings: [] } : undefined);
      await click(h, "确认绑定"); clock += 11_000; await click(h, "确认");
      expect(writes(h)).toEqual([]); expect(h.page.node.textContent).toContain("已过期");
      await click(h, "重新读取绑定状态"); expect(() => h.button("确认绑定")).toThrow(); h.dispose();
    } finally { Date.now = now; }
  });

  test("cancelling confirm and unbind dialogs never writes", async () => {
    const h = await open(path => path === root ? { challenge: challenge("observed"), bindings: [binding()] } : undefined);
    await click(h, "确认绑定"); await click(h, "取消");
    await click(h, "解绑"); await click(h, "取消"); expect(writes(h)).toEqual([]); h.dispose();
  });

  for (const next of ["leave-and-return", "leave", "dispose", "account", "operator", "refresh"]) test(`command and old controls are invalidated on ${next}`, async () => {
    const h = await open(); await click(h, "生成绑定码");
    const displayed = h.page.node.querySelector("pre")!, stale = [h.button("生成绑定码"), h.button("重新读取绑定状态"), h.button("取消本次绑定")];
    if (next === "leave-and-return") { expect(await h.page.beforeLeave()).toBe(true); await h.page.refresh(); await flush(); }
    if (next === "leave") expect(await h.page.beforeLeave()).toBe(true);
    if (next === "dispose") h.dispose();
    if (next === "account") h.context.session.user.userId = "other";
    if (next === "operator") h.context.session.operator = true;
    if (next === "refresh") await click(h, "重新读取");
    const count = h.calls.length;
    for (const control of stale) control.dispatch("click"); await flush();
    expect(h.calls).toHaveLength(count); expect(displayed.textContent).toBe(""); expect(h.page.node.textContent).not.toContain(code);
    h.dispose();
  });

  test("refresh replaces reviewed identity and invalidates old confirm and unbind buttons", async () => {
    let replaced = false;
    const h = await open(path => path === root ? { challenge: challenge(replaced ? "waiting" : "observed"), bindings: replaced ? [] : [binding()] } : undefined);
    const confirm = h.button("确认绑定"), unbind = h.button("解绑"); replaced = true;
    await click(h, "重新读取绑定状态"); confirm.dispatch("click"); unbind.dispatch("click"); await flush();
    expect(writes(h)).toEqual([]); expect(h.document.body.querySelector(".confirm-dialog")).toBeNull(); h.dispose();
  });

  for (const action of ["issue", "refresh", "confirm"]) for (const invalidate of ["account", "dispose"]) test(`late ${action} response cannot cross ${invalidate}`, async () => {
    const gate = deferred<unknown>(); let hold = false;
    const h = await open(path => {
      if (hold && (action === "issue" && path.endsWith("/challenges") || action === "refresh" && path === root || action === "confirm" && path.endsWith("/confirm"))) return gate.promise;
      if (path === root) return { challenge: challenge("observed"), bindings: [] };
      return undefined;
    });
    hold = true;
    await click(h, action === "issue" ? "生成绑定码" : action === "refresh" ? "重新读取绑定状态" : "确认绑定");
    if (action === "confirm") await click(h, "确认");
    expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false);
    const count = h.calls.length; await click(h, "重新读取"); expect(h.calls).toHaveLength(count);
    if (invalidate === "account") h.context.session.user.userId = "other"; else h.dispose();
    gate.resolve(action === "issue" ? issue() : action === "refresh" ? { challenge: challenge("observed"), bindings: [] } : { binding: binding() }); await flush();
    expect(h.page.node.textContent).toBe(""); expect(h.calls).toHaveLength(count); expect(h.notices).toEqual([]); h.dispose();
  });

  for (const action of ["confirm", "unbind"]) test(`account switch while ${action} dialog is open prevents its write`, async () => {
    const h = await open(path => path === root ? { challenge: challenge("observed"), bindings: [binding()] } : undefined);
    await click(h, action === "confirm" ? "确认绑定" : "解绑");
    h.context.session.user.userId = "other"; await click(h, "确认");
    expect(writes(h)).toEqual([]); expect(h.page.node.textContent).toBe(""); h.dispose();
  });

  test("writes are non-reentrant and pending confirmation is not success", async () => {
    const gate = deferred<unknown>(); const h = await open(path => path.endsWith("/confirm") ? gate.promise : path === root ? { challenge: challenge("observed"), bindings: [] } : undefined);
    const confirm = h.button("确认绑定"); confirm.dispatch("click"); confirm.dispatch("click"); await flush();
    await click(h, "确认"); confirm.dispatch("click"); await flush();
    expect(writes(h)).toHaveLength(1); expect(h.page.node.textContent).not.toContain("已绑定的钉钉身份");
    expect(await h.page.beforeLeave()).toBe(false); gate.resolve({ binding: binding() }); await flush();
    expect(h.page.node.textContent).toContain("已绑定的钉钉身份"); h.dispose();
  });

  for (const action of ["issue", "refresh", "confirm", "cancel", "unbind"] as const) test(`${action} failure is not success and never automatically retried`, async () => {
    let fail = false;
    const h = await open(path => {
      if (fail) return Promise.reject(new Error("PRIVATE_ERROR " + code + " <script>bad</script>"));
      if (path === root) return { challenge: challenge("observed"), bindings: action === "unbind" ? [binding()] : [] };
      return undefined;
    });
    if (["issue", "refresh", "cancel"].includes(action)) await click(h, "生成绑定码");
    const displayed = h.page.node.querySelector("pre"); fail = true;
    await click(h, { issue: "生成绑定码", refresh: "重新读取绑定状态", confirm: "确认绑定", cancel: "取消本次绑定", unbind: "解绑" }[action]);
    if (action === "confirm" || action === "unbind") await click(h, "确认");
    const count = h.calls.length; await flush(); expect(h.calls).toHaveLength(count);
    expect(h.page.node.textContent).toContain(action === "refresh" ? "读取失败" : "结果未确认");
    expect(h.page.node.textContent).toContain("重新读取绑定状态"); expect(h.page.node.textContent).not.toContain("PRIVATE_ERROR");
    expect(h.page.node.textContent).not.toContain(code); if (displayed) expect(displayed.textContent).toBe("");
    expect(h.page.node.textContent).not.toContain("已绑定的钉钉身份"); expect(h.page.node.textContent).not.toContain("解绑完成");
    h.button("生成绑定码").dispatch("click"); await flush(); expect(h.calls).toHaveLength(count);
    fail = false; await click(h, "重新读取绑定状态"); expect(reads(h).length).toBeGreaterThan(1); h.dispose();
  });

  test("read failure is distinct from an unbound account and recovery preserves API-key drafts", async () => {
    let fail = true;
    const h = await open(path => path === root && fail ? Promise.reject(new Error("private")) : undefined);
    expect(h.page.node.textContent).toContain("读取失败"); expect(h.page.node.textContent).not.toContain("尚未绑定");
    h.input("integrations-qcaToken", "draft"); fail = false; await click(h, "重新读取绑定状态");
    expect(h.page.node.textContent).toContain("尚未绑定"); expect(h.byId("integrations-qcaToken").value).toBe("draft");
    const pending = h.page.beforeLeave(); await flush(); await click(h, "继续编辑"); expect(await pending).toBe(false);
    expect(h.byId("integrations-qcaToken").value).toBe("draft"); h.dispose();
  });

  test("save-and-leave preserves the API-key form completion even with a pending binding reread", async () => {
    const gate = deferred<unknown>(); let saved = false;
    const h = await open((path, options) => {
      if (path === "/integrations" && options?.method) { saved = true; return {}; }
      if (path === root && saved) return gate.promise;
      return undefined;
    });
    h.input("integrations-qcaToken", "new-key"); const leave = h.page.beforeLeave(); await flush();
    await click(h, "保存并离开"); await click(h, "确认");
    expect(writes(h)).toEqual([{ path: "/integrations", options: { method: "PATCH", body: { qcaEndpoint: "https://qca.test", qcaToken: "new-key" } } }]);
    expect(await leave).toBe(true); h.dispose();
    gate.resolve({ challenge: challenge("observed"), bindings: [] }); await flush();
    expect(h.page.node.textContent).not.toContain("钉钉身份绑定"); expect(h.page.node.textContent).not.toContain(identity.displayName);
  });

  test("dirty beforeLeave blocks old binding controls while the leave decision is pending", async () => {
    const h = await open(); h.input("integrations-qcaToken", "draft");
    const generate = h.button("生成绑定码"), pending = h.page.beforeLeave(); await flush();
    expect(h.page.isBusy()).toBe(true);
    generate.dispatch("click"); await flush(); expect(writes(h)).toEqual([]);
    await click(h, "继续编辑"); expect(await pending).toBe(false); expect(h.page.isBusy()).toBe(false);
    h.dispose();
  });

  test("API-key save cannot overlap a binding write and retains its unsaved secret", async () => {
    const gate = deferred<unknown>();
    const h = await open(path => path.endsWith("/challenges") ? gate.promise : undefined);
    h.input("integrations-qcaToken", "draft"); await click(h, "生成绑定码"); await click(h, "保存");
    expect(writes(h)).toHaveLength(1); expect(h.byId("integrations-qcaToken").value).toBe("draft");
    expect(h.document.body.querySelector(".confirm-dialog")).toBeNull(); gate.resolve(issue()); await flush(); h.dispose();
  });

  test("binding actions cannot overlap an integration save or its confirmation and old commands are scrubbed", async () => {
    const gate = deferred<unknown>();
    const h = await open((path, options) => path === "/integrations" && options?.method ? gate.promise : undefined);
    await click(h, "生成绑定码"); const displayed = h.page.node.querySelector("pre")!, generate = h.button("生成绑定码");
    h.input("integrations-qcaToken", "new-key"); await click(h, "保存");
    expect(displayed.textContent).toBe(""); generate.dispatch("click"); await flush(); expect(writes(h)).toHaveLength(1);
    await click(h, "确认"); generate.dispatch("click"); await flush(); expect(writes(h)).toHaveLength(2);
    expect(await h.page.beforeLeave()).toBe(false); gate.resolve({}); await flush(); expect(writes(h)).toHaveLength(2); h.dispose();
  });

  test("unknown payloads cannot imply successful binding or show arbitrary fields", async () => {
    for (const result of [{}, { binding: { ...binding(), identity: { ...identity, subjectId: "other" } } }, { binding: { ...binding(), identity: { ...identity, subjectKind: "unknown" } } }]) {
      const h = await open(path => path === root ? { challenge: challenge("observed"), bindings: [] } : path.endsWith("/confirm") ? { ...result, secret: code } : undefined);
      await click(h, "确认绑定"); await click(h, "确认");
      expect(h.page.node.textContent).toContain("结果未确认"); expect(h.page.node.textContent).not.toContain("已绑定的钉钉身份");
      expect(h.page.node.textContent).not.toContain(code); h.dispose();
    }
  });

  test("invalid issue response never displays its alleged command", async () => {
    for (const result of [{ ...issue(), code: "invalid" }, { ...issue(), command: "PRIVATE_COMMAND" }, { ...issue(), challenge: challenge("expired") }]) {
      const h = await open(path => path.endsWith("/challenges") ? result : undefined); await click(h, "生成绑定码");
      expect(h.page.node.textContent).toContain("结果未确认"); expect(h.page.node.textContent).not.toContain(code);
      expect(h.page.node.textContent).not.toContain("PRIVATE_COMMAND"); h.dispose();
    }
  });

  test("known identity text is literal, open IDs are labelled and unknown fields are ignored", async () => {
    const person = { ...identity, subjectKind: "open", subjectId: "open:one", displayName: "<img src=x onerror=bad()>" };
    const h = await open(path => path === root ? { challenge: { ...challenge("observed"), identity: person }, bindings: [], secret: code } : undefined);
    expect(h.page.node.textContent).toContain(person.displayName); expect(h.page.node.textContent).toContain("open");
    expect(h.page.node.textContent).not.toContain(code); expect(h.page.node.querySelector("img")).toBeNull(); h.dispose();
  });

  test("missing organization remains explicitly app-scoped rather than inferred from a name", async () => {
    const person = { ...identity, corpId: "" };
    const h = await open(path => path === root ? { challenge: { ...challenge("observed"), identity: person }, bindings: [] } : path.endsWith("/confirm") ? { binding: { ...binding(), identity: person } } : undefined);
    expect(h.page.node.textContent).toContain("未提供组织（按应用区分）"); expect(h.page.node.textContent).toContain(person.clientId);
    await click(h, "确认绑定"); expect(h.document.body.querySelector(".confirm-dialog")!.textContent).toContain("未提供组织（按应用区分）");
    await click(h, "确认"); expect(writes(h)).toHaveLength(1); expect(h.page.node.textContent).toContain("已绑定的钉钉身份"); h.dispose();
  });

  test("operator has neither personal binding controls nor personal binding requests", async () => {
    const h = await harness(undefined, true); await h.page.refresh();
    expect(() => h.button("个人集成")).toThrow(); expect(h.page.node.textContent).not.toContain("钉钉");
    expect(h.calls.some(call => call.path.startsWith(root))).toBe(false); h.dispose();
  });
});

describe("钉钉身份：一行摘要 + 二级面板", () => {
  test("the page shows one compact row; the panel opens on demand and closing it scrubs the one-time command", async () => {
    const h = await harness(path => path === root ? { challenge: null, bindings: [binding()] } : undefined);
    await h.page.refresh(); await flush();
    const section = h.byId("dingtalk-binding");
    expect(section.querySelector(".panel-dialog")).toBeNull();
    const row = section.querySelector(".summary-row")!;
    expect(row.textContent).toContain("钉钉身份"); expect(row.textContent).toContain("已绑定"); expect(row.textContent).toContain("测试本人");
    expect(row.textContent).toContain("不授权 a1/DWS"); expect(row.textContent).toContain("不开启 Agent 执行权限");
    // The one-time command warning and the steps are not on the page until the panel is opened.
    expect(h.page.node.textContent).not.toContain("请勿发到群聊");
    await click(h, "管理");
    const panel = section.querySelector(".panel-dialog")!;
    expect(panel.open).toBe(true);
    expect(panel.textContent).toContain("已绑定的钉钉身份"); expect(panel.textContent).toContain("staff:one");
    expect(panel.querySelector(".binding-help")!.textContent).toContain("请勿发到群聊");
    await click(h, "生成绑定码");
    expect(panel.textContent).toContain(command);
    expect(section.querySelector(".summary-row")!.textContent).toContain("等待私聊指令");
    await click(h, "关闭");
    expect(section.querySelector(".panel-dialog")).toBeNull();
    expect(h.page.node.textContent).not.toContain(code);
    // Reopening never shows the command again.
    await click(h, "管理");
    expect(h.page.node.textContent).not.toContain(code);
    h.dispose();
  });
  test("an unbound account offers 绑定 and the row says so without opening anything", async () => {
    const h = await harness(); await h.page.refresh(); await flush();
    const row = h.byId("dingtalk-binding").querySelector(".summary-row")!;
    expect(row.textContent).toContain("未绑定");
    expect(h.byId("dingtalk-binding").querySelectorAll("button").map((b: any) => b.textContent)).toEqual(["绑定"]);
    h.dispose();
  });
});
