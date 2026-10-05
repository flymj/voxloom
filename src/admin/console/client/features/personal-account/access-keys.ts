import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, field, input, note, status } from "../../ui/dom.ts";
import { ApiError } from "../../core/errors.ts";
import { boolean, dateText, integer, oneOf, record, scrub, text, uuid } from "./metadata.ts";
const endpoint = "/api/auth/v1/tokens";
interface Metadata { tokenId: string; accountId: string; audience: string; scope: "chat"; createdAt: number; expiresAt: number; revoked: boolean }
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
    return { tokenId, accountId, audience, scope: oneOf(row.scope, ["chat"]), createdAt, expiresAt, revoked: boolean(row.revoked) };
  });
}
export function createAccessKeys(ctx: FeatureContext, available = () => true): FeaturePage {
  const node = el("section", "account-section personal-panel"), header = el("div", "section-head"), content = el("div", "personal-panel-body"), once = el("div", "personal-key-once"), message = status();
  node.id = "personal-access-keys";
  const owner = ctx.session.user?.userId, operator = ctx.session.operator;
  let disposed = false, loading = false, acting = false, locked = true, epoch = 0, renderEpoch = 0, rows: Metadata[] = [];
  let secret: HTMLInputElement | undefined;
  function clearSecret() { if (secret) secret.value = ""; secret = undefined; scrub(once); }
  function dispose() { if (disposed) return; disposed = true; epoch++; renderEpoch++; loading = acting = false; clearSecret(); rows = []; scrub(node); }
  function current() { if (disposed) return false; if (!ctx.isCurrent() || ctx.session.user?.userId !== owner || ctx.session.operator !== operator) { dispose(); return false; } return true; }
  const busy = () => loading || acting;
  function controls() { issue.disabled = locked || busy(); retry.disabled = busy(); for (const control of content.querySelectorAll("button")) control.disabled = locked || busy() || control.dataset.revoked === "true"; }
  const issue = button("创建 Key", () => { if (current() && available()) void mutate(); }, "text-btn"), retry = button("重新读取 Key", () => { if (current() && available()) void refresh(); }, "text-btn");
  const tools = el("div", "section-tools"); tools.append(issue, retry);
  header.append(el("h2", "", "个人访问 Key"), tools);
  node.append(header, note("Aerie / CLI 凭 Key 识别本人；固定有效期 14 天，仅 chat 权限，用于当前服务的聊天接口。Aerie 适配尚未验证。"), message, once, content);
  if (operator) { issue.remove(); retry.remove(); message.textContent = "平台模式不能管理个人 Key，请使用个人账号登录。"; }
  function render() {
    const ticket = ++renderEpoch; scrub(content);
    if (!rows.length) content.append(note("尚无个人访问 Key。"));
    for (const item of rows) {
      const row = el("div", "personal-row"), copy = el("div", "personal-copy"), state = el("div", "personal-state");
      copy.append(el("h3", "mono", item.tokenId), note("chat · " + item.audience), note("创建于 " + dateText(item.createdAt)));
      state.append(el("strong", "", item.revoked ? "已撤销" : item.expiresAt <= Date.now() ? "已过期" : "有效"), note("到期于 " + dateText(item.expiresAt)));
      const revoke = button("撤销 Key", () => { if (current() && ticket === renderEpoch && available()) void mutate(item.tokenId); }); revoke.dataset.revoked = String(item.revoked); revoke.disabled = item.revoked;
      row.append(copy, state, revoke); content.append(row);
    }
    controls();
  }
  async function read() {
    const ticket = ++epoch; loading = true; controls();
    try { const value = tokens(await ctx.request(endpoint), owner!); if (!current() || ticket !== epoch) return; rows = value; locked = false; message.textContent = ""; render(); }
    catch { if (current() && ticket === epoch) { locked = true; rows = []; renderEpoch++; scrub(content); message.textContent = "Key 读取失败，请重新读取；不会重发上次操作。"; } }
    finally { if (current() && ticket === epoch) { loading = false; controls(); } }
  }
  async function refresh() { if (!current() || operator || !owner || busy()) return; clearSecret(); await read(); }
  async function mutate(tokenId?: string) {
    if (!current() || operator || !owner || locked || busy() || !available()) return;
    if (tokenId && !rows.some(row => row.tokenId === tokenId && !row.revoked)) return;
    clearSecret(); acting = true; controls(); const ticket = ++epoch;
    try {
      ctx.guard();
      const value = await ctx.request(tokenId ? endpoint + "/" + encodeURIComponent(tokenId) : endpoint, tokenId ? { method: "DELETE" } : { method: "POST", body: {} });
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
