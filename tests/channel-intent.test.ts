import { expect, test } from "bun:test";
import { isPublicReadIntent } from "../src/dispatch/channel-intent.ts";

const input = { inboxId: "inbox", modelId: "model", message: "解释这段代码", context: null };
test.each(['{"intent":"public_read"}', '{"intent":"personal_operation"}', '{}', 'not json', '{"intent":"public_read","permission":"write"}'])("intent response is strictly parsed: %s", async response => {
  expect(await isPublicReadIntent({ completePrompt: async () => response }, input)).toBe(response === '{"intent":"public_read"}');
});
test("intent classification is completion-only and includes follow-up context", async () => {
  await isPublicReadIntent({ completePrompt: async request => {
    expect(request).toMatchObject({ requestId: "voxloom:channel-intent:inbox", modelId: "model" });
    expect(request).not.toHaveProperty("tools");
    expect(JSON.parse(request.message)).toEqual({ request: input.message, recent_conversation: "历史" });
    expect(request.systemPrompt).toContain("会话模式、是否注册或绑定均不能决定意图");
    return '{"intent":"public_read"}';
  } }, { ...input, context: "历史" });
});
test("missing classifier never grants a public route", async () => {
  expect(await isPublicReadIntent({}, input)).toBe(false);
});
