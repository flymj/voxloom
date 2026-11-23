// D3 remainder (task #7): an Agent can PROPOSE binding a discovered channel conversation to one of the owner's own
// Agents; the bind applies only after the owner approves (ownerConfirmed re-run), through the same AdminService.bindInstallation
// the operator path uses. The model can never bind directly, nor bypass the card by passing ownerConfirmed in arguments.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { executeControlTool, type ControlContext } from "../src/control/execute.ts";
import { gateConfirmTier } from "../src/control/confirm-tier.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import type { McpPrincipal } from "../src/control/catalog.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()!(); });

function removeDirForce(root: string): void {
  const unlock = (dir: string): void => {
    try { chmodSync(dir, 0o700); } catch { /* ignore */ }
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      const full = join(dir, name);
      try { const st = lstatSync(full); if (st.isDirectory()) unlock(full); else chmodSync(full, 0o600); } catch { /* ignore */ }
    }
  };
  unlock(root);
  rmSync(root, { recursive: true, force: true });
}

async function setupWorld() {
  const rawRoot = mkdtempSync(join(tmpdir(), "voxloom-channel-bind-"));
  const root = realpathSync(rawRoot);
  const paths = resolvePaths(root);
  const rootReg = Registry.open(paths.registryDb);
  const user = (await rootReg.accounts().register({ username: "alice", password: "Account-password-123" })).user;
  const tenant = prepareAccountTenant(paths, user.userId);
  const tenantReg = Registry.open(tenant.paths.registryDb);
  // The account's own robot connection, a discovered (not yet bound) group, and an owned Agent.
  tenantReg.createConnection({ connectionId: "alice-bot", displayName: "Alice 的机器人", clientId: "alice-bot", robotCode: "alice-bot", secretRef: "fixture/alice-bot", secretGeneration: 1 });
  tenantReg.discover({ provider: "dingtalk", connectionId: "alice-bot", conversationId: "monitor-group", conversationKind: "group", displayName: "巡检群", seenAt: 1 });
  const agent = tenantReg.createAgent({ displayName: "Monitor Agent", modelId: "fixture:model" });

  const service = new PersonalToolsService({
    platformRoot: root,
    isUserEnabled: () => true,
    resolveAgent: (_uid, a) => tenantReg.getAgent(a.agentId)?.enabled ? { revision: 1, catalogRevision: 1, actionIds: [] } : null,
    execution: { paths, loadAgent: (_p, ref) => (ref.ownerAccountId === user.userId ? tenantReg.getAgent(ref.agentId) : null) },
  });

  const principal: McpPrincipal = { userId: user.userId, displayName: "Alice", preset: "management", channel: "chat" };
  const makeContext = (override: Partial<ControlContext> = {}): ControlContext => ({
    principal, service, settingsPaths: tenant.paths,
    ownedAgents: () => tenantReg.listAgents(),
    agents: { list: () => [], get: (_uid, ref) => (ref.ownerAccountId === user.userId ? tenantReg.getAgent(ref.agentId) : null) as never },
    ...override,
  });

  cleanups.push(async () => { await service.drain(); service.close(); tenantReg.close(); rootReg.close(); removeDirForce(rawRoot); });
  return { root, userId: user.userId, tenantReg, agent, service, makeContext,
    args: { connectionId: "alice-bot", conversationId: "monitor-group", agentRef: `${user.userId}/${agent.agentId}` } };
}

const proposalOf = (outcome: { payload: unknown }) =>
  (outcome.payload as { code: string; details: { proposal: { tool: string; summary: string; args: Record<string, unknown>; items: Array<{ key: string; label: string; before: string; after: string }> } } });

