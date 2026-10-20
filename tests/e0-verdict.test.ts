import { describe, expect, test } from "bun:test";
import { parseTaskCardVerdict, taskCardPolicy } from "../src/accounts/personal-tools/run-events/e0-verdict.ts";
const good = { verifiedAt: 1, connectionId: "c", templateId: "t", createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: false, maxUpdateChars: 3000, minUpdateIntervalMs: 500, notes: "" };
test("policy requires template and all three reliability verdicts", () => {
  expect(taskCardPolicy(parseTaskCardVerdict(good))).toEqual({ streamingEnabled: true, structuredProgress: false, isolatesStaleUpdates: false, maxUpdateChars: 3000, minUpdateIntervalMs: 1000 });
  expect(taskCardPolicy(parseTaskCardVerdict({ ...good, templateId: null })).streamingEnabled).toBe(false);
  expect(taskCardPolicy(parseTaskCardVerdict({ ...good, createIdempotent: false })).streamingEnabled).toBe(false);
});
test("parse rejects missing fields", () => {
  const { notes: _n, ...rest } = good;
  expect(() => parseTaskCardVerdict(rest)).toThrow("verdict_missing_notes");
});

test("policy disables streaming and stale isolation for a different connection or template", () => {
  const verdict = parseTaskCardVerdict({ ...good, isolatesStaleUpdates: true });
  expect(taskCardPolicy(verdict, { connectionId: "other", templateId: "t" })).toMatchObject({ streamingEnabled: false, isolatesStaleUpdates: false });
  expect(taskCardPolicy(verdict, { connectionId: "c", templateId: "other" })).toMatchObject({ streamingEnabled: false, isolatesStaleUpdates: false });
  expect(taskCardPolicy(verdict, { connectionId: "c", templateId: null })).toMatchObject({ streamingEnabled: false, isolatesStaleUpdates: false });
  expect(taskCardPolicy(verdict, { connectionId: "c", templateId: "t" })).toMatchObject({ streamingEnabled: true, structuredProgress: false, isolatesStaleUpdates: true });
});
