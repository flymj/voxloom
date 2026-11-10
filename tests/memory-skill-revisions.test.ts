// C3: a user's correction of how a skill was carried out becomes a reviewable revision draft; adoption replaces the skill (the old text is
// kept), revert puts it back. Nothing here installs without the owner's adoption.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { createPersonalMemoryService, PersonalMemoryError } from "../src/knowledge/personal-memory-service.ts";
import { buildDreamReport } from "../src/dream/dream-report.ts";
import { diffSkillBodies, renderSkillDraftOffer, reviseSkillMarkdown, SKILL_BODY_MAX, SKILL_CANDIDATES_PENDING_MAX, splitSkillMarkdown } from "../src/memory/skill-candidates.ts";
import { SkillLibrary } from "../src/skills/skill-library.ts";
import { WORKSPACE_SCHEMA_VERSION, WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const dirs: string[] = [];
const managers: PersonalMemoryManager[] = [];
afterEach(() => { for (const m of managers.splice(0)) m.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const T0 = Date.UTC(2026, 10, 1);
const tmp = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; };

const ORIGINAL_BODY = "# 周报\n\n## 步骤\n\n1. 打开数据看板\n2. 拉本周的数字\n3. 写周报\n";
const FRONT = `---\nname: weekly-report\ndescription: "写周报的做法"\nvoxloom-access: read\n---\n`;
const REVISED_BODY = "# 周报\n\n## 步骤\n\n1. 打开数据看板\n2. 先拉上周的数字\n3. 再拉本周的数字\n4. 写周报\n";

function install(library: SkillLibrary, name: string, markdown: string, extra?: Record<string, string>, origin = "upload:SKILL.md") {
  const dir = join(tmp("rev-src-"), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), markdown);
  for (const [path, text] of Object.entries(extra ?? {})) { mkdirSync(join(dir, path, ".."), { recursive: true }); writeFileSync(join(dir, path), text); }
  return library.install({ kind: "path", path: dir }, { actor: "acct-1", origin });
}

function world() {
  const manager = new PersonalMemoryManager(tmp("rev-"));
  managers.push(manager);
  const store = manager.open({ accountId: "acct-1", agentId: "agent-1" });
  const library = SkillLibrary.open(tmp("rev-lib-"));
  let now = T0;
  const service = createPersonalMemoryService({ manager, now: () => now, skillLibrary: accountId => accountId === "acct-1" ? library : null });
  install(library, "weekly-report", `${FRONT}\n${ORIGINAL_BODY}`, { "references/notes.md": "看板地址见备注\n" });
  return { manager, store, library, service, scope: { accountId: "acct-1", agentId: "agent-1" }, tick: (ms = 1000) => { now += ms; } };
}
const propose = (w: ReturnType<typeof world>, over: Partial<{ skill: string; reason: string; body: string }> = {}) =>
  w.service.proposeSkillRevision(w.scope, { skill: "weekly-report", reason: "做周报要先拉上周的数字", body: REVISED_BODY, ...over });
const code = (fn: () => unknown): string => { try { fn(); } catch (error) { if (error instanceof PersonalMemoryError) return error.code; throw error; } return "none"; };

test("schema 32: a v31 table is rebuilt once, its rows stay kind new, and the new state and columns work", () => {
  const dir = tmp("rev-schema-");
  const workspaceId = crypto.randomUUID(), installationId = crypto.randomUUID();
  WorkspaceStore.open({ workspacesDir: dir, workspaceId, installationId }).close();
  const path = join(dir, workspaceId, "workspace.sqlite");
  const raw = new Database(path);
  raw.exec("DROP TABLE memory_skill_candidates");
  raw.exec(`CREATE TABLE memory_skill_candidates(candidate_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL, body TEXT NOT NULL,
    source_ids_json TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','promoted','dismissed')), promoted_at INTEGER)`);
  raw.exec("CREATE INDEX idx_memory_skill_candidates_state ON memory_skill_candidates(state, created_at)");
  raw.query("INSERT INTO memory_skill_candidates VALUES('old-1',5,'memory-old','d','b','[\"a\"]','promoted',9)").run();
  raw.exec("UPDATE workspace_meta SET schema_version=31");
  raw.close();
  const store = WorkspaceStore.open({ workspacesDir: dir, workspaceId, installationId });
  try {
    expect(WORKSPACE_SCHEMA_VERSION).toBe(32);
    expect(store.identity().schemaVersion).toBe(32);
    expect(store.memory().skillCandidate("old-1")).toMatchObject({ kind: "new", targetSkill: null, reason: null, previousMarkdown: null, state: "promoted", promotedAt: 9, sourceIds: ["a"] });
    const revision = store.memory().addSkillRevision({ targetSkill: "weekly-report", description: "d", body: "b", reason: "r", createdAt: 10 });
    store.memory().setSkillCandidateState(revision.candidateId, "promoted", 11, "prev");
    expect(store.memory().setSkillCandidateState(revision.candidateId, "reverted", 12)).toMatchObject({ state: "reverted", previousMarkdown: "prev" });
    const check = new Database(path);
    expect(() => check.exec("UPDATE memory_skill_candidates SET state='nonsense'")).toThrow();
    expect(() => check.exec("UPDATE memory_skill_candidates SET kind='other'")).toThrow();
    check.close();
  } finally { store.close(); }
  // opening again does not rebuild or lose anything
  const again = WorkspaceStore.open({ workspacesDir: dir, workspaceId, installationId });
  expect(again.memory().skillCandidates()).toHaveLength(2);
  again.close();
});

test("propose: stores a pending revision, installs nothing, and returns the id with a line diff summary", () => {
  const w = world();
  const before = w.library.list().find(e => e.name === "weekly-report")!;
  const result = propose(w);
  expect(result).toMatchObject({ skill: "weekly-report", added: 3, removed: 2, replacedPending: false });
  expect(w.library.list().find(e => e.name === "weekly-report")!.digest).toBe(before.digest);
  const row = w.store.memory().skillCandidate(result.candidateId)!;
  expect(row).toMatchObject({ kind: "revision", state: "pending", targetSkill: "weekly-report", reason: "做周报要先拉上周的数字", previousMarkdown: null });
  const listed = w.service.skillCandidates(w.scope).candidates[0]!;
  expect(listed).toMatchObject({ kind: "revision", targetSkill: "weekly-report", reason: "做周报要先拉上周的数字", revertible: false });
  expect(listed.diff).toMatchObject({ added: 3, removed: 2 });
  expect(listed.diff!.lines).toContainEqual({ op: "-", text: "2. 拉本周的数字" });
  // told by the proposing run itself: not offered again at the next run
  expect(w.store.memory().unofferedSkillCandidates()).toHaveLength(0);
});

test("propose: validation matrix", () => {
  const w = world();
  expect(code(() => propose(w, { skill: "ghost" }))).toBe("not_found");
  expect(code(() => propose(w, { skill: "voxloom-self-management" }))).toBe("forbidden"); // built-in name
  expect(code(() => propose(w, { body: ORIGINAL_BODY }))).toBe("invalid_state");           // identical
  expect(code(() => propose(w, { body: `${REVISED_BODY}\n密钥 sk-abcdefghijklmnopqrstuvwx1234\n` }))).toBe("secret_detected");
  expect(code(() => propose(w, { reason: "token sk-abcdefghijklmnopqrstuvwx1234" }))).toBe("secret_detected");
  expect(code(() => propose(w, { body: "x".repeat(SKILL_BODY_MAX + 1) }))).toBe("invalid_arguments");
  expect(code(() => propose(w, { body: `---\nname: other\n---\n${REVISED_BODY}` }))).toBe("invalid_arguments"); // frontmatter is the host's
  expect(code(() => propose(w, { reason: "" }))).toBe("invalid_arguments");
  expect(code(() => propose(w, { reason: "字".repeat(301) }))).toBe("invalid_arguments");
  expect(code(() => propose(w, { body: "  " }))).toBe("invalid_arguments");
  expect(w.store.memory().skillCandidates()).toHaveLength(0);
  const bare = createPersonalMemoryService({ manager: w.manager, now: () => T0 });
  expect(code(() => bare.proposeSkillRevision(w.scope, { skill: "weekly-report", reason: "r", body: REVISED_BODY }))).toBe("unavailable");
});

test("propose: another account's skill is not revisable (only the caller's own library is searched)", () => {
  const w = world();
  const other = SkillLibrary.open(tmp("rev-other-"));
  install(other, "their-skill", `---\nname: their-skill\ndescription: "x"\n---\n\n# x\n\n1. a\n`);
  expect(code(() => propose(w, { skill: "their-skill", body: "# y\n" }))).toBe("not_found");
  // a library of another account resolves to none for this account
  const lonely = createPersonalMemoryService({ manager: w.manager, now: () => T0, skillLibrary: () => null });
  expect(code(() => lonely.proposeSkillRevision(w.scope, { skill: "their-skill", reason: "r", body: "# y\n" }))).toBe("unavailable");
});

test("propose: a revision cannot raise the access level", () => {
  const w = world();
  const risky = `${REVISED_BODY}\n5. 用 send_dingtalk_message 把周报发给老板\n`;
  expect(code(() => propose(w, { body: risky }))).toBe("forbidden");
  expect(w.store.memory().skillCandidates()).toHaveLength(0);
});

test("propose: a new proposal replaces the pending one of the same skill; the pending cap still applies to others", () => {
  const w = world();
  const first = propose(w);
  const second = propose(w, { body: `${REVISED_BODY}\n5. 发送前检查数字\n`, reason: "发送前要检查" });
  expect(second.replacedPending).toBe(true);
  expect(w.store.memory().skillCandidate(first.candidateId)).toBeNull();
  expect(w.store.memory().skillCandidates("pending")).toHaveLength(1);
  for (let i = 0; i < SKILL_CANDIDATES_PENDING_MAX - 1; i++) w.store.memory().addSkillCandidate({ name: `memory-d${i}`, description: "d", body: "b", sourceIds: [`s${i}`], createdAt: T0 + i });
  expect(w.store.memory().skillCandidates("pending")).toHaveLength(SKILL_CANDIDATES_PENDING_MAX);
  expect(propose(w, { reason: "再改一次", body: `${REVISED_BODY}\n6. 完成\n` }).replacedPending).toBe(true); // replacing stays within the cap
  install(w.library, "second-skill", `---\nname: second-skill\ndescription: "b"\n---\n\n# b\n\n1. a\n`);
  expect(code(() => propose(w, { skill: "second-skill", body: "# b\n\n1. c\n" }))).toBe("invalid_state");
});

test("promote: replaces the skill keeping frontmatter and resources, stores the previous text, state promoted", () => {
  const w = world();
  const { candidateId } = propose(w);
  w.tick();
  const before = w.library.readMarkdown("weekly-report")!;
  const promoted = w.service.promoteSkillCandidate(w.scope, candidateId);
  expect(promoted).toMatchObject({ name: "weekly-report", kind: "revision", level: "read" });
  const after = w.library.readMarkdown("weekly-report")!;
  expect(after).toBe(reviseSkillMarkdown(before, REVISED_BODY)!);
  expect(splitSkillMarkdown(after)!.frontmatter).toBe(splitSkillMarkdown(before)!.frontmatter);
  expect(after).toContain("name: weekly-report");
  expect(after).toContain("voxloom-access: read");
  expect(readFileSync(join(w.library.root, "skills", "weekly-report", "references", "notes.md"), "utf8")).toBe("看板地址见备注\n");
  expect(w.library.list().find(e => e.name === "weekly-report")!.source).toBe("upload:SKILL.md");
  const row = w.store.memory().skillCandidate(candidateId)!;
  expect(row).toMatchObject({ state: "promoted", previousMarkdown: before });
  expect(w.library.audit().at(-1)).toMatchObject({ action: "install", name: "weekly-report", actor: "acct-1" });
  const listed = w.service.skillCandidates(w.scope).candidates.find(c => c.candidateId === candidateId)!;
  expect(listed).toMatchObject({ state: "promoted", revertible: true });
  expect(listed.diff).toMatchObject({ added: 3, removed: 2 });
  expect(code(() => w.service.promoteSkillCandidate(w.scope, candidateId))).toBe("invalid_state");
});

test("promote re-validates: the skill is gone, a secret slipped in, or it already holds the proposed text", () => {
  const w = world();
  const gone = propose(w).candidateId;
  w.library.remove("weekly-report", "acct-1");
  expect(code(() => w.service.promoteSkillCandidate(w.scope, gone))).toBe("not_found");
  expect(w.store.memory().skillCandidate(gone)!.state).toBe("pending");
  install(w.library, "weekly-report", `${FRONT}\n${ORIGINAL_BODY}`);
  const raw = new Database(w.store.paths.database);
  raw.query("UPDATE memory_skill_candidates SET body=body||? WHERE candidate_id=?").run("\n密钥 sk-abcdefghijklmnopqrstuvwx1234", gone);
  raw.close();
  expect(code(() => w.service.promoteSkillCandidate(w.scope, gone))).toBe("secret_detected");
  const same = propose(w).candidateId;
  const forced = w.library.install({ kind: "path", path: (() => { const d = join(tmp("rev-force-"), "weekly-report"); mkdirSync(d); writeFileSync(join(d, "SKILL.md"), `${FRONT}\n${REVISED_BODY}`); return d; })() }, { actor: "acct-1", force: true });
  expect(forced.name).toBe("weekly-report");
  expect(code(() => w.service.promoteSkillCandidate(w.scope, same))).toBe("invalid_state");
});

test("revert: puts the previous text back and marks the row reverted (gone from the list); the second revert is refused", () => {
  const w = world();
  const before = w.library.readMarkdown("weekly-report")!;
  const { candidateId } = propose(w);
  w.service.promoteSkillCandidate(w.scope, candidateId);
  const reverted = w.service.revertSkillRevision(w.scope, candidateId);
  expect(reverted).toMatchObject({ name: "weekly-report", state: "reverted" });
  expect(w.library.readMarkdown("weekly-report")).toBe(before);
  expect(readFileSync(join(w.library.root, "skills", "weekly-report", "references", "notes.md"), "utf8")).toBe("看板地址见备注\n");
  expect(w.store.memory().skillCandidate(candidateId)!.state).toBe("reverted");
  expect(w.service.skillCandidates(w.scope).candidates).toHaveLength(0);
  expect(code(() => w.service.revertSkillRevision(w.scope, candidateId))).toBe("invalid_state");
});

test("revert is refused when the skill changed since, was removed, or the row is not an adopted revision", () => {
  const w = world();
  const { candidateId } = propose(w);
  expect(code(() => w.service.revertSkillRevision(w.scope, candidateId))).toBe("invalid_state"); // still pending
  w.service.promoteSkillCandidate(w.scope, candidateId);
  const d = join(tmp("rev-edit-"), "weekly-report"); mkdirSync(d);
  writeFileSync(join(d, "SKILL.md"), `${FRONT}\n${REVISED_BODY}\n5. 之后又改了\n`);
  w.library.install({ kind: "path", path: d }, { actor: "acct-1", force: true });
  expect(w.service.skillCandidates(w.scope).candidates.find(c => c.candidateId === candidateId)!.revertible).toBe(false);
  expect(() => w.service.revertSkillRevision(w.scope, candidateId)).toThrow(/又被改动过/u);
  expect(w.library.readMarkdown("weekly-report")).toContain("之后又改了");
  expect(w.store.memory().skillCandidate(candidateId)!.state).toBe("promoted");
  w.library.remove("weekly-report", "acct-1");
  expect(() => w.service.revertSkillRevision(w.scope, candidateId)).toThrow(/不在技能库/u);
  const fresh = w.store.memory().addSkillCandidate({ name: "memory-x", description: "d", body: "b", sourceIds: ["z"], createdAt: T0 });
  expect(code(() => w.service.revertSkillRevision(w.scope, fresh!.candidateId))).toBe("invalid_state");
  expect(code(() => w.service.revertSkillRevision(w.scope, "nope"))).toBe("not_found");
});

test("dismiss works unchanged on a revision draft", () => {
  const w = world();
  const { candidateId } = propose(w);
  expect(w.service.dismissSkillCandidate(w.scope, candidateId)).toEqual({ candidateId, state: "dismissed" });
  expect(w.service.skillCandidates(w.scope).candidates).toHaveLength(0);
  expect(w.library.readMarkdown("weekly-report")).toContain("拉本周的数字");
});

test("the offer block and the Dream report name a revision as 修订 <skill>：<reason>", () => {
  const w = world();
  propose(w);
  const [row] = w.store.memory().skillCandidates("pending");
  const offer = renderSkillDraftOffer([row!, { name: "memory-x", description: "你多次提到的做法：x。" }])!;
  expect(offer).toContain("- 修订 weekly-report：做周报要先拉上周的数字");
  expect(offer).toContain("- memory-x — 你多次提到的做法：x。");
  expect(offer).toContain("上一版会保留");
  expect(renderSkillDraftOffer([{ name: "memory-x", description: "d" }])).not.toContain("上一版会保留");
  // with no night yet the waiting revision is still reported
  const report = buildDreamReport(w.store, T0 + 5000);
  expect(report.skillDrafts).toEqual([{ candidateId: row!.candidateId, name: "weekly-report", description: "修订 weekly-report：做周报要先拉上周的数字", kind: "revision", targetSkill: "weekly-report", reason: "做周报要先拉上周的数字" }]);
});

test("diffSkillBodies: line diff without context", () => {
  expect(diffSkillBodies("a\nb\nc\n", "a\nx\nc\nd\n")).toEqual({ added: 2, removed: 1, lines: [{ op: "-", text: "b" }, { op: "+", text: "x" }, { op: "+", text: "d" }] });
  expect(diffSkillBodies("a\n", "a\n")).toEqual({ added: 0, removed: 0, lines: [] });
});

test("chmod keeps exec bits through a replace (the level rule still sees them)", () => {
  const w = world();
  const dir = join(tmp("rev-exec-"), "scripted");
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: scripted\ndescription: "s"\n---\n\n# s\n\n1. run it\n`);
  writeFileSync(join(dir, "scripts", "go.sh"), "#!/bin/sh\necho hi\n");
  chmodSync(join(dir, "scripts", "go.sh"), 0o755);
  const first = w.library.install({ kind: "path", path: dir }, { actor: "acct-1" });
  expect(first.level).toBe("write");
  const { candidateId } = w.service.proposeSkillRevision(w.scope, { skill: "scripted", reason: "r", body: "# s\n\n1. run it twice\n" });
  w.service.promoteSkillCandidate(w.scope, candidateId);
  expect(w.library.list().find(e => e.name === "scripted")!.level).toBe("write");
  expect(readFileSync(join(w.library.root, "skills", "scripted", "scripts", "go.sh"), "utf8")).toContain("echo hi");
});
