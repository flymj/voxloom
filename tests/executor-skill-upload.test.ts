// host_skills.install from the run's workspace on an executor: the folder is read here and sent as a bounded package.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRemoteSkillSource, packWorkspaceSkill, SKILL_UPLOAD_MAX_FILES } from "../src/executor/skill-upload.ts";
import { workspaceSkillArgs } from "../src/executor/executor-main.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
function workspace(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-skill-upload-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, "ws");
  mkdirSync(join(ws, "skills", "hello", ".git"), { recursive: true });
  writeFileSync(join(ws, "skills", "hello", "SKILL.md"), "---\nname: hello\ndescription: Hi\n---\n");
  writeFileSync(join(ws, "skills", "hello", ".git", "HEAD"), "ref\n");
  mkdirSync(join(root, "outside"));
  writeFileSync(join(root, "outside", "SKILL.md"), "---\nname: outside\ndescription: no\n---\n");
  return ws;
}
const code = (fn: () => unknown): string | undefined => { try { fn(); return undefined; } catch (error) { return (error as { code?: string }).code; } };

test("remote sources pass through; anything else is a workspace path", () => {
  for (const remote of ["https://github.com/a/b", "http://h/x.zip", "ssh://git@h/a/b.git", "git@github.com:a/b.git"]) expect(isRemoteSkillSource(remote)).toBe(true);
  for (const local of ["skills/hello", "./skills/hello", "/abs/path", "hello"]) expect(isRemoteSkillSource(local)).toBe(false);
  const args = { source: "https://github.com/a/b", subdirectory: "x", enable: true };
  expect(workspaceSkillArgs("/nowhere", "install", args)).toBe(args);
  expect(workspaceSkillArgs("/nowhere", "enable", { names: [], expected_revision: 1 })).toEqual({ names: [], expected_revision: 1 });
});

test("a folder, a SKILL.md file, or source + subdirectory become one package; .git is skipped", () => {
  const ws = workspace();
  const byDir = packWorkspaceSkill(ws, "skills/hello");
  expect(byDir.files.map(file => file.path)).toEqual(["SKILL.md"]);
  expect(byDir.path).toBe("skills/hello");
  expect(packWorkspaceSkill(ws, "skills/hello/SKILL.md")).toEqual(byDir);
  expect(packWorkspaceSkill(ws, "skills", "hello")).toEqual(byDir);
  expect(packWorkspaceSkill(ws, join(ws, "skills", "hello"))).toEqual(byDir);
  const forwarded = workspaceSkillArgs(ws, "install", { source: "skills/hello", enable: true, force: true });
  expect(forwarded).toEqual({ enable: true, force: true, package: byDir });
  expect(JSON.stringify(forwarded)).not.toContain(ws);
});

test("paths outside the workspace, links, missing SKILL.md and oversize folders are refused with fixed codes", () => {
  const ws = workspace();
  expect(code(() => packWorkspaceSkill(ws, "../outside"))).toBe("self_skill_path_not_found");
  expect(code(() => packWorkspaceSkill(ws, join(ws, "..", "outside")))).toBe("self_skill_path_not_found");
  expect(code(() => packWorkspaceSkill(ws, "skills/missing"))).toBe("self_skill_path_not_found");
  symlinkSync(join(ws, "..", "outside"), join(ws, "escape"));
  expect(code(() => packWorkspaceSkill(ws, "escape"))).toBe("self_skill_path_not_found");
  mkdirSync(join(ws, "linked"));
  writeFileSync(join(ws, "linked", "SKILL.md"), "---\nname: linked\ndescription: x\n---\n");
  symlinkSync("/etc/hostname", join(ws, "linked", "peek"));
  expect(code(() => packWorkspaceSkill(ws, "linked"))).toBe("self_skill_invalid");
  mkdirSync(join(ws, "empty"));
  expect(code(() => packWorkspaceSkill(ws, "empty"))).toBe("self_skill_invalid");
  mkdirSync(join(ws, "big"));
  writeFileSync(join(ws, "big", "SKILL.md"), "---\nname: big\ndescription: x\n---\n");
  for (let i = 0; i < SKILL_UPLOAD_MAX_FILES; i += 1) writeFileSync(join(ws, "big", `f${i}.txt`), "x");
  expect(code(() => packWorkspaceSkill(ws, "big"))).toBe("self_skill_too_large");
  expect(code(() => workspaceSkillArgs(null, "install", { source: "skills/hello" }))).toBe("self_skill_path_not_found");
  expect(code(() => workspaceSkillArgs(ws, "install", { source: "skills/hello", ref: "main" }))).toBe("self_invalid_input");
});

