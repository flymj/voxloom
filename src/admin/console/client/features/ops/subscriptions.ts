import type { ApiOptions } from "../../core/api.ts";
import { button, check, el, field, input, note, select } from "../../ui/dom.ts";
import type { FeatureContext } from "../types.ts";
import { envelope, list, record } from "./model.ts";
import {
  DEFAULT_COALESCE, DEFAULT_RATE, DEFAULT_TRANSITIONS, SUBSCRIPTION_TRANSITIONS, TRANSITION_LABELS,
  parseRobotOption, parseSubscriptionPage,
  type RobotOption, type Subscription, type SubscriptionTaskOption, type SubscriptionTransition,
} from "./subscriptions-model.ts";

export type * from "./subscriptions-model.ts";
export {
  DEFAULT_COALESCE, DEFAULT_RATE, DEFAULT_TRANSITIONS, SUBSCRIPTION_TRANSITIONS, TRANSITION_LABELS,
  parseRobotOption, parseSubscription, parseSubscriptionPage,
} from "./subscriptions-model.ts";

export interface SubscriptionPanelDeps {
  request(path: string, options?: ApiOptions): Promise<unknown>;
  /** Page-level scope/disposal guard: a late response must not render afterwards. */
  isLive(): boolean;
  notify?(message: string): void;
  confirm(title: string, warning: string, label: string): Promise<boolean>;
}
export interface SubscriptionPanel {
  readonly node: HTMLElement;
  /** Re-scope to a board+agent binding. Idempotent for the same scope. */
  bind(boardId: string, agentId: string, installationId: string, tasks: SubscriptionTaskOption[]): void;
  refresh(): Promise<void>;
  reset(): void;
  dispose(): void;
}

interface Draft {
  robotId: string; taskScope: string; transitions: Set<SubscriptionTransition>;
  includeProgress: boolean; rateCapPerMinute: string; coalesceWindowMs: string;
}
function emptyDraft(): Draft {
  return { robotId: "", taskScope: "", transitions: new Set(DEFAULT_TRANSITIONS), includeProgress: true,
    rateCapPerMinute: String(DEFAULT_RATE), coalesceWindowMs: String(DEFAULT_COALESCE) };
}
function draftFrom(subscription: Subscription): Draft {
  return { robotId: subscription.robotId, taskScope: subscription.taskScope ?? "",
    transitions: new Set(subscription.eventFilter.transitions), includeProgress: subscription.eventFilter.includeProgress,
    rateCapPerMinute: String(subscription.rateCapPerMinute), coalesceWindowMs: String(subscription.coalesceWindowMs) };
}

/** Owner-configured robot progress publication for one board+agent. The subscription
 * itself is the authorization; this panel never grants execution authority and never
 * treats a push as an execution fact. It reads only what the owner already configured. */
