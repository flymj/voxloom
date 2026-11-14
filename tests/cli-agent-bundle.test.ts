// `voxloom agent-bundle`: logic with a fake backend and real files in a temp dir; one pass against the real fixture server.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentClient, AgentApiError, type AgentBackend, type AgentInfo, type BundlePlan } from "../sdk/agent-client/src/index.ts";
import { BUNDLE_EXIT, parseBundleArgs, runAgentBundle, type BundleIo } from "../src/cli/agent-bundle.ts";
import { buildZip } from "../src/agents/agent-export.ts";
import { buildBundle } from "../src/agents/bundle/format.ts";
import { agentLimitsSchema, agentServiceProfileSchema } from "../src/domain.ts";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";

setDefaultTimeout(60_000);
const dirs: string[] = [];
afterEach(async () => { await runFixtureCleanups(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), "vx-cli-bundle-"))); dirs.push(d); return d; };

const row = (name: string): AgentInfo => ({ ref: `own/${name}-id`, ownerAccountId: "own", agentId: `${name}-id`, revision: 1, name, access: "private", serviceProfile: "general", kind: "local", enabled: true, callable: { submitTask: true, getTask: true, update: true } });
const plan = (extra: Partial<BundlePlan> = {}): BundlePlan => ({
  agent: { displayName: "Helper" }, skills: [{ name: "shout", digest: "d".repeat(64) }], mcpServers: [{ serverId: "docs", url: "https://m.example/docs", credentialState: "credential_missing", readOnly: true, localServerId: "docs", action: "create" }],
  model: { requested: "m", effective: "m", resolution: "same", backup: null }, memory: { records: 2, layers: { agent: 2, person: 0 } },
  knowledge: [{ index: 0, name: "手册", source: "dingtalk", state: "knowledge_missing" }], warnings: [{ code: "knowledge_missing", index: 0 }], integrity: "sha256-pinned, unsigned", confirm: "f".repeat(64), ...extra,
});
const realBundle = () => buildBundle({
  bundleId: "11111111-2222-4333-8444-555555555555", createdAt: 1_700_000_000_000, producerVersion: "1.0.0", sourceRevision: 2,
  agent: { displayName: "Helper", instructions: "hi", serviceProfile: agentServiceProfileSchema.parse({ portrait: "robot", specialty: "x", tagline: "", intro: "", example: "", strengths: [], whenToCall: "", notFor: "", examples: [], cardFacts: "profile" }),
    model: { modelId: "m", resolved: { kind: "catalog", modelId: "m" } }, backupModel: null, thinkingEffort: null, limits: agentLimitsSchema.parse({}),
    skills: [{ name: "shout", digest: "d".repeat(64), archive: "skills/shout.zip" }], mcp: [], discloseKnowledgeSources: false, discloseCodePaths: false, dreamTime: null },
  skills: new Map([["shout", new Uint8Array(buildZip([{ name: "shout/SKILL.md", data: Buffer.from("---\nname: shout\ndescription: d\n---\n"), executable: false }]))]]),
  memory: { mode: "agent", records: [{ layer: "agent", kind: "convention", title: "t", content: "c", tier: "confirmed", use: "profile", createdAt: 1 }], skipped: 0 },
  knowledge: { mode: "describe", bases: [{ name: "手册", kbId: "kb_1", source: "upload" }] },
});

function harness(options: { backend?: Partial<AgentBackend>; tty?: boolean; lines?: Array<string | null> } = {}) {
  const out: string[] = [], err: string[] = [];
  const calls = { exports: [] as any[], previews: [] as any[], imports: [] as any[], connects: 0 };
  const lines = [...(options.lines ?? [])];
  const backend: AgentBackend = {
    meta: async () => ({ product: "voxloom", version: "t", api: { agent: { major: 1, revision: 3 } }, capabilities: { bundles: true } }),
    agents: async () => [row("helper")],
    exportBundle: async (agent, opts) => { calls.exports.push({ agent, opts }); return { bytes: new Uint8Array([1, 2, 3]), bundleId: "id", sha256: "s".repeat(64), filename: "helper.vxagent" }; },
    previewBundle: async (bytes, opts) => { calls.previews.push({ size: bytes.length, opts }); return plan(); },
    importBundle: async (bytes, opts) => { calls.imports.push({ size: bytes.length, opts }); return { agent: { ownerAccountId: "me", agentId: "new", ref: "me/new", name: "Helper", revision: 1 }, skills: [], mcpServers: [], model: plan().model, memory: { state: "imported", created: 2, active: 1, pending: 1, alreadyPresent: 0, refused: [] }, knowledge: [], warnings: [] }; },
    ...options.backend,
  } as AgentBackend;
  const io: BundleIo = {
    stdout: t => out.push(t), stderr: t => err.push(t), stdinIsTTY: options.tty === true, readLine: async () => lines.shift() ?? null,
    readFile: path => new Uint8Array(readFileSync(path)), createFile: (path, bytes) => writeFileSync(path, bytes, { flag: "wx" }), exists: path => existsSync(path),
    connect: async () => { calls.connects += 1; return backend; },
  };
  return { out, err, calls, io, run: (argv: string[]) => runAgentBundle(argv, io) };
}

