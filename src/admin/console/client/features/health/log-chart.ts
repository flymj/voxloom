import { el } from "../../ui/dom.ts";

export type Period = "day" | "week" | "month";
export type Metric = "count" | "bytes";
type Volume = { count: number; bytes: number };
type Group = Volume & { id: string; name: string };
export type Activity = {
  daily: (Volume & { date: string; warnings: number; warningBytes: number })[];
  groups: { rows: (Group & { date: string })[]; partial: boolean } | null;
  since: string; at: number; gap: boolean;
};
const dayMs = 86400000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
function bucket(date: string, period: Period) {
  const time = Date.parse(date);
  if (period === "week") return iso(time - ((new Date(time).getUTCDay() + 6) % 7) * dayMs);
  return period === "month" ? date.slice(0, 7) + "-01" : date;
}
function add(to: Volume, from: Volume) { to.count += from.count; to.bytes += from.bytes; }
const zero = () => ({ count: 0, bytes: 0 });

export function collect(data: Activity, period: Period, start: HTMLInputElement, end: HTMLInputElement, custom: boolean) {
  const today = iso(data.at + 8 * 3600_000), time = Date.parse(today);
  start.max = end.max = today;
  start.min = end.min = iso(time - 369 * dayMs);
  if (!custom) {
    const d = new Date(time);
    start.value = period === "day" ? iso(time - 13 * dayMs) : period === "week" ? iso(Date.parse(bucket(today, "week")) - 77 * dayMs)
      : iso(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 11, 1));
    end.value = today;
  }
  const first = start.value, last = end.value;
  if (!first || !last || first > last || first < start.min || last > today) return null;
  const points = new Map<string, Volume>(), groups = new Map<string, Group>();
  const total = zero(), warnings = zero(), grouped = zero(), other = zero();
  const since = data.groups?.rows.reduce((date, row) => row.date < date ? row.date : date, data.since) ?? data.since;
  for (let t = Date.parse(first); t <= Date.parse(last); t += dayMs) {
    const date = iso(t);
    if (date >= since) points.set(bucket(date, period), zero());
  }
  function include(row: Volume & { date: string }) {
    if (row.date < first || row.date > last) return false;
    const point = points.get(bucket(row.date, period));
    if (!point) return false;
    add(point, row); add(total, row);
    return true;
  }
  for (const row of data.daily) if (include(row)) {
    add(warnings, { count: row.warnings, bytes: row.warningBytes });
    add(other, { count: row.count - row.warnings, bytes: row.bytes - row.warningBytes });
  }
  for (const row of data.groups?.rows ?? []) if (include(row)) {
    add(grouped, row);
    const group = groups.get(row.id) ?? { id: row.id, name: row.name, ...zero() };
    add(group, row); groups.set(row.id, group);
  }
  return { total, warnings, grouped, other, since, points: [...points], groups: [...groups.values()] };
}

function svg(tag: string, attrs: Record<string, string | number>, text?: string) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
  if (text !== undefined) element.textContent = text;
  return element;
}

export function draw(points: [string, Volume][], period: Period, format: (n: number) => string) {
  const host = el("div", "log-plot"), detail = el("p", "log-detail");
  const width = Math.max(560, points.length * 22 + 144), step = (width - 144) / points.length;
  const total = points.reduce((sum, [, p]) => sum + p.bytes, 0);
  const scale = 192 / Math.max(1, total);
  const chart = svg("svg", { viewBox: "0 0 " + width + " 258", width, height: 258, role: "img", "aria-label": "纵轴为日志大小，柱状图为周期写入量，折线为区间累计量" });
  for (let i = 0; i <= 4; i++) {
    const y = 218 - i * 48;
    chart.append(svg("line", { x1: 72, x2: width - 72, y1: y, y2: y, stroke: "#d9e2e8" }));
    if (!i || total >= 4 || (i === 4 && total)) chart.append(svg("text", { x: 66, y: y + 4, "text-anchor": "end", fill: "#425e67" }, format(Math.round(i * total / 4))));
  }
  const line: string[] = [], hits: SVGElement[] = [];
  let sum = 0;
  points.forEach(([date, point], i) => {
    const x = 72 + (i + .5) * step, value = point.bytes, height = value * scale;
    const bar = Math.min(36, step * .64);
    sum += value;
    const y = 218 - sum * scale;
    chart.append(svg("rect", { x: x - bar / 2, y: 218 - height, width: bar, height, rx: 3, fill: "#21838a" }));
    line.push(x + "," + y);
    const label = period === "month" ? date.slice(0, 7) : date.slice(5);
    if (i % Math.ceil(60 / step) === 0) chart.append(svg("text", { x, y: 242, "text-anchor": "middle", fill: "#425e67" }, label));
    const description = (period === "month" ? label : date) + (period === "week" ? " 当周" : "") +
      " · 写入 " + format(value) + " · 累计 " + format(sum);
    const hit = svg("rect", { x: x - step / 2, y: 20, width: step, height: 200, fill: "transparent", "aria-label": description });
    hit.append(svg("title", {}, description));
    const show = () => { detail.textContent = description; };
    hit.addEventListener("pointerenter", show); hit.addEventListener("click", show);
    hits.push(svg("circle", { cx: x, cy: y, r: 3, fill: "#a35b09" }), hit);
    if (i === points.length - 1) show();
  });
  chart.append(svg("polyline", { points: line.join(" "), stroke: "#a35b09", "stroke-width": 2.5, fill: "none" }), ...hits);
  host.tabIndex = 0;
  host.append(chart);
  const wrap = el("div");
  wrap.append(host, detail);
  return wrap;
}
