// Hard preconditions (design §5.2) for merging group Runtime sessions from per-sender to per-installation.
//
// Covered elsewhere (referenced, not repeated):
//  - Route switching (registered sender -> self_task, unregistered -> shared_read): tests/dispatcher-shared-mcp.test.ts
//    ("a registered sender runs as themselves", "a group run leaves an installation trace ... route.decided" and
//    "a message handed to the private-task path ... run.handoff"). This file adds the missing asker assertion in the
//    shared_read run ("an open sender's group request mounts the shared grant ...").
//  - Revocation: tests/dispatcher-shared-mcp.test.ts "the guard revokes after the share list is cleared or the
//    conversation is rebound" and the changed-access / changed-configuration cases prove tool calls fail after revocation.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";

import { resolvePaths } from "../src/config/paths.ts";
import { Dispatcher, conversationSessionScopeId } from "../src/dispatch/dispatcher.ts";
import { instructionBlock, type ContextManifest } from "../src/domain.ts";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { PersonalTraceStore } from "../src/trace/trace-store.ts";
import { disposeDispatchFixtures, makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const roots: string[] = [];
afterEach(async () => {
  await disposeDispatchFixtures();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tracedDispatcher() {
  const f = makeDispatchFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-merge-pre-")));
  roots.push(root);
  const paths = resolvePaths(root);
  const traces = new PersonalTraceStore(root);
  const installation = f.bind("group-a", "Claudia", "Answer");
  const traceOf = (inboxId: string) => traces.readFrom({ ownerKind: "installation", ownerId: installation.installationId, fileId: inboxId }).steps;
  return { f, paths, traces, installation, traceOf, make: (extra: Record<string, unknown> = {}) => new Dispatcher({ ...f.dependencies, paths, trace: traces, ...extra } as never) };
}

// 1. The requester is frozen on the run input at submit.
test("the run input carries the requester frozen at submit; a later message from another sender does not change it", async () => {
  const h = tracedDispatcher();
  const aliceInbox = h.f.acceptMention("group-a", "m-alice", "alice asks", "alice");
  const dispatcher = h.make();
  await dispatcher.tick(1_000);
  const first = h.f.runtime.calls[0]!;
  expect(first.correlationId).toBe(aliceInbox);
  expect(first.askerSubjectId).toBe("alice");
  if (first.hostGrant !== undefined) expect(first.hostGrant.senderId).toBe("alice");
  const snapshot = JSON.stringify({ asker: first.askerSubjectId, grant: first.hostGrant?.senderId ?? null });

  h.f.acceptMention("group-a", "m-bob", "bob asks", "bob");
  await dispatcher.tick(1_001);
  const second = h.f.runtime.calls[1]!;
  expect(second.askerSubjectId).toBe("bob");
  if (second.hostGrant !== undefined) expect(second.hostGrant.senderId).toBe("bob");
  // The first run's input is unchanged by the later message.
  expect(JSON.stringify({ asker: first.askerSubjectId, grant: first.hostGrant?.senderId ?? null })).toBe(snapshot);
  // The group owns one session scope; each Run keeps its own asker.
  expect(first.sessionScopeId).toBe(conversationSessionScopeId(h.installation.installationId, "alice", "group"));
  expect(second.sessionScopeId).toBe(first.sessionScopeId);
});

// 3a. Dispatcher wiring: the asker reaches hasPendingQuestion and the match reason is traced.
test("a message from another sender does not answer a question bound to the asker, and the match is traced", async () => {
  const h = tracedDispatcher();
  const asked: Array<{ scope: string; asker: string | undefined }> = [];
  const runtime = Object.assign(h.f.runtime, {
    async hasPendingQuestion(scope: string, _correlationId?: string, _epoch?: number, asker?: string) {
      asked.push({ scope, asker });
      return asker === "alice";
    },
    takeQuestionMatch(_correlationId: string) {
      const last = asked.at(-1)!;
      return last.asker === "alice"
        ? { matched: true, reason: "bound_to_sender", excluded: 0 }
        : { matched: false, reason: "other_asker_excluded", excluded: 1 };
    },
  });
  const dispatcher = h.make({ runtime });
  const bobInbox = h.f.acceptMention("group-a", "m-bob", "继续", "bob");
  await dispatcher.tick(1_000);
  const aliceInbox = h.f.acceptMention("group-a", "m-alice", "继续", "alice");
  await dispatcher.tick(1_001);

  // Bob's check also consults the pre-merge per-sender key once (nothing pending there).
  expect(asked.map(item => item.asker)).toEqual(["bob", "bob", "alice"]);
  const match = (inboxId: string) => h.traceOf(inboxId).find(step => step.kind === "question.match")!.detail;
  expect(match(bobInbox)).toEqual({ matched: false, reason: "other_asker_excluded", excluded: 1, scope: "installation" });
  expect(match(aliceInbox)).toEqual({ matched: true, reason: "bound_to_sender", excluded: 0, scope: "installation" });
  expect(h.f.runtime.calls.map(call => call.askerSubjectId)).toEqual(["bob", "alice"]);
});

// 3b. RuntimeHost: the real binding and matching rules.
test("RuntimeHost binds a suspended question to its asker, excludes it for others and settles it on the reply", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-merge-question-"));
  roots.push(root);
  const paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1",
    providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const argumentsText = JSON.stringify({ prompt: "应解释哪个格式？" });
  const gateway = new llmGateway.ScriptedCorpusGateway([
    [
      { kind: "model.request.started", payload: { request_id: "ask" } },
      { kind: "model.tool.request.started", payload: { index: 0, call_id: "ask-call", name: "ask_user_question" } },
      { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: "ask-call", delta: argumentsText } },
      { kind: "model.tool.request.completed", payload: { index: 0, call_id: "ask-call", name: "ask_user_question", arguments: argumentsText } },
      { kind: "model.stop", payload: { reason: "tool_calls" } },
    ],
    [
      { kind: "model.request.started", payload: { request_id: "answer" } },
      { kind: "model.content.delta", payload: { delta: "已继续。" } },
      { kind: "model.stop", payload: { reason: "stop" } },
    ],
  ]);
  const registry = Registry.open(paths.registryDb);
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  const scope = "inst-q:foreground:shared";
  const input: GenericRunInput = {
    correlationId: "q-inbox", sessionScopeId: scope, workspaceId: "q-ws", instructionRevision: 1,
    requestedCapabilities: ["read"], instructions: ["回答。"], modelId: "fixture:model", message: "请解释格式。",
    allowQuestionReply: true, askerSubjectId: "alice",
  };
  try {
    const waiting = await host.run(input);
    expect(waiting.status).toBe("partial");
    const bindings = registry.listPendingQuestionBindings(waiting.runtimeSessionId);
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({ runtimeRunId: waiting.runtimeRunId, installationId: "inst-q", inboxId: "q-inbox", askerSubjectId: "alice" });

    expect(await host.hasPendingQuestion(scope, "c-bob", undefined, "bob")).toBe(false);
    expect(host.takeQuestionMatch("c-bob")).toEqual({ matched: false, reason: "other_asker_excluded", excluded: 1 });
    expect(await host.hasPendingQuestion(scope, "c-alice", undefined, "alice")).toBe(true);
    expect(host.takeQuestionMatch("c-alice")).toEqual({ matched: true, reason: "bound_to_sender", excluded: 0 });
    // No asker (legacy callers) keeps session-scope matching.
    expect(await host.hasPendingQuestion(scope)).toBe(true);

    const resumed = await host.run({ ...input, correlationId: "q-reply", message: "格式 A" });
    expect(resumed.runtimeRunId).toBe(waiting.runtimeRunId);
    expect(resumed.status).toBe("completed");
    expect(registry.listPendingQuestionBindings(waiting.runtimeSessionId)).toEqual([]);
  } finally {
    await host.close();
    registry.close();
  }
}, 30_000);

test("pending question bindings: record is idempotent, listing is per session, settling hides them", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-merge-bind-"));
  roots.push(root);
  const registry = Registry.open(resolvePaths(root).registryDb);
  try {
    const base = { installationId: "i", runtimeSessionId: "s1", inboxId: "in1" };
    registry.recordPendingQuestionBinding({ ...base, runtimeRunId: "r1", questionId: "q1", askerSubjectId: "alice", now: 5 });
    registry.recordPendingQuestionBinding({ ...base, runtimeRunId: "r1", questionId: "q1", askerSubjectId: "mallory", now: 6 });
    registry.recordPendingQuestionBinding({ ...base, runtimeSessionId: "s2", runtimeRunId: "r2", questionId: "q1", askerSubjectId: "bob" });
    expect(registry.listPendingQuestionBindings("s1").map(b => b.askerSubjectId)).toEqual(["alice"]);
    registry.settlePendingQuestionBinding("r1", "q1", 9);
    expect(registry.listPendingQuestionBindings("s1")).toEqual([]);
    expect(registry.listPendingQuestionBindings("s2")).toHaveLength(1);
  } finally { registry.close(); }
});

