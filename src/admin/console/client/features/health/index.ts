import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, select, status } from "../../ui/dom.ts";
import { createRunsPage } from "../runs/index.ts";
import { createTelemetryPage } from "../telemetry/index.ts";
import { createRoutinesPage } from "../routines/index.ts";
import { createAnnouncementsPage } from "../announcements/index.ts";
import { hideWriteControls, platformScope, scopedContext } from "./scope.ts";

export type HealthView = "exceptions" | "runs" | "diagnostics" | "schedules" | "announcements";
const KIND_TITLES: ReadonlyArray<readonly [string, string]> = [
  ["connection_attention", "连接需要处理"], ["delivery_failed", "投递失败"], ["routine_stopped", "已停止的定时任务"], ["task_waiting_expired", "等待授权的个人任务"], ["repository_bindings_dropped", "原仓库绑定已移除"],
];
const UNKNOWN_REASONS: Record<string, string> = {
  registry_unreadable: "无法读取该帐号的数据", registry_unsafe: "该帐号的数据位置不安全，已跳过", registry_read_failed: "读取该帐号的数据时出错", personal_tasks_unreadable: "个人任务状态无法读取",
};
type Item = { kind: string; accountId: string; accountDisplayName: string; objectId: string; label: string; since?: number; link: string };
type Health = { exceptions: Item[]; unknown: Array<{ accountId: string; reason: string }>; truncated: boolean; disabledData: { connections: number; installations: number; agents: number } };

function disabledDataOf(value: unknown): Health["disabledData"] {
  const record = (value ?? {}) as Record<string, unknown>, count = (key: string) => typeof record[key] === "number" && Number.isFinite(record[key]) ? record[key] as number : 0;
  return { connections: count("connections"), installations: count("installations"), agents: count("agents") };
}
function parseHealth(value: unknown): Health {
  const record = value as { exceptions?: unknown; unknown?: unknown; truncated?: unknown } | null;
  if (!record || !Array.isArray(record.exceptions) || !Array.isArray(record.unknown)) throw new Error("Invalid response");
  return {
    exceptions: (record.exceptions as Item[]).filter(item => typeof item?.kind === "string" && typeof item.accountId === "string" && typeof item.label === "string" && typeof item.link === "string"),
    unknown: (record.unknown as Array<{ accountId: string; reason: string }>).filter(item => typeof item?.accountId === "string" && typeof item.reason === "string"),
    truncated: record.truncated === true,
    disabledData: disabledDataOf((value as { disabledFeatureData?: unknown }).disabledFeatureData),
  };
}

/** Exceptions first: what needs the operator now, then what could not be read. Unknown stays unknown, never zero. */
function exceptionsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), header = el("header", "page-head"), body = el("div"), message = status();
  node.dataset.design = "v2";
  let disposed = false, loading = false, epoch = 0;
  const operator = ctx.session.operator;
  const alive = () => !disposed && ctx.isCurrent() && ctx.session.operator === operator;
  const titleWrap = el("div"); titleWrap.append(el("h1", "", "需要处理"), note("连接异常、投递失败、已停止的定时任务和已过期的授权，会先列在这里。无法读取的帐号单独列出，不算作正常。"));
  header.append(titleWrap);
  if (!operator) { node.append(header, note("仅平台操作者可查看运行与健康。")); return { node, isDirty: () => false, isBusy: () => false, refresh: async () => {}, beforeLeave: async () => true, dispose() { disposed = true; node.replaceChildren(); } }; }
  const actions = el("div", "buttons"); actions.append(button("重新读取", () => { void refresh(); })); header.append(actions);
  node.append(header, message, body);
  function render(data: Health, names: Map<string, string>) {
    body.replaceChildren();
    const stored = data.disabledData;
    if (stored.connections + stored.installations + stored.agents > 0) {
      body.append(note(`存储中有本构建未启用功能的数据（连接 ${stored.connections}、会话 ${stored.installations}、Agent ${stored.agents}）：它们保留但不会运行。启用方式见 VOXLOOM_FEATURES。`, "hint warning"));
    }
    for (const [kind, title] of KIND_TITLES) {
      const items = data.exceptions.filter(item => item.kind === kind);
      if (!items.length) continue;
      const panel = el("section", "panel"), heading = el("div", "panel-title");
      heading.append(el("h2", "", title), el("span", "", items.length + " 项")); panel.append(heading);
      for (const item of items) {
        const row = el("div", "schedule-row"), copy = el("div", "schedule-copy");
        copy.append(el("strong", "", item.accountDisplayName), note(item.label));
        row.append(copy, button("查看", () => { if (!alive()) return; platformScope.accountId = item.accountId; ctx.navigate(item.link); }, "button small")); panel.append(row);
      }
      body.append(panel);
    }
    if (data.truncated) body.append(note("仅显示前 200 项，其余请在对应账号内查看。"));
    if (data.unknown.length) {
      const panel = el("section", "panel"), heading = el("div", "panel-title");
      heading.append(el("h2", "", "未知"), el("span", "", "这些帐号的状态无法确认，不代表正常。")); panel.append(heading);
      for (const item of data.unknown) panel.append(note((item.accountId === "*" ? "全局" : names.get(item.accountId) ?? item.accountId) + "：" + (UNKNOWN_REASONS[item.reason] ?? "无法读取")));
      body.append(panel);
    } else if (!data.exceptions.length) body.append(note("当前没有需要处理的事项"));
  }
  async function refresh() {
    if (!alive() || loading) return;
    const ticket = ++epoch; loading = true; message.textContent = "";
    try {
      const [value, accounts] = await Promise.all([ctx.request("/platform/health"), ctx.request("/platform/accounts").catch(() => null)]);
      if (!alive() || ticket !== epoch) return;
      const names = new Map(((accounts as { accounts?: Array<{ userId: string; displayName: string }> } | null)?.accounts ?? []).map(item => [item.userId, item.displayName]));
      render(parseHealth(value), names);
    } catch { if (alive() && ticket === epoch) { body.replaceChildren(); message.textContent = "运行与健康读取失败，请重新读取。"; } }
    finally { if (ticket === epoch) loading = false; }
  }
  return { node, isDirty: () => false, isBusy: () => loading, refresh, beforeLeave: async () => !(loading && alive()), dispose() { disposed = true; epoch++; node.replaceChildren(); } };
}

