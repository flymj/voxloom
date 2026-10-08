import { expect, test } from "bun:test";
import { inProcess } from "@aerie/agent-core";
import { LinkError } from "../src/executor/link-protocol.ts";
import { AGENT_CALL_ERROR_CODES, AGENT_CALL_OPERATIONS, AGENT_CALL_PROVIDER_ID, AgentCallError } from "../src/accounts/personal-tools/agent-call-protocol.ts";
import { agentCallBindingForDispatch, agentCallRefusalMessage, createAgentCallCapabilityProvider, type AgentCallCapabilityRun } from "../src/executor/agent-call-capability.ts";

const clientId = "voxloom:agent-call-request";
const CALL = "11111111-1111-4111-8111-111111111111";
const binding: inProcess.HostCapabilityBinding = {
  schema_version: "flyclaw.runtime.host-capability-binding.v1", subject_id: `voxloom.personal:${clientId}`, subject_revision: 3,
  grants: [{ provider_id: AGENT_CALL_PROVIDER_ID, operations: [...AGENT_CALL_OPERATIONS] }],
};
const context = (extra: Partial<inProcess.HostCapabilityInvocationContext> = {}): inProcess.HostCapabilityInvocationContext => ({
  provider_id: AGENT_CALL_PROVIDER_ID, subject_id: binding.subject_id, subject_revision: 3,
  session_id: "session", run_id: "runtime-run", client_request_id: clientId, origin_client_request_id: clientId,
  call_id: "tool-call-1", signal: new AbortController().signal, ...extra,
});
const run = (extra: Partial<AgentCallCapabilityRun> = {}): AgentCallCapabilityRun => ({
  runRef: "opaque-run-ref", personal: {}, agentsEnabled: true, deadlineAt: Date.now() + 30_000,
  final: false, cancelled: false, agentsBinding: binding, ...extra,
});
const status = { call_id: CALL, target: { agent_id: "agent-b", owner_account_id: "22222222-2222-4222-8222-222222222222" }, state: "completed", result_text: "ok", depth: 1 };
const callArgs = { target: { agent_id: "agent-b" }, message: "do it" };

test("binding is granted only to a trusted personal dispatch and shares the personal subject", () => {
  expect(agentCallBindingForDispatch({ enabled: true, personal: {}, clientRequestId: clientId, instructionRevision: 3 })).toEqual(binding);
  for (const changed of [{ enabled: false }, { personal: null }, { instructionRevision: 0 }, { instructionRevision: 1.5 }]) {
    expect(agentCallBindingForDispatch({ enabled: true, personal: {}, clientRequestId: clientId, instructionRevision: 3, ...changed })).toBeNull();
  }
});

test("provider exposes exactly the protocol operations and forwards the tool call id", async () => {
  const record = run();
  const calls: unknown[] = [];
  const provider = createAgentCallCapabilityProvider({
    runForClientRequestId: id => id === clientId ? record : undefined,
    async invoke(runRef, operation, args, ctx) { calls.push({ runRef, operation, args, toolCallId: ctx.toolCallId, deadlineAt: ctx.deadlineAt }); return status; },
  });
  expect(provider.namespace).toBe("agent_call");
  expect(Object.keys(provider.operations)).toEqual([...AGENT_CALL_OPERATIONS]);
  expect(await provider.invoke(context({ client_request_id: "runtime-successor" }), "call", callArgs)).toEqual(status);
  expect(calls).toEqual([{ runRef: "opaque-run-ref", operation: "call", args: callArgs, toolCallId: "tool-call-1", deadlineAt: record.deadlineAt }]);
});

