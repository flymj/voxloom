import type { FeatureContext } from "../types.ts";
import { button, el } from "../../ui/dom.ts";
import { drawer, type Drawer } from "../../ui/index.ts";
import { parseAgent, type AgentRecord } from "../agents/model.ts";
import { failureOf, fieldLabel, formatTime, loadRevision, loadRevisions, restoreRevision, sourceLabel, summarizeKeys, type ChangeItem, type RevisionRow } from "./model.ts";
import { renderDefinition, renderItems, renderSkipped } from "./view.ts";

/**
 * 「历史」 dropdown of the Agent editor header: the revision list with 查看, and from the read-only view 恢复到此版本
 * (with the same confirmation rules the assistant page had). Rows load on first open.
 */
export function createAgentHistory(ctx: FeatureContext, agentId: string, hooks: { current(): AgentRecord | undefined; onAgentChanged(agent: AgentRecord, note?: string): void }) {
  const node = el("div", "va-history"), toggle = button("历史", () => { menu.hidden = !menu.hidden; if (!menu.hidden && revisions === null) void refresh(); }, "button");
  toggle.setAttribute("aria-haspopup", "true");
  const menu = el("div", "va-history-menu"); menu.hidden = true; menu.setAttribute("aria-label", "版本记录");
  const note = el("p", "hint"), list = el("div"), skippedHost = el("div");
  menu.append(note, list, skippedHost); node.append(toggle, menu);
  let revisions: RevisionRow[] | null = null, error = "", disposed = false, busy = false, view: Drawer | null = null;
  const live = () => !disposed && ctx.isCurrent();
  const label = <T extends HTMLElement>(control: T, text: string): T => { control.setAttribute("aria-label", text); return control; };

  function render() {
    list.replaceChildren(); note.textContent = revisions === null ? (error || "正在读取版本记录…") : error || (revisions.length ? "" : "暂无版本记录。");
    if (revisions === null || revisions.length === 0) return;
    const current = hooks.current()?.revision;
    const ul = el("ul", "assistant-revisions");
    for (const row of revisions) {
      const item = el("li", "assistant-revision"), head = el("div", "assistant-item-head");
      head.append(el("strong", "", `revision ${row.revision}`), ...(row.revision === current ? [el("span", "tag scope", "当前")] : []), el("span", "tag", sourceLabel(row.source)), el("span", "hint", formatTime(row.createdAt)));
      item.append(head, el("p", "hint", "改动：" + summarizeKeys(row.changedKeys)), label(button("查看", () => { void open(row.revision); }, "button small"), `查看 revision ${row.revision} 的配置`));
      ul.append(item);
    }
    list.append(ul);
  }
  async function refresh() {
    if (!live()) return;
    try { const rows = await loadRevisions(ctx.request, agentId); if (live()) { revisions = rows; error = ""; } }
    catch (cause) { if (live()) error = "版本记录读取失败：" + failureOf(cause).text; }
    if (live()) render();
  }
  async function open(revision: number) {
    if (!live() || view) return;
    let definition: Record<string, unknown>;
    try { definition = await loadRevision(ctx.request, agentId, revision); } catch (cause) { if (live()) { error = "版本读取失败：" + failureOf(cause).text; render(); } return; }
    if (!live()) return;
    const panel = drawer({ title: `revision ${revision}（只读）`, width: 560, onClose: () => { view = null; } }); view = panel;
    const body = el("div"), restoreHost = el("div"), message = el("p", "message");
    body.append(renderDefinition(definition), message, restoreHost); panel.body.append(body);
    const isCurrent = hooks.current()?.revision === revision;
    if (!isCurrent) panel.footer.append(label(button("恢复到此版本", () => { void restore(revision, panel, message, restoreHost); }, "button primary"), `恢复到 revision ${revision}`));
    panel.footer.append(button("关闭", () => panel.close()));
  }
  async function restore(revision: number, panel: Drawer, message: HTMLElement, host: HTMLElement) {
    const agent = hooks.current();
    if (!live() || !agent || busy) return;
    const answer = await ctx.dialogs.ask("恢复到此版本", `将以 revision ${revision} 的配置生成一个新版本，现有版本记录保留。Agent 的类型、远端标识、A2A 连接和启用状态不会改变。`, [["cancel", "取消"], ["yes", "确认恢复"]] as const, "cancel");
    if (answer !== "yes" || !live()) return;
    await run(revision, [], panel, message, host);
  }
  async function run(revision: number, acknowledged: string[], panel: Drawer, message: HTMLElement, host: HTMLElement) {
    const agent = hooks.current();
    if (!live() || !agent || busy) return;
    busy = true; panel.setBusy(true); message.textContent = `正在恢复到 revision ${revision}…`;
    try {
      const result = await restoreRevision(ctx.request, agentId, { revision, expectedRevision: agent.revision, acknowledged });
      if (!live()) return;
      const next = parseAgent(result.agent);
      busy = false; panel.setBusy(false); panel.close();
      skippedHost.replaceChildren(...(result.skipped.length ? [renderSkipped(result.skipped)!] : []));
      note.textContent = `已恢复到 revision ${revision}，生成 revision ${next.revision}`;
      hooks.onAgentChanged(next, result.skipped.length ? "未恢复的字段需在编辑器中修改：" + result.skipped.map(fieldLabel).join("、") + "。" : ""); await refresh();
      note.textContent = `已恢复到 revision ${revision}，生成 revision ${next.revision}`;
    } catch (cause) {
      if (!live()) return;
      const failure = failureOf(cause);
      message.textContent = failure.text;
      if (failure.code === "confirmation_required" && failure.items) {
        const draft = { items: failure.items, checked: new Set<string>() };
        host.replaceChildren();
        const go = button("确认并恢复", () => { void run(revision, failure.items!.filter(item => item.tier === "confirm" && draft.checked.has(item.key)).map(item => item.key), panel, message, host); }, "button primary");
        const refreshGo = () => { go.disabled = busy || !draft.items.filter(item => item.tier === "confirm").every(item => draft.checked.has(item.key)); };
        host.append(el("h3", "", `恢复到 revision ${revision} 需要确认`), el("p", "hint", "恢复会生成一个新版本。以下项目会扩大能力，请逐项勾选。"),
          renderItems(draft.items, { idPrefix: "restore", checked: draft.checked, toggle: (key, value) => { if (value) draft.checked.add(key); else draft.checked.delete(key); refreshGo(); } }), go);
        refreshGo();
      }
    } finally { busy = false; if (live()) panel.setBusy(false); }
  }
  render();
  return {
    node, refresh,
    dispose() { disposed = true; view?.close(); node.replaceChildren(); },
  };
}
