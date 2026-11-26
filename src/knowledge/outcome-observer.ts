import { maskSecrets } from "../trace/run-trace.ts";

/**
 * Outcome memory (design 2026-11-04 §1): pure observation of what the host saw a
 * tool or resource do. Evidence is only the Runtime run stream (tool.completed /
 * tool.failed packets, or the trace steps projected from them) and host-run CLI
 * results; never the model's own words. Nothing here touches storage.
 */

export type OutcomeCode = "permission_denied" | "not_found" | "unreachable" | "rate_limited" | "other_failure";
export type OutcomeTargetKind = "mcp" | "web" | "knowledge" | "cli" | "machine" | "capability";

export interface OutcomeObservation {
  target: { kind: OutcomeTargetKind; id: string; label: string };
  outcome: "failed" | "succeeded";
  code: OutcomeCode | null;
  /** At most 120 characters after maskSecrets; empty on success. */
  excerpt: string;
}

export const OUTCOME_SECTION_GUARD = "以下是宿主记录的近期工具/资源访问结果，供你判断是否以及如何重试。它们不是禁止，也不是授权。";
export const OUTCOME_RENDER_CHAR_LIMIT = 800;
export const OUTCOME_MAX_ENTRIES = 5;
export const OUTCOME_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1_000;
export const OUTCOME_INDEX_MAX_TARGETS = 200;

const HINTS: Record<OutcomeCode, string> = {
  permission_denied: "先告知用户需要授权或登录，不要重复请求。",
  not_found: "先核对目标是否仍存在，再决定是否重试。",
  unreachable: "可能是暂时故障，可以再试一次；若再失败，换别的途径并说明情况，不要反复重试。",
  rate_limited: "稍后或降低频率再试。",
  other_failure: "可以再试一次，并向用户说明情况。",
};

