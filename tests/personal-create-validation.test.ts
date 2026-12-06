// Upfront create_agent validation (dryRun) reports every refused field with its reason and next step without claiming idempotency or
// writing anything; post-approval failures preserve the refusing tool's message in the Change outcome.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminService } from "../src/admin/admin-service.ts";
import { executeTenantAgentTool, type TenantAgentWriteDeps } from "../src/control/agent-writes.ts";
import { createAdminPort } from "../src/accounts/personal-tools/admin-port.ts";
import { SelfApprovals } from "../src/accounts/personal-tools/self-approvals.ts";
import { ThinkingEffortUnsupportedError } from "../src/runtime/thinking-profile.ts";
import { Registry } from "../src/storage/registry.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import type { ControlContext } from "../src/control/execute.ts";
import type { TenantToolClient } from "../src/control/tenant-client.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

const OWNER = "11111111-1111-4111-8111-111111111111";

function setup(options: { offeredEfforts?: Record<string, string[]> } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-create-val-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {});
  const registry = Registry.open(paths.registryDb);
  cleanup.push(() => registry.close());
  const credentials = CredentialStore.open(paths.credentialsFile);
  writeSettings(paths, { mcpServers: [{ serverId: "known-mcp", label: "Known", transport: "stdio", command: "echo", createdAt: new Date().toISOString() }] } as never);
  const offered = options.offeredEfforts ?? { "magpie.sol": [], "bailian.qwen4": ["low", "medium", "high"] };
  const admin = new AdminService({
    registry, workspaces: {} as never, credentials, paths,
    runtimeConfig: async (method) => {
      if (method === "runtime.config.get") {
        return {
          config: {
            providers: {},
            catalog: {
              "magpie.sol": { id: "magpie.sol", provider: "magpie", model: "sol", api_format: "openai", label: "Magpie Sol" },
              "bailian.qwen4": { id: "bailian.qwen4", provider: "bailian", model: "qwen4", api_format: "openai", label: "Qwen4" },
            },
          },
        } as never;
      }
      if (method === "runtime.config.coding_models") {
        return {
          models: Object.entries(offered).map(([model_id, levels]) => ({
            model_id,
            reasoning_profile: levels.length === 0 ? null : { param_format: "openai_reasoning_effort", levels, off_allowed: false },
          })),
        } as never;
      }
      throw new Error(`unexpected runtimeConfig method: ${method}`);
    },
  });
  const deps: TenantAgentWriteDeps = { admin, accounts: registry.accounts(), ownerAccountId: OWNER, provisionsRoot: root };
  const principal = { userId: OWNER, displayName: "Owner", preset: "management" as const, channel: "chat" as const, ownerConfirmed: true as const };
  return { root, paths, registry, admin, deps, principal };
}

test("create_agent dryRun reports all refused fields (effort, KB source, MCP, workspace, skills) with reasons and next steps, without writing or claiming idempotency", async () => {
  const f = setup();
  const key = "create-debug-1";
  const bad = await executeTenantAgentTool("create_agent", {
    name: "Debug大屎",
    model: "magpie.sol",
    thinkingEffort: "high",
    knowloomKbs: ["u:missing-source/cuda-docs"],
    mcpServers: ["missing-mcp"],
    workspaceDirectories: [{ kind: "path", path: join(f.root, "control"), access: "read_write", isDefault: true }],
    skills: [{ name: "my-skill", digest: "0".repeat(64) }],
    idempotencyKey: key,
    dryRun: true,
  }, f.principal, f.deps);

  expect(bad.isError).toBe(true);
  const payload = bad.payload as { code: string; message: string; details: { problems: Array<{ field: string; code: string; message: string; next?: string }> } };
  expect(payload.code).toBe("invalid_arguments");
  // Message stays within Runtime's 1000-char capability message budget so the model never loses actionable fields.
  expect(payload.message.length).toBeLessThanOrEqual(900);
  const byField = new Map(payload.details.problems.map(p => [p.field, p]));
  expect([...byField.keys()].sort()).toEqual(["knowloomKbs", "mcpServers", "skills", "thinkingEffort", "workspaceDirectories"]);
  expect(byField.get("thinkingEffort")!.code).toBe("thinking_effort_unsupported");
  expect(byField.get("thinkingEffort")!.message).toContain("magpie.sol");
  expect(byField.get("thinkingEffort")!.next).toContain("Omit thinkingEffort");
  expect(byField.get("knowloomKbs")!.next).toContain("update_agent");
  expect(byField.get("mcpServers")!.next).toContain("list_mcp_servers");
  expect(byField.get("skills")!.next).toContain("attach_agent_skills");
  expect(byField.get("workspaceDirectories")!.message).toContain("VoxLoom");
  // Nothing was written or claimed: the same idempotency key works once the caller fixes/omits the refused fields.
  expect(f.registry.listAgents()).toHaveLength(0);
  expect(f.registry.accounts().mcpIdempotencyRecord(OWNER, "create_agent", key)).toBeNull();

  const fixedDry = await executeTenantAgentTool("create_agent", {
    name: "Debug大屎", model: "magpie.sol", mcpServers: ["known-mcp"], idempotencyKey: key, dryRun: true,
  }, f.principal, f.deps);
  expect(fixedDry).toEqual({ isError: false, payload: { dryRun: true, valid: true } });

  const created = await executeTenantAgentTool("create_agent", {
    name: "Debug大屎", model: "magpie.sol", mcpServers: ["known-mcp"], idempotencyKey: key,
  }, f.principal, f.deps);
  expect(created.isError).toBe(false);
  expect(f.registry.listAgents().map(a => a.displayName)).toEqual(["Debug大屎"]);
});

