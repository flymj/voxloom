import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORKSPACE_SEED_MAX_BYTES, isSafeWorkspaceSeedPath, seedWorkspaceFiles } from "../src/executor/workspace-seed.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const root = () => { const path = realpathSync(mkdtempSync(join(tmpdir(), "workspace-seed-"))); roots.push(path); return path; };

test("copies the spec files a creating run produced, preserving the relative path", () => {
  const dir = root(), source = join(dir, "source"), target = join(dir, "target");
  mkdirSync(join(source, "sail_sync"), { recursive: true }); mkdirSync(target, { recursive: true });
  writeFileSync(join(source, "sail_sync", "SPEC.md"), "# spec\n");
  writeFileSync(join(source, "SPEC.md"), "# root spec\n");
  expect(seedWorkspaceFiles({ sourceDir: source, targetDir: target, files: ["sail_sync/SPEC.md", "SPEC.md"] })).toEqual(["sail_sync/SPEC.md", "SPEC.md"]);
  expect(readFileSync(join(target, "sail_sync", "SPEC.md"), "utf8")).toBe("# spec\n");
  expect(readFileSync(join(target, "SPEC.md"), "utf8")).toBe("# root spec\n");
});

test("missing and unsafe files are skipped and an existing target file is never replaced", () => {
  const dir = root(), source = join(dir, "source"), target = join(dir, "target");
  mkdirSync(join(source, "sail_sync"), { recursive: true }); mkdirSync(join(target, "sail_sync"), { recursive: true });
  writeFileSync(join(source, "sail_sync", "SPEC.md"), "new");
  writeFileSync(join(target, "sail_sync", "SPEC.md"), "edited by the operator");
  const copied = seedWorkspaceFiles({ sourceDir: source, targetDir: target, files: ["missing.md", "../escape.md", "/etc/passwd", "sail_sync/SPEC.md"] });
  expect(copied).toEqual([]);
  expect(readFileSync(join(target, "sail_sync", "SPEC.md"), "utf8")).toBe("edited by the operator");
});

test("a symlinked or oversized source is not followed", () => {
  const dir = root(), source = join(dir, "source"), target = join(dir, "target"), outside = join(dir, "outside.md");
  mkdirSync(source, { recursive: true }); mkdirSync(target, { recursive: true });
  writeFileSync(outside, "secret");
  symlinkSync(outside, join(source, "SPEC.md"));
  writeFileSync(join(source, "big.md"), "x".repeat(WORKSPACE_SEED_MAX_BYTES + 1));
  expect(seedWorkspaceFiles({ sourceDir: source, targetDir: target, files: ["SPEC.md", "big.md"] })).toEqual([]);
  expect(existsSync(join(target, "SPEC.md"))).toBe(false);
});

test("a symlinked destination directory never redirects a write outside the workspace", () => {
  const dir = root(), source = join(dir, "source"), target = join(dir, "target"), outside = join(dir, "outside");
  mkdirSync(join(source, "sail_sync"), { recursive: true }); mkdirSync(target, { recursive: true }); mkdirSync(outside, { recursive: true });
  writeFileSync(join(source, "sail_sync", "SPEC.md"), "# spec\n");
  symlinkSync(outside, join(target, "sail_sync"));
  expect(seedWorkspaceFiles({ sourceDir: source, targetDir: target, files: ["sail_sync/SPEC.md"] })).toEqual([]);
  expect(existsSync(join(outside, "SPEC.md"))).toBe(false);
});

test("relative seed paths stay inside the workspace", () => {
  for (const path of ["SPEC.md", "sail_sync/SPEC.md", "a/b/c.md"]) expect(isSafeWorkspaceSeedPath(path)).toBe(true);
  for (const path of ["", "/abs.md", "../up.md", "a/../b.md", "a//b.md", "a\\b.md", "a/./b.md", ".hidden/../x"]) expect(isSafeWorkspaceSeedPath(path)).toBe(false);
});
