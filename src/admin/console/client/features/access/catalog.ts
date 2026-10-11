import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status, tableScroll } from "../../ui/dom.ts";

type Row = { ownerAccountId: string; ownerDisplayName: string; agentId: string; name: string; enabled: boolean; pzoneAccess: string };
const pzone: Record<string, string> = { off: "PZone 关闭", registered: "PZone 登录可见", public: "PZone 公开" };

/** Read-only grant catalog: every enabled account's Agents with how many groups they are granted to. Grants are edited per group. */
export function createAgentCatalogPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), header = el("header", "page-head"), list = el("div"), message = status();
  node.dataset.design = "v2";
  let disposed = false, loading = false, epoch = 0;
  const identity = ctx.session.user?.userId, operator = ctx.session.operator;
  function dispose() { disposed = true; epoch++; node.replaceChildren(); }
  function current() {
    if (disposed) return false;
    if (!ctx.isCurrent() || operator !== ctx.session.operator || identity !== ctx.session.user?.userId) { dispose(); return false; }
    return operator;
  }
  async function load() {
    if (!current() || loading) return;
    const ticket = ++epoch; loading = true;
    try {
      const [catalog, groups] = await Promise.all([ctx.request("/agent-catalog"), ctx.request("/groups")]);
      if (!current() || ticket !== epoch) return;
      const rows = ((catalog as { agents?: Row[] } | null)?.agents ?? []);
      if (!Array.isArray(groups)) throw new Error("Invalid response");
      const counts = new Map<string, number>();
      const details = await Promise.all((groups as Array<{ groupId: string }>).map(group => ctx.request("/groups/" + encodeURIComponent(group.groupId)).catch(() => null)));
      if (!current() || ticket !== epoch) return;
      for (const detail of details) for (const grant of ((detail as { agents?: Array<{ ownerAccountId: string; agentId: string }> } | null)?.agents ?? [])) {
        const key = grant.ownerAccountId + "\0" + grant.agentId; counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      message.textContent = ""; render(rows, counts);
    } catch { if (current() && ticket === epoch) message.textContent = "Agent 目录读取失败，请重新读取。"; }
    finally { if (ticket === epoch) loading = false; }
  }
  function render(rows: Row[], counts: Map<string, number>) {
    list.replaceChildren();
    const panel = el("section", "panel"), title = el("div", "panel-title");
    title.append(el("h2", "", "Agent 目录"), el("span", "", "只显示名称、所有者与状态；授权在“用户组”中按组设置。")); panel.append(title);
    const table = el("table", "agents-table fluid"), head = el("tr"); for (const label of ["Agent", "所有者", "状态", "PZone", "授权给"]) head.append(el("th", "", label)); table.append(head);
    for (const row of rows) {
      const tr = el("tr"), granted = counts.get(row.ownerAccountId + "\0" + row.agentId) ?? 0;
      tr.append(el("td", "", row.name), el("td", "", row.ownerDisplayName), el("td", "", row.enabled ? "已启用" : "已停用"), el("td", "", pzone[row.pzoneAccess] ?? row.pzoneAccess), el("td", "", granted + " 个用户组")); table.append(tr);
    }
    panel.append(tableScroll(table)); if (!rows.length) panel.append(note("尚无可授权的 Agent。"));
    list.append(panel);
  }
  header.append((() => { const wrap = el("div"); wrap.append(el("h1", "", "Agent 目录"), note("平台上所有启用帐号的 Agent；成员始终使用所有者的当前版本。")); return wrap; })());
  if (operator) {
    const actions = el("div", "buttons"); actions.append(button("管理平台 Agent", () => { if (current()) ctx.navigate("#access/agents/manage"); }), button("创建平台 Agent", () => { if (current()) ctx.navigate("#agents/new"); }, "button primary"), button("重新读取", () => { void load(); }));
    header.append(actions); node.append(header, message, list);
  } else node.append(header, note("仅平台操作者可查看 Agent 目录。"));
  return { node, isDirty: () => false, isBusy: () => loading, refresh: async () => { await load(); }, beforeLeave: async () => !(loading && current()), dispose };
}
