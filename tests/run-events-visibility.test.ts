import { describe, expect, test } from "bun:test";
import { eventAudience, recheckAllows, type VisibilityFacts } from "../src/accounts/personal-tools/run-events/visibility.ts";
const priv: VisibilityFacts = { conversationKind: "direct", tainted: false, epoch: 1, approvalActive: true, recipientAddressable: true };
const grp: VisibilityFacts = { ...priv, conversationKind: "group" };
test("group never receives candidate body or deltas", () => {
  expect(eventAudience({ kind: "body.delta", outputId: "o", delta: "x" }, grp)).toBeNull();
  expect(eventAudience({ kind: "body.commit", outputId: "o", text: "x" }, grp)).toBeNull();
  expect(eventAudience({ kind: "stage", code: "tool_batch" }, grp)).toBe("conversation");
});
test("question follows D7 exception and closes on taint", () => {
  expect(eventAudience({ kind: "question", text: "q" }, grp)).toBe("conversation");
  expect(eventAudience({ kind: "question", text: "q" }, { ...grp, tainted: true })).toBeNull();
  expect(eventAudience({ kind: "question", text: "q" }, priv)).toBe("initiator");
});
test("recheck fails closed on epoch change or new taint or revoked approval", () => {
  expect(recheckAllows(priv, priv)).toBe(true);
  expect(recheckAllows(priv, { ...priv, epoch: 2 })).toBe(false);
  expect(recheckAllows({ ...priv, tainted: false }, { ...priv, tainted: true })).toBe(false);
  expect(recheckAllows(priv, { ...priv, approvalActive: false })).toBe(false);
  expect(recheckAllows({ ...priv, tainted: true }, { ...priv, tainted: true })).toBe(true);
});
