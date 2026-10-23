import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { Dispatcher, answerLaneInput, decideAnswerLane } from "../src/dispatch/dispatcher.ts";
import { AnswerLaneEscalated, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { PersonalTraceStore } from "../src/trace/trace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function setup(text: string, options: { kbs?: readonly string[] } = {}) {
  const f = makeDispatchFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-answer-lane-dispatch-")));
  roots.push(root);
  const paths = resolvePaths(root);
  const installed = f.bind("conv", "KB Agent", "Answer from the knowledge bases.", { conversationKind: "group", knowloomKbs: options.kbs ?? ["kb_manual", "p:eng/kb_p1"] });
  const traces = new PersonalTraceStore(root);
  f.runtime.runResultText = "ANSWER";
  const dispatcher = new Dispatcher({ ...f.dependencies, paths, trace: traces });
  const inboxId = f.acceptMention("conv", "event-1", text);
  const steps = () => traces.readFrom({ ownerKind: "installation", ownerId: installed.installationId, fileId: inboxId }).steps;
  const step = (kind: string) => steps().find((entry) => entry.kind === kind)?.detail;
  return { f, dispatcher, inboxId, step };
}

test("decideAnswerLane: knowledge questions to a KB-bound Agent take the lane; everything else names why it stays general", () => {
  const base = { provider: "dingtalk", pushIntent: false, roomPrompt: false, knowloomKbs: ["kb_a"], text: "发布流程是什么", pendingQuestion: false, files: 0 };
  expect(decideAnswerLane(base)).toEqual({ lane: "qa" });
  expect(decideAnswerLane({ ...base, knowloomKbs: [] })).toEqual({ lane: "general", reason: "no_knowledge_bases" });
  expect(decideAnswerLane({ ...base, text: "VoxLoom 怎么配置定时任务？" })).toEqual({ lane: "general", reason: "product_turn" });
  expect(decideAnswerLane({ ...base, text: "每天早上提醒我看发布流程" })).toEqual({ lane: "general", reason: "product_turn" });
  expect(decideAnswerLane({ ...base, text: "你好" })).toEqual({ lane: "general", reason: "not_a_question" });
  expect(decideAnswerLane({ ...base, pendingQuestion: true })).toEqual({ lane: "general", reason: "pending_question" });
  expect(decideAnswerLane({ ...base, files: 1 })).toEqual({ lane: "general", reason: "file_attachments" });
  expect(decideAnswerLane({ ...base, provider: "chat" })).toEqual({ lane: "general", reason: "chat_provider" });
  expect(decideAnswerLane({ ...base, roomPrompt: true })).toEqual({ lane: "general", reason: "room_prompt" });
  expect(decideAnswerLane({ ...base, pushIntent: true })).toEqual({ lane: "general", reason: "push_intent" });
  expect(decideAnswerLane({ ...base, laneDisabled: true })).toEqual({ lane: "general", reason: "lane_disabled" });
});

test("answerLaneInput keeps the Agent, ingress and conversation blocks and drops tooling, grants, files and web", () => {
  const full = {
    correlationId: "c", sessionScopeId: "s", workspaceId: "w", instructionRevision: 1, requestedCapabilities: ["read", "write"], modelId: "m", message: "q",
    instructions: ["a", "b", "c"], instructionBlocks: [
      { name: "agent_instructions", text: "a", stability: "prefix" }, { name: "agent_workspace", text: "b", stability: "prefix" },
      { name: "skill_layers", text: "s", stability: "prefix" }, { name: "recent_conversation", text: "c", stability: "suffix" }, { name: "sender_identity", text: "d", stability: "suffix" },
    ],
    skills: [{ name: "x", digest: "d" }], webAccessEnabled: true, hostGrant: { source: "conversation", sourceId: "c", installationId: "i", senderId: "u", senderDisplayName: "U", requestText: "q" },
    repositoryRoot: "/r", files: [{ name: "f" }], textGuards: { language: true }, knowloomKbs: ["kb"],
  } as unknown as GenericRunInput;
  const lane = answerLaneInput(full, { discloseSources: true, discloseCodePaths: false });
  expect(lane.answerLane).toEqual({ discloseSources: true, discloseCodePaths: false });
  // S5: memory and its slot block stay with the lane.
  const memoryPort = { freeze: () => 1, recheck: () => ({ candidateIds: [], sections: [] }), bind: () => {}, dropBatch: () => {} };
  const withMemory = answerLaneInput({ ...full, memory: memoryPort, instructions: ["a", "<<MEMORY>>"], instructionBlocks: [{ name: "agent_instructions", text: "a", stability: "prefix" }, { name: "memory_sections_slot", text: "<<MEMORY>>", stability: "suffix" }] } as unknown as GenericRunInput, { discloseSources: false, discloseCodePaths: false });
  expect(withMemory.memory).toBe(memoryPort);
  expect(withMemory.instructionBlocks?.map((block) => block.name)).toEqual(["agent_instructions", "memory_sections_slot"]);
  expect(lane.requestedCapabilities).toEqual(["read"]);
  expect(lane.skills).toEqual([]);
  expect(lane.webAccessEnabled).toBe(false);
  expect(lane.instructionBlocks?.map((block) => block.name)).toEqual(["agent_instructions", "recent_conversation", "sender_identity"]);
  expect(lane.instructions).toEqual(["a", "c", "d"]);
  expect(lane.knowloomKbs).toEqual(["kb"]);
  for (const key of ["hostGrant", "repositoryRoot", "files", "textGuards", "externalMcp", "extraSkillScope"]) expect(lane).not.toHaveProperty(key);
});

