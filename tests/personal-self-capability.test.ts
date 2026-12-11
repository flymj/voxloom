import { expect, test } from "bun:test";
import { DINGTALK_MESSAGE_OPERATIONS } from '../src/accounts/personal-tools/dingtalk-message-protocol.ts';
import { inProcess } from "@aerie/agent-core";
import { LinkError } from "../src/executor/link-protocol.ts";
import { GROUP_FILE_OPERATIONS, MCP_OPERATIONS, MEMORY_OPERATIONS, SCHEDULE_OPERATIONS, SelfExecutionError, WATCH_OPERATIONS } from "../src/accounts/personal-tools/self-protocol.ts";
import { createSelfCapabilityProvider, selfBindingForDispatch, SELF_PROVIDER_ID, type SelfCapabilityRun } from "../src/executor/self-capability.ts";

const clientId = "voxloom:self-request";
const binding: inProcess.HostCapabilityBinding = {
  schema_version: "flyclaw.runtime.host-capability-binding.v1", subject_id: `voxloom.personal:${clientId}`, subject_revision: 3,
  grants: [{ provider_id: SELF_PROVIDER_ID, operations: ["send_owner_message", "twin_context", "describe", "update_config", "propose_create_agent", "propose_delete_agent", ...SCHEDULE_OPERATIONS, ...WATCH_OPERATIONS, ...MCP_OPERATIONS, ...DINGTALK_MESSAGE_OPERATIONS] }],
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
  // Runtime registration cap (agent-core MAX_HOST_CAPABILITY_OPERATIONS): the provider must stay within it, with the memory operations in.
  expect(Object.keys(provider.operations).length).toBeLessThanOrEqual(32);
  expect(Object.keys(provider.operations)).toEqual(["send_owner_message", "twin_context", ...MEMORY_OPERATIONS, ...DINGTALK_MESSAGE_OPERATIONS, "describe", "update_config", "propose_create_agent", "propose_delete_agent", ...SCHEDULE_OPERATIONS, ...WATCH_OPERATIONS, ...MCP_OPERATIONS, ...GROUP_FILE_OPERATIONS]);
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

test("schedule operations validate strict args and round-trip; identity keys are invalid input", async () => {
  const record = run();
  const calls: Array<{ operation: string; args: Record<string, unknown> }> = [];
  const state = { schedule_id: "33333333-3333-4333-8333-333333333333", revision: 2, enabled: false, next_run_at: null };
  const provider = createSelfCapabilityProvider({ runForClientRequestId: () => record, async invoke(_ref, operation, args) { calls.push({ operation, args }); return state; } });
  const id = state.schedule_id;
  expect(await provider.invoke(context(), "schedule_pause", { schedule_id: id, expected_revision: 1 })).toEqual(state);
  expect(calls).toEqual([{ operation: "schedule_pause", args: { schedule_id: id, expected_revision: 1 } }]);
  for (const [op, bad] of [["schedule_pause", { schedule_id: "nope", expected_revision: 1 }], ["schedule_pause", { schedule_id: id, expected_revision: 1, userId: "x" }],
    ["schedule_create", { message: "m", schedule: {}, agentId: "other" }], ["schedule_history", { schedule_id: id, limit: 21 }], ["schedule_update", { schedule_id: id, expected_revision: 1, patch: {} }]] as const) {
    await expect(provider.invoke(context(), op, bad)).rejects.toMatchObject({ code: "self_invalid_input" });
  }
  expect(calls).toHaveLength(1);
});

test("run_in_background is a listed tool with strict args and a validated result", async () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const result = { schedule_id: id, starts_at: "2026-10-07T08:00:01+08:00", report_to: { kind: "task_page" }, note: "后台任务已登记" };
  const record = run();
  const calls: Array<{ operation: string; args: Record<string, unknown> }> = [];
  const provider = createSelfCapabilityProvider({ runForClientRequestId: () => record, async invoke(_ref, operation, args) { calls.push({ operation, args }); return result; } });
  expect(Object.keys(provider.operations)).toContain("run_in_background");
  expect(provider.operations.run_in_background!.description).toContain("自包含");
  expect(await provider.invoke(context(), "run_in_background", { mission: "do it", report_to: "task_page" })).toEqual(result);
  expect(calls).toEqual([{ operation: "run_in_background", args: { mission: "do it", report_to: "task_page" } }]);
  for (const bad of [{ mission: "" }, { mission: "m", report_to: "group" }, { mission: "m", userId: "x" }, {}]) {
    await expect(provider.invoke(context(), "run_in_background", bad)).rejects.toMatchObject({ code: "self_invalid_input" });
  }
  expect(calls).toHaveLength(1);
  const bogus = createSelfCapabilityProvider({ runForClientRequestId: () => record, async invoke() { return { schedule_id: id }; } });
  await expect(bogus.invoke(context(), "run_in_background", { mission: "m" })).rejects.toBeDefined();
});

