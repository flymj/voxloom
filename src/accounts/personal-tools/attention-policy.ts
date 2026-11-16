/**
 * Pacing policy (design 2026-11-15, "Pacing policy"): proactive work earns the person's attention rather than claiming it.
 * Pure functions only; the durable state (told digests, deferred and merged items) lives in attention-store.ts and the
 * enforcement sits at the delivery edges. Nothing here asks a model anything.
 *
 * `needs_decision`, `failed` and `uncertain` outcomes, and anything a person explicitly asked for, are never deferred,
 * suppressed or merged: pacing only ever touches a proactive `notify`.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { RunOutcomeKind } from "./run-outcome-kind.ts";

const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
export const attentionPolicySchema = z.object({
  /** Local-time window (the schedule's own timezone) in which a proactive `notify` waits for the window's end. start is inclusive, end exclusive. */
  quietHours: z.object({ start: clock, end: clock, /** IANA zone the window is read in; absent means the schedule's own timezone. */ timezone: z.string().min(1).max(64).refine(zone => validTimezone(zone), "invalid_timezone").optional() }).strict().refine(window => window.start !== window.end, "empty_quiet_window").nullable(),
  repeatSuppression: z.object({ enabled: z.boolean(), windowHours: z.number().int().min(1).max(168) }).strict(),
  mergeWindow: z.object({ enabled: z.boolean(), windowMinutes: z.number().int().min(1).max(120) }).strict(),
}).strict();
export type AttentionPolicy = z.infer<typeof attentionPolicySchema>;

/** Quiet hours off; repeat suppression 24 h on; merge window 10 min on. */
export const DEFAULT_ATTENTION_POLICY: AttentionPolicy = {
  quietHours: null, repeatSuppression: { enabled: true, windowHours: 24 }, mergeWindow: { enabled: true, windowMinutes: 10 },
};

export class AttentionPolicyError extends Error { constructor() { super("invalid_attention_policy"); this.name = "AttentionPolicyError"; } }

/** A partial setting layered over a base policy; an unknown key or an out-of-range value is rejected, never ignored. */
export function applyAttentionPolicy(base: AttentionPolicy, patch: unknown): AttentionPolicy {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) throw new AttentionPolicyError();
  const merged = { ...base, ...(patch as Record<string, unknown>) };
  const parsed = attentionPolicySchema.safeParse(merged);
  if (!parsed.success) throw new AttentionPolicyError();
  return parsed.data;
}

export interface AttentionOutcome {
  kind: RunOutcomeKind;
  /** Schedule occurrence, continuous-task cycle or twin observation nobody is waiting on. */
  proactive: boolean;
  /** A person explicitly asked for this result (a request, a one-shot reminder, a background mission). */
  requested?: boolean;
}

export interface AttentionContext {
  now: number;
  /** IANA zone the quiet hours are read in. */
  timezone: string;
  /** contentDigest of the text that would be sent. */
  digest: string;
  /** The last confirmed delivery for the same (task family, destination); null when none. */
  told: { digest: string; at: number } | null;
  /** When this outcome first became ready to send. */
  arrivedAt: number;
  /** A deferral already decided for this item; it is honoured as it was written. */
  deferredUntil: number | null;
  /** Other proactive outcomes for the same destination: still running, or already waiting here. */
  peers: { inFlight: number; ready: number };
}

export type AttentionDecision =
  | { action: "deliver" }
  | { action: "defer_until"; until: number; reason: "quiet_hours" | "merge_window" }
  | { action: "suppress"; reason: "repeat" }
  | { action: "merge"; with: number };

/** Kinds that always go out at once. `silent` has nothing to send and is outside pacing. */
export function isAttentionExempt(outcome: AttentionOutcome): boolean {
  return outcome.proactive !== true || outcome.requested === true || outcome.kind !== "notify";
}

export function contentDigest(text: string): string {
  return createHash("sha256").update(text.trim().replace(/\s+/gu, " ")).digest("hex").slice(0, 32);
}

const parts = (at: number, zone: string): { minute: number; secondMs: number } => {
  const found = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
    .formatToParts(at).map(part => [part.type, Number(part.value)]));
  return { minute: found.hour! * 60 + found.minute!, secondMs: found.second! * 1000 + ((at % 1000) + 1000) % 1000 };
};
const minutesOf = (value: string): number => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
export function validTimezone(zone: string): boolean {
  try { new Intl.DateTimeFormat("en-GB", { timeZone: zone }); return true; } catch { return false; }
}

/** Whether `now` is inside the window and, if so, the first instant after it (the window's end in the given zone). */
export function quietWindowAt(window: { start: string; end: string }, now: number, timezone: string): { inside: false } | { inside: true; endsAt: number } {
  const zone = validTimezone(timezone) ? timezone : "UTC";
  const { minute, secondMs } = parts(now, zone);
  const start = minutesOf(window.start), end = minutesOf(window.end);
  const inside = start < end ? minute >= start && minute < end : minute >= start || minute < end;
  if (!inside) return { inside: false };
  return { inside: true, endsAt: now - secondMs + ((end - minute + 1440) % 1440) * 60_000 };
}

/**
 * The one decision. Order: exemptions, repeat of what was already told, quiet hours, then the merge window. A deferral that was
 * already decided is honoured until it passes (a deferred item is not deferred again by the clock it was waiting for).
 */
export function decide(policy: AttentionPolicy, outcome: AttentionOutcome, context: AttentionContext): AttentionDecision {
  if (isAttentionExempt(outcome)) return { action: "deliver" };
  if (policy.repeatSuppression.enabled && context.told !== null && context.told.digest === context.digest
    && context.now - context.told.at < policy.repeatSuppression.windowHours * 3_600_000) return { action: "suppress", reason: "repeat" };
  if (context.deferredUntil !== null) {
    if (context.now < context.deferredUntil) return { action: "defer_until", until: context.deferredUntil, reason: "quiet_hours" };
  } else if (policy.quietHours !== null) {
    const quiet = quietWindowAt(policy.quietHours, context.now, policy.quietHours.timezone ?? context.timezone);
    if (quiet.inside) return { action: "defer_until", until: quiet.endsAt, reason: "quiet_hours" };
  }
  if (policy.mergeWindow.enabled) {
    const closes = context.arrivedAt + policy.mergeWindow.windowMinutes * 60_000;
    if (context.peers.inFlight > 0 && context.now < closes) return { action: "defer_until", until: closes, reason: "merge_window" };
    if (context.peers.ready > 0) return { action: "merge", with: context.peers.ready };
  }
  return { action: "deliver" };
}

export const MERGED_MESSAGE_MAX_CHARS = 6_000;
/** Host-side combination: a short header and each item's own text, bounded. Never summarised by a model. */
export function mergeNotification(items: ReadonlyArray<{ label?: string; text: string }>, maxChars = MERGED_MESSAGE_MAX_CHARS): string {
  const header = `合并 ${items.length} 条检查结果`;
  const budget = Math.max(200, Math.floor((maxChars - header.length - items.length * 24) / Math.max(1, items.length)));
  const blocks = items.map((item, index) => {
    const chars = Array.from(item.text.trim());
    const body = chars.length > budget ? `${chars.slice(0, budget).join("")}…（已截断）` : chars.join("");
    const label = item.label === undefined || item.label.trim() === "" ? "" : ` ${Array.from(item.label.trim()).slice(0, 40).join("")}`;
    return `【${index + 1}/${items.length}】${label}\n${body}`;
  });
  return [header, ...blocks].join("\n\n");
}
