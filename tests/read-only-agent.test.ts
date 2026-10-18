import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { AdminReadOnlyAgentError, AdminService } from "../src/admin/admin-service.ts";
import { classifyAgentChange } from "../src/admin/agent-change.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { agentCreateSchema, KB_QA_INSTRUCTIONS } from "../src/domain.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const roots: string[] = [];
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const root of roots.splice(0)) removeAccountTestRoot(root);
});
function root(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-read-only-")));
  roots.push(dir);
  return dir;
}
function service() {
  const dir = root();
  const paths = resolvePaths(dir);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  return { dir, paths, registry, admin: new AdminService({ registry, workspaces: new WorkspaceManager(paths.workspacesDir), credentials: CredentialStore.open(paths.credentialsFile), paths }) };
}
const base = { displayName: "KB", modelId: "fixture:model", instructions: "answer" };
const rw = { kind: "home" as const, path: "", access: "read_write" as const, isDefault: true };
const ro = { ...rw, access: "read_only" as const };

describe("readOnly in the domain", () => {
  test("defaults to false; a read-only Agent's default home is read_only; an explicit read_write directory is refused", () => {
    expect(agentCreateSchema.parse(base)).toMatchObject({ readOnly: false, workspaceDirectories: [{ kind: "home", access: "read_write" }] });
    expect(agentCreateSchema.parse({ ...base, readOnly: true }).workspaceDirectories).toEqual([ro]);
    expect(agentCreateSchema.parse({ ...base, readOnly: true, workspaceDirectories: [ro] }).readOnly).toBe(true);
    const refused = agentCreateSchema.safeParse({ ...base, readOnly: true, workspaceDirectories: [rw] });
    expect(refused.success).toBe(false);
    expect(refused.success ? "" : refused.error.issues[0]!.message).toContain("read_only_agent");
    expect(agentCreateSchema.safeParse({ ...base, readOnly: "yes" }).success).toBe(false);
  });

  test("the registry stores the flag on create/update and in the revision history; a read-write directory cannot be combined with it", () => {
    const { registry } = service();
    const created = registry.createAgent({ ...base, readOnly: true });
    expect(created.readOnly).toBe(true);
    expect(registry.getAgent(created.agentId)!.workspaceDirectories).toEqual([ro]);
    expect(() => registry.updateAgent(created.agentId, created.revision, { workspaceDirectories: [rw] })).toThrow();
    const plain = registry.createAgent(base);
    expect(plain.readOnly).toBe(false);
    const turnedOn = registry.updateAgent(plain.agentId, plain.revision, { readOnly: true, workspaceDirectories: [ro] });
    expect(turnedOn.readOnly).toBe(true);
    expect(registry.getAgentRevision(plain.agentId, plain.revision)!.readOnly).toBe(false);
    expect(registry.getAgentRevision(plain.agentId, turnedOn.revision)!.readOnly).toBe(true);
    const off = registry.updateAgent(plain.agentId, turnedOn.revision, { readOnly: false });
    expect(off.readOnly).toBe(false);
  });

  test("leaving read-only is a confirm-tier change; entering it is direct", () => {
    const { registry } = service();
    const agent = registry.createAgent({ ...base, readOnly: true });
    const plain = registry.createAgent(base);
    const keys = (before: typeof agent, after: typeof agent) => classifyAgentChange(before, after).items.filter(item => item.field === "readOnly").map(item => item.tier);
    expect(keys(agent, { ...agent, readOnly: false })).toEqual(["confirm"]);
    expect(keys(plain, { ...plain, readOnly: true })).toEqual(["direct"]);
  });
});

