import { describe, expect, test } from "bun:test";
import { isMergeable, STAGE_CODES, STAGE_TEXT, TERMINAL_CODES, type UserRunEvent } from "../src/accounts/personal-tools/run-events/model.ts";
test("only deltas and stages merge", () => {
  const ev: UserRunEvent[] = [
    { kind: "body.delta", outputId: "o", delta: "x" }, { kind: "stage", code: "tool_batch" },
    { kind: "body.reset", outputId: "o", reasonCode: "tool_turn" }, { kind: "body.commit", outputId: "o", text: "t" },
    { kind: "question", text: "q" }, { kind: "terminal", code: "completed" }, { kind: "status", code: "running" },
    { kind: "body.start", outputId: "o" },
  ];
  expect(ev.map(isMergeable)).toEqual([true, true, false, false, false, false, false, false]);
});
test("every stage code has fixed copy", () => {
  for (const c of STAGE_CODES) {
    expect(STAGE_TEXT[c].length).toBeGreaterThan(0);
    expect(STAGE_TEXT[c]).not.toContain("正在核对");
  }
});
test("terminal codes include stream_lost and partial", () => {
  expect(TERMINAL_CODES).toContain("stream_lost");
  expect(TERMINAL_CODES).toContain("partial");
});
