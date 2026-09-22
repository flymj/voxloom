import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch: string[] = [];

function temporaryDirectory(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(path);
  return path;
}

async function subprocessCli(dataDir: string, args: string[]): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  const process = Bun.spawn(
    ["bun", "src/main.ts", "--data-dir", dataDir, ...args, "--json"],
    { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" },
  );
  const [code, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

afterEach(() => {
  for (const path of scratch.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

describe("skill CLI", () => {
  // Several cold CLI processes share this test's wall-clock budget.
  test("install, list and remove round-trip a skill through a registered root", async () => {
    const dataDir = temporaryDirectory("voxloom-skill-cli-");
    const source = join(dataDir, "source", "demo-skill");
    mkdirSync(join(source, "references"), { recursive: true });
    writeFileSync(
      join(source, "SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo skill\n---\n\n# Demo\n",
    );
    writeFileSync(join(source, "references", "notes.md"), "notes\n");
    const root = join(dataDir, "operator-skills");
    mkdirSync(root);

    const installed = await subprocessCli(dataDir, [
      "skill",
      "install",
      source,
      "--root",
      root,
    ]);
    expect(installed.code).toBe(0);
    const payload = JSON.parse(installed.stdout) as {
      installed: { name: string; root: string; path: string };
      root_registered: boolean;
    };
    expect(payload.installed).toEqual({
      name: "demo-skill",
      root,
      path: join(root, "demo-skill"),
    });
    expect(payload.root_registered).toBe(true);
    expect(existsSync(join(root, "demo-skill", "references", "notes.md"))).toBe(true);

    const listed = await subprocessCli(dataDir, ["skill", "list"]);
    expect(listed.code).toBe(0);
    const list = JSON.parse(listed.stdout) as {
      skills: { name: string; root: string }[];
      skill_count: number;
      missing_roots: string[];
    };
    expect(list.missing_roots).toEqual([]);
    const demo = list.skills.find((skill) => skill.name === "demo-skill");
    expect(demo).toEqual(
      expect.objectContaining({ name: "demo-skill" }),
    );
    expect(demo?.root).toContain("operator-skills");

    const duplicate = await subprocessCli(dataDir, [
      "skill",
      "install",
      source,
      "--root",
      root,
    ]);
    expect(duplicate.code).toBe(2);
    expect(duplicate.stderr).toContain("--force");

    const replaced = await subprocessCli(dataDir, [
      "skill",
      "install",
      source,
      "--root",
      root,
      "--force",
    ]);
    expect(replaced.code).toBe(0);
    const replacedPayload = JSON.parse(replaced.stdout) as {
      root_registered: boolean;
    };
    expect(replacedPayload.root_registered).toBe(false);

    const removed = await subprocessCli(dataDir, [
      "skill",
      "remove",
      "demo-skill",
      "--root",
      root,
    ]);
    expect(removed.code).toBe(0);
    expect(existsSync(join(root, "demo-skill"))).toBe(false);

    const missing = await subprocessCli(dataDir, ["skill", "remove", "demo-skill"]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("not found");

    rmSync(root, { recursive: true, force: true });
    const afterRootGone = await subprocessCli(dataDir, ["skill", "list"]);
    expect(afterRootGone.code).toBe(0);
    const goneList = JSON.parse(afterRootGone.stdout) as {
      skills: { name: string }[];
      missing_roots: string[];
    };
    expect(goneList.skills.some((skill) => skill.name === "demo-skill")).toBe(false);
    expect(goneList.missing_roots).toHaveLength(1);
    expect(goneList.missing_roots[0]?.endsWith("operator-skills")).toBe(true);
  }, 30_000);

  test("install rejects a source without SKILL.md", async () => {
    const dataDir = temporaryDirectory("voxloom-skill-cli-invalid-");
    const source = join(dataDir, "source", "not-a-skill");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "README.md"), "no skill here\n");
    const root = join(dataDir, "operator-skills");
    mkdirSync(root);

    const result = await subprocessCli(dataDir, [
      "skill",
      "install",
      source,
      "--root",
      root,
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("SKILL.md");
  });

  test("install --force only replaces installed skills and never deletes its own source", async () => {
    const dataDir = temporaryDirectory("voxloom-skill-force-");
    const source = join(dataDir, "source", "demo-skill");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "SKILL.md"), "---\nname: demo-skill\ndescription: Demo\n---\n");
    const root = join(dataDir, "operator-skills");
    mkdirSync(root);
    const plain = join(root, "reports");
    mkdirSync(plain);
    writeFileSync(join(plain, "keep.txt"), "keep\n");

    const blocked = await subprocessCli(dataDir, [
      "skill", "install", source, "--root", root, "--name", "reports", "--force",
    ]);
    expect(blocked.code).toBe(2);
    expect(blocked.stderr).toContain("not an installed skill");
    expect(existsSync(join(plain, "keep.txt"))).toBe(true);

    const installed = await subprocessCli(dataDir, ["skill", "install", source, "--root", root]);
    expect(installed.code).toBe(0);
    const selfCopy = await subprocessCli(dataDir, [
      "skill", "install", join(root, "demo-skill"), "--root", root, "--force",
    ]);
    expect(selfCopy.code).toBe(2);
    expect(selfCopy.stderr).toContain("refusing to delete the source");
    expect(existsSync(join(root, "demo-skill", "SKILL.md"))).toBe(true);
  });
});
