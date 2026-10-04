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
  const node = el("section", "panel personal-panel"), header = el("div", "panel-title"), content = el("div", "personal-panel-body"), message = status();
  node.id = "personal-working-accounts";
  const owner = ctx.session.user?.userId, operator = ctx.session.operator;
  let disposed = false, loading = false, epoch = 0;
  function dispose() { if (disposed) return; disposed = true; epoch++; loading = false; scrub(node); }
  function current() { if (disposed) return false; if (!ctx.isCurrent() || ctx.session.user?.userId !== owner || ctx.session.operator !== operator) { dispose(); return false; } return true; }
  header.append(el("h2", "", "工作账号"));
  const retry = button("重新读取工作账号", () => { if (current() && available()) void refresh(); }); header.append(retry);
  node.append(header, note("读取已保存的个人授权状态；连接功能暂未开放。"), message, content);
  if (operator) { retry.remove(); message.textContent = "平台模式不能读取个人工作账号，请使用个人账号登录。"; }
  function render(rows: Account[]) {
    scrub(content);
    for (const provider of providers) {
      const data = rows.find(item => item.provider === provider), row = el("div", "personal-row"), mark = el("span", "personal-icon"); mark.append(icon(provider === "a1" ? "tool" : "book"));
      const copy = el("div", "personal-copy"), state = el("div", "personal-state"), actions = el("div", "buttons");
      copy.append(el("h3", "", provider === "a1" ? "a1 + acode" : "DWS"), note(provider === "a1" ? "工作项、流水线与代码资源" : "个人文档与本人待办"));
      state.append(el("strong", "", data ? states[data.state] : "状态未确认"));
      if (data?.identity) state.append(note(data.identity.displayName + " · " + (data.identity.organizationId || "未提供组织")), note("身份：" + data.identity.subjectId));
      if (data) { state.append(note("授权版本：" + data.generation + (data.checkedAt === null ? " · 尚未检查" : " · 检查于 " + dateText(data.checkedAt)))); for (const cap of data.capabilities) state.append(note(cap.id + "：" + (cap.ready ? "可用" : "不可用"))); }
      for (const label of ["连接功能暂未开放"]) { const control = button(label, () => {}); control.disabled = true; control.title = "连接、检查和断开功能暂未开放"; actions.append(control); }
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
