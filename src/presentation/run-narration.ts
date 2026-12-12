/**
 * Run narration: one presenter that turns a run's activity into a single, human progress sentence.
 *
 * Pure and I/O free. Surfaces (cards, Workbench) feed it normalized inputs through the two adapters below and only
 * decide layout and throttling. The model writes the sentence (see NARRATION_RULE); when it did not, or wrote
 * something unusable, a deterministic sentence derived from the tool category stands in.
 */
import { redactSensitiveText } from "../secrets/credential-store.ts";
import type { TraceStep } from "../trace/run-trace.ts";
import type { LoggedEvent } from "../accounts/personal-tools/run-events/model.ts";

export type NarrationLocale = "zh" | "en";
export type ToolCategory = "search" | "web" | "read_file" | "edit_file" | "command" | "tool_result" | "tool";
export type LifecycleCode = "received" | "prepared" | "started" | "replying" | "wrapping_up" | "failing";
export type NarrationInput =
  | { kind: "note"; text: string }
  | { kind: "tool"; name?: string; args?: Record<string, unknown> | null }
  | { kind: "lifecycle"; code: LifecycleCode };
export interface NarrationBeat { text: string; source: "model" | "derived" }
export interface NarrationView {
  headline: string;
  source: "model" | "derived";
  recent: string[];
  tally: Record<ToolCategory, number>;
  toolSteps: number;
}

/** Prompt rule (zh) added to the runtime awareness block. */
export const NARRATION_RULE = "进展旁白：处理需要多步查证的任务时，像靠谱同事边干活边自言自语一样同步进展——开局用一两句自然中文说明打算先确认什么目标，有关键阶段发现、排除某条可能或换方向排查时再补一句（刚确认了什么、接下来打算看什么）；只谈目标与发现，绝不提工具名、技能名、脚本命令、参数、文件路径或答案草稿，不寒暄不列清单；最终回复直接给结论。";

const MAX_SUBJECT = 40;
const MAX_NOTE_CHARS = 80;
const MAX_MONOLOGUE_CHARS = 140;
const MAX_MONOLOGUE_INPUT_CHARS = 240;
export const MONOLOGUE_WINDOW_LINES = 4;
export const MONOLOGUE_FALLBACK_ZH = "先理一下这个问题，看看相关上下文…";
export const MONOLOGUE_REPLYING_ZH = "思路理清了，正在整理最终答复…";
const MIN_RECAP_MS = 10_000;
const CATEGORY_ORDER: readonly ToolCategory[] = ["search", "web", "read_file", "edit_file", "command", "tool_result", "tool"];

// ------------------------------------------------------------------ strings

interface Strings {
  now: Record<LifecycleCode, string>;
  present: {
    search: (subject: string) => string;
    web: (n: number, subject: string) => string;
    read_file: (subject: string) => string;
    edit_file: (subject: string) => string;
    command: (n: number) => string;
    tool_result: () => string;
    tool: (subject: string) => string;
    unnamed: (n: number) => string;
  };
  past: {
    search: (n: number) => string;
    web: (n: number) => string;
    read_file: (n: number) => string;
    edit_file: (n: number) => string;
    command: (n: number) => string;
    tool_result: () => string;
    tool: (n: number) => string;
    unnamed: (n: number) => string;
  };
  recap: Record<ToolCategory, (n: number) => string>;
  join: string;
  took: (ms: number) => string;
}

