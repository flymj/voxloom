import { expect, test } from "bun:test";
import { inProcess } from "@aerie/agent-core";
import { LinkError } from "../src/executor/link-protocol.ts";
import { SelfExecutionError } from "../src/accounts/personal-tools/self-protocol.ts";
import { createSelfCapabilityProvider, selfBindingForDispatch, SELF_PROVIDER_ID, type SelfCapabilityRun } from "../src/executor/self-capability.ts";

const clientId = "voxloom:self-request";
const binding: inProcess.HostCapabilityBinding = {
  schema_version: "flyclaw.runtime.host-capability-binding.v1", subject_id: `voxloom.personal:${clientId}`, subject_revision: 3,
  grants: [{ provider_id: SELF_PROVIDER_ID, operations: ["describe", "update_config"] }],
};
const context = (extra: Partial<inProcess.HostCapabilityInvocationContext> = {}): inProcess.HostCapabilityInvocationContext => ({
  provider_id: SELF_PROVIDER_ID, subject_id: binding.subject_id, subject_revision: 3,
  session_id: "session", run_id: "runtime-run", client_request_id: clientId, origin_client_request_id: clientId,
  call_id: "self-call", signal: new AbortController().signal, ...extra,
});
const run = (extra: Partial<SelfCapabilityRun> = {}): SelfCapabilityRun => ({
  runRef: "opaque-run-ref", personal: {}, selfEnabled: true, deadlineAt: Date.now() + 30_000,
  final: false, cancelled: false, selfBinding: binding, ...extra,
});
const described = {
  agent: { display_name: "Mine", agent_id: "agent-1", revision: 3, ownership: "owner" as const, owner_display_name: null },
  model: { model_id: "m", thinking_effort: null }, skills: { enabled: [], default_provider: false },
  resources: { knowledge_bases: 0, knowledge_attached: false, machines_available: false }, source: { provider: "web" as const },
  available_operations: ["describe"], unavailable: [{ op: "update_config", code: "self_unavailable" }],
};

test("describe round-trips through the admitted run and a Runtime continuation", async () => {
  const record = run();
  const calls: Array<{ runRef: string; operation: string; args: Record<string, unknown> }> = [];
  const provider = createSelfCapabilityProvider({
    runForClientRequestId: id => id === clientId ? record : undefined,
    async invoke(runRef, operation, args) { calls.push({ runRef, operation, args }); return described; },
  });
  expect(provider.namespace).toBe("agent_self");
  expect(Object.keys(provider.operations)).toEqual(["describe", "update_config"]);
  expect(await provider.invoke(context({ client_request_id: "runtime-successor" }), "describe", {})).toEqual(described);
  expect(calls).toEqual([{ runRef: "opaque-run-ref", operation: "describe", args: {} }]);
});

test("update_config validates strict args, round-trips and rejects forbidden keys", async () => {
  const record = run();
  const calls: Array<{ operation: string; args: Record<string, unknown> }> = [];
  const provider = createSelfCapabilityProvider({
    runForClientRequestId: () => record,
    async invoke(_ref, operation, args) { calls.push({ operation, args }); return { agent_revision: 4, effective: "future_run", changed: ["displayName"] }; },
  });
  const good = { expected_revision: 3, patch: { displayName: "New" } };
  expect(await provider.invoke(context(), "update_config", good)).toEqual({ agent_revision: 4, effective: "future_run", changed: ["displayName"] });
  expect(calls).toEqual([{ operation: "update_config", args: good }]);
  for (const bad of [{ patch: { displayName: "x" } }, { expected_revision: 0, patch: { displayName: "x" } }, { expected_revision: 3, patch: {} },
    { expected_revision: 3, patch: { pzoneAccess: "off" } }, { expected_revision: 3, patch: { skills: [] } }, { ...good, agentId: "other" }]) {
    await expect(provider.invoke(context(), "update_config", bad)).rejects.toMatchObject({ code: "self_invalid_input" });
  }
  expect(calls).toHaveLength(1);
  await expect(createSelfCapabilityProvider({ runForClientRequestId: () => record, async invoke() { return described; } })
    .invoke(context(), "update_config", good)).rejects.toMatchObject({ code: "self_failed" });
});

test("unknown, forged, disabled, finished and conflicting identities are refused without calling the host", async () => {
  let calls = 0;
  const current = run(), other = run({ runRef: "another" });
  const provider = createSelfCapabilityProvider({
    runForClientRequestId: id => id === clientId ? current : id === "other-client" ? other : undefined,
    async invoke() { calls++; return described; },
  });
  for (const call of [
    context({ client_request_id: "unknown", origin_client_request_id: "unknown" }), context({ client_request_id: "other-client" }),
    context({ subject_id: "forged" }), context({ subject_revision: 9 }), context({ provider_id: "other.provider" }),
  ]) await expect(provider.invoke(call, "describe", {})).rejects.toMatchObject({ code: "self_unavailable" });
  for (const changed of [{ selfEnabled: false }, { personal: null }, { final: true }, { selfBinding: null }]) {
    Object.assign(current, changed);
    await expect(provider.invoke(context(), "describe", {})).rejects.toMatchObject({ code: "self_unavailable" });
    Object.assign(current, run());
  }
  current.cancelled = true;
  await expect(provider.invoke(context(), "describe", {})).rejects.toMatchObject({ code: "self_cancelled" });
  current.cancelled = false; current.deadlineAt = Date.now() - 1;
  await expect(provider.invoke(context(), "describe", {})).rejects.toMatchObject({ code: "self_timed_out" });
  expect(calls).toBe(0);
});

test("model-supplied identity arguments and unknown operations are invalid input", async () => {
  let calls = 0;
  const record = run();
  const provider = createSelfCapabilityProvider({ runForClientRequestId: () => record, async invoke() { calls++; return described; } });
  for (const [operation, input] of [["describe", { agentId: "other" }], ["describe", { client_request_id: clientId }], ["update_config", {}], ["delete", {}]] as const) {
    await expect(provider.invoke(context(), operation, input)).rejects.toMatchObject({ code: "self_invalid_input" });
  }
  expect(calls).toBe(0);
});

test("results are validated and host failures become fixed model-safe errors", async () => {
  const record = run();
  const make = (invoke: () => Promise<Record<string, unknown>>) => createSelfCapabilityProvider({ runForClientRequestId: () => record, invoke });
  await expect(make(async () => ({ ...described, path: "/private" })).invoke(context(), "describe", {})).rejects.toMatchObject({ code: "self_failed" });
  for (const [error, expected] of [
    [new SelfExecutionError("self_not_owner"), "self_not_owner"], [new LinkError("link_closed"), "self_unavailable"],
    [new Error("/private/key secret"), "self_failed"],
  ] as const) {
    try { await make(async () => { throw error; }).invoke(context(), "describe", {}); throw new Error("expected refusal"); }
    catch (caught) {
      expect(caught).toBeInstanceOf(inProcess.HostCapabilityError);
      expect(caught).toMatchObject({ code: expected });
      expect(String(caught)).not.toContain("secret");
    }
  }
});

test("only a trusted personal dispatch with a positive revision receives a self binding", () => {
  expect(selfBindingForDispatch({ enabled: true, personal: {}, clientRequestId: clientId, instructionRevision: 3 })).toEqual(binding);
  for (const changed of [{ enabled: false }, { personal: null }, { instructionRevision: 0 }, { instructionRevision: 1.5 }]) {
    expect(selfBindingForDispatch({ enabled: true, personal: {}, clientRequestId: clientId, instructionRevision: 3, ...changed })).toBeNull();
  }
});
