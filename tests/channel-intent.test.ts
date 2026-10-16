import { expect, test } from "bun:test";
import { classifyChannelIntent, isPublicReadIntent } from "../src/dispatch/channel-intent.ts";

const input = { inboxId: "inbox", modelId: "model", message: "解释这段代码", context: null };
const aoneCiSharedTools = [{
  server: "aone-ci",
  tools: [
    "downloadArtifact", "getArtifact", "getJobRun", "getJobRuns", "getJobRunSummary",
    "getPipeline", "getPipelineRun", "getPipelineRunYaml", "getPipelines",
    "getProjectIdByName", "getVariables", "listArtifacts", "listPipelineRuns", "yamlLint",
  ].map(name => ({ name, access: "read" as const })),
}];
const crLinkRule = "消息链接指向MR/CR时按所求数据判断而不是按链接形态：所求数据在 shared_tools 覆盖域内（如CI流水运行、失败用例、构建产物）的请求属于 shared_operation；仅需要读取MR/CR评审页本体（评审意见正文、diff、质量标签页）的请求仍属于 personal_operation。";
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
test("shared tools add the shared rules and shared_tools; without them prompt and message are unchanged", async () => {
  const seen: Array<{ systemPrompt: string; message: string }> = [];
  const runtime = { completePrompt: async (request: { systemPrompt: string; message: string }) => { seen.push(request); return '{"intent":"public_read"}'; } };
  await isPublicReadIntent(runtime, input);
  await isPublicReadIntent(runtime, { ...input, sharedTools: [] });
  const sharedTools = [{ server: "crm", tools: [{ name: "lookup", access: "read" as const }, { name: "create_ticket", access: "write" as const }] }];
  await isPublicReadIntent(runtime, { ...input, sharedTools });
  expect(seen[1]).toEqual(seen[0]!);
  expect(seen[0]!.message).toBe(JSON.stringify({ request: input.message, recent_conversation: null }));
  expect(seen[0]!.systemPrompt).not.toContain("shared_tools");
  const rule = "本群另有群所有者配置的共享工具（shared_tools，access 为 read 或 write，配置不代表当前可用）；能用 shared_tools 完成的请求（只读，或需发起人确认的写操作）属于 shared_operation；明确要求用本人账号、或超出这些工具的写入/执行请求仍是 personal_operation；shared_tools 只用于判断意图，不授予权限。";
  expect(seen[2]!.systemPrompt.split("\n")).toContain(rule);
  expect(seen[2]!.systemPrompt.split("\n")).toContain(crLinkRule);
  expect(seen[2]!.systemPrompt.replace(`${rule}\n${crLinkRule}\n`, "")).toBe(seen[0]!.systemPrompt);
  expect(JSON.parse(seen[2]!.message)).toEqual({ request: input.message, recent_conversation: null, shared_tools: sharedTools });
});
test("missing classifier never grants a public route", async () => {
  expect(await isPublicReadIntent({}, input)).toBe(false);
});

test("shared operation is accepted only when the host supplies shared tools", async () => {
  const runtime = { completePrompt: async () => '{"intent":"shared_operation"}' };
  expect(await isPublicReadIntent(runtime, input)).toBe(false);
  expect(await isPublicReadIntent(runtime, { ...input, sharedTools: [{ server: "crm", tools: [{ name: "submit", access: "write" }] }] })).toBe(true);
});
test("shared skill catalog informs routing without granting execution", async () => {
  await isPublicReadIntent({ completePrompt: async request => {
    expect(JSON.parse(request.message).shared_skills).toEqual(["code-review"]);
    expect(request.systemPrompt).toContain("技能本身不授予个人凭据或执行权限");
    return '{"intent":"public_read"}';
  } }, { ...input, sharedSkills: ["code-review"] });
});

test("shared prompt classifies MR/CR links by requested data, not link form", async () => {
  let systemPrompt = "";
  const intent = await classifyChannelIntent({ completePrompt: async request => { systemPrompt = request.systemPrompt; return '{"intent":"shared_operation"}'; } }, {
    ...input,
    message: "https://code.alibaba-inc.com/xxx/yyy/codereview/12345 帮我看看这个 MR 对应流水线里哪些用例失败了",
    sharedTools: aoneCiSharedTools,
  });
  expect(intent).toBe("shared_operation");
  expect(systemPrompt.split("\n")).toContain(crLinkRule);
});

test("MR/CR review-page and private-data requests stay personal with shared tools", async () => {
  for (const message of [
    "用我的账号读这个 CR 评审页的质量标签 https://code.alibaba-inc.com/xxx/yyy/codereview/12345",
    "查我的待办",
    "这个 CR 的评审意见有哪些 https://code.alibaba-inc.com/xxx/yyy/codereview/12345",
  ]) {
    let systemPrompt = "";
    const intent = await classifyChannelIntent({ completePrompt: async request => { systemPrompt = request.systemPrompt; return '{"intent":"personal_operation"}'; } }, { ...input, message, sharedTools: aoneCiSharedTools });
    expect(intent).toBe("personal_operation");
    expect(systemPrompt).toContain("登录或读取用户的私人账号数据");
    expect(systemPrompt).toMatch(/通过个人插件读取外部平台的MR\/CR[^。]*属于 personal_operation/);
  }
});
