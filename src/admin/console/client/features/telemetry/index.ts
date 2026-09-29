import { button, el, icon, input, note, select, status } from "../../ui/dom.ts";
import type { FeatureContext, FeaturePage } from "../types.ts";
import { compareStages, defaultWindow, readAgentNames, readDetail, readOverview, readRuns, RUN_LIMIT, sameWindow, STAGE_LIMIT, time, utcInput, windowFromInputs, windowQuery,
  type TelemetryDetail, type TelemetryOverview, type TelemetryResponse, type TelemetryRun, type TelemetryRunsPage, type TelemetryWindow } from "./model.ts";
import { agentName, comparisonView, coverageNote, detailView, overviewView, runsView } from "./view.ts";

/** Read-only page. Construction never reads; the shell owns the lazy refresh. */
export function createTelemetryPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"); node.dataset.feature = "telemetry"; node.dataset.design = "v2";
  const heading = el("header", "page-head"), message = status(), toolbar = el("form", "panel filters");
  const scopeTag = el("span", "scope-tag"), filterWindowText = el("span");
  const overviewHost = el("section"), comparisonHost = el("section", "panel"), runsHost = el("section", "panel"), detailHost = el("section");
  message.id = "telemetry-message"; overviewHost.id = "telemetry-overview"; comparisonHost.id = "telemetry-comparison"; runsHost.id = "telemetry-runs"; detailHost.id = "telemetry-detail";
  let disposed = false, epoch = 0, listEpoch = 0, detailEpoch = 0;
  let loading = false, listLoading = false, detailLoading = false, namesUnavailable = false;
  let window = defaultWindow(), names = new Map<string, string>(), agentIds: string[] = [], showAllRuns = false;
  let overview: TelemetryResponse<TelemetryOverview> | null = null, runs: TelemetryResponse<TelemetryRunsPage> | null = null;
  let detail: TelemetryResponse<TelemetryDetail> | null = null, selected: TelemetryRun | null = null, after: string | undefined;
  const accountKey = () => JSON.stringify([ctx.session.status, ctx.session.operator, ctx.session.user?.userId ?? null]);
  const owner = accountKey();
  const from = input("telemetry-from", utcInput(window.from), "datetime-local"), to = input("telemetry-to", utcInput(window.to), "datetime-local");
  from.step = to.step = "0.001"; from.required = to.required = true;
  const agent = select("telemetry-agent", [["", "账户总览 · 选择 Agent"]], "");

  function clear() {
    disposed = true; ++epoch; ++listEpoch; ++detailEpoch; loading = listLoading = detailLoading = false;
    overview = runs = detail = null; selected = null; names.clear(); agentIds = []; after = undefined; showAllRuns = false;
    from.value = to.value = agent.value = ""; node.replaceChildren();
  }
  function current(): boolean {
    if (disposed) return false;
    try { ctx.guard(); if (ctx.isCurrent() && accountKey() === owner) return true; } catch { /* A stale context cannot retain account data. */ }
    clear(); return false;
  }
  function valid(e: number): boolean { return current() && e === epoch; }
  function action(label: string, run: () => void, disabled = false, className = "button small"): HTMLButtonElement {
    const e = epoch, control = button(label, () => { if (valid(e) && control.isConnected && !control.disabled) run(); }, className);
    control.disabled = disabled; return control;
  }
  const dataAction = (label: string, run: () => void, disabled = false, className?: string) => action(label, run, disabled || loading || listLoading, className);
  const stageAction = (label: string, run: () => void, disabled = false, className?: string) => action(label, run, disabled || loading || listLoading || detailLoading, className);
  function error(target: string) { message.textContent = `${target}读取失败。响应格式、范围或服务不可用；保留同范围已验证数据，请显式刷新重试。`; }
  function resetDetail() { ++detailEpoch; detail = null; selected = null; after = undefined; detailLoading = false; }
  function choices() {
    const draft = agent.value;
    const options: Array<readonly [string, string]> = [["", "账户总览 · 选择 Agent"], ...agentIds.map(id => [id, agentName(id, names)] as const)];
    if (window.agentId && !agentIds.includes(window.agentId)) options.push([window.agentId, agentName(window.agentId, names)]);
    agent.replaceChildren(...options.map(([id, label]) => { const option = el("option", "", label); option.value = id; return option; }));
    agent.value = options.some(([id]) => id === draft) ? draft : window.agentId ?? "";
  }
  const emptyPanel = (text: string) => { const panel = el("section", "panel"); panel.append(el("div", "empty", text)); return panel; };
  function render() {
    if (!current()) return;
    scopeTag.textContent = window.agentId ? "Agent · " + agentName(window.agentId, names) : "账户总览";
    filterWindowText.textContent = `${time(window.from)} ≤ 时间 < ${time(window.to)} · UTC · 固定窗口`;
    node.setAttribute("aria-busy", String(loading || listLoading || detailLoading));
    overviewHost.replaceChildren(); comparisonHost.replaceChildren(); runsHost.replaceChildren(); detailHost.replaceChildren();
    if (overview?.availability === "available") overviewHost.append(overviewView(overview.data, names));
    else overviewHost.append(emptyPanel(overview?.availability === "unavailable" ? "遥测尚未采集（not_collected）。数据库不可用，不等于零运行。" : loading ? "正在读取遥测…" : "尚未读取遥测。"));
    if (namesUnavailable) overviewHost.append(coverageNote("Agent 显示名不可用；以遥测 Agent ID 展示，不影响数据归属。", true));
    comparisonHost.hidden = true;
    if (overview?.availability === "available" && !window.agentId) {
      comparisonHost.hidden = false;
      comparisonHost.append(comparisonView(overview.data, names, dataAction, chooseAgent));
      const foot = el("div", "table-foot"); foot.append(dataAction("查看全部已登记运行", () => { showAllRuns = true; void loadRuns(0); })); comparisonHost.append(foot);
    }
    if (runs?.availability === "available") {
      const page = runs.data;
      runsHost.append(runsView(page, names, dataAction, run => void loadDetail(run), () => void loadRuns(Math.max(0, page.offset - RUN_LIMIT)), () => { if (page.nextOffset !== null) void loadRuns(page.nextOffset); }));
    } else runsHost.append(el("div", "empty", runs?.availability === "unavailable" ? "已登记运行遥测尚未采集。" : window.agentId || showAllRuns ? "正在等待此范围的已登记运行。" : "选择 Agent 查看已登记运行，或明确选择全部已登记运行。"));
    if (detail?.availability === "available") {
      const value = detail.data;
      detailHost.append(detailView(value, stageAction, () => { if (value.nextCursor && selected) void loadDetail(selected, value.nextCursor); }, () => { if (selected) void loadDetail(selected); }, () => { resetDetail(); render(); }, after));
    } else if (detail?.availability === "unavailable") detailHost.append(emptyPanel("该运行遥测尚未采集。"));
    else if (detailLoading) detailHost.append(emptyPanel("正在读取阶段与独立投递证据…"));
  }
  async function requestOverview(e: number, scope: TelemetryWindow) {
    if (!valid(e)) return null;
    const payload = await ctx.request("/telemetry/overview?" + windowQuery(scope));
    return valid(e) ? readOverview(payload, scope) : null;
  }
  async function requestRuns(e: number, scope: TelemetryWindow, offset: number) {
    if (!valid(e)) return null;
    const payload = await ctx.request(`/telemetry/runs?${windowQuery(scope)}&limit=${RUN_LIMIT}&offset=${offset}`);
    return valid(e) ? readRuns(payload, scope, offset) : null;
  }
  async function refresh() {
    if (!current()) return;
    const e = ++epoch, scope = { ...window };
    ++listEpoch; ++detailEpoch; loading = true; listLoading = detailLoading = false;
    message.textContent = "正在读取固定窗口；同范围已验证数据保留至读取完成。"; render();
    try {
      // Names are decoration only. An unavailable registry must not turn valid
      // telemetry into a fabricated empty account or prevent ID-based diagnosis.
      const nameRead = ctx.request("/agents").then(value => valid(e) ? readAgentNames(value) : null).catch(() => null);
      const [nextOverview, nextRuns, nextNames] = await Promise.all([requestOverview(e, scope), window.agentId || showAllRuns ? requestRuns(e, scope, 0) : Promise.resolve(null), nameRead]);
      if (!valid(e) || !nextOverview) return;
      overview = nextOverview; runs = nextRuns; resetDetail();
      namesUnavailable = nextNames === null; names = nextNames ?? new Map();
      if (nextOverview.availability === "available" && !scope.agentId) agentIds = nextOverview.data.agents.flatMap(a => a.agentId === null ? [] : [a.agentId]);
      choices(); message.textContent = "";
    } catch { if (valid(e)) error("遥测"); }
    finally { if (valid(e)) { loading = false; render(); } }
  }
  async function loadRuns(offset: number) {
    if (!current() || loading || (!window.agentId && !showAllRuns)) return;
    const e = epoch, l = ++listEpoch, scope = { ...window };
    resetDetail(); listLoading = true; message.textContent = "正在读取已登记运行…"; render();
    try {
      const replacement = await requestRuns(e, scope, offset);
      if (!valid(e) || l !== listEpoch || !replacement) return;
      runs = replacement; message.textContent = "";
    } catch { if (valid(e) && l === listEpoch) error("已登记运行"); }
    finally { if (valid(e) && l === listEpoch) { listLoading = false; render(); } }
  }
  async function loadDetail(run: TelemetryRun, cursor?: string) {
    if (!current() || loading || listLoading || runs?.availability !== "available" || !runs.data.items.some(r => r.traceId === run.traceId)) return;
    const e = epoch, l = listEpoch, d = ++detailEpoch;
    if (selected?.traceId !== run.traceId) { detail = null; after = undefined; }
    selected = run; detailLoading = true; message.textContent = "正在读取阶段与独立投递证据…"; render();
    try {
      if (!valid(e)) return;
      const payload = await ctx.request(`/telemetry/runs/${encodeURIComponent(run.traceId)}?limit=${STAGE_LIMIT}${cursor ? "&after=" + encodeURIComponent(cursor) : ""}`);
      if (!valid(e) || l !== listEpoch || d !== detailEpoch) return;
      const replacement = readDetail(payload, run, cursor);
      if (cursor && detail?.availability === "available" && replacement.availability === "available") {
        const last = detail.data.stages.at(-1), first = replacement.data.stages[0];
        if (cursor !== detail.data.nextCursor || (last && first && compareStages(last, first) >= 0)) throw new Error("Invalid telemetry continuation");
      }
      detail = replacement; after = cursor; message.textContent = "";
    } catch { if (valid(e) && l === listEpoch && d === detailEpoch) error("阶段证据"); }
    finally { if (valid(e) && l === listEpoch && d === detailEpoch) { detailLoading = false; render(); } }
  }
  function apply(scope: TelemetryWindow) {
    if (!current()) return;
    if (!sameWindow(scope, window)) {
      // No old-scope data is retained while a different filter is in flight.
      overview = runs = null; resetDetail(); showAllRuns = false;
    }
    window = scope; void refresh();
  }
  function chooseAgent(id: string) {
    if (!current() || !agentIds.includes(id)) return;
    agent.value = id; from.value = utcInput(window.from); to.value = utcInput(window.to);
    apply({ from: window.from, to: window.to, agentId: id });
  }
  const filterLabel = (text: string, control: HTMLElement) => {
    const label = el("label", "filter", text); label.setAttribute("for", control.id); label.append(control); return label;
  };
  const applyButton = button("应用筛选", () => {}, "button small"); applyButton.type = "submit";
  toolbar.addEventListener("submit", event => {
    event.preventDefault(); if (!current()) return;
    try {
      if (agent.value && !agentIds.includes(agent.value) && agent.value !== window.agentId) throw new Error("Unknown agent");
      apply(windowFromInputs(from.value, to.value, agent.value));
    } catch { message.textContent = "请填写有效 UTC 时间：开始必须早于结束，范围不超过 366 天；筛选尚未应用。"; }
  });
  const reset = button("重置为最近 7 天", () => {
    if (!current() || !reset.isConnected) return;
    const scope = defaultWindow(); from.value = utcInput(scope.from); to.value = utcInput(scope.to); agent.value = ""; showAllRuns = false;
    overview = runs = null; resetDetail(); apply(scope);
  }, "button text");
  const filterWindow = el("span", "filter-window"); filterWindow.append(icon("clock"), filterWindowText);
  toolbar.append(filterLabel("开始 · UTC（包含）", from), filterLabel("结束 · UTC（不包含）", to), filterLabel("Agent", agent), applyButton, reset, filterWindow);
  // The capability statement moved from an always-on details block into a
  // dialog so the page opens on data; the copy itself is unchanged.
  const boundaryDialog = el("dialog"); boundaryDialog.setAttribute("aria-labelledby", "telemetry-boundary-title");
  const boundaryTitle = el("h2", "", "数据口径与能力边界"); boundaryTitle.id = "telemetry-boundary-title";
  const closeBoundary = button("×", () => boundaryDialog.close(), ""); closeBoundary.setAttribute("aria-label", "关闭数据口径");
  const modalHead = el("div", "modal-head"); modalHead.append(boundaryTitle, closeBoundary);
  const modalBody = el("div", "modal-body");
  modalBody.append(note("仅展示已接入的部分模型、工具与运行证据，并非全部 Runtime 指标。缺失用量从不补 0；部分量显示已知下界。"),
    note("已登记运行按宿主开始时间筛选，物理流和用量按事件时间筛选。缓存、输出、推理与原始总量分别显示；归一化由服务端按缓存语义计算，不重复相加。"),
    note("microunits 仅为提供方上报值，currency 未知：未计价。无可信币种或价格，不换算金额；不计入上下文压力。汇总投递指标不可用；逐运行详情单独展示保留的投递事实。"));
  boundaryDialog.append(modalHead, modalBody);
  const boundaryButton = el("button", "button"); boundaryButton.type = "button";
  boundaryButton.append(icon("info"), "数据口径"); boundaryButton.addEventListener("click", () => boundaryDialog.showModal());
  const refreshButton = button("刷新遥测", () => { if (current() && refreshButton.isConnected) void refresh(); }, "button primary");
  const titleWrap = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "遥测"), scopeTag);
  titleWrap.append(titleLine, note("账户 → Agent → 已登记运行 → 阶段证据。只读诊断，不执行模型或重发消息。"));
  const headActions = el("div", "buttons"); headActions.append(boundaryButton, refreshButton);
  heading.append(titleWrap, headActions);
  node.append(heading, toolbar, message, overviewHost, comparisonHost, runsHost, detailHost, boundaryDialog); render();
  // FeaturePage.isBusy protects mutations in the shell, not cancellable reads.
  // Loading is exposed through aria-busy; leaving invalidates every read scope.
  return { node, refresh, isDirty: () => false, isBusy: () => false, beforeLeave: async () => true, dispose: clear };
}
