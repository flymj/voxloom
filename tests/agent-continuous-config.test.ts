import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentCreateSchema } from "../src/domain.ts";
import { Registry } from "../src/storage/registry.ts";
import { classifyAgentChange, patchFromDefinition } from "../src/admin/agent-change.ts";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("continuous task capability defaults off and rejects remote execution", () => {
  const base = { displayName: "Agent", modelId: "fixture:model" };
  expect(agentCreateSchema.parse(base)).toHaveProperty("continuousTask", { enabled: false });
  expect(agentCreateSchema.parse({ ...base, continuousTask: { enabled: true } })).toHaveProperty("continuousTask", { enabled: true });
  expect(agentCreateSchema.safeParse({ ...base, continuousTask: { enabled: "yes" } }).success).toBe(false);
  expect(agentCreateSchema.safeParse({ ...base, kind: "qca", modelId: "qca:remote", qcaAgentId: "agent_x", qcaEnvironmentId: "env_x", continuousTask: { enabled: true } }).success).toBe(false);
  expect(agentCreateSchema.safeParse({ ...base, kind: "a2a", modelId: "a2a:remote", a2aCardUrl: "https://agent.example/card", continuousTask: { enabled: true } }).success).toBe(false);
});

test("continuous capability survives reopen and is pinned in historical revisions", () => {
  const root = mkdtempSync(join(tmpdir(), "vox-loop-config-")); roots.push(root);
  const path = join(root, "registry.sqlite");
  let registry = Registry.open(path);
  try {
    const original = registry.createAgent({ displayName: "Agent", modelId: "fixture:model" });
    const enabled = registry.updateAgent(original.agentId, original.revision, { continuousTask: { enabled: true } } as any);
    expect(enabled).toHaveProperty("continuousTask", { enabled: true });
    expect(registry.getAgentRevision(original.agentId, original.revision)).toHaveProperty("continuousTask", { enabled: false });
    registry.close(); registry = Registry.open(path);
    expect(registry.getAgent(original.agentId)).toHaveProperty("continuousTask", { enabled: true });
    const disabled = registry.updateAgent(original.agentId, enabled.revision, { continuousTask: { enabled: false } } as any);
    expect(disabled).toHaveProperty("continuousTask", { enabled: false });
    expect(registry.getAgentRevision(original.agentId, enabled.revision)).toHaveProperty("continuousTask", { enabled: true });
  } finally { registry.close(); }
});

test("configuration assistant classifies capability enable and can restore its revision", () => {
  const base = { ...agentCreateSchema.parse({ displayName: "Agent", modelId: "fixture:model" }), continuousTask: { enabled: false }, agentId: crypto.randomUUID(), enabled: true, revision: 1 };
  const enabled = { ...base, continuousTask: { enabled: true } };
  expect(classifyAgentChange(base as any, enabled as any).items).toContainEqual({ key: "continuousTask", field: "continuousTask", tier: "confirm", before: { enabled: false }, after: { enabled: true } });
  expect(classifyAgentChange(enabled as any, base as any).items).toContainEqual({ key: "continuousTask", field: "continuousTask", tier: "direct", before: { enabled: true }, after: { enabled: false } });
  expect(patchFromDefinition(base as any, enabled as any).patch).toHaveProperty("continuousTask", { enabled: false });
});