const STRINGS: Record<NarrationLocale, Strings> = {
  zh: {
    now: {
      received: "已收到，正在处理…", prepared: "准备就绪", started: "开始处理",
      replying: "正在整理答案", wrapping_up: "正在整理最终答案", failing: "执行遇到问题，正在收尾",
    },
    present: {
      search: s => s === "" ? "正在搜索资料" : `正在搜索：${s}`,
      web: (n, s) => n > 1 ? (s === "" ? `已查阅 ${n - 1} 个网页，正在继续` : `已查阅 ${n - 1} 个网页，正在看 ${s}`) : (s === "" ? "正在查阅网页" : `正在查阅网页：${s}`),
      read_file: s => s === "" ? "正在查看文件" : `正在查看文件：${s}`,
      edit_file: s => s === "" ? "正在修改文件" : `正在修改文件：${s}`,
      command: n => n > 1 ? `正在执行第 ${n} 条命令` : "正在执行命令",
      tool_result: () => "正在读取工具返回的内容",
      tool: s => s === "" ? "正在使用工具" : `正在使用工具：${s}`,
      unnamed: n => `正在处理第 ${n} 步`,
    },
    past: {
      search: n => `搜索了 ${n} 次`, web: n => `查阅了 ${n} 个网页`, read_file: n => `查看了 ${n} 个文件`,
      edit_file: n => `修改了 ${n} 个文件`, command: n => `执行了 ${n} 条命令`, tool_result: () => "读取了工具返回的内容",
      tool: n => `使用了 ${n} 次工具`, unnamed: n => `完成了 ${n} 步操作`,
    },
    recap: {
      search: n => `搜索 ${n} 次`, web: n => `查阅 ${n} 个网页`, read_file: n => `查看 ${n} 个文件`,
      edit_file: n => `修改 ${n} 个文件`, command: n => `执行 ${n} 条命令`, tool_result: n => `读取 ${n} 次工具返回`,
      tool: n => `使用 ${n} 次工具`,
    },
    join: "、",
    took: ms => {
      const total = Math.round(ms / 1000);
      if (total < 60) return `用时 ${total} 秒`;
      const m = Math.floor(total / 60), s = total % 60;
      return `用时 ${m} 分${s === 0 ? "" : ` ${s} 秒`}`;
    },
  },
  en: {
    now: {
      received: "Got it, working on it…", prepared: "Ready", started: "Getting started",
      replying: "Putting the answer together", wrapping_up: "Putting the final answer together", failing: "Ran into a problem, wrapping up",
    },
    present: {
      search: s => s === "" ? "Searching" : `Searching: ${s}`,
      web: (n, s) => n > 1 ? (s === "" ? `Read ${n - 1} web pages, continuing` : `Read ${n - 1} web page${n - 1 === 1 ? "" : "s"}, now looking at ${s}`) : (s === "" ? "Reading a web page" : `Reading a web page: ${s}`),
      read_file: s => s === "" ? "Looking at a file" : `Looking at a file: ${s}`,
      edit_file: s => s === "" ? "Editing a file" : `Editing a file: ${s}`,
      command: n => n > 1 ? `Running command ${n}` : "Running a command",
      tool_result: () => "Reading what the tool returned",
      tool: s => s === "" ? "Using a tool" : `Using a tool: ${s}`,
      unnamed: n => `Working on step ${n}`,
    },
    past: {
      search: n => `Searched ${n} time${n === 1 ? "" : "s"}`, web: n => `Read ${n} web page${n === 1 ? "" : "s"}`,
      read_file: n => `Looked at ${n} file${n === 1 ? "" : "s"}`, edit_file: n => `Edited ${n} file${n === 1 ? "" : "s"}`,
      command: n => `Ran ${n} command${n === 1 ? "" : "s"}`, tool_result: () => "Read what the tool returned",
      tool: n => `Used a tool ${n} time${n === 1 ? "" : "s"}`, unnamed: n => `Completed ${n} step${n === 1 ? "" : "s"}`,
    },
    recap: {
      search: n => `${n} search${n === 1 ? "" : "es"}`, web: n => `${n} web page${n === 1 ? "" : "s"}`,
      read_file: n => `${n} file${n === 1 ? "" : "s"} read`, edit_file: n => `${n} file${n === 1 ? "" : "s"} edited`,
      command: n => `${n} command${n === 1 ? "" : "s"}`, tool_result: n => `${n} tool result${n === 1 ? "" : "s"}`,
      tool: n => `${n} tool call${n === 1 ? "" : "s"}`,
    },
    join: ", ",
    took: ms => {
      const total = Math.round(ms / 1000);
      if (total < 60) return `took ${total} s`;
      const m = Math.floor(total / 60), s = total % 60;
      return `took ${m} min${s === 0 ? "" : ` ${s} s`}`;
    },
  },
};

// ------------------------------------------------------------------ notes

