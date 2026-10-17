import { describe, expect, test } from "bun:test";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";
import { responseError } from "../../src/admin/console/client/core/errors.ts";

const root = "/api/auth/v1/dingtalk";
const identity = { clientId: "app:one", corpId: "corp:one", subjectKind: "staff", subjectId: "staff:one", displayName: "测试本人" };
const binding = (kind: string, id = "binding:" + kind) => ({ bindingId: id, identity: { ...identity, displayName: "测试本人-" + kind }, createdAt: new Date().toISOString(), kind });
const status = (bindings: unknown[], extra: Record<string, unknown> = {}) => ({ bindings, robots: [], accountOrigin: "console", hasPassword: true, ...extra });
const writes = (h: any) => h.calls.filter((call: any) => call.options?.method && call.options.method !== "GET");
const reads = (h: any) => h.calls.filter((call: any) => call.path === root && !call.options?.method);
async function click(h: any, label: string) { h.button(label).click(); await flush(); }
const INSTRUCTION = "在钉钉里私聊机器人，发送「关联已有帐号」，按链接用这个帐号的密码登录一次即可关联。";
async function open(extra?: (path: string, options: any) => unknown, operator = false) {
  const h = await featureHarness("./features/personal-account/index.ts", "createPersonalAccountPage", async (path, options) => {
    const result = extra?.(path, options); if (result !== undefined) return result;
    if (path === root) return status([]);
    return {};
  }, operator);
  await h.page.refresh(); await flush(); return h;
}
const section = (h: any) => h.byId("dingtalk-identities");

