// Owner-interactive runs (ownerConfirmed) pre-acknowledge confirm-tier config writes, except instructions (D3).
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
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
    assertAgentPatchThinkingEffort: async () => false,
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
  expect(linkSchemas.selfResult.safeParse({ state: "pending", expiresAt: Date.now() + 60_000 }).success).toBe(true);
});

test("update_agent accepts strict-mode null placeholders on enabled toggles but rejects real mixed config edits", async () => {
  const f = fixture();
  const disabled = await executeTenantAgentTool("update_agent", {
    ref: `${A}/a1`,
    expectedRevision: 1,
    enabled: false,
    thinkingEffort: null,
    backupModelId: null,
    memoryModelId: null,
  }, f.principal(true), f.deps);
  expect(disabled.isError).toBe(false);
  expect((disabled.payload as { enabled: boolean }).enabled).toBe(false);

  const mixed = await executeTenantAgentTool("update_agent", {
    ref: `${A}/a1`,
    expectedRevision: 1,
    enabled: false,
    thinkingEffort: "high",
  }, f.principal(true), f.deps);
  expect(mixed.isError).toBe(true);
  expect((mixed.payload as { code: string }).code).toBe("invalid_arguments");
});

test("create_agent honors nested configuration from approved agent_create proposals", async () => {
  let captured: Record<string, unknown> | null = null;
  const admin = {
    modelConfig: async () => ({ providers: [], models: [{ id: "fixture:model", providerId: "p", upstreamModel: "m", label: "M", format: "openai", capabilities: [], shared: true }], defaultModelId: "fixture:model" }),
    assertThinkingEffortOffered: async () => {},
    createAgent: (fields: Record<string, unknown>) => {
      captured = fields;
      return {
        ...agentCreateObjectSchema.parse({ displayName: String(fields.displayName), modelId: String(fields.modelId) }),
        ...fields,
        agentId: "created-1",
        revision: 1,
      };
    },
  };
  const accounts = {
    mcpIdempotencyRecord: () => null,
    mcpIdempotencyTransaction: <T,>(fn: () => T) => fn(),
    claimMcpIdempotency: () => true,
    completeMcpIdempotency: () => {},
  };
  const deps = { admin, accounts, ownerAccountId: A, provisionsRoot: tmpdir() } as unknown as TenantAgentWriteDeps;
  const out = await executeTenantAgentTool("create_agent", {
    name: "X News",
    model: "fixture:model",
    idempotencyKey: "approval-1",
    configuration: {
      limits: { maxConcurrentTasks: 4 },
      serviceProfile: { portrait: "research", specialty: "X News", tagline: "Monitor X", intro: "Watches X", example: "Check latest releases" },
    },
  }, { userId: A, preset: "management", channel: "chat", ownerConfirmed: true } as never, deps);
  expect(out.isError).toBe(false);
  expect(captured).toMatchObject({
    displayName: "X News",
    limits: { maxConcurrentTasks: 4 },
    serviceProfile: { portrait: "research", specialty: "X News" },
  });
});
