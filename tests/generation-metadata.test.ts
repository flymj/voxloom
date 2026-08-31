import { expect, test } from "bun:test";

import { formatGenerationMetadata } from "../src/presentation/generation-metadata.ts";

test("formats the actual model, elapsed time, Unicode character speed, and local completion time", () => {
  expect(formatGenerationMetadata({
    modelId: "  gpt-5.4  ",
    startedAt: Date.parse("2026-08-31T07:41:51.700Z"),
    completedAt: Date.parse("2026-08-31T07:42:00.000Z"),
    content: "字".repeat(1_029),
    timeZone: "Asia/Shanghai",
  })).toBe("gpt-5.4 · 8.3 秒 · 124 字/秒 · 生成于 15:42");
});

test("counts Unicode code points instead of UTF-16 units", () => {
  expect(formatGenerationMetadata({
    modelId: "model-x",
    startedAt: Date.parse("2026-08-31T07:41:58.000Z"),
    completedAt: Date.parse("2026-08-31T07:42:00.000Z"),
    content: "你好🙂a",
    timeZone: "Asia/Shanghai",
  })).toBe("model-x · 2.0 秒 · 2 字/秒 · 生成于 15:42");
});

test("handles a non-positive duration without reporting infinite throughput", () => {
  expect(formatGenerationMetadata({
    modelId: "model-x",
    startedAt: 1_000,
    completedAt: 1_000,
    content: "完成",
    timeZone: "UTC",
  })).toBe("model-x · <0.1 秒 · 0 字/秒 · 生成于 00:00");
});
