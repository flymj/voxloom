import { acceptNote, classifyTool, type NarrationInput, type ToolCategory } from "../presentation/run-narration.ts";
import { redactSensitiveText } from "../secrets/credential-store.ts";
import { secretRules } from "./memory-lifecycle.ts";

/**
 * C2: how a finished run was actually done, as the few short lines the fact extractor may turn into a reusable `procedure` fact.
 * Pure. Input is the shared presenter's normalized trace (`narrationFromTrace`); every line is either an accepted model note
 * (`acceptNote`) or the category sentence of a stretch of tool calls in past tense. No tool arguments beyond what the presenter already
 * surfaces (host name, file basename, search query), redacted. The presenter exports only the present-tense wording of a derived beat,
 * so the past-tense zh table below is this module's own; the folding rule mirrors `narrate` (a tool turn that came with an accepted note
 * is covered by that note; consecutive tools of one category merge).
 */
export const PROCEDURE_OUTLINE_MIN_TOOL_STEPS = 3;
export const PROCEDURE_OUTLINE_MAX_LINES = 12;
const LINE_CHARS = 80;

type Derived = { category: ToolCategory | "unnamed"; count: number; subject: string };

const PAST: Record<ToolCategory | "unnamed", (n: number, subject: string) => string> = {
  search: (n, s) => n === 1 && s !== "" ? `搜索了「${s}」` : `搜索了 ${n} 次`,
  web: (n, s) => n === 1 && s !== "" ? `查阅了网页 ${s}` : `查阅了 ${n} 个网页`,
  read_file: (n, s) => n === 1 && s !== "" ? `查看了文件 ${s}` : `查看了 ${n} 个文件`,
  edit_file: (n, s) => n === 1 && s !== "" ? `修改了文件 ${s}` : `修改了 ${n} 个文件`,
  command: n => n === 1 ? "执行了命令" : `执行了 ${n} 条命令`,
  tool_result: () => "读取了工具返回的内容",
  tool: (n, s) => n === 1 && s !== "" ? `使用了工具 ${s}` : `使用了 ${n} 次工具`,
  unnamed: n => `完成了 ${n} 步操作`,
};

/** A line that still looks like a credential after redaction is dropped whole (the lifecycle's own secret rules decide). */
const clip = (text: string): string => {
  const line = Array.from(redactSensitiveText(text, []).replace(/\s+/gu, " ").trim()).slice(0, LINE_CHARS).join("");
  return secretRules(line, line).length > 0 ? "" : line;
};

/** `null` when the run had fewer than PROCEDURE_OUTLINE_MIN_TOOL_STEPS tool steps (nothing worth describing); else 1..12 lines in order. */
export function buildProcedureOutline(inputs: readonly NarrationInput[]): string[] | null {
  const lines: Array<string | Derived> = [];
  let toolSteps = 0;
  let covered = false;
  for (const input of inputs) {
    if (input.kind === "note") {
      const text = acceptNote(input.text);
      covered = text !== null;
      if (text !== null && lines.at(-1) !== text) lines.push(text);
    } else if (input.kind === "lifecycle") {
      covered = false;
    } else {
      toolSteps += 1;
      if (covered) continue;
      const named = input.name !== undefined && input.name !== "";
      const { category, subject } = named ? classifyTool(input.name as string, input.args) : { category: "unnamed" as const, subject: "" };
      const last = lines.at(-1);
      if (typeof last === "object" && last.category === category) { last.count += 1; last.subject = subject; }
      else lines.push({ category, count: 1, subject });
    }
  }
  if (toolSteps < PROCEDURE_OUTLINE_MIN_TOOL_STEPS) return null;
  const out = lines.map(line => clip(typeof line === "string" ? line : PAST[line.category](line.count, line.subject))).filter(line => line !== "");
  return out.length === 0 ? null : out.slice(0, PROCEDURE_OUTLINE_MAX_LINES);
}
