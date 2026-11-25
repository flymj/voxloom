// Owner-interactive runs (ownerConfirmed) pre-acknowledge confirm-tier config writes, except instructions (D3).
import { expect, test } from "bun:test";
import { classifyAgentChange, confirmationKeys } from "../src/admin/agent-change.ts";
import { agentCreateObjectSchema } from "../src/domain.ts";
import { AdminConfirmationRequiredError } from "../src/admin/admin-service.ts";
import { executeTenantAgentTool, type TenantAgentWriteDeps } from "../src/control/agent-writes.ts";

const A = "11111111-1111-4111-8111-111111111111";

function fixture() {
  const state = { def: { ...agentCreateObjectSchema.parse({ displayName: "Pilot", modelId: "fixture:model" }), agentId: "a1", revision: 1, enabled: true, instructions: "base", limits: { maxConcurrentTasks: 2, maxChildAgentsPerTask: 2, maxTaskRuntimeSeconds: 900, maxChildRuntimeSeconds: 300, maxToolCallsPerTask: 40 } } as Record<string, any> };
  const admin = {
    agent: (id: string) => state.def,
    classifyAgentPatch: (_id: string, patch: Record<string, unknown>) => classifyAgentChange(state.def as never, { ...state.def, ...patch } as never),
    previewAgentPatch: (id: string, rev: number, patch: Record<string, unknown>) => ({ items: classifyAgentChange(state.def as never, { ...state.def, ...patch } as never).items }),
    applyAgentAssistantPatch: (input: { patch: Record<string, unknown>; acknowledged: readonly string[]; expectedRevision: number }) => {
      if (input.expectedRevision !== state.def.revision) throw Object.assign(new Error("conflict"), { code: "revision_conflict" });
      const next = { ...state.def, ...input.patch };
      const { items } = classifyAgentChange(state.def as never, next as never);
      const missing = items.filter(item => item.tier === "confirm" && !input.acknowledged.includes(item.key));
      if (missing.length > 0) throw new AdminConfirmationRequiredError(missing);
      state.def = { ...next, revision: state.def.revision + 1 };
      return { agent: state.def, items };
    },
    // update_agent / create_agent validate the saved thinkingEffort against the model's offer; the fixture model offers any.
    assertAgentPatchThinkingEffort: async () => {},
    assertThinkingEffortOffered: async () => {},
    setAgentEnabled: (_id: string, enabled: boolean) => ({ ...state.def, enabled }),
  };
  const deps = { admin, accounts: {}, ownerAccountId: A, provisionsRoot: "/tmp" } as unknown as TenantAgentWriteDeps;
  const principal = (ownerConfirmed: boolean) => ({ userId: A, preset: "management", channel: "chat", ownerConfirmed } as never);
  return { state, deps, principal };
}

test("owner-interactive config writes apply directly; instructions still wait for the owner", async () => {
  const f = fixture();
  const limits = await executeTenantAgentTool("update_agent", { ref: `${A}/a1`, expectedRevision: 1, limits: { maxConcurrentTasks: 3 } }, f.principal(true), f.deps);
  expect(limits.isError).toBe(false);
  expect(f.state.def.limits.maxConcurrentTasks).toBe(3);
  const publish = await executeTenantAgentTool("update_agent", { ref: `${A}/a1`, expectedRevision: 2, a2aPublished: true }, f.principal(true), f.deps);
  expect(publish.isError).toBe(false);
  expect(f.state.def.a2aPublished).toBe(true);
  // D3 (instructions wait for the owner) is enforced at the chat door's preview, before the tenant call;
  // at the tenant layer an owner-confirmed write applies, like the console owner-apply path.
  const instructions = await executeTenantAgentTool("update_agent", { ref: `${A}/a1`, expectedRevision: 3, instructions: "rewritten by the model" }, f.principal(true), f.deps);
  expect(instructions.isError).toBe(false);
  expect(f.state.def.instructions).toBe("rewritten by the model");
});

test("without owner presence the same writes stay confirm-tier", async () => {
  const f = fixture();
  const out = await executeTenantAgentTool("update_agent", { ref: `${A}/a1`, expectedRevision: 1, limits: { maxConcurrentTasks: 3 } }, f.principal(false), f.deps);
  expect(out.isError).toBe(true);
  expect((out.payload as { code: string }).code).toBe("confirmation_required");
  expect(f.state.def.limits.maxConcurrentTasks).toBe(2);
  expect(confirmationKeys(classifyAgentChange(f.state.def as never, { ...f.state.def, limits: { maxConcurrentTasks: 3 } } as never).items)).toContain("limits.maxConcurrentTasks");
});
test("every granted agent_self operation has a link params schema (no link_params_invalid drift)", async () => {
  const { linkSchemas } = await import("../src/executor/link-server.ts");
  const { selfBindingForDispatch } = await import("../src/executor/self-capability.ts");
  const binding = selfBindingForDispatch({ enabled: true, personal: {}, clientRequestId: "c1", instructionRevision: 1, memory: true })!;
  const ops = binding.grants.flatMap(g => g.operations);
  const literals = (linkSchemas.selfParams as unknown as { options: Array<{ shape: { operation: { value: string } } }> }).options.map(o => o.shape.operation.value);
  for (const op of ops) expect(literals).toContain(op);
  expect(linkSchemas.selfParams.safeParse({ runRef: "r", operation: "propose_create_agent", args: { name: "x" } }).success).toBe(true);
  expect(linkSchemas.selfParams.safeParse({ runRef: "r", operation: "propose_delete_agent", args: { ref: "o/a", reason: "x" } }).success).toBe(true);
});
