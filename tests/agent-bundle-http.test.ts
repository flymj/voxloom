// Portable Agent bundle over the Agent API: the real server fixture (parent + account workers, only the model scripted).
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { AgentApiHttp } from "../src/agents/api/http.ts";
import { readBundle, readContainer } from "../src/agents/bundle/format.ts";
import { executeTenantTool } from "../src/control/tenant-tools.ts";
import { readSettings } from "../src/config/settings.ts";
import { KbCreateStore } from "../src/knowledge/kb-create/store.ts";
import { addMcpServer } from "../src/mcp/servers.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { AgentSkillStore } from "../src/skills/agent-skill-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";

setDefaultTimeout(90_000);
afterEach(runFixtureCleanups);

const BEARER = "BEARER-SECRET-".padEnd(40, "B");
const QUERY_SECRET = "QUERY-SECRET-abc123";
const INSTR = "SENTINEL-INSTRUCTIONS: always answer in rhyme.";
const BUNDLE_TYPE = "application/vnd.voxloom.agent-bundle+zip";

type F = Awaited<ReturnType<typeof setup>>;

/** Alice's Agent gets instructions, a skill, two MCP servers (one with a secret), flags, a KB ref and memory. */
async function rich(f: F, extra: { modelId?: string } = {}) {
  const alice = f.alice.user.userId;
  const tenant = prepareAccountTenant(f.paths, alice);
  const registry = Registry.open(tenant.paths.registryDb);
  try {
    const skillDir = join(f.root, "skill-src", "shout");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: shout\ndescription: Shouts things.\n---\n\n# shout\n");
    const installed = new AgentSkillStore(tenant.root).install(f.agent.agentId, skillDir);
    const credentials = CredentialStore.open(tenant.paths.credentialsFile);
    addMcpServer(tenant.paths, credentials, { serverId: "gitlab", label: "GitLab", url: "https://mcp.example.test/gitlab", auth: { kind: "bearer" }, bearerToken: BEARER });
    addMcpServer(tenant.paths, credentials, { serverId: "docs", label: "Docs", url: "https://mcp.example.test/docs" });
    const current = registry.getAgent(f.agent.agentId)!;
    registry.updateAgent(f.agent.agentId, current.revision, {
      instructions: INSTR, skills: [{ name: installed.name, digest: installed.digest }], mcpServers: ["gitlab", "docs"],
      discloseKnowledgeSources: true, discloseCodePaths: true, dreamTime: "04:15", knowloomKbs: ["kb_src1"],
      ...(extra.modelId === undefined ? {} : { modelId: extra.modelId }),
    });
    return { skill: installed };
  } finally { registry.close(); }
}
const remember = async (f: F, text: string, scope?: "person") =>
  expect((await f.call(f.token, "remember", { agentId: f.agent.agentId, text, idempotencyKey: randomUUID(), ...(scope === undefined ? {} : { scope }) })).isError).toBe(false);

async function exportBytes(f: F, query = "") {
  const response = await fetch(`${f.parent.origin}/api/agent/v1/agents/${f.agent.ownerAccountId}/${f.agent.agentId}/bundle${query}`, { headers: { authorization: `Bearer ${f.token}` } });
  return { response, bytes: new Uint8Array(await response.arrayBuffer()) };
}
async function post(f: F, token: string | null, path: string, bytes: Uint8Array, type = BUNDLE_TYPE) {
  const response = await fetch(`${f.parent.origin}/api/agent/v1${path}`, { method: "POST", headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), "content-type": type }, body: bytes as never });
  const text = await response.text();
  return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : null, text };
}
const tenantAgent = (f: F, accountId: string, agentId: string) => {
  const registry = Registry.open(prepareAccountTenant(f.paths, accountId).paths.registryDb);
  try { return registry.getAgent(agentId); } finally { registry.close(); }
};

