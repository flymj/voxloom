import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";

const SESSION = "aaaaaaaa-1111-4222-8333-444444444444";
const BASE = "https://login.dingtalk.com/oauth2/device/verify.htm";
const COMPLETE = BASE + "?user_code=ABCD-EFGH&caller=dws";
const NOW = 1_800_000_000_000;
const sessionPath = "/api/auth/v1/personal-auth-sessions/" + SESSION;
const accountsPath = "/api/auth/v1/personal-accounts";
const who = { subjectId: "user1", displayName: "林舟", organizationId: "corp1" };

type Runtime = { runMode: "unsandboxed" | "sandboxed"; ready: boolean; reason: string | null } | undefined;
const a1 = () => ({ provider: "a1", generation: 0, state: "not_connected", identity: null, checkedAt: null, capabilities: [{ id: "a1", ready: false, reason: null }, { id: "acode", ready: false, reason: null }] });
const dws = (state: string, runtime: Runtime, identity: unknown = null) => ({
  provider: "dws", generation: state === "connected" ? 2 : 0, state, identity, checkedAt: state === "connected" ? NOW - 5000 : null,
  capabilities: [{ id: "dws", ready: state === "connected", reason: null }], ...(runtime ? { runtime } : {}),
});
const READY: Runtime = { runMode: "unsandboxed", ready: true, reason: null };
const view = (status: string, extra: Record<string, unknown> = {}) => ({
  sessionId: SESSION, provider: "dws", status, expiresAt: NOW + 272_000, errorCode: null,
  step: status === "awaiting_user" ? { kind: "dws_device", userCode: "ABCD-EFGH", verificationUrl: BASE, verificationCompleteUrl: COMPLETE } : null, ...extra,
});
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition: () => boolean, label: string) {
  for (let i = 0; i < 200; i++) { if (condition()) return; await wait(5); await flush(); }
  throw new Error("timeout: " + label);
}

/** A scripted parent: `sessions` is what successive polls return (the last one repeats). */
function server(initial: { dws: unknown; sessions?: unknown[]; authorize?: unknown; cancel?: "ok" | "fail" }) {
  const state = { dws: initial.dws, polls: 0, sessions: initial.sessions ?? [view("awaiting_user")], deleted: 0, authorizeBody: undefined as unknown };
  const request = async (path: string, options?: any) => {
    if (path === accountsPath && !options?.method) return [a1(), state.dws];
    if (path === accountsPath + "/dws/authorize" && options?.method === "POST") { state.authorizeBody = options.body; return initial.authorize ?? view("starting"); }
    if (path === accountsPath + "/dws/check" && options?.method === "POST") return state.dws;
    if (path === accountsPath + "/dws" && options?.method === "DELETE") { state.dws = dws("not_connected", READY); return state.dws; }
    if (path === sessionPath && !options?.method) { const value = state.sessions[Math.min(state.polls, state.sessions.length - 1)]; state.polls++; return value; }
    if (path === sessionPath && options?.method === "DELETE") {
      if (initial.cancel === "fail") throw new Error("PRIVATE_TRANSPORT");
      state.deleted++; state.sessions = [view("cancelled")]; state.polls = 0; return undefined;
    }
    throw new Error("unexpected " + path);
  };
  return { state, request };
}
async function open(initial: Parameters<typeof server>[0], userId?: string) {
  const s = server(initial);
  const h = await featureHarness("./features/personal-account/working-accounts.ts", "createWorkingAccounts", s.request, false,
    [() => true, { pollMs: 5, now: () => NOW }], userId);
  await h.page.refresh(); await flush();
  return { s, h };
}
const rowText = (h: any, provider: "A1" | "DWS") => h.page.node.querySelectorAll(".account-row").find((r: any) => r.textContent.includes(provider === "A1" ? "a1 + acode" : "DWS"));
const dwsButton = (h: any, label: string) => rowText(h, "DWS").querySelectorAll("button").find((b: any) => b.textContent === label);
const controls = (row: any) => row.querySelectorAll("button").map((b: any) => [b.textContent, b.disabled]);
const writes = (h: any) => h.calls.filter((c: any) => c.options?.method);

