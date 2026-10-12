import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
const roots: string[] = [], registries: Registry[] = [];
afterEach(() => { for (const registry of registries.splice(0)) registry.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() { const root = mkdtempSync(join(tmpdir(), "agent-delete-")); roots.push(root); const registry = Registry.open(join(root, "registry.sqlite")); registries.push(registry); return registry; }
test("deleting a disabled unused Agent retains its historical definitions and rejects stale revisions", () => {
  const registry = fixture();
  let agent = registry.createAgent({ displayName: "Unused", modelId: "fixture:model" });
  expect(() => registry.deleteAgent(agent.agentId, agent.revision)).toThrow("agent_delete_enabled");
  agent = registry.setAgentEnabled(agent.agentId, false, agent.revision);
  expect(() => registry.deleteAgent(agent.agentId, 1)).toThrow("revision conflict");
  registry.deleteAgent(agent.agentId, agent.revision);
  expect(registry.getAgent(agent.agentId)).toBeNull();
  expect(registry.getAgentRevision(agent.agentId, 1)).not.toBeNull();
});
test("an Agent referenced by a team cannot be deleted", () => {
  const registry = fixture();
  let agent = registry.createAgent({ displayName: "Used", modelId: "fixture:model" });
  registry.createTeam({ name: "team", coordinator: { ownerAccountId: "00000000-0000-4000-8000-000000000000", agentId: agent.agentId } });
  agent = registry.setAgentEnabled(agent.agentId, false, agent.revision);
  expect(() => registry.deleteAgent(agent.agentId, agent.revision)).toThrow("agent_delete_referenced");
  expect(registry.getAgent(agent.agentId)).not.toBeNull();
});