// 4. Effective context view.
function dedupeHost() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-merge-dedupe-"));
  roots.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const submissions: Record<string, unknown>[] = [];
  const receipts = new Map<string, string>();
  const runFor = (runId: string) => ({ run_id: runId, session_id: "session-d", client_request_id: [...receipts].find(([, id]) => id === runId)?.[0],
    mcp_scope: { schema_version: "flyclaw.runtime.mcp-scope.v1", server_ids: [] } });
  const handle = {
    async dispatch(method: string, params: Record<string, unknown>) {
      if (method === "runtime.coding.lookup_submission") {
        const runId = receipts.get(String(params.client_request_id));
        if (runId !== undefined) return { status: 200, payload: { ok: true, result: { receipt: { run_id: runId }, run: runFor(runId) } } };
        return { status: 404, payload: { ok: false, error: { code: "not_found" } } };
      }
      const result = method === "runtime.coding.capabilities"
        ? { runtime_protocol_capabilities: ["runtime.mcp-scope.v1"], mcp_scope_capability: {
          schema_version: "flyclaw.runtime.mcp-scope.v1", max_servers: 64, max_server_id_length: 128,
          empty_selection: "deny_all", unscoped_run_scoped_servers: "hidden", child_scope: "inherit_or_narrow" } }
        : method === "runtime.coding.mcp_status"
          ? { inventory: { schema_version: "flyclaw.runtime.mcp-inventory.v1", complete: true, total: 0, servers: [] } }
        : method === "runtime.coding.register_repository" ? { repository: { repository_id: "repo-d" } }
        : method === "runtime.coding.create_session" ? { session: { session_id: "session-d", capability_defaults: ["read"] } }
        : method === "runtime.coding.questions" ? { questions: [] }
        : method === "runtime.coding.submit_run"
          ? (() => { submissions.push(params); const runId = `run-d-${submissions.length}`; receipts.set(String(params.client_request_id), runId); return { receipt: { run_id: runId }, run: runFor(runId) }; })()
        : method === "runtime.coding.get_run" ? { run: runFor(String(params.run_id)), task: { status: "completed", message: "回答", error: "" } }
        : (() => { throw new Error(`Unexpected Runtime dispatch: ${method}`); })();
      return { status: 200, payload: { ok: true, result } };
    },
    async *followRunEvents() {},
    async close() {},
  };
  const host = Reflect.construct(RuntimeHost, [handle, { paths, sessionStore: registry }, undefined, null]) as RuntimeHost;
  return { host, registry, submissions, close: async () => { await host.close(); registry.close(); } };
}