test("schedule schemas explain conversation and authenticated initiator destinations", () => {
  const provider = createSelfCapabilityProvider({ runForClientRequestId: () => run(), async invoke() { return {}; } });
  for (const operation of ["schedule_create", "schedule_update"] as const) {
    const definition = provider.operations[operation]!;
    expect(definition.description).toContain("task_page: 结果只在 Console 任务页（任何来源可用）");
    expect(definition.description).toContain("conversation: 每次结果以 AI 卡片发到创建它的钉钉会话");
    expect(definition.description).toContain("self_destination_unsupported / self_schedule_forbidden");
    expect(JSON.stringify(definition.parameters)).toContain('"enum":["task_page","conversation","initiator","agent_thread"]');
    expect(definition.description).not.toContain("目前只支持 task_page");
  }
});

test("schedule refusal messages retain only safe reason and supported destination details", async () => {
  const record = run();
  const invoke = (error: unknown) => createSelfCapabilityProvider({ runForClientRequestId: () => record, async invoke() { throw error; } })
    .invoke(context(), "schedule_create", { message: "remind me", schedule: { kind: "daily", time: "09:00" }, destination: "conversation" });
  await expect(invoke(new SelfExecutionError("self_destination_unsupported", { reason: "no_conversation_source", supported: ["task_page"] })))
    .rejects.toMatchObject({ code: "self_destination_unsupported", message: expect.stringContaining('reason=no_conversation_source; supported=["task_page"]') });
  await expect(invoke(new SelfExecutionError("self_schedule_forbidden", { reason: "not_shared_identity_owner" })))
    .rejects.toMatchObject({ code: "self_schedule_forbidden", message: expect.stringContaining("reason=not_shared_identity_owner") });
  try {
    await invoke({ code: "self_destination_unsupported", details: { reason: "/private/secret", supported: ["task_page", "private-secret"], secret: "secret" } });
    throw new Error("expected refusal");
  } catch (error) {
    expect(error).toBeInstanceOf(inProcess.HostCapabilityError);
    expect(String(error)).not.toContain("secret");
    expect(String(error)).not.toContain("/private");
  }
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

test("mcp_list and mcp_tools take strict arguments and their results are validated without addresses or credentials", async () => {
  const record = run();
  const results: Record<string, Record<string, unknown>> = {
    mcp_list: { servers: [{ id: "quotes", label: "Quotes", read_only: false, credential_configured: true, mounted: true }] },
    mcp_tools: { server: { id: "quotes", label: "Quotes", read_only: false }, tools: [{ name: "get_quote", tier: "read", description: "Read" }], truncated: false },
  };
  const calls: Array<{ operation: string; args: Record<string, unknown> }> = [];
  let next: Record<string, unknown> = results.mcp_list!;
  const provider = createSelfCapabilityProvider({ runForClientRequestId: () => record, async invoke(_ref, operation, args) { calls.push({ operation, args }); return next; } });
  expect(await provider.invoke(context(), "mcp_list", {})).toEqual(results.mcp_list!);
  next = results.mcp_tools!;
  expect(await provider.invoke(context(), "mcp_tools", { server_id: "quotes" })).toEqual(results.mcp_tools!);
  expect(calls).toEqual([{ operation: "mcp_list", args: {} }, { operation: "mcp_tools", args: { server_id: "quotes" } }]);
  for (const [operation, input] of [["mcp_list", { server_id: "quotes" }], ["mcp_tools", {}], ["mcp_tools", { server_id: "quotes", url: "https://x" }], ["mcp_tools", { server_id: "bad id" }]] as const) {
    await expect(provider.invoke(context(), operation, input)).rejects.toMatchObject({ code: "self_invalid_input" });
  }
  next = { servers: [{ id: "quotes", label: "Quotes", read_only: false, credential_configured: true, mounted: true, url: "https://secret.example/mcp" }] };
  await expect(provider.invoke(context(), "mcp_list", {})).rejects.toMatchObject({ code: "self_failed" });
  expect(calls).toHaveLength(3);
  // The model-facing schema names the tiers and the confirmation behaviour.
  expect(provider.operations.mcp_tools!.description).toContain("denied");
  expect(provider.operations.mcp_tools!.description).toContain("确认");
  expect(JSON.stringify(provider.operations.update_config!.parameters)).toContain("mcpServers");
});


test("schedule_get exposes complete requirements through the admitted capability", async () => {
  const record = run(); const message = "完整要求".repeat(500);
  const result = { schedule_id: "11111111-1111-4111-8111-111111111111", revision: 1, enabled: true, message,
    schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" }, timezone: "Asia/Shanghai",
    summary: "每天 09:00", next_run_at: "2026-10-21T09:00:00+08:00", destination: { kind: "task_page" } };
  const calls: unknown[] = [];
  const provider = createSelfCapabilityProvider({ runForClientRequestId: () => record, async invoke(...args) { calls.push(args); return result; } });
  const request = context();
  expect(await provider.invoke(request, "schedule_get", { schedule_id: result.schedule_id })).toEqual(result);
  expect(provider.operations.schedule_list!.description).toContain("schedule_get");
  expect(provider.operations.schedule_get!.description).toContain("完整原文");
  await expect(provider.invoke(context(), "schedule_get", { schedule_id: result.schedule_id, userId: "forged" })).rejects.toMatchObject({ code: "self_invalid_input" });
  expect(calls).toHaveLength(1);
});

test('native owner message validates recipient-free arguments and bounded receipt', async()=>{
 const calls:unknown[]=[];
 const record=run();
 const provider=createSelfCapabilityProvider({runForClientRequestId:()=>record,async invoke(_ref,operation,args){calls.push({operation,args});return {status:'unknown',reason:'delivery_unconfirmed'};}});
 const args={text:'Hello owner',idempotency_key:'stable'};
 expect(await provider.invoke(context(),'send_owner_message',args)).toEqual({status:'unknown',reason:'delivery_unconfirmed'});
 await expect(provider.invoke(context(),'send_owner_message',{...args,user_id:'other'})).rejects.toMatchObject({code:'self_invalid_input'});
 expect(calls).toEqual([{operation:'send_owner_message',args}]);
});

test("twin_context is granted, strict on args, and its result is validated against the 48 KiB schema", async () => {
  expect(selfBindingForDispatch({ enabled: true, personal: {}, clientRequestId: clientId, instructionRevision: 3 })!.grants[0]!.operations).toContain("twin_context");
  const good = { twins: [{ twin_id: "t", name: "A", enabled: true, groups: [{ group_id: "g", name: "R", enabled: true, messages: 1 }] }], messages: [{ twin_id: "t", group_id: "g", group_name: "R", message_id: "m", sender_id: "s", sender_name: null, text: "hi", at: "2026-11-05T00:00:00.000Z" }], truncated: false };
  let result: unknown = good;
  const calls: Array<{ operation: string; args: Record<string, unknown> }> = [];
  const record = run();
  const provider = createSelfCapabilityProvider({ runForClientRequestId: () => record, async invoke(_ref, operation, args) { calls.push({ operation, args }); return result as Record<string, unknown>; } });
  expect(provider.operations.twin_context).toBeDefined();
  expect(await provider.invoke(context(), "twin_context", { limit: 5 })).toEqual(good);
  expect(calls).toEqual([{ operation: "twin_context", args: { limit: 5 } }]);
  await expect(provider.invoke(context(), "twin_context", { limit: 101 })).rejects.toMatchObject({ code: "self_invalid_input" });
  await expect(provider.invoke(context(), "twin_context", { twin_id: "not-a-uuid" })).rejects.toMatchObject({ code: "self_invalid_input" });
  await expect(provider.invoke(context(), "twin_context", { extra: 1 })).rejects.toMatchObject({ code: "self_invalid_input" });
  result = { ...good, messages: Array.from({ length: 100 }, () => ({ ...good.messages[0]!, text: "x".repeat(1000), group_name: "R".repeat(400), message_id: "m".repeat(400) })) };
  await expect(provider.invoke(context(), "twin_context", {})).rejects.toMatchObject({ code: "self_failed" });
  result = { ...good, leaked: true };
  await expect(provider.invoke(context(), "twin_context", {})).rejects.toMatchObject({ code: "self_failed" });
});

test("streaming 1:1 threads withhold run_in_background while keeping schedule_* and watch_* grants", () => {
  const withBg = selfBindingForDispatch({ enabled: true, personal: {}, clientRequestId: clientId, instructionRevision: 3 })!;
  expect(withBg.grants[0]!.operations).toContain("run_in_background");
  const withoutBg = selfBindingForDispatch({ enabled: true, personal: {}, clientRequestId: clientId, instructionRevision: 3, background: false })!;
  expect(withoutBg.grants[0]!.operations).not.toContain("run_in_background");
  expect(withoutBg.grants[0]!.operations).toContain("schedule_create");
  expect(withoutBg.grants[0]!.operations).toContain("watch_create");
});
