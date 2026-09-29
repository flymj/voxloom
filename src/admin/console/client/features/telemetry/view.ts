import { el, note, tableScroll } from "../../ui/dom.ts";
import { DELIVERY_SCOPES, deliveryScopeOf, formatQuantity, time, usageLabels, type DeliveryScope, type TelemetryDetail, type TelemetryOverview, type TelemetryRun, type TelemetryRunsPage, type TelemetryStage, type TelemetryTotals } from "./model.ts";

type Action = (label: string, run: () => void, disabled?: boolean, className?: string) => HTMLButtonElement;
export const agentName = (id: string | null, names: Map<string, string>): string => id === null ? "未归属 Agent" : names.get(id) || id;
const attemptCount = (t: TelemetryTotals, value: number): string => t.model.countsCoverage === "unavailable" ? "不可用" : (t.model.countsCoverage === "partial" ? "至少 " : "") + value;
function subsection(text: string) { const row = el("div", "section-heading"); row.append(el("h3", "", text)); return row; }
function panelTitle(title: string, caption: string) { const row = el("div", "panel-title"); row.append(el("h2", "", title), el("span", "", caption)); return row; }
/* Coverage lines keep their full sentence in one element so copied text and
   test assertions see the contiguous wording; only the leading label is
   visually emphasized. */
export function coverageNote(text: string, warn = false): HTMLElement {
  const p = el("p", warn ? "coverage-note warn" : "coverage-note");
  const split = text.indexOf("：");
  if (split > 0 && split < 24) p.append(el("strong", "", text.slice(0, split + 1)), text.slice(split + 1));
  else p.textContent = text;
  return p;
}
function properties(entries: Array<readonly [string, string | number | null]>) {
  const dl = el("dl", "properties wide");
  for (const [label, value] of entries) dl.append(el("dt", "", label), el("dd", "mono", value === null ? "不可用" : String(value)));
  return dl;
}
export function table(headers: string[], rows: HTMLElement[][], className = "", rowIds: string[] = []): HTMLElement {
  const t = el("table", "agents-table" + (className ? " " + className : "")), scroll = tableScroll(t), head = el("thead"), tr = el("tr"), body = el("tbody");
  for (const label of headers) { const th = el("th", "", label); th.setAttribute("scope", "col"); tr.append(th); }
  head.append(tr);
  rows.forEach((cells, index) => { const row = el("tr"); if (rowIds[index]) row.id = rowIds[index]!; for (const content of cells) { const td = el("td"); td.append(content); row.append(td); } body.append(row); });
  t.append(head, body); scroll.append(t); return scroll;
}
const cell = (value: string | number) => el("span", "", String(value));
function metric(id: string, label: string, value: string, caption = "") {
  const item = el("div", "metric"); if (id) item.id = id;
  item.append(el("span", "metric-label", label), el("strong", value.length > 9 ? "metric-value compact" : "metric-value", value));
  if (caption) item.append(el("span", "metric-note", caption));
  return item;
}
/* The strip carries the two run counters plus the three headline usage
   quantities; the full nine-key breakdown stays in the usage table below. */
