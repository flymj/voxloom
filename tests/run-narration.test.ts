import { expect, test } from "bun:test";
import {
  acceptMonologue,
  acceptNote,
  classifyTool,
  formatMonologueMarkdown,
  MONOLOGUE_FALLBACK_ZH,
  MONOLOGUE_REPLYING_ZH,
  monologueFromRunEvents,
  monologueFromTrace,
  narrate,
  narrationFromRunEvents,
  narrationFromTrace,
  narrationRecap,
  NARRATION_RULE,
  type NarrationInput,
} from "../src/presentation/run-narration.ts";
import { RunTraceProjector, type TraceStep } from "../src/trace/run-trace.ts";
import type { LoggedEvent, UserRunEvent } from "../src/accounts/personal-tools/run-events/model.ts";

const tool = (name?: string, args?: Record<string, unknown>): NarrationInput => ({ kind: "tool", ...(name === undefined ? {} : { name }), ...(args === undefined ? {} : { args }) });
const note = (text: string): NarrationInput => ({ kind: "note", text });

test("rule text asks for one short sentence and is a single line", () => {
  expect(NARRATION_RULE.startsWith("进展旁白：")).toBe(true);
  expect(NARRATION_RULE).not.toContain("\n");
});

test("acceptNote accepts one or two short sentences and keeps the last", () => {
  expect(acceptNote("我先查一下最新的资料。")).toBe("我先查一下最新的资料。");
  expect(acceptNote("  我先   查一下  ")).toBe("我先 查一下")
  expect(acceptNote("我先\n查一下")).toBe("查一下");
  expect(acceptNote("找到了两篇相关文章。接下来读第一篇。")).toBe("接下来读第一篇。");
  expect(acceptNote("先看看配置：")).toBe("先看看配置");
  expect(acceptNote("- 我先看看日志")).toBe("我先看看日志");
  expect(acceptNote("• 🔍 我先看看日志")).toBe("我先看看日志");
  expect(acceptNote("Let me check the docs first.")).toBe("Let me check the docs first.");
  expect(acceptNote("版本是 3.5 倍")).toBe("版本是 3.5 倍");
});

test("acceptNote rejects what is not a one-line narration", () => {
  const rejected = [
    "", "   ",
    "```ts\nconst a = 1\n```",
    "# 标题\n先看看",
    "| a | b |\n| - | - |",
    "1. 搜索\n2. 阅读",
    "- 搜索\n- 阅读",
    "我先看看 https://example.com/a",
    "我先看看 www.example.com",
    "读一下 /etc/hosts",
    "读一下 ./config.json",
    "读一下 C:\\Users\\a",
    "读一下 src/app/main.ts",
    "一。二。三。",
    "一句。\n二句。\n三句。",
    "字".repeat(81),
  ];
  for (const text of rejected) expect(acceptNote(text)).toBeNull();
  expect(acceptNote("字".repeat(80))).not.toBeNull();
  expect(acceptNote("我们用 和/或 都可以")).not.toBeNull();
});

test("classifyTool covers every category and caps subjects", () => {
  expect(classifyTool("websearch", { query: "nvidia hopper" })).toEqual({ category: "search", subject: "nvidia hopper" });
  expect(classifyTool("mcp__x__web_fetch_0a1b2c3d", { url: "https://docs.nvidia.com/a?b=1" })).toEqual({ category: "web", subject: "docs.nvidia.com" });
  expect(classifyTool("webfetch", { url: "nope" })).toEqual({ category: "web", subject: "" });
  expect(classifyTool("read_artifact").category).toBe("tool_result");
  expect(classifyTool("Bash", { command: "ls" })).toEqual({ category: "command", subject: "" });
  expect(classifyTool("read_file", { path: "/a/b/report.md" })).toEqual({ category: "read_file", subject: "report.md" });
  expect(classifyTool("Edit", { file_path: "C:\\x\\y.ts" })).toEqual({ category: "edit_file", subject: "y.ts" });
  expect(classifyTool("kb__search_docs")).toEqual({ category: "tool", subject: "search docs" });
  expect(Array.from(classifyTool("websearch", { query: "字".repeat(100) }).subject)).toHaveLength(40);
});

