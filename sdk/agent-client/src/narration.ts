// The public text filter for progress prose: what an Agent said while working, before any surface shows it.
// Pure and dependency-free (no Node or DOM APIs), so engines, desktop apps and browsers share one implementation.
// A line is dropped, never repaired, when it looks like a draft or like plumbing: code fences, tables, headings,
// URLs, host paths, several list items, internal tool identifiers or secrets.

/** Lines a rolling progress window keeps. */
export const MONOLOGUE_WINDOW = 4;
/** Bound of one line received over the wire. */
export const MONOLOGUE_LINE_MAX = 200;
/** An accepted thought is clipped to this many code points. */
export const MONOLOGUE_THOUGHT_MAX = 140;
/** A longer thought is not progress prose and is rejected. */
const MONOLOGUE_INPUT_MAX = 240;

export interface NarrationFilterOptions {
  /** The host's own secret redaction, applied before the line is returned. What still looks like a secret is rejected. */
  redact?: (text: string) => string;
}

const FENCE = /```|~~~/u;
const HEADING = /^\s{0,3}#{1,6}\s/mu;
const TABLE_ROW = /^\s*\|.*\|\s*$/mu;
const LIST_ITEM = /^\s*(?:[-*•·]|\d+[.)、])\s+/gmu;
const URL_LIKE = /https?:\/\/|\bwww\./iu;
const HOST_PATH = [
  /(?:^|[\s(（"'`：:])\/(?:Users|home|private|var|tmp|etc|opt|usr|Library|root)\/[\w.~@-]+(?:\/[\w.~@-]*)*/u,
  /(?:^|[\s(（"'`：:])~\/[\w.~@-]+/u,
  /[A-Za-z]:\\[\w.~@-]+/u,
];
const INTERNAL_PLUMBING = /\b(?:mcp_[a-z0-9_-]{8,}|skill\.(?:search|activate|list_resources|read_resource)|control\.(?:submit_plan|update_plan_item)|agent_artifacts\.[a-z_]+)\b/iu;
const SECRET_LIKE = /\b(?:sk-[A-Za-z0-9_-]{16,}|vlu_[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{12,})\b|\bBearer\s+[A-Za-z0-9._~+/-]{16,}/u;
/** Stage markers a remote Agent sends that say nothing about the work. */
const GENERIC_STAGE_LINES: ReadonlySet<string> = new Set(["started", "running tools", "tools returned", "writing the reply"]);

function splitSentences(text: string): string[] {
  return text
    .split(/\n+/u)
    .flatMap(line => line.split(/(?<=[。！？])|(?<=[!?.])(?=\s|$)/u))
    .map(segment => segment.trim())
    .filter(segment => segment !== "");
}

function stripLeadingPrefix(line: string): string {
  return line
    .replace(/^(?:[\s\-•·*▶►→]|\p{Extended_Pictographic}|️|‍)+/u, "")
    .replace(/[：:]\s*$/u, "")
    .trim();
}

/** Clips to `max` code points, at a sentence end near the limit when there is one. */
export function clipMonologue(text: string, max: number = MONOLOGUE_THOUGHT_MAX): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  for (let i = max - 1; i >= Math.max(20, max - 36); i -= 1) {
    const ch = chars[i];
    if (ch !== undefined && "。！？；".includes(ch)) return chars.slice(0, i + 1).join("").trim();
  }
  return `${chars.slice(0, max - 1).join("").trim()}…`;
}

function joinSentences(sentences: readonly string[]): string {
  let out = "";
  for (const sentence of sentences) {
    if (out === "") out = sentence;
    else if (/[。！？；，：]$/u.test(out)) out += sentence;
    else out += ` ${sentence}`;
  }
  return out;
}

/** Drafts and plumbing that must never be shown, judged on the text as the model wrote it. */
function isPlumbing(text: string): boolean {
  return FENCE.test(text) || HEADING.test(text) || TABLE_ROW.test(text) || URL_LIKE.test(text)
    || HOST_PATH.some(pattern => pattern.test(text)) || INTERNAL_PLUMBING.test(text);
}

/** One piece of progress prose (1 to 3 sentences) cleaned and clipped, or null when it must not be shown. */
export function acceptMonologueLine(text: string, options: NarrationFilterOptions = {}): string | null {
  if (typeof text !== "string" || text.trim() === "") return null;
  if (isPlumbing(text) || (text.match(LIST_ITEM) ?? []).length >= 2) return null;
  const redacted = options.redact ? options.redact(text) : text;
  if (SECRET_LIKE.test(redacted)) return null;
  const sentences = splitSentences(redacted)
    .map(sentence => stripLeadingPrefix(sentence.replace(/\s+/gu, " ").trim()))
    .filter(sentence => sentence !== "");
  if (sentences.length === 0 || sentences.length > 3) return null;
  const combined = joinSentences(sentences);
  const length = Array.from(combined).length;
  if (length === 0 || length > MONOLOGUE_INPUT_MAX) return null;
  return clipMonologue(combined);
}

/** A plan item's title or note as one line: clipped rather than dropped when long, since the Agent wrote it as a label. */
export function acceptPlanThought(raw: unknown, options: NarrationFilterOptions = {}): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/\s+/gu, " ").trim();
  if (cleaned === "" || isPlumbing(cleaned)) return null;
  const redacted = (options.redact ? options.redact(cleaned) : cleaned).trim();
  if (redacted === "" || SECRET_LIKE.test(redacted)) return null;
  const line = stripLeadingPrefix(redacted);
  return line === "" ? null : clipMonologue(line);
}