const FENCE = /```|~~~/u;
const HEADING = /^\s{0,3}#{1,6}\s/mu;
const TABLE_ROW = /^\s*\|.*\|\s*$/mu;
const LIST_ITEM = /^\s*(?:[-*•·]|\d+[.)、])\s+/gmu;
const URL_LIKE = /https?:\/\/|\bwww\./iu;
const PATH = [
  /(?:^|[\s(（"'`：:])\/[\w.~@-]+(?:\/[\w.~@-]*)+/u,
  /(?:^|[\s(（"'`：:])\.{1,2}\/\S/u,
  /(?:^|[\s(（"'`：:])~\/\S/u,
  /[A-Za-z]:\\/u,
  /[\w-]+(?:\/[\w.-]+){2,}/u,
  /[\w-]+\/[\w-]+\.[A-Za-z]{1,5}\b/u,
];

function splitSentences(text: string): string[] {
  return text.split(/\n+/u).flatMap(line => line.split(/(?<=[。！？])|(?<=[!?.])(?=\s|$)/u)).map(s => s.trim()).filter(s => s !== "");
}

/** The usable one-sentence note, or null when the model did not give a narration. */
export function acceptNote(text: string): string | null {
  if (typeof text !== "string" || text.trim() === "") return null;
  if (FENCE.test(text) || HEADING.test(text) || TABLE_ROW.test(text) || URL_LIKE.test(text) || PATH.some(p => p.test(text))) return null;
  if ((text.match(LIST_ITEM) ?? []).length >= 2) return null;
  const redacted = redactSensitiveText(text, []);
  const sentences = splitSentences(redacted).map(s => s.replace(/\s+/gu, " ").trim()).filter(s => s !== "");
  if (sentences.length === 0 || sentences.length > 2) return null;
  if (Array.from(sentences.join(" ")).length > MAX_NOTE_CHARS) return null;
  const last = (sentences.at(-1) ?? "")
    .replace(/^(?:[\s\-•·*▶►→]|\p{Extended_Pictographic}|️|‍)+/u, "")
    .replace(/[：:]\s*$/u, "")
    .trim();
  return last === "" ? null : last;
}

// ------------------------------------------------------------------ tools

const READ_TOOLS = new Set(["read", "readfile", "view", "openfile"]);
const WRITE_TOOLS = new Set(["write", "writefile", "edit", "editfile", "applypatch"]);
const SHELL_TOOLS = new Set(["bash", "shell", "exec", "runcommand"]);
const CODE_SEARCH_TOOLS = new Set(["grep", "glob", "ripgrep", "searchfiles", "findfiles", "listdir"]);
const KB_SEARCH_TOOLS = new Set(["knowloom", "knowledge", "kbsearch", "kbquery", "kblist", "knowloomsearch", "knowloomquery", "knowledgesearch"]);
const MEMORY_SEARCH_TOOLS = new Set(["memorysearch", "memoryget"]);
const DELEGATE_TOOLS = new Set(["agentcall", "a2acall", "delegate"]);

function dwsSubject(fullName: string): string {
  const lower = fullName.toLowerCase();
  if (lower.includes("doc")) return "钉钉文档";
  if (lower.includes("aitable") || lower.includes("sheet")) return "钉钉表格";
  if (lower.includes("minute")) return "钉钉听记";
  if (lower.includes("calendar")) return "钉钉日程";
  if (lower.includes("mail")) return "钉钉邮件";
  if (lower.includes("todo")) return "钉钉待办";
  if (lower.includes("chat") || lower.includes("message") || lower.includes("im")) return "钉钉消息";
  return "钉钉资料";
}

function clean(value: unknown, max = MAX_SUBJECT): string {
  if (typeof value !== "string") return "";
  const text = redactSensitiveText(value, []).replace(/\s+/gu, " ").trim();
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}
function toolKey(name: string): string {
  const tail = name.includes("__") ? name.slice(name.lastIndexOf("__") + 2) : name;
  return tail.replace(/_[0-9a-f]{6,}$/u, "").toLowerCase().replace(/[^a-z0-9]+/gu, "");
}
function toolLabel(name: string): string {
  const tail = name.includes("__") ? name.slice(name.lastIndexOf("__") + 2) : name;
  return clean(tail.replace(/_[0-9a-f]{6,}$/u, "").replace(/[_-]+/gu, " ").trim());
}
function hostOf(value: unknown): string {
  if (typeof value !== "string") return "";
  try { return clean(new URL(value).host); } catch { return ""; }
}
function baseName(value: unknown): string {
  if (typeof value !== "string") return "";
  return clean(value.split(/[\\/]/u).filter(Boolean).at(-1) ?? "");
}

export function classifyTool(name: string, args?: Record<string, unknown> | null): { category: ToolCategory; subject: string } {
  const key = toolKey(name);
  if (key === "websearch") return { category: "search", subject: clean(args?.query) };
  if (key === "webfetch") return { category: "web", subject: hostOf(args?.url) };
  if (key === "readartifact") return { category: "tool_result", subject: "" };
  if (SHELL_TOOLS.has(key)) return { category: "command", subject: "" };
  if (READ_TOOLS.has(key)) return { category: "read_file", subject: baseName(args?.path ?? args?.file_path) };
  if (WRITE_TOOLS.has(key)) return { category: "edit_file", subject: baseName(args?.path ?? args?.file_path) };
  if (CODE_SEARCH_TOOLS.has(key)) return { category: "search", subject: clean(args?.pattern ?? args?.query ?? args?.glob) || "代码" };
  if (KB_SEARCH_TOOLS.has(key)) return { category: "search", subject: clean(args?.query ?? args?.question) || "知识库" };
  if (MEMORY_SEARCH_TOOLS.has(key)) return { category: "search", subject: clean(args?.query) || "记忆" };
  if (DELEGATE_TOOLS.has(key)) return { category: "tool", subject: clean(args?.agent ?? args?.target) || "子 Agent" };
  const lower = name.toLowerCase();
  if (lower.startsWith("dws.") || lower.startsWith("dws_") || key.startsWith("dws") || key.startsWith("dingtalk")) {
    return { category: "tool", subject: dwsSubject(name) };
  }
  return { category: "tool", subject: toolLabel(name) };
}

// ------------------------------------------------------------------ narrate

type Beat =
  | { kind: "model"; text: string }
  | { kind: "lifecycle"; text: string }
  | { kind: "derived"; category: ToolCategory | "unnamed"; count: number; subject: string };

function emptyTally(): Record<ToolCategory, number> {
  return { search: 0, web: 0, read_file: 0, edit_file: 0, command: 0, tool_result: 0, tool: 0 };
}
function present(beat: Beat, s: Strings): string {
  if (beat.kind !== "derived") return beat.text;
  switch (beat.category) {
    case "search": return s.present.search(beat.subject);
    case "web": return s.present.web(beat.count, beat.subject);
    case "read_file": return s.present.read_file(beat.subject);
    case "edit_file": return s.present.edit_file(beat.subject);
    case "command": return s.present.command(beat.count);
    case "tool_result": return s.present.tool_result();
    case "tool": return s.present.tool(beat.subject);
    case "unnamed": return s.present.unnamed(beat.count);
  }
}
function past(beat: Beat, s: Strings): string {
  if (beat.kind !== "derived") return beat.text;
  return beat.category === "tool_result" ? s.past.tool_result() : s.past[beat.category](beat.count);
}

/** Folds normalized inputs into the one sentence to show now, the sentences before it, and the tool tally. */
export function narrate(inputs: readonly NarrationInput[], locale: NarrationLocale = "zh"): NarrationView {
  const s = STRINGS[locale];
  const beats: Beat[] = [];
  const tally = emptyTally();
  let toolSteps = 0;
  let covered = false;
  const push = (beat: Beat) => {
    const last = beats.at(-1);
    if (last !== undefined && last.kind !== "derived" && beat.kind !== "derived" && last.text === beat.text) return;
    beats.push(beat);
  };
  for (const input of inputs) {
    if (input.kind === "note") {
      const text = acceptNote(input.text);
      covered = text !== null;
      if (text !== null) push({ kind: "model", text });
    } else if (input.kind === "lifecycle") {
      covered = false;
      push({ kind: "lifecycle", text: s.now[input.code] });
    } else {
      toolSteps += 1;
      const named = input.name !== undefined && input.name !== "";
      const { category, subject } = named ? classifyTool(input.name as string, input.args) : { category: "unnamed" as const, subject: "" };
      if (category !== "unnamed") tally[category] += 1; else tally.tool += 1;
      if (covered) continue;
      const last = beats.at(-1);
      if (last?.kind === "derived" && last.category === category) { last.count += 1; last.subject = subject; }
      else beats.push({ kind: "derived", category, count: 1, subject });
    }
  }
  const lastBeat = beats.at(-1);
  const headline = lastBeat === undefined ? s.now.received : present(lastBeat, s);
  const recent: string[] = [];
  for (const beat of beats.slice(0, -1).reverse()) {
    const text = past(beat, s);
    if (text === headline || recent.includes(text)) continue;
    recent.unshift(text);
    if (recent.length === 2) break;
  }
  return { headline, source: lastBeat?.kind === "model" ? "model" : "derived", recent, tally, toolSteps };
}

/** One summary line for the end of a run; empty when there is nothing worth saying. */
export function narrationRecap(view: NarrationView, elapsedMs: number, locale: NarrationLocale = "zh"): string {
  if (view.toolSteps < 1 || !(elapsedMs >= MIN_RECAP_MS)) return "";
  const s = STRINGS[locale];
  const parts = CATEGORY_ORDER.filter(c => view.tally[c] > 0).map(c => s.recap[c](view.tally[c]));
  if (parts.length === 0) return "";
  return locale === "zh" ? `${parts.join(s.join)}，${s.took(elapsedMs)}` : `${parts.join(s.join)} — ${s.took(elapsedMs)}`;
}

// ------------------------------------------------------------------ adapters

const TRACE_LIFECYCLE: Record<string, LifecycleCode> = {
  "task.admitted": "received", "run.prepared": "prepared", "run.started": "started", "run.completed": "wrapping_up", "run.failed": "failing",
};

function plainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * Trace steps -> inputs. A model turn is delimited by `model.requested` (or a lifecycle/terminal step). The turn's
 * coalesced `model.text` is flushed before its first non-dropped event, which is normally the first
 * `model.tool.request.completed`, but may also land after the tool steps; so a turn is judged as a whole: text in a
 * turn that requested tools is a note (emitted before its tools), text in a turn without tools is answer text.
 */
export function narrationFromTrace(steps: readonly TraceStep[]): NarrationInput[] {
  const out: NarrationInput[] = [];
  let notes: NarrationInput[] = [];
  let tools: NarrationInput[] = [];
  let fallbackTools: NarrationInput[] = [];
  const flush = () => {
    const activeTools = tools.length > 0 ? tools : fallbackTools;
    // A tool turn without a note emits an empty note: it is rejected by narrate() and ends the previous note's coverage.
    if (activeTools.length > 0) out.push(...(notes.length > 0 ? notes : [{ kind: "note", text: "" } as const]), ...activeTools);
    notes = []; tools = []; fallbackTools = [];
  };
  for (const step of steps) {
    const kind = step.kind;
    if (kind === "model.requested") { flush(); continue; }
    const code = TRACE_LIFECYCLE[kind];
    if (code !== undefined) { flush(); out.push({ kind: "lifecycle", code }); continue; }
    const detail = plainObject(step.detail);
    if (kind === "model.text") {
      const text = detail?.text;
      if (typeof text === "string" && text.trim() !== "") notes.push({ kind: "note", text });
    } else if (kind === "model.tool.request.completed") {
      const name = typeof detail?.projected_tool_name === "string" && detail.projected_tool_name !== "" ? detail.projected_tool_name
        : typeof detail?.name === "string" && detail.name !== "" ? detail.name : undefined;
      tools.push({ kind: "tool", ...(name === undefined ? {} : { name }), args: plainObject(detail?.arguments) });
    } else if (kind === "tool.requested") {
      const name = typeof detail?.projected_tool_name === "string" && detail.projected_tool_name !== "" ? detail.projected_tool_name
        : typeof detail?.tool_id === "string" && detail.tool_id !== "" ? detail.tool_id
        : typeof detail?.name === "string" && detail.name !== "" ? detail.name : undefined;
      fallbackTools.push({ kind: "tool", ...(name === undefined ? {} : { name }), args: plainObject(detail?.arguments) });
    }
  }
  flush();
  return out;
}

/**
 * Run-event log -> inputs. The progress `body.commit` of a tool turn is logged BEFORE that turn's `stage tool_batch`
 * (the Runtime settles the turn's prose, then requests tools), and stage events of one burst can merge; the adapter
 * still groups per turn (boundaries: tool_batch_done, reply_started, run_started, terminal) and emits notes first.
 */
export interface NarrationFromRunEventsOptions {
  /**
   * When true, only emit `{ kind: "lifecycle", code: "replying" }` once an actual answer output
   * (body.start/delta/non-progress commit that has not been reset or settled as progress) or terminal follows.
   * This prevents intermediate `model.requested` turns from falsely flashing "正在整理答案" between tool calls
   * on live streaming cards, while coarse append-only cards (digital twin) keep default behavior.
   */
  requireAnswerForReplying?: boolean;
}

export function narrationFromRunEvents(
  events: readonly LoggedEvent[],
  options: NarrationFromRunEventsOptions = {},
): NarrationInput[] {
  const out: NarrationInput[] = [];
  const noteById = new Map<string, { kind: "note"; text: string }>();
  let notes: NarrationInput[] = [];
  let tools = 0;
  let toolSteps = 0;
  const flush = () => {
    if (tools > 0 && notes.length === 0) out.push({ kind: "note", text: "" });
    out.push(...notes);
    for (let i = 0; i < tools; i += 1) out.push({ kind: "tool" });
    notes = []; tools = 0;
  };
  let lastStage = -1;
  events.forEach((logged, i) => { if (logged.event.kind === "stage") lastStage = i; });
  events.forEach((logged, i) => {
    const event = logged.event;
    if (event.kind === "body.commit") {
      if (event.purpose !== "progress" || event.outputId.startsWith("host-progress:")) return;
      const text = event.text.trim();
      if (text === "") return;
      const existing = noteById.get(event.outputId);
      if (existing !== undefined) { existing.text = event.text; return; }
      const note = { kind: "note" as const, text: event.text };
      noteById.set(event.outputId, note);
      notes.push(note);
    } else if (event.kind === "stage") {
      if (event.code === "tool_batch") { tools += 1; toolSteps += 1; }
      else if (event.code === "tool_batch_done" || event.code === "run_started") flush();
      else if (event.code === "reply_started") {
        flush();
        if (i === lastStage && toolSteps > 0) {
          if (options.requireAnswerForReplying !== true) {
            out.push({ kind: "lifecycle", code: "replying" });
          } else {
            const activeAnswerOutputs = new Set<string>();
            let answerStarted = false;
            for (const later of events.slice(i + 1)) {
              const ev = later.event;
              if (ev.kind === "terminal") { answerStarted = true; break; }
              if (ev.kind === "body.start" || ev.kind === "body.delta") activeAnswerOutputs.add(ev.outputId);
              else if (ev.kind === "body.reset") activeAnswerOutputs.delete(ev.outputId);
              else if (ev.kind === "body.commit") {
                if (ev.purpose === "progress") activeAnswerOutputs.delete(ev.outputId);
                else { answerStarted = true; break; }
              }
            }
            if (activeAnswerOutputs.size > 0) answerStarted = true;
            if (answerStarted) out.push({ kind: "lifecycle", code: "replying" });
          }
        }
      }
    } else if (event.kind === "terminal") flush();
  });
  flush();
  return out;
}

// ------------------------------------------------------------------ human intent monologue

const MONOLOGUE_ABSOLUTE_PATH = [
  /(?:^|[\s(（"'`：:])\/(?:Users|home|private|var|tmp|etc|opt|usr|Library|root)\/[\w.~@-]+(?:\/[\w.~@-]*)*/u,
  /(?:^|[\s(（"'`：:])~\/[\w.~@-]+/u,
  /[A-Za-z]:\\[\w.~@-]+/u,
];
const INTERNAL_PLUMBING_TOKEN = /\b(?:mcp_[a-z0-9_-]{8,}|skill\.(?:search|activate|list_resources|read_resource)|control\.(?:submit_plan|update_plan_item)|agent_artifacts\.[a-z_]+)\b/iu;
const CLI_LIKE_PURPOSE = /(?:--[a-z0-9-]+|\b(?:bash|python3?|curl|grep|cat|ls|mkdir|jq|awk|sed)\b)/iu;

function stripMonologuePrefix(line: string): string {
  return line
    .replace(/^(?:[\s\-•·*▶►→]|\p{Extended_Pictographic}|️|‍)+/u, "")
    .replace(/[：:]\s*$/u, "")
    .trim();
}

function clipMonologue(text: string, max = MAX_MONOLOGUE_CHARS): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  // Back off to a natural sentence boundary within the last 36 code points when possible.
  for (let i = max - 1; i >= Math.max(20, max - 36); i -= 1) {
    const ch = chars[i];
    if (ch !== undefined && "。！？；".includes(ch)) return chars.slice(0, i + 1).join("").trim();
  }
  return `${chars.slice(0, max - 1).join("").trim()}…`;
}

function joinMonologueSentences(sentences: readonly string[]): string {
  let out = "";
  for (const sentence of sentences) {
    if (out === "") {
      out = sentence;
    } else if (/[。！？；，：]$/u.test(out)) {
      out += sentence;
    } else {
      out += ` ${sentence}`;
    }
  }
  return out;
}

/**
 * Validates and cleans a natural-language human monologue thought (1–3 sentences, <= 140 chars).
 * Keeps BOTH the finding and the next-step intent (unlike `acceptNote`, which dropped earlier sentences),
 * while still rejecting code blocks, headings, tables, URLs, host filesystem paths, multi-bullet drafts,
 * raw tool/skill identifiers, and secrets.
 */
export function acceptMonologue(text: string): string | null {
  if (typeof text !== "string" || text.trim() === "") return null;
  if (FENCE.test(text) || HEADING.test(text) || TABLE_ROW.test(text) || URL_LIKE.test(text)) return null;
  if (MONOLOGUE_ABSOLUTE_PATH.some(pattern => pattern.test(text))) return null;
  if ((text.match(LIST_ITEM) ?? []).length >= 2) return null;
  if (INTERNAL_PLUMBING_TOKEN.test(text)) return null;
  const redacted = redactSensitiveText(text, []);
  const sentences = splitSentences(redacted)
    .map(s => stripMonologuePrefix(s.replace(/\s+/gu, " ").trim()))
    .filter(s => s !== "");
  if (sentences.length === 0 || sentences.length > 3) return null;
  const combined = joinMonologueSentences(sentences);
  const totalLen = Array.from(combined).length;
  if (totalLen === 0 || totalLen > MAX_MONOLOGUE_INPUT_CHARS) return null;
  return clipMonologue(combined, MAX_MONOLOGUE_CHARS);
}

/** Extracts a concise human thought from a plan title or plan-update note (never exposing control tool names). */
function acceptPlanThought(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const cleaned = raw.replace(/\s+/gu, " ").trim();
  if (cleaned === "" || FENCE.test(cleaned) || URL_LIKE.test(cleaned) || MONOLOGUE_ABSOLUTE_PATH.some(p => p.test(cleaned))) return null;
  if (INTERNAL_PLUMBING_TOKEN.test(cleaned)) return null;
  const redacted = redactSensitiveText(cleaned, []).trim();
  if (redacted === "") return null;
  return clipMonologue(stripMonologuePrefix(redacted), MAX_MONOLOGUE_CHARS);
}

/** Extracts a pure natural-language question from knowledge/search tool arguments when the model stayed silent. */
function acceptIntentQuestion(name: string, args: Record<string, unknown> | null): string | null {
  if (args === null) return null;
  const lower = name.toLowerCase();
  // Never surface internal skill plumbing or shell mechanics.
  if (lower.startsWith("skill.") || lower.startsWith("control.") || lower.startsWith("agent_artifacts.")) return null;
  const question = typeof args.question === "string" ? args.question.trim() : "";
  if (question.length >= 6 && !CLI_LIKE_PURPOSE.test(question)) {
    const cleanQ = acceptPlanThought(question);
    if (cleanQ !== null) return clipMonologue(`先查一下：${cleanQ}`, MAX_MONOLOGUE_CHARS);
  }
  const purpose = typeof args.purpose === "string" ? args.purpose.trim() : "";
  if (purpose.length >= 4 && !CLI_LIKE_PURPOSE.test(purpose) && !/\b(?:help|usage|--)\b/iu.test(purpose)) {
    const cleanP = acceptPlanThought(purpose);
    if (cleanP !== null) return cleanP;
  }
  return null;
}

export interface MonologueView {
  /** Chronological rolling window (oldest -> newest, at most MONOLOGUE_WINDOW_LINES) of human thoughts. */
  lines: string[];
  /** True once the run has active human thoughts or real tool/work activity worth showing. */
  active: boolean;
  /** Whether at least one line came directly from the model's own words or plan milestones. */
  hasModelThoughts: boolean;
}

function pushMonologueLine(lines: string[], raw: string | null): void {
  if (raw === null || raw === "") return;
  const last = lines.at(-1);
  if (last === raw) return;
  if (lines.includes(raw)) return;
  lines.push(raw);
}

/**
 * Turns a run's host trace into a natural, human-style inner monologue ("人的自言自语"):
 * - Primary: the model's own natural-language thoughts (`model.text` in turns that invoke tools).
 * - Secondary: human goal titles and phase findings from `control.submit_plan` / `control.update_plan_item`.
 * - Sticky intent: silent tool turns (`skill.*`, `bash`, `read_file`, etc.) NEVER overwrite or erase the current thought.
 * - Never outputs tool names, skill names, file paths, command counts, or "正在处理第 N 步".
 */
export function monologueFromTrace(
  steps: readonly TraceStep[],
  options: { replying?: boolean; limit?: number } = {},
): MonologueView {
  const limit = Math.max(1, options.limit ?? MONOLOGUE_WINDOW_LINES);
  const allLines: string[] = [];
  const planTitles = new Map<string, string>();
  let hasWork = false;
  let hasModelThoughts = false;
  let turnNotes: string[] = [];
  let turnTools: Array<{ name: string; args: Record<string, unknown> | null }> = [];
  let turnFallbackTools: Array<{ name: string; args: Record<string, unknown> | null }> = [];

  const flushTurn = () => {
    const activeTools = turnTools.length > 0 ? turnTools : turnFallbackTools;
    if (activeTools.length > 0) {
      hasWork = true;
      let turnEmitted = false;
      for (const note of turnNotes) {
        const accepted = acceptMonologue(note);
        if (accepted !== null) {
          pushMonologueLine(allLines, accepted);
          hasModelThoughts = true;
          turnEmitted = true;
        }
      }
      // Extract human goal titles & phase notes from plan control steps (never surface control tool names).
      const emittedFromModelText = turnEmitted;
      for (const tool of activeTools) {
        const lower = tool.name.toLowerCase();
        if (lower === "control.submit_plan" && tool.args !== null && Array.isArray(tool.args.items)) {
          let activeTitle: string | null = null;
          for (const rawItem of tool.args.items) {
            const item = plainObject(rawItem);
            if (item === null) continue;
            const id = typeof item.id === "string" ? item.id : "";
            const title = acceptPlanThought(item.title);
            if (id !== "" && title !== null) planTitles.set(id, title);
            if (activeTitle === null && title !== null && (item.status === "in_progress" || item.status === "pending")) {
              activeTitle = title;
            }
          }
          if (!emittedFromModelText && !turnEmitted && activeTitle !== null) {
            pushMonologueLine(allLines, clipMonologue(`先着手：${activeTitle}`, MAX_MONOLOGUE_CHARS));
            hasModelThoughts = true;
            turnEmitted = true;
          }
        } else if (lower === "control.update_plan_item" && tool.args !== null) {
          const rawChanges = Array.isArray(tool.args.changes)
            ? tool.args.changes
            : Array.isArray(tool.args.items)
              ? tool.args.items
              : [tool.args];
          let emittedNote = false;
          let emittedNextStep = false;
          for (const rawChange of rawChanges) {
            const change = plainObject(rawChange);
            if (change === null) continue;
            const note = acceptPlanThought(change.note);
            if (note !== null && !emittedFromModelText && !emittedNote) {
              pushMonologueLine(allLines, note);
              hasModelThoughts = true;
              turnEmitted = true;
              emittedNote = true;
            } else if (!emittedFromModelText && !emittedNextStep && change.status === "in_progress") {
              const id = typeof change.id === "string" ? change.id : "";
              const title = acceptPlanThought(change.title) ?? (id !== "" ? planTitles.get(id) ?? null : null);
              if (title !== null) {
                pushMonologueLine(allLines, clipMonologue(`接着核查：${title}`, MAX_MONOLOGUE_CHARS));
                hasModelThoughts = true;
                turnEmitted = true;
                emittedNextStep = true;
              }
            }
          }
        }
      }
      // When the model is not narrating in prose or plan milestones yet, extract natural-language question/purpose intent.
      if (!turnEmitted && !hasModelThoughts) {
        for (const tool of activeTools) {
          const intent = acceptIntentQuestion(tool.name, tool.args);
          if (intent !== null) {
            pushMonologueLine(allLines, intent);
            break;
          }
        }
      }
    }
    turnNotes = [];
    turnTools = [];
    turnFallbackTools = [];
  };

  for (const step of steps) {
    const kind = step.kind;
    if (kind === "model.requested" || TRACE_LIFECYCLE[kind] !== undefined) {
      flushTurn();
      continue;
    }
    const detail = plainObject(step.detail);
    if (kind === "model.text") {
      const text = detail?.text;
      if (typeof text === "string" && text.trim() !== "") turnNotes.push(text);
    } else if (kind === "model.tool.request.completed") {
      const name = typeof detail?.projected_tool_name === "string" && detail.projected_tool_name !== ""
        ? detail.projected_tool_name
        : typeof detail?.name === "string" && detail.name !== "" ? detail.name : "";
      turnTools.push({ name, args: plainObject(detail?.arguments) });
    } else if (kind === "tool.requested") {
      const name = typeof detail?.projected_tool_name === "string" && detail.projected_tool_name !== ""
        ? detail.projected_tool_name
        : typeof detail?.tool_id === "string" && detail.tool_id !== ""
          ? detail.tool_id
          : typeof detail?.name === "string" && detail.name !== "" ? detail.name : "";
      turnFallbackTools.push({ name, args: plainObject(detail?.arguments) });
    }
  }
  flushTurn();

  if (options.replying === true && hasWork) {
    pushMonologueLine(allLines, MONOLOGUE_REPLYING_ZH);
  } else if (allLines.length === 0 && hasWork) {
    allLines.push(MONOLOGUE_FALLBACK_ZH);
  }

  return {
    lines: allLines.slice(-limit),
    active: allLines.length > 0,
    hasModelThoughts,
  };
}

/** Run-event fallback for human monologue when host trace steps are unavailable. */
export function monologueFromRunEvents(
  events: readonly LoggedEvent[],
  options: { replying?: boolean; limit?: number } = {},
): MonologueView {
  const limit = Math.max(1, options.limit ?? MONOLOGUE_WINDOW_LINES);
  const byOutputId = new Map<string, string>();
  const order: string[] = [];
  let hasToolStage = false;
  for (const logged of events) {
    const ev = logged.event;
    if (ev.kind === "stage" && ev.code === "tool_batch") {
      hasToolStage = true;
    } else if (ev.kind === "body.commit" && ev.purpose === "progress" && !ev.outputId.startsWith("host-progress:")) {
      const accepted = acceptMonologue(ev.text);
      if (accepted === null) continue;
      if (!byOutputId.has(ev.outputId)) order.push(ev.outputId);
      byOutputId.set(ev.outputId, accepted);
    }
  }
  const allLines: string[] = [];
  for (const id of order) {
    pushMonologueLine(allLines, byOutputId.get(id) ?? null);
  }
  const hasModelThoughts = allLines.length > 0;
  if (options.replying === true && (hasToolStage || hasModelThoughts)) {
    pushMonologueLine(allLines, MONOLOGUE_REPLYING_ZH);
  } else if (allLines.length === 0 && hasToolStage) {
    allLines.push(MONOLOGUE_FALLBACK_ZH);
  }
  return {
    lines: allLines.slice(-limit),
    active: allLines.length > 0,
    hasModelThoughts,
  };
}

/** Renders the rolling monologue thoughts as a clean, headerless, append-friendly Markdown blockquote. */
export function formatMonologueMarkdown(lines: readonly string[], heading = ""): string {
  const cleanLines = lines.map(line => line.trim()).filter(line => line !== "");
  if (cleanLines.length === 0) return "";
  const cleanHeading = heading.trim();
  const prefix = cleanHeading === "" ? "" : `> **${cleanHeading}**\n>\n`;
  return `${prefix}${cleanLines.map(line => `> ${line}`).join("\n>\n")}`;
}