test("an unconfigured DWS shows not ready with the reason and the run mode, and every command stays disabled", async () => {
  const { h } = await open({ dws: dws("not_connected", { runMode: "unsandboxed", ready: false, reason: "dws_binary_unconfigured" }) });
  const row = rowText(h, "DWS");
  expect(row.textContent).toContain("未就绪");
  expect(row.textContent).toContain("管理员尚未配置 DWS 程序");
  expect(row.textContent).toContain("运行方式：未沙箱运行");
  expect(controls(row)).toEqual([["连接账号", true]]);
  expect(controls(rowText(h, "A1"))).toEqual([["连接账号", true]]);
  expect(h.page.node.textContent).toContain("账号连接暂未开放，开放后在此一键连接。");
  row.querySelectorAll("button")[0].click(); await flush();
  expect(writes(h)).toEqual([]);
  h.dispose();
});

test("a backend without a runtime block keeps DWS disabled like before", async () => {
  const { h } = await open({ dws: dws("not_connected", undefined) });
  expect(controls(rowText(h, "DWS"))).toEqual([["连接账号", true]]);
  expect(rowText(h, "DWS").textContent).not.toContain("运行方式");
  h.dispose();
});

test("a ready DWS enables connect, update, check and disconnect; a1 stays disabled", async () => {
  const idle = await open({ dws: dws("not_connected", { runMode: "sandboxed", ready: true, reason: null }) });
  expect(controls(rowText(idle.h, "DWS"))).toEqual([["连接账号", false]]);
  expect(rowText(idle.h, "DWS").textContent).toContain("运行方式：沙箱运行");
  expect(controls(rowText(idle.h, "A1"))).toEqual([["连接账号", true]]);
  idle.h.dispose();
  const connected = await open({ dws: dws("connected", READY, who) });
  expect(controls(rowText(connected.h, "DWS"))).toEqual([["更新", false], ["检查", false], ["断开", false]]);
  expect(rowText(connected.h, "DWS").textContent).toContain("林舟 · corp1");
  connected.h.dispose();
});

test("connect opens the inline device panel with code, official link, manual URL, countdown and cancel", async () => {
  const { s, h } = await open({ dws: dws("not_connected", READY) });
  dwsButton(h, "连接账号").click(); await flush();
  expect(s.state.authorizeBody).toEqual({});
  await until(() => !!h.page.node.querySelector(".device-code"), "device panel");
  const panel = h.page.node.querySelector(".device-panel");
  expect(panel.querySelector(".device-code").textContent).toBe("ABCD-EFGH");
  const link = panel.querySelectorAll("a").find((a: any) => a.textContent === "打开钉钉授权页");
  expect(link.getAttribute("href")).toBe(COMPLETE);
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  expect(panel.textContent).toContain(BASE);
  expect(panel.textContent).toContain("剩余 04:32");
  expect(panel.textContent).toContain("运行方式：未沙箱运行");
  expect(h.button("取消").disabled).toBe(false);
  expect(h.button("复制用户码")).toBeTruthy();
  // The connect command is busy while the panel is open.
  expect(writes(h).filter((c: any) => c.path.endsWith("/authorize"))).toHaveLength(1);
  h.dispose();
});

test("polling every tick reaches connected, refreshes the row with the identity and closes the panel", async () => {
  const { s, h } = await open({ dws: dws("not_connected", READY), sessions: [view("awaiting_user"), view("awaiting_user"), view("verifying"), view("connected")] });
  dwsButton(h, "连接账号").click(); await flush();
  await until(() => s.state.polls >= 2, "polling");
  s.state.dws = dws("connected", READY, who);
  await until(() => !h.page.node.querySelector(".device-panel") && rowText(h, "DWS").textContent.includes("林舟 · corp1"), "connected row");
  expect(h.page.node.textContent).toContain("已连接");
  expect(controls(rowText(h, "DWS")).map((c: any) => c[0])).toEqual(["更新", "检查", "断开"]);
  const polls = h.calls.filter((c: any) => c.path === sessionPath).length;
  await wait(40); expect(h.calls.filter((c: any) => c.path === sessionPath)).toHaveLength(polls); // polling stopped
  h.dispose();
});

