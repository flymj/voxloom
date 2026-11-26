import { expect, test } from "bun:test";
import { inProcess } from "@aerie/agent-core";
import { chatControlNamespaces, chatControlTools, chatOperatorTools } from "../src/control/catalog.ts";
import { LinkError } from "../src/executor/link-protocol.ts";
import { CHAT_UPDATE_AGENT_KEYS, type AdminOutcome } from "../src/accounts/personal-tools/admin-protocol.ts";
import { ADMIN_INSTRUCTION, ADMIN_PROVIDER_ID, adminBindingForDispatch, createAdminCapabilityProviders, safeAdminCapabilityErrorCode, type AdminCapabilityRun } from "../src/executor/admin-capability.ts";

const clientId = "voxloom:admin-request";
const binding = adminBindingForDispatch({ enabled: true, operator: false, personal: {}, clientRequestId: clientId, instructionRevision: 3 })!;
const operatorBinding = adminBindingForDispatch({ enabled: true, operator: true, personal: {}, clientRequestId: clientId, instructionRevision: 3 })!;
const context = (extra: Partial<inProcess.HostCapabilityInvocationContext> = {}): inProcess.HostCapabilityInvocationContext => ({
  provider_id: ADMIN_PROVIDER_ID, subject_id: binding.subject_id, subject_revision: 3,
  session_id: "session", run_id: "runtime-run", client_request_id: clientId, origin_client_request_id: clientId,
  call_id: "admin-call", signal: new AbortController().signal, ...extra,
});
const run = (extra: Partial<AdminCapabilityRun> = {}): AdminCapabilityRun => ({
  runRef: "opaque-run-ref", personal: {}, adminEnabled: true, deadlineAt: Date.now() + 30_000, final: false, cancelled: false, adminBinding: binding, adminOperatorEnabled: false, ...extra,
});
const providers = (invoke: (name: string, args: Record<string, unknown>) => Promise<AdminOutcome>, record: AdminCapabilityRun | null = run()) =>
  createAdminCapabilityProviders({ runForClientRequestId: id => id === clientId ? record ?? undefined : undefined, invoke: (_ref, name, args) => invoke(name, args) });
/** The voxloom_admin provider, which carries list_agents and the other Agent/MCP/loop tools. */
const provider = (invoke: (name: string, args: Record<string, unknown>) => Promise<AdminOutcome>, record: AdminCapabilityRun | null = run()) => providers(invoke, record)[0]!;

test("one provider per chat namespace; operations, grants and binding derive from the catalog", () => {
  const all = providers(async () => ({ ok: true, payload: {} }));
  const groups = chatControlNamespaces();
  expect(all.map(p => [p.namespace, p.provider_id])).toEqual([["voxloom_admin", "voxloom.admin"], ["voxloom_knowledge", "voxloom.knowledge"], ["voxloom_operator", "voxloom.operator"]]);
  expect(ADMIN_PROVIDER_ID).toBe("voxloom.admin");
  all.forEach((p, i) => {
    expect(Object.keys(p.operations)).toEqual(groups[i]!.tools.map(t => t.name));
    for (const tool of groups[i]!.tools) {
      if (tool.name === "update_agent") {
        const params = p.operations[tool.name]!.parameters as { properties: Record<string, unknown> };
        expect(Object.keys(params.properties).sort()).toEqual([...CHAT_UPDATE_AGENT_KEYS].sort());
        expect(params.properties).not.toHaveProperty("skills");
        expect(params.properties).not.toHaveProperty("access");
        expect(params.properties).not.toHaveProperty("memoryModelId");
        expect(p.operations[tool.name]!.description).toBe(tool.description);
      } else {
        expect(p.operations[tool.name]).toEqual({ description: tool.description, parameters: tool.inputSchema });
      }
    }
  });
  // Sizes follow the catalog; the Runtime cap (32 per provider) is what must hold.
  for (const provider of all) expect(Object.keys(provider.operations).length).toBeLessThanOrEqual(32);
  expect(Object.keys(all[1]!.operations)).toContain("create_knowledge_base");
  expect(Object.keys(all[1]!.operations)).toContain("remember");
  // Without the operator flag the platform namespace is not granted at all; with it, it is a third grant.
  expect(binding.grants).toEqual(groups.slice(0, 2).map(g => ({ provider_id: g.providerId, operations: g.tools.map(t => t.name) })));
  expect(binding.grants).toHaveLength(2);
  expect(binding.grants.flatMap(g => g.operations).sort()).toEqual(chatControlTools().map(t => t.name).sort());
  expect(operatorBinding.grants).toEqual(groups.map(g => ({ provider_id: g.providerId, operations: g.tools.map(t => t.name) })));
  expect(operatorBinding.grants).toHaveLength(3);
  expect(operatorBinding.grants.flatMap(g => g.operations).sort()).toEqual([...chatControlTools(), ...chatOperatorTools()].map(t => t.name).sort());
  expect(binding.subject_id).toBe(`voxloom.personal:${clientId}`);
  expect(ADMIN_INSTRUCTION).toContain("voxloom_admin");
  expect(ADMIN_INSTRUCTION).toContain("voxloom_knowledge");
  expect(adminBindingForDispatch({ enabled: false, operator: false, personal: {}, clientRequestId: clientId, instructionRevision: 3 })).toBeNull();
  expect(adminBindingForDispatch({ enabled: true, operator: false, personal: null, clientRequestId: clientId, instructionRevision: 3 })).toBeNull();
  expect(adminBindingForDispatch({ enabled: true, operator: false, personal: {}, clientRequestId: clientId, instructionRevision: 0 })).toBeNull();
});