// These are real My account page interactions: only HTTP is replaced by fixtures.
describe("我的账号 → 钉钉身份", () => {
  test("an account with no identity shows the link instruction and the robot names, with no binding controls", async () => {
    const h = await open(path => path === root ? status([], { robots: ["VoxLoom 机器人", "备用机器人"] }) : undefined);
    expect(section(h).textContent).toContain("钉钉身份");
    expect(section(h).textContent).toContain(INSTRUCTION);
    expect(section(h).textContent).toContain("机器人：VoxLoom 机器人、备用机器人");
    expect(section(h).querySelectorAll("button")).toHaveLength(0);
    for (const gone of ["生成绑定码", "确认绑定", "重新读取绑定状态", "取消本次绑定"]) expect(() => h.button(gone)).toThrow();
    expect(h.page.node.textContent).not.toContain("绑定码");
    h.dispose();
  });

  test("without robot names the instruction stands alone", async () => {
    const h = await open();
    expect(section(h).textContent).toContain(INSTRUCTION); expect(section(h).textContent).not.toContain("机器人：");
    h.dispose();
  });

  test("rows show name, corp, connection and 自动 / 已关联; 解除 only for linked and legacy rows", async () => {
    const h = await open(path => path === root ? status([binding("auto"), binding("linked"), binding("legacy")]) : undefined);
    const text = section(h).textContent as string;
    expect(text).toContain("测试本人-auto · 自动"); expect(text).toContain("测试本人-linked · 已关联"); expect(text).toContain("测试本人-legacy · 已关联");
    expect(text).toContain("企业：corp:one"); expect(text).toContain("连接：app:one");
    expect(text).not.toContain(INSTRUCTION);
    expect(section(h).querySelectorAll("button").map((b: any) => b.textContent)).toEqual(["解除", "解除"]);
    expect(section(h).querySelectorAll("li")[0].querySelectorAll("button")).toHaveLength(0);
    h.dispose();
  });

  test("解除 asks first, deletes the binding and drops the row", async () => {
    let bound = true;
    const h = await open(path => path === root ? status(bound ? [binding("linked")] : []) : undefined);
    await click(h, "解除");
    expect(h.document.body.querySelector(".confirm-dialog")!.textContent).toContain("解除钉钉身份");
    expect(writes(h)).toEqual([]);
    bound = false; await click(h, "确认");
    expect(writes(h)).toEqual([{ path: root + "/bindings/binding%3Alinked", options: { method: "DELETE" } }]);
    expect(section(h).textContent).toContain("已解除"); expect(section(h).textContent).toContain(INSTRUCTION);
    h.dispose();
  });

  test("cancelling the dialog never writes", async () => {
    const h = await open(path => path === root ? status([binding("legacy")]) : undefined);
    await click(h, "解除"); await click(h, "取消");
    expect(writes(h)).toEqual([]); expect(section(h).textContent).toContain("测试本人-legacy");
    h.dispose();
  });

  test("the last-identity refusal shows its fixed text and keeps the row", async () => {
    const h = await open(path => {
      if (path === root) return status([binding("legacy")]);
      if (path.includes("/bindings/")) throw responseError(409, { code: "last_identity", message: "server private text" });
      return undefined;
    });
    await click(h, "解除"); await click(h, "确认");
    expect(section(h).textContent).toContain("钉钉自动创建的帐号不能解除最后一个钉钉身份；如需停用请联系管理员。");
    expect(section(h).textContent).not.toContain("server private text");
    expect(section(h).textContent).toContain("测试本人-legacy");
    h.dispose();
  });

  test("an unknown failure is unconfirmed, never retried, and shows no error body", async () => {
    let fail = false;
    const h = await open(path => {
      if (fail) return Promise.reject(new Error("PRIVATE_ERROR <script>bad</script>"));
      if (path === root) return status([binding("linked")]);
      return undefined;
    });
    fail = true; await click(h, "解除"); await click(h, "确认");
    const count = h.calls.length; await flush(); expect(h.calls).toHaveLength(count);
    expect(section(h).textContent).toContain("结果未确认"); expect(section(h).textContent).not.toContain("PRIVATE_ERROR");
    expect(section(h).textContent).toContain("测试本人-linked");
    h.dispose();
  });

  test("a read failure is distinct from having no identity, and a refresh recovers", async () => {
    let fail = true;
    const h = await open(path => path === root && fail ? Promise.reject(new Error("private")) : undefined);
    expect(section(h).textContent).toContain("读取失败"); expect(section(h).textContent).not.toContain(INSTRUCTION);
    fail = false; await h.page.refresh(); await flush();
    expect(section(h).textContent).toContain(INSTRUCTION); expect(await h.page.beforeLeave()).toBe(true); h.dispose();
  });

  test("the status feeds the account-origin line and ignores unknown fields", async () => {
    const h = await open(path => path === root ? status([binding("auto")], { accountOrigin: "dingtalk", hasPassword: false, unexpected: "UNKNOWN_SECRET" }) : undefined);
    expect(h.page.node.textContent).toContain("钉钉自动创建"); expect(h.page.node.textContent).not.toContain("UNKNOWN_SECRET");
    h.dispose();
  });

  test("identity text is literal and a malformed binding list is refused", async () => {
    const person = { ...binding("legacy"), identity: { ...identity, displayName: "<img src=x onerror=bad()>" } };
    let h = await open(path => path === root ? status([person]) : undefined);
    expect(section(h).textContent).toContain("<img src=x onerror=bad()>"); expect(section(h).querySelector("img")).toBeNull(); h.dispose();
    h = await open(path => path === root ? status([binding("legacy"), binding("legacy")]) : undefined);
    expect(section(h).textContent).toContain("读取失败"); h.dispose();
  });

  test("writes are non-reentrant and pending removal is not success", async () => {
    const gate = deferred<unknown>();
    const h = await open(path => path.includes("/bindings/") ? gate.promise : path === root ? status([binding("linked")]) : undefined);
    await click(h, "解除"); await click(h, "确认");
    expect(writes(h)).toHaveLength(1); expect(section(h).textContent).toContain("测试本人-linked");
    expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false);
    gate.resolve({}); await flush(); expect(section(h).textContent).not.toContain("测试本人-linked"); h.dispose();
  });

  for (const invalidate of ["account", "dispose", "operator"]) test(`a late response cannot cross ${invalidate}`, async () => {
    const gate = deferred<unknown>(); let hold = false;
    const h = await open(path => hold && path === root ? gate.promise : path === root ? status([]) : undefined);
    hold = true; h.page.refresh();
    await flush();
    if (invalidate === "account") h.context.session.user.userId = "other"; else if (invalidate === "operator") h.context.session.operator = true; else h.dispose();
    gate.resolve(status([binding("linked")])); await flush();
    expect(h.page.node.textContent).not.toContain("测试本人-linked"); h.dispose();
  });

  test("the account switch while the dialog is open prevents the write", async () => {
    const h = await open(path => path === root ? status([binding("linked")]) : undefined);
    await click(h, "解除"); h.context.session.user.userId = "other"; await click(h, "确认");
    expect(writes(h)).toEqual([]); h.dispose();
  });

  test("operator has neither personal identity controls nor personal identity requests", async () => {
    const h = await open(undefined, true);
    expect(h.calls.some((call: any) => call.path.startsWith(root))).toBe(false);
    expect(h.page.node.textContent).not.toContain("钉钉身份"); h.dispose();
  });

  test("reads happen on page refresh only", async () => {
    const h = await open();
    const before = reads(h).length; await h.page.refresh(); await flush();
    expect(reads(h).length).toBeGreaterThan(before); h.dispose();
  });
});