const EVIDENCE: Record<string, (ctx: FeatureContext) => FeaturePage> = {
  runs: createRunsPage, diagnostics: createTelemetryPage, schedules: createRoutinesPage, announcements: createAnnouncementsPage,
};
/** An existing evidence page mounted over one account's read-only window; the account is chosen at the top. */
function evidencePage(ctx: FeatureContext, factory: (ctx: FeatureContext) => FeaturePage): FeaturePage & { platformRequest: FeatureContext["request"] } {
  const node = el("section", "page health-scope"), bar = el("div", "table-toolbar"), slot = el("div"), message = status();
  node.dataset.design = "v2";
  let disposed = false, loading = false, inner: FeaturePage | null = null, mountEpoch = 0;
  const operator = ctx.session.operator;
  const alive = () => !disposed && ctx.isCurrent() && ctx.session.operator === operator;
  const picker = select("health-account", [["", "选择账号"]], platformScope.accountId ?? "");
  picker.setAttribute("aria-label", "选择账号");
  const accountLabel = el("label", "", "查看账号");
  accountLabel.htmlFor = picker.id;
  bar.append(accountLabel, picker, note("只读视图，只能查看所选账号的数据。"));
  const heading = el("h1", "", factory === createRunsPage ? "运行记录" : factory === createTelemetryPage ? "诊断" : factory === createRoutinesPage ? "定时任务" : "主动广播");
  node.append(heading, bar, message, slot);
  const platformRequest: FeatureContext["request"] = (path, options) => (platformScope.accountId === null ? ctx.request(path, options) : scopedContext(ctx, platformScope.accountId).request(path, options));
  function dropInner() { inner?.dispose(); inner = null; slot.replaceChildren(); heading.hidden = false; }
  async function mount(accountId: string) {
    const ticket = ++mountEpoch;
    dropInner();
    if (!accountId) { slot.append(note("先选择要查看的账号。")); return; }
    platformScope.accountId = accountId;
    const page = factory(scopedContext(ctx, accountId));
    inner = page; slot.append(page.node);
    try { await page.refresh(); } catch { /* the page reports its own read failure */ }
    if (!alive() || ticket !== mountEpoch || inner !== page) return;
    hideWriteControls(page.node);
    heading.hidden = page.node.querySelector("h1") !== null;
    // Controls are rebuilt as the page re-renders; sweep again after anything is clicked inside it.
    page.node.addEventListener("click", () => { setTimeout(() => { if (inner === page) hideWriteControls(page.node); }, 0); });
  }
  async function loadAccounts() {
    if (!operator) return;
    loading = true;
    try {
      const value = await ctx.request("/platform/accounts") as { accounts?: Array<{ userId: string; displayName: string; enabled: boolean }> };
      if (!alive()) return;
      const rows = Array.isArray(value?.accounts) ? value.accounts : [];
      picker.replaceChildren(...[["", "选择账号"], ...rows.map(row => [row.userId, row.displayName + (row.enabled ? "" : "（已停用）")] as [string, string])].map(([id, label]) => { const option = el("option", "", label as string); option.value = id as string; return option; }));
      picker.value = rows.some(row => row.userId === platformScope.accountId) ? platformScope.accountId! : "";
      message.textContent = "";
    } catch { if (alive()) message.textContent = "帐号列表读取失败，请重新读取。"; }
    finally { loading = false; }
  }
  picker.addEventListener("change", () => {
    if (!alive()) return;
    const next = picker.value, previous = platformScope.accountId;
    void (async () => {
      if (inner && !await inner.beforeLeave()) { picker.value = previous ?? ""; return; }
      if (!alive()) return;
      platformScope.accountId = next || null;
      await mount(next);
    })();
  });
  const page = {
    node, platformRequest,
    isDirty: () => inner?.isDirty() ?? false,
    isBusy: () => loading || (inner?.isBusy() ?? false),
    beforeLeave: async () => (inner ? await inner.beforeLeave() : true),
    async refresh() {
      if (!alive()) return;
      if (!operator) { slot.append(note("仅平台操作者可查看运行与健康。")); return; }
      await loadAccounts();
      if (!alive()) return;
      if (platformScope.accountId && picker.value === platformScope.accountId) await mount(platformScope.accountId);
      else { dropInner(); slot.append(note("先选择要查看的账号。")); }
    },
    dispose() { disposed = true; mountEpoch++; dropInner(); node.replaceChildren(); },
  };
  return page;
}

export function createHealthPage(ctx: FeatureContext, view: HealthView | string): FeaturePage {
  const factory = EVIDENCE[view];
  return factory === undefined ? (view === "exceptions" ? exceptionsPage(ctx) : emptyPage()) : evidencePage(ctx, factory);
}
function emptyPage(): FeaturePage {
  const node = el("section", "page");
  return { node, isDirty: () => false, isBusy: () => false, refresh: async () => {}, beforeLeave: async () => true, dispose() { node.replaceChildren(); } };
}
