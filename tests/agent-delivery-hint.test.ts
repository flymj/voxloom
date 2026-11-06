import { expect, test } from "bun:test";
import { taskDeliveryHint } from "../src/accounts/personal-tools/agent-run.ts";

test("a channel task hint promises the complete answer in the conversation instead of a file", () => {
  const hint = taskDeliveryHint({ provider: "dingtalk", connectionScope: "scope", conversationId: "room", messageId: "message" } as never);
  expect(hint).toContain("complete final answer");
  expect(hint).toContain("never replaced by a downloadable attachment");
  expect(hint).toContain("continues in plain messages");
  expect(hint).not.toContain("Markdown file attachment");
});
