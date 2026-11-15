import { t, type LocaleKey } from "@/lib/i18n";
import type { LoopView } from "../transport/types.ts";

export const LOOP_GOAL_MAX = 8192;
export const LOOP_RESOURCES_MAX = 32;
export const LOOP_RESOURCE_MAX = 2048;
export const LOOP_POLL_MS = 5000;

export type LoopAction = "wake" | "pause" | "resume" | "stop";

export function validLoop(value: unknown): value is LoopView {
  if (!value || typeof value !== "object") return false;
  const row = value as LoopView;
  return typeof row.loopId === "string" && typeof row.goal === "string" && typeof row.status === "string"
    && Number.isSafeInteger(row.revision) && row.revision > 0 && typeof row.summary === "string"
    && (row.nextWakeAt === null || Number.isFinite(row.nextWakeAt));
}

/** What a loop in this state can be told to do. A stopping or pausing loop is waiting for the host, so its buttons are off. */
export function loopActions(status: string): LoopAction[] {
  if (status === "completed" || status === "stopped") return [];
  if (status === "failed") return ["stop"];
  if (status === "blocked") return ["resume", "stop"];
  if (status === "paused") return ["resume", "stop"];
  return ["wake", "pause", "stop"];
}

export function loopStatusText(status: string): string {
  const key = `wb.loop.status.${status}` as LocaleKey;
  const text = t(key);
  return text === undefined ? status : text;
}

/** One link per line; blank lines are dropped. Null when the list is over the server's limits. */
export function parseResources(text: string): string[] | null {
  const lines = text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  return lines.length > LOOP_RESOURCES_MAX || lines.some((line) => line.length > LOOP_RESOURCE_MAX) ? null : lines;
}

/** The newest answer per loop wins; an older revision never replaces a newer one. */
export function mergeLoop(rows: readonly LoopView[], row: LoopView): LoopView[] {
  const at = rows.findIndex((item) => item.loopId === row.loopId);
  if (at === -1) return [...rows, row];
  if (rows[at]!.revision > row.revision) return [...rows];
  return rows.map((item, index) => (index === at ? row : item));
}

/** Only http and https links are shown as links. */
export function safeLink(resource: string): string | null {
  try {
    const url = new URL(resource);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}
