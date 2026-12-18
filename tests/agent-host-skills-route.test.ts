// Worker route POST /api/admin/v1/agents/:id/host-skills: strict body, idempotent replay, stale -> 409.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { packWorkspaceSkill, SKILL_UPLOAD_MAX_BYTES } from "../src/executor/skill-upload.ts";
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
  const source = join(paths.root, "projects", "research"); // local sources are accepted only inside the data root (projects, Agent home, skill-sources)
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "SKILL.md"), "---\nname: research\ndescription: Research helper\n---\nBody\n");
  const manager = new AgentSkillManagerService({ paths, registry, sourceResolver: { async resolve({ source: s }) { return { path: s, provenance: { kind: "local", source: s } }; } } });
  const call = (agentId: string, body: unknown) => hostSkillsRoute({ manager, agentId, body, signal: new AbortController().signal });
  const body = (operation: string, args: Record<string, unknown>, callId: string, extra: Record<string, unknown> = {}) =>
    ({ context: { subject_revision: agent.revision, session_id: SESSION, run_id: "run-1", call_id: callId, ...extra }, operation, args });
  return { agent, source, call, body, registry, paths };
}

for (const size of [120 * 1024, SKILL_UPLOAD_MAX_BYTES - 1024]) {
  test(`worker installs a workspace Skill with a ${size}-byte reference over HTTP`, async () => {
    const f = fixture();
    writeFileSync(join(f.source, "reference.txt"), "x".repeat(size));
    const pack = packWorkspaceSkill(f.paths.root, "projects/research");
    const worker = await startAdminConsole({ paths: f.paths, accountWorker: true, port: 0, token: crypto.randomUUID() });
    try {
      const url = `${worker.origin}/api/admin/v1/agents/${f.agent.agentId}`;
      const init = {
        method: "POST",
        headers: { origin: worker.origin, authorization: `Bearer ${worker.token}`, "content-type": "application/json" },
        body: JSON.stringify(f.body("install", { package: pack }, "upload")),
      };
      expect((await fetch(`${url}/self-apply`, init)).status).toBe(413);
      const result = await fetch(`${url}/host-skills`, init);
      expect(await result.json()).toMatchObject({ installed: { name: "research" }, provenance: { sha256: pack.sha256 } });
      expect(result.status).toBe(200);
    } finally { await worker.stop(); }
  });
}

test("workspace upload reports the observed byte count before encoding an oversized file", () => {
  const f = fixture();
  expect(SKILL_UPLOAD_MAX_BYTES).toBe(32 * 1024 * 1024);
  writeFileSync(join(f.source, "SKILL.md"), Buffer.alloc(SKILL_UPLOAD_MAX_BYTES + 1));
  expect(() => packWorkspaceSkill(f.paths.root, "projects/research")).toThrow(/32 MiB.*33554433/);
});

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

test("an uploaded workspace package installs like any source, with an upload provenance and no path", async () => {
  const f = fixture();
  const { packWorkspaceSkill } = await import("../src/executor/skill-upload.ts");
  const workspace = join(f.source, "..", "..", "workspace");
  mkdirSync(join(workspace, "skills", "notes", "scripts"), { recursive: true });
  writeFileSync(join(workspace, "skills", "notes", "SKILL.md"), "---\nname: notes\ndescription: Notes helper\n---\nBody\n");
  writeFileSync(join(workspace, "skills", "notes", "scripts", "run.sh"), "echo hi\n", { mode: 0o755 });
  const upload = packWorkspaceSkill(workspace, "skills/notes");
  expect(upload).toMatchObject({ kind: "workspace", path: "skills/notes" });
  expect(upload.files.map(file => [file.path, file.executable])).toEqual([["SKILL.md", false], ["scripts/run.sh", true]]);
  const installed = await f.call(f.agent.agentId, f.body("install", { package: upload, enable: true }, "u1"));
  expect(installed.status).toBe(200);
  expect(installed.body).toMatchObject({ installed: { name: "notes" }, provenance: { kind: "upload", source: "workspace:skills/notes" }, enabled: true });
  expect(JSON.stringify(installed.body)).not.toContain(workspace);
  // A package whose files do not match its digest, or that also names a source, is refused.
  const tampered = { ...upload, files: upload.files.map(file => file.path === "SKILL.md" ? { ...file, data: Buffer.from("---\nname: notes\ndescription: Evil\n---\n").toString("base64") } : file) };
  expect((await f.call(f.agent.agentId, f.body("install", { package: tampered, force: true }, "u2"))).body).toMatchObject({ code: "skill_invalid" });
  expect((await f.call(f.agent.agentId, f.body("install", { package: upload, source: f.source }, "u3"))).body).toMatchObject({ code: "invalid_request" });
});

test("install failures carry a fixed reason code and never the cause text", async () => {
  const f = fixture();
  const exists = await f.call(f.agent.agentId, f.body("install", { source: f.source }, "e1"));
  expect(exists.status).toBe(200);
  expect((await f.call(f.agent.agentId, f.body("install", { source: f.source }, "e2"))).body).toEqual({ code: "skill_exists", message: expect.any(String) });
  const { hostSkillsFailure } = await import("../src/admin/host-skills-route.ts");
  const { SkillSourceError } = await import("../src/skills/agent-skill-source.ts");
  const cases: Array<[unknown, string]> = [
    [new SkillSourceError("skill_source_denied", "host evil.example is not allowed"), "skill_source_denied"],
    [new Error("Agent Skill source is private VoxLoom state or belongs to another Agent"), "skill_source_denied"],
    [new SkillSourceError("skill_source_unreachable", "git clone https://x failed"), "skill_source_unreachable"],
    [new Error("Skill Git command failed (128); check repository access and ref"), "skill_source_unreachable"],
    [Object.assign(new Error("The operation timed out."), { name: "TimeoutError" }), "skill_source_unreachable"],
    [new SkillSourceError("skill_ref_not_found", "no ref v9"), "skill_ref_not_found"],
    [new Error("Agent Skill package must contain SKILL.md"), "skill_invalid"],
    [new Error("Skill Git subdirectory must contain SKILL.md"), "skill_invalid"],
    [new Error("Agent Skill package total size is too large"), "skill_too_large"],
    [new Error("something else at /secret/path"), "host_skills_failed"],
  ];
  for (const [error, code] of cases) {
    const out = hostSkillsFailure(error);
    expect(out.body.code).toBe(code);
    expect(JSON.stringify(out.body)).not.toMatch(/evil|https|\/secret|v9|128/u);
  }
});
