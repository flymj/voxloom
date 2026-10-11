import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, field, input, note, select, status } from "../../ui/dom.ts";
import { scrub } from "./metadata.ts";
import { canConnect, friendlyReason, parsePluginCatalog, parsePluginSession, parsePluginAccount, pluginStatus, type PluginAuthSession, type PluginCatalogItem } from "./plugin-contract.ts";
import { pluginLifecycle } from "./plugin-lifecycle.ts";
const catalogPath = "/api/auth/v1/plugins";
const sessionPath = (id: string) => "/api/auth/v1/plugin-auth-sessions/" + id;
const running = (session: PluginAuthSession) => ["starting", "awaiting_user", "verifying"].includes(session.status);
export function createPluginAuthPanel(ctx: FeatureContext, plugin: PluginCatalogItem, options: {pollMs?: number} = {}): FeaturePage {
  const node = el("section", "plugin-management"), message = status(), content = el("div", "plugin-management-content");
  const authContent = el("div"), configContent = el("div"), removalContent = el("div");
  content.append(authContent, configContent, removalContent); node.append(content, message); let item = plugin, active: PluginAuthSession | null = null, busy = false, dirty = false, refreshed = false;
  let configForm: HTMLFormElement | null = null;
  function discardConfig() { if (configForm) { scrub(configForm); configForm.remove(); configForm = null; } dirty = false; }
  const life = pluginLifecycle(ctx, node, () => { active = null; discardConfig(); });
  const path = catalogPath + "/" + item.id;
  function notice(value: string) { if (life.live()) message.textContent = value; }
  async function catalog(epoch: number): Promise<boolean> { const rows = parsePluginCatalog(await ctx.request(catalogPath, {signal: life.signal()})); if (!life.valid(epoch)) return false; const found = rows.find(row => row.id === item.id); if (!found) { active = null; discardConfig(); scrub(authContent); scrub(removalContent); notice("此插件暂不可用，请返回插件市场。"); return false; } item = found; return true; }
  const expired = (session: PluginAuthSession) => Date.now() >= session.expiresAt || (!!session.step && Date.now() >= session.step.expiresAt);
  function schedule() { if (active && running(active) && Date.now() < active.expiresAt && (!active.step || Date.now() < active.step.expiresAt)) life.later(() => void poll(), Math.min(options.pollMs ?? 1500, active.expiresAt - Date.now(), active.step ? active.step.expiresAt - Date.now() : Infinity)); }
  function adopt(session: PluginAuthSession) { const changed = JSON.stringify(active) !== JSON.stringify(session); if (changed) { life.stop(); active = session; render(); } schedule(); }
  async function poll() { if (!life.live() || !active || busy) return; if (expired(active)) { life.stop(); render(); return; } const epoch = life.epoch(), id = active.sessionId; try { const result = await ctx.request(sessionPath(id), {signal: life.signal()}); if (!life.valid(epoch)) return; const session = parsePluginSession(result, item.id, id); adopt(session); if (!running(session)) { const after = life.epoch(); if (await catalog(after)) render(); } } catch { if (!life.valid(epoch)) return; life.stop(); notice("暂时无法确认授权状态，请重新读取。"); } }
  async function recover(epoch: number, sessionId: string | null) { if (!life.valid(epoch)) return; try { if (!await catalog(epoch)) return; const discovered = item.activeAuthSessionId; if (discovered && (!sessionId || discovered === sessionId)) { const result = await ctx.request(sessionPath(discovered), {signal: life.signal()}); if (!life.valid(epoch)) return; active = parsePluginSession(result, item.id, discovered); } else active = null; render(); schedule(); } catch { if (life.valid(epoch)) { active = null; render(); notice("暂时无法确认结果，请重新读取；请勿重复提交。"); } } }
  async function command(action: "auth" | "input" | "cancel" | "config" | "check" | "disconnect" | "uninstall", config?: Record<string, string | boolean>, value?: string) {
    if (!life.live() || busy) return; busy = true; const epoch = life.begin(), previous = active, id = previous?.sessionId ?? item.activeAuthSessionId;
    // The input must be copied before scrubbing the old step. A held poll cannot restore it.
    const step = previous?.step; render();
    try {
      let response: unknown;
      if (action === "auth") response = await ctx.request(path + "/auth", {method: "POST", body: {}, signal: life.signal()});
      else if (action === "input" && previous && step) response = await ctx.request(sessionPath(previous.sessionId) + "/input", {method: "POST", body: {stepId: step.id, expectedRevision: step.revision, value}, signal: life.signal()});
      else if (action === "cancel" && id) response = await ctx.request(sessionPath(id), {method: "DELETE", signal: life.signal()});
      else if (action === "config") response = await ctx.request(path + "/config", {method: "PUT", body: {config, expectedRevision: item.installation.revision}, signal: life.signal()});
      else if (action === "check") response = await ctx.request(path + "/check", {method: "POST", body: {}, signal: life.signal()});
      else if (action === "disconnect") response = await ctx.request(path + "/account", {method: "DELETE", signal: life.signal()});
      else if (action === "uninstall") response = await ctx.request(path + "/installation", {method: "PUT", body: {installed: false, expectedRevision: item.installation.revision, idempotencyKey: crypto.randomUUID()}, signal: life.signal()});
      if (!life.valid(epoch)) return;
      if (action === "auth" || action === "input") active = parsePluginSession(response, item.id, action === "input" ? id ?? undefined : undefined);
      else if (action === "cancel" || action === "uninstall") active = null;
      else if (action === "check" || action === "disconnect") item = {...item, account: parsePluginAccount(response, item.id)};
      if (action !== "input" && action !== "auth" && !await catalog(epoch)) return;
      if (action === "config" || action === "uninstall") discardConfig(); notice(action === "uninstall" ? "已卸载；账号授权仍保留，可单独断开。" : "已更新。");
    } catch { if (life.valid(epoch)) { notice("结果尚未确认，正在重新读取；不会自动重试登录或提交。"); await recover(epoch, id); } }
    finally { if (life.valid(epoch)) { busy = false; render(); schedule(); } }
  }
  function render() {
    if (!life.live()) return;
    // Auth transitions scrub their own subtree; the live config draft stays mounted.
    scrub(authContent); scrub(removalContent);
    if (!item.installation.installed || !item.configFields.length) discardConfig();
    const header = el("div", "plugin-management-head"); header.append(el("h2", "", item.display.name), el("span", "plugin-status", pluginStatus(item))); authContent.append(header, note(item.display.description));
    if (item.availability.global !== "enabled") authContent.append(note(item.availability.global === "documents_only" ? "说明可供参考，管理员尚未开放执行。" : "插件暂未开放；已有账号仍可管理。"));
    if (!item.availability.dependencies.ready) authContent.append(note(friendlyReason(item.availability.dependencies.reason)));
    if (!item.availability.execution.supported) authContent.append(note("当前环境暂不支持执行；账号连接可在宿主中完成。"));
    const account = el("div", "plugin-account-summary"); account.append(el("h3", "", "账号连接"));
    const labels = {not_connected: "尚未连接", connected: "已连接", expired: "账号已过期", revoking: "正在断开", unsupported: "暂不支持"};
    account.append(note(item.account ? labels[item.account.state] : "尚未连接")); if (item.account?.identity) account.append(el("p", "plugin-account-identity", item.account.identity.displayName + " · " + item.account.identity.subjectId));
    if (item.account?.rehearsal) account.append(note("演练模式"));
    const actions = el("div", "plugin-actions");
    if (item.account && item.account.state !== "not_connected") { const check = button("检查连接", () => void command("check")); check.disabled = busy; const disconnect = button("断开账号", () => void command("disconnect"), "button danger"); disconnect.disabled = busy; actions.append(check, disconnect); }
    if (canConnect(item) && (!active || !running(active) || expired(active))) { const connect = button(item.account?.state === "connected" ? "重新连接" : "连接账号", () => void command("auth"), "button primary"); connect.disabled = busy; actions.append(connect); }
    if (!item.authKinds.length) account.append(note("此插件无需账号授权。")); account.append(actions); authContent.append(account);
    if (active) {
      const panel = el("div", "device-panel plugin-auth-step"); const labels = {starting: "正在准备授权", awaiting_user: "等待你完成授权", verifying: "正在确认授权", connected: "授权完成", failed: "授权未完成", cancelled: "已取消授权", expired: "授权已过期"}; panel.append(el("h3", "", labels[active.status]));
      const expired = Date.now() >= active.expiresAt || (active.step && Date.now() >= active.step.expiresAt);
      if (running(active) && !expired && active.step) { panel.append(note("请在 " + new Date(Math.min(active.expiresAt, active.step.expiresAt)).toLocaleTimeString() + " 前完成验证。")); const step = active.step, link = el("a", "button", "打开授权页面"); link.setAttribute("href", step.kind === "browser_authorization" ? step.authorizationUrl : step.verificationUriComplete ?? step.verificationUrl); link.setAttribute("target", "_blank"); link.setAttribute("rel", "noopener noreferrer"); link.setAttribute("referrerpolicy", "no-referrer"); panel.append(link);
        if (step.kind === "device_code") panel.append(note("在授权页面输入验证码"), el("strong", "plugin-user-code", step.userCode));
        else if (step.acceptsCallback) { const form = el("form", "plugin-auth-input"), control = input("plugin-auth-input", ""); control.setAttribute("autocomplete", "off"); control.setAttribute("maxlength", "16384"); const submit = button("提交", () => {}); submit.type = "submit"; submit.disabled = busy; control.disabled = busy; form.append(field("授权完成后粘贴返回内容", control), submit); form.addEventListener("submit", event => { event.preventDefault(); if (!busy && control.value && control.value.length <= 16384) void command("input", undefined, control.value); }); panel.append(form); }
        panel.append(note("完成验证后会自动更新；离开此页后可返回继续连接。"));
      } else if (expired) panel.append(note("授权已过期，请主动重新连接。"));
      if (active.errorCode) panel.append(note(friendlyReason(active.errorCode)));
      if (running(active)) { const cancel = button("取消授权", () => void command("cancel")); cancel.disabled = busy; panel.append(cancel); } authContent.append(panel);
    }
    if (item.installation.installed && item.configFields.length && !configForm) { const form = el("form", "plugin-config"), controls: Array<readonly [string, HTMLInputElement | HTMLSelectElement]> = []; form.append(el("h3", "", "插件配置")); for (const spec of item.configFields) { const initial = item.installation.config[spec.key] ?? spec.default ?? (spec.type === "boolean" ? false : ""); const control = spec.type === "select" ? select("plugin-config-" + spec.key, [["", "请选择"], ...spec.options.map(option => [option.value, option.label] as const)], String(initial)) : input("plugin-config-" + spec.key, typeof initial === "string" ? initial : "", spec.type === "boolean" ? "checkbox" : "text"); if (spec.type === "boolean") (control as HTMLInputElement).checked = initial === true; if (spec.type === "text") control.setAttribute("maxlength", "4096"); control.required = spec.required && spec.type !== "boolean"; control.disabled = busy; control.addEventListener("input", () => { dirty = true; }); control.addEventListener("change", () => { dirty = true; }); controls.push([spec.key, control]); form.append(field(spec.label, control)); } const save = button("保存配置", () => {}); save.type = "submit"; save.disabled = busy; form.append(save); form.addEventListener("submit", event => { event.preventDefault(); const config: Record<string, string | boolean> = Object.create(null); for (const [key, control] of controls) { const spec = item.configFields.find(field => field.key === key)!; if (spec.type === "select" && !spec.required && control.value === "") continue; config[key] = control.type === "checkbox" ? (control as HTMLInputElement).checked : control.value; } void command("config", config); }); configForm = form; }
    if (configForm) { for (const control of Array.from(configForm.querySelectorAll("input, select, button"))) (control as HTMLInputElement | HTMLSelectElement | HTMLButtonElement).disabled = busy; if (configForm.parentNode !== configContent) configContent.append(configForm); }
    if (item.installation.installed) { const remove = button("卸载插件", () => void command("uninstall"), "button"); remove.disabled = busy; const removal = el("div", "plugin-uninstall"); removal.append(note("卸载仅停用你的插件，保留账号授权。需要撤销授权时，请单独断开账号。"), remove); removalContent.append(removal); }
  }
  return {node, isDirty: () => life.live() && dirty, isBusy: () => life.live() && busy, beforeLeave: async () => { if (!life.live()) return true; if (busy) return false; if (!dirty) return true; const answer = await ctx.dialogs.ask("离开插件配置", "尚未保存的配置将丢失。", [["stay", "继续编辑"], ["leave", "放弃修改"]] as const, "stay"); if (!life.live()) return true; if (answer !== "leave") return false; discardConfig(); render(); return true; },
    async refresh() { if (!life.live() || busy) return; const epoch = life.begin(); try { if (refreshed && !await catalog(epoch)) return; refreshed = true; if (item.activeAuthSessionId) { const id = item.activeAuthSessionId; const result = await ctx.request(sessionPath(id), {signal: life.signal()}); if (!life.valid(epoch)) return; active = parsePluginSession(result, item.id, id); } else active = null; render(); schedule(); } catch { if (life.valid(epoch)) { active = null; render(); notice("暂时无法读取授权状态，请重新读取。"); try { await catalog(epoch); } catch { /* Keep the safe unavailable state. */ } } } }, dispose: life.dispose};
}