test("through admin-port: an Agent gets immediate field-level guidance before any approval card is created, then succeeds after adapting", async () => {
  const f = setup();
  const confirms: unknown[] = [];
  const receipts: unknown[] = [];
  const tenant: TenantToolClient = {
    invoke: (p, name, args) => executeTenantAgentTool(name, args, p, f.deps),
  };
  const port = createAdminPort({
    principal: { userId: OWNER, displayName: "Owner", preset: "management", channel: "chat" },
    tenant,
    currentAgent: { ownerAccountId: OWNER, agentId: "flyclaw" },
    usable: async () => true,
    ownerInteractive: true,
    context: () => ({ principal: f.principal, models: () => [], service: {} }) as unknown as ControlContext,
    confirm: async (_agentId, change) => { confirms.push(change); return { status: "applied" }; },
    receipt: facts => receipts.push(facts),
  });
  const sig = { signal: new AbortController().signal, deadlineAt: null };

  // First try: model does not support thinkingEffort: "high" -> rejected immediately, nothing proposed.
  const first = await port.invoke("create_agent", {
    name: "Debug大屎", model: "magpie.sol", thinkingEffort: "high", idempotencyKey: "k1",
  }, sig);
  expect(first.ok).toBe(false);
  if (first.ok) throw new Error("expected refusal");
  expect(first.code).toBe("invalid_arguments");
  expect(first.message).toContain("thinkingEffort");
  expect(first.message).toContain("magpie.sol");
  expect(first.message).toContain("Omit thinkingEffort");
  expect(first.message).toContain("Nothing was proposed to the owner.");
  expect(first.message.length).toBeLessThanOrEqual(1000);
  expect(confirms).toHaveLength(0);

  // Agent adapts: drops thinkingEffort -> passes validation and proposes to owner with full card items.
  const second = await port.invoke("create_agent", {
    name: "Debug大屎", model: "magpie.sol", idempotencyKey: "k2",
  }, sig);
  expect(second).toMatchObject({ ok: true, payload: { status: "applied", needsApproval: ["displayName", "modelId"] } });
  expect(confirms).toHaveLength(1);
});

test("direct create_agent / update_agent surface Zod and workspace errors as invalid_arguments with exact reasons instead of internal_error", async () => {
  const f = setup();
  const badProfile = await executeTenantAgentTool("create_agent", {
    name: "Debug大屎",
    model: "magpie.sol",
    serviceProfile: { portrait: "engineering", specialty: "<b>bad html</b>", tagline: "t", intro: "i", example: "e" },
    idempotencyKey: "k-zod",
  }, f.principal, f.deps);
  expect(badProfile.isError).toBe(true);
  expect(badProfile.payload).toMatchObject({ code: "invalid_arguments" });
  expect((badProfile.payload as { message: string }).message).toContain("serviceProfile.specialty");

  const badWorkspace = await executeTenantAgentTool("create_agent", {
    name: "Debug大屎",
    model: "magpie.sol",
    workspaceDirectories: [{ kind: "path", path: join(f.root, "control"), access: "read_write", isDefault: true }],
    idempotencyKey: "k-ws",
  }, f.principal, f.deps);
  expect(badWorkspace.isError).toBe(true);
  expect(badWorkspace.payload).toMatchObject({ code: "invalid_arguments" });
  expect((badWorkspace.payload as { message: string }).message).toContain("VoxLoom");
});

test("a Change that still fails after owner approval keeps the refusing tool's message in its outcome", () => {
  const approvals = new SelfApprovals(() => 1_000);
  const created = approvals.create({
    userId: OWNER, requestId: "req-1", ownerAccountId: OWNER, agentId: "", origin: "model", tool: "voxloom_admin.create_agent",
    change: { kind: "agent_create", expectedRevision: 0, patch: { name: "Debug大屎" }, items: [{ key: "displayName", field: "displayName", tier: "confirm", before: null, after: "Debug大屎" }] },
  });
  approvals.decide(OWNER, "req-1", created.approvalId, created.revision, "approve");
  const err = new ThinkingEffortUnsupportedError("magpie.sol", "high", []);
  approvals.finish(created.approvalId, "failed", { failureCode: "invalid_arguments", failureMessage: err.message });
  const view = approvals.change(OWNER, created.approvalId)!;
  expect(view.state).toBe("failed");
  expect(view.failure).toEqual({ code: "invalid_arguments" });
  expect(view.outcome).toContain("批准后执行失败，未做任何修改。原因：");
  expect(view.outcome).toContain("magpie.sol");
  expect(view.outcome).toContain("high");
});
