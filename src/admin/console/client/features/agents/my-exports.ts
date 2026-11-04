import type { FeatureContext } from "../types.ts";
import { button, el, note, status, tableScroll } from "../../ui/dom.ts";
import { statusBadge, relativeTime } from "../../ui/index.ts";
import { exportError, MISSING_LABEL, parseExports, STATE_KIND, STATE_LABEL, type ExportView } from "./export-model.ts";

const API = "/api/auth/v1/agent-exports";

/** 「我的导出」: the account's Agent exports with their state and a 撤回 action while the operator has not imported them. */
export function createMyExportsSection(ctx: FeatureContext) {
  const node = el("section", "account-section acct-section"), body = el("div"), message = status();
  node.id = "personal-agent-exports";
  node.append(el("h2", "", "我的导出"), note("你导出给 operator 的 Agent 快照。operator 导入前可以撤回，撤回会同时收回随包开放的知识库。"), message, body);
  const owner = ctx.session.user?.userId;
  let disposed = false, loading = false, acting = false, epoch = 0, rows: ExportView[] = [];
  const live = () => !disposed && ctx.isCurrent() && ctx.session.user?.userId === owner;

  function render() {
    body.replaceChildren();
    if (rows.length === 0) { body.append(note("还没有导出过 Agent。在 Agent 编辑页点「导出给 operator」。")); return; }
    const table = el("table", "agents-table fluid"), head = el("tr");
    for (const label of ["Agent", "状态", "提交", "缺项", "知识库", ""]) head.append(el("th", "", label));
    table.append(head);
    for (const row of rows) {
      const tr = el("tr"), state = el("td"), actions = el("td");
      state.append(statusBadge(STATE_KIND[row.state], STATE_LABEL[row.state]));
      if (row.state === "rejected" && row.reason) state.append(" ", el("span", "vr-muted", row.reason));
      if (row.state === "imported" && row.platformAgentId) state.append(" ", el("span", "vr-muted", `平台 Agent ${row.platformAgentId}`));
      if (row.state === "submitted") actions.append(button("撤回", () => { void withdraw(row); }, "button small"));
      for (const control of actions.querySelectorAll("button")) control.disabled = acting;
      tr.append(el("td", "", row.displayName), state, el("td", "", row.createdAt ? relativeTime(row.createdAt) : ""),
        el("td", "", row.missing.length ? row.missing.map(m => `${MISSING_LABEL[m.kind]}（${m.id}）`).join("；") : "—"),
        el("td", "", row.knowledge.length ? `${row.knowledge.length} 个` : "未带"), actions);
      table.append(tr);
    }
    body.append(tableScroll(table));
  }
  async function refresh() {
    if (!live() || loading) return;
    const ticket = ++epoch; loading = true;
    try {
      const value = await ctx.request(API);
      if (!live() || ticket !== epoch) return;
      rows = parseExports(value); message.textContent = ""; render();
    } catch (error) { if (live() && ticket === epoch) message.textContent = exportError(error); }
    finally { if (ticket === epoch) loading = false; }
  }
  async function withdraw(row: ExportView) {
    if (!live() || acting) return;
    const answer = await ctx.dialogs.ask("撤回导出？", `「${row.displayName}」还没有被导入，撤回后 operator 将无法导入${row.knowledge.length ? "，随包开放的知识库也会同时收回" : ""}。`, [["cancel", "保留"], ["confirm", "撤回"]], "cancel");
    if (answer !== "confirm" || !live()) return;
    acting = true; render();
    try { await ctx.request(`${API}/${encodeURIComponent(row.exportId)}/withdraw`, { method: "POST", body: {} }); if (live()) { message.textContent = ""; } }
    catch (error) { if (live()) message.textContent = exportError(error); }
    finally { acting = false; if (live()) await refresh(); }
  }
  return { node, refresh, isBusy: () => loading || acting, dispose() { disposed = true; epoch++; rows = []; node.replaceChildren(); } };
}
