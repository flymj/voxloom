import { constants } from "node:fs";
import { lstat, open, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

// Only fixed component names can leave the collector. Never index user-supplied
// messages, correlation IDs, usernames or paths.
const components = new Set(["console", "serve", "worker", "agent-executor", "executor-link", "model-stream",
  "channel-coordinator", "private-task-delivery", "personal-control", "personal-process"]);
const dayMs = 86_400_000;
const localDay = (ms: number) => Math.floor((ms + 8 * 3600_000) / dayMs);
const dateLabel = (day: number) => new Date(day * dayMs).toISOString().slice(0, 10);
type Counts = Record<string, [number, number]>;
type Cursor = { offset: number; day: number; source: string };
type State = { days: Record<string, Counts>; files: Record<string, Cursor>; gap?: number; since?: number };
const validSources = new Set([...components, "other"].flatMap(component =>
  ["info", "warn", "error", "debug", "other"].map(level => component + " · " + level)));

function parseCheckpoint(text: string): State {
  const data: State = JSON.parse(text);
  const natural = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (Object.keys(data.files).length > 2 || Object.keys(data.days).length > 370 ||
    (data.gap !== undefined && !natural(data.gap)) || (data.since !== undefined && !natural(data.since))) {
    throw new Error("Invalid log history");
  }
  for (const cursor of Object.values(data.files)) {
    if (!natural(cursor.offset) || !Number.isInteger(cursor.day) || (cursor.source !== "" && !validSources.has(cursor.source))) {
      throw new Error("Invalid log cursor");
    }
  }
  for (const [day, sources] of Object.entries(data.days)) {
    if (!/^\d{1,6}$/.test(day)) throw new Error("Invalid log date");
    for (const [key, pair] of Object.entries(sources)) {
      if (!validSources.has(key) || !Array.isArray(pair) || pair.length !== 2 || !pair.every(natural)) throw new Error("Invalid log totals");
    }
  }
  return data;
}

function sourceOf(message: string) {
  if (message.startsWith("{")) {
    try {
      const { component, level } = JSON.parse(message);
      const severity = ["debug", "info", "warn", "error"].includes(level) ? level : "other";
      return (components.has(component) ? component : "other") + " · " + severity;
    } catch { /* Plain console output. */ }
  }
  return message.startsWith("ERROR ") ? "console · error" : "console · info";
}

// Track the inode rather than the name so renaming voxloom.log to .1 does not
// count old records twice. Leave an unfinished final line for the next sample.
async function consume(path: string, previous: State, next: State, today: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { if (error.code !== "ENOENT") throw error; return null; });
  if (!file) return;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024 + 1024) { next.gap = today; return; }
    const id = stat.dev + ":" + stat.ino + ":" + stat.birthtimeMs;
    if (next.files[id]) return;
    const old = previous.files[id];
    if (old && stat.size < old.offset) next.gap = today;
    const cursor = next.files[id] = old && stat.size >= old.offset ? { ...old } : { offset: 0, source: "", day: -1 };
    if (cursor.offset === stat.size) return;
    const buffer = Buffer.alloc(stat.size - cursor.offset);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, cursor.offset);
    let start = 0, lines = 0;
    while (start < bytesRead) {
      const end = buffer.indexOf(10, start);
      if (end < 0 || end >= bytesRead) break;
      const line = buffer.toString("utf8", start, end);
      const head = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) /.exec(line);
      if (head) {
        const day = localDay(Date.parse(head[1]!));
        cursor.day = Number.isFinite(day) ? day : -1;
        cursor.source = sourceOf(line.slice(head[0].length));
      }
      if (cursor.source && cursor.day > today - 370 && cursor.day <= today) {
        const day = next.days[cursor.day] ??= {};
        const count = day[cursor.source] ??= [0, 0];
        if (head) count[0]++;
        count[1] += end + 1 - start;
      }
      start = end + 1;
      if (++lines % 2048 === 0) await new Promise<void>(resolve => setImmediate(resolve));
    }
    cursor.offset += start;
  } finally { await file.close(); }
}

