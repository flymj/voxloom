// Step 5 against the real in-process Runtime (one bun invocation per file): two members of one group run in parallel
// inside one `max_parallel_runs: 4` session, and a question from one member does not block the other.
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

type Event = { kind: string; payload: Record<string, unknown> };
const text = (delta: string): Event[] => [
  { kind: "model.request.started", payload: { request_id: "answer" } },
  { kind: "model.content.delta", payload: { delta } },
  { kind: "model.stop", payload: { reason: "stop" } },
];
const askQuestion = (prompt: string): Event[] => {
  const argumentsText = JSON.stringify({ prompt });
  return [
    { kind: "model.request.started", payload: { request_id: "ask" } },
    { kind: "model.tool.request.started", payload: { index: 0, call_id: "ask-call", name: "ask_user_question" } },
    { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: "ask-call", delta: argumentsText } },
    { kind: "model.tool.request.completed", payload: { index: 0, call_id: "ask-call", name: "ask_user_question", arguments: argumentsText } },
    { kind: "model.stop", payload: { reason: "tool_calls" } },
  ];
};

/** Picks the scripted turn by a marker in the request, optionally parking the request on a latch. */
function markerGateway(script: Array<{ marker: string; events: Event[]; park?: () => Promise<void> }>) {
  const state = { inFlight: 0, maxInFlight: 0, served: [] as string[] };
  const gateway = {
    async *astream(request: unknown) {
      const body = JSON.stringify(request);
      // Later markers win: a resumed Run still carries its first message.
      const entry = [...script].reverse().find(item => body.includes(item.marker));
      if (entry === undefined) throw new Error("unscripted model request");
      state.served.push(entry.marker);
      state.inFlight += 1;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      try {
        await entry.park?.();
        for (const event of entry.events) yield { kind: event.kind, payload: { ...event.payload } };
      } finally { state.inFlight -= 1; }
    },
  };
  return { gateway, state };
}

async function startHost(gateway: unknown) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-group-runtime-"));
  roots.push(root);
  const paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1",
    providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const registry = Registry.open(paths.registryDb);
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway as never });
  return { host, registry, paths, close: async () => { await host.close(); registry.close(); } };
}

const SCOPE = "inst-gr:foreground";
const base = (correlationId: string, asker: string, message: string, extra: Partial<GenericRunInput> = {}): GenericRunInput => ({
  correlationId, sessionScopeId: SCOPE, workspaceId: "gr-ws", instructionRevision: 1, requestedCapabilities: ["read"],
  instructions: ["回答。"], modelId: "fixture:model", message, allowQuestionReply: true, askerSubjectId: asker, sessionConcurrency: 4, ...extra,
});

test("two members run in parallel inside one session with max_parallel_runs 4", async () => {
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  let waiting = 0;
  let bothParked!: () => void;
  const parked = new Promise<void>(resolve => { bothParked = resolve; });
  const park = async () => {
    waiting += 1;
    if (waiting >= 2) bothParked();
    await released;
  };
  const { gateway, state } = markerGateway([
    { marker: "PAR-ALICE", events: text("alice done"), park },
    { marker: "PAR-BOB", events: text("bob done"), park },
  ]);
  const h = await startHost(gateway);
  try {
    const order: string[] = [];
    const seen = (who: string) => (envelope: Record<string, unknown>) => { order.push(`${who}:${String(envelope.type)}`); };
    const alice = h.host.run(base("par-a", "alice", "PAR-ALICE"), { onEvent: seen("alice") });
    const bob = h.host.run(base("par-b", "bob", "PAR-BOB"), { onEvent: seen("bob") });
    // Both model requests are in flight at once: neither Run waited for the other to finish.
    await Promise.race([parked, new Promise((_, reject) => setTimeout(() => reject(new Error("the second member's Run did not start while the first was running")), 20_000))]);
    expect(state.maxInFlight).toBe(2);
    expect(order.filter(item => item.endsWith(":run.started")).sort()).toEqual(["alice:run.started", "bob:run.started"]);
    expect(order.some(item => item.endsWith(":run.completed"))).toBe(false);
    release();
    const [a, b] = await Promise.all([alice, bob]);
    expect(a.status).toBe("completed");
    expect(b.status).toBe("completed");
    expect(a.runtimeSessionId).toBe(b.runtimeSessionId);
    expect(a.runtimeRunId).not.toBe(b.runtimeRunId);
    // One session record, created once with the ceiling (the host fails closed if the session wire document did not echo it).
    const record = h.registry.getRuntimeSession(SCOPE)!;
    expect(record).toMatchObject({ runtimeSessionId: a.runtimeSessionId, maxParallelRuns: 4, generation: 1 });
  } finally { release(); await h.close(); }
}, 60_000);

