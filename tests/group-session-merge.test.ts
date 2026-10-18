// Step 5 of the unified harness/memory design (5.2): a group's shared-identity Runtime session is keyed by the
// installation, and members' Runs run in parallel inside it. These tests drive the dispatcher with the fixture
// Runtime and the real RuntimeHost against a stubbed Runtime handle; the in-process Runtime half is in
// tests/group-session-merge-runtime.test.ts (one bun invocation per file).
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { instructionBlock, type ContextManifest } from "../src/domain.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";
import { GROUP_SESSION_MAX_PARALLEL_RUNS, groupSessionMode } from "../src/config/group-session.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Dispatcher, conversationSessionScopeId, legacySenderSessionScopeId, scopeKind } from "../src/dispatch/dispatcher.ts";
import { RuntimeHost, type GenericRunInput, type RuntimeSessionDecision } from "../src/runtime/runtime-host.ts";
import { Registry, type InboxRunAdmission } from "../src/storage/registry.ts";
import { PersonalTraceStore } from "../src/trace/trace-store.ts";
import { disposeDispatchFixtures, makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const roots: string[] = [];
const savedMode = process.env["VOXLOOM_GROUP_SESSION_MODE"];
beforeEach(() => { delete process.env["VOXLOOM_GROUP_SESSION_MODE"]; });
afterEach(async () => {
  if (savedMode === undefined) delete process.env["VOXLOOM_GROUP_SESSION_MODE"];
  else process.env["VOXLOOM_GROUP_SESSION_MODE"] = savedMode;
  await disposeDispatchFixtures();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tracedWorld(options: { runtime?: object } = {}) {
  const f = makeDispatchFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-group-merge-")));
  roots.push(root);
  const paths = resolvePaths(root);
  const traces = new PersonalTraceStore(root);
  const installation = f.bind("group-a", "Claudia", "Answer");
  const runtime = options.runtime === undefined ? f.runtime : Object.assign(f.runtime, options.runtime);
  const traceOf = (inboxId: string) => traces.readFrom({ ownerKind: "installation", ownerId: installation.installationId, fileId: inboxId }).steps;
  return { f, paths, traces, installation, runtime, traceOf, make: (extra: Record<string, unknown> = {}) => new Dispatcher({ ...f.dependencies, runtime, paths, trace: traces, ...extra } as never) };
}

// ---- configuration -------------------------------------------------------------------------------------------

test("the session mode is an operator switch: shared by default, per_sender as rollback, anything else is refused", () => {
  expect(groupSessionMode({})).toBe("shared");
  expect(groupSessionMode({ VOXLOOM_GROUP_SESSION_MODE: "" })).toBe("shared");
  expect(groupSessionMode({ VOXLOOM_GROUP_SESSION_MODE: "per_sender" })).toBe("per_sender");
  expect(() => groupSessionMode({ VOXLOOM_GROUP_SESSION_MODE: "sometimes" })).toThrow("unknown VOXLOOM_GROUP_SESSION_MODE");
  expect(GROUP_SESSION_MAX_PARALLEL_RUNS).toBe(4);
});

test("scope ids: groups share one key, direct conversations stay per sender, public-read keeps its suffix, the foreground pattern matches", () => {
  const FOREGROUND = /^[^:]+:foreground(?::|$)/u; // runtime-host.ts FOREGROUND_SCOPE
  expect(conversationSessionScopeId("i1", "alice", "group", true)).toBe("i1:foreground");
  expect(conversationSessionScopeId("i1", "alice", "group", false)).toBe("i1:foreground:alice");
  expect(conversationSessionScopeId("i1", "alice", "direct", true)).toBe("i1:foreground:alice");
  expect(conversationSessionScopeId("i1", "alice")).toBe("i1:foreground:alice");
  expect(legacySenderSessionScopeId("i1", "alice")).toBe("i1:foreground:alice");
  for (const scope of ["i1:foreground", "i1:foreground:alice", "i1:foreground:public-read", "i1:foreground:alice:public-read"]) expect(FOREGROUND.test(scope)).toBe(true);
  expect(scopeKind("i1:foreground", "i1")).toBe("installation");
  expect(scopeKind("i1:foreground:alice", "i1")).toBe("sender");
  expect(scopeKind("i1:foreground:public-read", "i1")).toBe("public_read");
});

// ---- hard gate 1 ---------------------------------------------------------------------------------------------

test("A, B and C in one group: one Runtime session scope, each Run keeps its asker and grant, and the third window is deduped for both earlier runs", async () => {
  const h = tracedWorld();
  const dispatcher = h.make();
  const a = h.f.acceptMention("group-a", "m-a", "A 的问题", "alice");
  await dispatcher.tick(1_000);
  const b = h.f.acceptMention("group-a", "m-b", "B 的问题", "bob");
  await dispatcher.tick(1_001);
  const scope = conversationSessionScopeId(h.installation.installationId, "alice", "group");
  // Register the session the way the host would, so the next Run can see which messages it already holds.
  h.f.registry.recordRuntimeSession({ sessionScopeId: scope, createdInstructionRevision: 1, repositoryId: "repo", runtimeSessionId: `session:${scope}`,
    requestedCapabilitiesDigest: "caps", repositoryRootDigest: "root", generation: 1, createdAt: 1, updatedAt: 1,
    boundEpoch: h.installation.bindingEpoch, invalidatedAt: null, maxParallelRuns: GROUP_SESSION_MAX_PARALLEL_RUNS });
  const c = h.f.acceptMention("group-a", "m-c", "C 的问题", "carol");
  await dispatcher.tick(1_002);

  const calls = h.f.runtime.calls;
  expect(calls.map(call => call.correlationId)).toEqual([a, b, c]);
  expect(new Set(calls.map(call => call.sessionScopeId))).toEqual(new Set([scope]));
  expect(calls.map(call => call.askerSubjectId)).toEqual(["alice", "bob", "carol"]);
  expect(calls.map(call => call.sessionConcurrency)).toEqual([4, 4, 4]);
  expect(calls.map(call => call.hostGrant?.senderId)).toEqual(["alice", "bob", "carol"]);

  const third = calls[2]!;
  const view = third.recentConversation!;
  expect(view.full).toContain("A 的问题");
  expect(view.full).toContain("B 的问题");
  expect(view.deduped!.runtimeSessionId).toBe(`session:${scope}`);
  // The Runtime session already holds both earlier Runs: neither appears in the deduped window, and all their messages are listed as held.
  expect(view.deduped!.text ?? "").not.toContain("A 的问题");
  expect(view.deduped!.text ?? "").not.toContain("B 的问题");
  const held = (third.sessionWindow ?? []).filter(message => message.runtimeRunId === `run:${a}` || message.runtimeRunId === `run:${b}`).map(message => message.messageId);
  expect(held.length).toBeGreaterThanOrEqual(2);
  expect(new Set((third.sessionWindow ?? []).map(message => message.runtimeRunId).filter(run => run !== null))).toEqual(new Set([`run:${a}`, `run:${b}`]));
  for (const messageId of held) expect(view.deduped!.excludedMessageIds).toContain(messageId);

  const session = h.traceOf(c).find(step => step.kind === "runtime.session");
  // The fixture Runtime does not report session decisions; the dispatcher still labels the key it chose.
  expect(session === undefined || (session.detail as { scope: string }).scope === "installation").toBe(true);
});

// ---- hard gate 2 (dispatcher wiring; the real Runtime half is in the runtime file) ----------------------------

test("A's pending question does not block B: B starts a new Run in the same scope with other_asker_excluded; A's next message answers it", async () => {
  const asked: Array<{ scope: string; asker: string | undefined }> = [];
  const h = tracedWorld({
    runtime: {
      async hasPendingQuestion(scope: string, _correlationId?: string, _epoch?: number, asker?: string) {
        asked.push({ scope, asker });
        return asker === "alice" && !scope.endsWith(":alice");
      },
      takeQuestionMatch() {
        const last = asked.at(-1)!;
        return last.asker === "alice"
          ? { matched: true, reason: "bound_to_sender", excluded: 0 }
          : { matched: false, reason: "other_asker_excluded", excluded: 1 };
      },
    },
  });
  const dispatcher = h.make();
  const scope = conversationSessionScopeId(h.installation.installationId, "alice", "group");
  const bobInbox = h.f.acceptMention("group-a", "m-bob", "bob 的新问题", "bob");
  await dispatcher.tick(1_000);
  const aliceInbox = h.f.acceptMention("group-a", "m-alice", "A 的回答", "alice");
  await dispatcher.tick(1_001);

  expect(h.f.runtime.calls.map(call => [call.correlationId, call.sessionScopeId, call.askerSubjectId])).toEqual([
    [bobInbox, scope, "bob"], [aliceInbox, scope, "alice"],
  ]);
  const match = (inboxId: string) => h.traceOf(inboxId).filter(step => step.kind === "question.match").map(step => step.detail);
  expect(match(bobInbox)).toEqual([{ matched: false, reason: "other_asker_excluded", excluded: 1, scope: "installation" }]);
  expect(match(aliceInbox)).toEqual([{ matched: true, reason: "bound_to_sender", excluded: 0, scope: "installation" }]);
});

// ---- hard gate 3 ---------------------------------------------------------------------------------------------

test("a private task from the group never reaches the shared session, and its text is not in another member's window", async () => {
  const f = makeDispatchFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-group-private-")));
  roots.push(root);
  const paths = resolvePaths(root);
  const installation = f.bind("conv", "Assistant", "Answer", { conversationKind: "group" });
  const connection = f.registry.getConnection("c1")!;
  const callback = (msgId: string, staff: string, text: string) => normalizeDingTalkCallback("c1", JSON.stringify({
    conversationType: "2", conversationId: "conv", msgId, senderStaffId: staff, senderId: `open-${staff}`,
    senderCorpId: "corp-1", senderNick: staff, msgtype: "text", text: { content: text }, isInAtList: true,
  }), 1, connection).event;
  const intents: unknown[] = [];
  const dispatcher = new Dispatcher({
    ...f.dependencies, paths,
    privateTaskIntake: { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, port: {
      inspectSender: (input: { sender: { subjectId: string } }) => ({ bound: input.sender.subjectId === "staff-1", personalExecution: true, services: [] }) as never,
      async submit(input: never) { intents.push(input); return { created: true, intakeId: `intake-${intents.length}` }; },
    } },
  } as never);
  const secret = "我的私人任务-不要泄露";
  f.registry.acceptEvent(callback("p-1", "staff-1", secret));
  await dispatcher.tick();
  expect(intents).toHaveLength(1);
  expect(f.runtime.calls).toHaveLength(0);
  f.registry.acceptEvent(callback("p-2", "staff-9", "公开问题"));
  await dispatcher.tick();

  expect(f.runtime.calls).toHaveLength(1);
  const shared = f.runtime.calls[0]!;
  // The open member runs on the public-read variant of the group key; the registered member's task used no Runtime session at all.
  expect(shared.sessionScopeId).toBe(`${installation.installationId}:foreground:public-read`);
  expect(shared.sessionConcurrency).toBe(4);
  expect(shared.instructions.join("\n")).not.toContain(secret);
  expect((shared.sessionWindow ?? []).length).toBe(0);
  expect(shared.recentConversation?.full ?? "").not.toContain(secret);
});

// ---- hard gate 4: rollback -----------------------------------------------------------------------------------

test("rollback: with per_sender the keys are per sender again and no concurrency is requested", async () => {
  process.env["VOXLOOM_GROUP_SESSION_MODE"] = "per_sender";
  const h = tracedWorld();
  const dispatcher = h.make();
  h.f.acceptMention("group-a", "m-a", "A", "alice");
  await dispatcher.tick(1_000);
  h.f.acceptMention("group-a", "m-b", "B", "bob");
  await dispatcher.tick(1_001);
  expect(h.f.runtime.calls.map(call => call.sessionScopeId)).toEqual([
    `${h.installation.installationId}:foreground:alice`, `${h.installation.installationId}:foreground:bob`,
  ]);
  expect(h.f.runtime.calls.map(call => call.sessionConcurrency)).toEqual([undefined, undefined]);
  expect(h.f.runtime.calls.map(call => call.askerSubjectId)).toEqual(["alice", "bob"]);
});

test("an older Runtime without session_concurrency keeps per-sender keys and says so once", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const h = tracedWorld({ runtime: { capabilities: { sessionConcurrency: false } } });
    const dispatcher = h.make();
    h.f.acceptMention("group-a", "m-a", "A", "alice");
    await dispatcher.tick(1_000);
    h.f.acceptMention("group-a", "m-b", "B", "bob");
    await dispatcher.tick(1_001);
    expect(h.f.runtime.calls.map(call => call.sessionScopeId)).toEqual([
      `${h.installation.installationId}:foreground:alice`, `${h.installation.installationId}:foreground:bob`,
    ]);
    expect(h.f.runtime.calls.every(call => call.sessionConcurrency === undefined)).toBe(true);
    expect(warn.mock.calls.filter(call => String(call[0]).includes("session_concurrency"))).toHaveLength(1);
  } finally { warn.mockRestore(); }
});

test("a question asked under the old per-sender key is still answered in that session after the merge (read-only fallback)", async () => {
  const asked: string[] = [];
  const h = tracedWorld();
  const legacyScope = legacySenderSessionScopeId(h.installation.installationId, "alice");
  Object.assign(h.f.runtime, {
    async hasPendingQuestion(scope: string) { asked.push(scope); return scope === legacyScope; },
    takeQuestionMatch() { return { matched: true, reason: "bound_to_sender", excluded: 0 }; },
  });
  const dispatcher = h.make();
  const inbox = h.f.acceptMention("group-a", "m-a", "旧问题的回答", "alice");
  await dispatcher.tick(1_000);

  const shared = conversationSessionScopeId(h.installation.installationId, "alice", "group");
  expect(asked).toEqual([shared, legacyScope]);
  const call = h.f.runtime.calls[0]!;
  // The reply goes to the old session; nothing new is created under the old key and it is not rotated to the group key.
  expect(call).toMatchObject({ correlationId: inbox, sessionScopeId: legacyScope, allowQuestionReply: true });
  expect(call.sessionConcurrency).toBeUndefined();
  expect(h.traceOf(inbox).filter(step => step.kind === "question.match").map(step => (step.detail as { scope: string }).scope)).toEqual(["installation", "legacy_sender"]);
});

test("M6 rollback: with per_sender a pending question of alice in the shared session is answered there; bob's message does not", async () => {
  process.env["VOXLOOM_GROUP_SESSION_MODE"] = "per_sender";
  const h = tracedWorld();
  const installationId = h.installation.installationId;
  const sharedScope = `${installationId}:foreground`;
  const asked: Array<{ scope: string; asker: string | undefined }> = [];
  Object.assign(h.f.runtime, {
    // The shared session holds a question of alice's Run (the Run's asker is the authority).
    async hasPendingQuestion(scope: string, _id?: string, _epoch?: number, asker?: string) {
      asked.push({ scope, asker });
      return scope === sharedScope && asker === "alice";
    },
    takeQuestionMatch() { return { matched: true, reason: "run_asker", excluded: 0 }; },
  });
  const dispatcher = h.make();
  const aliceInbox = h.f.acceptMention("group-a", "m-a", "格式 A", "alice");
  await dispatcher.tick(1_000);
  const bobInbox = h.f.acceptMention("group-a", "m-b", "我也问一个", "bob");
  await dispatcher.tick(1_001);

  // Primary (per-sender key) first, then the shared key read-only.
  expect(asked).toEqual([
    { scope: `${installationId}:foreground:alice`, asker: "alice" }, { scope: sharedScope, asker: "alice" },
    { scope: `${installationId}:foreground:bob`, asker: "bob" }, { scope: sharedScope, asker: "bob" },
  ]);
  const [alice, bob] = h.f.runtime.calls;
  expect(alice).toMatchObject({ correlationId: aliceInbox, sessionScopeId: sharedScope, allowQuestionReply: true, sessionConcurrency: GROUP_SESSION_MAX_PARALLEL_RUNS });
  expect(bob).toMatchObject({ correlationId: bobInbox, sessionScopeId: `${installationId}:foreground:bob` });
  expect(bob!.sessionConcurrency).toBeUndefined();
  expect(h.traceOf(aliceInbox).filter(step => step.kind === "question.match").map(step => (step.detail as { scope: string }).scope)).toEqual(["sender", "shared_alternate"]);
});

test("M6 mirror: in shared mode a question left in alice's per-sender session is still answered there", async () => {
  const h = tracedWorld();
  const installationId = h.installation.installationId;
  const legacyScope = legacySenderSessionScopeId(installationId, "alice");
  Object.assign(h.f.runtime, {
    async hasPendingQuestion(scope: string, _id?: string, _epoch?: number, asker?: string) { return scope === legacyScope && asker === "alice"; },
    takeQuestionMatch() { return { matched: true, reason: "unbound_legacy", excluded: 0 }; },
  });
  const dispatcher = h.make();
  h.f.acceptMention("group-a", "m-a", "格式 A", "alice");
  await dispatcher.tick(1_000);
  h.f.acceptMention("group-a", "m-b", "bob asks", "bob");
  await dispatcher.tick(1_001);
  expect(h.f.runtime.calls.map(call => call.sessionScopeId)).toEqual([legacyScope, `${installationId}:foreground`]);
});

// ---- hard gate 5: replay uses the recorded session -------------------------------------------------------------

test("an in-flight inbox replays against the session its frozen admission recorded, never the recomputed key", async () => {
  const h = tracedWorld();
  const legacyScope = legacySenderSessionScopeId(h.installation.installationId, "alice");
  const inbox = h.f.acceptMention("group-a", "m-a", "重放", "alice");
  const agent = h.f.registry.resolveInstallationAgent(h.installation)!;
  const admission: InboxRunAdmission = {
    inboxId: inbox, installationId: h.installation.installationId, bindingEpoch: h.installation.bindingEpoch, agentId: agent.agentId, agentRevision: agent.revision,
    sessionScopeId: legacyScope, runtimeSessionId: "session-old", clientRequestId: `voxloom:${inbox}`, frozenAt: 1, acceptedRunId: null, acceptedAt: null,
    allowQuestionReply: false, legacy: false, sourceForgetEpoch: null, admissionFormat: "m4", admissionSeq: null, submitManifest: null,
  };
  Object.assign(h.f.runtime, { async prepareForegroundReplay() { return admission; } });
  const dispatcher = h.make();
  await dispatcher.tick(1_000);
  const call = h.f.runtime.calls[0]!;
  expect(call.sessionScopeId).toBe(legacyScope);
  expect(call.sessionConcurrency).toBeUndefined();
});

// ---- RuntimeHost against a stubbed Runtime handle ----------------------------------------------------------------

function stubHost(registry: Registry, paths: ReturnType<typeof resolvePaths>, options: { sessionConcurrency?: boolean; echoConcurrency?: boolean } = {}) {
  const created: Record<string, unknown>[] = [];
  const submissions: Record<string, unknown>[] = [];
  const receipts = new Map<string, { runId: string; sessionId: string }>();
  const runFor = (runId: string) => {
    const entry = [...receipts].find(([, value]) => value.runId === runId)!;
    return { run_id: runId, session_id: entry[1].sessionId, client_request_id: entry[0], mcp_scope: { schema_version: "flyclaw.runtime.mcp-scope.v1", server_ids: [] } };
  };
  const handle = {
    async dispatch(method: string, params: Record<string, unknown>) {
      if (method === "runtime.coding.lookup_submission") {
        const entry = receipts.get(String(params.client_request_id));
        if (entry !== undefined && entry.sessionId === params.session_id) return { status: 200, payload: { ok: true, result: { receipt: { run_id: entry.runId }, run: runFor(entry.runId) } } };
        return { status: 404, payload: { ok: false, error: { code: "not_found" } } };
      }
      const result = method === "runtime.coding.capabilities"
        ? { lifecycle_capabilities: { session_concurrency: options.sessionConcurrency !== false }, runtime_protocol_capabilities: ["runtime.mcp-scope.v1"], mcp_scope_capability: {
          schema_version: "flyclaw.runtime.mcp-scope.v1", max_servers: 64, max_server_id_length: 128,
          empty_selection: "deny_all", unscoped_run_scoped_servers: "hidden", child_scope: "inherit_or_narrow" } }
        : method === "runtime.coding.mcp_status"
          ? { inventory: { schema_version: "flyclaw.runtime.mcp-inventory.v1", complete: true, total: 0, servers: [] } }
        : method === "runtime.coding.register_repository" ? { repository: { repository_id: "repo-g" } }
        : method === "runtime.coding.create_session"
          ? (() => {
            created.push(params);
            const limit = (params.concurrency as { max_parallel_runs?: number } | undefined)?.max_parallel_runs;
            return { session: { session_id: `session-${created.length}`, capability_defaults: ["read"],
              ...(limit !== undefined && limit > 1 && options.echoConcurrency !== false ? { concurrency: { max_parallel_runs: limit } } : {}) } };
          })()
        : method === "runtime.coding.questions" ? { questions: [] }
        : method === "runtime.coding.submit_run"
          ? (() => { submissions.push(params); const runId = `run-g-${submissions.length}`; receipts.set(String(params.client_request_id), { runId, sessionId: String(params.session_id) }); return { receipt: { run_id: runId }, run: runFor(runId) }; })()
        : method === "runtime.coding.get_run" ? { run: runFor(String(params.run_id)), task: { status: "completed", message: "回答", error: "" } }
        : (() => { throw new Error(`Unexpected Runtime dispatch: ${method}`); })();
      return { status: 200, payload: { ok: true, result } };
    },
    async *followRunEvents() {},
    async close() {},
  };
  const host = Reflect.construct(RuntimeHost, [handle, { paths, sessionStore: registry }, undefined, null]) as RuntimeHost;
  host.capabilities.sessionConcurrency = options.sessionConcurrency !== false;
  return { host, created, submissions, receipts };
}

function hostInput(correlationId: string, scope: string, extra: Partial<GenericRunInput> = {}): GenericRunInput {
  return { correlationId, sessionScopeId: scope, workspaceId: "ws-g", instructionRevision: 1, requestedCapabilities: ["read"],
    instructions: ["回答"], modelId: "fixture:model", message: "你好", ...extra };
}

function hostWorld(options: Parameters<typeof stubHost>[2] = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-group-host-")));
  roots.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const stub = stubHost(registry, paths, options);
  return { ...stub, registry, paths, close: async () => { await stub.host.close(); registry.close(); } };
}

test("the shared session is created with concurrency, recorded, and rotated with concurrency_changed when the ceiling changes", async () => {
  const w = hostWorld();
  const decisions: RuntimeSessionDecision[] = [];
  const options = { onSessionDecision: (info: RuntimeSessionDecision) => { decisions.push(info); } };
  const scope = "inst-g:foreground";
  try {
    await w.host.run(hostInput("g-1", scope, { sessionConcurrency: 4, askerSubjectId: "alice" }), options);
    expect(w.created[0]!.concurrency).toEqual({ max_parallel_runs: 4 });
    expect(w.registry.getRuntimeSession(scope)!.maxParallelRuns).toBe(4);
    await w.host.run(hostInput("g-2", scope, { sessionConcurrency: 4, askerSubjectId: "bob" }), options);
    expect(decisions.map(d => [d.decision, d.reason, d.maxParallelRuns])).toEqual([["created", "no_session", 4], ["reused", "scope_unchanged", 4]]);
    // Same session id for two askers, each submission carrying its own asker.
    expect(w.submissions.map(s => s.session_id)).toEqual(["session-1", "session-1"]);
    expect(w.submissions.map(s => s.asker_subject_id)).toEqual(["alice", "bob"]);
    // 4 -> 2 and 2 -> none both rotate.
    await w.host.run(hostInput("g-3", scope, { sessionConcurrency: 2, askerSubjectId: "alice" }), options);
    await w.host.run(hostInput("g-4", scope, { askerSubjectId: "alice" }), options);
    expect(decisions.slice(2).map(d => [d.decision, d.reason, d.maxParallelRuns, d.generation])).toEqual([
      ["replaced", "concurrency_changed", 2, 2], ["replaced", "concurrency_changed", null, 3],
    ]);
    expect(w.created[2]).not.toHaveProperty("concurrency");
    expect(w.registry.getRuntimeSession(scope)!.maxParallelRuns ?? null).toBeNull();
  } finally { await w.close(); }
});

test("two members' first messages arriving together create the group session once", async () => {
  const w = hostWorld();
  try {
    const [a, b] = await Promise.all([
      w.host.run(hostInput("c-a", "inst-g:foreground", { sessionConcurrency: 4, askerSubjectId: "alice" })),
      w.host.run(hostInput("c-b", "inst-g:foreground", { sessionConcurrency: 4, askerSubjectId: "bob" })),
    ]);
    expect(w.created).toHaveLength(1);
    expect(a.runtimeSessionId).toBe(b.runtimeSessionId);
    expect(w.submissions.map(s => s.asker_subject_id).sort()).toEqual(["alice", "bob"]);
  } finally { await w.close(); }
});

test("a per_sender -> shared change is a different key (a new session), and the old per-sender session is left alone", async () => {
  const w = hostWorld();
  try {
    const old = await w.host.run(hostInput("g-old", "inst-g:foreground:alice", { askerSubjectId: "alice" }));
    const merged = await w.host.run(hostInput("g-new", "inst-g:foreground", { sessionConcurrency: 4, askerSubjectId: "alice" }));
    expect(merged.runtimeSessionId).not.toBe(old.runtimeSessionId);
    expect(w.registry.getRuntimeSession("inst-g:foreground:alice")!.runtimeSessionId).toBe(old.runtimeSessionId);
    expect(w.registry.getRuntimeSession("inst-g:foreground:alice")!.maxParallelRuns ?? null).toBeNull();
  } finally { await w.close(); }
});

test("a Runtime that does not echo the requested ceiling, or does not advertise it, fails closed", async () => {
  const silent = hostWorld({ echoConcurrency: false });
  try {
    await expect(silent.host.run(hostInput("g-1", "inst-g:foreground", { sessionConcurrency: 4 }))).rejects.toThrow("concurrency");
  } finally { await silent.close(); }
  const old = hostWorld({ sessionConcurrency: false });
  try {
    await expect(old.host.run(hostInput("g-1", "inst-g:foreground", { sessionConcurrency: 4 }))).rejects.toThrow("does not support session concurrency");
    expect(old.created).toHaveLength(0);
  } finally { await old.close(); }
});

test("authority: each Run's submit carries its own asker; a Run without one (routine, personal) omits it", async () => {
  const w = hostWorld();
  try {
    await w.host.run(hostInput("a-1", "inst-g:foreground", { sessionConcurrency: 4, askerSubjectId: "alice" }));
    await w.host.run(hostInput("a-2", "inst-g:foreground", { sessionConcurrency: 4, askerSubjectId: "bob" }));
    await w.host.run(hostInput("a-3", "inst-g:foreground:alice"));
    expect(w.submissions.map(s => s.asker_subject_id)).toEqual(["alice", "bob", undefined]);
    expect(w.submissions[2]).not.toHaveProperty("asker_subject_id");
  } finally { await w.close(); }
});

test("an in-flight admission frozen under the per-sender key replays against its recorded session, even when the input names the shared key", async () => {
  const world = tracedWorld();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-group-replay-")));
  roots.push(root);
  const paths = resolvePaths(root);
  const registry = world.f.registry;
  const stub = stubHost(registry, paths);
  const legacyScope = legacySenderSessionScopeId(world.installation.installationId, "alice");
  const agent = registry.resolveInstallationAgent(world.installation)!;
  const inbox = world.f.acceptMention("group-a", "m-replay", "重放", "alice");
  registry.recordRuntimeSession({ sessionScopeId: legacyScope, createdInstructionRevision: 1, repositoryId: "repo-g", runtimeSessionId: "session-old",
    requestedCapabilitiesDigest: "caps", repositoryRootDigest: "root", generation: 1, createdAt: 1, updatedAt: 1,
    boundEpoch: world.installation.bindingEpoch, invalidatedAt: null });
  registry.freezeInboxRunAdmission({ inboxId: inbox, installationId: world.installation.installationId, bindingEpoch: world.installation.bindingEpoch, agentId: agent.agentId,
    agentRevision: agent.revision, sessionScopeId: legacyScope, runtimeSessionId: "session-old", clientRequestId: `voxloom:${inbox}` });
  // The Runtime accepted it before the restart.
  stub.receipts.set(`voxloom:${inbox}`, { runId: "run-old", sessionId: "session-old" });
  try {
    const frozen = await stub.host.prepareForegroundReplay(inbox);
    expect(frozen).toMatchObject({ sessionScopeId: legacyScope, runtimeSessionId: "session-old", acceptedRunId: "run-old" });
    const result = await stub.host.run(hostInput(inbox, conversationSessionScopeId(world.installation.installationId, "alice", "group", true), {
      agentId: agent.agentId, instructionRevision: agent.revision, sessionConcurrency: 4, askerSubjectId: "alice",
    }));
    expect(result.runtimeSessionId).toBe("session-old");
    expect(result.runtimeRunId).toBe("run-old");
    expect(stub.created).toHaveLength(0);
    expect(stub.submissions).toHaveLength(0);
  } finally { await stub.host.close(); }
});

test("a legacy per-sender session's pending question is answered through its own session, and the group key is never created for it", async () => {
  const w = hostWorld();
  try {
    // Seed a per-sender session record the way the old layout left it, with a pending question in the Runtime.
    w.registry.recordRuntimeSession({ sessionScopeId: "inst-g:foreground:alice", createdInstructionRevision: 1, repositoryId: "repo-g", runtimeSessionId: "session-old",
      requestedCapabilitiesDigest: "caps", repositoryRootDigest: "root", generation: 1, createdAt: 1, updatedAt: 1, boundEpoch: null, invalidatedAt: null });
    expect(await w.host.hasPendingQuestion("inst-g:foreground", "c-1", undefined, "alice")).toBe(false);
    expect(w.registry.getRuntimeSession("inst-g:foreground")).toBeNull();
    expect(w.created).toHaveLength(0);
  } finally { await w.close(); }
});


// ---- S5a: Run-level isolation inside the shared session --------------------------------------------------------

test("S5a members in the shared session share the stable prefix digest and differ only where their inputs differ; one member's grant never reaches the other's manifest", async () => {
  const w = hostWorld();
  const manifests: ContextManifest[] = [];
  const options = { onContextManifest: (manifest: ContextManifest) => { manifests.push(JSON.parse(JSON.stringify(manifest)) as ContextManifest); } };
  const scope = "inst-g:foreground";
  const member = (inbox: string, sender: string, recent: string, extra: Partial<GenericRunInput> = {}) => {
    const blocks = [
      instructionBlock("agent_instructions", "回答"), instructionBlock("conversation_identity", "群对话身份"),
      instructionBlock("recent_conversation", recent), instructionBlock("member_settings", `设置:${sender}`),
    ];
    return hostInput(inbox, scope, {
      instructions: blocks.map(block => block.text), instructionBlocks: blocks, sessionConcurrency: 4, askerSubjectId: sender,
      hostGrant: { source: "conversation", sourceId: inbox, installationId: "inst-g", senderId: sender, senderDisplayName: `${sender}-name`, requestText: `${sender} 的私密请求` },
      ...extra,
    });
  };
  try {
    const guarded = { incompleteTurn: true, language: false, fragmentary: false, emptyDeliveryWording: false, conversationCollapse: false };
    const a = await w.host.run(member("iso-a", "alice", "RECENT\nalice 说话", { textGuards: guarded }), options);
    const b = await w.host.run(member("iso-b", "bob", "RECENT\nalice 说话\nbob 说话"), options);
    const c = await w.host.run(member("iso-c", "alice", "RECENT\nalice 说话\nbob 说话\nalice 又说", { textGuards: guarded }), options);
    expect(new Set([a.runtimeSessionId, b.runtimeSessionId, c.runtimeSessionId]).size).toBe(1);
    const [ma, mb, mc] = manifests as [ContextManifest, ContextManifest, ContextManifest];
    // Stable prefix is identical for every member; the per-Run suffix differs.
    expect(mb.prefixDigest).toBe(ma.prefixDigest);
    expect(mc.prefixDigest).toBe(ma.prefixDigest);
    expect(new Set([ma.suffixDigest, mb.suffixDigest, mc.suffixDigest]).size).toBe(3);
    // Same requested capabilities -> same digest; text guards differ exactly where the inputs differ.
    expect(mb.capabilitiesDigest).toBe(ma.capabilitiesDigest);
    expect([ma.textGuards, mb.textGuards, mc.textGuards]).toEqual([["incompleteTurn"], [], ["incompleteTurn"]]);
    expect(w.submissions.map(s => s.asker_subject_id)).toEqual(["alice", "bob", "alice"]);
    // A member's grant material (sender, name, request text) never appears in the manifest of the other member's Run.
    const text = (manifest: ContextManifest) => JSON.stringify(manifest);
    expect(text(ma)).not.toContain("bob");
    expect(text(mb)).not.toContain("alice");
    expect(text(mb)).not.toContain("私密请求");
    // The persisted manifests carry the same split.
    expect(w.registry.getRunContextManifest("iso-b")?.prefixDigest).toBe(ma.prefixDigest);
  } finally { await w.close(); }
});

test("S5a the manifest is the assembly contract: instructions that disagree with their blocks are refused, and the sent list is prefix-then-suffix", async () => {
  const w = hostWorld();
  try {
    const blocks = [instructionBlock("agent_instructions", "回答"), instructionBlock("recent_conversation", "窗口"), instructionBlock("conversation_identity", "身份")];
    // Instructions listed in a different order than the blocks (a caller bug) never reach the Runtime.
    await expect(w.host.run(hostInput("k-1", "inst-g:foreground", { instructions: ["回答", "身份", "窗口"], instructionBlocks: blocks }))).rejects.toThrow("differ from their instructionBlocks");
    expect(w.submissions).toHaveLength(0);
    // Callers that hand blocks in suffix-before-prefix order but with matching instructions are re-ordered by the host.
    await w.host.run(hostInput("k-2", "inst-g:foreground", { instructions: blocks.map(block => block.text), instructionBlocks: blocks }));
    const sent = w.submissions[0]!.instructions as string[];
    expect(sent.indexOf("身份")).toBeLessThan(sent.indexOf("窗口"));
    expect(sent[0]).toBe("回答");
  } finally { await w.close(); }
});