test("a model note covers the tools that follow it", () => {
  const view = narrate([note("我先查一下资料。"), tool("websearch", { query: "a" }), tool("webfetch", { url: "https://x.com/1" })]);
  expect(view.headline).toBe("我先查一下资料。");
  expect(view.source).toBe("model");
  expect(view.recent).toEqual([]);
  expect(view.toolSteps).toBe(2);
  expect(view.tally.search).toBe(1);
  expect(view.tally.web).toBe(1);
});

test("a rejected note is ignored and the tools derive", () => {
  const view = narrate([note("1. 搜索\n2. 阅读"), tool("websearch", { query: "hopper" })]);
  expect(view.headline).toBe("正在搜索：hopper");
  expect(view.source).toBe("derived");
});

test("uncovered tools derive and merge by category with counts", () => {
  const view = narrate([
    tool("webfetch", { url: "https://a.com/x" }), tool("webfetch", { url: "https://b.com/x" }), tool("webfetch", { url: "https://docs.nvidia.com/x" }),
  ]);
  expect(view.headline).toBe("已查阅 2 个网页，正在看 docs.nvidia.com");
  expect(view.recent).toEqual([]);
  const mixed = narrate([
    tool("webfetch", { url: "https://a.com" }), tool("webfetch", { url: "https://b.com" }),
    tool("read_file", { path: "/x/a.md" }), tool("Bash"), tool("Bash"),
  ]);
  expect(mixed.headline).toBe("正在执行第 2 条命令");
  expect(mixed.recent).toEqual(["查阅了 2 个网页", "查看了 1 个文件"]);
  expect(mixed.tally).toMatchObject({ web: 2, read_file: 1, command: 2 });
  expect(narrate([tool("Bash")]).headline).toBe("正在执行命令");
  expect(narrate([tool("websearch")]).headline).toBe("正在搜索资料");
  expect(narrate([tool("x_tool")]).headline).toBe("正在使用工具：x tool");
  expect(narrate([tool(), tool(), tool()]).headline).toBe("正在处理第 3 步");
  expect(narrate([tool(), tool("Bash"), tool()]).recent).toEqual(["完成了 1 步操作", "执行了 1 条命令"]);
  expect(narrate([tool("read_artifact"), tool("Edit", { path: "a.ts" })]).recent).toEqual(["读取了工具返回的内容"]);
});

test("one turn with a note and the next without", () => {
  const view = narrate([note("先看看现有的实现。"), tool("read_file", { path: "a.ts" }), tool("read_file", { path: "b.ts" }), note("我换个方向。"), tool("websearch", { query: "bun test" })]);
  expect(view.headline).toBe("我换个方向。");
  const derived = narrate([note("先看看现有的实现。"), tool("read_file", { path: "a.ts" }), note("```x```"), tool("websearch", { query: "bun test" })]);
  expect(derived.headline).toBe("正在搜索：bun test");
  expect(derived.source).toBe("derived");
  expect(derived.recent).toEqual(["先看看现有的实现。"]);
  expect(derived.toolSteps).toBe(2);
});

test("an empty note (turn without prose) ends the coverage of the previous note", () => {
  const view = narrate([note("先看看。"), tool("read_file", { path: "a.ts" }), note(""), tool("websearch", { query: "q" })]);
  expect(view.headline).toBe("正在搜索：q");
  expect(view.recent).toEqual(["先看看。"]);
});

test("a lifecycle input ends note coverage and produces its own beat", () => {
  const view = narrate([note("我来查。"), tool("websearch", { query: "q" }), { kind: "lifecycle", code: "replying" }, tool("Bash")]);
  expect(view.headline).toBe("正在执行命令");
  expect(view.recent).toEqual(["我来查。", "正在整理答案"]);
  expect(narrate([]).headline).toBe("已收到，正在处理…");
  expect(narrate([{ kind: "lifecycle", code: "failing" }]).headline).toBe("执行遇到问题，正在收尾");
});

test("recent is capped at two, deduplicated and never equals the headline", () => {
  const view = narrate([
    note("甲。"), tool("Bash"), note("乙。"), tool("Bash"), note("甲。"), tool("Bash"), note("丙。"), tool("Bash"), note("丙。"),
  ]);
  expect(view.headline).toBe("丙。");
  expect(view.recent).toEqual(["乙。", "甲。"]);
  const same = narrate([note("同一句。"), note("同一句。")]);
  expect(same.headline).toBe("同一句。");
  expect(same.recent).toEqual([]);
});

