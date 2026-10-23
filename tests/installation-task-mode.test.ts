import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AdminService } from "../src/admin/admin-service.ts";
import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-task-mode-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  cleanups.push(() => { workspaces.close(); registry.close(); });
  const admin = new AdminService({ registry, workspaces, paths, credentials: CredentialStore.open(paths.credentialsFile) });
  const agent = admin.createAgent({ displayName: "Worker", modelId: "fixture:model" });
  const kbAgent = admin.createAgent({ displayName: "KB", modelId: "fixture:model", readOnly: true, knowloomKbs: ["kb_manual"] });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  for (const id of ["g1", "g2", "g3"]) registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: id, conversationKind: "group", displayName: id, seenAt: 1 });
  return {
    root, paths, registry, admin, agent, kbAgent,
    g1: registry.bindGroup("c1", "g1", agent.agentId, null),
    g2: registry.bindGroup("c1", "g2", kbAgent.agentId, null),
    g3: registry.bindGroup("c1", "g3", kbAgent.agentId, null),
  };
}

test("answer_only is a third task mode of the installation: stored, audited, and independent of the Agent", () => {
  const f = setup();
  expect(f.g1.taskMode).toBe("conversation");
  const answer = f.admin.setInstallationTaskMode(f.g1.installationId, "answer_only", f.g1.revision);
  expect(answer.taskMode).toBe("answer_only");
  // The same Agent stays a full Agent elsewhere.
  expect(f.registry.getAgent(f.agent.agentId)!.readOnly).toBe(false);
  const back = f.admin.setInstallationTaskMode(f.g1.installationId, "conversation", answer.revision);
  expect(back.taskMode).toBe("conversation");
  const rows = new Database(f.paths.registryDb, { readonly: true }).query("SELECT detail_json FROM audit WHERE action='installation.task_mode' ORDER BY rowid").all() as Array<{ detail_json: string }>;
  expect(rows.map(row => JSON.parse(row.detail_json).taskMode)).toEqual(["answer_only", "conversation"]);
  expect(() => f.registry.setInstallationTaskMode(f.g1.installationId, "maybe" as never, back.revision)).toThrow("invalid");
});

test("schema 82: every installation of a read-only Agent becomes answer_only; other installations are untouched", () => {
  expect(REGISTRY_SCHEMA_VERSION).toBeGreaterThanOrEqual(82);
  const f = setup();
  const g3 = f.registry.setInstallationTaskMode(f.g3.installationId, "private_task", f.g3.revision);
  const file = f.paths.registryDb;
  f.registry.close();
  const db = new Database(file);
  // A pre-S2 registry: the flag lives on the Agent only (S4 no longer stores it, so the row is set by hand).
  db.exec(`UPDATE agents SET read_only=1 WHERE agent_id='${f.kbAgent.agentId}'`);
  db.exec("UPDATE installations SET task_mode='conversation' WHERE conversation_id IN ('g2')");
  db.exec("UPDATE schema_meta SET version=81");
  db.close();
  const upgraded = Registry.open(file);
  try {
    expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(upgraded.getInstallation(f.g1.installationId)!.taskMode).toBe("conversation");
    expect(upgraded.getInstallation(f.g2.installationId)!.taskMode).toBe("answer_only");
    // An explicit private_task on a read-only Agent's group is also lowered: the Agent could never run a task there.
    expect(upgraded.getInstallation(g3.installationId)!.taskMode).toBe("answer_only");
  } finally { upgraded.close(); }
});

test("the CLI sets conversation|private_task|answer_only and rejects anything else", async () => {
  const f = setup();
  f.registry.close();
  const base = ["--data-dir", f.root];
  let revision = f.g1.revision;
  for (const mode of ["answer_only", "private_task", "conversation"] as const) {
    const result = await runCli([...base, "installation", "task-mode", "--installation", f.g1.installationId, "--mode", mode, "--expected-revision", String(revision), "--json"]);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.taskMode).toBe(mode);
    revision = parsed.revision;
  }
  const bad = await runCli([...base, "installation", "task-mode", "--installation", f.g1.installationId, "--mode", "maybe", "--expected-revision", String(revision)]);
  expect(bad.code).toBe(2);
});
