import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { REGISTRY_SCHEMA_VERSION, Registry } from "../src/storage/registry.ts";

const roots: string[] = [];
const registries: Registry[] = [];

afterEach(() => {
  for (const registry of registries.splice(0)) registry.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function registryAt(prefix: string): { registry: Registry; path: string } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  const path = join(root, "registry.sqlite");
  const registry = Registry.open(path);
  registries.push(registry);
  return { registry, path };
}

describe("Agent Skill revision persistence", () => {
  test("rejects more than the Runtime's 64 scoped Skill roots before persistence", () => {
    const { registry } = registryAt("voxloom-agent-skills-limit-");
    const skills = Array.from({ length: 65 }, (_, index) => ({
      name: `skill-${index}`,
      digest: "a".repeat(64),
    }));

    expect(() => registry.createAgent({
      displayName: "Too many Skills",
      modelId: "fixture:model",
      skills,
    })).toThrow(/64|too_big/i);
    expect(registry.listAgents()).toEqual([]);
  });

  test("creates, updates, reads and copies immutable Skill references into revisions", () => {
    const { registry } = registryAt("voxloom-agent-skills-registry-");
    const first = { name: "release-notes", digest: "a".repeat(64) };
    const second = { name: "incident-review", digest: "b".repeat(64) };

    const created = registry.createAgent({
      displayName: "Builder",
      modelId: "fixture:model",
      skills: [first],
    });
    expect(created.skills).toEqual([first]);
    expect(registry.getAgentRevision(created.agentId, 1)?.skills).toEqual([first]);

    const updated = registry.updateAgent(created.agentId, 1, { skills: [second] });
    expect(updated).toMatchObject({ revision: 2, skills: [second] });
    expect(registry.getAgent(created.agentId)?.skills).toEqual([second]);
    expect(registry.getAgentRevision(created.agentId, 1)?.skills).toEqual([first]);
    expect(registry.getAgentRevision(created.agentId, 2)?.skills).toEqual([second]);
  });

  test("migrates v37 Agent rows and revision rows to an empty Skill selection", () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-agent-skills-v37-"));
    roots.push(root);
    const path = join(root, "registry.sqlite");
    const legacy = new Database(path, { create: true, strict: true });
    legacy.exec(`
      CREATE TABLE schema_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL);
      INSERT INTO schema_meta(singleton,version) VALUES(1,37);
      CREATE TABLE agents(
        agent_id TEXT PRIMARY KEY, display_name TEXT NOT NULL,
        pzone_access TEXT NOT NULL DEFAULT 'off', instructions TEXT NOT NULL,
        model_id TEXT NOT NULL, capability_packs TEXT NOT NULL,
        coding_execution_mode TEXT NOT NULL DEFAULT 'background', limits_json TEXT NOT NULL,
        knowloom_kb TEXT, knowloom_kbs TEXT NOT NULL DEFAULT '[]', dream_time TEXT,
        kind TEXT NOT NULL DEFAULT 'local', qca_agent_id TEXT NOT NULL DEFAULT '',
        qca_environment_id TEXT NOT NULL DEFAULT '', disclose_knowledge_sources INTEGER NOT NULL DEFAULT 0,
        disclose_code_paths INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL,
        revision INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE agent_revisions(
        agent_id TEXT NOT NULL, revision INTEGER NOT NULL, display_name TEXT NOT NULL,
        pzone_access TEXT NOT NULL DEFAULT 'off', instructions TEXT NOT NULL,
        model_id TEXT NOT NULL, capability_packs TEXT NOT NULL,
        coding_execution_mode TEXT NOT NULL DEFAULT 'background', limits_json TEXT NOT NULL,
        knowloom_kb TEXT, knowloom_kbs TEXT NOT NULL DEFAULT '[]', dream_time TEXT,
        kind TEXT NOT NULL DEFAULT 'local', qca_agent_id TEXT NOT NULL DEFAULT '',
        qca_environment_id TEXT NOT NULL DEFAULT '', disclose_knowledge_sources INTEGER NOT NULL DEFAULT 0,
        disclose_code_paths INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL,
        created_at INTEGER NOT NULL, PRIMARY KEY(agent_id,revision)
      );
      INSERT INTO agents VALUES(
        '00000000-0000-4000-8000-000000000037','Legacy','off','Answer.','fixture:model',
        '["assistant"]','background',
        '{"maxConcurrentTasks":null,"maxChildAgentsPerTask":null,"maxTaskRuntimeSeconds":null,"maxChildRuntimeSeconds":null,"maxToolCallsPerTask":null}',
        NULL,'[]',NULL,'local','','',0,0,1,1,1,1
      );
      INSERT INTO agent_revisions VALUES(
        '00000000-0000-4000-8000-000000000037',1,'Legacy','off','Answer.','fixture:model',
        '["assistant"]','background',
        '{"maxConcurrentTasks":null,"maxChildAgentsPerTask":null,"maxTaskRuntimeSeconds":null,"maxChildRuntimeSeconds":null,"maxToolCallsPerTask":null}',
        NULL,'[]',NULL,'local','','',0,0,1,1
      );
    `);
    legacy.close();

    const registry = Registry.open(path);
    registries.push(registry);
    expect(registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(registry.getAgent("00000000-0000-4000-8000-000000000037")?.skills).toEqual([]);
    expect(registry.getAgentRevision("00000000-0000-4000-8000-000000000037", 1)?.skills).toEqual([]);
  });
});
