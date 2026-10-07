// Worker route POST /api/admin/v1/agents/:id/host-skills: strict body, idempotent replay, stale -> 409.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostSkillsRoute } from "../src/admin/host-skills-route.ts";
import { AgentSkillManagerService } from "../src/skills/agent-skill-manager.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const SESSION = "personal:11111111-1111-4111-8111-111111111111";

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-host-skills-route-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(join(root, "data"));
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Alpha", modelId: "fixture:model" });
  const source = join(root, "source", "research");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "SKILL.md"), "---\nname: research\ndescription: Research helper\n---\nBody\n");
  const manager = new AgentSkillManagerService({ paths, registry, sourceResolver: { async resolve({ source: s }) { return { path: s, provenance: { kind: "local", source: s } }; } } });
  const call = (agentId: string, body: unknown) => hostSkillsRoute({ manager, agentId, body, signal: new AbortController().signal });
  const body = (operation: string, args: Record<string, unknown>, callId: string, extra: Record<string, unknown> = {}) =>
    ({ context: { subject_revision: agent.revision, session_id: SESSION, run_id: "run-1", call_id: callId, ...extra }, operation, args });
  return { agent, source, call, body, registry };
}

test("list and install run for the path Agent and replay by run/call id without a second mutation", async () => {
  const f = fixture();
  const listed = await f.call(f.agent.agentId, f.body("list", {}, "c1"));
  expect(listed.status).toBe(200);
  expect(listed.body).toMatchObject({ current_revision: f.agent.revision, skills: [] });
  const installed = await f.call(f.agent.agentId, f.body("install", { source: f.source, enable: true }, "c2"));
  expect(installed.status).toBe(200);
  const revision = f.registry.getAgent(f.agent.agentId)!.revision;
  expect(revision).toBe(f.agent.revision + 1);
  const replay = await f.call(f.agent.agentId, f.body("install", { source: f.source, enable: true }, "c2"));
  expect(replay).toEqual(installed);
  expect(f.registry.getAgent(f.agent.agentId)!.revision).toBe(revision);
});

test("a stale enable is 409 revision_conflict", async () => {
  const f = fixture();
  const stale = await f.call(f.agent.agentId, f.body("enable", { names: [], expected_revision: f.agent.revision + 5 }, "c3"));
  expect(stale.status).toBe(409);
  expect(stale.body).toMatchObject({ code: "revision_conflict" });
});

test("the body is strict: extra keys, foreign session ids, bad operations and a different subject are rejected without leaking details", async () => {
  const f = fixture();
  const bads = [
    { ...f.body("list", {}, "x1"), subject_id: "other" },
    f.body("list", {}, "x2", { subject_id: "other" }),
    f.body("list", {}, "x3", { session_id: "conversation:abc" }),
    f.body("delete", {}, "x4"),
    f.body("list", { extra: 1 }, "x5"),
    { operation: "list", args: {} },
  ];
  for (const bad of bads) {
    const response = await f.call(f.agent.agentId, bad);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ code: "invalid_request", message: expect.any(String) });
  }
  const unknown = await f.call("00000000-0000-4000-8000-000000000000", f.body("list", {}, "x6"));
  expect([400, 404]).toContain(unknown.status);
  expect(JSON.stringify(unknown.body)).not.toContain("/");
});
