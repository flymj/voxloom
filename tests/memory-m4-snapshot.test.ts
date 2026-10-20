import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { llmGateway } from "@aerie/agent-core";

import { resolvePaths } from "../src/config/paths.ts";
import { instructionBlock, type ContextManifest } from "../src/domain.ts";
import { foregroundMemorySessionGuard } from "../src/dispatch/dispatcher.ts";
import type { MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import {
  ForegroundMemoryInjection,
  MEMORY_SECTIONS_SLOT,
  planForegroundMemory,
} from "../src/knowledge/memory-profile.ts";
import { RuntimeHost, type GenericRunInput, type RuntimeSessionDecision } from "../src/runtime/runtime-host.ts";
import { disposeDispatchFixtures, makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

// A cached helper's hooks belong to its first importing test file.
afterEach(disposeDispatchFixtures);

/**
 * Plan 2.10.2 M4 "注入快照" against the real embedded Runtime: assertions are
 * on the complete model request captured by a recording gateway and on the
 * workspace/registry rows, including crash points between the protocol steps.
 */

const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };
async function harness() {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Agent", "协助群成员。");
  const root = dirname(fixture.registry.chatDatabase().filename);
  const paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const requests: Array<{ label: string; request: llmGateway.ModelRequest }> = [];
  let label = "";
  const gateway: llmGateway.ModelGateway = { async *astream(request) {
    requests.push({ label, request });
    yield { kind: "model.content.delta", payload: { delta: `answer:${label}` } };
    yield { kind: "model.stop", payload: { reason: "stop" } };
  } };
  const host = await RuntimeHost.start({ paths, sessionStore: fixture.registry, modelGateway: gateway });
  fixture.beforeDispose(() => host.close());
  const store = fixture.workspaceManager.open(installation);
  const agent = fixture.registry.getAgent(installation.agentId)!;
  const scope = `${installation.installationId}:foreground:user`;
  const port = (retrieval: string[] = []) => new ForegroundMemoryInjection(store.memoryInjections(), planForegroundMemory({
    entries: store.memory().listVisible(Date.now(), ["active"]),
    retrieval: retrieval.map(id => store.memory().get(id)!).filter(entry => entry !== null),
    senderId: "user", now: Date.now(),
  }));
  const input = (inbox: string, text: string, retrieval: string[] = []): GenericRunInput => ({
    correlationId: inbox, sessionScopeId: scope, workspaceId: installation.workspaceId, instructionRevision: agent.revision,
    agentId: agent.agentId, requestedCapabilities: ["read"], instructions: ["协助群成员。", MEMORY_SECTIONS_SLOT],
    modelId: "fixture:model", message: text, intentMode: "fast", memory: port(retrieval),
    forgetEpoch: { expected: store.memory().forgetEpoch(), current: () => store.memory().forgetEpoch() },
    sessionGuard: (session) => foregroundMemorySessionGuard(fixture.registry, store, session, Date.now()),
  });
  let n = 0;
  const accept = (text: string) => fixture.acceptMention("g1", `m4-${++n}`, text);
  const run = async (name: string, text: string, retrieval: string[] = [], inbox = accept(text)) => {
    label = name;
    return { inbox, result: await host.run(input(inbox, text, retrieval)) };
  };
  const profile = (title: string, content: string) => {
    const created = store.memory().create({ origin: "operator", sourceRuntimeRunId: `op:${title}`, title, content, learning: null,
      activate: { tier: "confirmed", actor: operator, use: "profile" }, createdAt: Date.now() });
    if (created.outcome !== "created") throw new Error(created.outcome);
    return created.entry;
  };
  const retrievalEntry = (title: string, content: string) => {
    const created = store.memory().create({ origin: "operator", sourceRuntimeRunId: `op:${title}`, title, content, learning: null,
      activate: { tier: "confirmed", actor: operator, use: "retrieval" }, createdAt: Date.now() });
    if (created.outcome !== "created") throw new Error(created.outcome);
    return created.entry;
  };
  return {
    fixture, installation, store, host, scope, run, input, accept, profile, retrievalEntry, requests,
    setLabel: (value: string) => { label = value; },
    serialized: (name: string) => JSON.stringify(requests.filter(item => item.label === name).map(item => item.request)),
    /**
     * Requests of one Runtime run. A run whose host call "crashed" keeps
     * executing inside Runtime, so its model calls may arrive later and
     * under another label; run_id is the reliable key.
     */
    forRun: async (runId: string) => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const found = requests.filter(item => (item.request as { run_id?: string }).run_id === runId);
        if (found.length > 0) return JSON.stringify(found.map(item => item.request));
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      return "[]";
    },
    injections: (inbox: string) => store.memoryInjections().list(inbox),
  };
}