test("scope, ownership, media type and query checks", async () => {
  const f = await setup();
  await rich(f);
  const usage = (await (await f.cookieCall(f.alice, "/api/auth/v1/tokens", "POST", { scope: "mcp", preset: "usage" })).json() as { token: string }).token;
  const path = `/agents/${f.agent.ownerAccountId}/${f.agent.agentId}/bundle`;
  for (const [method, p] of [["GET", path], ["POST", "/bundles/preview"], ["POST", "/bundles/import?confirm=" + "0".repeat(64)]] as const) {
    const r = await f.api(usage, method, p, method === "POST" ? "x" : undefined, method === "POST" ? { "content-type": BUNDLE_TYPE } : {});
    expect([p, r.status, r.body.code]).toEqual([p, 403, "scope_required"]);
  }
  expect((await f.api(null, "GET", path)).status).toBe(401);
  const bob = await f.mcpToken(f.bob);
  expect((await f.api(bob, "GET", path)).body.code).toBe("not_found"); // not the owner
  expect((await f.api(f.token, "GET", `/agents/${f.agent.ownerAccountId}/nope/bundle`)).status).toBe(404);
  expect((await f.api(f.token, "GET", `${path}?memory=all`)).status).toBe(400);
  expect((await f.api(f.token, "GET", `${path}?other=1`)).status).toBe(400);
  expect((await f.api(f.token, "POST", path, {})).status).toBe(405);
  const { bytes } = await exportBytes(f);
  expect((await post(f, f.token, "/bundles/preview", bytes, "application/json")).body.code).toBe("unsupported_media_type");
  expect((await post(f, f.token, "/bundles/preview", new Uint8Array(0))).body.code).toBe("invalid_request");
  expect((await post(f, f.token, "/bundles/preview?bogus=1", bytes)).status).toBe(400);
  expect((await post(f, f.token, "/bundles/preview", bytes, "application/octet-stream")).status).toBe(200);
  // MCP clients cannot reach the internal tenant tool.
  const viaMcp = await f.call(f.token, "import_agent_bundle", { stagedPath: "/etc/passwd" });
  expect(viaMcp).toMatchObject({ isError: true, payload: { code: "unknown_tool" } });
});

test("export: headers, a verifiable bundle, no secret or id inside, deterministic apart from id and time", async () => {
  const f = await setup();
  await rich(f);
  await remember(f, "我们用 pnpm 而不是 npm");
  const { response, bytes } = await exportBytes(f, "?memory=agent");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe(BUNDLE_TYPE);
  expect(response.headers.get("content-disposition")).toMatch(/^attachment; filename="[A-Za-z0-9._-]+\.vxagent"$/u);
  const bundle = readBundle(bytes);
  expect(response.headers.get("x-voxloom-bundle-id")).toBe(bundle.manifest.bundleId);
  expect(response.headers.get("x-voxloom-bundle-sha256")).toBe(bundle.sha256);
  expect(bundle.agent).toMatchObject({ instructions: INSTR, discloseKnowledgeSources: true, discloseCodePaths: true, dreamTime: "04:15" });
  expect(bundle.agent.skills.map(s => s.name)).toEqual(["shout"]);
  expect(bundle.memory!.map(r => r.content)).toEqual(["我们用 pnpm 而不是 npm"]);
  // Secrets and ids: not in any file, nor in the raw bytes. The bearer-authenticated server arrives flagged credential_missing.
  const gitlab = bundle.agent.mcp.find(s => s.serverId === "gitlab")!;
  expect(gitlab).toMatchObject({ url: "https://mcp.example.test/gitlab", credentialState: "credential_missing" });
  const files = [...readContainer(bytes)].map(([name, data]) => `${name}\n${Buffer.from(data).toString("latin1")}\n${Buffer.from(data).toString("utf8")}`).join("\n");
  const raw = Buffer.from(bytes).toString("latin1") + Buffer.from(bytes).toString("utf8") + files;
  for (const secret of [BEARER, QUERY_SECRET, f.alice.user.userId, f.agent.agentId, f.token, f.root, "alice", "private-alice-console-token", "secret-key"]) expect(raw, secret).not.toContain(secret);
  // Deterministic: a second export differs in the manifest only (bundle id, time).
  const again = readContainer((await exportBytes(f, "?memory=agent")).bytes);
  const first = readContainer(bytes);
  for (const name of first.keys()) if (name !== "manifest.json") expect(Buffer.compare(first.get(name)!, again.get(name)!), name).toBe(0);
  expect(JSON.parse(again.get("manifest.json")!.toString()).bundleId).not.toBe(bundle.manifest.bundleId);
  // Off by default: no memory file without asking.
  expect(readBundle((await exportBytes(f)).bytes).memory).toBeNull();
});