test("argument parsing: modes, repeated --kb, duplicates and unknown options", () => {
  expect(parseBundleArgs(["import", "f.vxagent", "--kb", "0=kb_a", "--kb=2=p:k/kb_b", "--model", "m", "--yes"])).toMatchObject({ verb: "import", positional: ["f.vxagent"], kb: { 0: "kb_a", 2: "p:k/kb_b" }, model: "m", yes: true });
  expect(parseBundleArgs(["export", "--agent", "a", "--out", "o", "--memory", "agent+person", "--knowledge", "describe"])).toMatchObject({ memory: "agent+person", knowledge: "describe" });
  for (const bad of [["export", "--memory", "x"], ["export", "--knowledge", "x"], ["import", "--kb", "nope"], ["import", "--kb", "0=a", "--kb", "0=b"], ["import", "--bogus"], ["frob"], ["export", "--out"], ["export", "--out", "a", "--out", "b"]]) {
    expect(() => parseBundleArgs(bad), bad.join(" ")).toThrow();
  }
});

test("export writes the file with the chosen modes and refuses to overwrite", async () => {
  const dir = tmp(); const file = join(dir, "h.vxagent");
  const h = harness();
  expect(await h.run(["export", "--agent", "helper", "--out", file, "--memory", "agent", "--knowledge", "describe"])).toBe(0);
  expect([...readFileSync(file)]).toEqual([1, 2, 3]);
  expect(h.calls.exports[0]).toMatchObject({ agent: { ownerAccountId: "own", agentId: "helper-id" }, opts: { memory: "agent", knowledge: "describe" } });
  expect(h.out.join("")).toContain("not signed");
  const again = harness();
  expect(await again.run(["export", "--agent", "helper", "--out", file])).toBe(BUNDLE_EXIT.usage);
  expect(again.err.join("")).toContain("already exists");
  expect(again.calls.connects).toBe(0); // refused before any server is contacted
  expect([...readFileSync(file)]).toEqual([1, 2, 3]);
  const racedFile = join(dir, "raced.vxagent");
  const raced = harness({ backend: { exportBundle: async () => { writeFileSync(racedFile, "x"); return { bytes: new Uint8Array(1), bundleId: "i", sha256: "s", filename: "f" }; } } });
  expect(await raced.run(["export", "--agent", "helper", "--out", racedFile])).toBe(BUNDLE_EXIT.usage);
  expect(readFileSync(racedFile, "utf8")).toBe("x"); // a file that appeared meanwhile is never overwritten
});

test("export without a management key explains itself and exits not-connected only for auth failures", async () => {
  const scope = harness({ backend: { exportBundle: async () => { throw new AgentApiError("scope_required", "needs management", 403); } } });
  expect(await scope.run(["export", "--agent", "helper", "--out", join(tmp(), "o.vxagent")])).toBe(BUNDLE_EXIT.failed);
  expect(scope.err.join("")).toContain("management key");
  const auth = harness({ backend: { exportBundle: async () => { throw new AgentApiError("unauthorized", "no", 401); } } });
  expect(await auth.run(["export", "--agent", "helper", "--out", join(tmp(), "o.vxagent")])).toBe(BUNDLE_EXIT.notConnected);
});