test("M4 profile only, no retrieval: MEMORY_PROFILE reaches the model; rows are bound; later edits keep the frozen revision", async () => {
  const h = await harness();
  const entry = h.profile("发布窗口", "发布窗口是周四 profilemarker");
  const { inbox, result } = await h.run("hello", "你好");
  const request = h.serialized("hello");
  expect(request).toContain("MEMORY_PROFILE");
  expect(request).toContain("profilemarker");
  expect(request).not.toContain("MEMORY_RETRIEVAL");
  expect(request).not.toContain("voxloom:memory-sections");
  expect(h.injections(inbox)).toEqual([expect.objectContaining({ candidateId: entry.candidateId, channel: "profile", state: "submitted",
    admissionSeq: 1, candidateRevision: entry.revision, runtimeRunId: result.runtimeRunId })]);
  expect(h.fixture.registry.getInboxRunAdmission(inbox)).toMatchObject({ admissionFormat: "m4", admissionSeq: 1,
    submitManifest: { admission_seq: 1, candidate_ids: [entry.candidateId] } });
  expect(h.store.memoryInjections().useCount(entry.candidateId)).toBe(1);
  h.store.memory().editActive(entry.candidateId, entry.revision, "发布窗口", "发布窗口是周五", operator);
  expect(h.injections(inbox)[0]).toMatchObject({ candidateRevision: entry.revision, state: "submitted" });
}, 60_000);

test("M4 a failed submission is retried with the same frozen list (no new batch, later entries not added)", async () => {
  const h = await harness();
  const a = h.profile("甲", "甲条目 alphamarker");
  let failed = false;
  h.host.onBeforeSubmit = () => { if (!failed) { failed = true; throw new Error("simulated submission failure"); } };
  const inbox = h.accept("第一次");
  await expect(h.run("fail", "第一次", [], inbox)).rejects.toThrow("simulated submission failure");
  expect(h.injections(inbox)).toEqual([expect.objectContaining({ candidateId: a.candidateId, state: "frozen", admissionSeq: 1 })]);
  h.profile("乙", "乙条目 betamarker");
  await h.run("retry", "第一次", [], inbox);
  const request = h.serialized("retry");
  expect(request).toContain("alphamarker");
  expect(request).not.toContain("betamarker");
  expect(h.injections(inbox).map(row => [row.candidateId, row.admissionSeq, row.state])).toEqual([[a.candidateId, 1, "submitted"]]);
}, 60_000);

test("M4 freeze → edit → submit: the edited entry is dropped_before_submit (edited); neither old nor new text is submitted", async () => {
  const h = await harness();
  const entry = h.profile("端口", "端口是 oldportmarker");
  h.host.onBeforeSubmit = () => {
    h.store.memory().editActive(entry.candidateId, entry.revision, "端口", "端口是 newportmarker", operator);
  };
  const { inbox } = await h.run("edited", "现在端口是多少");
  const request = h.serialized("edited");
  expect(request).not.toContain("oldportmarker");
  expect(request).not.toContain("newportmarker");
  expect(h.injections(inbox)).toEqual([expect.objectContaining({ state: "dropped_before_submit", dropReason: "edited" })]);
  expect(h.fixture.registry.getInboxRunAdmission(inbox)!.submitManifest).toEqual({ admission_seq: 1, candidate_ids: [] });
}, 60_000);

