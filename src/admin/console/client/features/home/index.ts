import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, select, status } from "../../ui/dom.ts";
import { describeError, emptyState, pageShell, relativeTime, statusBadge } from "../../ui/index.ts";
import { newCommandId } from "../../core/command-id.ts";
import { scrub, uuid } from "../personal-account/metadata.ts";
import { taskList, taskRehearsalMode, type TaskView } from "../personal-tasks/model.ts";
import { rehearsalBadge, rehearsalBanner } from "../personal-tasks/rehearsal.ts";
import { taskStatusBadge } from "../personal-tasks/badge-view.ts";
import { requesterBadge, taskLink } from "../personal-tasks/view.ts";
import { agentKey, homeAgents, type HomeAgent } from "./model.ts";

const maximumInput = 65536, recentLimit = 10, failureDays = 7;
const agentsPath = "/api/auth/v1/agents", tasksPath = "/api/auth/v1/personal-tasks";
const failure = (error: unknown): { status: number; code: string } => {
  const value = error && typeof error === "object" ? error as { status?: unknown; code?: unknown } : {};
  return { status: typeof value.status === "number" ? value.status : 0, code: typeof value.code === "string" ? value.code : "" };
};
const storageKey = (userId: string) => "voxloom.console.home-agent:" + userId;
const settle = <T>(promise: Promise<T>) => promise.then(value => ({ ok: true as const, value }), () => ({ ok: false as const }));
const generic = describeError(null).message;

/** What a waiting or failed task needs from its owner, in one row (spec 6.3). `approval` is set when one plain approval can be decided right here. */
export interface Need { task: TaskView; kind: string; text: string; approval: TaskView["approvals"][number] | null }
export function needOf(task: TaskView, now = Date.now()): Need | null {
  const pending = task.approvals.filter(item => item.state === "pending");
  if (pending.length) return { task, kind: "审批", text: pending[0]!.effect + (pending.length > 1 ? "（共 " + pending.length + " 项）" : ""), approval: pending.length === 1 ? pending[0]! : null };
  if (task.attention === "confirm" || task.state === "waiting_for_approval") return { task, kind: "确认", text: "有一项操作等待你确认", approval: null };
  if (task.attention === "reply" || task.state === "waiting_for_input") return { task, kind: "追问", text: (task.question ?? "助手在等你回复").split(/\r?\n/)[0]!.slice(0, 80), approval: null };
  if (task.attention === "account" || task.state === "waiting_for_account") return { task, kind: "授权", text: "需要先连接工作账号", approval: null };
  if (task.state === "failed" && now - task.createdAt < failureDays * 86_400_000) return { task, kind: "失败", text: "执行失败，可以查看原因或重新发起", approval: null };
  return null;
}

