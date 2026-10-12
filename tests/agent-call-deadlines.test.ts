import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentCallCoordinator, type CallableAgent } from "../src/accounts/personal-tools/agent-calls.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { agentCallListResultSchema } from "../src/accounts/personal-tools/agent-call-protocol.ts";
import { personalCollaborationDetailSchema, personalAgentSchema } from "../src/accounts/personal-tools/http-contract.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const NOW = Date.parse("2026-10-11T00:00:00Z");
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function fixture(deadlineAt: number | null, target: Partial<CallableAgent> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-call-deadlines-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true });
  cleanups.push(() => control.close());
  const store = control.collaboration();
  const children: Array<{ deadlineAt: number | null; requestId: string }> = [];
  const remoteDeadlines: Array<number | null> = [];
  const coordinator = new AgentCallCoordinator({
    store, now: () => NOW,
    callableAgents: () => [{ ownerAccountId: USER, agentId: "child", revision: 1, name: "Child", summary: "", maxTaskRuntimeSeconds: null, ...target }],
    startChild: async input => { children.push({ deadlineAt: input.parent.deadlineAt, requestId: input.requestId }); return { childRequestId: input.requestId }; },
    replyChild: async () => undefined, cancelChild: async () => undefined,
    remote: { start: async input => { remoteDeadlines.push(input.deadlineAt); }, sendInput: async () => undefined, cancel: async () => undefined },
  });
  const parent = { userId: USER, requestId: "parent", agent: { ownerAccountId: USER, agentId: "parent" }, deadlineAt: () => deadlineAt,
    runRound: () => 1, isLive: () => true, team: null, role: null };
  const port = coordinator.port(parent);
  const context = { toolCallId: "submit", signal: new AbortController().signal, deadlineAt: null };
  const submit = () => port.invoke("submit", { target: { agent_id: "child" }, message: "work" }, context);
  return { store, coordinator, port, context, submit, children, remoteDeadlines };
}

test("an unbounded parent persists a child without a deadline and can wait for its result", async () => {
  const f = fixture(null);
  const listed = await f.port.invoke("list", {}, f.context);
  expect(agentCallListResultSchema.parse(listed).targets[0]!.max_task_runtime_seconds).toBeNull();
  const submitted = await f.submit();
  const call = f.store.get(USER, submitted.call_id as string)!;
  expect(call.deadlineAt).toBeNull();
  expect(f.children[0]!.deadlineAt).toBeNull();
  const waited = f.port.invoke("wait", { call_id: call.callId, wait_seconds: 20 }, f.context);
  expect(f.store.pendingWaiters(call.callId)[0]!.deadlineAt).toBe(NOW + 20_000);
  f.coordinator.onChildFinal(f.children[0]!.requestId, "completed", "child answer", null);
  expect(await waited).toMatchObject({ state: "completed", result_text: "child answer" });
});

test("an explicit parent deadline still caps children and blocking waits", async () => {
  const f = fixture(NOW + 12_000);
  const submitted = await f.submit();
  const call = f.store.get(USER, submitted.call_id as string)!;
  expect(call.deadlineAt).toBe(NOW + 12_000);
  expect(f.children[0]!.deadlineAt).toBe(NOW + 12_000);
  const waited = f.port.invoke("wait", { call_id: call.callId, wait_seconds: 20 }, f.context);
  expect(f.store.pendingWaiters(call.callId)[0]!.deadlineAt).toBe(NOW + 7_000);
  f.coordinator.onChildFinal(f.children[0]!.requestId, "completed", "answer", null);
  expect(await waited).toMatchObject({ state: "completed" });
});

test.each([{ parent: null, seconds: null, want: null }, { parent: null, seconds: 9, want: null },
  { parent: NOW + 5_000, seconds: 9, want: NOW + 5_000 }])("remote calls preserve an absent limit and respect configured target and parent limits %j", async ({ parent, seconds, want }) => {
  const f = fixture(parent, { kind: "a2a", a2aCardUrl: "https://example.test/card", maxTaskRuntimeSeconds: seconds });
  const submitted = await f.submit();
  expect(f.remoteDeadlines).toEqual([want]);
  expect(f.store.get(USER, submitted.call_id as string)!.deadlineAt).toBe(want);
});

test("unbounded collaboration metadata is valid on the HTTP boundary", () => {
  expect(personalAgentSchema.safeParse({ ownerAccountId: USER, agentId: "child", revision: 1, name: "Child", access: "off", serviceProfile: null,
    kind: "local", a2aCardUrl: null, a2aAuth: "none", a2aPublished: false, maxTaskRuntimeSeconds: null }).success).toBe(true);
  expect(personalCollaborationDetailSchema.safeParse({ calls: [{ callId: USER, direction: "child", counterpartRequestId: null, targetAgentId: "child", targetOwnerAccountId: USER,
    childKind: "personal", state: "running", depth: 1, deadlineAt: null, reason: null, createdAt: NOW, updatedAt: NOW, externalRefs: [] }], messages: [], artifacts: [], evidence: [] }).success).toBe(true);
});