test("A's question does not block B in the same session; B's reply path is excluded and A's next message answers it", async () => {
  const { gateway } = markerGateway([
    { marker: "Q-ALICE", events: askQuestion("应解释哪个格式？") },
    { marker: "Q-BOB", events: text("bob 的回答") },
    { marker: "格式 A", events: text("已继续。") },
  ]);
  const h = await startHost(gateway);
  try {
    const waiting = await h.host.run(base("q-a", "alice", "Q-ALICE"));
    expect(waiting.status).toBe("partial");
    expect(waiting.waitingForInput).toBe(true);

    // B is not blocked (no SessionPendingWorkConflict) and does not see A's question.
    expect(await h.host.hasPendingQuestion(SCOPE, "q-b", undefined, "bob")).toBe(false);
    expect(h.host.takeQuestionMatch("q-b")).toEqual({ matched: false, reason: "other_asker_excluded", excluded: 1 });
    const bob = await h.host.run(base("q-b", "bob", "Q-BOB"));
    expect(bob.status).toBe("completed");
    expect(bob.runtimeSessionId).toBe(waiting.runtimeSessionId);
    expect(bob.runtimeRunId).not.toBe(waiting.runtimeRunId);

    // A's next message is the answer.
    expect(await h.host.hasPendingQuestion(SCOPE, "q-a2", undefined, "alice")).toBe(true);
    expect(h.host.takeQuestionMatch("q-a2")).toEqual({ matched: true, reason: "bound_to_sender", excluded: 0 });
    const resumed = await h.host.run(base("q-a2", "alice", "格式 A"));
    expect(resumed.runtimeRunId).toBe(waiting.runtimeRunId);
    expect(resumed.status).toBe("completed");
  } finally { await h.close(); }
}, 60_000);

// ---- M1: the Run's persisted asker is the authority for question ownership --------------------------------------------

test("M1 a failing binding write does not open A's question to B; A still answers it", async () => {
  const { gateway } = markerGateway([
    { marker: "Q-ALICE", events: askQuestion("应解释哪个格式？") },
    { marker: "Q-BOB", events: text("bob 的回答") },
    { marker: "格式 A", events: text("已继续。") },
  ]);
  const h = await startHost(gateway);
  const failing = spyOn(h.registry, "recordPendingQuestionBinding").mockImplementation(() => { throw new Error("binding store down"); });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const waiting = await h.host.run(base("m1-a", "alice", "Q-ALICE"));
    expect(waiting.status).toBe("partial");
    expect(failing).toHaveBeenCalled();
    expect(h.registry.listPendingQuestionBindings(waiting.runtimeSessionId)).toEqual([]);

    expect(await h.host.hasPendingQuestion(SCOPE, "m1-b", undefined, "bob")).toBe(false);
    expect(h.host.takeQuestionMatch("m1-b")).toEqual({ matched: false, reason: "other_asker_excluded", excluded: 1 });
    const bob = await h.host.run(base("m1-b", "bob", "Q-BOB"));
    expect(bob.runtimeRunId).not.toBe(waiting.runtimeRunId);
    expect(bob.status).toBe("completed");

    expect(await h.host.hasPendingQuestion(SCOPE, "m1-a2", undefined, "alice")).toBe(true);
    expect(h.host.takeQuestionMatch("m1-a2")).toEqual({ matched: true, reason: "run_asker", excluded: 0 });
    const resumed = await h.host.run(base("m1-a2", "alice", "格式 A"));
    expect(resumed.runtimeRunId).toBe(waiting.runtimeRunId);
  } finally { failing.mockRestore(); warn.mockRestore(); await h.close(); }
}, 60_000);

