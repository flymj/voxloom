import { expect, test } from "bun:test";
import { taskDeliveryHint } from "../src/accounts/personal-tools/agent-run.ts";

test("a channel task hint promises the complete answer in the conversation instead of a file", () => {
  const hint = taskDeliveryHint({ provider: "dingtalk", connectionScope: "scope", conversationId: "room", messageId: "message" } as never);
  expect(hint).toContain("key answer");
  expect(hint).toContain("about 1,000 characters");
  expect(hint).toContain("directly openable page or artifact");
  expect(hint).toContain("never replaced by a downloadable attachment");
  expect(hint).not.toContain("Markdown file attachment");
});
