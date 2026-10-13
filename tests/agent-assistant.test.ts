import { expect, test } from "bun:test";
import {
  ASSISTANT_PARSE_FAILURE_REPLY, ASSISTANT_SYSTEM_PROMPT, buildAssistantMessage, extractJsonObject,
  interpretAssistantOutput, redactAgentForAssistant, type AssistantContext,
} from "../src/admin/agent-assistant.ts";
import { FORBIDDEN_AGENT_FIELDS } from "../src/admin/agent-change.ts";
import { agentCreateObjectSchema, type AgentDefinition } from "../src/domain.ts";

const DIGEST = "a".repeat(64);

function context(overrides: Partial<AgentDefinition> = {}, rest: Partial<AssistantContext> = {}): AssistantContext {
  const agent: AgentDefinition = {
    ...agentCreateObjectSchema.parse({ displayName: "Helper", modelId: "m:a", instructions: "v1", thinkingEffort: "medium" }),
    a2aCardUrl: "https://secret.example/card?token=SECRET-CARD", a2aAuth: "bearer",
    agentId: "11111111-1111-4111-8111-111111111111", enabled: true, revision: 3, ...overrides,
  };
  return {
    agent,
    models: [{ id: "m:a", label: "A" }, { id: "m:b", label: "B" }],
    knowledgeBases: [{ ref: "kb1", name: "KB One", label: "self", docs: 3, queryable: true }],
    skills: [{ name: "writer", digest: DIGEST, description: "writes" }],
    ...rest,
  };
}
const answer = (value: unknown) => JSON.stringify(value);

test("system prompt carries the schema summary, forbidden fields and the no-apply rule", () => {
  for (const field of FORBIDDEN_AGENT_FIELDS) expect(ASSISTANT_SYSTEM_PROMPT).toContain(field);
  for (const needle of ["64000", "最多 16 个", "u:<sourceId>/<kbId>", "digest", "availableModels", "只输出一个 JSON 对象", "明确勾选确认", "不要声称"]) {
    expect(ASSISTANT_SYSTEM_PROMPT).toContain(needle);
  }
});

test("context message is credential-free and echoes only whitelisted configuration", () => {
  const message = buildAssistantMessage(context(), [{ role: "user", text: "hi" }], "make it shorter");
  expect(message).not.toContain("SECRET-CARD");
  expect(message).not.toContain("a2aCardUrl");
  expect(message).not.toContain("a2aAuth");
  const parsed = JSON.parse(message);
  expect(parsed.context.currentDefinition).toMatchObject({ displayName: "Helper", modelId: "m:a", revision: 3, kind: "local" });
  expect(parsed.context.availableModels).toEqual([{ id: "m:a", label: "A" }, { id: "m:b", label: "B" }]);
  expect(parsed.context.visibleKnowledgeBases[0]).toMatchObject({ ref: "kb1", name: "KB One" });
  expect(parsed.context.installedSkills[0]).toMatchObject({ name: "writer", digest: DIGEST });
  expect(parsed.message).toBe("make it shorter");
});

test("long instructions are echoed as head and tail and flagged", () => {
  const long = `${"H".repeat(10_000)}${"m".repeat(20_000)}${"T".repeat(4_000)}`;
  const { definition, instructionsTruncated } = redactAgentForAssistant(context({ instructions: long }).agent);
  expect(instructionsTruncated).toBe(true);
  expect(String(definition.instructions).length).toBeLessThan(15_000);
  expect(String(definition.instructions).startsWith("H")).toBe(true);
  expect(String(definition.instructions).endsWith("T")).toBe(true);
  const short = redactAgentForAssistant(context({ instructions: "x".repeat(16_000) }).agent);
  expect(short.instructionsTruncated).toBe(false);
});

test("extractJsonObject tolerates fences, prose and braces inside strings", () => {
  expect(extractJsonObject('```json\n{"reply":"a } b"}\n```')).toEqual({ reply: "a } b" });
  expect(extractJsonObject('好的 {"reply":"x","patch":{"a":{"b":1}}} 完')).toEqual({ reply: "x", patch: { a: { b: 1 } } });
  expect(extractJsonObject("no json")).toBeUndefined();
  expect(extractJsonObject("{broken")).toBeUndefined();
});

test("reply only (clarifying question) yields no proposal", () => {
  expect(interpretAssistantOutput(answer({ reply: "你想改哪里？" }), context())).toEqual({ reply: "你想改哪里？" });
});

test("fenced answer with a direct change becomes a proposal", () => {
  const out = interpretAssistantOutput(`\`\`\`json\n${answer({ reply: "已拟好", patch: { displayName: "Newer" }, rationale: "更清晰" })}\n\`\`\``, context());
  expect(out.reply).toBe("已拟好");
  expect(out.proposal).toMatchObject({
    patch: { displayName: "Newer" }, rationale: "更清晰", skipped: [], confirmKeys: [],
    items: [{ key: "displayName", tier: "direct", before: "Helper", after: "Newer" }],
  });
});

test("invalid JSON and wrong shape fall back to the fixed reply", () => {
  for (const raw of ["not json", "", answer({ nope: 1 }), answer({ reply: "" }), answer({ reply: 5 })]) {
    expect(interpretAssistantOutput(raw, context())).toEqual({ reply: ASSISTANT_PARSE_FAILURE_REPLY });
  }
});

