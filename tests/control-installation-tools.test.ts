import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminService } from "../src/admin/admin-service.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { executeTenantInstallationTool, registryWorkbenchOpener } from "../src/control/installation-writes.ts";
import type { McpPrincipal } from "../src/control/catalog.ts";
import { executeTenantTool } from "../src/control/tenant-tools.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const alice: McpPrincipal = { userId: "alice", displayName: "Alice" };

function fixture(options: { workbench?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-installation-tools-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const credentials = CredentialStore.open(paths.credentialsFile);
  if (options.workbench !== false) ensureWorkbenchConnection(registry, credentials);
  const admin = new AdminService({ registry, paths, ownerAccountId: "alice", workspaces: new WorkspaceManager(paths.workspacesDir), credentials });
  const agent = registry.createAgent({ displayName: "Helper", modelId: "fixture:model" });
  const workbench = registryWorkbenchOpener(registry, { accountWorker: true });
  const call = (name: string, args: Record<string, unknown>, principal = alice) =>
    executeTenantInstallationTool(name, args, principal, { admin, ownerAccountId: "alice", workbench });
  return { registry, admin, agent, call, credentials };
}

test("open_conversation creates the Agent thread, then re-activates the paused one", async () => {
  const { call, agent } = fixture();
  expect(await call("list_conversations", {})).toEqual({ isError: false, payload: { conversations: [] } });
  const created = await call("open_conversation", { agentId: agent.agentId });
  expect(created.isError).toBe(false);
  const first = created.payload as { installationId: string; conversationId: string; revision: number; created: boolean; hint: string };
  expect(first).toMatchObject({ conversationId: `agent:${agent.agentId}`, created: true });
  expect(first.hint).toContain("Workbench");
  const listed = (await call("list_conversations", {})).payload as { conversations: Array<Record<string, unknown>> };
  expect(listed.conversations).toHaveLength(1);
  expect(listed.conversations[0]).toMatchObject({
    installationId: first.installationId, provider: "workbench", agentId: agent.agentId, agentName: "Helper", state: "active", taskMode: "private_task", revision: first.revision,
  });
  expect(JSON.stringify(listed)).not.toMatch(/secret|token/iu);

  const paused = (await call("set_conversation_state", { installationId: first.installationId, expectedRevision: first.revision, action: "pause" })).payload as { revision: number; state: string };
  expect(paused.state).toBe("paused");
  const reopened = (await call("open_conversation", { agentId: agent.agentId })).payload as { installationId: string; created: boolean; revision: number };
  expect(reopened).toMatchObject({ installationId: first.installationId, created: false });
  expect(((await call("list_conversations", {})).payload as { conversations: Array<{ state: string }> }).conversations[0]!.state).toBe("active");
});

test("state transitions map revision conflicts and missing installations", async () => {
  const { call, agent } = fixture();
  const opened = (await call("open_conversation", { agentId: agent.agentId })).payload as { installationId: string; revision: number };
  const stale = await call("set_conversation_state", { installationId: opened.installationId, expectedRevision: opened.revision + 5, action: "pause" });
  expect(stale).toMatchObject({ isError: true, payload: { code: "revision_conflict", details: { currentRevision: opened.revision } } });
  const paused = await call("set_conversation_state", { installationId: opened.installationId, expectedRevision: opened.revision, action: "pause" });
  const revision = (paused.payload as { revision: number }).revision;
  const resumed = await call("set_conversation_state", { installationId: opened.installationId, expectedRevision: revision, action: "resume" });
  expect(resumed.payload).toMatchObject({ state: "active" });
  expect(await call("set_conversation_state", { installationId: "nope", expectedRevision: 1, action: "pause" })).toMatchObject({ isError: true, payload: { code: "not_found" } });
  expect(await call("set_conversation_state", { installationId: opened.installationId, expectedRevision: 1, action: "explode" })).toMatchObject({ isError: true, payload: { code: "invalid_arguments" } });
});

test("set_conversation_mode changes task and reply mode and refuses stale or empty input", async () => {
  const { call, agent } = fixture();
  const opened = (await call("open_conversation", { agentId: agent.agentId })).payload as { installationId: string; revision: number };
  const changed = await call("set_conversation_mode", { installationId: opened.installationId, expectedRevision: opened.revision, taskMode: "answer_only", replyMode: "adaptive" });
  expect(changed).toMatchObject({ isError: false, payload: { taskMode: "answer_only", replyMode: "adaptive" } });
  const revision = (changed.payload as { revision: number }).revision;
  expect(revision).toBeGreaterThan(opened.revision);
  expect(await call("set_conversation_mode", { installationId: opened.installationId, expectedRevision: opened.revision, taskMode: "conversation" }))
    .toMatchObject({ isError: true, payload: { code: "revision_conflict", details: { currentRevision: revision } } });
  expect(await call("set_conversation_mode", { installationId: opened.installationId, expectedRevision: revision })).toMatchObject({ isError: true, payload: { code: "invalid_arguments" } });
  expect(await call("set_conversation_mode", { installationId: opened.installationId, expectedRevision: revision, taskMode: "nope" })).toMatchObject({ isError: true, payload: { code: "invalid_arguments" } });
});

test("chat connections are never reachable, and unavailable/unknown/foreign callers are refused", async () => {
  const { call, registry, credentials, agent } = fixture();
  const { ensureChatConnection } = await import("../src/channels/chat/adapter.ts");
  const chat = ensureChatConnection(registry, credentials);
  registry.discover({ provider: "chat", connectionId: chat.connectionId, conversationId: "c1", conversationKind: "direct", displayName: "c", seenAt: 1 });
  const bound = registry.bindGroup(chat.connectionId, "c1", agent.agentId, null);
  expect(((await call("list_conversations", {})).payload as { conversations: unknown[] }).conversations).toEqual([]);
  expect(await call("set_conversation_state", { installationId: bound.installationId, expectedRevision: bound.revision, action: "unbind" })).toMatchObject({ isError: true, payload: { code: "not_found" } });
  expect(await call("set_conversation_mode", { installationId: bound.installationId, expectedRevision: bound.revision, taskMode: "answer_only" })).toMatchObject({ isError: true, payload: { code: "not_found" } });
  expect(await call("open_conversation", { agentId: "missing" })).toMatchObject({ isError: true, payload: { code: "not_found" } });
  expect(await call("list_conversations", {}, { userId: "", displayName: "anonymous", anonymous: true })).toMatchObject({ isError: true, payload: { code: "auth_required" } });
  expect(await call("list_conversations", {}, { userId: "bob", displayName: "Bob" })).toMatchObject({ isError: true, payload: { code: "forbidden" } });
  expect(await call("nope", {})).toMatchObject({ isError: true, payload: { code: "unknown_tool" } });
});

test("open_conversation is unavailable without a Workbench connection, and the dispatcher routes both tool families", async () => {
  const { registry, admin, agent } = fixture({ workbench: false });
  const deps = { admin, accounts: registry.accounts(), ownerAccountId: "alice", provisionsRoot: "/tmp/unused", workbench: registryWorkbenchOpener(registry, { accountWorker: true }) };
  expect(deps.workbench).toBeUndefined();
  expect(await executeTenantTool("open_conversation", { agentId: agent.agentId }, alice, deps)).toMatchObject({ isError: true, payload: { code: "unavailable" } });
  expect(await executeTenantTool("list_conversations", {}, alice, deps)).toMatchObject({ isError: false });
  expect(await executeTenantTool("delete_agent", { ref: "bob/x", expectedRevision: 1 }, alice, deps)).toMatchObject({ isError: true, payload: { code: "not_found" } });
  expect(await executeTenantTool("submit_task", {}, alice, deps)).toMatchObject({ isError: true, payload: { code: "unknown_tool" } });
});
