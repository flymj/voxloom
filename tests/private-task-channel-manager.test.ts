import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCOUNT_SCHEMA, AccountStore } from "../src/accounts/store.ts";
import { AccountWorkerManager, type AccountWorkerProcess, type AccountWorkerSpawnOptions } from "../src/accounts/worker-manager.ts";
import * as tenantLayout from "../src/accounts/tenant-layout.ts";
import * as proxyModule from "../src/admin/llm-proxy.ts";
import { ChannelTaskLedger } from "../src/accounts/personal-tools/channel-ledger.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { AdminService } from "../src/admin/admin-service.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

class FakeChild implements AccountWorkerProcess {
  pid = 123456789; stderr = null; finished = Promise.withResolvers<number>(); exited = this.finished.promise; sent: Array<Record<string, unknown>> = [];
  constructor(readonly options: AccountWorkerSpawnOptions) {}
  send(message: unknown) { this.sent.push(message as Record<string, unknown>); }
  disconnect() { this.options.onDisconnect(); this.finished.resolve(0); }
  kill() { this.finished.resolve(0); }
}

async function fixture(kind: "serve" | "console" = "serve", chatOnly = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-ptc-mgr-")));
  const db = new Database(":memory:"); db.exec(ACCOUNT_SCHEMA);
  const accounts = new AccountStore(db);
  const id = crypto.randomUUID();
  db.query("INSERT INTO app_users(user_id,username,display_name,password_hash,enabled,created_at) VALUES(?,?,?,?,1,0)").run(id, "tenant", "Test", "unused");
  const command = spyOn(tenantLayout, "accountWorkerCommand").mockImplementation(() => ["fake-worker"]);
  const proxy = spyOn(proxyModule, "ensureLlmProxy").mockReturnValue({
    url: "http://127.0.0.1:1", issueToken: () => "synthetic", revokeToken() {}, grantPrivateModel: () => "synthetic", revokePrivateModel() {}, async stop() {},
  });
  const ledger = ChannelTaskLedger.open(root);
  const children: FakeChild[] = [];
  const manager = new AccountWorkerManager({ paths: resolvePaths(root, {}), accounts, kind, chatOnly, provisions: false, privateTaskLedger: () => ledger,
    spawn(options) { const c = new FakeChild(options); children.push(c); queueMicrotask(() => options.ipc({ type: "ready", origin: "http://127.0.0.1:12345", token: "a".repeat(32) })); return c; } });
  cleanups.push(() => manager.close(), () => { ledger.close(); db.close(); command.mockRestore(); proxy.mockRestore(); rmSync(root, { recursive: true, force: true }); });
  // Prepare the tenant registry before the worker is spawned is not possible; seed it right after the spawn.
  await manager.ensure(id);
  const child = children[0]!;
  const registry = Registry.open(join(child.options.cwd, "registry.sqlite"));
  const tenantPaths = resolvePaths(child.options.cwd, {});
  const workspaces = new WorkspaceManager(tenantPaths.workspacesDir);
  const admin = new AdminService({ registry, workspaces, paths: tenantPaths, credentials: CredentialStore.open(tenantPaths.credentialsFile) });
  const agent = admin.createAgent({ displayName: "Worker", modelId: "fixture:model" });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "g1", seenAt: 1 });
  const inst = registry.bindGroup("c1", "g1", agent.agentId, null);
  admin.setInstallationTaskMode(inst.installationId, "private_task", inst.revision);
  workspaces.close(); registry.close();
  const input = { provider: "dingtalk", hostAccountId: id, connectionId: "c1", installationId: inst.installationId, conversationId: "g1", conversationKind: "group", messageId: "m1",
    ingressRobotCode: "robot", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "s1", displayName: "Ada" }, agentOwnerId: id, agentId: agent.agentId, agentRevision: 1, text: "hi" };
  const tick = () => new Promise<void>(r => setTimeout(r, 20));
  return { id, child, ledger, manager, input, tick };
}

