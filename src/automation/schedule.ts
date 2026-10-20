import { z } from "zod";

export type RoutineSchedule =
  | { kind: "once"; at: string; timezone: string }
  | { kind: "interval"; everySeconds: number; startAt: string; timezone: string }
  | { kind: "daily"; time: string; timezone: string }
  | { kind: "weekly"; time: string; daysOfWeek: number[]; timezone: string };

const timezone = z.string().min(1).refine((value) => {
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; }
  catch { return false; }
}, "invalid timezone").default("Asia/Shanghai");
const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
export const routineScheduleDefinitionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("once"), at: z.string(), timezone }).strict(),
  z.object({ kind: z.literal("interval"), everySeconds: z.number().int().min(60).max(365 * 86_400), startAt: z.string().optional(), timezone }).strict(),
  z.object({ kind: z.literal("daily"), time, timezone }).strict(),
  z.object({ kind: z.literal("weekly"), time, daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7).refine((days) => new Set(days).size === days.length, "weekdays must be unique"), timezone }).strict(),
]);

type WallTime = { year: number; month: number; day: number; hour: number; minute: number; second: number };
const formatters = new Map<string, Intl.DateTimeFormat>();
function wallTime(instant: number, zone: string): WallTime {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    // Bound the cache even when callers supply arbitrary valid Intl zones.
    if (formatters.size >= 128) formatters.clear();
    formatters.set(zone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(instant).map((part) => [part.type, part.value]));
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour), minute: Number(parts.minute), second: Number(parts.second) };
}
function wallEpoch(wall: WallTime): number {
  const date = new Date(0);
  date.setUTCFullYear(wall.year, wall.month - 1, wall.day);
  date.setUTCHours(wall.hour, wall.minute, wall.second, 0);
  return date.getTime();
}
function sameWall(left: WallTime, right: WallTime): boolean {
  return left.year === right.year && left.month === right.month && left.day === right.day && left.hour === right.hour && left.minute === right.minute && left.second === right.second;
}
// Resolve by round-tripping offsets on both sides of a transition. Gaps have
// no candidate; folds always use the first instant (never the repeated one).
function localInstant(wall: WallTime, zone: string): number | null {
  const nominal = wallEpoch(wall);
  const candidates = new Set<number>();
  for (let hours = -36; hours <= 36; hours += 6) {
    const sample = nominal + hours * 3_600_000;
    const offset = wallEpoch(wallTime(sample, zone)) - sample;
    const candidate = nominal - offset;
    if (sameWall(wallTime(candidate, zone), wall)) candidates.add(candidate);
  }
  return candidates.size === 0 ? null : Math.min(...candidates);
}
function parseInstant(text: string, zone: string): number {
  const local = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::([0-5]\d))?$/.exec(text);
  const offset = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::([0-5]\d)(?:\.\d{1,3})?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(text);
  const match = local ?? offset;
  if (!match) throw new Error("instant must be ISO with offset or local YYYY-MM-DDTHH:mm[:ss]");
  const wall: WallTime = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]), hour: Number(match[4]), minute: Number(match[5]), second: Number(match[6] ?? 0) };
  if (!sameWall(wallTime(wallEpoch(wall), "UTC"), wall)) throw new Error("invalid calendar date or time");
  const result = local ? localInstant(wall, zone) : Date.parse(text);
  if (result === null || !Number.isFinite(result)) throw new Error("local time does not exist in timezone");
  return result;
}

export function normalizeRoutineSchedule(input: unknown, now: number): RoutineSchedule {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid schedule time");
  const parsed = routineScheduleDefinitionSchema.parse(input);
  if (parsed.kind === "once") {
    const at = parseInstant(parsed.at, parsed.timezone);
    if (at <= now) throw new Error("once time must be in the future");
    return { ...parsed, at: new Date(at).toISOString() };
  }
  if (parsed.kind === "interval") {
    const start = parsed.startAt === undefined ? now + parsed.everySeconds * 1_000 : parseInstant(parsed.startAt, parsed.timezone);
    if (start <= now) throw new Error("interval start must be in the future");
    return { ...parsed, startAt: new Date(start).toISOString() };
  }
  return parsed.kind === "weekly" ? { ...parsed, daysOfWeek: [...parsed.daysOfWeek].sort((a, b) => a - b) } : parsed;
}

export const routineScheduleInputSchema = routineScheduleDefinitionSchema.transform((input, context): RoutineSchedule => {
  // Schemas canonicalize persisted instants without expiring them. Creation
  // and schedule edits enforce future times using their caller's clock.
  try { return normalizeRoutineSchedule(input, input.kind === "interval" && input.startAt === undefined ? Date.now() : 0); }
  catch (error) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: error instanceof Error ? error.message : "invalid schedule" });
    return z.NEVER;
  }
});

export function nextRoutineOccurrence(schedule: RoutineSchedule, after: number): number | null {
  if (!Number.isFinite(after)) throw new Error("invalid occurrence time");
  if (schedule.kind === "once") {
    const at = Date.parse(schedule.at);
    return at > after ? at : null;
  }
  if (schedule.kind === "interval") {
    const start = Date.parse(schedule.startAt);
    return start > after ? start : start + (Math.floor((after - start) / (schedule.everySeconds * 1_000)) + 1) * schedule.everySeconds * 1_000;
  }
  const local = wallTime(after, schedule.timezone);
  const date = new Date(wallEpoch({ ...local, hour: 0, minute: 0, second: 0 }));
  const [hour, minute] = schedule.time.split(":").map(Number) as [number, number];
  for (let days = 0; days < 370; days++, date.setUTCDate(date.getUTCDate() + 1)) {
    if (schedule.kind === "weekly" && !schedule.daysOfWeek.includes(date.getUTCDay())) continue;
    const candidate = localInstant({ year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour, minute, second: 0 }, schedule.timezone);
    if (candidate !== null && candidate > after) return candidate;
  }
  throw new Error("no calendar occurrence found");
}

export function summarizeRoutineSchedule(schedule: RoutineSchedule): string {
  const zone = `（${schedule.timezone}）`;
  switch (schedule.kind) {
    case "once": return `单次 ${new Intl.DateTimeFormat("zh-CN", { timeZone: schedule.timezone, dateStyle: "medium", timeStyle: "short", hourCycle: "h23" }).format(Date.parse(schedule.at))}${zone}`;
    case "interval": return `每 ${schedule.everySeconds} 秒，自 ${schedule.startAt} 起${zone}`;
    case "daily": return `每天 ${schedule.time}${zone}`;
    case "weekly": return `每周${schedule.daysOfWeek.map((day) => "日一二三四五六"[day]).join("、")} ${schedule.time}${zone}`;
  }
}
