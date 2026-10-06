import { describe, expect, test } from "bun:test";
import { chooseDeliveryMode } from "../src/accounts/personal-tools/run-events/mode.ts";
import { parseTaskCardVerdict } from "../src/accounts/personal-tools/run-events/e0-verdict.ts";
const verdict = parseTaskCardVerdict({ verifiedAt: 1, connectionId: "c", templateId: "t", createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: true, maxUpdateChars: 3000, minUpdateIntervalMs: 1000, notes: "" });
test("all conditions required for streaming", () => {
  expect(chooseDeliveryMode({ verdict, connectionTemplateConfigured: true, producerSupported: true })).toBe("streaming");
  expect(chooseDeliveryMode({ verdict: null, connectionTemplateConfigured: true, producerSupported: true })).toBe("legacy");
  expect(chooseDeliveryMode({ verdict, connectionTemplateConfigured: false, producerSupported: true })).toBe("legacy");
  expect(chooseDeliveryMode({ verdict, connectionTemplateConfigured: true, producerSupported: false })).toBe("legacy");
});
