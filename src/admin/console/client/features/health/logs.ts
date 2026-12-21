import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status } from "../../ui/dom.ts";

import { collect, draw, type Activity, type Metric, type Period } from "./log-chart.ts";

type Snapshot = {
  activity?: Activity | null;
  platform: string; at: number; partial: boolean; suppressed: number;
  disk: { total: number; available: number; inodesFree: number | null } | null;
  totals: Record<"logs" | "traces" | "events" | "audit" | "archives", number>;
  journal: { usage: string | null; units: { unit: string; count: number | null }[] } | null;
};
function size(bytes: number) {
  const scale = Math.min(4, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return Number((bytes / 1024 ** scale).toFixed(1)) + " " + ["B", "KiB", "MiB", "GiB", "TiB"][scale];
}

export function createLogMonitor(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page log-monitor"), header = el("header", "page-head");
  const body = el("div", "log-grid"), message = status();
  const reload = button("刷新", () => { void refresh(); });
  node.dataset.design = "v2";
  header.append(el("h1", "", "日志监控"), reload);
  const analysis = el("section", "log-analysis");
  const toolbar = el("div", "log-options"), charts = el("div", "log-grid"), coverage = el("p", "hint");
  const trend = el("section", "panel"), ranking = el("section", "panel");
  charts.append(trend, ranking);
  toolbar.append(el("h2", "", "日志量统计"));
  let period: Period = "day", metric: Metric = "bytes", activity: Activity | null = null;
  function choices<T extends string>(name: string, items: [T, string][], initial: T, choose: (value: T) => void) {
    const group = el("div", "log-switch");
    group.setAttribute("role", "group"); group.setAttribute("aria-label", name);
    for (const [value, label] of items) {
      const control = button(label, () => {
        choose(value);
        for (const item of Array.from(group.children)) item.setAttribute("aria-pressed", String(item === control));
        paintActivity();
      }, "button");
      control.setAttribute("aria-pressed", String(value === initial));
      group.append(control);
    }
    toolbar.append(group);
  }
  choices<Period>("统计周期", [["day", "日"], ["week", "周"], ["month", "月"]], period, value => { period = value; });
  toolbar.append(el("span", "muted", "群排名按"));
  choices<Metric>("群排名指标", [["bytes", "字节数"], ["count", "条数"]], metric, value => { metric = value; });
  const dates = el("div", "log-dates"), summary = el("div", "log-summary");
  let custom = false;
  function dateInput(id: string, name: string) {
    const label = el("label", "", name), input = el("input");
    input.id = id; input.type = "date";
    input.addEventListener("change", () => { custom = true; paintActivity(); });
    label.append(input); dates.append(label);
    return input;
  }
  const start = dateInput("log-start", "开始日期"), end = dateInput("log-end", "结束日期");
  dates.append(button("恢复默认", () => { custom = false; paintActivity(); }));
  analysis.append(toolbar, dates, coverage, summary, charts);
  analysis.hidden = true;
  node.append(header, message, analysis, body);
  let disposed = false, loading = false;
  let previous: { bytes: number; at: number } | undefined;
  const alive = () => !disposed && ctx.isCurrent() && ctx.session.operator;
  function paintActivity() {
    const expanded = trend.querySelector("details")?.open ?? false;
    const left = trend.querySelector(".log-plot")?.scrollLeft ?? 0;
    summary.replaceChildren(); trend.replaceChildren(); ranking.replaceChildren();
    charts.hidden = true;
    if (!activity) { coverage.textContent = "暂未获取日志趋势，请稍后刷新。"; return; }
    const result = collect(activity, period, start, end, custom);
    if (!result) { coverage.textContent = "请选择最近 370 天内有效的起止日期，开始日期不能晚于结束日期。"; return; }
    coverage.textContent = "北京时间 · 周一为周起点 · 可用记录自 " + result.since + " 起，仅统计选中日期内的进程日志与已确认的群执行轨迹。" +
      (activity.gap || !activity.groups || activity.groups.partial ? "部分记录缺失，统计可能偏低。" : "");
    if (!result.points.length) { coverage.textContent += " 所选时段无历史数据。"; return; }
    charts.hidden = false;
    const format = (n: number) => metric === "count" ? n.toLocaleString() + " 条" : size(n);
    const { total } = result;
    function card(name: string, volume: {count: number; bytes: number}, className = "") {
      const item = el("div", className);
      const share = total.bytes ? (volume.bytes * 100 / total.bytes).toFixed(1) + "%" : "—";
      item.append(el("span", "", name), el("strong", "", size(volume.bytes)),
        el("small", "", volume.count.toLocaleString() + " 条" + (volume === total ? "" : " · " + share)));
      summary.append(item);
    }
    card("区间总量", result.total); card("系统警告", result.warnings, "log-warnings");
    card("群执行日志", result.grouped); card("其他进程日志", result.other);
    const title = (label: string, subtitle: string) => {
      const head = el("div", "panel-title");
      head.append(el("h2", "", label), el("span", "muted", subtitle));
      return head;
    };
    trend.append(title("日志大小趋势", "柱 · 本期写入量　线 · 区间累计量"), draw(result.points, period, size));
    const details = el("details"), list = el("div", "log-series");
    details.open = expanded;
    const plot = trend.querySelector(".log-plot");
    if (plot) plot.scrollLeft = left;
    details.append(el("summary", "", "查看分期明细"), list);
    let sum = 0;
    for (const [date, volume] of result.points) {
      sum += volume.bytes;
      const row = el("div", "log-point");
      row.append(el("span", "", period === "month" ? date.slice(0, 7) : date), el("span", "", size(volume.bytes)), el("span", "", "累计 " + size(sum)));
      list.append(row);
    }
    trend.append(details);
    ranking.append(title("群日志 Top 10", metric === "count" ? "按条数" : "按字节数"));
    const ranked = result.groups.sort((a, b) => b[metric] - a[metric] || a.id.localeCompare(b.id)).slice(0, 10);
    if (!ranked.length) ranking.append(note(activity.groups ? "该时段暂无可确认归属的群执行日志。" : "暂未获取群日志数据。"));
    ranked.forEach((item, i) => {
      const line = el("div", "log-rank");
      const name = el("span", "", ranked.some(g => g.id !== item.id && g.name === item.name) ? item.name + " · " + item.id.slice(0, 6) : item.name);
      const value = el("strong", "", format(item[metric]));
      value.append(el("small", "muted", metric === "count" ? size(item.bytes) : item.count.toLocaleString() + " 条"));
      line.append(el("span", "log-position", String(i + 1)), name, value);
      ranking.append(line);
    });
  }
  function panel(title: string, caption: string) {
    const box = el("section", "panel"), heading = el("div", "panel-title");
    heading.append(el("h2", "", title), el("span", "muted", caption));
    box.append(heading);
    body.append(box);
    return box;
  }
  function row(box: HTMLElement, label: string, value: string, warning = false) {
    const line = el("div", "log-reading");
    line.append(el("span", "", label), el("strong", warning ? "warning" : "", value));
    box.append(line);
  }
  function render(data: Snapshot) {
    body.replaceChildren();
    activity = data.activity ?? null;
    analysis.hidden = false;
    paintActivity();
    const disk = data.disk;
    const summary = panel("数据盘", data.platform === "linux" ? "Linux" : data.platform);
    if (disk && disk.total > 0) {
      const free = disk.available / disk.total;
      const meter = el("progress");
      meter.className = free < .05 ? "error" : free < .2 ? "warning" : "";
      meter.max = disk.total;
      meter.value = disk.total - disk.available;
      meter.setAttribute("aria-label", "已使用及预留空间");
      summary.append(el("strong", "log-total", size(disk.available) + " 可用"), meter);
      row(summary, "总容量 " + size(disk.total), "剩余 " + (free * 100).toFixed(1) + "%", free < .2);
      if (disk.inodesFree !== null) row(summary, "可用 inode", disk.inodesFree.toLocaleString(), !disk.inodesFree);
      if (free < .2) summary.append(note(free < .05 ? "空间严重不足，轨迹写入将暂停。请立即释放空间。" : "磁盘剩余空间低于 20%，请检查增长较快的目录。", "hint warning"));
    } else summary.append(note("无法读取文件系统容量。", "hint warning"));
    const t = data.totals;
    const bytes = t.logs + t.events + t.traces + t.audit + t.archives;
    const files = panel("日志文件", data.partial ? "统计不完整" : "数据目录合计 " + size(bytes));
    if (previous && !data.partial && data.at > previous.at) {
      const diff = bytes - previous.bytes;
      row(summary, "近 " + Math.round((data.at - previous.at) / 1000) + " 秒日志变化", (diff < 0 ? "−" : diff > 0 ? "+" : "") + size(Math.abs(diff)));
    }
    previous = data.partial ? undefined : { at: data.at, bytes };
    row(files, "进程日志", size(t.logs));
    row(files, "执行轨迹", size(t.traces) + " / 1 GiB", t.traces > 1024 ** 3);
    row(files, "任务事件（含保留项）", size(t.events));
    row(files, "技能审计", size(t.audit));
    row(files, "审计归档", size(t.archives));
    if (data.partial) files.append(note("存在无法读取或未扫描的目录，数值仅供参考。", "hint warning"));
    if (data.journal && data.journal.usage === null && data.journal.units.every(unit => unit.count === null)) {
      const system = panel("systemd 日志", "不可用");
      system.append(note("当前环境无法读取系统日志。请检查 journalctl 是否可用，以及服务账号是否有读取权限。"));
    } else if (data.journal) {
      const system = panel("systemd 日志", "最近 1 小时");
      row(system, "可见 journal 总占用", data.journal.usage ?? "不可用");
      for (const { unit, count } of data.journal.units) {
        row(system, unit, count === null ? "不可用" : count >= 500 ? "≥ 500 条" : count + " 条", !!count);
      }
      system.append(note("按 journal 优先级统计警告及以上记录。总占用包含其他服务，结果受当前账号权限限制。"));
    }
    const errors = panel("重复错误", "Console 本次启动以来");
    errors.append(el("strong", "log-total", "已合并 " + data.suppressed.toLocaleString() + " 条"));
    errors.append(note("相同错误首次立即记录，60 秒后汇总重复次数。不同请求的关联 ID 分开统计。"));
  }
  async function refresh() {
    if (!alive() || loading) return;
    loading = reload.disabled = true;
    message.textContent = "正在读取日志用量…";
    try {
      const data = await ctx.request("/platform/logs") as Snapshot;
      if (!alive()) return;
      render(data);
      message.textContent = "更新于 " + new Date(data.at).toLocaleTimeString() + " · 每 30 秒自动刷新";
    } catch {
      if (alive()) { body.replaceChildren(); analysis.hidden = true; message.textContent = "读取失败，请稍后刷新。"; }
    } finally { loading = reload.disabled = false; }
  }
  const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 30_000);
  return { node, refresh, isDirty: () => false, isBusy: () => loading, beforeLeave: async () => true,
    dispose() { disposed = true; clearInterval(timer); node.replaceChildren(); } };
}