test("an unapproved chat call is held with a host-rendered proposal and does NOT bind", async () => {
  const f = await setupWorld();
  const held = await executeControlTool("propose_channel_bind", f.args, f.makeContext());
  expect(held.isError).toBe(true);
  const p = proposalOf(held);
  expect(p.code).toBe("confirmation_required");
  expect(p.details.proposal.tool).toBe("propose_channel_bind");
  expect(p.details.proposal.args).toEqual(f.args);
  // Labels are read from HOST state (group, robot, target Agent), not model text.
  const rendered = JSON.stringify(p.details.proposal.items);
  expect(rendered).toContain("巡检群");
  expect(rendered).toContain("Alice 的机器人");
  expect(rendered).toContain("Monitor Agent");
  expect(p.details.proposal.items.length).toBeGreaterThan(0);
  // Nothing was bound.
  expect(f.tenantReg.listInstallations()).toHaveLength(0);
  // The gate alone also holds it on the chat door.
  const gated = gateConfirmTier("propose_channel_bind", f.args, f.makeContext());
  expect(gated?.isError).toBe(true);
  expect((gated!.payload as { code: string }).code).toBe("confirmation_required");
});

test("the owner-approved re-run binds through the existing AdminService.bindInstallation path", async () => {
  const f = await setupWorld();
  // The gate lets an ownerConfirmed re-run through.
  expect(gateConfirmTier("propose_channel_bind", f.args, f.makeContext({ ownerConfirmed: true }))).toBeNull();
  const applied = await executeControlTool("propose_channel_bind", f.args, f.makeContext({ ownerConfirmed: true }));
  expect(applied.isError).toBe(false);
  const payload = applied.payload as { installationId: string; agentId: string; connectionId: string; conversationId: string; state: string };
  expect(payload).toMatchObject({ agentId: f.agent.agentId, connectionId: "alice-bot", conversationId: "monitor-group", state: "active" });
  const bound = f.tenantReg.findInstallation("dingtalk", "alice-bot", "monitor-group");
  expect(bound?.agentId).toBe(f.agent.agentId);
  expect(bound?.installationId).toBe(payload.installationId);
});

test("a foreign Agent, an unknown conversation and an operator-only connection are refused, never bound", async () => {
  const f = await setupWorld();
  // Not the owner's Agent.
  const foreign = await executeControlTool("propose_channel_bind", { ...f.args, agentRef: `someone-else/${f.agent.agentId}` }, f.makeContext({ ownerConfirmed: true }));
  expect(foreign.isError).toBe(true);
  expect((foreign.payload as { code: string }).code).toBe("forbidden");
  // Unknown conversation.
  const unknown = await executeControlTool("propose_channel_bind", { ...f.args, conversationId: "no-such-group" }, f.makeContext({ ownerConfirmed: true }));
  expect(unknown.isError).toBe(true);
  expect((unknown.payload as { code: string }).code).toBe("not_found");
  // A connection that is not the account's own (operator-only / platform) is not found in the tenant.
  const foreignConn = await executeControlTool("propose_channel_bind", { ...f.args, connectionId: "platform-bot" }, f.makeContext({ ownerConfirmed: true }));
  expect(foreignConn.isError).toBe(true);
  expect((foreignConn.payload as { code: string }).code).toBe("not_found");
  // The gate also refuses an unknown conversation on the chat door (fail closed, no proposal to approve).
  const gatedUnknown = gateConfirmTier("propose_channel_bind", { ...f.args, conversationId: "no-such-group" }, f.makeContext());
  expect((gatedUnknown!.payload as { code: string }).code).toBe("not_found");
  expect(f.tenantReg.listInstallations()).toHaveLength(0);
});

test("the model cannot bypass approval by passing ownerConfirmed in arguments", async () => {
  const f = await setupWorld();
  const sneaky = await executeControlTool("propose_channel_bind", { ...f.args, ownerConfirmed: true }, f.makeContext());
  expect(sneaky.isError).toBe(true);
  expect((sneaky.payload as { code: string }).code).toBe("confirmation_required");
  expect(f.tenantReg.listInstallations()).toHaveLength(0);
  // Even on a non-chat door, without the host-only ownerConfirmed flag the bind is held, never applied.
  const mcpDoor = await executeControlTool("propose_channel_bind", { ...f.args, ownerConfirmed: true }, f.makeContext({ principal: { userId: f.userId, displayName: "Alice", preset: "management" } }));
  expect(mcpDoor.isError).toBe(true);
  expect((mcpDoor.payload as { code: string }).code).toBe("confirmation_required");
  expect(f.tenantReg.listInstallations()).toHaveLength(0);
});