export function summarizeActivity(days: State["days"], now: number) {
  const today = localDay(now);
  const current = new Date(today * dayMs);
  function period(unit: "day" | "week" | "month", length: number) {
    const totals: Counts = {};
    const points = Array.from({ length }, (_, i) => {
      const ago = length - i - 1;
      const start = unit === "day" ? today - ago : unit === "week" ? today - (today + 3) % 7 - ago * 7
        : Date.UTC(current.getUTCFullYear(), current.getUTCMonth() - ago, 1) / dayMs;
      return { start, label: dateLabel(start), count: 0, bytes: 0 };
    });
    for (const [day, sources] of Object.entries(days)) {
      const point = points.findLast(p => p.start <= Number(day));
      if (!point || Number(day) > today) continue;
      for (const [source, [count, bytes]] of Object.entries(sources)) {
        point.count += count; point.bytes += bytes;
        const total = totals[source] ??= [0, 0];
        total[0] += count; total[1] += bytes;
      }
    }
    const sources = Object.entries(totals).map(([source, [count, bytes]]) => ({ source, count, bytes }));
    return { points, sources };
  }
  return { day: period("day", 14), week: period("week", 12), month: period("month", 12) };
}

export async function sampleActivity(root: string, now = Date.now()) {
  const dir = join(root, "logs"), path = join(root, "log-activity-v1.json");
  const today = localDay(now);
  let previous: State = { days: {}, files: {} };
  const saved = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { if (error.code !== "ENOENT") throw error; return null; });
  if (saved) {
    try {
      const stat = await saved.stat();
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error("Invalid activity checkpoint");
      previous = parseCheckpoint(await saved.readFile("utf8"));
    } finally { await saved.close(); }
  }
  const next: State = { days: previous.days, files: {} };
  if (previous.gap && previous.gap > today - 370) next.gap = previous.gap;
  const oldDays = Object.keys(previous.days);
  for (const key of oldDays) if (Number(key) <= today - 370 || Number(key) > today) delete next.days[key];
  const folder = await lstat(dir).catch(error => { if (error.code !== "ENOENT") throw error; return null; });
  if (folder) {
    if (!folder.isDirectory()) throw new Error("Invalid log directory");
    for (const name of ["voxloom.log.1", "voxloom.log"]) await consume(join(dir, name), previous, next, today);
  }
  if (Object.keys(previous.files).length && !Object.keys(previous.files).some(id => next.files[id])) next.gap = today;
  const first = Math.max(today - 369, Math.min(today, previous.since ?? today, ...Object.keys(next.days).map(Number)));
  next.since = first;
  const daily = Object.entries(next.days).map(([date, values]) => {
    const row = { date: dateLabel(Number(date)), count: 0, bytes: 0, warnings: 0, warningBytes: 0 };
    for (const [source, [count, bytes]] of Object.entries(values)) {
      row.count += count; row.bytes += bytes;
      if (source.endsWith(" · warn")) { row.warnings += count; row.warningBytes += bytes; }
    }
    return row;
  });
  const result = { ...summarizeActivity(next.days, now), daily, since: dateLabel(first), at: now, gap: !!next.gap };
  if (saved && previous.since === first && oldDays.length === Object.keys(next.days).length &&
    JSON.stringify(previous.files) === JSON.stringify(next.files) && previous.gap === next.gap) return result;
  const tmp = path + "." + randomUUID();
  try {
    await writeFile(tmp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
    await rename(tmp, path);
  } finally { await unlink(tmp).catch(() => {}); }
  return result;
}

type Groups = { rows: { date: string; id: string; name: string; count: number; bytes: number }[]; partial: boolean };
type Activity = Awaited<ReturnType<typeof sampleActivity>> & { groups: Groups | null };
const active = new Map<string, () => Promise<Activity | null>>();
export const readActivity = (root: string) => active.get(root)?.() ?? null;

export function startActivity(root: string, groups?: () => Promise<Groups>) {
  let pending: Promise<Activity | null> | undefined;
  let latest: Activity | null = null;
  const tick = () => pending ??= Promise.all([sampleActivity(root).catch(() => null), groups?.().catch(() => null) ?? null])
    .then(([base, groups]) => base ? { ...base, groups } : null)
    .then(value => latest = value).finally(() => { pending = undefined; });
  const read = () => latest ? Promise.resolve(latest) : pending ?? Promise.resolve(null);
  active.set(root, read);
  void tick();
  const timer = setInterval(tick, 30_000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    if (active.get(root) === read) active.delete(root);
    await pending;
  };
}
