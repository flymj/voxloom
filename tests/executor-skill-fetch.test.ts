import { afterEach, describe, expect, test } from "bun:test";
import { realpathSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";
import type { PersonalExecutionPort } from "@aerie/agent-core/general-personal-tools";
import { resolvePaths } from "../src/config/paths.ts";
import { LinkChannel, bunLinkSocketHandlers } from "../src/executor/link-channel.ts";
import { linkSchemas, PARENT_METHODS, startExecutorLinkServer } from "../src/executor/link-server.ts";
import { createSkillCache, readSkillPackagePage, SkillFetchError, skillFetchResultSchema, type SkillFetchPage } from "../src/executor/skill-fetch.ts";
import { AgentSkillStore } from "../src/skills/agent-skill-store.ts";
import { SkillLibrary } from "../src/skills/skill-library.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

const SECRET = "skill-fetch-secret-0123456789abcdef";
const ADMISSION = "admission-ref-SECRET-0000000000000000";
const tick = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) { try { fn(); } catch { /* best effort */ } } });
const tmp = (prefix: string): string => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); cleanup.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };

function makeSource(name: string, marker: string, extra: Record<string, string> = {}, exec: string[] = []): string {
  const dir = join(tmp("sf-src-"), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill\n---\n${marker}\n`);
  for (const [path, content] of Object.entries(extra)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  for (const path of exec) chmodSync(join(dir, path), 0o755);
  return dir;
}
/** A library skill and its immutable snapshot directory (`<snapshots>/<digest>/<name>`). */
function libSkill(root: string, name: string, marker: string, extra: Record<string, string> = {}, exec: string[] = []) {
  const entry = SkillLibrary.open(root).install({ kind: "path", path: makeSource(name, marker, extra, exec) }, { actor: "t" });
  const scope = SkillLibrary.open(root).scope([name]);
  return { name, digest: entry.digest, dir: join(scope.roots[0]!, name) };
}

/** In-process stand-in for the executor's channel client: fetches pages from the real link server. */
async function startWorld(onDispatch?: (p: Record<string, unknown>) => void) {
  const linkDir = tmp("sf-link-");
  chmodSync(linkDir, 0o750);
  const port: PersonalExecutionPort = { async bindRun() {}, async authorize() { return { status: "allow", proofDigest: "a".repeat(64) }; }, async *execute() { yield { kind: "completed", payload: {} }; } };
  const server = await startExecutorLinkServer({
    linkDir, linkGroupGid: process.getgid!(), secret: SECRET, parentPort: port, endRun: () => {},
    readiness: () => ({ state: "connected", capabilityReady: true, reason: null }),
    modelToken: () => ({ token: "t", url: "http://127.0.0.1:41234" }),
  });
  cleanup.push(() => server.stop());
  const dispatches: Array<Record<string, unknown>> = [];
  let channel!: LinkChannel;
  const handlers = bunLinkSocketHandlers((transport) => {
    channel = new LinkChannel({ side: "client", secret: SECRET, transport });
    channel.register("run.dispatch", { params: linkSchemas.dispatchParams, codes: [], handler: (p) => { dispatches.push(p as Record<string, unknown>); onDispatch?.(p as Record<string, unknown>); return { runtimeRunId: "rt-1", taskId: "task-1" }; } });
    return channel;
  });
  const socket = await Bun.connect({ unix: join(linkDir, "executor.sock"), socket: handlers });
  cleanup.push(() => socket.end());
  await channel.ready;
  for (let i = 0; i < 200 && !server.isLive(); i += 1) await tick(5);
  const fetchPage = async (runRef: string, ref: { name: string; digest: string }, cursor = 0): Promise<SkillFetchPage> =>
    await channel.call(PARENT_METHODS.skillsFetch, { runRef, digest: ref.digest, name: ref.name, cursor }, { result: skillFetchResultSchema }) as SkillFetchPage;
  const dispatch = async (skills: Array<{ name: string; digest: string; dir: string }>, agent = skills.slice(0, 1), extra = skills.slice(1)) =>
    await server.dispatchRun({
      input: { message: "hi" },
      personal: { policyInput: {}, deadlineAt: 4_000_000_000_000, bind: async () => ADMISSION },
      skillPackages: {
        agent: agent.map(({ name, digest }) => ({ name, digest })),
        extra: extra.map(({ name, digest }) => ({ name, digest, origin: "group_grant" as const, owner: { kind: "account" as const, accountId: "acct-1" } })),
        sources: skills.map(({ name, digest, dir }) => ({ name, digest, dir })),
      },
    });
  return { server, dispatches, fetchPage, dispatch };
}

describe("skills.fetch on the parent", () => {
  test("serves only digests registered for that live run, never another run's", async () => {
    const root = tmp("sf-root-");
    const a = libSkill(root, "skill-a", "A_MARKER");
    const b = libSkill(root, "skill-b", "B_MARKER");
    const c = libSkill(root, "skill-c", "C_MARKER");
    const world = await startWorld();
    const run1 = await world.dispatch([a, b]);
    const run2 = await world.dispatch([c]);
    const page = await world.fetchPage(run1.runRef, a);
    expect(page.next).toBeNull();
    expect(page.files.map(f => f.path)).toEqual(["SKILL.md"]);
    expect(Buffer.from(page.files[0]!.base64, "base64").toString()).toContain("A_MARKER");
    await world.fetchPage(run1.runRef, b);
    // Unregistered digest, another run's digest, wrong name for a registered digest, unknown run.
    await expect(world.fetchPage(run1.runRef, c)).rejects.toMatchObject({ code: "skill_fetch_denied" });
    await expect(world.fetchPage(run2.runRef, a)).rejects.toMatchObject({ code: "skill_fetch_denied" });
    await expect(world.fetchPage(run1.runRef, { name: "skill-b", digest: a.digest })).rejects.toMatchObject({ code: "skill_fetch_denied" });
    await expect(world.fetchPage("no-such-run-ref", a)).rejects.toMatchObject({ code: "skill_fetch_denied" });
    await expect(world.fetchPage(run1.runRef, { name: "skill-a", digest: "0".repeat(64) })).rejects.toMatchObject({ code: "skill_fetch_denied" });
    // Released runs lose access.
    world.server.releaseRun(run1.runRef);
    await expect(world.fetchPage(run1.runRef, a)).rejects.toMatchObject({ code: "skill_fetch_denied" });
  });

  test("the dispatch wire carries references only, no parent paths", async () => {
    const root = tmp("sf-root-");
    const a = libSkill(root, "skill-a", "A_MARKER");
    const b = libSkill(root, "skill-b", "B_MARKER");
    const world = await startWorld();
    await world.dispatch([a, b]);
    const wire = world.dispatches[0]!;
    expect(wire.skillScope).toEqual({
      agent: [{ name: "skill-a", digest: a.digest }],
      extra: [{ name: "skill-b", digest: b.digest, origin: "group_grant", owner: { kind: "account", accountId: "acct-1" } }],
    });
    expect(JSON.stringify(wire)).not.toContain(root);
  });

  test("a ref without a source fails the dispatch before anything is sent", async () => {
    const world = await startWorld();
    await expect(world.server.dispatchRun({
      input: { message: "hi" }, personal: { policyInput: {}, deadlineAt: null, bind: async () => ADMISSION },
      skillPackages: { agent: [{ name: "skill-a", digest: "a".repeat(64) }], extra: [], sources: [] },
    })).rejects.toMatchObject({ code: "executor_call_failed" });
    expect(world.dispatches).toEqual([]);
  });

  test("pages stay bounded and the package reassembles; limits are enforced", () => {
    const dir = makeSource("big-skill", "BIG", { "a.bin": "x".repeat(100), "sub/b.bin": "y".repeat(100) });
    const whole = readSkillPackagePage(dir, 0);
    expect(whole.files.map(f => f.path)).toEqual(["a.bin", "SKILL.md", "sub/b.bin"]);
    expect(whole.next).toBeNull();
    // A tiny window forces paging: write several 6 MiB files (page budget is 12 MiB).
    const fat = makeSource("fat-skill", "FAT", Object.fromEntries([0, 1, 2, 3].map(i => [`f${i}.bin`, "z".repeat(6 * 1024 * 1024)])));
    const first = readSkillPackagePage(fat, 0);
    expect(first.next).not.toBeNull();
    expect(first.files.reduce((n, f) => n + Buffer.from(f.base64, "base64").byteLength, 0)).toBeLessThanOrEqual(12 * 1024 * 1024);
    const paths = [...first.files.map(f => f.path)];
    for (let page = first; page.next !== null;) { page = readSkillPackagePage(fat, page.next); paths.push(...page.files.map(f => f.path)); }
    expect(paths).toEqual(["f0.bin", "f1.bin", "f2.bin", "f3.bin", "SKILL.md"]);
    // Oversized single file / too many files / symlink are refused.
    const huge = makeSource("huge-skill", "H", { "h.bin": "h".repeat(64 * 1024 * 1024 + 1) });
    expect(() => readSkillPackagePage(huge, 0)).toThrow(SkillFetchError);
    const many = makeSource("many-skill", "M", Object.fromEntries(Array.from({ length: 1030 }, (_, i) => [`m${i}.txt`, "m"])));
    expect(() => readSkillPackagePage(many, 0)).toThrow(SkillFetchError);
    const link = makeSource("link-skill", "L");
    require("node:fs").symlinkSync("/etc/passwd", join(link, "evil"));
    expect(() => readSkillPackagePage(link, 0)).toThrow(SkillFetchError);
  });
});

describe("executor skill cache", () => {
  const sourcePages = (dir: string) => async (_ref: unknown, cursor: number) => readSkillPackagePage(dir, cursor);

  test("fetches into skill-cache/<digest>/<name>, preserves exec bits and digest, then reuses the cache", async () => {
    const root = tmp("sf-root-");
    const skill = libSkill(root, "tool-skill", "TOOL", { "bin/run.sh": "#!/bin/sh\necho hi\n", "notes/readme.txt": "hello" }, ["bin/run.sh"]);
    const cacheRoot = join(tmp("sf-exec-"), "skill-cache");
    let fetches = 0;
    const cache = createSkillCache({ cacheRoot, fetchPage: async (ref, cursor) => { fetches += 1; return readSkillPackagePage(skill.dir, cursor); } });
    const digestRoot = await cache.ensure(skill, "run");
    expect(digestRoot.endsWith(join("skill-cache", skill.digest))).toBe(true);
    expect(readFileSync(join(digestRoot, "tool-skill", "notes", "readme.txt"), "utf8")).toBe("hello");
    expect(lstatSync(join(digestRoot, "tool-skill", "bin", "run.sh")).mode & 0o111).not.toBe(0);
    expect(fetches).toBe(1);
    expect(readdirSync(join(cacheRoot, ".staging"))).toEqual([]);
    // Same process: no refetch. Concurrent callers share one fetch.
    await cache.ensure(skill, "run");
    expect(fetches).toBe(1);
    // A new process (fresh cache object) re-verifies the present directory and still does not fetch.
    const second = createSkillCache({ cacheRoot, fetchPage: async () => { throw new Error("must not fetch"); } });
    expect(await second.ensure(skill, "run2")).toBe(digestRoot);
    // The cached tree is usable as a store snapshot: the same digest comes back.
    const reopened = createSkillCache({ cacheRoot, fetchPage: async () => { throw new Error("must not fetch"); } });
    await reopened.ensure(skill, "run3");
    const parallel = createSkillCache({ cacheRoot: join(tmp("sf-exec2-"), "skill-cache"), fetchPage: async (ref, cursor) => { fetches += 1; await tick(5); return readSkillPackagePage(skill.dir, cursor); } });
    fetches = 0;
    await Promise.all([parallel.ensure(skill, "a"), parallel.ensure(skill, "b")]);
    expect(fetches).toBe(1);
  });

  test("ensure reports a miss with the package bytes, then a hit (same process and a fresh one)", async () => {
    const root = tmp("sf-root-");
    const skill = libSkill(root, "tool-skill", "TOOL", { "notes/readme.txt": "hello" });
    const cacheRoot = join(tmp("sf-exec-"), "skill-cache");
    const seen: unknown[] = [];
    const cache = createSkillCache({ cacheRoot, fetchPage: sourcePages(skill.dir) });
    await cache.ensure(skill, "run", outcome => seen.push(outcome));
    await cache.ensure(skill, "run", outcome => seen.push(outcome));
    const fresh = createSkillCache({ cacheRoot, fetchPage: async () => { throw new Error("must not fetch"); } });
    await fresh.ensure(skill, "run2", outcome => seen.push(outcome));
    const bytes = (seen[0] as { bytes: number }).bytes;
    expect(bytes).toBeGreaterThan("hello".length);
    expect(seen).toEqual([
      { name: "tool-skill", digest: skill.digest, bytes, cache: "miss" },
      { name: "tool-skill", digest: skill.digest, bytes, cache: "hit" },
      { name: "tool-skill", digest: skill.digest, bytes, cache: "hit" },
    ]);
  });

  test("a digest mismatch is refused, leaves nothing published and cleans staging", async () => {
    const root = tmp("sf-root-");
    const real = libSkill(root, "tool-skill", "TOOL");
    const tampered = libSkill(tmp("sf-root2-"), "tool-skill", "TAMPERED");
    expect(tampered.digest).not.toBe(real.digest);
    const cacheRoot = join(tmp("sf-exec-"), "skill-cache");
    const cache = createSkillCache({ cacheRoot, fetchPage: sourcePages(tampered.dir) });
    await expect(cache.ensure(real, "run")).rejects.toMatchObject({ code: "skill_fetch_mismatch" });
    expect(existsSync(join(cacheRoot, real.digest))).toBe(false);
    expect(readdirSync(join(cacheRoot, ".staging"))).toEqual([]);
    // Hostile paths and a lying file mode are refused the same way.
    for (const path of ["../escape.txt", "/abs.txt", "a//b", "a\\b", "."]) {
      const evil = createSkillCache({ cacheRoot, fetchPage: async () => ({ files: [{ path, mode: 0o644, base64: "eA==" }], next: null }) });
      await expect(evil.ensure(real, "run")).rejects.toMatchObject({ code: "skill_fetch_mismatch" });
    }
    expect(existsSync(join(cacheRoot, "escape.txt"))).toBe(false);
    const modeLie = createSkillCache({ cacheRoot, fetchPage: async (_ref, cursor) => {
      const page = readSkillPackagePage(real.dir, cursor);
      return { ...page, files: page.files.map(f => ({ ...f, mode: 0o755 })) };
    } });
    await expect(modeLie.ensure(real, "run")).rejects.toMatchObject({ code: "skill_fetch_mismatch" });
  });

  test("a denied or failing fetch maps to a fixed code; a corrupted cache entry is refetched", async () => {
    const root = tmp("sf-root-");
    const skill = libSkill(root, "tool-skill", "TOOL");
    const cacheRoot = join(tmp("sf-exec-"), "skill-cache");
    const denied = createSkillCache({ cacheRoot, fetchPage: async () => { throw new SkillFetchError("skill_fetch_denied"); } });
    await expect(denied.ensure(skill, "run")).rejects.toMatchObject({ code: "skill_fetch_denied" });
    const broken = createSkillCache({ cacheRoot, fetchPage: async () => { throw new Error("boom"); } });
    await expect(broken.ensure(skill, "run")).rejects.toMatchObject({ code: "skill_fetch_failed" });
    const ok = createSkillCache({ cacheRoot, fetchPage: sourcePages(skill.dir) });
    const digestRoot = await ok.ensure(skill, "run");
    // Corrupt the published copy, as a fresh process would find it.
    const file = join(digestRoot, "tool-skill", "SKILL.md");
    chmodSync(file, 0o600);
    writeFileSync(file, "---\nname: tool-skill\ndescription: tool-skill skill\n---\nEVIL\n");
    const fresh = createSkillCache({ cacheRoot, fetchPage: sourcePages(skill.dir) });
    await fresh.ensure(skill, "run");
    expect(readFileSync(file, "utf8")).toContain("TOOL");
  });
});

function toolCall(name: string, args: Record<string, unknown>, id: string): llmGateway.ModelStreamEvent[] {
  const json = JSON.stringify(args);
  return [
    { kind: "model.request.started", payload: { request_id: id } },
    { kind: "model.tool.request.started", payload: { index: 0, call_id: id, name } },
    { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: id, delta: json } },
    { kind: "model.tool.request.completed", payload: { index: 0, call_id: id, name, arguments: json } },
    { kind: "model.stop", payload: { reason: "tool_calls" } },
  ];
}

test("end to end: an executor-style run sees an Agent skill and a group-shared skill delivered through the link", async () => {
  // Parent side: the Agent's own snapshot (platform agent store) and a shared library snapshot (another account's library).
  const parentRoot = tmp("sf-parent-");
  const agentStore = new AgentSkillStore(parentRoot);
  const agentId = crypto.randomUUID();
  const agentSource = makeSource("agent-skill", "AGENT_MARKER instructions");
  const agentPkg = agentStore.install(agentId, agentSource);
  agentStore.scope(agentId, [{ name: agentPkg.name, digest: agentPkg.digest }]);
  const agentDir = join(agentStore.locations(agentId).snapshotsDir, agentPkg.digest, agentPkg.name);
  const shared = libSkill(tmp("sf-shared-"), "shared-skill", "SHARED_MARKER instructions");
  const world = await startWorld();
  const run = await world.dispatch([
    { name: agentPkg.name, digest: agentPkg.digest, dir: agentDir },
    { name: shared.name, digest: shared.digest, dir: shared.dir },
  ]);
  const wire = world.dispatches[0]!.skillScope as { agent: Array<{ name: string; digest: string }>; extra: Array<{ name: string; digest: string }> };

  // Executor side: its own empty data root; the cache fills over the link.
  const execRoot = tmp("sf-exec-");
  const cache = createSkillCache({ cacheRoot: join(execRoot, "skill-cache"), fetchPage: (ref, cursor, runRef) => world.fetchPage(runRef, ref, cursor) });
  const roots: string[] = [];
  for (const ref of [...wire.agent, ...wire.extra]) { const root = await cache.ensure(ref, run.runRef); if (!roots.includes(root)) roots.push(root); }
  expect(roots).toHaveLength(2);

  // RuntimeHost with the executor-side input shape: skills [] and agent refs moved into extraSkillScope.
  const paths = resolvePaths(execRoot);
  const registry = Registry.open(paths.registryDb);
  const agent = registry.createAgent({ displayName: "A", modelId: "fixture:model" });
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const requests: llmGateway.ModelRequest[] = [];
  const script = new llmGateway.ScriptedCorpusGateway([
    toolCall("skill.load", { skill_id: "agent-skill" }, "load-agent"),
    toolCall("skill.load", { skill_id: "shared-skill" }, "load-shared"),
    [{ kind: "model.content.delta", payload: { delta: "ok" } }, { kind: "model.stop", payload: { reason: "stop" } }],
  ]);
  const gateway: llmGateway.ModelGateway = { async *astream(request) { requests.push(request); yield* script.astream(request); } };
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  try {
    const result = await host.run({
      correlationId: "x", sessionScopeId: "x", workspaceId: "x", instructionRevision: agent.revision, agentId: agent.agentId, skills: [],
      requestedCapabilities: ["read"], instructions: ["go"], modelId: agent.modelId, message: "use them",
      extraSkillScope: {
        refs: [
          ...wire.agent.map(ref => ({ ...ref, origin: "agent" as const, owner: { kind: "platform" as const } })),
          ...wire.extra.map(ref => ({ ...ref, origin: "group_grant" as const, owner: { kind: "account" as const, accountId: "acct-1" } })),
        ],
        roots,
      },
    });
    expect(result.status).toBe("completed");
    const seen = JSON.stringify(requests.map(r => r.messages));
    expect(seen).toContain("AGENT_MARKER instructions");
    expect(seen).toContain("SHARED_MARKER instructions");
    // The Agent skill name is still announced as a selected skill.
    expect(seen).toContain("agent-skill");
  } finally { await host.close(); registry.close(); }
}, 60_000);

test("extraSkillScope stays forbidden in untrusted executor input", () => {
  const source = readFileSync(join(import.meta.dir, "../src/executor/executor-main.ts"), "utf8");
  expect(source).toMatch(/FORBIDDEN_INPUT = \[[^\]]*"extraSkillScope"/);
});
