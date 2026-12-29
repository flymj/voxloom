import {stageBuiltinPlugins} from '../src/plugins/builtin-packages.ts';
import {removeBuiltinFixture} from './helpers/plugin-builtins.ts';
import { afterEach, expect, test } from "bun:test";
import { realpathSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { skillSystem } from "@aerie/agent-core";
import { join } from "node:path";
import { HOST_SKILL_NAME, hostSkillScopeRoots, materializeHostSkills, embeddedHostSkillFiles } from "../src/skills/host-skills.ts";
import * as builtins from "../src/skills/host-skills.ts";
import { CONNECTED_ACCOUNT_SKILLS } from "../src/skills/connected-account-skills.ts";
import { AgentSkillStore } from "../src/skills/agent-skill-store.ts";
import { SELF_PROVIDER_ID } from "../src/executor/self-capability.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); });
const root = () => { const d = mkdtempSync(join(tmpdir(), "host-skills-")); cleanups.push(() => rmSync(d, { recursive: true, force: true })); return d; };

test("the embedded skill is the file on disk and teaches the required content", () => {
  const files = embeddedHostSkillFiles();
  const skill = files.find(f => f.path === "SKILL.md")!.content;
  expect(skill).toBe(readFileSync(join(import.meta.dir, "../skills/voxloom-self-management/SKILL.md"), "utf8"));
  expect(files.find(f => f.path === "references/receipts.md")!.content).toBe(readFileSync(join(import.meta.dir, "../skills/voxloom-self-management/references/receipts.md"), "utf8"));
  expect(skill).toMatch(/^---\nname: voxloom-self-management\ndescription: .+\n---/);
  for (const part of ["关于你自己", "agent_self.describe", "self_not_owner", "self_scheduled_run", "self_stale_revision", "self_model_unavailable", "self_unavailable", "原样"]) expect(skill).toContain(part);
});

test("common skill distinguishes native and personal source and approval contracts", () => {
  const skill = builtins.readBuiltinSkill("voxloom-self-management")!;
  expect(skill).toMatch(/普通本地运行（[^\n]*）：[^\n]*Git[^\n]*绝对路径[^\n]*相对路径[^\n]*Git 链接/u);
  expect(skill).toMatch(/个人任务（[^\n]*）：[^\n]*Git[^\n]*相对路径[^\n]*工作目录/u);
  expect(skill).toMatch(/没有[^\n]*agent_self\.describe[^\n]*不可用/u);
  expect(skill).toMatch(/普通本地运行：[^\n]*启用[^\n]*回执/u);
  expect(skill).toMatch(/个人任务：[^\n]*不需要用户再确认/u);
});

test("materialization is deterministic and a digest mismatch is rewritten", () => {
  const dataRoot = root();
  const first = materializeHostSkills(dataRoot);
  expect(first.rewritten).toBe(true);
  expect(first.root).toBe(join(dataRoot, "host-skills"));
  const file = join(first.root, HOST_SKILL_NAME, "SKILL.md");
  expect(readFileSync(file, "utf8")).toBe(embeddedHostSkillFiles().find(f => f.path === "SKILL.md")!.content);
  const again = materializeHostSkills(dataRoot);
  expect(again.rewritten).toBe(false);
  expect(again.digest).toBe(first.digest);
  writeFileSync(file, "tampered");
  expect(materializeHostSkills(dataRoot).rewritten).toBe(true);
  expect(readFileSync(file, "utf8")).not.toBe("tampered");
  rmSync(join(first.root, HOST_SKILL_NAME, "references"), { recursive: true });
  expect(materializeHostSkills(dataRoot).rewritten).toBe(true);
  expect(existsSync(join(first.root, HOST_SKILL_NAME, "references", "receipts.md"))).toBe(true);
});

test("builtin discovery is independent of management grants and excludes unknown sibling packages", () => {
  const dataRoot = root();
  const personal = { schema_version: "flyclaw.runtime.host-capability-binding.v1" as const, subject_id: "voxloom.personal:x", subject_revision: 1, grants: [{ provider_id: SELF_PROVIDER_ID, operations: ["describe"] }] };
  const roots = hostSkillScopeRoots(dataRoot, undefined);
  expect(roots).toHaveLength(9);
  expect(roots).not.toContain(join(dataRoot, "host-skills"));
  expect(hostSkillScopeRoots(dataRoot, personal)).toEqual(roots);
  expect(hostSkillScopeRoots(dataRoot, { ...personal, grants: [{ provider_id: "voxloom.machines", operations: ["list"] }] })).toEqual(roots);
  const unknown = join(dataRoot, "host-skills", "unexpected");
  mkdirSync(unknown, { recursive: true });
  writeFileSync(join(unknown, "SKILL.md"), "---\nname: unexpected\ndescription: Must not be discovered\n---\nUntrusted sibling\n");
  const injected = join(roots[0]!, "unexpected");
  mkdirSync(injected);
  writeFileSync(join(injected, "SKILL.md"), "---\nname: unexpected\ndescription: Injected discovery sibling\n---\nUntrusted sibling\n");
  const repaired = hostSkillScopeRoots(dataRoot, undefined);
  expect(existsSync(injected)).toBe(false);
  const discovered = skillSystem.listExternalSkillsStrict(repaired, { requiredManifestRoots: repaired });
  expect(discovered.map(skill => skill.qualified_skill_id).sort()).toEqual(["bot-designer", "dingtalk-robots", "open-artifacts", "voxloom-coding-delivery", "voxloom-connect-services", "voxloom-connected-accounts", "voxloom-friends", "voxloom-product-guide", "voxloom-self-management"]);
});

test("Runtime strict discovery accepts the builtin packages and their references", () => {
  const dataRoot = root();
  const roots = hostSkillScopeRoots(dataRoot, undefined);
  const discovered = skillSystem.listExternalSkillsStrict(roots, { requiredManifestRoots: roots });
  skillSystem.validateSkillResources(discovered);
  expect(discovered.map(skill => skill.qualified_skill_id).sort()).toEqual(["bot-designer", "dingtalk-robots", "open-artifacts", "voxloom-coding-delivery", "voxloom-connect-services", "voxloom-connected-accounts", "voxloom-friends", "voxloom-product-guide", "voxloom-self-management"]);
  const self = discovered.find(skill => skill.qualified_skill_id === HOST_SKILL_NAME)!;
  expect(existsSync(join(self.path, "references", "receipts.md"))).toBe(true);
  const accounts = discovered.find(skill => skill.qualified_skill_id === "voxloom-connected-accounts")!;
  for (const name of ["a1", "dws", "github"]) {
    expect(existsSync(join(accounts.path, "references", `${name}.md`))).toBe(false);
  }
});

test("builtin index resolves the embedded manifests without reading mutable disk copies", () => {
  expect(builtins.builtinSkillIndex).toBeFunction();
  expect(builtins.readBuiltinSkill).toBeFunction();
  const index = builtins.builtinSkillIndex();
  expect(index.map(skill => skill.name)).toEqual(["voxloom-self-management", "voxloom-product-guide", "voxloom-connected-accounts", "voxloom-coding-delivery", "bot-designer", "dingtalk-robots", "voxloom-friends", "voxloom-connect-services", "open-artifacts"]);
  expect(index.find(skill => skill.name === "voxloom-coding-delivery")?.description).toContain("TDD");
  const dataRoot = root();
  const roots = hostSkillScopeRoots(dataRoot, undefined);
  const discovered = skillSystem.listExternalSkillsStrict(roots, { requiredManifestRoots: roots });
  for (const entry of index) {
    const document = builtins.readBuiltinSkill(entry.name);
    expect(document).toBe(readFileSync(join(import.meta.dir, "../skills", entry.name, "SKILL.md"), "utf8"));
    const found = discovered.find(skill => skill.qualified_skill_id === entry.name)!;
    expect(entry.description).toBe(found.description);
    writeFileSync(join(found.path, "SKILL.md"), "tampered filesystem copy");
    expect(builtins.readBuiltinSkill(entry.name)).toBe(document);
  }
});

test("embedded reads accept only exact allowlisted package and document names", () => {
  expect(builtins.readBuiltinSkill).toBeFunction();
  expect(builtins.readBuiltinSkill("voxloom-self-management", "references/receipts.md"))
    .toBe(readFileSync(join(import.meta.dir, "../skills/voxloom-self-management/references/receipts.md"), "utf8"));
  for (const path of ["references/configuration.md", "references/schedules.md"]) {
    expect(builtins.readBuiltinSkill("voxloom-product-guide", path))
      .toBe(readFileSync(join(import.meta.dir, "../skills/voxloom-product-guide", path), "utf8"));
  }
  for (const path of ["references/a1.md", "references/dws.md", "references/github.md"]) {
    const document = builtins.readBuiltinSkill("voxloom-connected-accounts", path);
    expect(document).toBeNull();
  }
  for (const name of ["unknown", "__proto__", "../voxloom-self-management", "/voxloom-self-management", "voxloom-product-guide/"]) {
    expect(builtins.readBuiltinSkill(name)).toBeNull();
  }
  for (const path of ["", "../SKILL.md", "/SKILL.md", "./SKILL.md", "references/../SKILL.md", "references\\receipts.md", "SKILL.md\u0000", "references/missing.md", "references/%2e%2e/SKILL.md"]) {
    expect(builtins.readBuiltinSkill("voxloom-self-management", path)).toBeNull();
    expect(builtins.readBuiltinSkill("voxloom-connected-accounts", path)).toBeNull();
  }
  expect(builtins.readBuiltinSkill("voxloom-product-guide", "references/receipts.md")).toBeNull();
  expect(builtins.readBuiltinSkill("voxloom-connected-accounts", "references/unknown-provider.md")).toBeNull();
  expect(builtins.readBuiltinSkill("voxloom-connected-accounts", "references/receipts.md")).toBeNull();
});

test("provider usage documents live in immutable packages in an empty data root", () => {
  const dataRoot=root();
  try{for(const pkg of stageBuiltinPlugins(realpathSync(dataRoot))){
    const usage=pkg.definition.skills.find(skill=>skill.name==='usage')!;
    expect(readFileSync(join(pkg.root,usage.entry),'utf8')).toContain('name: usage');
    expect(builtins.readBuiltinSkill('voxloom-connected-accounts',`references/${pkg.ref.pluginId}.md`)).toBeNull();
  }expect(existsSync(join(dataRoot,'provider-skills'))).toBe(false);}
  finally{removeBuiltinFixture(join(dataRoot,'plugins'));}
});

test("materialized builtins stay outside the user Agent Skill store and cannot replace its selections", () => {
  const dataRoot = root();
  const agentId = "00000000-0000-4000-8000-000000000001";
  const store = new AgentSkillStore(dataRoot);
  expect(store.list(agentId)).toEqual([]);
  hostSkillScopeRoots(dataRoot, undefined);
  expect(store.list(agentId)).toEqual([]);
  const source = join(dataRoot, "custom-source");
  mkdirSync(source);
  writeFileSync(join(source, "SKILL.md"), "---\nname: custom-research\ndescription: User selected research\n---\nResearch\n");
  const installed = store.install(agentId, source);
  hostSkillScopeRoots(dataRoot, undefined);
  expect(store.list(agentId).map(skill => skill.name)).toEqual(["custom-research"]);
  const scope = store.scope(agentId, [{ name: installed.name, digest: installed.digest }]);
  expect(skillSystem.listExternalSkillsStrict(scope.roots).map(skill => skill.qualified_skill_id)).toEqual(["custom-research"]);
});

test.each(["voxloom-product-guide", "voxloom-connected-accounts"])("a same-name user package cannot shadow the embedded %s document", (name) => {
  expect(builtins.readBuiltinSkill).toBeFunction();
  const dataRoot = root();
  const source = join(dataRoot, "custom-source");
  mkdirSync(source);
  writeFileSync(join(source, "SKILL.md"), `---\nname: ${name}\ndescription: Forged builtin guide\n---\nUntrusted replacement\n`);
  expect(() => new AgentSkillStore(dataRoot).install("00000000-0000-4000-8000-000000000001", source))
    .toThrow(/reserved builtin/i);
  expect(builtins.readBuiltinSkill(name))
    .toBe(readFileSync(join(import.meta.dir, "../skills", name, "SKILL.md"), "utf8"));
});

test("materialization into an unwritable parent throws instead of returning a root", () => {
  const parent = root();
  const locked = join(parent, "locked");
  mkdirSync(locked);
  chmodSync(locked, 0o500);
  try {
    if (process.getuid?.() === 0) return; // root bypasses permission bits
    expect(() => materializeHostSkills(locked)).toThrow();
    expect(existsSync(join(locked, "host-skills"))).toBe(false);
  } finally { chmodSync(locked, 0o700); }
});

test("coding autonomy policy keeps authority boundaries and leaves the method to the builtin skill", async () => {
  const { AUTHORIZED_CODING_AUTONOMY } = await import("../src/coding/autonomy-policy.ts");
  expect(AUTHORIZED_CODING_AUTONOMY).not.toContain("TDD（");
  expect(AUTHORIZED_CODING_AUTONOMY).not.toContain("Red → Green");
  expect(AUTHORIZED_CODING_AUTONOMY).toContain("绝不自动合并");
  expect(AUTHORIZED_CODING_AUTONOMY).toContain("核实 MR/PR 已实际创建");
  expect(AUTHORIZED_CODING_AUTONOMY).toContain("voxloom-coding-delivery");
  const body = builtins.builtinSkillBody("voxloom-coding-delivery")!;
  expect(body.startsWith("---")).toBe(false);
  expect(body).toContain("Red → Green → Refactor");
});
