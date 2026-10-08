import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, check, el, field, input, note, select, status } from "../../ui/dom.ts";
import { ApiError } from "../../core/errors.ts";
import { boolean, dateText, integer, oneOf, record, scrub, text, uuid } from "./metadata.ts";
const endpoint = "/api/auth/v1/tokens", agentsEndpoint = "/api/auth/v1/agents";
interface AgentRef { ownerAccountId: string; agentId: string }
interface PublishedAgent extends AgentRef { name: string }
const refKey = (ref: AgentRef) => ref.ownerAccountId + "\u0000" + ref.agentId;
/** Published local Agents the user may use; anything else cannot back an A2A key. */
function publishedAgents(value: unknown): PublishedAgent[] {
  if (!Array.isArray(value) || value.length > 200) throw new Error("Invalid agents");
  return value.filter(item => { const row = record(item); return row.kind === "local" && row.a2aPublished === true; })
    .map(item => { const row = record(item); return { ownerAccountId: uuid(row.ownerAccountId), agentId: text(row.agentId, 256), name: text(row.name, 120) }; });
}
interface Metadata { tokenId: string; accountId: string; audience: string; scope: "chat" | "a2a"; agents: AgentRef[]; createdAt: number; expiresAt: number; revoked: boolean }
function tokens(value: unknown, owner: string): Metadata[] {
  const rows = record(value).tokens;
  if (!Array.isArray(rows) || rows.length > 1000) throw new Error("Invalid keys");
  const seen = new Set<string>();
  return rows.map(item => {
    const row = record(item), tokenId = uuid(row.tokenId), accountId = text(row.accountId);
    if (accountId !== owner || seen.has(tokenId)) throw new Error("Invalid keys"); seen.add(tokenId);
    const audience = text(row.audience, 2000), url = new URL(audience);
    if (!["http:", "https:"].includes(url.protocol) || url.origin !== audience) throw new Error("Invalid keys");
    const createdAt = integer(row.createdAt), expiresAt = integer(row.expiresAt);
    if (expiresAt - createdAt !== 14 * 86400000) throw new Error("Invalid keys");
    const scope = oneOf(row.scope, ["chat", "a2a"] as const);
    const agents = row.agents === undefined && scope === "chat" ? [] : Array.isArray(row.agents) && row.agents.length <= 32 ? row.agents.map(entry => { const ref = record(entry); return { ownerAccountId: text(ref.ownerAccountId, 128), agentId: text(ref.agentId, 256) }; }) : null;
    if (agents === null || (scope === "chat" && agents.length > 0)) throw new Error("Invalid keys");
    return { tokenId, accountId, audience, scope, agents, createdAt, expiresAt, revoked: boolean(row.revoked) };
  });
}
export function createAccessKeys(ctx: FeatureContext, available = () => true): FeaturePage {
  const node = el("section", "account-section personal-panel"), header = el("div", "section-head"), content = el("div", "personal-panel-body"), once = el("div", "personal-key-once"), message = status();
  node.id = "personal-access-keys";
  const owner = ctx.session.user?.userId, operator = ctx.session.operator;
  let disposed = false, loading = false, acting = false, locked = true, epoch = 0, renderEpoch = 0, rows: Metadata[] = [];
  let secret: HTMLInputElement | undefined;
  let published: PublishedAgent[] = [], publishedState: "idle" | "loading" | "ready" | "failed" = "idle";
  const selected = new Set<string>();
  const names = new Map<string, string>();
  function clearSecret() { if (secret) secret.value = ""; secret = undefined; scrub(once); }
  function dispose() { if (disposed) return; disposed = true; epoch++; renderEpoch++; loading = acting = false; clearSecret(); rows = []; published = []; selected.clear(); names.clear(); scrub(node); }
  function current() { if (disposed) return false; if (!ctx.isCurrent() || ctx.session.user?.userId !== owner || ctx.session.operator !== operator) { dispose(); return false; } return true; }
  const busy = () => loading || acting;
  function controls() { issue.disabled = locked || busy(); retry.disabled = busy(); for (const control of content.querySelectorAll("button")) control.disabled = locked || busy() || control.dataset.revoked === "true"; }
  const issue = button("创建 Key", () => { if (current() && available()) void mutate(); }, "text-btn"), retry = button("重新读取 Key", () => { if (current() && available()) void refresh(); }, "text-btn");
  const tools = el("div", "section-tools"); tools.append(issue, retry);
  const scope = select("personal-key-scope", [["chat", "聊天（chat）"], ["a2a", "A2A 调用（a2a）"]], "chat"), picker = el("div", "personal-key-agents");
  picker.hidden = true;
  function renderPicker() {
    scrub(picker); picker.hidden = scope.value !== "a2a"; if (picker.hidden) return;
    if (publishedState === "loading" || publishedState === "idle") { picker.append(note("正在读取可发布的 Agent…")); return; }
    if (publishedState === "failed") { picker.append(note("Agent 读取失败，请重新读取 Key 后重试。")); return; }
    if (!published.length) { picker.append(note("没有已发布且可使用的本地 Agent。请先在 Agent 配置中开启“对外发布（A2A）”。")); return; }
    picker.append(note("选择该 Key 可调用的已发布本地 Agent（至少一个）。"));
    for (const agent of published) picker.append(check("personal-key-agent-" + refKey(agent).replace(/[^A-Za-z0-9_-]/g, "_"), agent.name + " · " + agent.agentId, selected.has(refKey(agent)), value => { if (value) selected.add(refKey(agent)); else selected.delete(refKey(agent)); }));
  }
  async function loadPublished() {
    if (!current() || operator || publishedState === "loading") return;
    publishedState = "loading"; renderPicker();
    try { const value = publishedAgents(await ctx.request(agentsEndpoint)); if (!current()) return; published = value; for (const agent of value) names.set(refKey(agent), agent.name); for (const key of [...selected]) if (!value.some(agent => refKey(agent) === key)) selected.delete(key); publishedState = "ready"; }
    catch { if (current()) { published = []; publishedState = "failed"; } }
    if (current()) { renderPicker(); render(); }
  }
  scope.addEventListener("change", () => { if (!current()) return; renderPicker(); if (scope.value === "a2a" && publishedState !== "ready" && publishedState !== "loading") void loadPublished(); });
  header.append(el("h2", "", "个人访问 Key"), tools);
  node.append(header, note("Key 固定有效期 14 天。聊天（chat）Key 供 Aerie / CLI 识别本人并调用聊天接口；A2A 调用（a2a）Key 只能让外部 A2A 客户端调用你选定的、已发布的本地 Agent，不能用于聊天。"), field("Key 类型", scope), picker, message, once, content);
  if (operator) { issue.remove(); retry.remove(); scope.disabled = true; message.textContent = "平台模式不能管理个人 Key，请使用个人账号登录。"; }
  function render() {
    const ticket = ++renderEpoch; scrub(content);
    if (!rows.length) content.append(note("尚无个人访问 Key。"));
    for (const item of rows) {
      const row = el("div", "personal-row"), copy = el("div", "personal-copy"), state = el("div", "personal-state");
      copy.append(el("h3", "mono", item.tokenId), note((item.scope === "a2a" ? "a2a" : "chat") + " · " + item.audience), ...(item.scope === "a2a" ? [note("可调用：" + (item.agents.map(ref => names.get(refKey(ref)) ?? ref.agentId).join("、") || "无"))] : []), note("创建于 " + dateText(item.createdAt)));
      state.append(el("strong", "", item.revoked ? "已撤销" : item.expiresAt <= Date.now() ? "已过期" : "有效"), note("到期于 " + dateText(item.expiresAt)));
      const revoke = button("撤销 Key", () => { if (current() && ticket === renderEpoch && available()) void mutate(item.tokenId); }); revoke.dataset.revoked = String(item.revoked); revoke.disabled = item.revoked;
      row.append(copy, state, revoke); content.append(row);
    }
    controls();
  }
  async function read() {
    const ticket = ++epoch; loading = true; controls();
    try { const value = tokens(await ctx.request(endpoint), owner!); if (!current() || ticket !== epoch) return; rows = value; locked = false; if (value.some(item => item.scope === "a2a") && publishedState === "idle") void loadPublished(); message.textContent = ""; render(); }
    catch { if (current() && ticket === epoch) { locked = true; rows = []; renderEpoch++; scrub(content); message.textContent = "Key 读取失败，请重新读取；不会重发上次操作。"; } }
    finally { if (current() && ticket === epoch) { loading = false; controls(); } }
  }
  async function refresh() { if (!current() || operator || !owner || busy()) return; clearSecret(); await read(); }
  async function mutate(tokenId?: string) {
    if (!current() || operator || !owner || locked || busy() || !available()) return;
    if (tokenId && !rows.some(row => row.tokenId === tokenId && !row.revoked)) return;
    clearSecret();
    const a2aRefs = published.filter(agent => selected.has(refKey(agent))).map(({ ownerAccountId, agentId }) => ({ ownerAccountId, agentId }));
    if (!tokenId && scope.value === "a2a" && (publishedState !== "ready" || !a2aRefs.length || a2aRefs.length > 32)) { message.textContent = "请先选择 1-32 个已发布的本地 Agent。"; return; }
    acting = true; controls(); const ticket = ++epoch;
    try {
      ctx.guard();
      const value = await ctx.request(tokenId ? endpoint + "/" + encodeURIComponent(tokenId) : endpoint, tokenId ? { method: "DELETE" } : { method: "POST", body: scope.value === "a2a" ? { scope: "a2a", agents: a2aRefs } : {} });
      if (!current() || ticket !== epoch) return;
      if (tokenId) { acting = false; await read(); return; }
      const issued = record(value), expiresAt = integer(issued.expiresAt); uuid(issued.tokenId);
      const token = text(issued.token, 47); if (!/^vlu_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("Invalid key response");
      const control = input("personal-key-once", token); secret = control; secret.setAttribute("readonly", ""); secret.setAttribute("autocomplete", "off"); secret.setAttribute("spellcheck", "false");
      once.append(note("Key 仅显示这一次，请自行保存。关闭后无法再次读取。"), field("新 Key", secret), note("到期于 " + dateText(expiresAt)), button("关闭并清除 Key", () => { if (current() && secret === control) clearSecret(); }));
      acting = false; await read();
    } catch (error) {
      if (!current() || ticket !== epoch) return;
      clearSecret();
      // A transport failure, malformed success or server failure may have applied.
      // Only a known 4xx rejection permits a deliberate retry without rereading.
      const rejected = error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408;
      locked = !rejected; message.textContent = rejected ? "Key 操作被拒绝，请检查后重试。" : "Key 操作结果未确认，请明确重新读取 Key 后核对；不会自动重发。";
    } finally { if (current()) { acting = false; controls(); } }
  }
  controls();
  return { node, refresh, dispose, isDirty: () => false, isBusy: () => current() && busy(), async beforeLeave() { if (!current()) return true; if (busy()) return false; clearSecret(); return true; } };
}
