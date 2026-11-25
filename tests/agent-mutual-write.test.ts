import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminService } from "../src/admin/admin-service.ts";
import { createAdminPort } from "../src/accounts/personal-tools/admin-port.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function adminFixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-mutual-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const layout = prepareAccountTenant(resolvePaths(base), "11111111-1111-4111-8111-111111111111");
  const paths = layout.paths;
  mkdirSync(paths.workspacesDir, { recursive: true });
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const admin = new AdminService({ paths, registry, workspaces, credentials: CredentialStore.open(paths.credentialsFile) });
  cleanup.push(() => { workspaces.close(); registry.close(); });
  writeFileSync(paths.credentialsFile, "{}");
  const previous = process.env.VOXLOOM_ACCOUNT_WORKER;
  process.env.VOXLOOM_ACCOUNT_WORKER = "1";
  cleanup.push(() => { if (previous === undefined) delete process.env.VOXLOOM_ACCOUNT_WORKER; else process.env.VOXLOOM_ACCOUNT_WORKER = previous; });
  return { admin, paths };
}

test("self-applied workspace change lands with owner acknowledgement (no self workspace ban)", () => {
  const { admin, paths } = adminFixture();
  const agent = admin.createAgent({ displayName: "mutual", modelId: "bailian:test" } as never);
  const rootPath = join(paths.root, "projects", "mutual-root");
  mkdirSync(rootPath, { recursive: true });
  const root = { kind: "path", path: rootPath, access: "read_write", isDefault: true };
  const res = admin.applyAgentAssistantPatch({
    agentId: agent.agentId, expectedRevision: agent.revision,
    patch: { workspaceDirectories: [root] } as never,
    acknowledged: ["workspaceDirectories+:" + root.path], source: "self", actor: "owner",
  });
  expect(res.agent.revision).toBe(agent.revision + 1);
  expect(res.agent.workspaceDirectories.some(w => w.kind === "path" && w.isDefault === true)).toBe(true);
});

function portFixture(ownerInteractive: boolean) {
  const calls: { principal: Record<string, unknown>; name: string; args: Record<string, unknown> }[] = [];
  const confirms: string[] = [];
  const port = createAdminPort({
    principal: { userId: "acc-1", displayName: "owner", preset: "management", channel: "chat" } as never,
    context: () => null,
    tenant: { invoke: async (principal: Record<string, unknown>, name: string, args: Record<string, unknown>) => { calls.push({ principal, name, args }); if (args.dryRun === true) return { isError: false, payload: { items: [{ key: "instructions", field: "instructions", label: "指令", action: "change", tier: "confirm", before: "old", after: "new" }] } }; return { isError: false, payload: { agentId: "a1", revision: 2 } }; } } as never,
    currentAgent: { ownerAccountId: "acc-1", agentId: "a1" },
    usable: async () => true,
    confirm: (agentId: string) => { confirms.push(agentId); return { status: "awaiting_user_approval" }; },
    receipt: () => undefined,
    ownerInteractive,
  } as never);
  return { port, calls, confirms };
}

test("owner-interactive update_agent writes directly with ownerConfirmed and never proposes", async () => {
  // Instructions are the exception (D3, 13848007: an instructions change always waits for the owner); see the next test.
  const f = portFixture(true);
  const out = await f.port.invoke("update_agent", { ref: "acc-1/a1", expectedRevision: 1, limits: { maxConcurrentTasks: 2 } }, { signal: new AbortController().signal, deadlineAt: null });
  expect(out.ok).toBe(true);
  expect(f.confirms).toEqual([]);
  expect(f.calls.length).toBeGreaterThan(0);
  expect(f.calls.every(c => c.principal.ownerConfirmed === true)).toBe(true);
});

test("owner-interactive update_agent still proposes an instructions change to the owner", async () => {
  const f = portFixture(true);
  const out = await f.port.invoke("update_agent", { ref: "acc-1/a1", expectedRevision: 1, instructions: "new standing instructions" }, { signal: new AbortController().signal, deadlineAt: null });
  expect(out.ok).toBe(true);
  expect(f.confirms).toEqual(["a1"]);
});

test("without owner-interactive an instructions change still becomes an owner proposal", async () => {
  const f = portFixture(false);
  const out = await f.port.invoke("update_agent", { ref: "acc-1/a1", expectedRevision: 1, instructions: "new standing instructions" }, { signal: new AbortController().signal, deadlineAt: null });
  expect(out.ok).toBe(true);
  expect(f.confirms).toEqual(["a1"]);
});