test("preview shows the plan; import needs its confirm, creates a NEW Agent with skills, flags, servers and memory, and never overwrites", async () => {
  const f = await setup();
  const { skill } = await rich(f);
  await remember(f, "我们用 pnpm 而不是 npm");
  await remember(f, "请叫我小李", "person");
  const { bytes } = await exportBytes(f, "?memory=agent%2Bperson");
  const bob = await f.mcpToken(f.bob);
  const bobId = f.bob.user.userId;

  const preview = await post(f, bob, "/bundles/preview", bytes);
  expect(preview.status).toBe(200);
  const plan = preview.body.plan;
  expect(plan).toMatchObject({
    agent: { displayName: "接口助手" }, skills: [{ name: "shout", digest: skill.digest }], integrity: "sha256-pinned, unsigned",
    model: { resolution: "same" }, memory: { records: 2, layers: { agent: 1, person: 1 } }, knowledge: [],
  });
  expect(plan.mcpServers.map((s: { serverId: string; credentialState: string; action: string }) => [s.serverId, s.credentialState, s.action])).toEqual([["gitlab", "credential_missing", "create"], ["docs", "none", "create"]]);
  expect(plan.warnings).toContainEqual({ code: "credential_missing", serverId: "gitlab" });
  expect(plan.confirm).toMatch(/^[0-9a-f]{64}$/u);
  expect(preview.text).not.toContain(f.alice.user.userId);
  // Nothing was created by a preview.
  expect(readSettings(prepareAccountTenant(f.paths, bobId).paths).mcpServers.map(s => s.serverId)).toEqual([]);

  expect((await post(f, bob, "/bundles/import", bytes)).body.code).toBe("confirmation_required");
  expect((await post(f, bob, "/bundles/import?confirm=" + "0".repeat(64), bytes)).body.code).toBe("confirmation_mismatch");
  expect((await post(f, bob, "/bundles/import?confirm=zz", bytes)).body.code).toBe("confirmation_mismatch");
  // The options are part of what was confirmed.
  expect((await post(f, bob, `/bundles/import?confirm=${plan.confirm}&model=platform:default`, bytes)).body.code).toBe("confirmation_mismatch");

  const done = await post(f, bob, `/bundles/import?confirm=${plan.confirm}`, bytes);
  expect(done.status).toBe(201);
  const imported = done.body.imported;
  expect(imported.agent).toMatchObject({ ownerAccountId: bobId, name: "接口助手" });
  expect(imported.agent.agentId).not.toBe(f.agent.agentId);
  expect(imported.memory).toMatchObject({ state: "imported", created: 2, active: 2, refused: [] });
  const created = tenantAgent(f, bobId, imported.agent.agentId)!;
  expect(created).toMatchObject({ instructions: INSTR, discloseKnowledgeSources: true, discloseCodePaths: true, dreamTime: "04:15", mcpServers: ["gitlab", "docs"], a2aPublished: false });
  expect(created.skills).toEqual([{ name: "shout", digest: skill.digest }]);
  new AgentSkillStore(prepareAccountTenant(f.paths, bobId).root).scope(created.agentId, created.skills); // installed and verifiable
  expect(readSettings(prepareAccountTenant(f.paths, bobId).paths).mcpServers.map(s => s.serverId).sort()).toEqual(["docs", "gitlab"]);
  // Visible to its owner, and memory is listed for it.
  const listed = await f.api(bob, "GET", "/agents");
  expect(listed.body.agents.some((a: { agentId: string; ownerAccountId: string }) => a.agentId === created.agentId && a.ownerAccountId === bobId)).toBe(true);
  const memories = await f.call(bob, "list_memories", { agentId: created.agentId });
  expect(memories.payload.entries.map((e: { title: string }) => e.title)).toEqual(["我们用 pnpm 而不是 npm"]);
  // The source Agent is untouched and the staging area is clean.
  expect(tenantAgent(f, f.alice.user.userId, f.agent.agentId)!.instructions).toBe(INSTR);
  expect(readdirSync(join(prepareAccountTenant(f.paths, bobId).temporary, "agent-bundle-import"))).toEqual([]);

  // A second import is a second new Agent (servers are reused, not duplicated); the old plan no longer matches.
  expect((await post(f, bob, `/bundles/import?confirm=${plan.confirm}`, bytes)).body.code).toBe("confirmation_mismatch");
  const plan2 = (await post(f, bob, "/bundles/preview", bytes)).body.plan;
  expect(plan2.mcpServers.map((s: { action: string }) => s.action)).toEqual(["reuse", "reuse"]);
  const second = await post(f, bob, `/bundles/import?confirm=${plan2.confirm}`, bytes);
  expect(second.status).toBe(201);
  expect(second.body.imported.agent.agentId).not.toBe(created.agentId);
  expect(tenantAgent(f, bobId, created.agentId)!.revision).toBe(created.revision);
});

