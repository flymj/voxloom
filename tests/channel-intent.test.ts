import { expect, test } from "bun:test";
import { classifyChannelIntent } from "../src/dispatch/channel-intent.ts";

const input = { inboxId: "inbox", modelId: "model", message: "解释这段代码", context: null };
test.each(['{"intent":"public_read"}', '{"intent":"personal_operation"}', '{}', 'not json', '{"intent":"public_read","permission":"write"}'])("intent response is strictly parsed: %s", async response => {
  expect(await classifyChannelIntent({ completePrompt: async () => response }, input)).toBe(response === '{"intent":"public_read"}' ? "public_read" : "personal_operation");
});
test("intent classification is completion-only and includes follow-up context", async () => {
  await classifyChannelIntent({ completePrompt: async request => {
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
  await classifyChannelIntent(runtime, input);
  await classifyChannelIntent(runtime, { ...input, sharedTools: [] });
  const sharedTools = [{ server: "crm", tools: [{ name: "lookup", access: "read" as const }, { name: "create_ticket", access: "write" as const }] }];
  await classifyChannelIntent(runtime, { ...input, sharedTools });
  expect(seen[1]).toEqual(seen[0]!);
  expect(seen[0]!.message).toBe(JSON.stringify({ request: input.message, recent_conversation: null }));
  expect(seen[0]!.systemPrompt).not.toContain("shared_tools");
  const rule = "本群另有群所有者配置的共享工具（shared_tools，access 为 read 或 write，配置不代表当前可用）；能用 shared_tools 完成的请求（只读，或需发起人确认的写操作）属于 shared_operation；明确要求用本人账号、或超出这些工具的写入/执行请求仍是 personal_operation；shared_tools 只用于判断意图，不授予权限。";
  expect(seen[2]!.systemPrompt.split("\n")).toContain(rule);
  expect(seen[2]!.systemPrompt.replace(`${rule}\n`, "")).toBe(seen[0]!.systemPrompt);
  expect(JSON.parse(seen[2]!.message)).toEqual({ request: input.message, recent_conversation: null, shared_tools: sharedTools });
});
test("missing classifier falls back to personal_operation", async () => {
  expect(await classifyChannelIntent({}, input)).toBe("personal_operation");
});

test("shared operation is accepted only when the host supplies shared tools", async () => {
  const runtime = { completePrompt: async () => '{"intent":"shared_operation"}' };
  expect(await classifyChannelIntent(runtime, input)).toBe("personal_operation");
  expect(await classifyChannelIntent(runtime, { ...input, sharedTools: [{ server: "crm", tools: [{ name: "submit", access: "write" }] }] })).toBe("shared_operation");
});
test("shared skill catalog informs routing without granting execution", async () => {
  await classifyChannelIntent({ completePrompt: async request => {
    expect(JSON.parse(request.message).shared_skills).toEqual(["code-review"]);
    expect(request.systemPrompt).toContain("技能本身不授予个人凭据或执行权限");
    return '{"intent":"public_read"}';
  } }, { ...input, sharedSkills: ["code-review"] });
});
