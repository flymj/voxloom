import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, status } from "../../ui/dom.ts";
import { loadAgents, parseAgent, type AgentRecord } from "../agents/model.ts";
import { applyPatch, failureOf, sendMessage, TEXT_LIMIT, type ChangeItem, type ChatTurn, type Proposal } from "./model.ts";
import { createTrialPanel, type TrialOptions } from "./trial.ts";
import { renderItems, renderSkipped } from "./view.ts";

interface Bubble { role: "user" | "assistant" | "error"; text: string }
interface Draft extends Proposal { checked: Set<string>; stale: boolean; reviewed: boolean }

/**
 * Content of the 「配置助手」 drawer: conversation on the left, the proposed diff with guarded apply on the right, and the
 * 试运行对比 fold below. Revision history lives in the editor header (history.ts). Memory-only conversation.
 * `onAgentChanged` fires after an apply so the host can refresh the editor and the history list.
 */
export function createAgentAssistantPage(ctx: FeatureContext, agentId: string, trialOptions: TrialOptions = {}, hooks: { onAgentChanged?(agent: AgentRecord): void } = {}): FeaturePage {
  const node = el("section", "assistant-page assistant-drawer"); node.dataset.design = "v2";
  const summary = el("p", "hint assistant-summary");
  const message = status(), notice = el("div", "assistant-notice");
  const chatPanel = el("section", "assistant-col"), proposalHost = el("section", "assistant-col assistant-proposal");
  chatPanel.setAttribute("aria-label", "对话"); proposalHost.setAttribute("aria-label", "修改提议");
  const columns = el("div", "assistant-columns"); columns.append(chatPanel, proposalHost);
  const log = el("div", "assistant-log"); log.setAttribute("role", "log"); log.setAttribute("aria-live", "polite");
  const composer = el("textarea"); composer.id = "assistant-input"; composer.name = "assistant-input"; composer.rows = 3; composer.maxLength = TEXT_LIMIT;
  composer.setAttribute("aria-label", "告诉配置助手您想怎么调整这个 Agent"); composer.placeholder = "例如：把回答语气改得更简洁。Enter 发送，Shift+Enter 换行。";
  const sendButton = button("发送", () => { void send(); }, "button primary");
  const composerRow = el("div", "assistant-composer"); composerRow.append(composer, sendButton);
  chatPanel.append(el("h2", "", "对话"), note0("助手只给出可审阅的修改提议，不会自行写入；对话仅保存在本页面内存中。"), log, composerRow);
  const trial = createTrialPanel(ctx, trialOptions, () => [...bubbles].reverse().find(bubble => bubble.role === "user")?.text ?? "");
  node.append(summary, message, notice, columns, trial.node);
  function note0(text: string) { return el("p", "hint", text); }

  let disposed = false, epoch = 0, agent: AgentRecord | undefined;
  let bubbles: Bubble[] = [], proposal: Draft | null = null;
  let sending = false, applying = false, loading = false, conflict = false;
  const live = () => !disposed && ctx.isCurrent();
  const busy = () => sending || applying || loading;
  const say = (text: string) => { message.textContent = text; };

  // ---------------------------------------------------------------- rendering
  function renderHeader() {
    summary.textContent = agent ? `配置助手 · ${agent.displayName} · 当前版本 revision ${agent.revision}` : "正在读取 Agent…";
    sendButton.disabled = !agent || sending || applying;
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
    if (!proposal) { proposalHost.append(el("h2", "", "修改提议"), el("p", "hint", "助手给出修改提议后，会以对比的形式显示在这里，确认后再应用。")); return; }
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
  function renderAll() { renderHeader(); renderNotice(); renderLog(); renderProposal(); }
  function withLabel<T extends HTMLElement>(control: T, label: string): T { control.setAttribute("aria-label", label); return control; }

  // ---------------------------------------------------------------- loading
  async function readAgent(): Promise<boolean> {
    const list = await loadAgents(ctx.request);
    if (!live()) return false;
    const found = list.find(row => row.agentId === agentId);
    if (!found) { say("未找到这个 Agent，或当前身份无权读取。"); agent = undefined; return false; }
    agent = found; return true;
  }
  async function load() {
    if (!live() || loading) return;
    const ticket = ++epoch; loading = true;
    try {
      const ok = await readAgent();
      if (!live() || ticket !== epoch) return;
      if (ok) say("");
      renderHeader();
    } catch (error) { if (live() && ticket === epoch) say("Agent 读取失败：" + failureOf(error).text); }
    finally { if (ticket === epoch) loading = false; }
    if (live()) renderAll();
  }
  /** 「重新读取」: refresh the Agent and history, keep the proposal but make it stale and clear its checks. */
  async function reload() {
    if (!live() || sending || applying) return;
    loading = true; say("正在重新读取…");
    try {
      const ok = await readAgent();
      if (!live()) return;
      if (!ok) return;
      conflict = false;
      if (proposal) { proposal.stale = true; proposal.reviewed = false; proposal.checked.clear(); }
      say(`已重新读取，当前版本 revision ${agent!.revision}。` + (proposal ? "已保留的提议需要重新核对后才能应用，也可以重新发送需求。" : ""));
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
      applying = false; renderAll(); hooks.onAgentChanged?.(agent);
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