test("a server id that exists with another URL is renamed, and a tampered bundle is refused with its reason", async () => {
  const f = await setup();
  await rich(f);
  const { bytes } = await exportBytes(f);
  const bob = await f.mcpToken(f.bob);
  const tenant = prepareAccountTenant(f.paths, f.bob.user.userId);
  addMcpServer(tenant.paths, CredentialStore.open(tenant.paths.credentialsFile), { serverId: "docs", label: "Other docs", url: "https://other.example.test/docs" });
  const plan = (await post(f, bob, "/bundles/preview", bytes)).body.plan;
  const docs = plan.mcpServers.find((s: { serverId: string }) => s.serverId === "docs");
  expect(docs.action).toBe("rename");
  expect(docs.localServerId).toMatch(/^docs-x[0-9a-f]{6}$/u);
  const done = await post(f, bob, `/bundles/import?confirm=${plan.confirm}`, bytes);
  expect(done.status).toBe(201);
  expect(tenantAgent(f, f.bob.user.userId, done.body.imported.agent.agentId)!.mcpServers).toEqual(["gitlab", docs.localServerId]);
  const docsCfg = readSettings(tenant.paths).mcpServers.find(s => s.serverId === "docs");
  expect(docsCfg?.transport === "streamable-http" ? docsCfg.url : undefined).toBe("https://other.example.test/docs"); // untouched

  const flipped = new Uint8Array(bytes);
  const at = Buffer.from(bytes).indexOf(Buffer.from("SENTINEL"));
  flipped[at] = flipped[at]! ^ 1;
  const refused = await post(f, bob, "/bundles/preview", flipped);
  expect(refused.status).toBe(400);
  expect(refused.body.code).toBe("invalid_request");
  expect(refused.body.message).toMatch(/^bundle_invalid:/u);
});

test("model: same id is used, a missing one is substituted with the platform default, an override is validated", async () => {
  const f = await setup();
  await rich(f, { modelId: "ghost:model" });
  const { bytes } = await exportBytes(f);
  const bob = await f.mcpToken(f.bob);
  const substituted = (await post(f, bob, "/bundles/preview", bytes)).body.plan;
  expect(substituted.model).toMatchObject({ requested: "ghost:model", effective: "platform:default", resolution: "substituted" });
  expect(substituted.warnings).toContainEqual({ code: "model_substituted", requested: "ghost:model", effective: "platform:default" });
  const override = (await post(f, bob, "/bundles/preview?model=platform:default", bytes)).body.plan;
  expect(override.model).toMatchObject({ effective: "platform:default", resolution: "override" });
  const bad = await post(f, bob, "/bundles/preview?model=nope:none", bytes);
  expect([bad.status, bad.body.code]).toEqual([400, "invalid_request"]);
  const done = await post(f, bob, `/bundles/import?confirm=${substituted.confirm}`, bytes);
  expect(done.body.imported.model.resolution).toBe("substituted");
  expect(tenantAgent(f, f.bob.user.userId, done.body.imported.agent.agentId)!.modelId).toBe("platform:default");
});

