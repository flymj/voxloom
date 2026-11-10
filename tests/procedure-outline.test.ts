import { expect, test } from "bun:test";

import { buildProcedureOutline, PROCEDURE_OUTLINE_MAX_LINES, PROCEDURE_OUTLINE_MIN_TOOL_STEPS } from "../src/knowledge/procedure-outline.ts";
import { narrationFromTrace, type NarrationInput } from "../src/presentation/run-narration.ts";
import type { TraceStep } from "../src/trace/run-trace.ts";

const tool = (name: string, args: Record<string, unknown> = {}): NarrationInput => ({ kind: "tool", name, args });
const note = (text: string): NarrationInput => ({ kind: "note", text });

test("below three tool steps there is no outline", () => {
  expect(PROCEDURE_OUTLINE_MIN_TOOL_STEPS).toBe(3);
  expect(buildProcedureOutline([tool("websearch", { query: "x" }), tool("bash")])).toBeNull();
  expect(buildProcedureOutline([note("先看看"), tool("websearch", { query: "x" }), tool("bash"), tool("read", { path: "/a/b.md" })])).not.toBeNull();
});

test("accepted notes become lines and cover their tools; uncovered tools become past-tense category lines that merge", () => {
  const lines = buildProcedureOutline([
    note("我先查一下发布流程。"), tool("websearch", { query: "发布流程" }),
    note(""), tool("bash"), tool("bash"), tool("read", { path: "/home/u/notes/plan.md" }),
    note("```x```"), tool("edit", { file_path: "/tmp/out.txt" }),
  ])!;
  expect(lines).toEqual(["我先查一下发布流程。", "执行了 2 条命令", "查看了文件 plan.md", "修改了文件 out.txt"]);
});

test("an unusable note (a path, a list) is dropped like the presenter does, and its tools fall back to category lines", () => {
  const lines = buildProcedureOutline([note("改了 /etc/passwd 里的东西"), tool("websearch", { query: "q1" }), tool("websearch", { query: "q2" }), tool("webfetch", { url: "https://example.com/p?token=abc" })])!;
  expect(lines).toEqual(["搜索了 2 次", "查阅了网页 example.com"]);
  expect(lines.join("")).not.toContain("token");
});

test("secrets in surfaced subjects are redacted; lines are short and at most twelve", () => {
  const many: NarrationInput[] = [];
  for (let i = 0; i < 20; i += 1) many.push(note(`第${i}步我做了点事。`), tool("bash"));
  const lines = buildProcedureOutline(many)!;
  expect(lines).toHaveLength(PROCEDURE_OUTLINE_MAX_LINES);
  const secret = buildProcedureOutline([tool("websearch", { query: "key sk-abcdefghijklmnopqrstuvwx1234" }), tool("bash"), tool("bash")])!;
  expect(secret.join("")).not.toContain("sk-abcdefghijklmnopqrstuvwx1234");
  for (const line of [...lines, ...secret]) expect(Array.from(line).length).toBeLessThanOrEqual(80);
});

test("fed from trace steps through narrationFromTrace", () => {
  const step = (seq: number, kind: string, detail?: Record<string, any>): TraceStep => ({ seq, at: seq, origin: "runtime", kind, level: "info", title: kind, ...(detail === undefined ? {} : { detail }) });
  const steps = [
    step(1, "model.requested"), step(2, "model.text", { text: "先搜索一下。" }), step(3, "model.tool.request.completed", { name: "WebSearch", arguments: { query: "报销流程" } }),
    step(4, "model.requested"), step(5, "model.tool.request.completed", { name: "bash", arguments: { command: "ls" } }),
    step(6, "model.requested"), step(7, "model.tool.request.completed", { name: "write", arguments: { path: "/x/report.md" } }),
    step(8, "model.requested"), step(9, "model.text", { text: "全部完成。" }),
  ];
  expect(buildProcedureOutline(narrationFromTrace(steps))).toEqual(["先搜索一下。", "执行了命令", "修改了文件 report.md"]);
});
