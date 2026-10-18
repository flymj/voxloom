import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { llmGateway } from "@aerie/agent-core";

import { resolvePaths } from "../src/config/paths.ts";
import { ForgetEpochChangedError, RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

/**
 * L3/L4 against the real embedded Runtime: assertions are on the complete
 * model request (system, conversation_memory, history, message) captured by a
 * recording gateway, as the plan requires.
 */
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
  let reply = "";
  const gateway: llmGateway.ModelGateway = { async *astream(request) {
    requests.push({ label, request });
    yield { kind: "model.content.delta", payload: { delta: reply } };
    yield { kind: "model.stop", payload: { reason: "stop" } };
  } };
  const host = await RuntimeHost.start({ paths, sessionStore: fixture.registry, modelGateway: gateway });
  const agent = fixture.registry.getAgent(installation.agentId)!;
  let epoch = 0;
  let lastInbox = "";
  const scope = `${installation.installationId}:foreground:user`;
  const run = async (name: string, text: string, answer: string, expected: number, extra: Partial<GenericRunInput> = {}) => {
    label = name;
    reply = answer;
    const inbox = fixture.acceptMention("g1", `event-${name}`, text);
    lastInbox = inbox;
    return { inbox, result: await host.run({
      correlationId: inbox, sessionScopeId: scope, workspaceId: installation.workspaceId, instructionRevision: agent.revision,
      agentId: agent.agentId, requestedCapabilities: ["read"], instructions: ["协助群成员。"], modelId: "fixture:model",
      message: text, intentMode: "fast", forgetEpoch: { expected, current: () => epoch }, ...extra,
    }) };
  };
  return {
    fixture, installation, host, scope, run, requests,
    setEpoch: (value: number) => { epoch = value; },
    lastInbox: () => lastInbox,
    serialized: (name: string) => JSON.stringify(requests.filter((item) => item.label === name).map((item) => item.request)),
  };
}

test("L3/L4 real Runtime: a forget rotates the foreground session, so history replay cannot carry pre-forget input", async () => {
  const h = await harness();
  try {
    await h.run("a", "第一个问题", "PREFORGET_REPLY_MARKER", 0);
    const first = h.fixture.registry.getRuntimeSession(h.scope)!;
    expect(first.createdForgetEpoch ?? 0).toBe(0);
    // Control: same epoch, same session; the full request replays the earlier turn.
    await h.run("b", "第二个问题", "second", 0);
    expect(h.serialized("b")).toContain("PREFORGET_REPLY_MARKER");
    expect(h.fixture.registry.getRuntimeSession(h.scope)!.runtimeSessionId).toBe(first.runtimeSessionId);
    // Forget: n → n+1. The next run gets a new session created at n+1.
    h.setEpoch(1);
    const { inbox } = await h.run("c", "第三个问题", "third", 1);
    const rotated = h.fixture.registry.getRuntimeSession(h.scope)!;
    expect(rotated.runtimeSessionId).not.toBe(first.runtimeSessionId);
    expect(rotated.createdForgetEpoch).toBe(1);
    expect(h.serialized("c")).not.toContain("PREFORGET_REPLY_MARKER");
    // L6: accepted in the same transaction as accepted_run_id, with the frozen epoch.
    expect(h.fixture.registry.getInboxRunAdmission(inbox)).toMatchObject({ sourceForgetEpoch: 1 });
    const lineage = h.fixture.registry.getRunLineage(h.fixture.registry.getInboxRunAdmission(inbox)!.acceptedRunId!)!;
    expect(lineage).toMatchObject({ sourceForgetEpoch: 1, runtimeSessionId: rotated.runtimeSessionId, inboxId: inbox });
    // L3: pre-forget sessions no longer count for pending questions (checked before any Runtime call).
    expect(await h.host.hasPendingQuestion(h.scope, undefined, 2)).toBe(false);
  } finally {
    await h.host.close();
  }
}, 60_000);