test("M4 freeze A, B → A retired (dropped) → only B submitted → crash after acceptance before binding → lookup binds B only", async () => {
  const h = await harness();
  const a = h.profile("甲", "甲条目 alphamarker");
  const b = h.profile("乙", "乙条目 betamarker");
  h.host.onBeforeSubmit = () => { h.store.memory().retire(a.candidateId, operator); };
  let crashed = false;
  h.host.onBeforeBind = () => { if (!crashed) { crashed = true; throw new Error("simulated crash before binding"); } };
  const inbox = h.accept("问题");
  await expect(h.run("ab", "问题", [], inbox)).rejects.toThrow("simulated crash before binding");
  const admission = h.fixture.registry.getInboxRunAdmission(inbox)!;
  const submitted = await h.forRun(admission.acceptedRunId!);
  expect(submitted).toContain("betamarker");
  expect(submitted).not.toContain("alphamarker");
  expect(admission.submitManifest).toEqual({ admission_seq: 1, candidate_ids: [b.candidateId] });
  const byId = () => Object.fromEntries(h.injections(inbox).map(row => [row.candidateId, row]));
  expect(byId()[a.candidateId]).toMatchObject({ state: "dropped_before_submit", dropReason: "retired" });
  expect(byId()[b.candidateId]).toMatchObject({ state: "frozen" });
  h.host.onBeforeSubmit = undefined;
  const recovered = await h.host.prepareForegroundReplay(inbox, 0, h.input(inbox, "问题").memory);
  expect(recovered?.acceptedRunId).not.toBeNull();
  expect(byId()[b.candidateId]).toMatchObject({ state: "submitted", runtimeRunId: recovered!.acceptedRunId });
  // dropped_before_submit is terminal: recovery never rewrites it.
  expect(byId()[a.candidateId]).toMatchObject({ state: "dropped_before_submit", dropReason: "retired", runtimeRunId: null });
  // A replay that finds the old run adds no rows and does not change use counts.
  await h.host.prepareForegroundReplay(inbox, 0, h.input(inbox, "问题").memory);
  expect(h.injections(inbox)).toHaveLength(2);
  expect(h.store.memoryInjections().useCount(b.candidateId)).toBe(1);
  expect(h.store.memoryInjections().useCount(a.candidateId)).toBe(0);
}, 60_000);

test("M4 manifest written, crash before sending: lookup misses and neither row is submitted", async () => {
  const h = await harness();
  const a = h.profile("甲", "甲条目 alphamarker");
  const b = h.profile("乙", "乙条目 betamarker");
  let crashed = false;
  h.host.onAfterManifest = () => { if (!crashed) { crashed = true; throw new Error("simulated crash after manifest"); } };
  const inbox = h.accept("问题");
  await expect(h.run("manifest", "问题", [], inbox)).rejects.toThrow("simulated crash after manifest");
  expect(h.requests.filter(item => item.label === "manifest")).toHaveLength(0);
  expect(h.fixture.registry.getInboxRunAdmission(inbox)).toMatchObject({ acceptedRunId: null,
    submitManifest: { admission_seq: 1, candidate_ids: expect.arrayContaining([a.candidateId, b.candidateId]) } });
  const recovered = await h.host.prepareForegroundReplay(inbox, 0, h.input(inbox, "问题").memory);
  expect(recovered?.acceptedRunId).toBeNull();
  expect(h.injections(inbox).every(row => row.state === "frozen")).toBe(true);
  // The retry rechecks, rewrites the manifest and submits exactly once.
  await h.run("manifest-retry", "问题", [], inbox);
  expect(h.injections(inbox).every(row => row.state === "submitted")).toBe(true);
}, 60_000);

test("M4 Runtime accepted → crash before local binding → entry retired → recovery binds (never drops); the next run keeps the session but sends no retired text", async () => {
  const h = await harness();
  const entry = h.profile("暗号", "部署暗号是 secretmarker");
  const original = h.fixture.registry.acceptInboxRunAdmission.bind(h.fixture.registry);
  let crashed = false;
  h.fixture.registry.acceptInboxRunAdmission = (inboxId: string, clientRequestId: string, runId: string) => {
    if (!crashed) { crashed = true; throw new Error("simulated crash after Runtime acceptance"); }
    original(inboxId, clientRequestId, runId);
  };
  const inbox = h.accept("暗号");
  await expect(h.run("accepted", "暗号", [], inbox)).rejects.toThrow("simulated crash after Runtime acceptance");
  const firstSession = h.fixture.registry.getRuntimeSession(h.scope)!;
  h.store.memory().retire(entry.candidateId, operator);
  const recovered = await h.host.prepareForegroundReplay(inbox, 0, h.input(inbox, "暗号").memory);
  expect(h.injections(inbox)).toEqual([expect.objectContaining({ candidateId: entry.candidateId, state: "submitted", runtimeRunId: recovered!.acceptedRunId })]);
  h.fixture.registry.acceptInboxRunAdmission = original;
  expect(await h.forRun(recovered!.acceptedRunId!)).toContain("secretmarker");
  // S5a: retiring an injected entry no longer rotates the session; the per-Run recheck keeps the retired text out.
  const { result } = await h.run("after-retire", "下一个问题");
  const next = h.fixture.registry.getRuntimeSession(h.scope)!;
  expect(next.runtimeSessionId).toBe(firstSession.runtimeSessionId);
  expect(next.trackingMode).toBe("precise");
  expect(await h.forRun(result.runtimeRunId)).not.toContain("secretmarker");
}, 60_000);

