import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commonAgentAwareness } from "../src/runtime/agent-awareness.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { assertAgentSkillSourcePath } from "../src/skills/agent-skill-source-path.ts";
import { agentHomePath } from "../src/workspaces/agent-workspaces.ts";
import {
  GROUP_SKILL_INSTALL_RULE, handPlacedSkillNote, hostSkillsInfoInstructions, skillInstallRoutes, skillInstallRuleLines, skillScopeRule,
  skillSelfManagementDocBlock, skillSourceRule, SKILL_DOC_BEGIN, SKILL_DOC_END, UNLOADED_SKILL_FOLDERS,
} from "../src/skills/skill-install-rule.ts";
import { readBuiltinSkill } from "../src/skills/host-skills.ts";

const binding = { schema_version: "flyclaw.runtime.host-skill-binding.v1" as const, subject_id: "a", subject_revision: 1, allowed_operations: ["info", "list", "install", "enable"] as Array<"info" | "list" | "install" | "enable"> };

test("the scope rule names every unloaded folder and says hand-placed skills are never loaded", () => {
  const text = skillScopeRule();
  for (const folder of ["~/.claude/skills", "~/.agents/skills", "~/.aerie/skills", ".claude/skills", ".agents/skills"]) expect(text).toContain(folder);
  expect(UNLOADED_SKILL_FOLDERS).toHaveLength(5);
  expect(text).toContain("永远不会被加载");
});

test("the routes name the per-Agent and the account-wide way, with owner approval for the latter", () => {
  const text = skillInstallRoutes();
  for (const part of ["host_skills.install", "enable: true", "install_library_skill", "attach_agent_skills", "所有者批准", "下一条消息"]) expect(text).toContain(part);
});

test("sources are rendered per execution path from one module, and the paths do not claim each other's folders", () => {
  const upload = skillSourceRule("workspace_upload");
  const local = skillSourceRule("host_local");
  expect(upload).toContain("工作目录里的一个文件夹");
  expect(upload).toContain("相对路径");
  expect(local).toContain("绝对路径");
  expect(local).toContain("相对路径不是文件夹");
  expect(local).not.toContain("工作目录里的一个文件夹");
  const either = skillSourceRule("either");
  expect(either).toContain("独立执行器");
  expect(either).toContain("宿主进程内");
});

test("run awareness renders the one rule: the executor path states the upload, the host path states absolute folders", () => {
  const forwarded = commonAgentAwareness({ hostSkillBinding: binding, skillSources: "git" });
  for (const line of skillInstallRuleLines("workspace_upload")) expect(forwarded).toContain(line);
  const direct = commonAgentAwareness({ hostSkillBinding: binding, skillSources: "local_and_git" });
  for (const line of skillInstallRuleLines("host_local")) expect(direct).toContain(line);
  expect(direct).not.toContain("工作目录里的一个文件夹");
  // Said once: the scope sentence is not repeated by a second hand-written variant.
  expect(forwarded.split("永远不会被加载").length - 1).toBe(1);
});

test("a run without host_skills still learns that hand-placed skills are never loaded", () => {
  const text = commonAgentAwareness({});
  expect(text).toContain(skillScopeRule());
  expect(text).toContain("本轮没有技能安装入口");
  expect(text).not.toContain("工作目录里的一个文件夹");
});

test("chat and external modes carry no install text (no shell, no tools)", () => {
  expect(commonAgentAwareness({ mode: "chat" })).not.toContain("技能加载范围");
  expect(commonAgentAwareness({ mode: "external" })).not.toContain("技能加载范围");
});

test("host_skills.info instructions come from the module and no longer promise a relative folder everywhere", () => {
  const info = hostSkillsInfoInstructions().join("\n");
  for (const line of skillInstallRuleLines("either")) expect(info).toContain(line);
  expect(info).not.toContain("folder in your current working directory");
});

test("the embedded self-management skill carries exactly the generated block and none of the old contradictions", () => {
  const skill = readBuiltinSkill("voxloom-self-management")!;
  const begin = skill.indexOf(SKILL_DOC_BEGIN);
  const end = skill.indexOf(SKILL_DOC_END);
  expect(begin).toBeGreaterThan(-1);
  expect(skill.slice(begin, end + SKILL_DOC_END.length)).toBe(skillSelfManagementDocBlock());
  expect(skill).not.toContain("本地绝对路径或 Git 来源");
  expect(skill).not.toContain("先在你的工作目录里 clone");
});

test("the hand-placed note points at host_skills.install", () => {
  const note = handPlacedSkillNote("~/.claude/skills");
  expect(note).toContain("永远不会被加载");
  expect(note).toContain("host_skills.install");
});

test("assertAgentSkillSourcePath allows only the Agent's own home, skill-sources and the account projects", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "skill-source-path-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "skill-source-outside-")));
  try {
    const paths = resolvePaths(root);
    const agent = "11111111-1111-4111-8111-111111111111";
    const other = "22222222-2222-4222-8222-222222222222";
    const own = join(agentHomePath(paths, agent), "mine");
    const sources = join(root, "agents", agent, "skill-sources", "s");
    const projects = join(root, "projects", "github.com", "o", "r");
    const theirs = join(agentHomePath(paths, other), "theirs");
    for (const dir of [own, sources, projects, theirs]) mkdirSync(dir, { recursive: true });
    for (const dir of [own, sources, projects]) expect(assertAgentSkillSourcePath(paths, agent, realpathSync(dir))).toBe(realpathSync(dir));
    for (const dir of [theirs, root, join(root, "agents")]) expect(() => assertAgentSkillSourcePath(paths, agent, realpathSync(dir))).toThrow("private service state");
    expect(() => assertAgentSkillSourcePath(paths, agent, outside)).toThrow("own home");
    // A link inside the home to a folder outside resolves (realpath) to the outside folder and is refused.
    writeFileSync(join(outside, "SKILL.md"), "x");
    symlinkSync(outside, join(agentHomePath(paths, agent), "link"));
    expect(() => assertAgentSkillSourcePath(paths, agent, realpathSync(join(agentHomePath(paths, agent), "link")))).toThrow("own home");
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});