test("inspect verifies offline (no server) and prints the summary; a damaged file is refused", async () => {
  const dir = tmp(); const file = join(dir, "b.vxagent");
  writeFileSync(file, realBundle().bytes);
  const h = harness();
  expect(await h.run(["inspect", file])).toBe(0);
  const text = h.out.join("");
  expect(text).toContain("Helper");
  expect(text).toContain("shout@dddddddddddd");
  expect(text).toContain("Memory: 1 records");
  expect(text).toContain("unsigned");
  expect(h.calls.connects).toBe(0);
  const json = harness();
  expect(await json.run(["inspect", file, "--json"])).toBe(0);
  expect(JSON.parse(json.out.join(""))).toMatchObject({ schema: "voxloom.agent-bundle.v1", agent: { displayName: "Helper" }, skills: [{ name: "shout" }], memory: { records: 1 }, knowledge: [{ name: "手册", source: "upload" }] });
  const bad = join(dir, "bad.vxagent");
  const bytes = new Uint8Array(realBundle().bytes); bytes[40] = bytes[40]! ^ 1;
  writeFileSync(bad, bytes);
  const refused = harness();
  expect(await refused.run(["inspect", bad])).toBe(BUNDLE_EXIT.failed);
  expect(refused.err.join("")).toMatch(/bundle_/u);
  expect(await harness().run(["inspect", join(dir, "missing")])).toBe(BUNDLE_EXIT.usage);
});

test("import: without --yes and without a TTY the plan is printed and nothing is imported (exit 6); --yes imports exactly the previewed plan", async () => {
  const dir = tmp(); const file = join(dir, "b.vxagent"); writeFileSync(file, realBundle().bytes);
  const h = harness();
  expect(await h.run(["import", file, "--kb", "0=kb_local", "--model", "m2"])).toBe(BUNDLE_EXIT.needsConfirmation);
  expect(h.out.join("")).toContain("credential_missing");
  expect(h.out.join("")).toContain("knowledge_missing");
  expect(h.err.join("")).toContain("--yes");
  expect(h.calls.imports).toEqual([]);
  expect(h.calls.previews[0].opts).toEqual({ model: "m2", knowledge: { 0: "kb_local" } });
  const yes = harness();
  expect(await yes.run(["import", file, "--yes"])).toBe(0);
  expect(yes.calls.imports[0].opts).toMatchObject({ confirm: "f".repeat(64) });
  expect(yes.out.join("")).toContain("Imported Helper as me/new");
  const json = harness();
  expect(await json.run(["import", file, "--yes", "--json"])).toBe(0);
  expect(JSON.parse(json.out.join("").trim())).toMatchObject({ plan: { confirm: "f".repeat(64) }, imported: { agent: { ref: "me/new" } } });
  const piped = harness();
  expect(await piped.run(["import", file, "--json"])).toBe(BUNDLE_EXIT.needsConfirmation);
  expect(JSON.parse(piped.out.join("").trim())).toMatchObject({ needsConfirmation: true });
});

test("import on a TTY asks; only y imports; a corrupt file never reaches the server", async () => {
  const dir = tmp(); const file = join(dir, "b.vxagent"); writeFileSync(file, realBundle().bytes);
  const no = harness({ tty: true, lines: ["n"] });
  expect(await no.run(["import", file])).toBe(BUNDLE_EXIT.needsConfirmation);
  expect(no.calls.imports).toEqual([]);
  const yes = harness({ tty: true, lines: ["y"] });
  expect(await yes.run(["import", file])).toBe(0);
  expect(yes.calls.imports).toHaveLength(1);
  const junk = join(dir, "junk"); writeFileSync(junk, "not a zip at all, really not");
  const bad = harness();
  expect(await bad.run(["import", junk, "--yes"])).toBe(BUNDLE_EXIT.failed);
  expect(bad.calls.connects).toBe(0);
  const mismatch = harness({ backend: { importBundle: async () => { throw new AgentApiError("confirmation_mismatch", "changed", 409); } } });
  expect(await mismatch.run(["import", file, "--yes"])).toBe(BUNDLE_EXIT.failed);
  expect(mismatch.err.join("")).toContain("confirmation_mismatch");
});

test("against the real server: export a file, inspect it, import it with --yes", async () => {
  const f = await setup();
  const real = createAgentClient({ origin: f.parent.origin, token: f.token });
  const dir = tmp(); const file = join(dir, "real.vxagent");
  const h = harness({ backend: real });
  expect(await h.run(["export", "--agent", "接口助手", "--out", file])).toBe(0);
  expect(await harness().run(["inspect", file])).toBe(0);
  const done = harness({ backend: real });
  expect(await done.run(["import", file, "--yes"])).toBe(0);
  expect(done.out.join("")).toContain("Imported 接口助手 as ");
  const bobToken = await f.mcpToken(f.bob);
  const again = harness({ backend: createAgentClient({ origin: f.parent.origin, token: bobToken }) });
  expect(await again.run(["import", file, "--yes", "--json"])).toBe(0);
  expect(JSON.parse(again.out.join("").trim()).imported.agent.ownerAccountId).toBe(f.bob.user.userId);
});