test("the manager routes a worker's intake into the ledger under that worker's account", async () => {
  const f = await fixture();
  f.child.options.ipc({ type: "private_task_intake", requestId: "a", input: f.input });
  await f.tick();
  expect(f.child.sent.at(-1)).toEqual({ type: "private_task_intake_result", requestId: "a", result: "ok", created: true });
  expect(f.ledger.listIntake({ limit: 5 })).toMatchObject([{ hostAccountId: f.id }]);
  f.child.options.ipc({ type: "private_task_intake", requestId: "b", input: { ...f.input, hostAccountId: crypto.randomUUID() } });
  await f.tick();
  expect(f.child.sent.at(-1)).toMatchObject({ result: "refused", code: "intake_account_mismatch" });
  expect(f.ledger.listIntake({ limit: 5 })).toHaveLength(1);
});

test("the pump starts when the worker is ready, forwards over IPC, and stops with the worker", async () => {
  const f = await fixture();
  const intakeId = f.ledger.submitIntake(f.input as never).intakeId;
  f.ledger.enqueueDelivery({ intakeId, dedupeKey: "k", kind: "result", audience: "initiator", text: "reply" });
  await new Promise<void>(r => setTimeout(r, 1_300));
  const request = f.child.sent.find(m => m.type === "private_task_delivery");
  expect(request).toMatchObject({ delivery: { text: "reply", conversationId: "g1" }, intake: { subjectId: "s1" } });
  f.child.options.ipc({ type: "private_task_delivery_result", requestId: request!.requestId, result: "sent" });
  await f.tick();
  expect(f.ledger.listDeliveries({ intakeId })[0]).toMatchObject({ state: "sent" });
  await f.manager.close();
  const before = f.child.sent.length;
  f.ledger.enqueueDelivery({ intakeId, dedupeKey: "k2", kind: "result", audience: "initiator", text: "later" });
  await new Promise<void>(r => setTimeout(r, 1_300));
  expect(f.child.sent.length).toBe(before);
  expect(f.ledger.listDeliveries({ intakeId }).find(d => d.dedupeKey === "k2")).toMatchObject({ state: "queued" });
});

test.each([["console", false], ["serve", true]] as const)("%s workers (chatOnly=%s) get no private-task channel", async (kind, chatOnly) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-ptc-none-")));
  const db = new Database(":memory:"); db.exec(ACCOUNT_SCHEMA);
  const accounts = new AccountStore(db);
  const id = crypto.randomUUID();
  db.query("INSERT INTO app_users(user_id,username,display_name,password_hash,enabled,created_at) VALUES(?,?,?,?,1,0)").run(id, "tenant", "Test", "unused");
  const command = spyOn(tenantLayout, "accountWorkerCommand").mockImplementation(() => ["fake-worker"]);
  const proxy = spyOn(proxyModule, "ensureLlmProxy").mockReturnValue({
    url: "http://127.0.0.1:1", issueToken: () => "synthetic", revokeToken() {}, grantPrivateModel: () => "synthetic", revokePrivateModel() {}, async stop() {},
  });
  let opened = 0;
  const children: FakeChild[] = [];
  const manager = new AccountWorkerManager({ paths: resolvePaths(root, {}), accounts, kind, chatOnly, provisions: false, privateTaskLedger: () => { opened += 1; return null; },
    spawn(options) { const c = new FakeChild(options); children.push(c); queueMicrotask(() => options.ipc({ type: "ready", origin: "http://127.0.0.1:12345", token: "a".repeat(32) })); return c; } });
  cleanups.push(() => manager.close(), () => { db.close(); command.mockRestore(); proxy.mockRestore(); rmSync(root, { recursive: true, force: true }); });
  await manager.ensure(id);
  children[0]!.options.ipc({ type: "private_task_intake", requestId: "a", input: {} });
  await new Promise<void>(r => setTimeout(r, 20));
  expect(children[0]!.sent).toEqual([]);
  expect(opened).toBe(0);
});