test("past tense rewrites the superseded derived beat", () => {
  const view = narrate([tool("webfetch", { url: "https://a.com" }), tool("webfetch", { url: "https://b.com" }), tool("webfetch", { url: "https://docs.nvidia.com" }), note("看完了，我来整理。")]);
  expect(view.headline).toBe("看完了，我来整理。");
  expect(view.recent).toEqual(["查阅了 3 个网页"]);
});

test("recap thresholds and formatting", () => {
  const view = narrate([
    tool("webfetch", { url: "https://a.com" }), tool("webfetch", { url: "https://b.com" }), tool("webfetch", { url: "https://c.com" }), tool("webfetch", { url: "https://d.com" }),
    tool("read_file", { path: "a" }), tool("read_file", { path: "b" }),
  ]);
  expect(narrationRecap(view, 38_000)).toBe("查阅 4 个网页、查看 2 个文件，用时 38 秒");
  expect(narrationRecap(view, 125_000)).toBe("查阅 4 个网页、查看 2 个文件，用时 2 分 5 秒");
  expect(narrationRecap(view, 120_000)).toBe("查阅 4 个网页、查看 2 个文件，用时 2 分");
  expect(narrationRecap(view, 9_999)).toBe("");
  expect(narrationRecap(view, 10_000)).not.toBe("");
  expect(narrationRecap(narrate([note("好的。")]), 60_000)).toBe("");
  const all = narrate([tool("Bash"), tool("websearch"), tool("x")]);
  expect(narrationRecap(all, 20_000)).toBe("搜索 1 次、执行 1 条命令、使用 1 次工具，用时 20 秒");
});

test("english locale", () => {
  const view = narrate([tool("websearch", { query: "hopper" }), tool("webfetch", { url: "https://a.com" }), tool("webfetch", { url: "https://docs.nvidia.com" })], "en");
  expect(view.headline).toBe("Read 1 web page, now looking at docs.nvidia.com");
  expect(view.recent).toEqual(["Searched 1 time"]);
  expect(narrate([], "en").headline).toBe("Got it, working on it…");
  expect(narrate([tool("x_tool")], "en").headline).toBe("Using a tool: x tool");
  expect(narrationRecap(view, 90_000, "en")).toBe("1 search, 2 web pages — took 1 min 30 s");
});

test("secrets are redacted in notes and in subjects", () => {
  const secret = "abcdefghijklmnop0123456789";
  const accepted = acceptNote(`我带着 Bearer ${secret} 试一下。`);
  expect(accepted).toBe("我带着 Bearer [REDACTED] 试一下。");
  const subject = classifyTool("websearch", { query: `token=${secret}` }).subject;
  expect(subject).not.toContain(secret);
  expect(narrate([tool("websearch", { query: `x token=${secret}` })]).headline).not.toContain(secret);
  expect(classifyTool("webfetch", { url: `wss://h/x?token=${secret}` }).subject).not.toContain(secret);
});

// ---- adapters

function replay(envelopes: Array<{ type: string; data?: Record<string, unknown> }>): TraceStep[] {
  const projector = new RunTraceProjector();
  const out: TraceStep[] = [];
  let seq = 0;
  const add = (inputs: ReturnType<RunTraceProjector["push"]>) => { for (const step of inputs) out.push({ ...step, seq: ++seq }); };
  envelopes.forEach((e, i) => add(projector.push({ sequence: i + 1, type: e.type, occurred_at: 1_000 + i, data: e.data ?? {} })));
  add(projector.flush());
  return out;
}
const host = (kind: string, seq: number): TraceStep => ({ seq, at: 1, origin: "host", kind, level: "info", title: kind });