test("each namespace provider serves its own tools and refuses another namespace's operation or provider id", async () => {
  const calls: string[] = [];
  const [admin, knowledge] = providers(async (name) => { calls.push(name); return { ok: true, payload: {} }; });
  const code = (promise: Promise<unknown>) => promise.then(() => "ok", (error: { code?: string }) => error.code);
  expect(await code(knowledge!.invoke(context({ provider_id: "voxloom.knowledge" }), "list_knowledge_jobs", {}))).toBe("ok");
  expect(await code(admin!.invoke(context(), "list_agents", {}))).toBe("ok");
  // An operation the binding grants, but to the other provider.
  expect(await code(admin!.invoke(context(), "create_knowledge_base", {}))).toBe("admin_unavailable");
  expect(await code(knowledge!.invoke(context({ provider_id: "voxloom.knowledge" }), "list_agents", {}))).toBe("admin_unavailable");
  // A provider invoked under the other provider's id.
  expect(await code(knowledge!.invoke(context(), "list_knowledge_jobs", {}))).toBe("admin_unavailable");
  expect(calls).toEqual(["list_knowledge_jobs", "list_agents"]);
});

test("the operator provider refuses a run whose binding did not grant it, and serves one that did", async () => {
  const code = (promise: Promise<unknown>) => promise.then(() => "ok", (error: { code?: string }) => error.code);
  const operatorContext = (b: typeof binding) => context({ provider_id: "voxloom.operator", subject_id: b.subject_id });
  const calls: string[] = [];
  const invoke = async (name: string): Promise<AdminOutcome> => { calls.push(name); return { ok: true, payload: {} }; };
  const denied = providers(invoke)[2]!;
  expect(await code(denied.invoke(operatorContext(binding), "list_users", {}))).toBe("admin_unavailable");
  const granted = providers(invoke, run({ adminBinding: operatorBinding, adminOperatorEnabled: true }))[2]!;
  expect(await code(granted.invoke(operatorContext(operatorBinding), "list_users", {}))).toBe("ok");
  // The account provider does not carry operator tools even for an operator run.
  expect(await code(providers(invoke, run({ adminBinding: operatorBinding, adminOperatorEnabled: true }))[0]!.invoke(context(), "list_users", {}))).toBe("admin_unavailable");
  expect(calls).toEqual(["list_users"]);
});

test("an ok outcome passes its payload through, also from a Runtime continuation", async () => {
  const calls: unknown[] = [];
  const p = provider(async (name, args) => { calls.push([name, args]); return { ok: true, payload: { agents: [] } }; });
  expect(await p.invoke(context({ client_request_id: "runtime-successor" }), "list_agents", {})).toEqual({ agents: [] });
  expect(calls).toEqual([["list_agents", {}]]);
});