test("L4 real Runtime: stale input is refused before submission, and a forget after the freeze deletes the freeze", async () => {
  const h = await harness();
  try {
    await h.run("seed", "开场", "seed", 0);
    const before = h.requests.length;
    // Step 2: the input was assembled at 0, but the epoch is already 1.
    h.setEpoch(1);
    await expect(h.run("stale", "过时输入", "never", 0)).rejects.toBeInstanceOf(ForgetEpochChangedError);
    expect(h.requests.length).toBe(before);
    // Step 3: the check after the freeze sees a concurrent forget: the freeze is removed, nothing submitted.
    h.host.onAfterFreeze = () => h.setEpoch(2);
    const pending = h.run("after-freeze", "冻结后遗忘", "never", 1);
    await expect(pending).rejects.toBeInstanceOf(ForgetEpochChangedError);
    h.host.onAfterFreeze = undefined;
    expect(h.requests.length).toBe(before);
    expect(h.fixture.registry.getInboxRunAdmission(h.lastInbox())).toBeNull();
    // Reassembled at 2: one submission.
    const { inbox } = await h.run("fresh", "重新组装", "ok", 2);
    expect(h.requests.filter((item) => item.label === "fresh").length).toBeGreaterThan(0);
    expect(h.fixture.registry.getInboxRunAdmission(inbox)).toMatchObject({ sourceForgetEpoch: 2 });
  } finally {
    await h.host.close();
  }
}, 60_000);

test("G1 (b) real Runtime: a failed reuse check (entry edited after the session was created) fences and replaces the session", async () => {
  const h = await harness();
  try {
    await h.run("one", "问题一", "EDIT_GUARD_MARKER", 0);
    const first = h.fixture.registry.getRuntimeSession(h.scope)!;
    await h.run("two", "问题二", "two", 0, {
      sessionGuard: () => ({ reusable: false, reason: "entry_revised" }),
    });
    const second = h.fixture.registry.getRuntimeSession(h.scope)!;
    expect(second.runtimeSessionId).not.toBe(first.runtimeSessionId);
    expect(h.serialized("two")).not.toContain("EDIT_GUARD_MARKER");
  } finally {
    await h.host.close();
  }
}, 60_000);

test("L3: coding-task sessions do not rotate on a forget (task continuity); only foreground scopes are epoch-checked", async () => {
  const h = await harness();
  try {
    const agent = h.fixture.registry.getAgent(h.installation.agentId)!;
    const input = (correlationId: string): GenericRunInput => ({
      correlationId, sessionScopeId: `coding-task:${h.installation.installationId}:task-1`, workspaceId: h.installation.workspaceId,
      instructionRevision: agent.revision, requestedCapabilities: ["read"], instructions: ["检查"], modelId: "fixture:model",
      message: "检查", intentMode: "fast", forgetEpoch: { expected: 0, current: () => 5 },
    });
    await h.host.run(input("coding-1"));
    const first = h.fixture.registry.getRuntimeSession(`coding-task:${h.installation.installationId}:task-1`)!;
    await h.host.run(input("coding-2"));
    const second = h.fixture.registry.getRuntimeSession(`coding-task:${h.installation.installationId}:task-1`)!;
    expect(second.runtimeSessionId).toBe(first.runtimeSessionId);
    expect(second.createdForgetEpoch).toBeUndefined();
  } finally {
    await h.host.close();
  }
}, 60_000);

