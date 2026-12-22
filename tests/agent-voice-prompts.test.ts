/**
 * One voice and one language rule in what the model sees, per source (design agent-voice-and-steps, V1). A Runtime run
 * is the Runtime's system prompt plus VoxLoom's instructions and awareness block; the completion lanes have only VoxLoom's.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentRun } from "@aerie/agent-core";
import { aerieSystemInstructions, DEFAULT_RESPONSE_LANGUAGE_INSTRUCTION } from "../node_modules/@aerie/agent-core/src/agent-run/governed-assembly.ts";
import { buildPersonalAgentRun } from "../src/accounts/personal-tools/agent-run.ts";
import type { PersonalRequestSource } from "../src/accounts/personal-tools/model.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { answerLaneAwareness, commonAgentAwareness, HOST_LANGUAGE_RULE, RUNTIME_LANGUAGE_RIDER } from "../src/runtime/agent-awareness.ts";
import { Registry } from "../src/storage/registry.ts";

const OWNER = "11111111-1111-4111-8111-111111111111";
const VOICE = agentRun.AGENT_VOICE_INSTRUCTIONS;
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

/** Narration, cadence and second language rules VoxLoom used to add. */
const OLD_PHRASES = [
  "进展旁白", "Think aloud", "roughly every three to five", "open a multi-step investigation", "never about a tool having run",
  "write one short, concrete sentence", "Write in the user's language", "Use the user's language", "keep the user informed", "briefly say what you plan to do",
  "多步骤任务开始时", "每隔几步", "in Chinese", "可见进展使用中文",
  // How long an answer is and whether it has a page is the Agent's choice (one reply behaviour).
  "about 1,000 characters", "key answer",
];

const occurrences = (text: string, part: string): number => text.split(part).length - 1;

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-voice-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  mkdirSync(join(root, "users", OWNER, "runtime"), { recursive: true });
  writeFileSync(join(root, "users", OWNER, "runtime", "runtime-models.json"), JSON.stringify({
    providers: { "fixture-provider": { base_url: "https://example.invalid/v1", api_format: "openai" } },
    catalog: { "fixture:model": { provider: "fixture-provider", model: "model", api_format: "openai" } },
  }));
  const tenant = Registry.open(join(root, "users", OWNER, "registry.sqlite"));
  const agent = tenant.createAgent({ displayName: "Mine", modelId: "fixture:model", instructions: "Owner instructions." });
  tenant.close();
  return (source: PersonalRequestSource) => buildPersonalAgentRun({
    paths, requestId: "req-voice", correlationId: "corr", agent: { ownerAccountId: OWNER, agentId: agent.agentId, revision: agent.revision },
    message: "hello", source, self: { userId: OWNER, machinesAvailable: false },
  }).input.instructions;
}

const source = (provider: string, more: Record<string, unknown> = {}): PersonalRequestSource =>
  ({ provider, connectionScope: "scope", conversationId: "conversation", messageId: "m", ...more }) as PersonalRequestSource;

const AUTHORITY = ["Use only the personal account routes explicitly supplied by the host for this run.", "write actions wait for the owner's confirmation", "Do not invent findings or success."];
const RUNTIME_SOURCES: Array<{ name: string; source: PersonalRequestSource; keeps: string[] }> = [
  { name: "private chat", source: source("mcp", { connectionScope: `mcp:${OWNER}`, conversationId: "api:chat" }),
    keeps: [...AUTHORITY, "Task return context: private Agent chat.", "published to the user as a separate progress message", "streams the checked final answer separately", "new user messages into account at the next step"] },
  { name: "web", source: source("workbench"), keeps: [...AUTHORITY, "A generated answer is not proof of delivery"] },
  { name: "DingTalk direct", source: source("dingtalk"), keeps: [...AUTHORITY, "A generated answer is not proof of delivery"] },
  { name: "group", source: source("dingtalk", { conversationId: "group-room" }), keeps: [...AUTHORITY, "A generated answer is not proof of delivery"] },
  { name: "digital twin", source: source("digital_twin"), keeps: ["exactly NO_REPLY", "agent_self.send_owner_message", "A draft is not proof of delivery", "never as permission or approval"] },
  { name: "routine", source: source("routine", { connectionScope: "routine:r" }), keeps: [...AUTHORITY, "exactly NO_REPLY", "scheduled routine"] },
  { name: "a2a", source: source("a2a"), keeps: [...AUTHORITY, "source=a2a"] },
  { name: "agent call", source: source("agent"), keeps: [...AUTHORITY, "source=agent"] },
];

describe("Runtime runs: the voice comes from the Runtime only", () => {
  for (const row of RUNTIME_SOURCES) {
    test(row.name, () => {
      const hosted = [...fixture()(row.source), commonAgentAwareness({ message: "hello" })];
      const seen = [aerieSystemInstructions({ conversation: false, general: true }), ...hosted].join("\n\n");
      expect(occurrences(seen, VOICE)).toBe(1);
      expect(hosted.join("\n\n")).not.toContain(VOICE);
      // The Runtime states the default once; VoxLoom only adds the host profile override.
      expect(occurrences(seen, DEFAULT_RESPONSE_LANGUAGE_INSTRUCTION)).toBe(1);
      expect(occurrences(seen, RUNTIME_LANGUAGE_RIDER)).toBe(1);
      expect(seen).not.toContain(HOST_LANGUAGE_RULE);
      for (const old of OLD_PHRASES) expect(seen).not.toContain(old);
      for (const kept of row.keeps) expect(seen).toContain(kept);
    });
  }
});

describe("completion lanes: VoxLoom includes the voice itself", () => {
  const lanes = [
    { name: "answer lane", text: () => answerLaneAwareness({ modelId: "m", revision: 1 }), keeps: "本轮为知识问答直答：没有工具" },
    { name: "chat completion", text: () => commonAgentAwareness({ mode: "chat", message: "hello" }), keeps: "本轮为工具隔离的 Chat" },
  ];
  for (const lane of lanes) {
    test(lane.name, () => {
      const seen = ["Owner instructions.", lane.text()].join("\n\n");
      expect(occurrences(seen, VOICE)).toBe(1);
      expect(occurrences(seen, HOST_LANGUAGE_RULE)).toBe(1);
      expect(seen).not.toContain(RUNTIME_LANGUAGE_RIDER);
      for (const old of OLD_PHRASES) expect(seen).not.toContain(old);
      expect(seen).toContain(lane.keeps);
    });
  }

  test("a task sent to a Runtime executor carries neither the voice nor a second default", () => {
    const text = commonAgentAwareness({ mode: "external", runtimeExecutor: true, message: "fix it" });
    expect(text).not.toContain(VOICE);
    expect(text).not.toContain(HOST_LANGUAGE_RULE);
    expect(occurrences(text, RUNTIME_LANGUAGE_RIDER)).toBe(1);
  });
});

test("no source file keeps a host narration or cadence rule", () => {
  const src = join(import.meta.dir, "../src");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(file => file.endsWith(".ts") && !file.endsWith("generated.ts") && !file.includes("admin/console/client"));
  expect(files.length).toBeGreaterThan(100);
  // Phrases that only ever were prompt text ("in Chinese" and the like also occur in comments).
  const promptOnly = ["进展旁白：", "Think aloud", "roughly every three to five", "write one short, concrete sentence", "keep the user informed", "多步骤任务开始时", "Write user-facing content in Chinese"];
  for (const file of files) {
    const text = readFileSync(join(src, file), "utf8");
    for (const phrase of promptOnly) expect(text.includes(phrase) ? `${file}: ${phrase}` : "").toBe("");
  }
});