test("a knowledge question to a KB-bound Agent runs on the QA lane: read capability, lane blocks only, lane.decided traced", async () => {
  const h = setup("发布流程里的审批人是谁？");
  await h.dispatcher.tick(1_000);
  expect(h.f.runtime.calls).toHaveLength(1);
  const run = h.f.runtime.calls[0]!;
  expect(run.answerLane).toEqual({ discloseSources: false, discloseCodePaths: false, recentTurns: [] });
  expect(run.requestedCapabilities).toEqual(["read"]);
  expect(run.knowloomKbs).toEqual(["kb_manual", "p:eng/kb_p1"]);
  const names = run.instructionBlocks?.map((block) => block.name) ?? [];
  expect(names).toContain("agent_instructions");
  expect(names).toContain("conversation_identity");
  for (const absent of ["agent_workspace", "skill_layers", "shared_mcp", "coding_context", "authorized_coding_autonomy"]) expect(names).not.toContain(absent);
  expect(run).not.toHaveProperty("hostGrant");
  expect(h.step("lane.decided")).toMatchObject({ lane: "qa", knowloom_kbs: 2 });
  expect(h.step("lane.escalated")).toBeUndefined();
  expect(h.f.channel.updates.map((update) => update.content).join("\n")).toContain("ANSWER");
});

test("a product turn and an Agent without knowledge bases stay on the general run, with the reason traced", async () => {
  const product = setup("VoxLoom 怎么配置定时任务？");
  await product.dispatcher.tick(1_000);
  expect(product.f.runtime.calls[0]).not.toHaveProperty("answerLane");
  expect(product.step("lane.decided")).toMatchObject({ lane: "general", reason: "product_turn" });
  const plain = setup("发布流程是什么？", { kbs: [] });
  await plain.dispatcher.tick(1_000);
  expect(plain.f.runtime.calls[0]).not.toHaveProperty("answerLane");
  expect(plain.step("lane.decided")).toMatchObject({ lane: "general", reason: "no_knowledge_bases" });
});

test("runPolicy.qaLane = never keeps a knowledge question on the general run", async () => {
  const f = makeDispatchFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-answer-lane-off-")));
  roots.push(root);
  const installed = f.bind("conv", "KB Agent", "Answer.", { conversationKind: "group", knowloomKbs: ["kb_manual"] });
  f.registry.setInstallationRunPolicy(installed.installationId, { extraPrompt: "", skillMode: "inherit", skills: [], qaLane: "never" }, installed.revision);
  const traces = new PersonalTraceStore(root);
  const dispatcher = new Dispatcher({ ...f.dependencies, paths: resolvePaths(root), trace: traces });
  const inboxId = f.acceptMention("conv", "event-1", "发布流程是什么？");
  await dispatcher.tick(1_000);
  expect(f.runtime.calls[0]).not.toHaveProperty("answerLane");
  const steps = traces.readFrom({ ownerKind: "installation", ownerId: installed.installationId, fileId: inboxId }).steps;
  expect(steps.find((entry) => entry.kind === "lane.decided")?.detail).toMatchObject({ lane: "general", reason: "lane_disabled" });
});

test("when the model escalates, the same message takes the general run in the same turn without user confirmation", async () => {
  const h = setup("按手册把发布脚本改一下，然后提 PR？");
  h.f.runtime.beforeRun = (input) => { if (input.answerLane !== undefined) throw new AnswerLaneEscalated("需要修改文件"); };
  await h.dispatcher.tick(1_000);
  expect(h.f.runtime.calls).toHaveLength(1);
  expect(h.f.runtime.calls[0]).not.toHaveProperty("answerLane");
  expect(h.f.runtime.calls[0]!.instructionBlocks?.map((block) => block.name)).toContain("conversation_identity");
  expect(h.step("lane.decided")).toMatchObject({ lane: "qa" });
  expect(h.step("lane.escalated")).toMatchObject({ reason: "需要修改文件" });
  expect(h.f.channel.updates.map((update) => update.content).join("\n")).toContain("ANSWER");
});

test("S5: a follow-up on the QA lane sees the previous answer in the window and carries the last turns into retrieval", async () => {
  const f = makeDispatchFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-answer-lane-followup-")));
  roots.push(root);
  f.bind("conv", "KB Agent", "Answer.", { conversationKind: "group", knowloomKbs: ["kb_manual"] });
  const dispatcher = new Dispatcher({ ...f.dependencies, paths: resolvePaths(root), trace: new PersonalTraceStore(root) });
  f.runtime.runResultText = "FIRST-ANSWER: 审批人是张三。";
  f.acceptMention("conv", "e1", "发布流程的审批人是谁？");
  await dispatcher.tick(1_000);
  f.runtime.runResultText = "SECOND-ANSWER";
  f.acceptMention("conv", "e2", "那他的备岗是谁？");
  await dispatcher.tick(2_000);
  expect(f.runtime.calls).toHaveLength(2);
  const second = f.runtime.calls[1]!;
  expect(second.answerLane).toBeDefined();
  expect(second.instructionBlocks?.find((block) => block.name === "recent_conversation")?.text).toContain("FIRST-ANSWER");
  expect(second.answerLane?.recentTurns).toEqual([
    { direction: "inbound", text: "发布流程的审批人是谁？" },
    { direction: "assistant", text: "FIRST-ANSWER: 审批人是张三。" },
  ]);
});
