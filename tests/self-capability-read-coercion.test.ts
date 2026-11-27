import { expect, test } from "bun:test";
import Ajv from "ajv";
import { inProcess } from "@aerie/agent-core";
import { DINGTALK_MESSAGE_OPERATIONS } from "../src/accounts/personal-tools/dingtalk-message-protocol.ts";
import { MCP_OPERATIONS, MEMORY_OPERATIONS, SCHEDULE_OPERATIONS } from "../src/accounts/personal-tools/self-protocol.ts";
import { createSelfCapabilityProvider, SELF_PROVIDER_ID, type SelfCapabilityRun } from "../src/executor/self-capability.ts";

const clientId = "voxloom:self-request";
const binding: inProcess.HostCapabilityBinding = {
  schema_version: "flyclaw.runtime.host-capability-binding.v1", subject_id: `voxloom.personal:${clientId}`, subject_revision: 3,
  grants: [{ provider_id: SELF_PROVIDER_ID, operations: ["twin_context", "describe", "update_config", ...MEMORY_OPERATIONS, ...SCHEDULE_OPERATIONS, ...MCP_OPERATIONS, ...DINGTALK_MESSAGE_OPERATIONS] }],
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
const scheduleId = "33333333-3333-4333-8333-333333333333";
const results: Record<string, Record<string, unknown>> = {
  twin_context: { twins: [], messages: [], truncated: false },
  memory_search: { results: [] },
  schedule_history: { schedule_id: scheduleId, runs: [] },
};
function provider(calls: Array<{ operation: string; args: Record<string, unknown> }>, record = run()) {
  return createSelfCapabilityProvider({
    runForClientRequestId: id => (id === clientId ? record : undefined),
    async invoke(_ref, operation, args) { calls.push({ operation, args }); return results[operation] ?? {}; },
  });
}
/** The structured issues appended to a self_invalid_input refusal message. */
function issuesOf(error: unknown): Array<{ field: string; expected: string; received_kind: string }> {
  const message = String((error as Error).message);
  const at = message.indexOf("issues=");
  expect(at).toBeGreaterThanOrEqual(0);
  return JSON.parse(message.slice(at + "issues=".length));
}
async function refusal(p: inProcess.HostCapabilityProvider, operation: string, args: Record<string, unknown>): Promise<unknown> {
  try { await p.invoke(context(), operation, args); } catch (error) { return error; }
  throw new Error("expected refusal");
}

test("schedule creation and updates report the failing interval field before dispatch", async () => {
  const calls: Array<{ operation: string; args: Record<string, unknown> }> = [];
  const p = provider(calls);
  const schedule = { kind: "interval", everySeconds: 899 };
  expect(issuesOf(await refusal(p, "schedule_create", { message: "inspect", schedule }))).toContainEqual(expect.objectContaining({ field: "schedule.everySeconds" }));
  expect(issuesOf(await refusal(p, "schedule_update", { schedule_id: scheduleId, expected_revision: 1, patch: { schedule } }))).toContainEqual(expect.objectContaining({ field: "patch.schedule.everySeconds" }));
  expect(calls).toEqual([]);
});

test("twin_context coerces the three production mangled shapes before validation", async () => {
  const calls: Array<{ operation: string; args: Record<string, unknown> }> = [];
  const p = provider(calls);
  expect(await p.invoke(context(), "twin_context", { limit: "100" })).toEqual(results.twin_context!);
  expect(await p.invoke(context(), "twin_context", { since: "null", limit: "100" })).toEqual(results.twin_context!);
  const iso = "2026-11-20T00:00:00.000Z";
  expect(await p.invoke(context(), "twin_context", { since: JSON.stringify(iso), limit: JSON.stringify("5") })).toEqual(results.twin_context!);
  expect(await p.invoke(context(), "twin_context", { twin_id: "", group_id: "null", since: "" })).toEqual(results.twin_context!);
  expect(calls).toEqual([
    { operation: "twin_context", args: { limit: 100 } },
    { operation: "twin_context", args: { limit: 100 } },
    { operation: "twin_context", args: { since: iso, limit: 5 } },
    { operation: "twin_context", args: {} },
  ]);
});

test("sibling read ops coerce numeric-string limits and unwrap double-encoded strings", async () => {
  const calls: Array<{ operation: string; args: Record<string, unknown> }> = [];
  const p = provider(calls);
  await p.invoke(context(), "memory_search", { query: "q", limit: "5" });
  await p.invoke(context(), "schedule_history", { schedule_id: scheduleId, limit: "3" });
  await p.invoke(context(), "memory_search", { query: JSON.stringify("q"), limit: JSON.stringify("20") });
  expect(calls).toEqual([
    { operation: "memory_search", args: { query: "q", limit: 5 } },
    { operation: "schedule_history", args: { schedule_id: scheduleId, limit: 3 } },
    { operation: "memory_search", args: { query: "q", limit: 20 } },
  ]);
});

test("declared parameters accept the mangled shapes so runtime ajv pre-validation passes", () => {
  const p = provider([]);
  const ajv = new Ajv({ strict: false });
  for (const operation of ["twin_context", "memory_search", "schedule_history"] as const) {
    const validate = ajv.compile(p.operations[operation]!.parameters as object);
    const max = operation === "twin_context" ? 100 : 20;
    for (const limit of [max, String(max), JSON.stringify(String(max)), 1, "1"]) {
      const args = operation === "memory_search" ? { query: "q", limit } : operation === "schedule_history" ? { schedule_id: scheduleId, limit } : { limit };
      expect(validate(args)).toBe(true);
    }
  }
  const twin = ajv.compile(p.operations.twin_context!.parameters as object);
  expect(twin({ since: "null" })).toBe(true);
  expect(twin({ since: JSON.stringify("2026-11-20T00:00:00.000Z") })).toBe(true);
  expect(twin({ limit: "abc" })).toBe(false);
});

test("out-of-range or non-numeric limits are still refused, with structured issues", async () => {
  const calls: Array<{ operation: string; args: Record<string, unknown> }> = [];
  const p = provider(calls);
  for (const limit of ["101", "0", "abc", 101]) {
    const error = await refusal(p, "twin_context", { limit });
    expect(error).toMatchObject({ code: "self_invalid_input" });
    const issues = issuesOf(error);
    expect(issues.some(issue => issue.field === "limit" && issue.received_kind === (typeof limit === "number" ? "number" : "string"))).toBe(true);
    expect(String((error as Error).message)).not.toContain("abc");
  }
  expect(calls).toHaveLength(0);
});

test("self_invalid_input issues name fields and kinds, never values, paths or URLs", async () => {
  const p = provider([]);
  const longUrl = "https://secret.example/private/path/that/is/far/too/long";
  const error = await refusal(p, "twin_context", { since: longUrl });
  expect(error).toMatchObject({ code: "self_invalid_input" });
  const message = String((error as Error).message);
  expect(message).not.toContain("secret.example");
  expect(message).not.toContain("/private");
  const issues = issuesOf(error);
  expect(issues).toContainEqual({ field: "since", expected: expect.any(String), received_kind: "string" });

  const unknownKey = await refusal(p, "twin_context", { extra: 1 });
  expect(unknownKey).toMatchObject({ code: "self_invalid_input" });
  expect(issuesOf(unknownKey).some(issue => issue.field === "extra")).toBe(true);

  const missing = await refusal(p, "update_config", {});
  expect(missing).toMatchObject({ code: "self_invalid_input" });
  const fields = issuesOf(missing).map(issue => issue.field);
  expect(fields).toContain("expected_revision");
  expect(fields).toContain("patch");

  const badUuid = await refusal(p, "twin_context", { twin_id: "not-a-uuid" });
  expect(issuesOf(badUuid)).toContainEqual({ field: "twin_id", expected: expect.any(String), received_kind: "string" });
  expect(String((badUuid as Error).message)).not.toContain("not-a-uuid");
});

test("coercion never weakens authority: forged, disabled and unknown runs are still refused first", async () => {
  const calls: Array<{ operation: string; args: Record<string, unknown> }> = [];
  const record = run();
  const p = provider(calls, record);
  await expect(p.invoke(context({ subject_id: "forged" }), "twin_context", { limit: "100" })).rejects.toMatchObject({ code: "self_unavailable" });
  record.selfEnabled = false;
  await expect(p.invoke(context(), "twin_context", { limit: "100" })).rejects.toMatchObject({ code: "self_unavailable" });
  record.selfEnabled = true;
  await expect(p.invoke(context({ client_request_id: "unknown", origin_client_request_id: "unknown" }), "twin_context", { limit: "100" })).rejects.toMatchObject({ code: "self_unavailable" });
  expect(calls).toHaveLength(0);
});

test("write operations are not coerced: a numeric-string revision stays invalid input", async () => {
  const calls: Array<{ operation: string; args: Record<string, unknown> }> = [];
  const p = provider(calls);
  await expect(p.invoke(context(), "schedule_pause", { schedule_id: scheduleId, expected_revision: "1" })).rejects.toMatchObject({ code: "self_invalid_input" });
  expect(calls).toHaveLength(0);
});
