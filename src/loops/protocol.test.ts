import { describe, expect, test } from "bun:test";
import { CHECKPOINT_BUDGET, loopArgsSchemas } from "./protocol.ts";

const wait = loopArgsSchemas.wait;
const ok = { delay_seconds: 60, checkpoint: "c", summary: "s" };
describe("loop wait arguments", () => {
  test("accept the old shape and the structured one", () => {
    expect(wait.safeParse(ok).success).toBe(true);
    expect(wait.safeParse({ ...ok, done: ["a"], remaining: ["b"], artifacts: ["http://x"], unconfirmed: ["c"] }).success).toBe(true);
  });
  test("reject oversized or malformed structure", () => {
    expect(wait.safeParse({ ...ok, done: Array.from({ length: 33 }, () => "x") }).success).toBe(false);
    expect(wait.safeParse({ ...ok, done: ["x".repeat(1025)] }).success).toBe(false);
    expect(wait.safeParse({ ...ok, done: [""] }).success).toBe(false);
    expect(wait.safeParse({ ...ok, unknown_field: [] }).success).toBe(false);
    expect(wait.safeParse({ ...ok, done: "a" }).success).toBe(false);
  });
  test("the free text and every item share one budget", () => {
    const filler = Array.from({ length: 4 }, () => "y".repeat(1024));
    expect(wait.safeParse({ ...ok, checkpoint: "x".repeat(CHECKPOINT_BUDGET - 4096), done: filler }).success).toBe(true);
    expect(wait.safeParse({ ...ok, checkpoint: "x".repeat(CHECKPOINT_BUDGET - 4095), done: filler }).success).toBe(false);
  });
});