/** Bounds and sanitizes progress lines that crossed a process or network boundary (never accepts arbitrary shapes). */
export function sanitizeWireMonologue(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const entry of raw.slice(-MONOLOGUE_WINDOW * 2)) {
    if (typeof entry !== "string") continue;
    const clean = entry.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").replace(/\s+/gu, " ").trim();
    if (clean === "" || SECRET_LIKE.test(clean)) continue;
    const bounded = Array.from(clean).slice(0, MONOLOGUE_LINE_MAX).join("").trim();
    if (bounded !== "" && !out.includes(bounded)) out.push(bounded);
  }
  const window = out.slice(-MONOLOGUE_WINDOW);
  return window.length === 0 ? undefined : window;
}

/** The accepted, de-duplicated lines, oldest first, at most the newest `limit`. */
export function rollingMonologue(rawLines: readonly string[], limit: number = MONOLOGUE_WINDOW, options: NarrationFilterOptions = {}): string[] {
  const out: string[] = [];
  for (const raw of rawLines) {
    const clean = acceptMonologueLine(raw, options);
    if (clean !== null && !out.includes(clean)) out.push(clean);
  }
  return out.slice(-Math.max(1, limit));
}

/** The part of a run activity item (`RunActivityItem`) the progress lines are read from. */
export interface MonologueActivityItem {
  kind: string;
  phase?: string;
  name?: string;
  input?: string;
  text?: string;
}

export interface MonologueActivityOptions extends NarrationFilterOptions {
  limit?: number;
  /** Also show `thinking` items. Off by default: reasoning is not progress prose. */
  includeThinking?: boolean;
}

const asObject = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;

function parseObject(raw: string | undefined): Record<string, unknown> | null {
  if (raw === undefined) return null;
  try { return asObject(JSON.parse(raw)); } catch { return null; }
}

/** Progress lines from a run's activity: the titles and notes of its plan. Tool names, arguments and commands never show. */
export function monologueFromActivityItems(
  items: readonly MonologueActivityItem[],
  limit: number = MONOLOGUE_WINDOW,
  options: Omit<MonologueActivityOptions, "limit"> = {},
): string[] {
  const planTitles = new Map<string, string>();
  const out: string[] = [];
  const push = (line: string | null): void => {
    if (line !== null && !out.includes(line)) out.push(line);
  };
  for (const item of items) {
    if (item.kind === "thinking") {
      if (options.includeThinking === true) push(acceptMonologueLine(item.text ?? "", options));
      continue;
    }
    if (item.kind !== "tool" || item.phase !== "called") continue;
    const name = (item.name ?? "").toLowerCase();
    const args = parseObject(item.input);
    if (args === null) continue;
    if (name === "control.submit_plan" && Array.isArray(args.items)) {
      let active: string | null = null;
      for (const raw of args.items) {
        const entry = asObject(raw);
        if (entry === null) continue;
        const id = typeof entry.id === "string" ? entry.id : "";
        const title = acceptPlanThought(entry.title, options);
        if (id !== "" && title !== null) planTitles.set(id, title);
        if (active === null && title !== null && (entry.status === "in_progress" || entry.status === "pending")) active = title;
      }
      if (active !== null) push(clipMonologue(`先着手：${active}`));
    } else if (name === "control.update_plan_item") {
      const changes = Array.isArray(args.changes) ? args.changes : Array.isArray(args.items) ? args.items : [args];
      for (const raw of changes) {
        const change = asObject(raw);
        if (change === null) continue;
        if (typeof change.note === "string" && change.note.trim() !== "") {
          push(acceptPlanThought(change.note, options));
        } else if (change.status === "in_progress") {
          const id = typeof change.id === "string" ? change.id : "";
          const title = acceptPlanThought(change.title, options) ?? planTitles.get(id) ?? null;
          if (title !== null) push(clipMonologue(`接着核查：${title}`));
        }
      }
    }
  }
  return out.slice(-Math.max(1, limit));
}

/** The live stage lines of a remote Agent: generic markers are hidden once it has said anything concrete. */
export function selectA2aMonologueStages<T extends { text: string }>(stages: readonly T[], limit: number = MONOLOGUE_WINDOW): T[] {
  const concrete = stages.filter(item => !GENERIC_STAGE_LINES.has(item.text.trim().toLowerCase()));
  const source = concrete.length > 0 ? concrete : stages;
  const out: T[] = [];
  const seen = new Set<string>();
  for (const item of source) {
    const key = item.text.replace(/\s+/gu, " ").trim();
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out.slice(-Math.max(1, limit));
}