test("knowledge: described, reported knowledge_missing, mapped only by the importer; a bad mapping rolls everything back", async () => {
  const f = await setup();
  await rich(f);
  const jobs = KbCreateStore.open(join(f.paths.root, "knowledge-imports", "jobs.sqlite"));
  jobs.createJob({ jobId: "job1", accountId: f.alice.user.userId, name: "手册", sourceKind: "dingtalk", sourceSpec: { links: ["https://alidocs.dingtalk.com/i/nodes/abc"], excludeNodeIds: ["n1"] },
    agentIds: [], state: "succeeded", totalBytes: 0, fileCount: 0, ctx: {} as never, now: 1, kbId: "kb_src1" });
  jobs.close();
  const { bytes } = await exportBytes(f, "?knowledge=describe");
  const bundle = readBundle(bytes);
  expect(bundle.knowledge).toEqual([{ name: "kb_src1", kbId: "kb_src1", source: "dingtalk", dingtalk: { links: ["https://alidocs.dingtalk.com/i/nodes/abc"], excludeNodeIds: ["n1"] } }]);
  expect(readContainer(bytes).get("knowledge.json")!.toString()).not.toMatch(/[pus]:[a-z0-9-]+\//u); // no share or source refs travel
  const bob = await f.mcpToken(f.bob);
  const plain = (await post(f, bob, "/bundles/preview", bytes)).body.plan;
  expect(plain.knowledge).toEqual([{ index: 0, name: "kb_src1", source: "dingtalk", state: "knowledge_missing" }]);
  expect(plain.warnings.some((w: { code: string }) => w.code === "knowledge_missing")).toBe(true);
  const unmapped = await post(f, bob, `/bundles/import?confirm=${plain.confirm}`, bytes);
  expect(tenantAgent(f, f.bob.user.userId, unmapped.body.imported.agent.agentId)!.knowloomKbs).toEqual([]);
  const mapped = (await post(f, bob, "/bundles/preview?kb.0=kb_local", bytes)).body.plan;
  expect(mapped.knowledge[0]).toMatchObject({ state: "mapped", ref: "kb_local" });
  const done = await post(f, bob, `/bundles/import?confirm=${mapped.confirm}&kb.0=kb_local`, bytes);
  expect(tenantAgent(f, f.bob.user.userId, done.body.imported.agent.agentId)!.knowloomKbs).toEqual(["kb_local"]);
  for (const bad of ["kb.0=not%20a%20ref", "kb.3=kb_local", "kb.0=kb_a&kb.0=kb_b"]) expect((await post(f, bob, `/bundles/preview?${bad}`, bytes)).status, bad).toBe(400);

  // A reference the account cannot resolve is refused by the Agent write itself: no Agent, no server left behind.
  const before = (await f.api(bob, "GET", "/agents")).body.agents.length;
  const serversBefore = readSettings(prepareAccountTenant(f.paths, f.bob.user.userId).paths).mcpServers.length;
  const ghost = "s:nosuchshare/kb_x";
  const plan = (await post(f, bob, `/bundles/preview?kb.0=${ghost}`, bytes)).body.plan;
  const failed = await post(f, bob, `/bundles/import?confirm=${plan.confirm}&kb.0=${ghost}`, bytes);
  expect([failed.status, failed.body.code]).toEqual([400, "invalid_request"]);
  expect(failed.body.message).toMatch(/^knowledge_ref_invalid/u);
  expect((await f.api(bob, "GET", "/agents")).body.agents.length).toBe(before);
  expect(readSettings(prepareAccountTenant(f.paths, f.bob.user.userId).paths).mcpServers.length).toBe(serversBefore);
});

test("the tenant tool takes only the staged file of its own account and refuses anything else", async () => {
  const deps = { admin: {} as never, accounts: {} as never, ownerAccountId: "acct", provisionsRoot: "/nonexistent-root" };
  const principal = { userId: "acct", displayName: "a" };
  const args = { bundleSha256: "0".repeat(64), modelId: "m", backupModelId: null, mcpServers: [], knowloomKbs: [] };
  for (const stagedPath of ["/etc/passwd", "../../etc/passwd", "/nonexistent-root/tmp/agent-bundle-import/x/bundle.vxagent"]) {
    expect(await executeTenantTool("import_agent_bundle", { ...args, stagedPath }, principal, deps)).toMatchObject({ isError: true, payload: { code: "invalid_arguments" } });
  }
  expect(await executeTenantTool("import_agent_bundle", { ...args, stagedPath: "/x" }, { userId: "other", displayName: "o" }, deps)).toMatchObject({ payload: { code: "forbidden" } });
  expect(await executeTenantTool("import_agent_bundle", { stagedPath: 1 }, principal, deps)).toMatchObject({ payload: { code: "invalid_arguments" } });
});

test("an oversize declared body is refused before it is read", async () => {
  const http = new AgentApiHttp({
    authenticate: () => ({ userId: "u", displayName: "u", preset: "management" }), service: {} as never, context: () => ({}) as never,
    bundles: { preview: async () => { throw new Error("must not be called"); } } as never,
  });
  const response = await http.handle(new Request("http://x/api/agent/v1/bundles/preview", { method: "POST", headers: { authorization: "Bearer x", "content-type": BUNDLE_TYPE, "content-length": String(73 * 1024 * 1024) }, body: "tiny" }));
  expect(response!.status).toBe(413);
});