export function createHomePage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "feature-page vl-page vh-page participant-home"), message = status(), mode = el("div", "rehearsal-slot");
  node.setAttribute("data-slot", "home"); node.dataset.feature = "home";
  const owner = ctx.session.user?.userId, operator = ctx.session.operator;
  let disposed = false, submitting = false, acting = false, agents: HomeAgent[] = [], agentsState: "loading" | "ready" | "failed" = "loading", selected: string | null = null;
  let recent: TaskView[] | null = null, needs: Need[] | null = null, recentFailed = false, needsFailed = false, epoch = 0, updatedAt: number | null = null;
  let draft: { key: string; signature: string } | null = null;

  function current() { if (disposed) return false; if (!ctx.isCurrent() || ctx.session.user?.userId !== owner || ctx.session.operator !== operator) { dispose(); return false; } return true; }
  function dispose() { if (disposed) return; disposed = true; epoch++; shell.dispose(); scrub(node); }

  const shell = pageShell({
    title: "首页", subtitle: "交给助手一件事，进度和结果会保存在「我的任务」。",
    refresh: { onClick: () => { if (current() && !submitting && !acting) void refresh(); }, updatedAt: () => updatedAt },
  });
  const composeBox = el("section", "vh-compose"), needsBox = el("section", "vh-needs"), recentBox = el("section", "vh-recent"), body = el("div", "vh-body");
  body.append(needsBox, recentBox);
  node.append(shell.el, mode, message, composeBox, body);

  // One compact row: [助手 ▾] [这次要做什么……] [开始].
  const agentSelect = select("home-agent", [], ""); agentSelect.setAttribute("aria-label", "选择助手"); agentSelect.className = "vh-agent";
  const textarea = el("textarea", "vh-input"); textarea.id = "home-input"; textarea.name = "home-input"; textarea.rows = 1;
  textarea.setAttribute("placeholder", "这次要做什么……"); textarea.setAttribute("aria-label", "这次要做什么");
  const submitButton = button("开始", () => { void submit(); }, "button primary");
  const row = el("div", "vh-composer"), limit = el("p", "home-limit error"), example = button("", () => useExample(), "pick-prompt"), firstUse = el("div", "first-use");
  limit.hidden = true; example.hidden = true; firstUse.hidden = true;
  row.append(agentSelect, textarea, submitButton);
  composeBox.append(row, limit, example, firstUse);
  textarea.addEventListener("input", () => { if (current()) sync(); });
  textarea.addEventListener("keydown", (event: KeyboardEvent) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void submit(); } });
  agentSelect.addEventListener("change", () => { if (current()) choose(agentSelect.value); });

  const selectedAgent = () => agents.find(item => item.key === selected) ?? null;
  const overLimit = () => textarea.value.length > maximumInput;
  function sync() {
    const agent = selectedAgent(), empty = !textarea.value.trim();
    limit.hidden = !overLimit(); limit.textContent = overLimit() ? `内容不能超过 ${maximumInput} 个字符（现在 ${textarea.value.length} 个）。` : "";
    textarea.disabled = submitting; agentSelect.disabled = submitting || !agents.length;
    submitButton.disabled = submitting || !agent || empty || overLimit();
    const sample = agent?.profile?.example ?? "";
    example.hidden = !sample; example.textContent = sample ? "你可以问：" + sample : "";
  }
  function remember() { try { const store = window.localStorage; if (selected && owner) store.setItem(storageKey(owner), selected); } catch { /* A blocked store only forgets the choice. */ } }
  function recall(): string | null { try { const store = window.localStorage; return owner ? store.getItem(storageKey(owner)) : null; } catch { return null; } }
  function choose(key: string, persist = true) {
    if (!current() || submitting || !agents.some(item => item.key === key)) return;
    selected = key; if (persist) remember();
    agentSelect.value = key; sync();
  }
  function useExample() {
    const agent = selectedAgent(), sample = agent?.profile?.example ?? "";
    if (!current() || submitting || !sample) return;
    // An example never overwrites what the person has typed: it goes on a new line.
    textarea.value = textarea.value.trim() ? textarea.value.replace(/\s+$/u, "") + "\n" + sample : sample;
    sync(); textarea.focus();
  }

  function renderComposer() {
    scrub(firstUse); firstUse.replaceChildren();
    const ready = agentsState === "ready" && agents.length > 0;
    row.hidden = !ready; firstUse.hidden = ready;
    if (agentsState === "loading") { firstUse.append(note("正在读取可用的助手…")); return; }
    if (agentsState === "failed") { firstUse.append(note("助手列表暂时无法读取。", "hint error"), button("重新读取", () => { if (current() && !submitting) void refresh(); }, "button small")); return; }
    if (!agents.length) {
      firstUse.append(el("h3", "", "暂时没有可用的助手"), note("你的用户组还没有可以使用的助手，管理员开放后会出现在这里。想自己定制一个，可以在次级入口里创建与配置。"),
        button("管理 Agents", () => { if (current()) ctx.navigate("#agents"); }, "button text"));
      return;
    }
    agentSelect.replaceChildren();
    for (const agent of agents) {
      const option = el("option", "", agent.name + (agent.profile?.specialty ? " · " + agent.profile.specialty : "")); option.value = agent.key;
      if (agent.profile?.tagline) option.title = agent.profile.tagline;
      agentSelect.append(option);
    }
    agentSelect.value = selected ?? "";
  }

  // --- 需要你处理 -------------------------------------------------------------------------------------------------
  async function decide(need: Need, decision: "approve" | "reject") {
    const approval = need.approval;
    if (!current() || acting || submitting || !approval) return;
    acting = true; message.textContent = "正在提交…"; renderNeeds();
    try {
      await ctx.request(tasksPath + "/" + need.task.id + "/approvals/" + approval.approvalId, { method: "POST", body: { expectedRevision: approval.revision, decision } });
      acting = false; if (current()) { await refresh(); if (current()) message.textContent = "已提交，已刷新。"; }
    } catch (error) {
      if (!current()) return;
      acting = false;
      if (failure(error).status === 409) { await refresh(); if (current()) message.textContent = "状态已变化，已刷新。"; }
      else { const described = describeError(error).message; message.textContent = described === generic ? "操作未完成，请到任务里核对状态。" : described; }
    } finally { acting = false; if (current()) renderNeeds(); }
  }
  function renderNeeds() {
    scrub(needsBox);
    const head = el("div", "vh-head"); head.append(el("h2", "", "需要你处理" + (needs ? "（" + needs.length + "）" : "")));
    needsBox.replaceChildren(head);
    if (needsFailed) { needsBox.append(note("需要你处理的事项暂时无法读取。"), button("重新读取", () => { if (current() && !submitting && !acting) void refresh(); }, "button small")); return; }
    if (needs === null) { needsBox.append(note("正在读取…")); return; }
    if (!needs.length) { needsBox.append(note("现在没有需要你处理的事。")); return; }
    const list = el("div", "vh-needs-list");
    for (const need of needs) {
      const item = el("div", "vh-need-row"), copy = el("div", "vh-need-copy"), title = el("strong", "", need.task.title || "（未命名任务）");
      copy.append(statusBadge(need.kind === "失败" ? "error" : "warn", need.kind), title);
      const who = requesterBadge(need.task); if (who) copy.append(who);
      copy.append(el("span", "vh-need-text", need.text));
      const actions = el("div", "vh-need-actions");
      if (need.approval) {
        const yes = button("批准", () => { void decide(need, "approve"); }, "button small primary"), no = button("拒绝", () => { void decide(need, "reject"); }, "button small danger");
        yes.disabled = no.disabled = acting; actions.append(yes, no);
      }
      actions.append(button("去处理", () => { if (current()) ctx.navigate("#tasks/" + need.task.id); }, "button small"));
      item.append(copy, actions); list.append(item);
    }
    needsBox.append(list);
  }

  // --- 最近任务 ---------------------------------------------------------------------------------------------------
  function renderRecent() {
    scrub(recentBox);
    const bar = el("div", "vh-head"), all = el("a", "recent-all", "查看全部") as HTMLAnchorElement;
    all.href = "#tasks"; all.addEventListener("click", event => { event.preventDefault(); if (current()) ctx.navigate("#tasks"); });
    bar.append(el("h2", "", "最近任务"), all); recentBox.replaceChildren(bar);
    if (recentFailed) { recentBox.append(note("最近任务暂时无法读取。"), button("重新读取", () => { if (current() && !submitting && !acting) void refresh(); }, "button small")); return; }
    if (recent === null) { recentBox.append(note("正在读取…")); return; }
    if (!recent.length) {
      recentBox.append(emptyState({ message: "还没有任务。选一个助手，写下要做的事就可以开始。", action: { label: "开始第一个任务", onClick: () => { if (current()) textarea.focus(); } } }));
      return;
    }
    const names = new Map(agents.map(item => [item.key, item.name]));
    const list = el("div", "recent-list vh-recent-list");
    for (const item of recent.slice(0, recentLimit)) {
      const link = taskLink("#tasks/" + item.id, () => { if (current()) ctx.navigate("#tasks/" + item.id); }); link.className = "recent-row";
      const title = el("span", "recent-title", item.title || "（未命名任务）"); if (item.rehearsal) title.append(rehearsalBadge());
      const who = requesterBadge(item); if (who) title.append(who);
      link.append(title, el("span", "recent-agent", names.get(agentKey(item.agent)) ?? ""), taskStatusBadge(item), el("span", "recent-time", relativeTime(item.createdAt)));
      list.append(link);
    }
    recentBox.append(list);
  }

  async function loadAgents(ticket: number) {
    try {
      const value = homeAgents(await ctx.request(agentsPath));
      if (!current() || ticket !== epoch) return;
      agents = value; agentsState = "ready";
      const remembered = recall();
      selected = agents.some(item => item.key === selected) ? selected : remembered && agents.some(item => item.key === remembered) ? remembered : agents[0]?.key ?? null;
    } catch { if (current() && ticket === epoch) { agents = []; agentsState = "failed"; selected = null; } }
  }
  /** Recent tasks and the ones waiting for the owner: the attention filter finds the old ones, the recent window supplies fresh failures. */
  async function loadTasks(ticket: number) {
    const [latest, waiting] = await Promise.all([settle(ctx.request(tasksPath + "?limit=30")), settle(ctx.request(tasksPath + "?limit=20&filter=attention"))]);
    if (!current() || ticket !== epoch) return;
    const read = (result: typeof latest): TaskView[] | null => { if (!result.ok) return null; try { return taskList(result.value, uuid(owner)); } catch { return null; } };
    const latestTasks = read(latest), waitingTasks = read(waiting);
    recent = latestTasks; recentFailed = latestTasks === null;
    needsFailed = latestTasks === null && waitingTasks === null;
    const merged = new Map<string, Need>();
    for (const task of [...(waitingTasks ?? []), ...(latestTasks ?? [])]) { const need = needOf(task); if (need && !merged.has(task.id)) merged.set(task.id, need); }
    needs = needsFailed ? null : [...merged.values()].sort((a, b) => b.task.createdAt - a.task.createdAt);
  }
  /** Rehearsal mode comes from the task summary. Unreadable or malformed reads as off; the banner is never guessed. */
  async function loadMode(ticket: number) {
    let on = false;
    try { on = taskRehearsalMode(await ctx.request(tasksPath + "/summary")); } catch { on = false; }
    if (!current() || ticket !== epoch) return;
    scrub(mode); mode.replaceChildren(); if (on) mode.append(rehearsalBanner());
  }
  async function refresh() {
    if (!current() || operator || !owner) return;
    const ticket = ++epoch;
    await Promise.all([loadAgents(ticket), loadTasks(ticket), loadMode(ticket)]);
    if (!current() || ticket !== epoch) return;
    updatedAt = Date.now(); shell.tick();
    renderComposer(); renderNeeds(); renderRecent(); sync();
  }

  async function submit() {
    const agent = selectedAgent(), input = textarea.value;
    if (!current() || submitting || !agent || !input.trim() || overLimit()) return;
    // One key per draft: the same agent, revision and text retry as the same task.
    const signature = `${agent.key}\u0000${agent.revision}\u0000${input}`;
    if (!draft || draft.signature !== signature) draft = { key: newCommandId(), signature };
    submitting = true; message.textContent = "正在提交…"; sync();
    const ticket = epoch;
    try {
      const value = await ctx.request(tasksPath, { method: "POST", body: { agent: { ownerAccountId: agent.ownerAccountId, agentId: agent.agentId, revision: agent.revision }, input, idempotencyKey: draft.key } });
      const request = (value && typeof value === "object" ? (value as { request?: { requestId?: unknown } }).request : undefined) ?? {};
      const id = uuid(request.requestId);
      if (!current() || ticket !== epoch) return;
      draft = null; ctx.navigate("#tasks/" + id);
    } catch (error) {
      if (!current()) return;
      if (failure(error).status === 409) {
        draft = null; submitting = false;
        await refresh(); if (!current()) return;
        message.textContent = "助手已更新，请重新提交。";
      } else {
        message.textContent = failure(error).status === 503 || failure(error).code === "unavailable" ? "个人任务暂不可用。"
          : failure(error).status === 400 ? "提交内容无效，请检查后重试。" : "任务未能提交，请检查内容后重试。";
      }
    } finally { submitting = false; if (current()) sync(); }
  }

  if (operator) { composeBox.remove(); body.remove(); message.textContent = "平台模式不能使用个人首页，请使用个人账号登录。"; }
  else { renderComposer(); renderNeeds(); renderRecent(); sync(); }
  return { node, refresh, dispose, isDirty: () => false, isBusy: () => current() && (submitting || acting), beforeLeave: async () => !current() || !(submitting || acting) };
}
