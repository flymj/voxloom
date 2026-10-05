import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, icon, note, status } from "../../ui/dom.ts";
import { boolean, dateText, identity, integer, nullableInteger, oneOf, providers, record, scrub, text, type Identity, type Provider } from "./metadata.ts";
interface Account { provider: Provider; generation: number; state: "not_connected" | "connected" | "expired" | "revoking" | "unsupported"; identity: Identity | null; checkedAt: number | null; capabilities: { id: "a1" | "acode" | "dws"; ready: boolean }[] }
function accounts(value: unknown): Account[] {
  if (!Array.isArray(value) || value.length !== 2) throw new Error("Invalid accounts");
  const seen = new Set<string>();
  return value.map(item => {
    const row = record(item), provider = oneOf(row.provider, providers);
    if (seen.has(provider)) throw new Error("Invalid accounts"); seen.add(provider);
    const allowed = provider === "a1" ? ["a1", "acode"] as const : ["dws"] as const;
    if (!Array.isArray(row.capabilities) || row.capabilities.length !== allowed.length) throw new Error("Invalid accounts");
    const capabilities = row.capabilities.map(item => { const cap = record(item); if (cap.reason !== null) text(cap.reason, 512); return { id: oneOf(cap.id, allowed), ready: boolean(cap.ready) }; });
    if (new Set(capabilities.map(cap => cap.id)).size !== allowed.length) throw new Error("Invalid accounts");
    return { provider, generation: integer(row.generation), state: oneOf(row.state, ["not_connected", "connected", "expired", "revoking", "unsupported"] as const), identity: identity(row.identity), checkedAt: nullableInteger(row.checkedAt), capabilities };
  });
}
const states = { not_connected: "未连接", connected: "已连接", expired: "已过期", revoking: "撤销中", unsupported: "暂不支持" };
export function createWorkingAccounts(ctx: FeatureContext, available = () => true): FeaturePage {
  const node = el("section", "account-section"), header = el("div", "section-head"), content = el("div", "account-rows"), message = status();
  node.id = "personal-working-accounts";
  const owner = ctx.session.user?.userId, operator = ctx.session.operator;
  let disposed = false, loading = false, epoch = 0;
  function dispose() { if (disposed) return; disposed = true; epoch++; loading = false; scrub(node); }
  function current() { if (disposed) return false; if (!ctx.isCurrent() || ctx.session.user?.userId !== owner || ctx.session.operator !== operator) { dispose(); return false; } return true; }
  header.append(el("h2", "", "工作账号"), el("span", "", "用到哪项，再连接哪项"));
  const retry = button("重新读取工作账号", () => { if (current() && available()) void refresh(); }, "text-btn"); header.append(retry);
  const shield = el("div", "account-note"); shield.append(icon("shield"), el("span", "", "连接账号不会自动允许发送、修改或发布。任务涉及对外操作时，会展示具体内容，等待你单独确认。"));
  node.append(header, message, content, note("账号连接暂未开放，开放后在此一键连接。", "hint account-unavailable"), shield);
  if (operator) { retry.remove(); message.textContent = "平台模式不能读取个人工作账号，请使用个人账号登录。"; }
  function render(rows: Account[]) {
    scrub(content);
    for (const provider of providers) {
      const data = rows.find(item => item.provider === provider), row = el("div", "account-row"), mark = el("span", provider === "a1" ? "account-icon code" : "account-icon"); mark.append(icon(provider === "a1" ? "tool" : "book"));
      const copy = el("div", "account-copy"), state = el("div", "account-state"), actions = el("div", "account-action");
      copy.append(el("h3", "", provider === "a1" ? "a1 + acode" : "DWS"), note(provider === "a1" ? "查看工作项、流水线和代码评审" : "读取个人文档、管理本人待办"));
      state.append(el("strong", data?.state === "connected" ? "" : "muted", data ? states[data.state] : "状态未确认"));
      if (data?.identity) state.append(el("small", "", data.identity.displayName + " · " + (data.identity.organizationId || "未提供组织")), el("small", "", "身份：" + data.identity.subjectId));
      else state.append(el("small", "", "需要时再授权"));
      if (data) { state.append(el("small", "", "授权版本：" + data.generation + (data.checkedAt === null ? " · 尚未检查" : " · 检查于 " + dateText(data.checkedAt)))); for (const cap of data.capabilities) state.append(el("small", "", cap.id + "：" + (cap.ready ? "可用" : "不可用"))); }
      // The backend authorize/check/revoke routes are still unavailable, so the
      // controls stay visible but inert until that project lands.
      const labels = data?.state === "connected" ? ["更新", "断开"] : data?.state === "revoking" ? ["断开"] : ["连接账号"];
      for (const label of labels) { const control = button(label, () => {}, label === "更新" ? "text-btn" : "button small"); control.disabled = true; control.title = "账号连接暂未开放"; actions.append(control); }
      row.append(mark, copy, state, actions); content.append(row);
    }
  }
  async function refresh() {
    if (!current() || operator || !owner || loading) return;
    const ticket = ++epoch; loading = true; retry.disabled = true; message.textContent = "正在读取工作账号…";
    try { const rows = accounts(await ctx.request("/api/auth/v1/personal-accounts")); if (!current() || ticket !== epoch) return; render(rows); message.textContent = ""; }
    catch { if (current() && ticket === epoch) { scrub(content); message.textContent = "工作账号读取失败，请重新读取；连接状态尚未确认。"; } }
    finally { if (current() && ticket === epoch) { loading = false; retry.disabled = false; } }
  }
  return { node, refresh, dispose, isDirty: () => false, isBusy: () => current() && loading, beforeLeave: async () => !current() || !loading };
}