describe("admin service and HTTP: 400 read_only_agent", () => {
  test("the admin service refuses a read-write directory for a read-only Agent on create and update", () => {
    const { admin } = service();
    expect(() => admin.createAgent({ ...base, readOnly: true, workspaceDirectories: [rw] })).toThrow(AdminReadOnlyAgentError);
    const created = admin.createAgent({ ...base, readOnly: true });
    expect(created.workspaceDirectories).toEqual([ro]);
    expect(() => admin.updateAgent(created.agentId, created.revision, { workspaceDirectories: [rw] })).toThrow(AdminReadOnlyAgentError);
    const plain = admin.createAgent(base);
    // Turning the flag on while a directory is still read_write is the same refusal.
    expect(() => admin.updateAgent(plain.agentId, plain.revision, { readOnly: true })).toThrow(AdminReadOnlyAgentError);
    expect(admin.updateAgent(plain.agentId, plain.revision, { readOnly: true, workspaceDirectories: [ro] }).readOnly).toBe(true);
  });

  test("POST and PATCH /agents answer 400 read_only_agent; a valid read-only Agent is created and appears in the view", async () => {
    const dir = root();
    const host = await startAdminConsole({ paths: resolvePaths(dir), port: 0, runtimeConfig: async () => ({ ok: true }) });
    cleanups.push(() => host.stop());
    const call = (method: string, path: string, body?: unknown) => fetch(host.origin + path, {
      method, headers: { authorization: `Bearer ${host.token}`, origin: host.origin, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const bad = await call("POST", "/api/admin/v1/agents", { ...base, readOnly: true, workspaceDirectories: [rw] });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: "read_only_agent" });
    const ok = await call("POST", "/api/admin/v1/agents", { ...base, readOnly: true });
    expect(ok.status).toBe(201);
    const created = await ok.json() as { agentId: string; revision: number; readOnly: boolean };
    expect(created.readOnly).toBe(true);
    const patch = await call("PATCH", `/api/admin/v1/agents/${created.agentId}`, { expectedRevision: created.revision, workspaceDirectories: [rw] });
    expect(patch.status).toBe(400);
    expect(await patch.json()).toMatchObject({ code: "read_only_agent" });
    const listed = await (await call("GET", "/api/admin/v1/agents")).json() as Array<{ agentId: string; readOnly: boolean }>;
    expect(listed.find(item => item.agentId === created.agentId)!.readOnly).toBe(true);
  });
});

describe("CLI", () => {
  test("agent add --read-only, --preset kb (template), update --read-only/--no-read-only", async () => {
    const dir = root();
    const added = await runCli(["--data-dir", dir, "agent", "add", "--name", "QA", "--model", "fixture:model", "--read-only", "--json"]);
    expect(added.code).toBe(0);
    expect(JSON.parse(added.stdout)).toMatchObject({ readOnly: true, workspaceDirectories: [{ kind: "home", access: "read_only" }] });
    const preset = await runCli(["--data-dir", dir, "agent", "add", "--name", "KB", "--model", "fixture:model", "--preset", "kb", "--json"]);
    expect(preset.code).toBe(0);
    expect(JSON.parse(preset.stdout)).toMatchObject({ readOnly: true, instructions: KB_QA_INSTRUCTIONS });
    const explicit = await runCli(["--data-dir", dir, "agent", "add", "--name", "KB2", "--model", "fixture:model", "--preset", "kb", "--instructions", "mine", "--json"]);
    expect(JSON.parse(explicit.stdout)).toMatchObject({ readOnly: true, instructions: "mine" });
    const conflict = await runCli(["--data-dir", dir, "agent", "add", "--name", "X", "--model", "fixture:model", "--read-only", "--workspace-dirs", JSON.stringify([rw]), "--json"]);
    expect(conflict.code).not.toBe(0);
    const plainAdd = await runCli(["--data-dir", dir, "agent", "add", "--name", "Plain", "--model", "fixture:model", "--json"]);
    const plain = JSON.parse(plainAdd.stdout) as { agentId: string; revision: number; readOnly: boolean };
    expect(plain.readOnly).toBe(false);
    // update --read-only lowers the directories in the same write.
    const on = await runCli(["--data-dir", dir, "agent", "update", "--agent", plain.agentId, "--expected-revision", String(plain.revision), "--read-only", "--json"]);
    expect(on.code).toBe(0);
    const turnedOn = JSON.parse(on.stdout) as { revision: number; readOnly: boolean; workspaceDirectories: Array<{ access: string }> };
    expect(turnedOn).toMatchObject({ readOnly: true, workspaceDirectories: [{ access: "read_only" }] });
    // Leaving read-only widens: it needs the acknowledgement key.
    const preview = await runCli(["--data-dir", dir, "agent", "update", "--agent", plain.agentId, "--expected-revision", String(turnedOn.revision), "--no-read-only", "--json"]);
    expect(preview.code).toBe(3);
    const off = await runCli(["--data-dir", dir, "agent", "update", "--agent", plain.agentId, "--expected-revision", String(turnedOn.revision), "--no-read-only", "--ack", "readOnly", "--json"]);
    expect(off.code).toBe(0);
    expect(JSON.parse(off.stdout)).toMatchObject({ readOnly: false });
    expect((await runCli(["--data-dir", dir, "agent", "update", "--agent", plain.agentId, "--expected-revision", "9", "--preset", "kb"])).code).not.toBe(0);
    expect((await runCli(["--data-dir", dir, "agent", "add", "--name", "Z", "--model", "fixture:model", "--read-only", "--no-read-only"])).code).not.toBe(0);
  });
});
