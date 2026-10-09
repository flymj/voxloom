import type { FeatureContext, FeaturePage } from "../types.ts";
import { agentWorkspaceHash } from "../../core/routes.ts";
import { button, el, status } from "../../ui/dom.ts";
import { loadAgents, parseAgent, type AgentRecord } from "../agents/model.ts";
import {
  applyPatch, failureOf, formatTime, loadRevision, loadRevisions, restoreRevision, sendMessage, sourceLabel, summarizeKeys, TEXT_LIMIT,
  type ChangeItem, type ChatTurn, type Proposal, type RevisionRow,
} from "./model.ts";
import { createTrialPanel, type TrialOptions } from "./trial.ts";
import { renderDefinition, renderItems, renderSkipped } from "./view.ts";

interface Bubble { role: "user" | "assistant" | "error"; text: string }
interface Draft extends Proposal { checked: Set<string>; stale: boolean; reviewed: boolean }
interface RestoreDraft { revision: number; items: ChangeItem[]; checked: Set<string> }

/** Console page 「配置助手」: chat, proposal card with guarded apply, and revision history with restore. Memory-only conversation. */
export function createAgentAssistantPage(ctx: FeatureContext, agentId: string, trialOptions: TrialOptions = {}): FeaturePage {
  const node = el("section", "page assistant-page"); node.dataset.design = "v2";
  const header = el("header", "page-head"), identity = el("div"), title = el("h1", "", "配置助手"), summary = el("p", "hint");
  identity.append(title, summary);
  const tools = el("div", "buttons");
  tools.append(button("返回工作区", () => { if (live()) ctx.navigate(agentWorkspaceHash(agentId)); }), button("重新读取", () => { void reload(); }));
  header.append(identity, tools);
  const message = status(), notice = el("div", "assistant-notice");
  const chatPanel = el("section", "panel form-panel"), proposalHost = el("section", "panel form-panel assistant-proposal"), historyPanel = el("section", "panel form-panel");
  chatPanel.setAttribute("aria-label", "对话"); proposalHost.setAttribute("aria-label", "修改提议"); historyPanel.setAttribute("aria-label", "版本记录");
  const log = el("div", "assistant-log"); log.setAttribute("role", "log"); log.setAttribute("aria-live", "polite");
  const composer = el("textarea"); composer.id = "assistant-input"; composer.name = "assistant-input"; composer.rows = 3; composer.maxLength = TEXT_LIMIT;
  composer.setAttribute("aria-label", "告诉配置助手您想怎么调整这个 Agent"); composer.placeholder = "例如：把回答语气改得更简洁。Enter 发送，Shift+Enter 换行。";
  const sendButton = button("发送", () => { void send(); }, "button primary");
  const composerRow = el("div", "assistant-composer"); composerRow.append(composer, sendButton);
  chatPanel.append(el("h2", "", "对话"), note0("助手只给出可审阅的修改提议，不会自行写入；对话仅保存在本页面内存中。"), log, composerRow);
  const historyHost = el("div"), viewHost = el("div"), restoreHost = el("div");
  historyPanel.append(el("h2", "", "版本记录"), historyHost, viewHost, restoreHost);
  const trial = createTrialPanel(ctx, trialOptions, () => [...bubbles].reverse().find(bubble => bubble.role === "user")?.text ?? "");
  node.append(header, message, notice, chatPanel, proposalHost, trial.node, historyPanel);
  function note0(text: string) { return el("p", "hint", text); }

  let disposed = false, epoch = 0, agent: AgentRecord | undefined;
  let bubbles: Bubble[] = [], proposal: Draft | null = null, revisions: RevisionRow[] | null = null, revisionsError = "";
  let viewing: { revision: number; definition: Record<string, unknown> } | null = null, restoring: RestoreDraft | null = null;
  let sending = false, applying = false, restoreBusy = false, loading = false, conflict = false, skippedAfterRestore: string[] = [];
  const live = () => !disposed && ctx.isCurrent();
  const busy = () => sending || applying || restoreBusy || loading;
  const say = (text: string) => { message.textContent = text; };

  // ---------------------------------------------------------------- rendering
  function renderHeader() {
    title.textContent = agent ? `配置助手 · ${agent.displayName}` : "配置助手";
    summary.textContent = agent ? `${agent.agentId} · 当前版本 revision ${agent.revision}` : "正在读取 Agent…";
    sendButton.disabled = !agent || sending || applying || restoreBusy;
    trial.setAgent(agent);
  }
  function renderNotice() {
    notice.replaceChildren();
    if (!conflict) return;
    const box = el("div", "message assistant-conflict"); box.setAttribute("role", "alert");
    box.append(el("p", "", "Agent 已被修改，当前页面基于旧版本。请重新读取最新版本；已有的提议会保留，但需要您重新核对后才能应用。"),
      withLabel(button("重新读取", () => { void reload(); }, "button primary"), "重新读取 Agent 最新版本"));
    notice.append(box);
  }
  function renderLog() {
    log.replaceChildren();
    if (bubbles.length === 0 && !sending) log.append(el("p", "hint", "还没有对话。描述您想怎么调整这个 Agent，例如「把指令改得更简洁」。"));
    for (const bubble of bubbles) {
      const row = el("div", `assistant-bubble ${bubble.role}`);
      row.append(el("span", "assistant-who", bubble.role === "user" ? "您" : bubble.role === "assistant" ? "助手" : "提示"), el("div", "assistant-text", bubble.text));
      log.append(row);
    }
    if (sending) { const row = el("div", "assistant-bubble assistant pending"); row.append(el("span", "assistant-who", "助手"), el("div", "assistant-text", "助手正在思考…")); log.append(row); }
    log.scrollTop = 1e9;
  }
  const confirmItems = (items: readonly ChangeItem[]) => items.filter(item => item.tier === "confirm");
  const allConfirmed = (items: readonly ChangeItem[], checked: ReadonlySet<string>) => confirmItems(items).every(item => checked.has(item.key));
  const applicable = (draft: Draft) => allConfirmed(draft.items, draft.checked) && (!draft.stale || draft.reviewed);
  function renderProposal() {
    proposalHost.replaceChildren();
    proposalHost.hidden = proposal === null;
    if (!proposal) return;
    const draft = proposal, head = el("h2", "", "修改提议");
    proposalHost.append(head);
    if (draft.rationale) proposalHost.append(el("p", "assistant-rationale", draft.rationale));
    if (draft.stale) proposalHost.append(el("p", "message", "Agent 已更新到新版本，这份提议是基于旧版本生成的。请重新核对，或重新发送需求。"));
    const apply = button("应用修改", () => { void applyProposal(); }, "button primary");
    const refresh = () => { apply.disabled = busy() || !applicable(draft); };
    if (draft.items.length > 0) {
      proposalHost.append(renderItems(draft.items, { idPrefix: "proposal", checked: draft.checked, disabled: applying, toggle: (key, value) => { if (value) draft.checked.add(key); else draft.checked.delete(key); refresh(); } }));
    } else proposalHost.append(el("p", "hint", "这份提议没有可应用的修改。"));
    const skipped = renderSkipped(draft.skipped); if (skipped) proposalHost.append(skipped);
    const actions = el("div", "buttons");
    if (draft.stale) {
      const label = el("label", "check-row"), box = el("input"); box.type = "checkbox"; box.id = "proposal-reviewed"; box.name = box.id; box.checked = draft.reviewed; box.disabled = applying;
      box.setAttribute("aria-label", "我已按最新版本重新核对此提议");
      box.addEventListener("change", () => { draft.reviewed = box.checked; refresh(); });
      label.append(box, el("span", "", "我已按最新版本重新核对此提议")); proposalHost.append(label);
    }
    const discard = button("放弃", () => { if (applying) return; proposal = null; say("已放弃这份提议。"); renderProposal(); });
    discard.disabled = applying;
    if (draft.items.length === 0) apply.disabled = true; else refresh();
    actions.append(apply, discard); proposalHost.append(actions);
    if (confirmItems(draft.items).length > 0) proposalHost.append(el("p", "hint", "标记「需要确认」的项目会扩大 Agent 的能力或成本，须逐项勾选后才能应用。"));
  }
  function renderHistory() {
    historyHost.replaceChildren();
    if (revisions === null) { historyHost.append(el("p", "hint", revisionsError || "正在读取版本记录…")); return; }
    if (revisionsError) historyHost.append(el("p", "message", revisionsError));
    if (revisions.length === 0) { historyHost.append(el("p", "hint", "暂无版本记录。")); return; }
    const list = el("ul", "assistant-revisions");
    for (const row of revisions) {
      const item = el("li", "assistant-revision"), head = el("div", "assistant-item-head");
      const isCurrent = agent !== undefined && row.revision === agent.revision;
      head.append(el("strong", "", `revision ${row.revision}`), ...(isCurrent ? [el("span", "tag scope", "当前")] : []), el("span", "tag", sourceLabel(row.source)), el("span", "hint", formatTime(row.createdAt)));
      item.append(head, el("p", "hint", "改动：" + summarizeKeys(row.changedKeys)));
      const actions = el("div", "buttons");
      actions.append(withLabel(button("查看", () => { void view(row.revision); }, "button small"), `查看 revision ${row.revision} 的配置`));
      if (!isCurrent) actions.append(withLabel(button("恢复到此版本", () => { void restore(row.revision); }, "button small"), `恢复到 revision ${row.revision}`));
      item.append(actions); list.append(item);
    }
    historyHost.append(list);
  }
  function renderView() {
    viewHost.replaceChildren();
    if (!viewing) return;
    const box = el("div", "assistant-view");
    box.append(el("h3", "", `revision ${viewing.revision}（只读）`), renderDefinition(viewing.definition), withLabel(button("关闭", () => { viewing = null; renderView(); }, "button small"), "关闭版本查看"));
    viewHost.append(box);
  }
  function renderRestore() {
    restoreHost.replaceChildren();
    if (skippedAfterRestore.length > 0 && !restoring) { const skipped = renderSkipped(skippedAfterRestore); if (skipped) restoreHost.append(skipped); }
    if (!restoring) return;
    const draft = restoring, box = el("div", "assistant-restore");
    box.append(el("h3", "", `恢复到 revision ${draft.revision} 需要确认`), el("p", "hint", "恢复会生成一个新版本。以下项目会扩大能力，请逐项勾选。"));
    const go = button("确认并恢复", () => { void restoreWith(draft); }, "button primary");
    const refresh = () => { go.disabled = restoreBusy || !allConfirmed(draft.items, draft.checked); };
    box.append(renderItems(draft.items, { idPrefix: "restore", checked: draft.checked, disabled: restoreBusy, toggle: (key, value) => { if (value) draft.checked.add(key); else draft.checked.delete(key); refresh(); } }));
    const cancel = button("取消恢复", () => { if (restoreBusy) return; restoring = null; renderRestore(); });
    refresh(); const actions = el("div", "buttons"); actions.append(go, cancel); box.append(actions);
    restoreHost.append(box);
  }
  function renderAll() { renderHeader(); renderNotice(); renderLog(); renderProposal(); renderHistory(); renderView(); renderRestore(); }
  function withLabel<T extends HTMLElement>(control: T, label: string): T { control.setAttribute("aria-label", label); return control; }

  // ---------------------------------------------------------------- loading
  async function readAgent(): Promise<boolean> {
    const list = await loadAgents(ctx.request);
    if (!live()) return false;
    const found = list.find(row => row.agentId === agentId);
    if (!found) { say("未找到这个 Agent，或当前身份无权读取。"); agent = undefined; return false; }
    agent = found; return true;
  }
  async function readRevisions() {
    try { const rows = await loadRevisions(ctx.request, agentId); if (live()) { revisions = rows; revisionsError = ""; } }
    catch (error) { if (live()) revisionsError = "版本记录读取失败：" + failureOf(error).text; }
    if (live()) renderHistory();
  }
  async function load() {
    if (!live() || loading) return;
    const ticket = ++epoch; loading = true;
    try {
      const ok = await readAgent();
      if (!live() || ticket !== epoch) return;
      if (ok) say("");
      renderHeader();
      if (ok) await readRevisions();
    } catch (error) { if (live() && ticket === epoch) say("Agent 读取失败：" + failureOf(error).text); }
    finally { if (ticket === epoch) loading = false; }
    if (live()) renderAll();
  }
  /** 「重新读取」: refresh the Agent and history, keep the proposal but make it stale and clear its checks. */
  async function reload() {
    if (!live() || sending || applying || restoreBusy) return;
    loading = true; say("正在重新读取…");
    try {
      const ok = await readAgent();
      if (!live()) return;
      if (!ok) return;
      conflict = false;
      if (proposal) { proposal.stale = true; proposal.reviewed = false; proposal.checked.clear(); }
      if (restoring) restoring = null;
      say(`已重新读取，当前版本 revision ${agent!.revision}。` + (proposal ? "已保留的提议需要重新核对后才能应用，也可以重新发送需求。" : ""));
      await readRevisions();
    } catch (error) { if (live()) say("重新读取未完成：" + failureOf(error).text); }
    finally { loading = false; if (live()) renderAll(); }
  }

  // ---------------------------------------------------------------- chat
  async function send() {
    if (!live() || !agent || busy()) return;
    const text = composer.value.trim();
    if (!text) { say("请先输入想怎么调整这个 Agent。"); return; }
    const history: ChatTurn[] = bubbles.flatMap(bubble => bubble.role === "error" ? [] : [{ role: bubble.role, text: bubble.text }]);
    bubbles.push({ role: "user", text }); composer.value = ""; sending = true; say("助手正在思考…"); renderLog(); renderHeader(); renderProposal();
    const ticket = epoch;
    try {
      const outcome = await sendMessage(ctx.request, agentId, { expectedRevision: agent.revision, history, message: text });
      if (!live() || ticket !== epoch) return;
      bubbles.push({ role: "assistant", text: outcome.reply });
      if (outcome.proposal) { proposal = { ...outcome.proposal, checked: new Set(), stale: false, reviewed: false }; say("助手给出了一份修改提议，请在下方审阅。"); }
      else say("");
    } catch (error) {
      if (!live() || ticket !== epoch) return;
      const failure = failureOf(error);
      bubbles.push({ role: "error", text: failure.text }); if (failure.conflict) conflict = true;
      say(failure.text);
    } finally { sending = false; }
    if (live()) renderAll();
  }
  composer.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); void send(); }
  });

  // ---------------------------------------------------------------- apply
  async function applyProposal() {
    const draft = proposal;
    if (!live() || !agent || !draft || busy() || !applicable(draft)) return;
    const acknowledged = confirmItems(draft.items).filter(item => draft.checked.has(item.key)).map(item => item.key);
    applying = true; say("正在应用修改…"); renderHeader(); renderProposal();
    try {
      const result = await applyPatch(ctx.request, agentId, { expectedRevision: agent.revision, patch: draft.patch, acknowledged });
      if (!live()) return;
      agent = parseAgent(result.agent); proposal = null; conflict = false;
      say(`已生成 revision ${agent.revision}`);
      bubbles.push({ role: "assistant", text: `已应用修改，生成 revision ${agent.revision}。` });
      applying = false; renderAll(); await readRevisions();
    } catch (error) {
      if (!live()) return;
      const failure = failureOf(error);
      if (failure.code === "confirmation_required" && failure.items && proposal === draft) {
        draft.items = failure.items; draft.checked = new Set(); draft.reviewed = false;
      }
      if (failure.conflict) conflict = true;
      say(failure.text);
    } finally { applying = false; }
    if (live()) renderAll();
  }

  // ---------------------------------------------------------------- history actions
  async function view(revision: number) {
    if (!live()) return;
    say(`正在读取 revision ${revision}…`);
    try { const definition = await loadRevision(ctx.request, agentId, revision); if (!live()) return; viewing = { revision, definition }; say(""); }
    catch (error) { if (live()) say("版本读取失败：" + failureOf(error).text); }
    if (live()) renderView();
  }
  async function restore(revision: number) {
    if (!live() || !agent || busy()) return;
    const answer = await ctx.dialogs.ask("恢复到此版本", `将以 revision ${revision} 的配置生成一个新版本，现有版本记录保留。Agent 的类型、远端标识、A2A 连接和启用状态不会改变。`, [["cancel", "取消"], ["yes", "确认恢复"]] as const, "cancel");
    if (answer !== "yes" || !live()) return;
    await restoreWith({ revision, items: [], checked: new Set() }, true);
  }
  async function restoreWith(draft: RestoreDraft, first = false) {
    if (!live() || !agent || restoreBusy) return;
    const acknowledged = first ? [] : confirmItems(draft.items).filter(item => draft.checked.has(item.key)).map(item => item.key);
    restoreBusy = true; skippedAfterRestore = []; say(`正在恢复到 revision ${draft.revision}…`); renderHeader(); renderRestore();
    try {
      const result = await restoreRevision(ctx.request, agentId, { revision: draft.revision, expectedRevision: agent.revision, acknowledged });
      if (!live()) return;
      agent = parseAgent(result.agent); restoring = null; conflict = false; skippedAfterRestore = result.skipped;
      say(`已恢复到 revision ${draft.revision}，生成 revision ${agent.revision}`);
      if (proposal) { proposal.stale = true; proposal.reviewed = false; proposal.checked.clear(); }
      restoreBusy = false; renderAll(); await readRevisions();
    } catch (error) {
      if (!live()) return;
      const failure = failureOf(error);
      if (failure.code === "confirmation_required" && failure.items) restoring = { revision: draft.revision, items: failure.items, checked: new Set() };
      if (failure.conflict) conflict = true;
      say(failure.text);
    } finally { restoreBusy = false; }
    if (live()) renderAll();
  }

  function dispose() { disposed = true; epoch++; trial.dispose(); node.replaceChildren(); }
  renderAll();
  return {
    node,
    isDirty: () => live() && (proposal !== null || composer.value.trim() !== ""),
    isBusy: () => live() && busy(),
    async beforeLeave() {
      if (!live()) return true;
      if (busy()) return false;
      if (proposal === null && composer.value.trim() === "") return true;
      const answer = await ctx.dialogs.ask("离开配置助手", "未应用的修改提议和输入内容将丢失，确定离开？", [["stay", "留在此页"], ["leave", "放弃并离开"]] as const, "stay");
      return answer === "leave" || !live();
    },
    async refresh() { await load(); },
    dispose,
  };
}
