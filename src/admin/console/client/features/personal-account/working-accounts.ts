import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, icon, note, status } from "../../ui/dom.ts";
import { rehearsalBanner } from "../personal-tasks/rehearsal.ts";
import { boolean, dateText, identity, integer, nullableInteger, oneOf, providers, record, scrub, text, uuid, type Identity, type Provider } from "./metadata.ts";

interface Runtime { runMode: "unsandboxed" | "sandboxed"; ready: boolean; reason: string | null }
interface Account { rehearsal: boolean; provider: Provider; generation: number; state: "not_connected" | "connected" | "expired" | "revoking" | "unsupported"; identity: Identity | null; checkedAt: number | null; capabilities: { id: "a1" | "acode" | "dws" | "github"; ready: boolean; reason: string | null }[]; runtime: Runtime | null }
function runtimeOf(value: unknown): Runtime | null {
  if (value === undefined) return null;
  const row = record(value), reason = row.reason === null ? null : text(row.reason, 64);
  return { runMode: oneOf(row.runMode, ["unsandboxed", "sandboxed"] as const), ready: boolean(row.ready), reason };
}
function accounts(value: unknown): Account[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > providers.length) throw new Error("Invalid accounts");
  const seen = new Set<string>();
  return value.map(item => {
    const row = record(item), provider = oneOf(row.provider, providers);
    if (seen.has(provider)) throw new Error("Invalid accounts"); seen.add(provider);
    const allowed = provider === "a1" ? ["a1", "acode"] as const : [provider] as const;
    if (!Array.isArray(row.capabilities) || row.capabilities.length !== allowed.length) throw new Error("Invalid accounts");
    const capabilities = row.capabilities.map(item => { const cap = record(item); const reason = cap.reason === null ? null : text(cap.reason, 512); return { id: oneOf(cap.id, allowed), ready: boolean(cap.ready), reason }; });
    if (new Set(capabilities.map(cap => cap.id)).size !== allowed.length) throw new Error("Invalid accounts");
    if (row.rehearsal !== undefined && row.rehearsal !== true) throw new Error("Invalid accounts");
    return { rehearsal: row.rehearsal === true, provider, generation: integer(row.generation), state: oneOf(row.state, ["not_connected", "connected", "expired", "revoking", "unsupported"] as const), identity: identity(row.identity), checkedAt: nullableInteger(row.checkedAt), capabilities, runtime: runtimeOf(row.runtime) };
  });
}