test("trace adapter: the real projector flushes the turn text before the tool request step", () => {
  const steps = replay([
    { type: "model.requested", data: { turn: 1 } },
    { type: "model.content.delta", data: { delta: "我先搜" } },
    { type: "model.content.delta", data: { delta: "一下资料。" } },
    { type: "model.tool.request.started", data: { call_id: "c1" } },
    { type: "model.tool.request.completed", data: { name: "websearch", call_id: "c1", arguments: "{\"query\":\"hopper\"}" } },
    { type: "model.stop", data: { reason: "tool_calls" } },
    { type: "model.requested", data: { turn: 2 } },
    { type: "model.reasoning.delta", data: { delta: "想一想" } },
    { type: "model.tool.request.completed", data: { name: "read_file", call_id: "c2", arguments: { path: "/w/a.md" } } },
    { type: "model.stop", data: { reason: "tool_calls" } },
    { type: "model.requested", data: { turn: 3 } },
    { type: "model.content.delta", data: { delta: "这是最终答案。" } },
    { type: "model.stop", data: { reason: "stop" } },
    { type: "run.completed" },
  ]);
  const kinds = steps.map(s => s.kind);
  expect(kinds.indexOf("model.text")).toBeLessThan(kinds.indexOf("model.tool.request.completed"));
  const inputs = narrationFromTrace([host("task.admitted", 0), host("run.started", 0), ...steps]);
  expect(inputs).toEqual([
    { kind: "lifecycle", code: "received" },
    { kind: "lifecycle", code: "started" },
    { kind: "note", text: "我先搜一下资料。" },
    { kind: "tool", name: "websearch", args: { query: "hopper" } },
    { kind: "note", text: "" },
    { kind: "tool", name: "read_file", args: { path: "/w/a.md" } },
    { kind: "lifecycle", code: "wrapping_up" },
  ]);
  const view = narrate(inputs);
  expect(view.headline).toBe("正在整理最终答案");
  expect(narrate(inputs.slice(2, 6)).headline).toBe("正在查看文件：a.md");
  expect(view.recent).toEqual(["我先搜一下资料。", "查看了 1 个文件"]);
});

test("trace adapter: text that lands after its turn's tool steps is still a note and is emitted first", () => {
  const t = (kind: string, detail?: Record<string, unknown>, seq = 1): TraceStep => ({ seq, at: 1, origin: "runtime", kind, level: "info", title: kind, ...(detail ? { detail: detail as TraceStep["detail"] } : {}) });
  const inputs = narrationFromTrace([
    t("model.requested"),
    t("model.tool.request.completed", { name: "Bash", arguments: { command: "ls" } }),
    t("model.text", { text: "我看一下目录。" }),
    t("model.requested"),
    t("model.text", { text: "答案在这里。" }),
    t("model.reasoning", { text: "hidden" }),
    t("run.failed"),
  ]);
  expect(inputs).toEqual([
    { kind: "note", text: "我看一下目录。" },
    { kind: "tool", name: "Bash", args: { command: "ls" } },
    { kind: "lifecycle", code: "failing" },
  ]);
});

test("trace adapter: the last model.text without a following tool is answer text and is dropped", () => {
  const t = (kind: string, detail?: Record<string, unknown>): TraceStep => ({ seq: 1, at: 1, origin: "runtime", kind, level: "info", title: kind, ...(detail ? { detail: detail as TraceStep["detail"] } : {}) });
  expect(narrationFromTrace([t("model.requested"), t("model.text", { text: "只有答案" }), t("run.completed")]))
    .toEqual([{ kind: "lifecycle", code: "wrapping_up" }]);
  // projected_tool_name wins over name; non-object arguments become null; unnamed tools stay unnamed.
  expect(narrationFromTrace([
    t("model.tool.request.completed", { name: "raw", projected_tool_name: "webfetch", arguments: "oops" }),
    t("model.tool.request.completed", {}),
  ])).toEqual([{ kind: "note", text: "" }, { kind: "tool", name: "webfetch", args: null }, { kind: "tool", args: null }]);
});

let readSeq = 0;
const ev = (event: UserRunEvent): LoggedEvent => ({ readSeq: ++readSeq, source: { taskId: "t", runRound: 1, sourceSeq: readSeq }, event, at: readSeq });
const stage = (code: "run_started" | "tool_batch" | "tool_batch_done" | "reply_started") => ev({ kind: "stage", code });
const progress = (outputId: string, text: string) => ev({ kind: "body.commit", outputId, text, purpose: "progress" });

test("run-event adapter: the progress commit precedes the turn's tool_batch stage and notes come first", () => {
  const inputs = narrationFromRunEvents([
    stage("run_started"),
    stage("reply_started"),
    progress("turn-1", "我先搜一下。"),
    stage("tool_batch"), stage("tool_batch_done"),
    stage("reply_started"),
    progress("turn-2", "再读一下文件。"),
    stage("tool_batch"), stage("tool_batch_done"),
    stage("reply_started"),
    ev({ kind: "body.commit", outputId: "answer", text: "最终答案" }),
    ev({ kind: "terminal", code: "completed" }),
  ]);
  expect(inputs).toEqual([
    { kind: "note", text: "我先搜一下。" }, { kind: "tool" },
    { kind: "note", text: "再读一下文件。" }, { kind: "tool" },
    { kind: "lifecycle", code: "replying" },
  ]);
});