test("a folder of skills (a Claude Code plugin or a marketplace checkout) is one package per skill, with the plugin's files bundled where used", async () => {
  const ws = workspace();
  const { packWorkspaceSkillCollection, isSingleWorkspaceSkill } = await import("../src/executor/skill-upload.ts");
  const plugin = join(ws, "market", "plugins", "hunter");
  mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
  mkdirSync(join(plugin, "scripts"), { recursive: true });
  mkdirSync(join(plugin, "skills", "hunter"), { recursive: true });
  mkdirSync(join(plugin, "skills", "plain"), { recursive: true });
  mkdirSync(join(ws, "market", "skills", "solo"), { recursive: true });
  writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), "{\"name\":\"hunter\"}");
  writeFileSync(join(plugin, "scripts", "decode.py"), "print(1)\n");
  writeFileSync(join(plugin, "skills", "hunter", "SKILL.md"), "---\nname: hunter\ndescription: x\n---\nRun ${CLAUDE_PLUGIN_ROOT}/scripts/decode.py or $CLAUDE_PLUGIN_ROOT/scripts/decode.py\n");
  writeFileSync(join(plugin, "skills", "plain", "SKILL.md"), "---\nname: plain\ndescription: x\n---\nNo plugin files.\n");
  writeFileSync(join(ws, "market", "skills", "solo", "SKILL.md"), "---\nname: solo\ndescription: x\n---\nAlone.\n");
  expect(isSingleWorkspaceSkill(ws, "market")).toBe(false);
  expect(isSingleWorkspaceSkill(ws, "skills/hello")).toBe(true);
  const all = packWorkspaceSkillCollection(ws, "market");
  expect(all.map(item => [item.name, item.pluginRootFiles])).toEqual([["hunter", 1], ["plain", 0], ["solo", 0]]);
  const hunter = all[0]!.package;
  expect(hunter.files.map(file => file.path)).toEqual(["SKILL.md", "plugin-root/scripts/decode.py"]);
  const text = Buffer.from(hunter.files[0]!.data, "base64").toString("utf8");
  expect(text).toContain("Run plugin-root/scripts/decode.py or plugin-root/scripts/decode.py");
  expect(text).not.toContain("CLAUDE_PLUGIN_ROOT");
  // A plugin folder alone works too; the plugin's skills/ and .claude-plugin/ are not copied into plugin-root/.
  expect(packWorkspaceSkillCollection(ws, "market/plugins/hunter").map(item => item.name)).toEqual(["hunter", "plain"]);
  mkdirSync(join(ws, "nothing"));
  expect(code(() => packWorkspaceSkillCollection(ws, "nothing"))).toBe("self_skill_invalid");
});

test("a collection is installed skill by skill and answered once; refused skills keep their code", async () => {
  const { installSkillCollection } = await import("../src/executor/executor-main.ts");
  const seen: number[] = [];
  const out = await installSkillCollection([{ args: { a: 1 }, name: "one", pluginRootFiles: 2 }, { args: { a: 2 }, name: "two" }], async (_args, index) => {
    seen.push(index);
    if (index === 1) throw Object.assign(new Error("x"), { code: "self_skill_exists" });
    return { installed: { name: "one" }, enabled: true, effective: "future_run" };
  });
  expect(seen).toEqual([0, 1]);
  expect(out).toMatchObject({ collection: true, installed: [{ name: "one", plugin_root_files: 2 }], refused: [{ name: "two", code: "self_skill_exists" }], enabled: true });
  await expect(installSkillCollection([{ args: {}, name: "x" }], async () => { throw Object.assign(new Error("x"), { code: "self_skill_invalid" }); })).rejects.toMatchObject({ code: "self_skill_invalid" });
});