/** Owner-only device prompt. Links are accepted only for the official DingTalk verification page. */
interface DeviceStep { userCode: string; verificationUrl: string; verificationCompleteUrl: string }
type SessionStatus = "starting" | "awaiting_user" | "verifying" | "connected" | "failed" | "expired" | "cancelled";
interface DeviceSession { provider: Provider; sessionId: string; status: SessionStatus; expiresAt: number; step: DeviceStep | null; errorCode: string | null }
const VERIFY = "https://login.dingtalk.com/oauth2/device/verify.htm";
function verifyUrl(value: unknown): string {
  const url = text(value, 8192);
  if (!/^[\x21-\x7e]+$/.test(url) || /[#\\]/.test(url)) throw new Error("Invalid session");
  const location = url.split("?", 1)[0];
  if (location !== VERIFY && location !== VERIFY.replace(".com/", ".com:443/")) throw new Error("Invalid session");
  return url;
}
function deviceSession(value: unknown): DeviceSession {
  const row = record(value);
  if (Object.keys(row).some(key => !["sessionId", "provider", "status", "expiresAt", "step", "errorCode"].includes(key))) throw new Error("Invalid session");
  const provider = oneOf(row.provider, providers);
  const state = oneOf(row.status, ["starting", "awaiting_user", "verifying", "connected", "failed", "expired", "cancelled"] as const);
  let step: DeviceStep | null = null;
  if (row.step !== null) {
    const raw = record(row.step);
    if (provider === "a1") {
      if (raw.kind !== "a1_callback") throw new Error("Invalid session");
      const url = text(raw.authorizationUrl, 8192);
      if (!url.startsWith("https://login.alibaba-inc.com/oauth2/auth.htm?")) throw new Error("Invalid session");
      step = { userCode: "", verificationUrl: url, verificationCompleteUrl: url };
    } else if (provider === "github") {
      if (raw.kind !== "github_device" || raw.verificationUrl !== "https://github.com/login/device") throw new Error("Invalid session");
      const userCode = text(raw.userCode, 9); if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(userCode)) throw new Error("Invalid session");
      step = { userCode, verificationUrl: raw.verificationUrl, verificationCompleteUrl: raw.verificationUrl };
    } else {
      if (Object.keys(raw).some(key => !["kind", "userCode", "verificationUrl", "verificationCompleteUrl"].includes(key)) || raw.kind !== "dws_device") throw new Error("Invalid session");
      const userCode = text(raw.userCode, 128);
      if (!/^[\x21-\x7e]+$/.test(userCode)) throw new Error("Invalid session");
      step = { userCode, verificationUrl: verifyUrl(raw.verificationUrl), verificationCompleteUrl: verifyUrl(raw.verificationCompleteUrl) };
    }
  }
  if (state === "awaiting_user" && step === null) throw new Error("Invalid session");
  const errorCode = row.errorCode === null ? null : text(row.errorCode, 64);
  return { provider, sessionId: uuid(row.sessionId), status: state, expiresAt: integer(row.expiresAt), step, errorCode };
}

const states = { not_connected: "未连接", connected: "已连接", expired: "已过期", revoking: "撤销中", unsupported: "暂不支持" };
const runModes = { unsandboxed: "未沙箱运行", sandboxed: "沙箱运行" };
/** Fixed visible text for the personal-task gate reasons; any other reason stays a plain "不可用". */
const gateReasons: Record<string, string> = { personal_executor_unavailable: "执行服务未在线", personal_boundary_unverified: "隔离边界未验证" };
export function capabilityText(cap: { ready: boolean; reason: string | null }): string {
  if (cap.ready) return "可用";
  const detail = cap.reason !== null && Object.hasOwn(gateReasons, cap.reason) ? gateReasons[cap.reason] : null;
  return detail === null ? "不可用" : "不可用（" + detail + "）";
}
const notReady: Record<string, string> = {
  a1_binary_unconfigured: "尚未配置 a1 程序", a1_binary_invalid: "a1 程序不可用", a1_binary_mismatch: "a1 程序校验不一致",
  github_binary_unconfigured: "尚未配置 GitHub CLI", github_binary_invalid: "GitHub CLI 不可用", github_binary_mismatch: "GitHub CLI 校验不一致",
  dws_binary_unconfigured: "管理员尚未配置 DWS 程序", dws_binary_invalid: "DWS 程序文件不可用", dws_binary_mismatch: "DWS 程序校验不一致",
  dws_sandbox_unavailable: "此平台暂不支持沙箱运行", dws_sandbox_setting_invalid: "沙箱设置无效", dws_credential_root_invalid: "授权目录不可用",
};
const failures: Record<string, string> = {
  dws_device_code_renewed: "授权码被重新签发，已中止，请重新连接。", dws_login_failed: "钉钉登录未成功，请重新连接。",
  dws_prompt_invalid: "无法识别授权提示，请重新连接。", dws_prompt_oversize: "无法识别授权提示，请重新连接。", dws_prompt_missing: "无法识别授权提示，请重新连接。",
  dws_profile_failed: "无法读取登录身份，请重新连接。", dws_profile_unparsed: "无法读取登录身份，请重新连接。", dws_profile_ambiguous: "无法确认登录身份，请重新连接。",
  dws_identity_failed: "无法确认登录身份，请重新连接。", dws_identity_mismatch: "登录身份与预期不一致，请重新连接。", dws_identity_unparsed: "无法确认登录身份，请重新连接。",
  dws_credential_dir_exists: "授权目录异常，请联系管理员。", dws_cleanup_pending: "清理尚未完成，请联系管理员。", dws_auth_expired: "授权已过期，请重新连接。",
};
const terminal = new Set<SessionStatus>(["connected", "failed", "expired", "cancelled"]);
const ACCOUNTS = "/api/auth/v1/personal-accounts", SESSIONS = "/api/auth/v1/personal-auth-sessions/";
const clock = (seconds: number) => String(Math.floor(seconds / 60)).padStart(2, "0") + ":" + String(seconds % 60).padStart(2, "0");

export interface WorkingAccountsOptions { pollMs?: number; now?: () => number }
export function createWorkingAccounts(ctx: FeatureContext, available = () => true, options: WorkingAccountsOptions = {}): FeaturePage {
  const node = el("section", "account-section"), header = el("div", "section-head"), content = el("div", "account-rows"), message = status(), mode = el("div", "rehearsal-slot");
  node.id = "personal-working-accounts";
  const pollMs = options.pollMs ?? 2000, now = options.now ?? Date.now;
  const owner = ctx.session.user?.userId, operator = ctx.session.operator;
  let disposed = false, loading = false, epoch = 0, acting = false, notice = "", rows: Account[] = [], active: DeviceSession | null = null, pollFailures = 0;
  let pollTimer: ReturnType<typeof setTimeout> | undefined, tickTimer: ReturnType<typeof setInterval> | undefined, countdown: HTMLElement | null = null;
  function stopTimers() { clearTimeout(pollTimer); clearInterval(tickTimer); pollTimer = tickTimer = undefined; countdown = null; }
  function dispose() { if (disposed) return; disposed = true; epoch++; loading = false; acting = false; active = null; stopTimers(); scrub(node); }
  function current() { if (disposed) return false; if (!ctx.isCurrent() || ctx.session.user?.userId !== owner || ctx.session.operator !== operator) { dispose(); return false; } return true; }
  function say(value: string) { notice = value; message.textContent = value; }
  header.append(el("h2", "", "工作账号"), el("span", "", "用到哪项，再连接哪项"));
  const retry = button("重新读取工作账号", () => { if (current() && available()) void refresh(); }, "text-btn"); header.append(retry);
  const shield = el("div", "account-note"); shield.append(icon("shield"), el("span", "", "连接账号不会自动允许发送、修改或发布。任务涉及对外操作时，会展示具体内容，等待你单独确认。"));
  node.append(header, mode, message, content, shield);
  if (operator) { retry.remove(); message.textContent = "平台模式不能读取个人工作账号，请使用个人账号登录。"; }

  // ---- commands (DWS only) ----------------------------------------------------------------
  /** One command at a time; any failure is a fixed sentence, never transport or provider text. */
  async function command(task: () => Promise<void>) {
    if (!current() || acting) return;
    acting = true; say(""); render();
    try { await task(); } catch { if (current()) say("操作未完成，请稍后重试；连接状态以刷新后的结果为准。"); }
    finally { if (current()) { acting = false; render(); } }
  }
  function connect(provider: Provider) {
    void command(async () => {
      const raw = await ctx.request(ACCOUNTS + "/" + provider + "/authorize", { method: "POST", body: {} });
      if (!current()) return;
      let session: DeviceSession;
      try { session = deviceSession(raw); } catch { say("授权信息无效，请重新连接。"); return; }
      adopt(session);
    });
  }
  const check = (provider: Provider) => void command(async () => { await ctx.request(ACCOUNTS + "/" + provider + "/check", { method: "POST", body: {} }); if (current()) { acting = false; await refresh(); } });
  function disconnect(provider: Provider) {
    void command(async () => {
      const answer = await ctx.dialogs.ask("断开 " + provider, "断开后会删除服务器上保存的该帐号授权，需要时可重新连接。", [["back", "返回"], ["confirm", "断开"]] as const, "back");
      if (!current() || answer !== "confirm") return;
      await ctx.request(ACCOUNTS + "/" + provider, { method: "DELETE" });
      if (current()) { acting = false; await refresh(); }
    });
  }
  async function cancel() {
    const session = active; if (!current() || !session || acting) return;
    acting = true; render();
    try { await ctx.request(SESSIONS + session.sessionId, { method: "DELETE" }); }
    catch { if (current()) { acting = false; say("取消未确认，授权可能仍在进行；请稍后查看结果。"); render(); } return; }
    if (!current()) return;
    acting = false; finish({ ...session, status: "cancelled", step: null, errorCode: null });
  }

  // ---- device session ---------------------------------------------------------------------
  function adopt(session: DeviceSession) {
    pollFailures = 0; stopTimers();
    if (terminal.has(session.status)) { finish(session); return; }
    active = session; render(); startTick(); schedulePoll();
  }
  function schedulePoll() { clearTimeout(pollTimer); pollTimer = setTimeout(() => void poll(), pollMs); }
  async function poll() {
    const session = active; if (!current() || !session) return;
    try {
      const next = deviceSession(await ctx.request(SESSIONS + session.sessionId));
      if (!current() || active?.sessionId !== session.sessionId) return;
      if (next.sessionId !== session.sessionId) throw new Error("Invalid session");
      pollFailures = 0;
      if (terminal.has(next.status)) { finish(next); return; }
      const changed = next.status !== session.status || next.step?.userCode !== session.step?.userCode || next.expiresAt !== session.expiresAt;
      active = next; if (changed) render();
    } catch {
      if (!current() || active?.sessionId !== session.sessionId) return;
      if (++pollFailures === 5) say("暂时读不到授权进度；可取消后重试。");
    }
    if (current() && active?.sessionId === session.sessionId) schedulePoll();
  }
  function startTick() { clearInterval(tickTimer); tickTimer = setInterval(() => { if (!current()) return; updateCountdown(); }, 1000); }
  function updateCountdown() {
    if (!countdown || !active) return;
    const left = Math.ceil((active.expiresAt - now()) / 1000);
    countdown.textContent = left > 0 ? "剩余 " + clock(left) : "授权码已超时，正在等待结果…";
  }
  function finish(session: DeviceSession) {
    stopTimers(); active = null;
    if (session.status === "connected") say("连接成功。");
    else if (session.status === "failed") say((session.errorCode && failures[session.errorCode]) || "连接失败（" + (session.errorCode || "unknown") + "），请重新连接。");
    else if (session.status === "expired") say(failures.dws_auth_expired!);
    else say("已取消。");
    render();
    if (session.status === "connected") void refresh();
  }

  // ---- rendering --------------------------------------------------------------------------
  async function copyCode(code: string) {
    try { await globalThis.navigator.clipboard.writeText(code); if (current()) say("用户码已复制。"); }
    catch { if (current()) say("无法自动复制，请手动选择用户码。"); }
  }
  function panel(session: DeviceSession, runtime: Runtime | null) {
    const box = el("div", "device-panel");
    box.append(el("h3", "", session.provider === "dws" ? "连接钉钉 DWS" : session.provider === "github" ? "连接 GitHub" : "连接 a1"));
    const lead = session.status === "starting" ? "正在启动授权，请稍候…" : session.status === "verifying" ? "已收到授权，正在核对身份…" : "打开授权页完成登录，完成后这里会自动更新。";
    box.append(note(lead));
    if (session.step) {
      const code = el("div", "device-code-row"), value = el("strong", "device-code", session.step.userCode);
      if (session.step.userCode) code.append(value, button("复制用户码", () => void copyCode(session.step!.userCode), "text-btn"));
      const link = el("a", "button small", session.provider === "dws" ? "打开钉钉授权页" : "打开授权页");
      link.setAttribute("href", session.step.verificationCompleteUrl); link.setAttribute("target", "_blank"); link.setAttribute("rel", "noopener noreferrer");
      const manual = note("或手动打开 ", "hint"); manual.append(el("code", "mono", session.step.verificationUrl), " 并输入用户码。");
      const linkRow = el("p", "device-link"); linkRow.append(link);
      box.append(code, linkRow);
      if (session.step.userCode) box.append(manual);
      if (session.provider === "a1") {
        box.append(note("如果授权后浏览器无法连接回调地址，把地址栏中的完整回调地址粘贴到这里。"));
        const callback = el("input", "input") as HTMLInputElement; callback.type = "url"; callback.placeholder = "http://127.0.0.1:…/callback?…";
        const submit = button("提交回调", () => {
          const callbackUrl = callback.value;
          void command(async () => { adopt(deviceSession(await ctx.request(SESSIONS + session.sessionId + "/callback", { method: "POST", body: { callbackUrl } }))); });
        });
        box.append(callback, submit);
      }
    }
    countdown = el("small", "device-countdown"); box.append(countdown); updateCountdown();
    if (runtime) box.append(el("small", "device-mode", "运行方式：" + runModes[runtime.runMode]));
    const actions = el("div", "account-action"), stop = button("取消", () => void cancel(), "button");
    stop.disabled = acting; actions.append(stop); box.append(actions);
    return box;
  }
  function render() {
    scrub(content); countdown = null;
    // Rehearsal mode (演练模式): the server needs no DWS connection and reads no credentials, so no connect control is offered.
    const rehearsing = rows.some(item => item.rehearsal);
    scrub(mode); mode.replaceChildren(); if (rehearsing) mode.append(rehearsalBanner("这里不需要连接账号。"));
    for (const provider of providers) {
      const data = rows.find(item => item.provider === provider), row = el("div", "account-row"), mark = el("span", provider === "a1" ? "account-icon code" : "account-icon"); mark.append(icon(provider === "a1" ? "tool" : "book"));
      const copy = el("div", "account-copy"), state = el("div", "account-state"), actions = el("div", "account-action");
      copy.append(el("h3", "", provider === "a1" ? "a1 + acode" : provider === "github" ? "GitHub" : "DWS"), note(provider === "a1" ? "工作项、流水线和代码仓库" : provider === "github" ? "代码仓库、Issue 和 Pull Request" : "个人文档和待办"));
      state.append(el("strong", data?.state === "connected" ? "" : "muted", data ? states[data.state] : "状态未确认"));
      if (data?.identity) state.append(el("small", "", data.identity.displayName + " · " + (data.identity.organizationId || "未提供组织")), el("small", "", "身份：" + data.identity.subjectId));
      else state.append(el("small", "", "需要时再授权"));
      if (data) { state.append(el("small", "", "授权版本：" + data.generation + (data.checkedAt === null ? " · 尚未检查" : " · 检查于 " + dateText(data.checkedAt)))); for (const cap of data.capabilities) state.append(el("small", "", cap.id + "：" + capabilityText(cap))); }
      const runtime = data?.runtime ?? null;
      if (rehearsing) {
        if (provider === "dws") state.append(el("small", "rehearsal-note", "演练模式下无需连接 DWS，也不会读取任何登录凭据。"));
        row.append(mark, copy, state, actions); content.append(row);
        continue;
      }
      if (runtime) {
        state.append(el("small", "", "运行方式：" + runModes[runtime.runMode]));
        if (!runtime.ready) state.append(el("small", "account-warn", "未就绪：" + ((runtime.reason && notReady[runtime.reason]) || "管理员尚未完成配置")));
      }
      // Revoke stays available when a configured binary disappears or fails its pin.
      const enabled = runtime?.ready === true && !operator && available();
      const idle = !operator && available() && !acting && active === null;
      const labels = data?.state === "connected" ? (enabled ? ["更新", "检查", "断开"] : ["更新", "断开"]) : data?.state === "revoking" ? ["断开"] : ["连接账号"];
      const handlers: Record<string, () => void> = { 连接账号: () => connect(provider), 更新: () => connect(provider), 检查: () => check(provider), 断开: () => disconnect(provider) };
      for (const label of labels) {
        const allowed = idle && (label === "断开" || enabled);
        const control = button(label, () => { if (allowed) handlers[label]!(); }, label === "连接账号" ? "button small" : "text-btn");
        control.disabled = !allowed; if (!allowed) control.title = "账号连接暂未开放";
        actions.append(control);
      }
      row.append(mark, copy, state, actions); content.append(row);
      if (active?.provider === provider) content.append(panel(active, runtime));
    }
  }
  async function refresh() {
    if (!current() || operator || !owner || loading) return;
    const ticket = ++epoch; loading = true; retry.disabled = true; message.textContent = "正在读取工作账号…";
    try { rows = accounts(await ctx.request(ACCOUNTS)); if (!current() || ticket !== epoch) return; render(); message.textContent = notice; }
    catch { if (current() && ticket === epoch) { scrub(content); countdown = null; message.textContent = "工作账号读取失败，请重新读取；连接状态尚未确认。"; } }
    finally { if (current() && ticket === epoch) { loading = false; retry.disabled = false; } }
  }
  return { node, refresh, dispose, isDirty: () => false, isBusy: () => current() && (loading || acting), beforeLeave: async () => !current() || !(loading || acting) };
}
