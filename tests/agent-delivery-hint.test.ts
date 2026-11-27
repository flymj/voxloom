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

test("a routine task hint instructs the model not to repeat the routine prompt and allows NO_REPLY", () => {
  const hint = taskDeliveryHint({ provider: "routine", connectionScope: "routine:11111111-1111-4111-8111-111111111111", conversationId: "api:agent.a", messageId: "occ" } as never);
  expect(hint).toContain("source=routine");
  expect(hint).toContain("do not");
  expect(hint).toContain("scheduled task prompt");
  expect(hint).toContain("NO_REPLY");
});