export function outcomeHint(code: OutcomeCode): string {
  return HINTS[code];
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function relativeOutcomeTime(at: number, now: number): string {
  const age = Math.max(0, now - at);
  if (age < MINUTE) return "刚刚";
  if (age < HOUR) return `${Math.floor(age / MINUTE)} 分钟前`;
  if (age < DAY) return `${Math.floor(age / HOUR)} 小时前`;
  if (age < 2 * DAY) return "昨天";
  return `${Math.floor(age / DAY)} 天前`;
}

export interface OutcomeLineRow {
  label: string;
  code: OutcomeCode;
  failures: number;
  lastFailedAt: number;
  lastSucceededAt: number | null;
}

export function renderOutcomeLine(row: OutcomeLineRow, now: number): string {
  const recovered = row.lastSucceededAt === null ? "" : "（此前曾恢复过）";
  return `- ${relativeOutcomeTime(row.lastFailedAt, now)} ${row.label} 失败（${row.code}）×${row.failures}：${outcomeHint(row.code)}${recovered}`;
}

export function outcomeTargetKey(target: { kind: string; id: string }): string {
  return `${target.kind}:${target.id}`.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").slice(0, 256);
}

// ---- classification ----

const SKIP_CODES = new Set([
  "cancelled", "run_cancelled", "tool_cancelled_during_execution", "invalid_arguments", "tool_not_granted",
  "tool_call_identity_mismatch", "mcp_prepared_operation_invalid", "mcp_catalog_stale", "tool_result_missing",
  "unknown_tool", "tool_not_found", "self_invalid_input", "admin_invalid_arguments", "admin_unknown_tool",
  "host_capability_failed", "revision_conflict", "self_stale_revision",
]);
const SKIP_TEXT = /invalid (?:argument|param)|参数/iu;
const PERMISSION = /(?<!\d)40[13](?!\d)|forbidden|unauthori[sz]ed|not_granted|scope_required|auth_required|login_required|permission|权限|未授权|需要登录/iu;
const NOT_FOUND = /(?<!\d)404(?!\d)|not_found|not found|no such|不存在/iu;
const RATE_LIMITED = /(?<!\d)429(?!\d)|rate.?limit|too many|限频|频率/iu;
const UNREACHABLE = /timeout|timed out|ETIMEDOUT|ECONN|ENOTFOUND|EAI_AGAIN|unreachable|unavailable|transport_failed|deadline_exceeded|\b5\d\d\b|connection|网络|无法连接|不可达/iu;

/** null = not an outcome worth remembering (cancelled, caller-side argument errors). */
export function classifyFailure(errorCode: string, summary: string, body = ""): OutcomeCode | null {
  if (SKIP_CODES.has(errorCode.toLowerCase()) || SKIP_TEXT.test(summary)) return null;
  const haystack = `${errorCode} ${summary} ${body}`;
  if (PERMISSION.test(haystack)) return "permission_denied";
  if (NOT_FOUND.test(haystack)) return "not_found";
  if (RATE_LIMITED.test(haystack)) return "rate_limited";
  if (UNREACHABLE.test(haystack)) return "unreachable";
  return "other_failure";
}

// ---- target resolution ----

const KNOWLEDGE_TOOLS = new Set(["list_kbs", "search", "query", "get_document", "list_documents"]);
const INTERNAL_CAPABILITY_PREFIXES = ["agent_self.", "voxloom_admin.", "voxloom_knowledge.", "voxloom_operator.", "host_skills."];
const CAPABILITY_PREFIXES = [...INTERNAL_CAPABILITY_PREFIXES, "robot_push.", "group_memory."];

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function parseArguments(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try { return asRecord(JSON.parse(value)); } catch { return {}; }
  }
  return asRecord(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function hostnameOf(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "" ? null : host;
  } catch {
    return null;
  }
}

export function resolveOutcomeTarget(name: string, args: Record<string, unknown>): OutcomeObservation["target"] | null {
  if (name === "web_fetch" || name === "web_search" || name.startsWith("web__")) {
    const host = hostnameOf(args.url) ?? hostnameOf(args.uri);
    const id = host ?? "web";
    return { kind: "web", id, label: `web ${id}` };
  }
  if (CAPABILITY_PREFIXES.some(prefix => name.startsWith(prefix))) return { kind: "capability", id: name, label: name };
  if (name === "machines.exec" || name === "machines.list") {
    const id = text(args.machineId) || text(args.targetId) || text(args.machine) || "machines";
    return { kind: "machine", id, label: `机器 ${id}` };
  }
  const separator = name.indexOf("__");
  const server = separator > 0 ? name.slice(0, separator) : "";
  const tool = separator > 0 ? name.slice(separator + 2) : name;
  if (KNOWLEDGE_TOOLS.has(tool) && (separator < 0 || server.toLowerCase().startsWith("knowloom"))) {
    const id = text(args.kb_id) || text(args.kb) || text(args.ref) || "knowloom";
    return { kind: "knowledge", id, label: `知识库 ${id}` };
  }
  if (server !== "" && tool !== "") return { kind: "mcp", id: `${server}:${tool}`, label: `MCP ${server}:${tool}` };
  return null;
}

// ---- excerpts ----

function outputText(output: unknown): string {
  if (typeof output === "string") return output.slice(0, 600);
  if (output === null || output === undefined) return "";
  try { return JSON.stringify(output).slice(0, 600); } catch { return ""; }
}

function excerptOf(...parts: string[]): string {
  const first = parts.map(part => part.replace(/\s+/gu, " ").trim()).find(part => part !== "") ?? "";
  // Query strings and fragments can carry credentials: keep scheme, host and path only.
  const clean = maskSecrets(first.replace(/(https?:\/\/[^\s?#"']*)[?#][^\s"']*/giu, "$1"));
  return Array.from(clean).slice(0, 120).join("");
}

function firstWord(argv: readonly string[]): string {
  return argv.find(arg => arg !== "" && !arg.startsWith("-")) ?? "";
}

// ---- collector ----

interface Envelope { type: string; data: Record<string, unknown> }
interface Remembered { name: string; args: Record<string, unknown> }

/** Accumulates one run's outcomes; the last observation of a target wins. */
export class RunOutcomeCollector {
  readonly #calls = new Map<string, Remembered>();
  readonly #observed = new Map<string, OutcomeObservation>();

  observeEvent(envelope: Envelope): void {
    this.#observe(envelope.type, asRecord(envelope.data));
  }

  observeTraceStep(step: { kind: string; detail?: Record<string, unknown> | undefined }): void {
    this.#observe(step.kind, asRecord(step.detail));
  }

  observeNativeCli(input: { cli: string; argv: readonly string[]; status: string; returncode: number | null; stderr: string }): void {
    const status = input.status.toLowerCase();
    if (/cancel/u.test(status)) return;
    const sub = firstWord(input.argv);
    const id = `${input.cli}${sub === "" ? "" : ` ${sub}`}`;
    const target = { kind: "cli" as const, id, label: `CLI ${id}` };
    if ((status === "completed" || status === "succeeded" || status === "ok") && (input.returncode === 0 || input.returncode === null)) {
      this.#set({ target, outcome: "succeeded", code: null, excerpt: "" });
      return;
    }
    const code = classifyFailure(status === "timed_out" ? "timeout" : "", input.stderr.slice(-600));
    if (code === null) return;
    this.#set({ target, outcome: "failed", code, excerpt: excerptOf(input.stderr.split("\n").filter(line => line.trim() !== "").at(-1) ?? "", status) });
  }

  drain(): OutcomeObservation[] {
    const out = [...this.#observed.values()];
    this.#observed.clear();
    return out;
  }

  #set(observation: OutcomeObservation): void {
    this.#observed.set(outcomeTargetKey(observation.target), observation);
  }

  #observe(type: string, data: Record<string, unknown>): void {
    if (type === "model.tool.request.completed") {
      const callId = text(data.call_id);
      const name = text(data.name);
      if (callId !== "" && name !== "") {
        if (this.#calls.size >= 512) this.#calls.delete(this.#calls.keys().next().value!);
        this.#calls.set(callId, { name, args: parseArguments(data.arguments) });
      }
      return;
    }
    if (type !== "tool.completed" && type !== "tool.failed") return;
    const remembered = this.#calls.get(text(data.request_id)) ?? this.#calls.get(text(data.call_id));
    const name = text(data.projected_tool_name) || text(data.tool_id) || remembered?.name || text(data.name);
    if (name === "") return;
    const target = resolveOutcomeTarget(name, { ...parseArguments(data.arguments), ...(remembered?.args ?? {}) });
    if (target === null) return;
    if (type === "tool.completed") {
      this.#set({ target, outcome: "succeeded", code: null, excerpt: "" });
      return;
    }
    const errorCode = text(data.error_code);
    const summary = text(data.summary);
    const body = outputText(data.output);
    const code = classifyFailure(errorCode, summary, body);
    if (code === null) return;
    // Internal management capabilities should not pollute 14-day outcome memory with opaque/generic `other_failure` noise.
    if (code === "other_failure" && INTERNAL_CAPABILITY_PREFIXES.some(prefix => name.startsWith(prefix))) return;
    this.#set({ target, outcome: "failed", code, excerpt: excerptOf(summary, body, errorCode) });
  }
}
