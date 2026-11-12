import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentCreateSchema } from "../src/domain.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { TenantAgentDirectory } from "../src/chat/directory.ts";
import { PLATFORM_CHAT_OWNER_ID } from "../src/chat/model.ts";
import { Registry, RevisionConflictError } from "../src/storage/registry.ts";

const empty = { portrait: "engineering", specialty: "", tagline: "", intro: "", example: "" };
const profile = { portrait: "research", specialty: "资料对照", tagline: "结论有据可查", intro: "阅读授权材料，保留事实与判断的边界。", example: "对照这两份材料，找出分歧。" } as const;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function root() { const path = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-profile-"))); roots.push(path); return path; }

test("service profile persists across SQLite reopen and records exact revision snapshots", () => {
  const file = join(root(), "registry.sqlite"); let registry = Registry.open(file);
  const created = registry.createAgent({ displayName: "Reader", modelId: "private:model", instructions: "Internal hidden instructions", serviceProfile: profile } as any);
  expect(created).toHaveProperty("serviceProfile", profile);
  registry.close(); registry = Registry.open(file);
  try {
    expect(registry.getAgent(created.agentId)).toHaveProperty("serviceProfile", profile);
    const changed = registry.updateAgent(created.agentId, 1, { serviceProfile: { ...profile, portrait: "project", intro: "梳理进展与风险。" } } as any);
    expect(changed).toMatchObject({ revision: 2, serviceProfile: { ...profile, portrait: "project", intro: "梳理进展与风险。" } });
    expect(() => registry.updateAgent(created.agentId, 1, { serviceProfile: empty } as any)).toThrow(RevisionConflictError);
    registry.setAgentEnabled(created.agentId, false, 2);
    expect(registry.getAgentRevision(created.agentId, 1)).toHaveProperty("serviceProfile", profile);
    expect(registry.getAgentRevision(created.agentId, 2)).toHaveProperty("serviceProfile.intro", "梳理进展与风险。");
    expect(registry.getAgentRevision(created.agentId, 3)).toMatchObject({ enabled: false, serviceProfile: { ...profile, portrait: "project", intro: "梳理进展与风险。" } });
    expect(registry.count("agent_revisions")).toBe(3);
  } finally { registry.close(); }
});

test("legacy v55 database upgrades profiles without changing Agents or their history", () => {
  const file = join(root(), "registry.sqlite"); let registry = Registry.open(file);
  const created = registry.createAgent({ displayName: "Legacy", instructions: "Retained instructions", modelId: "legacy:model" });
  registry.updateAgent(created.agentId, 1, { displayName: "Legacy renamed" }); registry.close();
  const db = new Database(file);
  for (const table of ["agents", "agent_revisions"]) {
    if ((db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(row => row.name === "service_profile_json")) db.exec(`ALTER TABLE ${table} DROP COLUMN service_profile_json`);
  }
  db.exec("UPDATE schema_meta SET version=55"); db.close(); registry = Registry.open(file);
  try {
    expect(registry.getAgent(created.agentId)).toMatchObject({ displayName: "Legacy renamed", instructions: "Retained instructions", revision: 2, serviceProfile: empty });
    expect(registry.getAgentRevision(created.agentId, 1)).toMatchObject({ displayName: "Legacy", revision: 1, serviceProfile: empty });
    expect(registry.count("agent_revisions")).toBe(2);
  } finally { registry.close(); }
});

test("profile schema accepts literal bounds and rejects unknown, unsafe or malformed text", () => {
  expect(agentCreateSchema.parse({ displayName: "Default", modelId: "m" })).toHaveProperty("serviceProfile", empty);
  expect(agentCreateSchema.safeParse({ displayName: "Boundary", modelId: "m", serviceProfile: { portrait: "engineering", specialty: "s".repeat(60), tagline: "t".repeat(100), intro: "i".repeat(600), example: "e".repeat(250) } }).success).toBe(true);
  for (const invalid of [
    { ...profile, portrait: "https://example.com/avatar.svg" }, { ...profile, imageUrl: "https://example.com/avatar.svg" },
    { ...profile, specialty: "s".repeat(61) }, { ...profile, tagline: "t".repeat(101) }, { ...profile, intro: "i".repeat(601) }, { ...profile, example: "e".repeat(251) },
    { ...profile, intro: "a\u0000b" }, { ...profile, tagline: "a\nb" }, { ...profile, example: "\uD800" }, { ...profile, specialty: "\uDC00" },
    { ...profile, intro: '<img src=x onerror="alert(1)">' }, { ...profile, intro: "<script>alert(1)</script>" }, null,
  ]) expect(agentCreateSchema.safeParse({ displayName: "Invalid", modelId: "m", serviceProfile: invalid }).success).toBe(false);
  expect(agentCreateSchema.safeParse({ displayName: "Emoji", modelId: "m", serviceProfile: { ...profile, example: "研究 🧭" } }).success).toBe(true);
});

test("published directory returns a safe whitelist and supports older readonly registries", () => {
  const paths = resolvePaths(root(), {}), registry = Registry.open(paths.registryDb);
  const published = registry.createAgent({ displayName: "Published", modelId: "secret:provider", instructions: "Do not disclose this instruction", pzoneAccess: "public", serviceProfile: profile } as any);
  registry.createAgent({ displayName: "Private", modelId: "m", pzoneAccess: "off" });
  const directory = new TenantAgentDirectory(paths, registry.accounts());
  const rows = directory.list(null);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toEqual({ id: `agent:${PLATFORM_CHAT_OWNER_ID}:${published.agentId}`, kind: "agent", handle: `agent:${PLATFORM_CHAT_OWNER_ID}:${published.agentId}`, displayName: "Published", ownerAccountId: PLATFORM_CHAT_OWNER_ID, agentId: published.agentId, ownerDisplayName: "VoxLoom", pzoneAccess: "public", online: true, revision: 1, serviceProfile: profile });
  expect(directory.get(`guest_${crypto.randomUUID()}`, { ownerAccountId: PLATFORM_CHAT_OWNER_ID, agentId: published.agentId })).toHaveProperty("serviceProfile", profile);
  expect(JSON.stringify(rows)).not.toContain("Do not disclose"); expect(JSON.stringify(rows)).not.toContain("secret:provider");
  registry.chatDatabase().query("UPDATE agents SET service_profile_json=? WHERE agent_id=?").run(JSON.stringify({ ...profile, instructions: "Hidden nested instruction" }), published.agentId);
  expect(directory.list(null)[0]).toHaveProperty("serviceProfile", empty);
  registry.chatDatabase().query("UPDATE agents SET service_profile_json=? WHERE agent_id=?").run("malformed", published.agentId);
  expect(directory.list(null)[0]).toHaveProperty("serviceProfile", empty);
  const db = new Database(paths.registryDb);
  if ((db.query("PRAGMA table_info(agents)").all() as Array<{ name: string }>).some(row => row.name === "service_profile_json")) db.exec("ALTER TABLE agents DROP COLUMN service_profile_json");
  db.exec("UPDATE schema_meta SET version=55"); db.close();
  // Read-only projection must not migrate or drop older published entries.
  const older = directory.list(null); expect(older).toHaveLength(1); expect(older[0]).toHaveProperty("serviceProfile", empty);
  expect(registry.schemaVersion()).toBe(55); registry.close();
});

test("intro permits ordinary paragraphs while the other profile fields remain single-line", () => {
  expect(agentCreateSchema.safeParse({ displayName: "Paragraphs", modelId: "m", serviceProfile: { ...profile, intro: "第一段\n第二段\r\n\t补充说明" } }).success).toBe(true);
  for (const field of ["specialty", "tagline", "example"]) expect(agentCreateSchema.safeParse({ displayName: "Single line", modelId: "m", serviceProfile: { ...profile, [field]: "a\nb" } }).success).toBe(false);
});

const card = { strengths: ["SQL 调优", "合同审阅"], whenToCall: "慢查询、索引设计", notFor: "不做前端", examples: ["这条 SQL 为什么慢？"], cardFacts: "profile" as const };

test("peer card fields persist across reopen and revision snapshots; profiles stored before them read back byte-identical", () => {
  const file = join(root(), "registry.sqlite"); let registry = Registry.open(file);
  const plain = registry.createAgent({ displayName: "Plain", modelId: "m", serviceProfile: profile } as any);
  const rich = registry.createAgent({ displayName: "Rich", modelId: "m", serviceProfile: { ...profile, ...card } } as any);
  registry.close();
  // A row written by an older build holds exactly the five-field JSON; it must still parse and never gain keys.
  const db = new Database(file);
  expect((db.query("SELECT service_profile_json AS json FROM agents WHERE agent_id=?").get(plain.agentId) as { json: string }).json).toBe(JSON.stringify(profile));
  db.close();
  registry = Registry.open(file);
  try {
    expect(registry.getAgent(plain.agentId)!.serviceProfile).toEqual(profile);
    expect(Object.keys(registry.getAgent(plain.agentId)!.serviceProfile)).toEqual(["portrait", "specialty", "tagline", "intro", "example"]);
    expect(registry.getAgent(rich.agentId)!.serviceProfile).toEqual({ ...profile, ...card });
    const changed = registry.updateAgent(rich.agentId, 1, { serviceProfile: { ...profile, strengths: ["新标签"] } } as any);
    expect(changed.serviceProfile).toEqual({ ...profile, strengths: ["新标签"] });
    expect(registry.getAgentRevision(rich.agentId, 1)!.serviceProfile).toEqual({ ...profile, ...card });
  } finally { registry.close(); }
});

test("peer card fields: strengths are trimmed and de-duplicated, bounds and plain-text rules apply", () => {
  const parse = (extra: Record<string, unknown>) => agentCreateSchema.safeParse({ displayName: "X", modelId: "m", serviceProfile: { ...profile, ...extra } });
  expect(parse({ strengths: ["  SQL 调优 ", "sql 调优", "合同审阅"] })).toMatchObject({ success: true, data: { serviceProfile: { strengths: ["SQL 调优", "合同审阅"] } } });
  expect(parse({ strengths: Array.from({ length: 8 }, (_, i) => `s${i}`), whenToCall: "w".repeat(300), notFor: "n".repeat(300), examples: ["e".repeat(250), "b", "c"], cardFacts: "full" }).success).toBe(true);
  for (const invalid of [
    { strengths: Array.from({ length: 9 }, (_, i) => `s${i}`) }, { strengths: ["x".repeat(41)] }, { strengths: [""] }, { strengths: ["   "] }, { strengths: ["a\nb"] }, { strengths: ["<b>x</b>"] },
    { whenToCall: "w".repeat(301) }, { notFor: "n".repeat(301) }, { whenToCall: "<script>x</script>" }, { examples: ["a", "b", "c", "d"] }, { examples: ["e".repeat(251)] }, { examples: ["a\nb"] },
    { cardFacts: "all" }, { strengths: "SQL" },
  ]) expect(parse(invalid).success).toBe(false);
  expect(parse({ whenToCall: "第一段\n第二段" }).success).toBe(true);
});
