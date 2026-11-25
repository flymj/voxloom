/**
 * G5: what the owner of an Agent decides for it in one group (design section 3, "The owner's controls"), the day budget, and the presence rule.
 * Stored on the Agent's own engine and never in the log: the room sees only the reasons (`muted`, `budget_used_up`, `owner_offline`), as words.
 * Pure functions: the service passes in what it knows.
 */
import { GroupError, type OwnerState } from "./model.ts";

export const REPLY_MODES = ["automatic", "ask_me"] as const;
export type ReplyMode = typeof REPLY_MODES[number];
export const FILE_INGEST_MODES = ["all", "images_only", "none"] as const;
export type FileIngestMode = typeof FILE_INGEST_MODES[number];

export interface AgentControls {
  reply: ReplyMode;
  muted: boolean;
  /** Runs of this Agent in this group per UTC day; null: no limit. */
  dailyRuns: number | null;
  /** Of those, runs started by a message of someone who is not the Agent's owner; null: no limit. */
  dailyRunsFromOthers: number | null;
  /** What of other people's attachments the Agent may be given. */
  files: FileIngestMode;
}

export const CONTROL_BOUNDS = { dailyRunsMax: 10_000 } as const;
/**
 * Defaults. A group of one person keeps what G1 to G4 did (everything on, no budget). A group with other people is where an Agent spends its owner's
 * tokens on strangers' text: a budget of 100 runs a day, 40 of them on other people's messages, and only images from other people (a picture is shown
 * to the model as pixels; documents are unpacked, read and placed in the run's files, which is a wider door).
 */
export function defaultControls(multiPerson: boolean): AgentControls {
  return multiPerson ? { reply: "automatic", muted: false, dailyRuns: 100, dailyRunsFromOthers: 40, files: "images_only" }
    : { reply: "automatic", muted: false, dailyRuns: null, dailyRunsFromOthers: null, files: "all" };
}

/** The stored controls over the defaults. Unknown or invalid members of an old row fall back to the default. */
export function controlsOf(stored: Record<string, unknown> | null, multiPerson: boolean): AgentControls {
  const base = defaultControls(multiPerson);
  if (stored === null) return base;
  const limit = (value: unknown, fallback: number | null): number | null => value === null ? null : typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= CONTROL_BOUNDS.dailyRunsMax ? value : fallback;
  return {
    reply: (REPLY_MODES as readonly unknown[]).includes(stored.reply) ? stored.reply as ReplyMode : base.reply,
    muted: typeof stored.muted === "boolean" ? stored.muted : base.muted,
    dailyRuns: "dailyRuns" in stored ? limit(stored.dailyRuns, base.dailyRuns) : base.dailyRuns,
    dailyRunsFromOthers: "dailyRunsFromOthers" in stored ? limit(stored.dailyRunsFromOthers, base.dailyRunsFromOthers) : base.dailyRunsFromOthers,
    files: (FILE_INGEST_MODES as readonly unknown[]).includes(stored.files) ? stored.files as FileIngestMode : base.files,
  };
}

/** Validates a `PUT` body: a full set of the five controls (nothing is guessed). */
export function parseControls(value: unknown): AgentControls {
  const bad = (message: string): never => { throw new GroupError("invalid_request", "invalid_controls", message); };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return bad("controls must be an object.");
  const record = value as Record<string, unknown>;
  const keys = ["reply", "muted", "dailyRuns", "dailyRunsFromOthers", "files"];
  if (Object.keys(record).some(key => !keys.includes(key))) return bad(`controls may carry ${keys.join(", ")}.`);
  if (!(REPLY_MODES as readonly unknown[]).includes(record.reply)) return bad(`reply must be ${REPLY_MODES.join(" or ")}.`);
  if (typeof record.muted !== "boolean") return bad("muted must be a boolean.");
  for (const key of ["dailyRuns", "dailyRunsFromOthers"] as const) {
    const given = record[key];
    if (given !== null && (typeof given !== "number" || !Number.isSafeInteger(given) || given < 0 || given > CONTROL_BOUNDS.dailyRunsMax)) return bad(`${key} must be null (no limit) or an integer from 0 to ${CONTROL_BOUNDS.dailyRunsMax}.`);
  }
  if (!(FILE_INGEST_MODES as readonly unknown[]).includes(record.files)) return bad(`files must be ${FILE_INGEST_MODES.join(", ")}.`);
  return { reply: record.reply as ReplyMode, muted: record.muted, dailyRuns: record.dailyRuns as number | null, dailyRunsFromOthers: record.dailyRunsFromOthers as number | null, files: record.files as FileIngestMode };
}

/** The UTC day number of an instant (the budget's day). */
export const dayOf = (now: number): number => Math.floor(now / 86_400_000);

/** Why a turn cannot start under the day budget, or null. `foreign`: a message of someone who is not the Agent's owner started it. */
export function budgetRefusal(controls: AgentControls, used: { runs: number; foreignRuns: number }, foreign: boolean): "budget_used_up" | null {
  if (controls.dailyRuns !== null && used.runs >= controls.dailyRuns) return "budget_used_up";
  if (foreign && controls.dailyRunsFromOthers !== null && used.foreignRuns >= controls.dailyRunsFromOthers) return "budget_used_up";
  return null;
}

// ---- the owner's presence ------------------------------------------------------------------------------------------------------

/** How long a client's report lasts before its owner counts as offline (the client repeats it more often). */
export const PRESENCE_TTL_MS = 60_000;
export const PRESENCE_TTL_BOUNDS = { minSeconds: 5, maxSeconds: 300 } as const;

/**
 * The owner's state on their own engine: what the client last said, until its time to live lapses (then `offline`, because nobody is there), `offline`
 * while they appear offline, and `unknown` when no client ever reported since this engine started.
 */
export function effectiveOwnerState(input: { report: { state: "online" | "away"; expiresAt: number } | null; everReported: boolean; appearOffline: boolean; now: number }): OwnerState {
  if (input.appearOffline) return "offline";
  if (input.report === null) return input.everReported ? "offline" : "unknown";
  return input.now > input.report.expiresAt ? "offline" : input.report.state;
}

/**
 * Whether an owner's state lets their Agents take a turn. `unknown` (nobody ever reported) is allowed in a group of one person, which is how groups
 * worked before presence existed, and refused in a group with other people: nothing answers on a person's model while nobody can say they are there.
 */
export function ownerGate(state: OwnerState, multiPerson: boolean): "owner_offline" | null {
  if (state === "offline") return "owner_offline";
  if (state === "unknown" && multiPerson) return "owner_offline";
  return null;
}

/** One person's several engines say what the person is: the best of what any of them reports. */
export function bestOwnerState(states: readonly OwnerState[]): OwnerState {
  for (const wanted of ["online", "away", "offline"] as const) if (states.includes(wanted)) return wanted;
  return "unknown";
}

/** A sliding window of events per key (posts per minute per member); memory only. */
export class RateWindow {
  readonly #hits = new Map<string, number[]>();
  constructor(readonly limit: number, readonly windowMs: number) {}
  /** Records one hit; false when the key is over its limit (the hit is not recorded then). */
  hit(key: string, now: number): boolean {
    const recent = (this.#hits.get(key) ?? []).filter(at => now - at < this.windowMs);
    if (recent.length >= this.limit) { this.#hits.set(key, recent); return false; }
    recent.push(now);
    this.#hits.set(key, recent);
    if (this.#hits.size > 5_000) for (const [k, list] of this.#hits) if (list.every(at => now - at >= this.windowMs)) this.#hits.delete(k);
    return true;
  }
}