test.each([
  ["failed", { errorCode: "dws_device_code_renewed" }, "授权码被重新签发"],
  ["failed", { errorCode: "dws_login_failed" }, "钉钉登录未成功"],
  ["failed", { errorCode: "dws_unheard_of_code" }, "连接失败"],
  ["expired", { errorCode: "dws_auth_expired" }, "授权已过期"],
  ["cancelled", {}, "已取消"],
] as const)("a %s session ends the panel with a fixed message (%s)", async (status, extra, expected) => {
  const { s, h } = await open({ dws: dws("not_connected", READY), sessions: [view("awaiting_user"), view(status, extra)] });
  dwsButton(h, "连接账号").click(); await flush();
  await until(() => !h.page.node.querySelector(".device-panel") && h.page.node.textContent.includes(expected), status);
  expect(h.page.node.textContent).not.toContain("ABCD-EFGH");
  expect(rowText(h, "DWS").textContent).toContain("未连接");
  expect(controls(rowText(h, "DWS"))).toEqual([["连接账号", false]]); // may retry
  expect(s.state.deleted).toBe(0);
  h.dispose();
});

test("cancel deletes the session, closes the panel and stops polling", async () => {
  const { s, h } = await open({ dws: dws("not_connected", READY) });
  dwsButton(h, "连接账号").click(); await flush();
  await until(() => !!h.page.node.querySelector(".device-code"), "device panel");
  h.button("取消").click(); await flush();
  await until(() => !h.page.node.querySelector(".device-panel"), "panel closed");
  expect(s.state.deleted).toBe(1);
  expect(h.calls.filter((c: any) => c.options?.method === "DELETE").map((c: any) => c.path)).toEqual([sessionPath]);
  expect(h.page.node.textContent).toContain("已取消");
  const polls = h.calls.filter((c: any) => c.path === sessionPath && !c.options?.method).length;
  await wait(40); expect(h.calls.filter((c: any) => c.path === sessionPath && !c.options?.method)).toHaveLength(polls);
  h.dispose();
});

test("a cancel whose request fails keeps the panel and says it is unconfirmed", async () => {
  const { h } = await open({ dws: dws("not_connected", READY), cancel: "fail" });
  dwsButton(h, "连接账号").click(); await flush();
  await until(() => !!h.page.node.querySelector(".device-code"), "device panel");
  h.button("取消").click(); await flush();
  await until(() => h.page.node.textContent.includes("取消未确认"), "unconfirmed");
  expect(h.page.node.querySelector(".device-panel")).toBeTruthy();
  expect(h.page.node.textContent).not.toContain("PRIVATE");
  h.dispose();
});

test("a second click while connecting sends one authorize", async () => {
  const { h } = await open({ dws: dws("not_connected", READY) });
  const connect = dwsButton(h, "连接账号"); connect.click(); connect.click(); await flush();
  expect(writes(h).filter((c: any) => c.path.endsWith("/authorize"))).toHaveLength(1);
  h.dispose();
});

test("a hostile or malformed session view is never rendered or linked", async () => {
  for (const bad of [
    view("awaiting_user", { step: { kind: "dws_device", userCode: "ABCD-EFGH", verificationUrl: BASE, verificationCompleteUrl: "https://evil.example/oauth2/device/verify.htm?user_code=ABCD-EFGH" } }),
    view("awaiting_user", { step: { kind: "dws_device", userCode: "ABCD-EFGH", verificationUrl: "javascript:alert(1)", verificationCompleteUrl: COMPLETE } }),
    view("awaiting_user", { step: { kind: "dws_device", userCode: "AB CD", verificationUrl: BASE, verificationCompleteUrl: COMPLETE } }),
    view("awaiting_user", { extra: "PRIVATE_RAW_OUTPUT" }),
    view("hacked"),
  ]) {
    const { h } = await open({ dws: dws("not_connected", READY), authorize: bad });
    dwsButton(h, "连接账号").click(); await flush();
    await until(() => h.page.node.textContent.includes("授权信息无效"), "invalid view message");
    expect(h.page.node.querySelector(".device-panel")).toBeNull();
    expect(h.page.node.querySelectorAll("a")).toHaveLength(0);
    expect(h.page.node.textContent).not.toContain("PRIVATE_RAW_OUTPUT");
    h.dispose();
  }
});