const FULL = "RECENT_CONVERSATION_CONTEXT\nfull window incl. X";
const DEDUPED = "RECENT_CONVERSATION_CONTEXT\nwindow without X";

function dedupeInput(correlationId: string, deduped: NonNullable<GenericRunInput["recentConversation"]>["deduped"]): GenericRunInput {
  const blocks = [instructionBlock("agent_instructions", "你是助手"), instructionBlock("conversation_identity", "身份"), instructionBlock("recent_conversation", FULL)];
  return {
    sessionScopeId: "scope-d", workspaceId: "ws-d", instructionRevision: 1, requestedCapabilities: ["read"],
    instructions: blocks.map(block => block.text), instructionBlocks: blocks, modelId: "fixture:model", message: "你好", correlationId,
    sessionWindow: [{ messageId: "msg-X", runtimeRunId: null, direction: "inbound", bytes: 5 }],
    recentConversation: { blockName: "recent_conversation", full: FULL, deduped },
  };
}

test("a reused Runtime session gets the deduped recent_conversation; created and mismatched sessions keep the full text", async () => {
  const h = dedupeHost();
  const manifests: ContextManifest[] = [];
  const options = { onContextManifest: (manifest: ContextManifest) => { manifests.push({ ...manifest }); } };
  const deduped = { runtimeSessionId: "session-d", text: DEDUPED, excludedMessageIds: ["msg-X"] };
  try {
    // First run creates the session: the full text is sent even though a deduped variant is offered.
    await h.host.run(dedupeInput("d-1", deduped), options);
    const sent = (index: number) => h.submissions[index]!.instructions as string[];
    expect(sent(0)).toContain(FULL);
    expect(sent(0)).not.toContain(DEDUPED);
    expect(manifests[0]!.sessionWindow.dedupedMessageIds).toEqual([]);

    // Second run reuses exactly that session: the block is swapped, order is kept.
    await h.host.run(dedupeInput("d-2", deduped), options);
    expect(sent(1)).toContain(DEDUPED);
    expect(sent(1)).not.toContain(FULL);
    expect(sent(1).indexOf(DEDUPED)).toBe(sent(0).indexOf(FULL));
    expect(manifests[1]!.sessionWindow.dedupedMessageIds).toEqual(["msg-X"]);
    expect(manifests[1]!.sessionWindow.messageIds).toEqual(["msg-X"]);
    expect(manifests[1]!.blocks.find(block => block.name === "recent_conversation")!.bytes).toBe(Buffer.byteLength(DEDUPED, "utf8"));
    expect(h.registry.getRunContextManifest("d-2")!.sessionWindow.dedupedMessageIds).toEqual(["msg-X"]);

    // A deduped variant computed for another Runtime session never applies.
    await h.host.run(dedupeInput("d-3", { ...deduped, runtimeSessionId: "some-older-session" }), options);
    expect(sent(2)).toContain(FULL);
    expect(manifests[2]!.sessionWindow.dedupedMessageIds).toEqual([]);

    // Nothing left to send: the block disappears.
    await h.host.run(dedupeInput("d-4", { ...deduped, text: null }), options);
    expect(sent(3).some(text => text.startsWith("RECENT_CONVERSATION_CONTEXT"))).toBe(false);
    expect(manifests[3]!.blocks.map(block => block.name)).not.toContain("recent_conversation");

    // No deduped variant at all: byte-identical to today.
    await h.host.run(dedupeInput("d-5", null), options);
    expect(sent(4)).toEqual(sent(0));
  } finally { await h.close(); }
});

