import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { AdminService } from "../src/admin/admin-service.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { agentCreateSchema, KB_QA_INSTRUCTIONS } from "../src/domain.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

// QA-lane S4: `readOnly` is deprecated. 「仅问答」 is the conversation's task mode (installation answer_only); the Agent key is
// accepted for one release, ignored, and never shapes directories, routing or capabilities.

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

describe("readOnly is accepted and ignored", () => {
  test("the schema reads it back as false and leaves the working directories alone; a non-boolean is still refused", () => {
    expect(agentCreateSchema.parse(base)).toMatchObject({ readOnly: false, workspaceDirectories: [{ kind: "home", access: "read_write" }] });
    expect(agentCreateSchema.parse({ ...base, readOnly: true })).toMatchObject({ readOnly: false, workspaceDirectories: [rw] });
    expect(agentCreateSchema.parse({ ...base, readOnly: true, workspaceDirectories: [rw] }).readOnly).toBe(false);
    expect(agentCreateSchema.safeParse({ ...base, readOnly: "yes" }).success).toBe(false);
  });

  test("the registry and the admin service store false whatever the caller sent, on create and update", () => {
    const { registry, admin } = service();
    const created = registry.createAgent({ ...base, readOnly: true });
    expect(created.readOnly).toBe(false);
    expect(registry.getAgent(created.agentId)!.workspaceDirectories).toEqual([rw]);
    const updated = registry.updateAgent(created.agentId, created.revision, { readOnly: true });
    expect(updated.readOnly).toBe(false);
    const viaAdmin = admin.createAgent({ ...base, readOnly: true, workspaceDirectories: [rw] });
    expect(viaAdmin.readOnly).toBe(false);
    expect(admin.updateAgent(viaAdmin.agentId, viaAdmin.revision, { readOnly: true }).readOnly).toBe(false);
  });

  test("schema 83 clears a stored flag left by an older registry", () => {
    const { registry, paths } = service();
    const created = registry.createAgent(base);
    registry.close();
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const db = new Database(paths.registryDb);
    db.exec(`UPDATE agents SET read_only=1 WHERE agent_id='${created.agentId}'`);
    db.exec("UPDATE schema_meta SET version=82");
    db.close();
    const upgraded = Registry.open(paths.registryDb);
    cleanups.push(() => upgraded.close());
    expect(upgraded.getAgent(created.agentId)!.readOnly).toBe(false);
  });

  test("POST and PATCH /agents accept the key, answer 201/200 and report readOnly false", async () => {
    const dir = root();
    const host = await startAdminConsole({ paths: resolvePaths(dir), port: 0, runtimeConfig: async () => ({ ok: true }) });
    cleanups.push(() => host.stop());
    const call = (method: string, path: string, body?: unknown) => fetch(host.origin + path, {
      method, headers: { authorization: `Bearer ${host.token}`, origin: host.origin, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const ok = await call("POST", "/api/admin/v1/agents", { ...base, readOnly: true, workspaceDirectories: [rw] });
    expect(ok.status).toBe(201);
    const created = await ok.json() as { agentId: string; revision: number; readOnly: boolean };
    expect(created.readOnly).toBe(false);
    const patch = await call("PATCH", `/api/admin/v1/agents/${created.agentId}`, { expectedRevision: created.revision, readOnly: true });
    expect(patch.status).toBe(200);
    expect(((await patch.json()) as { readOnly: boolean }).readOnly).toBe(false);
  });
});

describe("CLI", () => {
  test("--read-only / --no-read-only print a deprecation hint and change nothing; --preset kb is the instruction template only", async () => {
    const dir = root();
    const added = await runCli(["--data-dir", dir, "agent", "add", "--name", "QA", "--model", "fixture:model", "--read-only", "--json"]);
    expect(added.code).toBe(0);
    expect(added.stderr).toContain("已弃用");
    expect(added.stderr).toContain("installation task-mode");
    expect(JSON.parse(added.stdout)).toMatchObject({ readOnly: false, workspaceDirectories: [{ kind: "home", access: "read_write" }] });
    const preset = await runCli(["--data-dir", dir, "agent", "add", "--name", "KB", "--model", "fixture:model", "--preset", "kb", "--json"]);
    expect(preset.code).toBe(0);
    expect(preset.stderr).toBe("");
    expect(JSON.parse(preset.stdout)).toMatchObject({ readOnly: false, instructions: KB_QA_INSTRUCTIONS, workspaceDirectories: [{ kind: "home", access: "read_write" }] });
    const explicit = await runCli(["--data-dir", dir, "agent", "add", "--name", "KB2", "--model", "fixture:model", "--preset", "kb", "--instructions", "mine", "--json"]);
    expect(JSON.parse(explicit.stdout)).toMatchObject({ readOnly: false, instructions: "mine" });
    const plain = JSON.parse((await runCli(["--data-dir", dir, "agent", "add", "--name", "Plain", "--model", "fixture:model", "--json"])).stdout) as { agentId: string; revision: number };
    const on = await runCli(["--data-dir", dir, "agent", "update", "--agent", plain.agentId, "--expected-revision", String(plain.revision), "--read-only", "--json"]);
    expect(on.code).toBe(0);
    expect(on.stderr).toContain("已弃用");
    const after = JSON.parse(on.stdout) as { revision: number; readOnly: boolean; workspaceDirectories: Array<{ access: string }> };
    expect(after).toMatchObject({ readOnly: false, workspaceDirectories: [{ access: "read_write" }] });
    const off = await runCli(["--data-dir", dir, "agent", "update", "--agent", plain.agentId, "--expected-revision", String(after.revision), "--no-read-only", "--json"]);
    expect(off.code).toBe(0);
    expect(off.stderr).toContain("已弃用");
    expect((await runCli(["--data-dir", dir, "agent", "update", "--agent", plain.agentId, "--expected-revision", "9", "--preset", "kb"])).code).not.toBe(0);
    expect((await runCli(["--data-dir", dir, "agent", "add", "--name", "Z", "--model", "fixture:model", "--read-only", "--no-read-only"])).code).not.toBe(0);
  });
});