test("forbidden and unknown fields are skipped, allowed ones kept", () => {
  const out = interpretAssistantOutput(answer({
    reply: "ok", patch: { kind: "a2a", enabled: false, a2aAuth: "none", bogus: 1, instructions: "v2" },
  }), context());
  expect(out.proposal?.patch).toEqual({ instructions: "v2" });
  expect(out.proposal?.skipped).toEqual(["kind", "enabled", "a2aAuth", "bogus"]);
});

test("only skipped fields: no proposal, reply names them", () => {
  const out = interpretAssistantOutput(answer({ reply: "ok", patch: { enabled: false } }), context());
  expect(out.proposal).toBeUndefined();
  expect(out.reply).toContain("enabled");
  expect(out.reply).toContain("编辑器");
});

test("fields equal to the current value are dropped; an empty patch is no proposal", () => {
  const same = interpretAssistantOutput(answer({ reply: "ok", patch: { displayName: "Helper", thinkingEffort: "medium" } }), context());
  expect(same).toEqual({ reply: "ok" });
  const mixed = interpretAssistantOutput(answer({ reply: "ok", patch: { displayName: "Helper", instructions: "v2" } }), context());
  expect(mixed.proposal?.patch).toEqual({ instructions: "v2" });
});

test("invalid values drop the whole proposal and name the fields", () => {
  const out = interpretAssistantOutput(answer({
    reply: "ok", patch: { displayName: "", thinkingEffort: "turbo", instructions: "fine" },
  }), context());
  expect(out.proposal).toBeUndefined();
  expect(out.reply).toContain("displayName");
  expect(out.reply).toContain("thinkingEffort");
  expect(out.reply).not.toContain("instructions）");
});

test("model, skill and knowledge base values must come from the offered lists", () => {
  const bad = (patch: Record<string, unknown>) => interpretAssistantOutput(answer({ reply: "ok", patch }), context());
  expect(bad({ modelId: "m:zzz" }).proposal).toBeUndefined();
  expect(bad({ modelId: "m:zzz" }).reply).toContain("modelId");
  expect(bad({ skills: [{ name: "writer", digest: "b".repeat(64) }] }).reply).toContain("skills");
  expect(bad({ knowloomKbs: ["ghost"] }).reply).toContain("knowloomKbs");
  expect(bad({ modelId: "m:b" }).proposal?.confirmKeys).toEqual(["modelId"]);
});

test("unreadable knowledge list leaves refs to the write-time checks", () => {
  const out = interpretAssistantOutput(answer({ reply: "ok", patch: { knowloomKbs: ["ghost"] } }), context({}, { knowledgeBases: null }));
  expect(out.proposal?.confirmKeys).toEqual(["knowloomKbs+:ghost"]);
});

test("adding a knowledge base is classified as confirm with its key", () => {
  const out = interpretAssistantOutput(answer({ reply: "加上 KB One", patch: { knowloomKbs: ["kb1"] } }), context());
  expect(out.proposal?.confirmKeys).toEqual(["knowloomKbs+:kb1"]);
  expect(out.proposal?.items).toEqual([expect.objectContaining({ key: "knowloomKbs+:kb1", tier: "confirm" })]);
});

test("partial limits merge onto current limits and classify per item", () => {
  const out = interpretAssistantOutput(answer({ reply: "ok", patch: { limits: { maxTaskRuntimeSeconds: 600 } } }),
    context({ limits: { ...context().agent.limits, maxConcurrentTasks: 4 } }));
  expect(out.proposal?.patch.limits).toMatchObject({ maxConcurrentTasks: 4, maxTaskRuntimeSeconds: 600 });
  expect(out.proposal?.items.map(item => item.key)).toEqual(["limits.maxTaskRuntimeSeconds"]);
});

test("a rewrite of truncated instructions is never proposed", () => {
  const long = "x".repeat(20_000);
  const out = interpretAssistantOutput(answer({ reply: "ok", patch: { instructions: "short", displayName: "N" } }), context({ instructions: long }));
  expect(out.proposal?.patch).toEqual({ displayName: "N" });
  expect(out.proposal?.skipped).toEqual(["instructions"]);
});

test("context lists the MCP servers of the editing scope without credentials, and the prompt lets the assistant suggest mounting", () => {
  const message = buildAssistantMessage(context({}, { mcpServers: [
    { serverId: "quotes", label: "Quotes", readOnly: false, credentialConfigured: true },
    { serverId: "notes", label: "Notes", readOnly: true, credentialConfigured: false },
  ] }), [], "mount quotes");
  const parsed = JSON.parse(message);
  expect(parsed.context.availableMcpServers).toEqual([
    { id: "quotes", label: "Quotes", readOnly: false, credentialConfigured: true },
    { id: "notes", label: "Notes", readOnly: true, credentialConfigured: false },
  ]);
  expect(JSON.parse(buildAssistantMessage(context(), [], "x")).context.availableMcpServers).toEqual([]);
  for (const needle of ["context.availableMcpServers", "新增挂载需用户确认", "credentialConfigured"]) expect(ASSISTANT_SYSTEM_PROMPT).toContain(needle);
});