test("the dispatcher offers a deduped window excluding the messages of the current Runtime session's recent runs", async () => {
  const h = tracedDispatcher();
  const dispatcher = h.make();
  const firstInbox = h.f.acceptMention("group-a", "m-1", "第一个问题", "alice");
  await dispatcher.tick(1_000);
  const bobInbox = h.f.acceptMention("group-a", "m-bob", "bob 的插话", "bob");
  await dispatcher.tick(1_001);
  const scope = conversationSessionScopeId(h.installation.installationId, "alice", "group");
  const first = h.f.runtime.calls[0]!;
  // Register the session the way the host would, then let the next run look at it.
  h.f.registry.recordRuntimeSession({ sessionScopeId: scope, createdInstructionRevision: 1, repositoryId: "repo", runtimeSessionId: `session:${scope}`,
    requestedCapabilitiesDigest: "caps", repositoryRootDigest: "root", generation: 1, createdAt: 1, updatedAt: 1,
    boundEpoch: h.installation.bindingEpoch, invalidatedAt: null });
  expect(h.f.registry.listRecentRunsForRuntimeSession(`session:${scope}`).map(run => run.inboxId).sort()).toEqual([firstInbox, bobInbox].sort());
  h.f.acceptMention("group-a", "m-2", "第二个问题", "alice");
  await dispatcher.tick(1_002);

  const second = h.f.runtime.calls.at(-1)!;
  expect(second.sessionScopeId).toBe(scope);
  const view = second.recentConversation!;
  expect(view.blockName).toBe("recent_conversation");
  expect(view.full).toContain("第一个问题");
  expect(view.full).toContain("bob 的插话");
  expect(view.deduped).not.toBeNull();
  expect(view.deduped!.runtimeSessionId).toBe(`session:${scope}`);
  // One shared session: any member's earlier Run in it is already held by the Runtime, so both are deduped (D: intended).
  expect(view.deduped!.text ?? "").not.toContain("第一个问题");
  expect(view.deduped!.text ?? "").not.toContain("bob 的插话");
  expect(view.deduped!.excludedMessageIds.length).toBeGreaterThan(0);
  // The model-visible instructions still carry the full text until the host decides to swap.
  expect(second.instructions).toContain(view.full!);
  expect(first.recentConversation?.deduped ?? null).toBeNull();
});