test("run-event adapter: a progress commit logged after the tool stage is still emitted before its tool", () => {
  const inputs = narrationFromRunEvents([
    stage("tool_batch"), progress("turn-1", "旧的。"), progress("turn-1", "新的。"), progress("host-progress:x", "宿主"), progress("blank", "  "),
    stage("tool_batch_done"),
    ev({ kind: "body.commit", outputId: "answer", text: "答案" }),
  ]);
  expect(inputs).toEqual([{ kind: "note", text: "新的。" }, { kind: "tool" }]);
  expect(narrationFromRunEvents([stage("reply_started")])).toEqual([]);
  expect(narrationFromRunEvents([stage("tool_batch"), stage("reply_started"), stage("tool_batch")]).filter(i => i.kind === "lifecycle")).toEqual([]);
  // With requireAnswerForReplying, intermediate reply_started without an active answer (or with only progress/reset) must not emit "replying".
  expect(narrationFromRunEvents([stage("tool_batch"), stage("tool_batch_done"), stage("reply_started")], { requireAnswerForReplying: true }).filter(i => i.kind === "lifecycle")).toEqual([]);
  expect(narrationFromRunEvents([
    stage("tool_batch"), stage("tool_batch_done"), stage("reply_started"),
    ev({ kind: "body.start", outputId: "o1" }),
    ev({ kind: "body.commit", outputId: "o1", text: "继续排查", purpose: "progress" }),
  ], { requireAnswerForReplying: true }).filter(i => i.kind === "lifecycle")).toEqual([]);
  expect(narrationFromRunEvents([
    stage("tool_batch"), stage("tool_batch_done"), stage("reply_started"),
    ev({ kind: "body.start", outputId: "o2" }),
    ev({ kind: "body.reset", outputId: "o2", reasonCode: "tool_turn" }),
  ], { requireAnswerForReplying: true }).filter(i => i.kind === "lifecycle")).toEqual([]);
  // Active answer streaming after reply_started does emit "replying".
  expect(narrationFromRunEvents([
    stage("tool_batch"), stage("tool_batch_done"), stage("reply_started"),
    ev({ kind: "body.start", outputId: "ans" }),
  ], { requireAnswerForReplying: true }).at(-1)).toEqual({ kind: "lifecycle", code: "replying" });
  const view = narrate(inputs);
  expect(view.headline).toBe("新的。");
  expect(view.toolSteps).toBe(1);
});

test("classifyTool covers grep/glob, knowledge/memory, A2A, and dws domains; trace falls back to tool.requested", () => {
  expect(classifyTool("grep", { pattern: "timeout" })).toEqual({ category: "search", subject: "timeout" });
  expect(classifyTool("glob", { pattern: "**/*.ts" })).toEqual({ category: "search", subject: "**/*.ts" });
  expect(classifyTool("knowloom_search", { query: "Holmes" })).toEqual({ category: "search", subject: "Holmes" });
  expect(classifyTool("memory_search", { query: "发布规范" })).toEqual({ category: "search", subject: "发布规范" });
  expect(classifyTool("a2a_call", { target: "holmes-bot" })).toEqual({ category: "tool", subject: "holmes-bot" });
  expect(classifyTool("a2a_call", {})).toEqual({ category: "tool", subject: "子 Agent" });
  expect(classifyTool("dws.doc.read", {})).toEqual({ category: "tool", subject: "钉钉文档" });
  expect(classifyTool("dws.calendar.list", {})).toEqual({ category: "tool", subject: "钉钉日程" });
  expect(classifyTool("dws.aitable.query", {})).toEqual({ category: "tool", subject: "钉钉表格" });
  const t = (kind: string, detail?: Record<string, unknown>): TraceStep => ({
    seq: 1, at: 1, origin: "runtime", kind, level: "info", title: kind,
    ...(detail ? { detail: detail as TraceStep["detail"] } : {}),
  });
  expect(narrationFromTrace([
    t("model.requested"),
    t("tool.requested", { tool_id: "grep", arguments: { pattern: "EPIPE" } }),
  ])).toEqual([
    { kind: "note", text: "" },
    { kind: "tool", name: "grep", args: { pattern: "EPIPE" } },
  ]);
});

