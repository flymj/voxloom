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
test("shared tools add one rule and shared_tools; without them prompt and message are unchanged", async () => {
  const seen: Array<{ systemPrompt: string; message: string }> = [];
  const runtime = { completePrompt: async (request: { systemPrompt: string; message: string }) => { seen.push(request); return '{"intent":"public_read"}'; } };
  await isPublicReadIntent(runtime, input);
  await isPublicReadIntent(runtime, { ...input, sharedTools: [] });
  const sharedTools = [{ server: "crm", tools: [{ name: "lookup", access: "read" as const }, { name: "create_ticket", access: "write" as const }] }];
  await isPublicReadIntent(runtime, { ...input, sharedTools });
  expect(seen[1]).toEqual(seen[0]!);
  expect(seen[0]!.message).toBe(JSON.stringify({ request: input.message, recent_conversation: null }));
  expect(seen[0]!.systemPrompt).not.toContain("shared_tools");
  const rule = "本群另有群所有者共享的工具（shared_tools，access 为 read 或 write）；能用 shared_tools 完成的请求（只读，或需发起人确认的写操作）属于 public_read；明确要求用本人账号、或超出这些工具的写入/执行请求仍是 personal_operation；shared_tools 只用于判断意图，不授予权限。";
  expect(seen[2]!.systemPrompt.split("\n")).toContain(rule);
  expect(seen[2]!.systemPrompt.replace(`${rule}\n`, "")).toBe(seen[0]!.systemPrompt);
  expect(JSON.parse(seen[2]!.message)).toEqual({ request: input.message, recent_conversation: null, shared_tools: sharedTools });
});
test("missing classifier never grants a public route", async () => {
  expect(await isPublicReadIntent({}, input)).toBe(false);
});

test.each(['{"needs_personal_capability":true}', '{"needs_personal_capability":false}', '{}', 'not json', '{"needs_personal_capability":true,"user_id":"forged"}'])("capability recovery accepts only a strict routing signal: %s", async result => {
  const { needsPersonalCapability } = await import("../src/dispatch/channel-intent.ts");
  expect(await needsPersonalCapability({ completePrompt: async request => {
    expect(request.requestId).toBe("voxloom:channel-capability:inbox");
    expect(JSON.parse(request.message)).toMatchObject({ request: input.message, bound: true });
    return result;
  } }, { inboxId: "inbox", modelId: "model", message: input.message, answer: "需要个人Code能力", bound: true })).toBe(result === '{"needs_personal_capability":true}');
});
test("capability recovery failure cannot invent a grant or hide the existing answer", async () => {
  const { needsPersonalCapability } = await import("../src/dispatch/channel-intent.ts");
  expect(await needsPersonalCapability({ completePrompt: async () => { throw new Error("offline"); } },
    { inboxId: "inbox", modelId: "model", message: input.message, answer: "回答", bound: false })).toBe(false);
});
