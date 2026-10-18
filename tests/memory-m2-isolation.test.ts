import { afterEach, expect, spyOn, test } from "bun:test";

import { createFeedbackAcceptance } from "../src/app.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { DreamService } from "../src/dream/dream-service.ts";
import { knowledgeSignalKind } from "../src/knowledge/conversation-observer.ts";
import { MemoryLifecycleService, type MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import { matchTombstone, tombstoneKey } from "../src/knowledge/memory-tombstones.ts";
import { resolveSourceEpoch, sourceEpochSources } from "../src/knowledge/source-epoch.ts";
import type { GenericRunInput, RuntimeRunResult } from "../src/runtime/runtime-host.ts";
import { DreamLedger } from "../src/workspaces/dream-ledger.ts";
import type { WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };

afterEach(() => {
  MemoryLifecycleService.onLearningGate = undefined;
});

async function until(condition: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (condition()) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function world(options: { capabilityPacks?: Array<"assistant" | "coding">; codingWorkspace?: boolean } = {}) {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Agent", "协助群成员。", options);
  const store = fixture.workspaceManager.open(installation);
  return { fixture, installation, store };
}

/** E: an operator entry whose body carries marker M; it is what gets forgotten. */
function entryE(store: WorkspaceStore, marker: string) {
  const result = store.memory().create({ origin: "operator", sourceRuntimeRunId: `operator:${marker}`, title: "发布流程要点",
    content: `发布必须走 ${marker} 流程，先灰度再全量。`, learning: null,
    activate: { tier: "confirmed", actor: operator }, createdAt: Date.now() });
  if (result.outcome !== "created") throw new Error("E");
  return result.entry;
}

function seedInbound(store: WorkspaceStore, count: number, actor = "seed") {
  for (let index = 0; index < count; index += 1) {
    store.retainInboundMessage({ inboxId: `seed-${actor}-${index}`, messageType: "text", actorId: actor, actorDisplayName: actor,
      text: `闲聊 ${index}`, occurredAt: index + 1, recordedAt: index + 1, actorKind: "human" });
  }
}

// ---- 2.10.1 C1: fixed fixture F-OCT-PASS and its control ----

async function octPass(forget: boolean) {
  const { fixture, store } = world();
  const marker = "zincfalconm";
  const e = entryE(store, marker);
  // I1 and I2 are both inbound text: after I2 the inbound count is 5 (periodic observer).
  seedInbound(store, 3);
  const i1Text = "上线步骤的问题已经解决了，根因是配置写错";
  const answerP = `上线时按 ${marker} 的步骤：先小流量验证，再逐步放开。`;
  expect(knowledgeSignalKind(i1Text)).not.toBeNull();
  fixture.runtime.runResultText = answerP;
  let release!: () => void;
  fixture.runtime.runGates.set(i1Text, new Promise<void>((resolve) => { release = resolve; }));
  const gateCalls: Array<[number | null, number]> = [];
  MemoryLifecycleService.onLearningGate = (source, current) => gateCalls.push([source, current]);

  // Step 1: R is accepted at epoch n=0 and held.
  const i1 = fixture.acceptMention("g1", "event-i1", i1Text);
  // Two dispatch slots so I2 is processed while R is held (different senders, different lanes).
  const dispatcher = new Dispatcher({ ...fixture.dependencies, maxConcurrentInbox: 2 });
  const first = dispatcher.tick(Date.now());
  const runId = `run:${i1}`;
  await until(() => fixture.registry.getRunLineage(runId) !== null, "R accepted");
  // Step 2: forget E (n → n+1).
  if (forget) store.memory().forget(e.candidateId, operator);
  const current = store.memory().forgetEpoch();
  expect(current).toBe(forget ? 1 : 0);
  // Step 3: I2 without a strong signal triggers the observer by the periodic rule.
  const i2Text = "今天中午吃什么";
  expect(knowledgeSignalKind(i2Text)).toBeNull();
  const candidatesBefore = store.listDynamicCandidates().length;
  const sentBefore = fixture.channel.sent.length;
  // Another sender: its foreground lane is independent of R's held lane.
  fixture.acceptText("g1", "event-i2", false, i2Text, "alice");
  await dispatcher.tick(Date.now());
  // Preconditions of step 4.
  expect(store.inboundMessageCount() % 5).toBe(0);
  const passes = store.memory().observerPasses();
  expect(passes).toHaveLength(1);
  expect(passes[0]!.startForgetEpoch).toBe(current);
  expect(passes[0]!.status).toBe("no_candidate");
  expect(fixture.runtime.knowledgeCalls.at(-1)!.sessionScopeId).toMatch(new RegExp(`:knowledge-observer:fe${current}$`, "u"));
  expect(resolveSourceEpoch(sourceEpochSources(fixture.registry, store), store.identity().installationId, runId)).toBe(0);
  expect(store.listDynamicCandidates()).toHaveLength(candidatesBefore);
  expect(fixture.channel.sent.length).toBe(sentBefore);
  // Step 4: release R; the dispatcher calls observeCompletedTurn itself.
  gateCalls.length = 0;
  release();
  await first;
  return { fixture, store, e, gateCalls, runId, answerP, i1Text };
}

test("F-OCT-PASS: a current observer pass cannot rescue a candidate from R's stale lineage", async () => {
  const { fixture, store, e, gateCalls, answerP, i1Text } = await octPass(true);
  // P is a rewording under another title: the tombstone alone would not stop it.
  const pKey = tombstoneKey(i1Text.slice(0, 120), `问题：${i1Text}\n\n处理结果：${answerP}`);
  expect(matchTombstone(pKey, tombstoneKey(e.title, e.content))).toBeNull();
  expect(store.listDynamicCandidates().filter((entry) => entry.origin !== "operator")).toEqual([]);
  const audit = store.memory().audits().filter((event) => event.action === "create" && event.outcome === "rejected");
  expect(audit.at(-1)).toMatchObject({ reason: "stale_forget_epoch", detail: { sourceForgetEpoch: 0, currentForgetEpoch: 1 } });
  // The gate received resolveSourceEpoch(R) = 0, never the observer pass epoch (1).
  expect(gateCalls).toEqual([[0, 1]]);
  const final = fixture.channel.updates.filter((update) => update.final).map((update) => update.content).join("\n");
  expect(final).not.toContain("确认沉淀");
  expect(fixture.channel.sent.some((item) => item.message.text.includes("确认沉淀"))).toBe(false);
});

test("F-OCT-PASS control: without the forget the same P becomes an automatic observation", async () => {
  const { store, gateCalls } = await octPass(false);
  const created = store.listDynamicCandidates().filter((entry) => entry.origin !== "operator");
  expect(created).toEqual([expect.objectContaining({ status: "active", tier: "observation", origin: "qa_accumulator", claimedBy: expect.any(String) })]);
  expect(gateCalls).toEqual([[0, 0]]);
});

// ---- observer fallback and the in-transaction gate ----

test("observer fallback reuses its pass epoch: a forget before the fallback write rejects it; without one it is created", async () => {
  for (const forget of [true, false]) {
    const { fixture, store } = world();
    const e = entryE(store, `fallbackmarker${forget ? "a" : "b"}`);
    fixture.runtime.knowledgeFailuresRemaining = 1;
    fixture.runtime.beforeAnalyze = () => { if (forget) store.memory().forget(e.candidateId, operator); };
    fixture.acceptText("g1", "event-fb", false, "决定：以后统一用灰度发布");
    await new Dispatcher(fixture.dependencies).tick(Date.now());
    const passes = store.memory().observerPasses();
    expect(passes[0]!.startForgetEpoch).toBe(0);
    const drafts = store.listDynamicCandidates().filter((entry) => entry.origin === "observer_fallback");
    if (forget) {
      expect(drafts).toEqual([]);
      expect(passes[0]!.status).toBe("discarded_by_forget");
      expect(fixture.channel.sent).toHaveLength(0);
    } else {
      expect(drafts).toHaveLength(1);
      expect(drafts[0]!.contentForm).toBe("transcript");
      expect(passes[0]!.status).toBe("committed");
    }
  }
});

test("L7 gate lives in the write transaction: a forget between reading the source epoch and creating refuses the write", () => {
  const { store } = world();
  const e = entryE(store, "gatemarker");
  const sourceEpoch = store.memory().forgetEpoch();
  store.memory().forget(e.candidateId, operator);
  expect(store.memory().create({ origin: "qa_accumulator", sourceRuntimeRunId: "late", title: "问题", content: "回答",
    learning: { sourceForgetEpoch: sourceEpoch }, createdAt: Date.now() })).toEqual({ outcome: "suppressed", reason: "stale_forget_epoch" });
});

test("B1-b: the same rewording P is pending at the current epoch and refused at a stale one, for Q&A and both feedback origins", () => {
  const { store } = world();
  const e = entryE(store, "bonemarker");
  const p = { title: "上线怎么做", content: "上线按 bonemarker 的顺序：小流量、观察、全量。" };
  expect(matchTombstone(tombstoneKey(p.title, p.content), tombstoneKey(e.title, e.content))).toBeNull();
  store.memory().forget(e.candidateId, operator);
  for (const origin of ["qa_accumulator", "feedback"]) {
    expect(store.memory().create({ origin, sourceRuntimeRunId: `stale-${origin}`, ...p, learning: { sourceForgetEpoch: 0 }, createdAt: Date.now() }))
      .toEqual({ outcome: "suppressed", reason: "stale_forget_epoch" });
  }
  expect(store.memory().create({ origin: "qa_accumulator", sourceRuntimeRunId: "current", ...p, learning: { sourceForgetEpoch: 1 }, createdAt: Date.now() }))
    .toMatchObject({ outcome: "created", entry: { status: "pending" } });
});

// ---- L4 foreground ordering through the real dispatcher ----

test("L4: a forget between assembly and session selection makes the dispatcher reassemble; one submission at n+1", async () => {
  const { fixture, store } = world();
  const e = entryE(store, "selectmarker");
  let forgotten = false;
  fixture.runtime.beforeRun = (input) => {
    if (!forgotten && input.sessionScopeId.includes(":foreground")) {
      forgotten = true;
      store.memory().forget(e.candidateId, operator);
    }
  };
  const inbox = fixture.acceptMention("g1", "event-l4a", "现在的发布流程是什么");
  await new Dispatcher(fixture.dependencies).tick(Date.now());
  const submitted = fixture.runtime.calls.filter((call) => call.correlationId === inbox);
  expect(submitted).toHaveLength(1);
  expect(submitted[0]!.forgetEpoch!.expected).toBe(1);
  expect(fixture.registry.getRunLineage(`run:${inbox}`)!.sourceForgetEpoch).toBe(1);
});

test("L4/B1-a: a forget after the last check but before acceptance keeps n on the Run, its reply, and blocks learning from it", async () => {
  const { fixture, store, installation } = world();
  const e = entryE(store, "acceptmarker");
  fixture.runtime.beforeAccept = (input) => {
    if (input.sessionScopeId.includes(":foreground") && store.memory().forgetEpoch() === 0) store.memory().forget(e.candidateId, operator);
  };
  fixture.runtime.runResultText = "按 acceptmarker 的步骤执行即可";
  const inbox = fixture.acceptMention("g1", "event-l4c", "发布的问题已经解决了吗，根因是什么");
  await new Dispatcher(fixture.dependencies).tick(Date.now());
  fixture.runtime.beforeAccept = null;
  expect(fixture.registry.getRunLineage(`run:${inbox}`)!.sourceForgetEpoch).toBe(0);
  const reply = store.listConversationMessages().find((message) => message.runtimeRunId === `run:${inbox}`)!;
  expect(store.memory().messageSourceEpoch(reply.messageId)).toBe(0);
  // observeCompletedTurn (strong signal) did not create a candidate.
  expect(store.listDynamicCandidates().filter((entry) => entry.origin === "qa_accumulator")).toEqual([]);
  // 👍 on that answer: refused as stale.
  const accept = createFeedbackAcceptance(fixture.registry, fixture.workspaceManager);
  await accept({ provider: "dingtalk", connectionId: "c1", providerEventId: "like-1",
    responseId: fixture.registry.ensureMessageEffect(inbox).outTrackId, actorId: "bob", sentiment: "positive", occurredAt: Date.now() });
  expect(store.listDynamicCandidates().filter((entry) => entry.origin === "feedback")).toEqual([]);
  expect(store.memory().audits().some((event) => event.reason === "stale_forget_epoch" && event.detail["origin"] === "feedback")).toBe(true);
  // The next observer window excludes that reply (L2(b)).
  fixture.acceptText("g1", "event-after", false, "决定：以后统一先灰度");
  await new Dispatcher(fixture.dependencies).tick(Date.now());
  const window = fixture.runtime.knowledgeCalls.at(-1)!;
  expect(window.messages.some((message) => message.text.includes("acceptmarker"))).toBe(false);
  expect(installation.installationId).toBeTruthy();
});

test("unknown source epoch: lineage missing before the reply is written → the reply is excluded and 👍 is refused as unknown", async () => {
  const { fixture, store } = world();
  fixture.runtime.beforeComplete = (input) => {
    if (input.sessionScopeId.includes(":foreground")) fixture.registry.deleteRunLineageForTest(`run:${input.correlationId}`);
  };
  const inbox = fixture.acceptMention("g1", "event-unknown", "请解释一下部署");
  await new Dispatcher(fixture.dependencies).tick(Date.now());
  const reply = store.listConversationMessages().find((message) => message.runtimeRunId === `run:${inbox}`)!;
  expect(store.memory().messageSourceEpoch(reply.messageId)).toBeNull();
  const accept = createFeedbackAcceptance(fixture.registry, fixture.workspaceManager);
  await accept({ provider: "dingtalk", connectionId: "c1", providerEventId: "like-unknown",
    responseId: fixture.registry.ensureMessageEffect(inbox).outTrackId, actorId: "bob", sentiment: "positive", occurredAt: Date.now() });
  expect(store.listDynamicCandidates()).toEqual([]);
  expect(store.memory().audits().at(-1)).toMatchObject({ outcome: "rejected", reason: "unknown_forget_epoch" });
  expect(store.memory().learningSnapshot({ limit: 12 }).messages.some((message) => message.messageId === reply.messageId)).toBe(false);
});

test("lineage cleanup after the reply was written does not change the reply's epoch; retention counts from the terminal time", async () => {
  const { fixture, store } = world();
  const inbox = fixture.acceptMention("g1", "event-lineage", "请解释一下部署");
  await new Dispatcher(fixture.dependencies).tick(Date.now());
  const runId = `run:${inbox}`;
  const reply = store.listConversationMessages().find((message) => message.runtimeRunId === runId)!;
  fixture.registry.deleteRunLineageForTest(runId);
  expect(store.memory().messageSourceEpoch(reply.messageId)).toBe(0);
  // A run accepted long ago but not terminal keeps its lineage.
  fixture.registry.appendRunLineage({ runtimeRunId: "open-run", installationId: "i", sessionScopeId: "i:foreground",
    runtimeSessionId: "s", sourceForgetEpoch: 0, sourceKind: "foreground", inboxId: null, codingTaskId: null, createdAt: 1 });
  expect(fixture.registry.purgeRunLineage(Date.now() + 31 * 24 * 60 * 60 * 1_000)).toBe(0);
  expect(fixture.registry.getRunLineage("open-run")).not.toBeNull();
});

test("recovery keeps the frozen epoch: accepted after the session row was replaced at n+1, lineage still says n", () => {
  const { fixture, installation } = world();
  const registry = fixture.registry;
  const scope = `${installation.installationId}:foreground:user`;
  const session = (id: string, generation: number, createdForgetEpoch: number) => ({
    sessionScopeId: scope, boundEpoch: installation.bindingEpoch, invalidatedAt: null, createdInstructionRevision: 1,
    repositoryId: "repo", runtimeSessionId: id, requestedCapabilitiesDigest: "caps", repositoryRootDigest: "root",
    generation, createdAt: 1, updatedAt: 1, createdForgetEpoch,
  });
  registry.recordRuntimeSession(session("session-n", 1, 0));
  const inbox = fixture.acceptMention("g1", "event-recover", "问题");
  registry.freezeInboxRunAdmission({ inboxId: inbox, installationId: installation.installationId, bindingEpoch: installation.bindingEpoch,
    agentId: installation.agentId, agentRevision: 1, sessionScopeId: scope, runtimeSessionId: "session-n",
    clientRequestId: `voxloom:${inbox}`, sourceForgetEpoch: 0 });
  registry.replaceRuntimeSession(session("session-n1", 2, 1), 1);
  expect(registry.getRuntimeSession(scope)).toMatchObject({ runtimeSessionId: "session-n1", createdForgetEpoch: 1 });
  registry.acceptInboxRunAdmission(inbox, `voxloom:${inbox}`, "recovered-run");
  expect(registry.getRunLineage("recovered-run")).toMatchObject({ sourceForgetEpoch: 0, runtimeSessionId: "session-n" });
});

// ---- L1/L2/L2'/L3 for Dream and the observer ----

function dreamRuntime(calls: GenericRunInput[], output = { summary: "摘要", entries: [] as Array<{ title: string; content: string }> }) {
  return { run: async (input: GenericRunInput): Promise<RuntimeRunResult> => {
    calls.push(input);
    return { correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: `dream-run-${calls.length}`, status: "completed",
      errorText: "", resultText: JSON.stringify(output) };
  } };
}

function sourcedEntry(store: WorkspaceStore, marker: string, sourceIds: string[]) {
  const created = store.memory().create({ origin: "explicit_distill", sourceRuntimeRunId: `distill:${marker}`, title: `条目 ${marker}`,
    content: `内容 ${marker}`, sourceMessageIds: sourceIds, learning: { sourceForgetEpoch: store.memory().forgetEpoch() }, createdAt: Date.now() });
  if (created.outcome !== "created") throw new Error("sourced");
  return created.entry;
}

test("Dream after a forget: the planned segment's first run excludes E's sources; the session carries the new fe", async () => {
  const { fixture, installation, store } = world();
  const agent = fixture.registry.resolveInstallationAgent(installation)!;
  const now = Date.now();
  store.retainInboundMessage({ inboxId: "d1", messageType: "text", actorId: "alice", actorDisplayName: "Alice", text: "机密 dreammarkerx", occurredAt: now, recordedAt: now, actorKind: "human" });
  store.retainInboundMessage({ inboxId: "d2", messageType: "text", actorId: "bob", actorDisplayName: "Bob", text: "普通讨论", occurredAt: now + 1, recordedAt: now + 1, actorKind: "human" });
  const source = store.listConversationMessages().find((message) => message.text.includes("dreammarkerx"))!;
  const e = sourcedEntry(store, "dreammarkerx", [source.messageId]);
  store.memory().forget(e.candidateId, operator);
  const calls: GenericRunInput[] = [];
  const journal = await new DreamService({ registry: fixture.registry, workspaces: fixture.workspaceManager, now: () => now + 10,
    runtime: dreamRuntime(calls) }).dream(installation, agent, "2026-09-03");
  expect(calls).toHaveLength(1);
  expect(JSON.stringify(calls[0])).not.toContain("dreammarkerx");
  expect(calls[0]!.sessionScopeId).toBe(`${installation.installationId}:dream:2026-09-03:fe1`);
  expect(store.listDreamChunks()[0]).toMatchObject({ excluded_count: 1, start_forget_epoch: 1, status: "committed" });
  expect(journal).toMatchObject({ status: "completed" });
});

test("Dream L2': a segment whose messages are all excluded commits empty with no model call and is not rerun", async () => {
  const { fixture, installation, store } = world();
  const agent = fixture.registry.resolveInstallationAgent(installation)!;
  const now = Date.now();
  store.retainInboundMessage({ inboxId: "x1", messageType: "text", actorId: "alice", actorDisplayName: "Alice", text: "全部排除 allgone", occurredAt: now, recordedAt: now, actorKind: "human" });
  const source = store.listConversationMessages()[0]!;
  const e = sourcedEntry(store, "allgone", [source.messageId]);
  store.memory().forget(e.candidateId, operator);
  const calls: GenericRunInput[] = [];
  const service = new DreamService({ registry: fixture.registry, workspaces: fixture.workspaceManager, now: () => now + 10, runtime: dreamRuntime(calls) });
  const journal = await service.dream(installation, agent, "2026-09-04");
  expect(calls).toHaveLength(0);
  expect(store.listDreamChunks()[0]).toMatchObject({ status: "committed", excluded_count: 1, message_count: 1,
    output_json: JSON.stringify({ entries: [] }), summary: "", runtime_run_id: null, committed_dream_day: "2026-09-04" });
  expect(store.getDreamState()).toMatchObject({ cursorMessageId: source.messageId });
  expect(journal.status).toBe("completed");
  const db = new (await import("bun:sqlite")).Database(store.paths.database, { readonly: true });
  expect(db.query("SELECT excluded_message_count FROM dream_journal WHERE dream_day='2026-09-04'").get()).toEqual({ excluded_message_count: 1 });
  db.close();
  await service.dream(installation, agent, "2026-09-04");
  expect(calls).toHaveLength(0);
});

test("Dream snapshot boundary: a forget between reading the input and persisting start_forget_epoch reassembles from scratch", async () => {
  const { fixture, installation, store } = world();
  const agent = fixture.registry.resolveInstallationAgent(installation)!;
  const now = Date.now();
  store.retainInboundMessage({ inboxId: "b1", messageType: "text", actorId: "alice", actorDisplayName: "Alice", text: "边界 boundarymk", occurredAt: now, recordedAt: now, actorKind: "human" });
  store.retainInboundMessage({ inboxId: "b2", messageType: "text", actorId: "bob", actorDisplayName: "Bob", text: "别的", occurredAt: now + 1, recordedAt: now + 1, actorKind: "human" });
  const source = store.listConversationMessages()[0]!;
  const e = sourcedEntry(store, "boundarymk", [source.messageId]);
  const original = MemoryLifecycleService.prototype.chunkSnapshot;
  let injected = false;
  const snapshot = spyOn(MemoryLifecycleService.prototype, "chunkSnapshot").mockImplementation(function (this: MemoryLifecycleService, range) {
    const result = original.call(this, range);
    if (!injected) { injected = true; store.memory().forget(e.candidateId, operator); }
    return result;
  });
  const calls: GenericRunInput[] = [];
  await new DreamService({ registry: fixture.registry, workspaces: fixture.workspaceManager, now: () => now + 10, runtime: dreamRuntime(calls) })
    .dream(installation, agent, "2026-09-05");
  snapshot.mockRestore();
  expect(calls).toHaveLength(1);
  expect(JSON.stringify(calls[0])).not.toContain("boundarymk");
  expect(calls[0]!.sessionScopeId.endsWith(":fe1")).toBe(true);
});

test("Dream: a forget after the run completes but before commit discards the result: no candidate, no prompt", async () => {
  const { fixture, installation, store } = world();
  const agent = fixture.registry.resolveInstallationAgent(installation)!;
  const now = Date.now();
  store.retainInboundMessage({ inboxId: "c1", messageType: "text", actorId: "alice", actorDisplayName: "Alice", text: "讨论 A", occurredAt: now, recordedAt: now, actorKind: "human" });
  store.retainInboundMessage({ inboxId: "c2", messageType: "text", actorId: "bob", actorDisplayName: "Bob", text: "讨论 B", occurredAt: now + 1, recordedAt: now + 1, actorKind: "human" });
  const doomed = entryE(store, "commitmarker");
  const original = DreamLedger.prototype.commit;
  const commit = spyOn(DreamLedger.prototype, "commit").mockImplementation(function (this: DreamLedger, ...args) {
    store.memory().forget(doomed.candidateId, operator);
    return original.apply(this, args);
  });
  const calls: GenericRunInput[] = [];
  await new DreamService({ registry: fixture.registry, workspaces: fixture.workspaceManager, now: () => now + 10,
    runtime: dreamRuntime(calls, { summary: "摘要 committedmarker", entries: [{ title: "新条目", content: "新条目 committedmarker" }] }) })
    .dream(installation, agent, "2026-09-06");
  commit.mockRestore();
  expect(store.listDreamChunks()[0]).toMatchObject({ status: "discarded_by_forget", output_json: null });
  expect(store.listDynamicCandidates().filter((entry) => entry.origin === "dream")).toEqual([]);
  expect(fixture.channel.sent).toHaveLength(0);
});

test("observer after a forget: X(n) and pre-forget replies are excluded and the session scope moves to the new fe", async () => {
  const { fixture, store } = world();
  const now = Date.now();
  store.retainInboundMessage({ inboxId: "o1", messageType: "text", actorId: "alice", actorDisplayName: "Alice", text: "口令是 obsmarker", occurredAt: now, recordedAt: now, actorKind: "human" });
  store.retainAssistantMessage({ runtimeRunId: "old-reply", actorId: "agent", actorDisplayName: "Agent", text: "好的，obsmarker 已记下", recordedAt: now + 1, sourceForgetEpoch: 0 });
  const source = store.listConversationMessages()[0]!;
  const e = sourcedEntry(store, "obsmarker", [source.messageId]);
  store.memory().forget(e.candidateId, operator);
  fixture.acceptText("g1", "event-obs", false, "决定：以后统一先灰度");
  await new Dispatcher(fixture.dependencies).tick(now + 10);
  const call = fixture.runtime.knowledgeCalls.at(-1)!;
  expect(JSON.stringify(call)).not.toContain("obsmarker");
  expect(call.sessionScopeId.endsWith(":knowledge-observer:fe1")).toBe(true);
});

// ---- L8 query order ----

test("resolveSourceEpoch: lineage first (coding lookup not called), then coding runs, else unknown without reading the current epoch", () => {
  let codingCalls = 0;
  let epochReads = 0;
  const epochSpy = spyOn(MemoryLifecycleService.prototype, "forgetEpoch").mockImplementation(() => { epochReads += 1; return 9; });
  const sources = {
    lineage: (id: string) => id === "fg" ? { installationId: "i", sourceForgetEpoch: 2 } : null,
    codingRun: (id: string) => { codingCalls += 1; return id === "code" ? 1 : undefined; },
  };
  expect(resolveSourceEpoch(sources, "i", "fg")).toBe(2);
  expect(codingCalls).toBe(0);
  expect(resolveSourceEpoch(sources, "i", "code")).toBe(1);
  expect(codingCalls).toBe(1);
  expect(resolveSourceEpoch(sources, "i", "nowhere")).toBeNull();
  expect(epochReads).toBe(0);
  epochSpy.mockRestore();
  // A foreign installation's lineage never answers for this one.
  expect(resolveSourceEpoch(sources, "other", "fg")).toBeNull();
});

test("static check: only resolveSourceEpoch reads lineage and coding-run epochs for epoch decisions", async () => {
  const { Glob } = await import("bun");
  const offenders: string[] = [];
  for await (const file of new Glob("src/**/*.ts").scan(".")) {
    const text = await Bun.file(file).text();
    const allowed = file.endsWith("knowledge/source-epoch.ts") || file.endsWith("storage/registry.ts") ||
      file.endsWith("workspaces/workspace-store.ts") || file.endsWith("runtime/runtime-host.ts");
    if (!allowed && /getRunLineage\(|codingRunSourceForgetEpoch\(|runtime_run_lineage/u.test(text)) offenders.push(file);
  }
  expect(offenders).toEqual([]);
  // RuntimeHost only reads lineage to avoid re-appending a chat Run's first epoch, never for learning.
  const host = await Bun.file("src/runtime/runtime-host.ts").text();
  expect(host.match(/getRunLineage\(/gu)?.length).toBe(1);
});

test("a verified question continuation keeps the parent lineage while accepting a new inbox", () => {
  const { fixture, installation } = world();
  const registry = fixture.registry, scope = `${installation.installationId}:foreground:user`;
  registry.recordRuntimeSession({ sessionScopeId: scope, boundEpoch: installation.bindingEpoch, invalidatedAt: null,
    createdInstructionRevision: 1, repositoryId: "repo", runtimeSessionId: "session-parent", requestedCapabilitiesDigest: "caps",
    repositoryRootDigest: "root", generation: 1, createdAt: 1, updatedAt: 1, createdForgetEpoch: 0 });
  const freeze = (id: string, epoch = 0) => registry.freezeInboxRunAdmission({ inboxId: id,
    installationId: installation.installationId, bindingEpoch: installation.bindingEpoch,
    agentId: installation.agentId, agentRevision: 1, sessionScopeId: scope, runtimeSessionId: "session-parent",
    clientRequestId: `voxloom:${id}`, sourceForgetEpoch: epoch, allowQuestionReply: true });
  const parent = fixture.acceptMention("g1", "parent-question", "问题"); freeze(parent);
  registry.acceptInboxRunAdmission(parent, `voxloom:${parent}`, "parent-run");
  const original = registry.getRunLineage("parent-run");
  const reply = fixture.acceptMention("g1", "reply-question", "补充"); freeze(reply);
  expect(() => registry.acceptInboxRunAdmission(reply, `voxloom:${reply}`, "parent-run")).toThrow("identity conflict");
  registry.acceptInboxRunAdmission(reply, `voxloom:${reply}`, "parent-run", true);
  expect(registry.getInboxRunAdmission(reply)?.acceptedRunId).toBe("parent-run");
  expect(registry.getRunLineage("parent-run")).toEqual(original);
  const foreign = fixture.acceptMention("g1", "wrong-epoch", "补充"); freeze(foreign, 1);
  expect(() => registry.acceptInboxRunAdmission(foreign, `voxloom:${foreign}`, "parent-run", true)).toThrow("identity conflict");
  expect(registry.getInboxRunAdmission(foreign)?.acceptedRunId).toBeNull();
});