test("run, binding, subject, grant, cancellation and deadline are validated before the parent is called", async () => {
  let called = 0;
  const invoke = async (): Promise<AdminOutcome> => { called += 1; return { ok: true, payload: {} }; };
  const code = (promise: Promise<unknown>) => promise.then(() => "ok", (error: { code?: string }) => error.code);
  expect(await code(provider(invoke, null).invoke(context(), "list_agents", {}))).toBe("admin_unavailable");
  for (const extra of [{ personal: null }, { adminEnabled: false }, { final: true }, { adminBinding: null },
    { adminBinding: { ...binding, subject_revision: 9 } }, { adminBinding: { ...binding, grants: [{ provider_id: ADMIN_PROVIDER_ID, operations: ["get_agent"] }] } }]) {
    expect(await code(provider(invoke, run(extra as Partial<AdminCapabilityRun>)).invoke(context(), "list_agents", {}))).toBe("admin_unavailable");
  }
  expect(await code(provider(invoke).invoke(context({ subject_id: "other" }), "list_agents", {}))).toBe("admin_unavailable");
  expect(await code(provider(invoke).invoke(context({ provider_id: "voxloom.agent-self" }), "list_agents", {}))).toBe("admin_unavailable");
  expect(await code(provider(invoke).invoke(context({ origin_client_request_id: "stranger" }), "list_agents", {}))).toBe("admin_unavailable");
  expect(await code(provider(invoke, run({ cancelled: true })).invoke(context(), "list_agents", {}))).toBe("admin_cancelled");
  expect(await code(provider(invoke, run({ deadlineAt: Date.now() - 1 })).invoke(context(), "list_agents", {}))).toBe("admin_timed_out");
  const aborted = new AbortController(); aborted.abort();
  expect(await code(provider(invoke).invoke(context({ signal: aborted.signal }), "list_agents", {}))).toBe("admin_cancelled");
  expect(called).toBe(0);
});

test("an {ok:false} outcome becomes a HostCapabilityError carrying the code, message and bounded details", async () => {
  const p = provider(async () => ({ ok: false, code: "revision_conflict", message: "changed", details: { currentRevision: 9 } }));
  const error = await p.invoke(context(), "update_agent", {}).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(inProcess.HostCapabilityError);
  expect(error).toMatchObject({ code: "revision_conflict" });
  expect((error as Error).message).toBe('changed {"currentRevision":9}');
  const big = await provider(async () => ({ ok: false, code: "x", message: "m", details: { text: "y".repeat(2_000) } })).invoke(context(), "update_agent", {}).catch((e: unknown) => e);
  expect((big as Error).message.length).toBeLessThanOrEqual(1 + 1 + 400 + 1);
  const plain = await provider(async () => ({ ok: false, code: "not_found", message: "gone" })).invoke(context(), "get_agent", {}).catch((e: unknown) => e);
  expect((plain as Error).message).toBe("gone");
  // Runtime-reserved codes (such as invalid_arguments / unknown_tool / permission_denied / internal_error) are prefixed
  // with `admin_` so the Runtime does not replace them and their messages with generic `host_capability_failed`.
  const reserved = await provider(async () => ({ ok: false, code: "invalid_arguments", message: "bad field" })).invoke(context(), "update_agent", {}).catch((e: unknown) => e);
  expect(reserved).toMatchObject({ code: "admin_invalid_arguments", message: "bad field" });
  expect(safeAdminCapabilityErrorCode("unknown_tool")).toBe("admin_unknown_tool");
  expect(safeAdminCapabilityErrorCode("host_foo")).toBe("admin_host_foo");
  expect(safeAdminCapabilityErrorCode("revision_conflict")).toBe("revision_conflict");
});

test("link failures map to cancelled, timed out or unavailable; oversize or malformed outcomes are refused", async () => {
  const code = (invoke: () => Promise<unknown>) => provider(invoke as never).invoke(context(), "list_agents", {}).then(() => "ok", (error: { code?: string }) => error.code);
  expect(await code(async () => { throw new LinkError("link_aborted"); })).toBe("admin_cancelled");
  expect(await code(async () => { throw new LinkError("link_deadline_exceeded"); })).toBe("admin_timed_out");
  expect(await code(async () => { throw new LinkError("link_closed"); })).toBe("admin_unavailable");
  expect(await code(async () => { throw Object.assign(new Error("admin_timed_out"), { code: "admin_timed_out" }); })).toBe("admin_timed_out");
  expect(await code(async () => { throw new Error("boom"); })).toBe("admin_unavailable");
  expect(await code(async () => ({ ok: true, payload: { text: "x".repeat(70_000) } }))).toBe("admin_unavailable");
  expect(await code(async () => ({ ok: true, payload: "nope" }))).toBe("admin_unavailable");
});