test("M4 retrieval channel: frozen and rechecked like the profile; an untouched session is reused", async () => {
  const h = await harness();
  const fact = h.retrievalEntry("端口", "生产端口是 9443 retrievalmarker");
  const { inbox } = await h.run("q1", "生产端口是多少", [fact.candidateId]);
  expect(h.serialized("q1")).toContain("MEMORY_RETRIEVAL");
  expect(h.serialized("q1")).toContain("retrievalmarker");
  expect(h.injections(inbox)).toEqual([expect.objectContaining({ channel: "retrieval", state: "submitted" })]);
  const session = h.fixture.registry.getRuntimeSession(h.scope)!;
  await h.run("q2", "谢谢");
  expect(h.fixture.registry.getRuntimeSession(h.scope)!.runtimeSessionId).toBe(session.runtimeSessionId);
  // Retiring an entry this session never saw does not replace it.
  const other = h.retrievalEntry("其他", "其他条目");
  h.store.memory().retire(other.candidateId, operator);
  await h.run("q3", "还有别的吗");
  expect(h.fixture.registry.getRuntimeSession(h.scope)!.runtimeSessionId).toBe(session.runtimeSessionId);
  // S5a: retiring the injected one does not rotate either; the next Run's memory sections simply lack it.
  h.store.memory().retire(fact.candidateId, operator);
  await h.run("q4", "端口呢");
  expect(h.fixture.registry.getRuntimeSession(h.scope)!.runtimeSessionId).toBe(session.runtimeSessionId);
  const q4 = h.requests.filter(item => item.label === "q4").map(item => item.request);
  expect(JSON.stringify(q4)).not.toContain("MEMORY_RETRIEVAL");
}, 60_000);

test("M4 tool reads go only to memory_tool_reads, are not injections, and feed the precise reuse check", async () => {
  const h = await harness();
  const fact = h.retrievalEntry("工具", "工具读到的条目 toolmarker");
  await h.run("seed", "你好");
  const session = h.fixture.registry.getRuntimeSession(h.scope)!;
  h.store.memoryInjections().recordToolRead({ clientRequestId: "voxloom:x", toolCallId: "call-1", runtimeSessionId: session.runtimeSessionId, entries: [fact] });
  h.store.memoryInjections().recordToolRead({ clientRequestId: "voxloom:x", toolCallId: "call-1", runtimeSessionId: session.runtimeSessionId, entries: [fact] });
  expect(h.store.memoryInjections().toolReads(session.runtimeSessionId)).toHaveLength(1);
  expect(h.store.memoryInjections().list().some(row => row.candidateId === fact.candidateId)).toBe(false);
  expect(h.store.memoryInjections().useCount(fact.candidateId)).toBe(0);
  h.store.memory().retire(fact.candidateId, operator);
  // S5a: a retired dependency is observed, not a rotation reason; only an erased (forgotten) one rotates.
  expect(h.store.memoryInjections().sessionDependenciesValid(session.runtimeSessionId)).toEqual({ reusable: true, reason: "", observedChange: "injected_entry_retired" });
  h.store.memory().forget(fact.candidateId, operator);
  expect(h.store.memoryInjections().sessionDependenciesValid(session.runtimeSessionId)).toEqual({ reusable: false, reason: "injected_entry_forgotten" });
}, 60_000);

// ---- M4 upgrade boundary (plan M2-b "M4 升级边界", 2.8 cases) ----