test("update re-runs the device flow and keeps the connected row meanwhile", async () => {
  const { s, h } = await open({ dws: dws("connected", READY, who) });
  h.button("更新").click(); await flush();
  await until(() => !!h.page.node.querySelector(".device-code"), "device panel");
  expect(rowText(h, "DWS").textContent).toContain("林舟 · corp1");
  expect(s.state.authorizeBody).toEqual({});
  h.dispose();
});

test("check posts to the check route and rereads the accounts", async () => {
  const { s, h } = await open({ dws: dws("connected", READY, who) });
  const before = h.calls.filter((c: any) => c.path === accountsPath && !c.options?.method).length;
  h.button("检查").click(); await flush();
  await until(() => h.calls.filter((c: any) => c.path === accountsPath && !c.options?.method).length > before, "reread");
  expect(h.calls.filter((c: any) => c.path === accountsPath + "/dws/check")).toEqual([{ path: accountsPath + "/dws/check", options: { method: "POST", body: {} } }]);
  expect(s.state.polls).toBe(0);
  h.dispose();
});

test("disconnect asks first, then deletes the DWS account and rereads", async () => {
  const { h } = await open({ dws: dws("connected", READY, who) });
  h.context.dialogs.ask = async () => "back";
  h.button("断开").click(); await flush();
  expect(writes(h)).toEqual([]);
  h.context.dialogs.ask = async () => "confirm";
  h.button("断开").click(); await flush();
  await until(() => rowText(h, "DWS").textContent.includes("未连接"), "disconnected");
  expect(writes(h)).toEqual([{ path: accountsPath + "/dws", options: { method: "DELETE" } }]);
  h.dispose();
});

test("a failed command reports a generic message without provider text", async () => {
  const h = await featureHarness("./features/personal-account/working-accounts.ts", "createWorkingAccounts", async (path, options) => {
    if (options?.method) throw new Error("PRIVATE_PROVIDER_TEXT");
    return [a1(), dws("connected", READY, who)];
  }, false, [() => true, { pollMs: 5, now: () => NOW }]);
  await h.page.refresh(); await flush();
  h.button("检查").click(); await flush();
  expect(h.page.node.textContent).toContain("操作未完成");
  expect(h.page.node.textContent).not.toContain("PRIVATE");
  h.dispose();
});

test("dispose scrubs the code and stops polling", async () => {
  const { h } = await open({ dws: dws("not_connected", READY) });
  dwsButton(h, "连接账号").click(); await flush();
  await until(() => !!h.page.node.querySelector(".device-code"), "device panel");
  const retained = h.page.node.querySelectorAll("*");
  h.dispose();
  expect(retained.every((n: any) => !n.textContent.includes("ABCD-EFGH") && !n.textContent.includes("login.dingtalk.com"))).toBe(true);
  const polls = h.calls.length;
  await wait(40); expect(h.calls).toHaveLength(polls);
});

test("an account switch while a session is open scrubs the panel and sends nothing", async () => {
  const { h } = await open({ dws: dws("not_connected", READY) });
  dwsButton(h, "连接账号").click(); await flush();
  await until(() => !!h.page.node.querySelector(".device-code"), "device panel");
  h.context.session.user.userId = "someone-else";
  await wait(40);
  expect(h.page.node.textContent).toBe("");
  const writesAfter = writes(h).length;
  await wait(30); expect(writes(h)).toHaveLength(writesAfter);
  h.dispose();
});