const STRIP_USAGE = ["normalizedTotalTokens", "normalizedInputTokens", "outputTokens"] as const;
function metricsStrip(t: TelemetryTotals, ids: boolean, framed: boolean): HTMLElement {
  const strip = el("div", framed ? "panel metrics" : "metrics inset");
  strip.setAttribute("aria-label", "范围汇总");
  strip.append(metric(ids ? "telemetry-public-count" : "", "已登记运行", String(t.publicRunCount), "宿主登记数；别名单独计数，登记不代表公开共享"),
    metric(ids ? "telemetry-stream-count" : "", "物理事件流", String(t.physicalStreamCount), "去重的 Runtime + raw run"));
  for (const key of STRIP_USAGE) strip.append(metric(ids ? "telemetry-" + key : "", usageLabels[key], formatQuantity(t.usage[key]), "覆盖：" + t.usage[key].coverage));
  return strip;
}
function usageBlock(t: TelemetryTotals, ids: boolean, framed: boolean): HTMLElement {
  const keys = (Object.keys(usageLabels) as Array<keyof typeof usageLabels>).filter(key => !(STRIP_USAGE as readonly string[]).includes(key));
  const grid = table(["量", "值", "覆盖"], keys.map(key => [
    cell(usageLabels[key]), el("span", "mono", formatQuantity(t.usage[key])), cell("覆盖：" + t.usage[key].coverage),
  ]), "usage-table", keys.map(key => ids ? "telemetry-" + key : ""));
  if (!framed) { const body = el("div"); body.append(subsection("模型用量 · 完整口径"), grid); return body; }
  const panel = el("section", "panel");
  panel.append(panelTitle("模型用量 · 完整口径", "缓存、输出、推理与原始总量分别显示，不重复相加"), grid);
  return panel;
}
function coverageNotes(t: TelemetryTotals): HTMLElement[] {
  const s = t.summary, out: HTMLElement[] = [];
  const count = (value: number) => attemptCount(t, value);
  const partial = s.coverage === "partial" || t.model.countsCoverage === "partial";
  const scanCoverage = s.truncated ? "（部分/截断）" : partial ? "（部分）" : "";
  const scanned = (label: string, value: number) => `扫描内已见${label}：${value}${scanCoverage}`;
  out.push(coverageNote(`采集覆盖：${s.coverage} · 已扫描 / 保留事件 ${s.scannedEventCount} / ${s.eventCount} · 扫描上限 ${s.eventScanLimit}`));
  out.push(coverageNote(`receipt 尝试：${count(t.model.providerAttemptCount)} · started 回退：${count(t.model.startedFallbackCount)} · ${scanned("尚未关联用量的尝试", t.model.missingUsageAttemptCount)} · ${scanned("未关联用量事件", t.model.uncorrelatedUsageEventCount)}`));
  out.push(coverageNote(`尝试计数覆盖：${t.model.countsCoverage} · 身份覆盖：${t.model.identityCoverage} · ${scanned("用量事件", t.usage.eventCount)}（不是调用次数）`));
  if (s.truncated || partial) out.push(coverageNote("扫描内尚未关联用量的尝试不是缺失用量总数或下界；未扫描或未采集部分是否存在对应的用量事件未知。", true));
  out.push(coverageNote(`待采集运行：${s.pendingRunCount} · 不可用运行：${s.unavailableRunCount} · 部分运行：${s.partialRunCount} · 有缺口运行：${s.gapRunCount}`));
  // Query counts unsupported contracts over the full retained event scope in SQL,
  // unlike the usage/model counters accumulated only inside the bounded scan.
  out.push(coverageNote(`契约版本：${s.contractVersions.join(", ") || "不可用"} · 保留范围内不支持的契约事件：${s.unsupportedContractEventCount}${s.truncated ? "（含未扫描事件）" : ""}`));
  if (s.truncated) out.push(coverageNote("扫描已截断：用量数量仅显示保留证据的已知下界，不能视为完整用量。", true));
  if (s.gapReasons.length) out.push(coverageNote("采集缺口：" + s.gapReasons.join("、"), true));
  if (s.diagnosticsTruncated) out.push(coverageNote("缺口 / 契约诊断已截断。", true));
  out.push(coverageNote("汇总投递：不可用 · 请查看逐运行投递事实；运行完成不表示结果已送达。"));
  return out;
}
export function totalsView(t: TelemetryTotals, ids = true, framed = true): HTMLElement {
  const body = el("div");
  body.append(metricsStrip(t, ids, framed), usageBlock(t, ids, framed), ...coverageNotes(t));
  return body;
}
export function overviewView(o: TelemetryOverview, names: Map<string, string>): HTMLElement {
  const body = el("div"); body.append(totalsView(o, true, true));
  if (o.publicRunCount === 0) body.append(coverageNote("当前时间范围没有已登记运行。事件时间内仍可能有早先运行的保留证据；没有用量不等于零消耗。"));
  return body;
}
export function comparisonView(o: TelemetryOverview, names: Map<string, string>, action: Action, choose: (id: string) => void): HTMLElement {
  const body = el("div");
  body.append(panelTitle("Agent 对比", "同一固定时间范围 · 未归属项单独列出"));
  body.append(note("同一固定时间范围；选择 Agent 后读取已登记运行。未归属项不借用其他 Agent 的身份。", "subview-note"));
  body.append(table(["Agent", "已登记运行 / 物理流", "receipt / started", "归一化总 Tokens", "覆盖"], o.agents.map(a => [
    a.agentId === null ? cell("未归属 Agent") : action("查看 Agent " + agentName(a.agentId, names), () => choose(a.agentId!), false, "agent-link"),
    cell(`${a.publicRunCount} / ${a.physicalStreamCount}`), cell(`${attemptCount(a, a.model.providerAttemptCount)} / ${attemptCount(a, a.model.startedFallbackCount)}`),
    cell(formatQuantity(a.usage.normalizedTotalTokens)), cell(a.summary.coverage),
  ]), "comparison-table"));
  if (!o.agents.length) body.append(el("div", "empty", "当前范围没有已登记运行的 Agent；先运行一个 Agent 或调整时间范围。"));
  if (o.agentGroupsTruncated) body.append(note(`Agent 分组已截断（上限 ${o.agentGroupLimit}）；不可将可见行相加当作账户总量。`, "subview-note last"));
  return body;
}
export function runsView(page: TelemetryRunsPage, names: Map<string, string>, action: Action, choose: (run: TelemetryRun) => void, previous: () => void, next: () => void): HTMLElement {
  const body = el("div");
  body.append(panelTitle("已登记运行", "按宿主开始时间筛选 · 点击查看阶段与投递证据"));
  body.append(table(["运行 / Agent", "归属", "执行 / 覆盖", "开始 / 更新 · UTC", "投递"], page.items.map(r => {
    const label = el("div"); label.append(action("查看运行 " + r.publicRunId, () => choose(r), false, "title-button"), el("span", "agent-sub", agentName(r.agentId, names)), el("span", "agent-sub mono", r.traceId));
    return [label, cell(`${r.source} · Agent v${r.agentRevision ?? "不可用"}${r.registeredAgentId !== r.agentId ? " · 由同归属流关联" : ""}`),
      cell(`${r.status} · ${r.coverage}${r.gap ? " · " + r.gap : ""}`), cell(`${time(r.startedAt)} / ${time(r.updatedAt)}`), cell("查看详情中的保留事实")];
  }), "records-table"));
  if (!page.items.length) body.append(el("div", "empty", "此页没有已登记运行；可返回上一页或调整时间范围。"));
  const foot = el("div", "table-foot"), pager = el("span", "buttons");
  pager.append(action("上一页运行", previous, page.offset === 0), action("下一页运行", next, page.nextOffset === null));
  foot.append(cell(`已登记运行 ${page.publicRunCount} · offset ${page.offset} · 本页 ${page.items.length}`), pager);
  body.append(foot); return body;
}
function stageView(s: TelemetryStage): HTMLElement {
  const item = el("details", "skill-binding"), title = el("summary", "mono", `${s.sequence} · ${s.kind} · ${time(s.occurredAt)}`);
  item.append(title, properties([["类型", s.category], ["Runtime", s.runtimeIdentity], ["原始流", s.rawRunId], ["契约版本", s.contractVersion], ["事件时间 UTC", time(s.occurredAt)]]));
  if (s.unsupportedContract) { item.append(note("不支持的契约：阶段字段不可用，不推测模型、工具或用量。", "message")); return item; }
  if (s.category === "model" || s.category === "tool") {
    item.append(properties([["请求 ID", s.requestId], ["状态", s.status], ["错误码", s.errorCode], ["耗时 ms", s.duration.valueMs], ["耗时证据", s.duration.evidence], ["起点 sequence", s.duration.fromSequence]]));
    if (s.category === "tool") item.append(properties([["工具 ID", s.toolId]]));
    else {
      item.append(properties([["Provider ID", s.providerId], ["模型绑定", s.modelBinding], ["上游模型", s.upstreamModel], ["API 格式", s.apiFormat], ["HTTP 状态", s.statusCode], ["Provider 码", s.providerCode],
        ["尝试证据", s.attempt ? `${s.attempt.evidence} · sequence ${s.attempt.sequence} · providerAttempt ${s.attempt.providerAttempt ?? "不可用"} · ${s.attempt.identityCoverage}` : null]]));
      if (!s.usage) item.append(note("此事件用量：不可用（不是 0）。"));
      else {
        const u = s.usage;
        item.append(note(`用量覆盖：${u.availability} · 缓存覆盖：${u.cacheStatus} · 缓存语义：${u.cacheSemantics}`));
        item.append(properties((Object.keys(usageLabels) as Array<keyof typeof usageLabels>).map(key => [usageLabels[key], u[key]])));
        if (u.normalizedTotalTokens === null && u.minimumTotalTokens !== null) item.append(note(`归一化总量至少 ${u.minimumTotalTokens}（已知下界）`));
      }
    }
  } else if (s.category === "run") item.append(properties([["运行状态", s.status]]));
  else item.append(note("仅保留事件身份；没有可展示的类型化字段。"));
  return item;
}
const scopeLabels: Record<DeliveryScope, string> = { conversation: "会话", coding: "编码任务", routine: "定时任务", announcement: "公告" };
function deliveryView(d: TelemetryDetail["delivery"]): HTMLElement {
  const section = el("section", "detail-body"); section.id = "telemetry-delivery";
  section.append(subsection(`投递事实 · ${d.coverage === "partial" ? "部分历史" : "不可用"}`));
  section.append(coverageNote(`覆盖：${d.coverage === "partial" ? "部分历史" : "不可用"} · 保留记录 ${d.records.length} / 上限 200${d.truncated ? " · 已截断" : ""}`));
  const countOf = (scope: DeliveryScope) => d.records.filter(r => deliveryScopeOf(r.source) === scope).length;
  section.append(coverageNote("按来源关联：" + DELIVERY_SCOPES.map(scope => `${scopeLabels[scope]} ${d.association[scope]}（${countOf(scope)} 条）`).join(" · ")));
  const ambiguous = DELIVERY_SCOPES.filter(scope => d.association[scope] === "ambiguous");
  if (ambiguous.length) section.append(coverageNote(`歧义关联：${ambiguous.map(scope => scopeLabels[scope]).join("、")}。该来源没有挂载记录，不推测其投递结果。`, true));
  const linked = DELIVERY_SCOPES.filter(scope => !["ambiguous", "unavailable"].includes(d.association[scope]) && countOf(scope) === 0);
  if (linked.length) section.append(coverageNote(`${linked.map(scope => scopeLabels[scope]).join("、")} 已关联但没有保留投递记录；不是零次发送，也不是失败。`, true));
  section.append(coverageNote("快照仅表示最新状态，不是完整尝试历史；attemptCount / sequence 不是物理发送次数。模型完成不证明送达；outcome_unknown 不证明失败。"));
  if (d.association.coding === "task_attempt") section.append(coverageNote("关联范围为任务尝试，不表示一个模型运行对应一次投递；producer_reported 时间不用于推算延迟。"));
  if (d.notes.includes("worker_dispatcher_projection_not_platform_publication")) section.append(coverageNote("仅工作进程 / dispatcher 投影，不证明平台发布。"));
  const receipts = { provider_id: "提供方 ID", host_generated: "宿主生成回执（非提供方 ID）", tracking_id: "跟踪 ID（不证明送达）" };
  const evidence = { latest_snapshot: "最新快照 · 部分历史", durable_event: "持久事件 · 部分历史", immutable_link: "不可变元数据关联" };
  for (const r of d.records) {
    const item = el("details", "skill-binding");
    item.append(el("summary", "mono", `${r.source} · ${r.kind} · ${r.state ?? "状态未知"}`));
    item.append(properties([["证据", evidence[r.evidence]], ["标识", r.id], ["时间 UTC", r.occurredAt === null ? null : time(r.occurredAt)], ["时间来源", r.timestampBasis],
      ["事件序号", r.sequence], ["计数快照 / 声明尝试", r.attemptCount], ["提供方序号快照", r.providerSequence], ["回执类别", r.receiptKind ? receipts[r.receiptKind] : null], ["回执", r.receipt], ["错误码", r.errorCode],
      ["任务", r.taskId], ["任务尝试", r.attemptId], ["公告", r.announcementId], ["目标", r.targetId], ["Routine Job", r.jobId], ["Job 尝试", r.jobAttempt], ["Allocation", r.allocationId], ["Agent", r.agentId], ["Agent 修订", r.agentRevision]]));
    section.append(item);
  }
  if (!d.records.length) section.append(coverageNote("没有可安全关联的投递证据；不推测成功或失败。"));
  if (d.notes.length) section.append(coverageNote("证据限制：" + d.notes.join(" · ")));
  return section;
}
export function detailView(d: TelemetryDetail, action: Action, next: () => void, first: () => void, close: () => void, after?: string): HTMLElement {
  const body = el("section", "panel");
  const head = el("div", "detail-head"), heading = el("div", "detail-title");
  heading.append(el("h2", "", "运行 · " + d.run.publicRunId), el("p", "", "阶段证据与独立投递事实 · 只读"));
  head.append(heading); body.append(head);
  const tools = el("div", "detail-actions");
  tools.append(action("关闭详情", close), action("返回阶段首页", first, !after), action("下一页阶段", next, d.nextCursor === null));
  body.append(tools);
  const main = el("div", "detail-body");
  main.append(properties([["Trace ID", d.run.traceId], ["Runtime", d.run.runtimeIdentity], ["Agent ID", d.run.agentId], ["注册 Agent ID", d.run.registeredAgentId], ["Agent 修订", d.run.agentRevision],
    ["安装实例", d.run.installationId], ["任务 / 尝试", `${d.run.taskId ?? "不可用"} / ${d.run.attemptId ?? "不可用"}`], ["关联 ID", d.run.correlationId], ["模型 ID", d.run.modelId],
    ["状态 / 采集", `${d.run.status} / ${d.run.coverage}`], ["已采集 / 最新 sequence", `${d.run.sequence} / ${d.run.latestSequence}`], ["开始 UTC", time(d.run.startedAt)], ["更新 UTC", time(d.run.updatedAt)], ["缺口", d.run.gap]]));
  main.append(coverageNote("以下为此已登记运行关联流的全部保留时间范围，不局限于上方筛选窗口；别名不代表额外物理调用。"), totalsView(d, false, false));
  main.append(subsection("阶段证据"), note(`本页 ${d.stages.length} 个事件 · 每次最多 50 个 · 按事件时间、原始流与 sequence 排序；不是完整调用链。`));
  const stages = el("div"); stages.id = "telemetry-stages";
  for (const stage of d.stages) stages.append(stageView(stage));
  if (!d.stages.length) stages.append(note("没有保留的阶段证据。"));
  main.append(stages);
  body.append(main, deliveryView(d.delivery)); return body;
}
