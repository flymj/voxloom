import { expect, test } from "bun:test";
import { taskDeliveryHint } from "../src/accounts/personal-tools/agent-run.ts";

test("a channel task hint promises the complete answer in the card instead of a file", () => {
  const hint = taskDeliveryHint({ provider: "dingtalk", connectionScope: "scope", conversationId: "room", messageId: "message" } as never);
  expect(hint).toContain("complete final answer");
  expect(hint).toContain("never replaced by a summary or an attachment file");
  expect(hint).not.toContain("Markdown file attachment");
});