test("refusals are fixed codes and never reach the host", async () => {
  let calls = 0;
  const current = run();
  const provider = createAgentCallCapabilityProvider({ runForClientRequestId: id => id === clientId ? current : undefined, async invoke() { calls++; return status; } });
  const aborted = new AbortController(); aborted.abort();
  await expect(provider.invoke(context({ signal: aborted.signal }), "call", callArgs)).rejects.toMatchObject({ code: "agent_call_cancelled" });
  for (const call of [
    context({ client_request_id: "unknown", origin_client_request_id: "unknown" }), context({ subject_id: "forged" }),
    context({ subject_revision: 9 }), context({ provider_id: "other.provider" }),
  ]) await expect(provider.invoke(call, "call", callArgs)).rejects.toMatchObject({ code: "agent_call_unavailable" });
  for (const changed of [{ agentsEnabled: false }, { personal: null }, { final: true }, { agentsBinding: null }]) {
    Object.assign(current, changed);
    await expect(provider.invoke(context(), "call", callArgs)).rejects.toMatchObject({ code: "agent_call_unavailable" });
    Object.assign(current, run());
  }
  current.cancelled = true;
  await expect(provider.invoke(context(), "call", callArgs)).rejects.toMatchObject({ code: "agent_call_cancelled" });
  current.cancelled = false; current.deadlineAt = Date.now() - 1;
  await expect(provider.invoke(context(), "call", callArgs)).rejects.toMatchObject({ code: "agent_call_timed_out" });
  current.deadlineAt = Date.now() + 30_000;
  for (const [op, bad] of [["call", { target: { agent_id: "a" } }], ["call", { ...callArgs, agentId: "x" }], ["list", { x: 1 }], ["get", { call_id: "nope" }], ["delete", {}]] as const) {
    await expect(provider.invoke(context(), op, bad)).rejects.toMatchObject({ code: "agent_call_invalid_input" });
  }
  expect(calls).toBe(0);
});

test("results are validated and every host failure maps to a fixed model-safe error", async () => {
  const record = run();
  const make = (invoke: () => Promise<Record<string, unknown>>) => createAgentCallCapabilityProvider({ runForClientRequestId: () => record, invoke });
  await expect(make(async () => ({ ...status, path: "/private" })).invoke(context(), "get", { call_id: CALL })).rejects.toMatchObject({ code: "agent_call_failed" });
  await expect(make(async () => ({ targets: [] })).invoke(context(), "get", { call_id: CALL })).rejects.toMatchObject({ code: "agent_call_failed" });
  expect(await make(async () => ({ targets: [] })).invoke(context(), "list", {})).toEqual({ targets: [] });
  for (const code of AGENT_CALL_ERROR_CODES) {
    expect(agentCallRefusalMessage(code)).not.toBe("");
    await expect(make(async () => { throw new AgentCallError(code); }).invoke(context(), "get", { call_id: CALL })).rejects.toMatchObject({ code });
  }
  for (const [error, expected] of [
    [new LinkError("link_closed"), "agent_call_unavailable"], [new LinkError("link_deadline_exceeded"), "agent_call_timed_out"],
    [new LinkError("link_aborted"), "agent_call_cancelled"], [new Error("/private/key secret"), "agent_call_failed"],
  ] as const) {
    try { await make(async () => { throw error; }).invoke(context(), "get", { call_id: CALL }); throw new Error("expected refusal"); }
    catch (caught) {
      expect(caught).toBeInstanceOf(inProcess.HostCapabilityError);
      expect(caught).toMatchObject({ code: expected });
      expect(String(caught)).not.toContain("secret");
    }
  }
});

test("data and artifacts are forwarded; a malformed artifact reference is invalid input", async () => {
  const record = run();
  const seen: unknown[] = [];
  const provider = createAgentCallCapabilityProvider({ runForClientRequestId: () => record, async invoke(_r, _o, args) { seen.push(args); return status; } });
  for (const op of ["call", "submit", "send_input"] as const) {
    const parameters = provider.operations[op]!.parameters as { properties: Record<string, unknown> };
    expect(parameters.properties.data).toEqual({ type: "object" });
    expect(parameters.properties.artifacts).toMatchObject({ type: "array", maxItems: 32 });
  }
  const extra = { data: { k: 1 }, artifacts: [CALL] };
  await provider.invoke(context(), "call", { ...callArgs, ...extra });
  expect(seen).toEqual([{ ...callArgs, ...extra }]);
  for (const artifacts of [["nope"], Array(33).fill(CALL), [1]]) {
    await expect(provider.invoke(context(), "submit", { ...callArgs, artifacts })).rejects.toMatchObject({ code: "agent_call_invalid_input" });
  }
  expect(seen).toHaveLength(1);
});