test("M4 upgrade: an in-flight legacy admission Runtime accepted only binds its run; no injection rows or manifest are invented", async () => {
  const h = await harness();
  h.profile("档案", "档案正文 legacymarker");
  const original = h.fixture.registry.acceptInboxRunAdmission.bind(h.fixture.registry);
  let crashed = false;
  h.fixture.registry.acceptInboxRunAdmission = (inboxId: string, clientRequestId: string, runId: string) => {
    if (!crashed) { crashed = true; throw new Error("simulated crash"); }
    original(inboxId, clientRequestId, runId);
  };
  const inbox = h.accept("旧请求");
  await expect(h.run("legacy-accepted", "旧请求", [], inbox)).rejects.toThrow("simulated crash");
  h.fixture.registry.acceptInboxRunAdmission = original;
  // Turn it into what a pre-M4 binary left behind.
  const db = new Database(h.fixture.registry.chatDatabase().filename.replace(/chat[^/]*$/u, "registry.sqlite"));
  db.query("UPDATE inbox_run_admissions SET admission_format='legacy',admission_seq=NULL,submit_manifest_json=NULL WHERE inbox_id=?").run(inbox);
  db.close();
  new Database(h.store.paths.database).query("DELETE FROM memory_injections WHERE inbox_id=?").run(inbox);
  const recovered = await h.host.prepareForegroundReplay(inbox, 0, h.input(inbox, "旧请求").memory);
  expect(recovered).toMatchObject({ admissionFormat: "legacy", submitManifest: null });
  expect(recovered!.acceptedRunId).not.toBeNull();
  expect(h.injections(inbox)).toEqual([]);
}, 60_000);

test("M4 upgrade: an in-flight legacy admission never accepted is refrozen as m4 and submitted once in a new precise session", async () => {
  const h = await harness();
  h.profile("档案", "档案正文 refreezemarker");
  let failed = false;
  h.host.onBeforeSubmit = () => { if (!failed) { failed = true; throw new Error("simulated crash before submit"); } };
  const inbox = h.accept("旧请求");
  await expect(h.run("legacy-unaccepted", "旧请求", [], inbox)).rejects.toThrow("simulated crash before submit");
  const registryPath = h.fixture.registry.chatDatabase().filename.replace(/chat[^/]*$/u, "registry.sqlite");
  const db = new Database(registryPath);
  db.query("UPDATE inbox_run_admissions SET admission_format='legacy',admission_seq=NULL WHERE inbox_id=?").run(inbox);
  db.query("UPDATE runtime_sessions SET tracking_mode='legacy',invalidated_at=? WHERE session_scope_id=?").run(Date.now(), h.scope);
  db.close();
  const before = h.fixture.registry.getRuntimeSession(h.scope)!.runtimeSessionId;
  await h.run("legacy-resubmit", "旧请求", [], inbox);
  expect(h.requests.filter(item => item.label === "legacy-resubmit").length).toBeGreaterThan(0);
  const admission = h.fixture.registry.getInboxRunAdmission(inbox)!;
  expect(admission).toMatchObject({ admissionFormat: "m4", admissionSeq: 2 });
  const session = h.fixture.registry.getRuntimeSession(h.scope)!;
  expect(session.runtimeSessionId).not.toBe(before);
  expect(session.trackingMode).toBe("precise");
  expect(h.injections(inbox).filter(row => row.state === "submitted")).toHaveLength(1);
}, 60_000);

test("M4 upgrade: a legacy session is never reusable, even with the marker present; its replacement is precise and reused next turn", async () => {
  const h = await harness();
  await h.run("first", "你好");
  const first = h.fixture.registry.getRuntimeSession(h.scope)!;
  const registryPath = h.fixture.registry.chatDatabase().filename.replace(/chat[^/]*$/u, "registry.sqlite");
  const db = new Database(registryPath);
  db.query("UPDATE runtime_sessions SET tracking_mode='legacy' WHERE session_scope_id=?").run(h.scope);
  db.close();
  expect(h.fixture.registry.hasMemoryUpgradeMarker("m4_pre_session_invalidation_v1")).toBe(true);
  await h.run("second", "还在吗");
  const second = h.fixture.registry.getRuntimeSession(h.scope)!;
  expect(second.runtimeSessionId).not.toBe(first.runtimeSessionId);
  expect(second).toMatchObject({ trackingMode: "precise", invalidatedAt: null });
  await h.run("third", "继续");
  expect(h.fixture.registry.getRuntimeSession(h.scope)!.runtimeSessionId).toBe(second.runtimeSessionId);
}, 60_000);


