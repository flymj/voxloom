// Group chat G4: which files an Agent may name when it shares one into a room: its own working directories only, through links, plain non-empty files within the group's limit.
import { expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveShareSource } from "../src/groups/share-path.ts";
import { makeTempDir } from "./support/temp.ts";

function layout() {
  const root = makeTempDir("vox-share-");
  const home = join(root, "agent-homes", "a1"); const extra = join(root, "projects", "p"); const other = join(root, "agent-homes", "a2");
  for (const dir of [home, extra, other, join(home, "sub")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, "report.txt"), "report"); writeFileSync(join(home, "sub", "deep.txt"), "deep"); writeFileSync(join(extra, "plan.md"), "plan");
  writeFileSync(join(other, "theirs.txt"), "another Agent's file"); writeFileSync(join(root, "secret.txt"), "state"); writeFileSync(join(home, "empty.txt"), "");
  writeFileSync(join(home, "big.bin"), "x".repeat(2000));
  symlinkSync(join(root, "secret.txt"), join(home, "link-out.txt")); symlinkSync(join(home, "report.txt"), join(home, "link-in.txt")); symlinkSync(other, join(home, "dir-link"));
  return { root, home, extra, other, roots: [home, extra] };
}
const resolve = (l: ReturnType<typeof layout>, path: string, max = 1000) => resolveShareSource(l.roots, l.home, path, max);

test("a relative path is read from the default directory, an absolute one must be inside a working directory", () => {
  const l = layout();
  expect(resolve(l, "report.txt")).toMatchObject({ ok: true, size: 6 });
  expect(resolve(l, "sub/deep.txt")).toMatchObject({ ok: true, size: 4 });
  expect(resolve(l, join(l.extra, "plan.md"))).toMatchObject({ ok: true, size: 4 });
  expect(resolve(l, join(l.home, "report.txt"))).toMatchObject({ ok: true });
});

test("nothing outside the working directories: parent paths, other Agents' homes, state files, links that lead out", () => {
  const l = layout();
  for (const path of ["../secret.txt", "../../secret.txt", "../a2/theirs.txt", join(l.root, "secret.txt"), join(l.other, "theirs.txt"), "link-out.txt", "dir-link/theirs.txt", "/etc/passwd", "sub/../../a2/theirs.txt"]) {
    expect(resolve(l, path)).toEqual({ ok: false, reason: "denied" });
  }
  // A link that stays inside is fine; it resolves to the target.
  expect(resolve(l, "link-in.txt")).toMatchObject({ ok: true, path: join(l.home, "report.txt") });
});

test("only plain, non-empty files within the limit; absence inside a directory is not_found; odd names are denied", () => {
  const l = layout();
  expect(resolve(l, "sub")).toEqual({ ok: false, reason: "not_a_file" });
  expect(resolve(l, "empty.txt")).toEqual({ ok: false, reason: "empty" });
  expect(resolve(l, "big.bin", 1000)).toEqual({ ok: false, reason: "too_large" });
  expect(resolve(l, "big.bin", 2000)).toMatchObject({ ok: true, size: 2000 });
  expect(resolve(l, "missing.txt")).toEqual({ ok: false, reason: "not_found" });
  expect(resolve(l, "nope/missing.txt")).toEqual({ ok: false, reason: "not_found" });
  for (const path of ["", "a\u0000b", "x".repeat(5000)]) expect(resolve(l, path)).toEqual({ ok: false, reason: "denied" });
});
