import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, field, note, status } from "../../ui/dom.ts";
import { newCommandId } from "../../core/command-id.ts";
import { servicePortrait } from "../agents/service-profile.ts";
import { publicCapabilitySummary } from "../agents/capability.ts";
import { scrub, uuid } from "../personal-account/metadata.ts";
import { taskList, taskRehearsalMode, type TaskView } from "../personal-tasks/model.ts";
import { rehearsalBadge, rehearsalBanner } from "../personal-tasks/rehearsal.ts";
import { relativeTime } from "../personal-tasks/badge.ts";
import { taskBadgeNode } from "../personal-tasks/badge-view.ts";
import { taskLink } from "../personal-tasks/view.ts";
import { agentKey, homeAgents, type HomeAgent } from "./model.ts";

const maximumInput = 65536;
const agentsPath = "/api/auth/v1/agents", tasksPath = "/api/auth/v1/personal-tasks";
const failure = (error: unknown): { status: number; code: string } => {
  const value = error && typeof error === "object" ? error as { status?: unknown; code?: unknown } : {};
  return { status: typeof value.status === "number" ? value.status : 0, code: typeof value.code === "string" ? value.code : "" };
};
const storageKey = (userId: string) => "voxloom.console.home-agent:" + userId;

export function createHomePage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page participant-home"), message = status(), mode = el("div", "rehearsal-slot");
  node.setAttribute("data-slot", "home"); node.dataset.design = "v2";
  const owner = ctx.session.user?.userId, operator = ctx.session.operator;
  let disposed = false, submitting = false, agents: HomeAgent[] = [], agentsState: "loading" | "ready" | "failed" = "loading", selected: string | null = null;
  let tasks: TaskView[] | null = null, tasksFailed = false, epoch = 0;
  let draft: { key: string; signature: string } | null = null;

  function current() { if (disposed) return false; if (!ctx.isCurrent() || ctx.session.user?.userId !== owner || ctx.session.operator !== operator) { dispose(); return false; } return true; }
  function dispose() { if (disposed) return; disposed = true; epoch++; scrub(node); }

  const heading = el("div"), head = el("header", "page-head");
  heading.append(el("h1", "", "选一个助手，直接开始"), note("进度和结果会保存在「我的任务」。")); head.append(heading);
  const picker = el("section", "home-picker"), compose = el("section", "home-compose"), recent = el("section", "home-recent");
  const grid = el("div", "home-grid"); grid.append(picker, compose);
  node.append(head, mode, message, grid, recent);

  const textarea = el("textarea"); textarea.id = "home-input"; textarea.name = "home-input"; textarea.rows = 3;
  textarea.setAttribute("placeholder", "告诉它要做什么，或者补充这次工作的背景…");
  const submitButton = button("开始任务", () => { void submit(); }, "button primary");
  const target = el("p", "home-target hint"), limit = el("p", "home-limit error"); limit.hidden = true;
  const composer = el("div", "composer"), bottom = el("div", "composer-bottom"), noteLine = el("span", "", "进度和结果会保存在「我的任务」");
  bottom.append(noteLine, submitButton);
  composer.append(field("这次要做什么", textarea), limit, bottom);
  compose.append(el("h2", "", "交给它"), target, composer);
  textarea.addEventListener("input", () => { if (current()) sync(); });

  const selectedAgent = () => agents.find(item => item.key === selected) ?? null;
  const overLimit = () => textarea.value.length > maximumInput;
  function sync() {
    const agent = selectedAgent(), empty = !textarea.value.trim();
    target.textContent = agent ? "将交给：" + agent.name : "";
    limit.hidden = !overLimit(); limit.textContent = overLimit() ? `内容不能超过 ${maximumInput} 个字符（现在 ${textarea.value.length} 个）。` : "";
    textarea.disabled = submitting;
    submitButton.disabled = submitting || !agent || empty || overLimit();
  }
  function remember() { try { const store = window.localStorage; if (selected && owner) store.setItem(storageKey(owner), selected); } catch { /* A blocked store only forgets the choice. */ } }
  function recall(): string | null { try { const store = window.localStorage; return owner ? store.getItem(storageKey(owner)) : null; } catch { return null; } }
  function choose(key: string, persist = true) {
    if (!current() || submitting || selected === key || !agents.some(item => item.key === key)) return;
    selected = key; if (persist) remember();
    for (const radio of picker.querySelectorAll<HTMLInputElement>("input")) radio.checked = radio.value === key;
    for (const card of picker.querySelectorAll<HTMLElement>(".pick-service")) card.classList.toggle("selected", card.dataset.key === key);
    sync();
  }

  function card(agent: HomeAgent): HTMLLabelElement {
    const row = el("label", "pick-service"), radio = el("input"), copy = el("span", "grow"), profile = agent.profile;
    row.dataset.key = agent.key; radio.type = "radio"; radio.name = "home-agent"; radio.value = agent.key; radio.checked = agent.key === selected;
    if (radio.checked) row.classList.add("selected");
    radio.addEventListener("change", () => { if (radio.checked) choose(agent.key); });
    row.append(radio);
    if (profile?.portrait) row.append(servicePortrait(profile.portrait));
    const name = el("span", "pick-name"); name.append(el("strong", "", agent.name));
    if (profile?.specialty) name.append(el("span", "agent-specialty", profile.specialty));
    copy.append(name);
    const summary = publicCapabilitySummary(profile);
    if (summary && summary !== profile?.specialty) copy.append(el("p", "pick-intro", summary));
    row.append(copy); return row;
  }
  /** Outside the radio's label, so the example does not join the radio's accessible name. */
  function exampleButton(agent: HomeAgent): HTMLButtonElement {
    const example = agent.profile?.example ?? "";
    return button("你可以问：" + example, () => {
      if (!current() || submitting) return;
      choose(agent.key);
      // An example never overwrites what the person has typed: it goes on a new line.
      textarea.value = textarea.value.trim() ? textarea.value.replace(/\s+$/u, "") + "\n" + example : example;
      sync(); textarea.focus();
    }, "pick-prompt");
  }
  function renderPicker() {
    scrub(picker); picker.replaceChildren(el("h2", "", "选择助手"));
    if (agentsState === "loading") { picker.append(note("正在读取可用的助手…")); return; }
    if (agentsState === "failed") { picker.append(note("助手列表暂时无法读取。", "hint error"), button("重新读取", () => { if (current() && !submitting) void refresh(); }, "button small")); return; }
    if (!agents.length) {
      const empty = el("div", "first-use");
      empty.append(el("h3", "", "暂时没有可用的助手"), note("你的用户组还没有可以使用的助手，管理员开放后会出现在这里。想自己定制一个，可以在次级入口里创建与配置。"),
        button("创建与配置 Agent", () => { if (current()) ctx.navigate("#agents"); }, "button text"));
      picker.append(empty); return;
    }
    const list = el("div", "pick-list"); list.setAttribute("role", "radiogroup"); list.setAttribute("aria-label", "选择助手");
    for (const agent of agents) {
      const item = el("div", "pick-item"); item.append(card(agent));
      if (agent.profile?.example) item.append(exampleButton(agent));
      list.append(item);
    }
    picker.append(list);
  }
  function renderRecent() {
    scrub(recent);
    const bar = el("div", "home-recent-head"), all = el("a", "recent-all", "查看全部") as HTMLAnchorElement;
    all.href = "#tasks"; all.addEventListener("click", event => { event.preventDefault(); if (current()) ctx.navigate("#tasks"); });
    bar.append(el("h2", "", "最近的任务"), all); recent.replaceChildren(bar);
    if (tasksFailed) { recent.append(note("最近任务暂时无法读取。")); return; }
    if (tasks === null) { recent.append(note("正在读取…")); return; }
    if (!tasks.length) { recent.append(note("还没有任务。选一个助手，写下要做的事就可以开始。")); return; }
    const names = new Map(agents.map(item => [item.key, item.name]));
    const list = el("div", "recent-list");
    for (const item of tasks) {
      const row = taskLink("#tasks/" + item.id, () => { if (current()) ctx.navigate("#tasks/" + item.id); }); row.className = "recent-row";
      const name = names.get(agentKey(item.agent));
      const title = el("span", "recent-title", item.title || "（未命名任务）"); if (item.rehearsal) title.append(rehearsalBadge());
      row.append(title, el("span", "recent-agent", name ?? ""), taskBadgeNode(item), el("span", "recent-time", relativeTime(item.createdAt)));
      list.append(row);
    }
    recent.append(list);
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
  async function loadTasks(ticket: number) {
    try {
      const value = taskList(await ctx.request(tasksPath + "?limit=5"), uuid(owner)).slice(0, 5);
      if (!current() || ticket !== epoch) return;
      tasks = value; tasksFailed = false;
    } catch { if (current() && ticket === epoch) { tasks = null; tasksFailed = true; } }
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
    renderPicker(); renderRecent(); sync();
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

  if (operator) { grid.remove(); recent.remove(); message.textContent = "平台模式不能使用个人首页，请使用个人账号登录。"; }
  else { renderPicker(); renderRecent(); sync(); }
  return { node, refresh, dispose, isDirty: () => false, isBusy: () => current() && submitting, beforeLeave: async () => !current() || !submitting };
}