test("M1 before any binding exists B starts a new Run and A's question stays; a fresh host resolves ownership from the Run", async () => {
  const { gateway } = markerGateway([
    { marker: "Q-ALICE", events: askQuestion("应解释哪个格式？") },
    { marker: "Q-BOB", events: text("bob 的回答") },
    { marker: "格式 A", events: text("已继续。") },
  ]);
  const h = await startHost(gateway);
  const waiting = await h.host.run(base("m1c-a", "alice", "Q-ALICE"));
  expect(waiting.status).toBe("partial");
  // Simulate the crash window: the binding was never written.
  h.registry.settlePendingQuestionBinding(waiting.runtimeRunId, h.registry.listPendingQuestionBindings(waiting.runtimeSessionId)[0]!.questionId, Date.now());
  expect(h.registry.listPendingQuestionBindings(waiting.runtimeSessionId)).toEqual([]);
  // A fresh RuntimeHost over the same registry and Runtime data.
  const rootPaths = h.paths;
  await h.host.close();
  const fresh = await RuntimeHost.start({ paths: rootPaths, sessionStore: h.registry, modelGateway: gateway as never });
  try {
    expect(await fresh.hasPendingQuestion(SCOPE, "m1c-b", undefined, "bob")).toBe(false);
    expect(fresh.takeQuestionMatch("m1c-b")).toEqual({ matched: false, reason: "other_asker_excluded", excluded: 1 });
    const bob = await fresh.run(base("m1c-b", "bob", "Q-BOB"));
    expect(bob.runtimeRunId).not.toBe(waiting.runtimeRunId);
    expect(bob.status).toBe("completed");
    expect(await fresh.hasPendingQuestion(SCOPE, "m1c-a2", undefined, "alice")).toBe(true);
    const resumed = await fresh.run(base("m1c-a2", "alice", "格式 A"));
    expect(resumed.runtimeRunId).toBe(waiting.runtimeRunId);
    expect(resumed.status).toBe("completed");
  } finally { await fresh.close(); h.registry.close(); }
}, 60_000);

test("M1 a question from a Run without asker is matched by no one in the shared scope, but by its sender in a per-sender scope", async () => {
  const { gateway } = markerGateway([
    { marker: "Q-NOASK", events: askQuestion("无提问者的问题？") },
    { marker: "Q-NEW", events: text("新的 Run") },
    { marker: "格式 A", events: text("已继续。") },
  ]);
  const h = await startHost(gateway);
  const LEGACY = "inst-gr:foreground:alice";
  try {
    const noAsker = (scope: string, id: string, message: string): GenericRunInput => {
      const { askerSubjectId: _asker, ...rest } = base(id, "alice", message, { sessionScopeId: scope });
      return rest;
    };
    const shared = await h.host.run(noAsker(SCOPE, "m1d-1", "Q-NOASK"));
    expect(shared.status).toBe("partial");
    expect(await h.host.hasPendingQuestion(SCOPE, "m1d-2", undefined, "alice")).toBe(false);
    expect(h.host.takeQuestionMatch("m1d-2")).toEqual({ matched: false, reason: "no_asker_rejected", excluded: 1 });
    const fresh = await h.host.run(base("m1d-2", "alice", "Q-NEW"));
    expect(fresh.runtimeRunId).not.toBe(shared.runtimeRunId);

    const legacy = await h.host.run(noAsker(LEGACY, "m1d-3", "Q-NOASK"));
    expect(legacy.status).toBe("partial");
    expect(await h.host.hasPendingQuestion(LEGACY, "m1d-4", undefined, "bob")).toBe(false);
    expect(await h.host.hasPendingQuestion(LEGACY, "m1d-5", undefined, "alice")).toBe(true);
    expect(h.host.takeQuestionMatch("m1d-5")).toEqual({ matched: true, reason: "unbound_legacy", excluded: 0 });
    const resumed = await h.host.run(base("m1d-5", "alice", "格式 A", { sessionScopeId: LEGACY }));
    expect(resumed.runtimeRunId).toBe(legacy.runtimeRunId);
  } finally { await h.close(); }
}, 60_000);
