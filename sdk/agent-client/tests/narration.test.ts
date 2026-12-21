import { describe, expect, test } from "bun:test";
import { acceptMonologueLine, acceptPlanThought, monologueFromActivityItems, rollingMonologue, sanitizeWireMonologue, selectA2aMonologueStages } from "../src/index.ts";
import { NARRATION_CASES } from "./narration-cases.ts";

describe("progress prose filter", () => {
  for (const row of NARRATION_CASES) {
    test(row.name, () => expect(acceptMonologueLine(row.input)).toBe(row.expected));
  }

  test("a host's redaction runs before the line is returned", () => {
    const redact = (text: string) => text.replace(/Bearer \S+/u, "Bearer [REDACTED]");
    expect(acceptMonologueLine("我带着 Bearer abcdefghijklmnop0123456789 试一下。", { redact })).toBe("我带着 Bearer [REDACTED] 试一下。");
    expect(acceptPlanThought("用 Bearer abcdefghijklmnop0123456789 复现", { redact })).toBe("用 Bearer [REDACTED] 复现");
    expect(acceptPlanThought("用 Bearer abcdefghijklmnop0123456789 复现")).toBeNull();
  });

  test("a long plan title is clipped, plumbing is not shown", () => {
    expect(Array.from(acceptPlanThought("查".repeat(300))!)).toHaveLength(140);
    expect(acceptPlanThought("## 标题")).toBeNull();
    expect(acceptPlanThought("| a | b |")).toBeNull();
    expect(acceptPlanThought(42)).toBeNull();
  });

  test("the rolling window keeps the newest four distinct accepted lines", () => {
    expect(rollingMonologue(["一。", "二。", "二。", "```x```", "三。", "四。", "五。"])).toEqual(["二。", "三。", "四。", "五。"]);
  });

  test("wire lines are bounded and secrets dropped", () => {
    expect(sanitizeWireMonologue(["  先核对最近记录。\n", "sk-secret-1234567890abcdef", 7, "准备整理。"])).toEqual(["先核对最近记录。", "准备整理。"]);
    expect(Array.from(sanitizeWireMonologue(["长".repeat(500)])![0]!)).toHaveLength(200);
    expect(sanitizeWireMonologue(["   "])).toBeUndefined();
    expect(sanitizeWireMonologue("not an array")).toBeUndefined();
  });

  test("activity gives plan titles and notes, never tools; reasoning only on request", () => {
    const items = [
      { kind: "thinking", text: "先想想。" },
      { kind: "tool", phase: "called", name: "bash", input: JSON.stringify({ command: "ls -la" }) },
      { kind: "tool", phase: "called", name: "control.submit_plan", input: JSON.stringify({ items: [{ id: "p1", title: "排查握手报错", status: "in_progress" }, { id: "p2", title: "核对权限", status: "pending" }] }) },
      { kind: "tool", phase: "called", name: "control.update_plan_item", input: JSON.stringify({ changes: [{ id: "p1", status: "completed", note: "确认是定时任务改了权限。" }, { id: "p2", status: "in_progress" }] }) },
    ];
    expect(monologueFromActivityItems(items)).toEqual(["先着手：排查握手报错", "确认是定时任务改了权限。", "接着核查：核对权限"]);
    expect(monologueFromActivityItems(items, 4, { includeThinking: true })[0]).toBe("先想想。");
  });

  test("generic stage markers hide once something concrete was said", () => {
    expect(selectA2aMonologueStages([{ text: "Started" }, { text: "已定位触发条件。" }, { text: "Running tools" }])).toEqual([{ text: "已定位触发条件。" }]);
    expect(selectA2aMonologueStages([{ text: "Started" }, { text: "Running tools" }])).toHaveLength(2);
  });
});