// ---- S5a: memory changes no longer rotate the session; the manifest carries the stable/dynamic split ----

/** Runs with named blocks (stable identity first, per-Run recent window and memory slot after) and records manifests and session decisions. */
function blockRunner(h: Awaited<ReturnType<typeof harness>>) {
  const manifests: ContextManifest[] = [];
  const decisions: RuntimeSessionDecision[] = [];
  const run = async (name: string, text: string, recent: string) => {
    const inbox = h.accept(text);
    const base = h.input(inbox, text);
    const blocks = [instructionBlock("agent_instructions", "协助群成员。"), instructionBlock("recent_conversation", recent), instructionBlock("memory_sections_slot", MEMORY_SECTIONS_SLOT)];
    h.setLabel(name);
    const result = await h.host.run({ ...base, instructions: blocks.map(block => block.text), instructionBlocks: blocks }, {
      onContextManifest: (manifest) => { manifests.push({ ...manifest }); },
      onSessionDecision: (info) => { decisions.push(info); },
    });
    return { inbox, result };
  };
  return { manifests, decisions, run };
}

test("S5a editing a profile entry between two Runs keeps the Runtime session, delivers the new text, and changes only the suffix digest", async () => {
  const h = await harness();
  const entry = h.profile("发布窗口", "发布窗口是周四 oldmarker");
  const runner = blockRunner(h);
  const first = await runner.run("e1", "你好", "RECENT_CONVERSATION_CONTEXT\nfirst window");
  h.store.memory().editActive(entry.candidateId, entry.revision, "发布窗口", "发布窗口是周五 newmarker", operator);
  const second = await runner.run("e2", "再问", "RECENT_CONVERSATION_CONTEXT\nfirst window\nsecond message");
  expect(second.result.runtimeSessionId).toBe(first.result.runtimeSessionId);
  expect(runner.decisions.map(d => [d.decision, d.reason, d.memoryChange])).toEqual([
    ["created", "no_session", undefined], ["reused", "scope_unchanged", "injected_entry_edited"],
  ]);
  expect(h.serialized("e1")).toContain("oldmarker");
  expect(h.serialized("e2")).toContain("newmarker");
  const [m1, m2] = runner.manifests;
  expect(m1!.prefixDigest).toBe(m2!.prefixDigest);
  expect(m1!.suffixDigest).not.toBe(m2!.suffixDigest);
  const digestOf = (m: ContextManifest, name: string) => m.blocks.find(block => block.name === name)!.digest;
  expect(digestOf(m1!, "memory_profile")).not.toBe(digestOf(m2!, "memory_profile"));
  expect(m2!.blocks.map(block => [block.name, block.stability])).toEqual([
    ["agent_instructions", "prefix"], ["awareness", "prefix"], ["recent_conversation", "suffix"], ["memory_profile", "suffix"],
  ]);
  expect(m2!.memory).toEqual({ profile: 1, retrieval: 0 });
}, 60_000);

test("S5a a retired memory entry between two Runs does not rotate the session and is absent from the second manifest and request", async () => {
  const h = await harness();
  const keep = h.profile("保留", "保留条目 keepmarker");
  const gone = h.profile("退休", "退休条目 retiredmarker");
  const runner = blockRunner(h);
  const first = await runner.run("r1", "你好", "RECENT_CONVERSATION_CONTEXT\nfirst");
  expect(runner.manifests[0]!.memory.profile).toBe(2);
  h.store.memory().retire(gone.candidateId, operator);
  const second = await runner.run("r2", "再问", "RECENT_CONVERSATION_CONTEXT\nfirst\nsecond");
  expect(second.result.runtimeSessionId).toBe(first.result.runtimeSessionId);
  expect(runner.decisions[1]).toMatchObject({ decision: "reused", reason: "scope_unchanged", memoryChange: "injected_entry_retired" });
  expect(runner.manifests[1]!.memory.profile).toBe(1);
  expect(h.serialized("r2")).toContain("keepmarker");
  expect(h.serialized("r2")).not.toContain("retiredmarker");
  expect(keep.candidateId).not.toBe(gone.candidateId);
}, 60_000);