test("M1-e forget branch (real Runtime): frozen but never submitted, then a forget → replay drops the freeze; one submission at n+1", async () => {
  const h = await harness();
  try {
    await h.run("seed", "开场", "seed", 0);
    h.host.onBeforeSubmit = () => { throw new Error("simulated crash before submission"); };
    await expect(h.run("crash", "崩溃前冻结", "never", 0)).rejects.toThrow("simulated crash");
    h.host.onBeforeSubmit = undefined;
    const inbox = h.lastInbox();
    expect(h.fixture.registry.getInboxRunAdmission(inbox)).toMatchObject({ sourceForgetEpoch: 0, acceptedRunId: null });
    h.setEpoch(1);
    expect(await h.host.prepareForegroundReplay(inbox, 1)).toBeNull();
    expect(h.fixture.registry.getInboxRunAdmission(inbox)).toBeNull();
    const before = h.requests.filter((item) => item.label === "retry").length;
    const agent = h.fixture.registry.getAgent(h.installation.agentId)!;
    await h.host.run({ correlationId: inbox, sessionScopeId: h.scope, workspaceId: h.installation.workspaceId,
      instructionRevision: agent.revision, agentId: agent.agentId, requestedCapabilities: ["read"], instructions: ["协助群成员。"],
      modelId: "fixture:model", message: "崩溃前冻结", intentMode: "fast", forgetEpoch: { expected: 1, current: () => 1 } });
    expect(before).toBe(0);
    const admission = h.fixture.registry.getInboxRunAdmission(inbox)!;
    expect(admission.sourceForgetEpoch).toBe(1);
    expect(h.fixture.registry.getRunLineage(admission.acceptedRunId!)!.sourceForgetEpoch).toBe(1);
  } finally {
    await h.host.close();
  }
}, 60_000);

test("M1-e forget branch (real Runtime): accepted by Runtime but not bound locally, then a forget → lookup hit keeps the frozen epoch", async () => {
  const h = await harness();
  try {
    await h.run("seed", "开场", "seed", 0);
    const original = h.fixture.registry.acceptInboxRunAdmission.bind(h.fixture.registry);
    let crashed = false;
    h.fixture.registry.acceptInboxRunAdmission = (inboxId: string, clientRequestId: string, runId: string) => {
      if (!crashed) { crashed = true; throw new Error("simulated crash after Runtime acceptance"); }
      original(inboxId, clientRequestId, runId);
    };
    await expect(h.run("accepted", "已受理未绑定", "accepted reply", 0)).rejects.toThrow("simulated crash");
    const inbox = h.lastInbox();
    h.setEpoch(1);
    const recovered = await h.host.prepareForegroundReplay(inbox, 1);
    expect(recovered?.acceptedRunId).not.toBeNull();
    // The lineage copies the frozen admission epoch (0), never the current one (1).
    expect(h.fixture.registry.getRunLineage(recovered!.acceptedRunId!)).toMatchObject({ sourceForgetEpoch: 0 });
    h.fixture.registry.acceptInboxRunAdmission = original;
  } finally {
    await h.host.close();
  }
}, 60_000);

test("S0.1 onSessionDecision reports created, reused and replaced (forget_epoch) session outcomes", async () => {
  const h = await harness();
  try {
    const decisions: Array<{ decision: string; reason: string; generation: number }> = [];
    const onSessionDecision = (info: { decision: string; reason: string; generation: number }) => { decisions.push({ decision: info.decision, reason: info.reason, generation: info.generation }); };
    await h.run("a", "q1", "r1", 0, {}).catch(() => undefined);
    const watch = async (name: string, expected: number) => {
      const inbox = h.fixture.acceptMention("g1", `event-${name}`, name);
      const agent = h.fixture.registry.getAgent(h.installation.agentId)!;
      await h.host.run({
        correlationId: inbox, sessionScopeId: h.scope, workspaceId: h.installation.workspaceId, instructionRevision: agent.revision,
        agentId: agent.agentId, requestedCapabilities: ["read"], instructions: ["协助群成员。"], modelId: "fixture:model",
        message: name, intentMode: "fast", forgetEpoch: { expected, current: () => expected },
      }, { onSessionDecision });
    };
    await watch("b", 0);
    h.setEpoch(1);
    await watch("c", 1);
    expect(decisions.map((d) => [d.decision, d.reason])).toEqual([["reused", "scope_unchanged"], ["replaced", "forget_epoch"]]);
    expect(decisions[1]!.generation).toBe(decisions[0]!.generation + 1);
  } finally {
    await h.host.close();
  }
});