test("human intent monologue keeps both finding and next-step intent, hides skill/tool plumbing, extracts plan milestones, and caps at 4 lines", () => {
  // Keeps BOTH finding + next-step sentences (unlike acceptNote which dropped earlier sentences).
  expect(acceptMonologue("失败签名已定位：onnx 精度分片 118 个子例全挂。接下来做跨分支对照，确认是否公共基线回归。"))
    .toBe("失败签名已定位：onnx 精度分片 118 个子例全挂。接下来做跨分支对照，确认是否公共基线回归。");
  // Rejects code fences, headings, host paths, raw skill/mcp plumbing names.
  expect(acceptMonologue("调用 skill.activate 加载一下")).toBeNull();
  expect(acceptMonologue("读取 /Users/alice/secret.env")).toBeNull();
  expect(acceptMonologue("## 标题\n正文")).toBeNull();

  const t = (kind: string, detail?: Record<string, unknown>): TraceStep => ({
    seq: 1, at: 1, origin: "runtime", kind, level: "info", title: kind,
    ...(detail ? { detail: detail as TraceStep["detail"] } : {}),
  });

  // Model thought stays sticky across silent skill/bash turns; plan notes become natural lines; tool-free final text is never emitted.
  const view = monologueFromTrace([
    t("task.admitted"),
    t("run.started"),
    t("model.requested"),
    t("model.text", { text: "先看下这笔 MR 的流水线状态。" }),
    t("model.tool.request.completed", { name: "control.submit_plan", arguments: { items: [{ id: "p1", title: "查流水线", status: "in_progress" }] } }),
    t("model.requested"),
    t("model.tool.request.completed", { name: "skill.activate", arguments: { skill_id: "a1:usage" } }),
    t("model.requested"),
    t("model.tool.request.completed", { name: "bash", arguments: { command: "a1 ci run list" } }),
    t("model.requested"),
    t("model.tool.request.completed", { name: "control.update_plan_item", arguments: { changes: [{ id: "p1", status: "completed", note: "确认只有 onnx 精度分片失败。" }] } }),
    t("model.requested"),
    t("model.text", { text: "这是最终答案草稿，不应进入独白。" }),
  ]);
  expect(view.lines).toEqual([
    "先看下这笔 MR 的流水线状态。",
    "确认只有 onnx 精度分片失败。",
  ]);
  expect(view.hasModelThoughts).toBe(true);
  expect(formatMonologueMarkdown(view.lines)).toBe(
    "> **思考与排查中**\n>\n> 先看下这笔 MR 的流水线状态。\n>\n> 确认只有 onnx 精度分片失败。",
  );

  // Silent-only tool runs without any model note or plan fall back to calm human opening, never tool names.
  const silent = monologueFromTrace([
    t("model.requested"),
    t("model.tool.request.completed", { name: "skill.search", arguments: { query: "a1" } }),
    t("model.requested"),
    t("model.tool.request.completed", { name: "bash", arguments: { command: "ls -la" } }),
  ]);
  expect(silent.lines).toEqual([MONOLOGUE_FALLBACK_ZH]);
  expect(silent.hasModelThoughts).toBe(false);

  // Silent KB query extracts natural-language question intent when nothing else has been spoken yet.
  const kbSilent = monologueFromTrace([
    t("model.requested"),
    t("model.tool.request.completed", { name: "mcp_knowloom_deadbeef", arguments: { question: "HOLMES_DAILY_BRANCH 在 CI 中代表什么含义？" } }),
  ]);
  expect(kbSilent.lines).toEqual(["先查一下：HOLMES_DAILY_BRANCH 在 CI 中代表什么含义？"]);

  // Run-event monologue rolls at 4 lines and appends natural closing thought on replying.
  const evView = monologueFromRunEvents([
    progress("p1", "想法1"),
    progress("p2", "想法2"),
    progress("p3", "想法3"),
    progress("p4", "想法4"),
    stage("tool_batch"),
  ], { replying: true });
  expect(evView.lines).toEqual(["想法2", "想法3", "想法4", MONOLOGUE_REPLYING_ZH]);
});
