import { expect, test } from "bun:test";
import { taskDeliveryHint } from "../src/accounts/personal-tools/agent-run.ts";

test("a channel task hint tells the Agent about the 16K summary plus Markdown file rule", () => {
  const hint = taskDeliveryHint({ provider: "dingtalk", connectionScope: "scope", conversationId: "room", messageId: "message" } as never);
  expect(hint).toContain(String(16 * 1024));
  expect(hint).toContain("Markdown file attachment");
  expect(hint).toContain("summary");
});
