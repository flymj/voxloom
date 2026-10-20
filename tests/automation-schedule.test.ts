import { describe, expect, test } from "bun:test";
import { normalizeRoutineSchedule, nextRoutineOccurrence, summarizeRoutineSchedule } from "../src/automation/schedule.ts";
import { routineCreateSchema } from "../src/automation/model.ts";

const now = Date.parse("2026-01-01T00:00:00Z");
const iso = (value: number | null) => value === null ? null : new Date(value).toISOString();

describe("routine schedules", () => {
  test("normalizes local times and omitted interval start/timezone", () => {
    expect(normalizeRoutineSchedule({ kind: "once", at: "2026-01-02T09:30" }, now)).toEqual({ kind: "once", at: "2026-01-02T01:30:00.000Z", timezone: "Asia/Shanghai" });
    expect(normalizeRoutineSchedule({ kind: "interval", everySeconds: 60 }, now)).toEqual({ kind: "interval", everySeconds: 60, startAt: "2026-01-01T00:01:00.000Z", timezone: "Asia/Shanghai" });
    expect(normalizeRoutineSchedule({ kind: "interval", everySeconds: 60, startAt: "2026-01-02T09:30", timezone: "UTC" }, now)).toMatchObject({ startAt: "2026-01-02T09:30:00.000Z" });
    expect(normalizeRoutineSchedule({ kind: "once", at: "2026-01-02T09:30:45+08:00", timezone: "UTC" }, now)).toMatchObject({ at: "2026-01-02T01:30:45.000Z" });
  });

  test("once is exhausted and interval occurrences are strictly after", () => {
    const once = normalizeRoutineSchedule({ kind: "once", at: "2026-01-02T00:00Z" }, now);
    const due = Date.parse("2026-01-02T00:00Z");
    expect(nextRoutineOccurrence(once, due - 1)).toBe(due);
    expect(nextRoutineOccurrence(once, due)).toBeNull();
    const interval = normalizeRoutineSchedule({ kind: "interval", everySeconds: 60 }, now);
    expect(nextRoutineOccurrence(interval, now)).toBe(now + 60_000);
    expect(nextRoutineOccurrence(interval, now + 60_000)).toBe(now + 120_000);
    expect(nextRoutineOccurrence(interval, now + 3_600_123)).toBe(now + 3_660_000);
  });

  test("interprets local ISO seconds in the requested timezone for reminders and interval starts", () => {
    const admittedAt = Date.parse("2026-10-20T12:44:00+08:00");
    expect(normalizeRoutineSchedule({ kind: "once", at: "2026-10-20T15:00:00", timezone: "Asia/Shanghai" }, admittedAt))
      .toEqual({ kind: "once", at: "2026-10-20T07:00:00.000Z", timezone: "Asia/Shanghai" });
    expect(normalizeRoutineSchedule({ kind: "interval", everySeconds: 900, startAt: "2026-10-20T15:00:45", timezone: "Asia/Shanghai" }, admittedAt))
      .toMatchObject({ startAt: "2026-10-20T07:00:45.000Z" });
    expect(normalizeRoutineSchedule({ kind: "once", at: "2026-11-01T01:30:45", timezone: "America/New_York" }, now))
      .toMatchObject({ at: "2026-11-01T05:30:45.000Z" });
    for (const at of ["2026-02-30T12:00:00", "2026-03-08T02:30:45", "2026-10-20T15:00:60"]) {
      expect(() => normalizeRoutineSchedule({ kind: "once", at, timezone: "America/New_York" }, now)).toThrow();
    }
  });

  test("daily and weekly respect timezone, weekdays, month and year boundaries", () => {
    const daily = normalizeRoutineSchedule({ kind: "daily", time: "09:30" }, now);
    expect(iso(nextRoutineOccurrence(daily, Date.parse("2026-12-31T01:30Z")))).toBe("2027-01-01T01:30:00.000Z");
    const weekly = normalizeRoutineSchedule({ kind: "weekly", time: "00:00", daysOfWeek: [5, 1], timezone: "UTC" }, now);
    expect(weekly).toMatchObject({ daysOfWeek: [1, 5] });
    expect(iso(nextRoutineOccurrence(weekly, Date.parse("2026-01-30T00:00Z")))).toBe("2026-02-02T00:00:00.000Z");
    const sunday = normalizeRoutineSchedule({ kind: "weekly", time: "09:00", daysOfWeek: [0] }, now);
    expect(iso(nextRoutineOccurrence(sunday, now))).toBe("2026-01-04T01:00:00.000Z");
  });

  test("DST skips gaps and uses only the earlier occurrence of repeated wall time", () => {
    const gap = normalizeRoutineSchedule({ kind: "daily", time: "02:30", timezone: "America/New_York" }, now);
    expect(iso(nextRoutineOccurrence(gap, Date.parse("2026-03-08T00:00Z")))).toBe("2026-03-09T06:30:00.000Z");
    const repeat = normalizeRoutineSchedule({ kind: "daily", time: "01:30", timezone: "America/New_York" }, now);
    expect(iso(nextRoutineOccurrence(repeat, Date.parse("2026-11-01T00:00Z")))).toBe("2026-11-01T05:30:00.000Z");
    expect(iso(nextRoutineOccurrence(repeat, Date.parse("2026-11-01T05:30Z")))).toBe("2026-11-02T06:30:00.000Z");
    expect(normalizeRoutineSchedule({ kind: "once", at: "2026-11-01T01:30", timezone: "America/New_York" }, now)).toMatchObject({ at: "2026-11-01T05:30:00.000Z" });
    expect(() => normalizeRoutineSchedule({ kind: "once", at: "2026-03-08T02:30", timezone: "America/New_York" }, now)).toThrow();
  });

  test("rejects invalid dates, past starts, periods, weekdays, wall times and zones", () => {
    for (const input of [
      { kind: "once", at: "2025-01-01T00:00Z" },
      { kind: "once", at: "2026-01-01T00:00Z" },
      { kind: "once", at: "2026-02-30T12:00Z" },
      { kind: "once", at: "2026-02-30T12:00" },
      { kind: "once", at: "2026-02-01" },
      { kind: "interval", everySeconds: 59 },
      { kind: "interval", everySeconds: 31_536_001 },
      { kind: "interval", everySeconds: 60.5 },
      { kind: "interval", everySeconds: 60, startAt: "2025-01-01T00:00Z" },
      { kind: "daily", time: "24:00" },
      { kind: "daily", time: "9:00" },
      { kind: "daily", time: "09:60" },
      { kind: "daily", time: "09:00", timezone: "not/a-zone" },
      { kind: "weekly", time: "09:00", daysOfWeek: [] },
      { kind: "weekly", time: "09:00", daysOfWeek: [1, 1] },
      { kind: "weekly", time: "09:00", daysOfWeek: [7] },
      { kind: "daily", time: "09:00", unexpected: true },
    ]) expect(() => normalizeRoutineSchedule(input, now)).toThrow();
  });

  test("Chinese summaries include the selected timezone", () => {
    for (const input of [
      { kind: "once", at: "2026-02-01T00:00Z" },
      { kind: "interval", everySeconds: 60 },
      { kind: "daily", time: "09:00" },
      { kind: "weekly", time: "09:00", daysOfWeek: [1, 5] },
    ]) {
      const text = summarizeRoutineSchedule(normalizeRoutineSchedule(input, now));
      expect(text).toContain("Asia/Shanghai");
      expect(text).toMatch(/[\u4e00-\u9fff]/);
    }
  });

  test("routine schema preserves legacy requirements while accepting normalized schedules", () => {
    const legacy = { displayName: "test", agentId: crypto.randomUUID(), message: "read", everySeconds: 60, firstRunAt: now, workspacePoolId: null };
    expect(routineCreateSchema.parse({ ...legacy, schedule: { kind: "daily", time: "09:00" } }).schedule).toEqual({ kind: "daily", time: "09:00", timezone: "Asia/Shanghai" });
    expect(routineCreateSchema.safeParse({ ...legacy, everySeconds: undefined }).success).toBe(false);
    expect(routineCreateSchema.safeParse({ ...legacy, firstRunAt: undefined }).success).toBe(false);
  });
});