export function createSubscriptionPanel(deps: SubscriptionPanelDeps): SubscriptionPanel {
  const node = el("section", "ops-subscriptions");
  let disposed = false, generation = 0, busy = false;
  let boardId = "", agentId = "", installationId = "", tasks: SubscriptionTaskOption[] = [];
  let subscriptions: Subscription[] = [], robots: RobotOption[] | null = null;
  let editing: { subscriptionId: string | null; draft: Draft } | null = null;
  let message = "", failure = "";
  // Held directly rather than queried: the panel re-renders wholesale, and a CSS
  // descendant lookup would be both fragile and unnecessary between renders.
  let saveButton: HTMLButtonElement | null = null;
  const live = () => !disposed && deps.isLive();
  const current = (token: number) => live() && token === generation;
  const scoped = () => subscriptions.filter(subscription => subscription.agentId === agentId);
  const robotName = (robotId: string) => robots?.find(robot => robot.robotId === robotId)?.displayName ?? robotId;

  function say(text: string) { if (live()) { message = text; failure = ""; } }
  function fail(text: string) { if (live()) { failure = text; message = ""; deps.notify?.(text); } }

  async function loadRobots(token: number): Promise<RobotOption[]> {
    if (robots !== null) return robots;
    const parsed = list(await deps.request("/robots"), parseRobotOption, 1000);
    if (!current(token)) throw new DOMException("Stale Ops scope", "AbortError");
    robots = parsed;
    return parsed;
  }
  async function loadSubscriptions(token: number): Promise<void> {
    const parsed = parseSubscriptionPage(await deps.request(`/ops/boards/${encodeURIComponent(boardId)}/subscriptions`), boardId);
    if (!current(token)) return;
    subscriptions = parsed;
  }
  function draftValid(draft: Draft): boolean {
    const rate = Number(draft.rateCapPerMinute), coalesce = Number(draft.coalesceWindowMs);
    return draft.robotId !== "" && draft.transitions.size >= 1 &&
      Number.isSafeInteger(rate) && rate >= 1 && rate <= 60 &&
      Number.isSafeInteger(coalesce) && coalesce >= 0 && coalesce <= 300_000;
  }
  function editor(): HTMLElement {
    const panel = el("div", "ops-subscription-editor");
    const draft = editing!.draft, creating = editing!.subscriptionId === null;
    panel.append(el("h3", "", creating ? "新增推送订阅" : "编辑推送订阅"));
    const robotChoices: ReadonlyArray<readonly [string, string]> = [["", "选择机器人"],
      ...(robots ?? []).map(robot => [robot.robotId, `${robot.displayName}${robot.enabled ? "" : "（已停用）"}`] as const)];
    const robotSelect = select("ops-subscription-robot", robotChoices, draft.robotId);
    robotSelect.addEventListener("change", () => { draft.robotId = robotSelect.value; sync(); });
    panel.append(field("推送机器人", robotSelect, "进度推送到该群机器人；机器人需已在「机器人」页配置凭据。"));
    const scopeChoices: ReadonlyArray<readonly [string, string]> = [["", "全部任务"],
      ...tasks.map(task => [task.taskId, `${task.taskId.slice(0, 8)} · ${task.prompt.slice(0, 24) || "（无 Prompt）"} · ${task.status}`] as const)];
    const scopeSelect = select("ops-subscription-scope", scopeChoices, draft.taskScope);
    scopeSelect.addEventListener("change", () => { draft.taskScope = scopeSelect.value; sync(); });
    panel.append(field("任务范围", scopeSelect, "「全部任务」推送该 Agent 在本看板的所有任务；也可只订阅单个任务。"));
    const transitions = el("fieldset", "ops-subscription-transitions");
    transitions.append(el("legend", "", "推送事件"));
    for (const transition of SUBSCRIPTION_TRANSITIONS) {
      transitions.append(check(`ops-subscription-${transition}`, TRANSITION_LABELS[transition], draft.transitions.has(transition), checked => {
        if (!live() || busy) return;
        if (checked) draft.transitions.add(transition); else draft.transitions.delete(transition);
        sync();
      }));
    }
    transitions.append(check("ops-subscription-progress", "附带进度文本", draft.includeProgress, checked => {
      if (!live() || busy) return; draft.includeProgress = checked; sync();
    }));
    panel.append(transitions);
    const rate = input("ops-subscription-rate", draft.rateCapPerMinute, "number"); rate.min = "1"; rate.max = "60";
    rate.addEventListener("input", () => { draft.rateCapPerMinute = rate.value; sync(); });
    const coalesce = input("ops-subscription-coalesce", draft.coalesceWindowMs, "number"); coalesce.min = "0"; coalesce.max = "300000";
    coalesce.addEventListener("input", () => { draft.coalesceWindowMs = coalesce.value; sync(); });
    panel.append(field("每分钟上限（1–60）", rate, "推送频率上限；超出则合并或延迟，不会丢弃执行事实。"),
      field("合并窗口（毫秒，0–300000）", coalesce, "窗口内的多条进度合并为一条推送，减少刷屏。"));
    panel.append(note("订阅即授权：进度由执行事件自动投影后推送，不由模型主动调用。推送内容已脱敏，不含凭据，不授予执行或广播权限。", "ops-warning"));
    const save = button(creating ? "创建订阅" : "保存订阅", () => { void saveEditor(); }, "button primary");
    const cancel = button("取消", () => { if (!live() || busy) return; editing = null; render(); });
    save.disabled = busy || !draftValid(draft);
    saveButton = save;
    const row = el("div", "ops-actions"); row.append(save, cancel); panel.append(row);
    return panel;
  }
  function sync(): void {
    if (!live() || saveButton === null || editing === null) return;
    saveButton.disabled = busy || !draftValid(editing.draft);
  }
  async function saveEditor(): Promise<void> {
    if (!live() || busy || editing === null || !draftValid(editing.draft)) return;
    const token = generation, draft = editing.draft, subscriptionId = editing.subscriptionId;
    busy = true; render();
    const eventFilter = { transitions: [...draft.transitions], includeProgress: draft.includeProgress };
    try {
      if (subscriptionId === null) {
        const existing = scoped().find(subscription => subscription.robotId === draft.robotId && subscription.taskScope === (draft.taskScope || null));
        if (!await deps.confirm("创建推送订阅",
          `机器人：${robotName(draft.robotId)}\n范围：${draft.taskScope ? `任务 ${draft.taskScope}` : "全部任务"}\n事件：${[...draft.transitions].map(t => TRANSITION_LABELS[t]).join("、")}${draft.includeProgress ? "（含进度文本）" : ""}\n频率：每分钟 ${draft.rateCapPerMinute} 条，合并窗口 ${draft.coalesceWindowMs} 毫秒。${existing ? "\n注意：已存在相同机器人与范围的订阅，可能重复推送。" : ""}`,
          "确认创建")) return;
        envelope(await deps.request(`/ops/boards/${encodeURIComponent(boardId)}/subscriptions`, { method: "POST",
          body: { installationId, agentId, robotId: draft.robotId, taskScope: draft.taskScope || null, eventFilter,
            rateCapPerMinute: Number(draft.rateCapPerMinute), coalesceWindowMs: Number(draft.coalesceWindowMs) } }));
        if (current(token)) say("推送订阅已创建。进度将按执行事件自动推送，不代表执行已经开始。");
      } else {
        const target = subscriptions.find(subscription => subscription.subscriptionId === subscriptionId);
        if (!target) throw new Error("订阅已不存在");
        if (!await deps.confirm("保存推送订阅",
          `修订 r${target.revision}。变更只影响后续推送，不改写已推送内容或执行事实。`, "确认保存")) return;
        envelope(await deps.request(`/ops/subscriptions/${encodeURIComponent(subscriptionId)}`, { method: "PATCH",
          body: { expectedRevision: target.revision, eventFilter, rateCapPerMinute: Number(draft.rateCapPerMinute),
            coalesceWindowMs: Number(draft.coalesceWindowMs) } }));
        if (current(token)) say("推送订阅已更新。");
      }
      editing = null;
      await loadSubscriptions(token);
    } catch (error) {
      if (current(token)) fail(describe(error, "订阅保存未确认或修订冲突。请重新读取核对，不会自动重试。"));
    } finally {
      if (current(token)) { busy = false; render(); }
    }
  }
  async function toggle(subscription: Subscription): Promise<void> {
    if (!live() || busy) return;
    const token = generation; busy = true; render();
    try {
      envelope(await deps.request(`/ops/subscriptions/${encodeURIComponent(subscription.subscriptionId)}`, { method: "PATCH",
        body: { expectedRevision: subscription.revision, enabled: !subscription.enabled } }));
      if (current(token)) say(subscription.enabled ? "推送订阅已停用。" : "推送订阅已启用。");
      await loadSubscriptions(token);
    } catch (error) {
      if (current(token)) fail(describe(error, "状态变更未确认或修订冲突。请重新读取核对。"));
    } finally {
      if (current(token)) { busy = false; render(); }
    }
  }
  async function remove(subscription: Subscription): Promise<void> {
    if (!live() || busy) return;
    const token = generation; busy = true; render();
    try {
      if (!await deps.confirm("删除推送订阅",
        `机器人：${robotName(subscription.robotId)} · 修订 r${subscription.revision}。删除后不再推送新进度；已推送内容与执行事实不受影响。`, "确认删除")) return;
      const result = record(await deps.request(`/ops/subscriptions/${encodeURIComponent(subscription.subscriptionId)}`, { method: "DELETE",
        body: { expectedRevision: subscription.revision } }));
      if (result.deleted !== true) throw new Error("删除回执不完整");
      if (editing?.subscriptionId === subscription.subscriptionId) editing = null;
      if (current(token)) say("推送订阅已删除。");
      await loadSubscriptions(token);
    } catch (error) {
      if (current(token)) fail(describe(error, "删除未确认或修订冲突。请重新读取核对。"));
    } finally {
      if (current(token)) { busy = false; render(); }
    }
  }
  function openEditor(subscription: Subscription | null): void {
    if (!live() || busy) return;
    if (subscription === null && !installationId) { fail("当前 Agent 没有生效的看板绑定，不能新增订阅。"); return; }
    editing = { subscriptionId: subscription?.subscriptionId ?? null,
      draft: subscription === null ? emptyDraft() : draftFrom(subscription) };
    render();
    if (robots === null) { const token = generation; void loadRobots(token).then(() => { if (current(token)) render(); }).catch(() => { if (current(token)) fail("无法读取机器人列表，请稍后重试。"); }); }
  }
  function subscriptionRow(subscription: Subscription): HTMLElement {
    const row = el("div", "ops-subscription-row");
    const scope = subscription.taskScope === null ? "全部任务" : `任务 ${subscription.taskScope.slice(0, 8)}`;
    const events = subscription.eventFilter.transitions.map(transition => TRANSITION_LABELS[transition]).join("、") || "（无）";
    const head = el("div", "ops-subscription-head");
    head.append(el("strong", "", robotName(subscription.robotId)),
      el("span", `ops-subscription-state${subscription.enabled ? "" : " ops-subscription-disabled"}`, subscription.enabled ? "已启用" : "已停用"));
    row.append(head);
    row.append(note(`${scope} · ${events}${subscription.eventFilter.includeProgress ? " · 含进度文本" : ""} · 每分钟 ${subscription.rateCapPerMinute} 条 · 合并 ${subscription.coalesceWindowMs} 毫秒 · r${subscription.revision}`, "ops-meta"));
    const actions = el("div", "ops-actions");
    const toggleButton = button(subscription.enabled ? "停用" : "启用", () => { void toggle(subscription); });
    toggleButton.disabled = busy;
    const editButton = button("编辑", () => { openEditor(subscription); });
    editButton.disabled = busy;
    const removeButton = button("删除", () => { void remove(subscription); });
    removeButton.disabled = busy;
    actions.append(toggleButton, editButton, removeButton);
    row.append(actions);
    return row;
  }
  function render(): void {
    if (disposed) return;
    node.replaceChildren();
    saveButton = null;
    node.append(el("h2", "", "机器人进度推送（可选）"));
    node.append(note("订阅即授权。进度由执行事件自动投影后推送到群机器人，不由模型主动调用；推送内容已脱敏，不含凭据，不授予执行或广播权限。", "ops-meta"));
    if (!boardId || !agentId) {
      node.append(note("选择看板和已绑定的本地 Agent 后，可在此管理该 Agent 的进度推送订阅。", "ops-meta"));
      return;
    }
    if (failure) node.append(note(failure, "ops-warning"));
    if (editing !== null) { node.append(editor()); if (message) node.append(note(message, "ops-meta")); return; }
    const toolbar = el("div", "ops-actions");
    const add = button("新增推送订阅", () => { openEditor(null); });
    // Creating needs the current binding's installation; viewing existing rows does not.
    add.disabled = busy || !installationId;
    const reload = button("刷新订阅", () => { void refresh(); }); reload.disabled = busy;
    toolbar.append(add, reload);
    node.append(toolbar);
    if (!installationId) node.append(note("当前 Agent 没有生效的看板绑定，暂不能新增订阅；已有订阅仍可查看。", "ops-meta"));
    const rows = scoped();
    if (rows.length === 0) node.append(note("尚无推送订阅。新增后，该 Agent 在本看板的任务进度会按所选事件自动推送。", "ops-meta"));
    for (const subscription of rows) node.append(subscriptionRow(subscription));
    if (message) node.append(note(message, "ops-meta"));
  }
  function describe(error: unknown, fallback: string): string {
    const status = typeof error === "object" && error !== null ? (error as { status?: number }).status : undefined;
    if (status === 409) return "修订冲突：订阅已被其他操作变更。请刷新后重试。";
    if (status !== undefined && status >= 400 && status < 500) return "请求被拒绝。请核对机器人与任务范围后重试。";
    return fallback;
  }
  async function refresh(): Promise<void> {
    if (!live() || !boardId || !agentId) return;
    const token = generation;
    try {
      await loadSubscriptions(token);
      if (robots === null) await loadRobots(token).catch(() => { robots = null; });
      if (current(token)) { failure = ""; render(); }
    } catch (error) {
      if (current(token)) { fail(describe(error, "读取推送订阅失败，保留上次事实。")); render(); }
    }
  }
  render();
  return {
    node,
    bind(nextBoardId: string, nextAgentId: string, nextInstallationId: string, nextTasks: SubscriptionTaskOption[]): void {
      if (disposed) return;
      if (nextBoardId === boardId && nextAgentId === agentId && nextInstallationId === installationId) { tasks = nextTasks; return; }
      boardId = nextBoardId; agentId = nextAgentId; installationId = nextInstallationId; tasks = nextTasks;
      // A scope switch abandons any in-flight write: release the busy latch and any
      // message from the old scope, or controls stay frozen in the new one.
      generation++; busy = false; editing = null; message = ""; failure = ""; subscriptions = []; saveButton = null;
      render();
      void refresh();
    },
    refresh,
    reset(): void { if (disposed) return; generation++; busy = false; boardId = ""; agentId = ""; installationId = ""; tasks = []; subscriptions = []; editing = null; message = ""; failure = ""; saveButton = null; render(); },
    dispose(): void { if (disposed) return; disposed = true; generation++; busy = false; boardId = ""; agentId = ""; installationId = ""; tasks = []; subscriptions = []; robots = null; editing = null; saveButton = null; node.replaceChildren(); },
  };
}

/** Standalone feature entry: the same panel driven straight by a FeatureContext.
 * The board page instead injects its own guarded, abortable read wrapper and its own
 * confirm dialog so a scope change or disposal fences subscription reads and writes
 * together with every other request on the page. */
export function createOpsSubscriptionPanel(
  ctx: Pick<FeatureContext, "request" | "isCurrent" | "notify" | "dialogs">,
): SubscriptionPanel {
  return createSubscriptionPanel({
    request: (path, options) => ctx.request(path, options),
    isLive: () => ctx.isCurrent(),
    notify: (message) => ctx.notify(message),
    confirm: async (title, warning, label) =>
      await ctx.dialogs.ask(title, warning, [["back", "返回"], ["confirm", label]], "back") === "confirm",
  });
}
