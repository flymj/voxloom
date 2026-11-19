import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { extractSkillArchive, SkillArchiveError } from "../src/skills/skill-archive.ts";
import { buildTarGz, buildZip, SKILL_MD, type ZipEntry } from "./helpers/archive-builders.ts";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
function tmp(): string {
  const r = mkdtempSync(join(realpathSync(tmpdir()), "vox-archive-"));
  roots.push(r);
  return r;
}
function zipFile(entries: ZipEntry[], opts?: { zip64?: boolean }, name = "a.zip"): string {
  const file = join(tmp(), name);
  writeFileSync(file, buildZip(entries, opts));
  return file;
}
function refused(file: string, pattern: RegExp): void {
  const out = join(tmp(), "out");
  let error: unknown;
  try { extractSkillArchive(file, out); } catch (e) { error = e; }
  expect(error).toBeInstanceOf(SkillArchiveError);
  expect((error as Error).message).toMatch(pattern);
}
const ok: ZipEntry = { name: "SKILL.md", data: SKILL_MD() };

describe("zip extraction", () => {
  test("normal zip with root SKILL.md and nested file", () => {
    const out = join(tmp(), "out");
    const file = zipFile([ok, { name: "refs/", data: "" }, { name: "refs/n.md", data: "notes", method: 0 }, { name: "run.sh", data: "#!/bin/sh", attrs: 0o100755 }]);
    expect(extractSkillArchive(file, out)).toBe(out);
    expect(readFileSync(join(out, "refs", "n.md"), "utf8")).toBe("notes");
    expect(statSync(join(out, "run.sh")).mode & 0o111).not.toBe(0);
    expect(statSync(join(out, "SKILL.md")).mode & 0o111).toBe(0);
  });
  test("single top-level directory is stripped and __MACOSX ignored", () => {
    const out = join(tmp(), "out");
    extractSkillArchive(zipFile([{ name: "demo/SKILL.md", data: SKILL_MD() }, { name: "demo/a.txt", data: "a" }, { name: "__MACOSX/demo/._a", data: "x" }]), out);
    expect(existsSync(join(out, "SKILL.md"))).toBe(true);
    expect(existsSync(join(out, "a.txt"))).toBe(true);
    expect(existsSync(join(out, "__MACOSX"))).toBe(false);
  });
  test("bare SKILL.md", () => {
    const dir = tmp();
    const file = join(dir, "SKILL.md");
    writeFileSync(file, SKILL_MD());
    const out = join(tmp(), "out");
    extractSkillArchive(file, out);
    expect(readFileSync(join(out, "SKILL.md"), "utf8")).toBe(SKILL_MD());
  });
  test("refuses encrypted entries", () => refused(zipFile([{ ...ok, flags: 1 }]), /Encrypted/));
  test("refuses unsupported compression method", () => {
    const buf = buildZip([ok]);
    // patch central + local method to 12 (bzip2)
    buf.writeUInt16LE(12, 8);
    const cd = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    buf.writeUInt16LE(12, cd + 10);
    const file = join(tmp(), "m.zip");
    writeFileSync(file, buf);
    refused(file, /compression method/);
  });
  test("refuses zip64", () => refused(zipFile([ok], { zip64: true }), /Zip64/));
  test("refuses symlink entries", () => refused(zipFile([ok, { name: "l", data: "/etc/passwd", attrs: 0o120777 }]), /symbolic link/));
  test("refuses absolute paths", () => refused(zipFile([ok, { name: "/etc/x", data: "x" }]), /absolute/));
  test("refuses .. segments", () => refused(zipFile([ok, { name: "a/../../x", data: "x" }]), /not allowed/));
  test("refuses backslashes", () => refused(zipFile([ok, { name: "a\\b", data: "x" }]), /backslash/));
  test("refuses duplicate paths", () => refused(zipFile([ok, { name: "x", data: "1" }, { name: "x", data: "2" }]), /duplicate/));
  test("refuses more than 1024 entries", () => {
    const entries: ZipEntry[] = [ok];
    for (let i = 0; i < 1100; i += 1) entries.push({ name: `f${i}`, data: "x", method: 0 });
    refused(zipFile(entries), /more than 1024/);
  });
  test("refuses entries over 64 MiB", () => refused(zipFile([ok, { name: "big", data: Buffer.alloc(64 * 1024 * 1024 + 1, 1) }]), /too large/));
  test("refuses total over 512 MiB", () => {
    const entries: ZipEntry[] = [ok];
    for (let i = 0; i < 9; i += 1) entries.push({ name: `b${i}`, data: Buffer.alloc(60 * 1024 * 1024, i + 1), method: 0 });
    refused(zipFile(entries), /too large/);
  }, 30_000);
  test("refuses high compression ratio", () => refused(zipFile([ok, { name: "z", data: Buffer.alloc(2 * 1024 * 1024) }]), /ratio/));
  test("refuses depth over 32", () => refused(zipFile([ok, { name: `${Array(33).fill("d").join("/")}/f`, data: "x" }]), /deeper/));
  test("refuses declared size lies", () => refused(zipFile([{ ...ok, lieSize: 3 }]), /size|inflated/));
  test("refuses layout without SKILL.md", () => refused(zipFile([{ name: "a/x", data: "x" }]), /SKILL\.md/));
  test("refuses two top-level directories", () => refused(zipFile([{ name: "a/SKILL.md", data: SKILL_MD() }, { name: "b/x", data: "x" }]), /exactly one/));
  test("refuses non-zip content and unknown extension", () => {
    const f = join(tmp(), "x.zip");
    writeFileSync(f, "nope");
    refused(f, /Not a zip/);
    const g = join(tmp(), "x.rar");
    writeFileSync(g, "nope");
    refused(g, /must be/);
  });
});

describe("tar.gz extraction", () => {
  function tgz(entries: Parameters<typeof buildTarGz>[0], name = "a.tar.gz"): string {
    const f = join(tmp(), name);
    writeFileSync(f, buildTarGz(entries));
    return f;
  }
  test("normal tgz with ./ prefix and top-level dir", () => {
    const out = join(tmp(), "out");
    extractSkillArchive(tgz([{ name: "./", type: "5" }, { name: "./demo/", type: "5" }, { name: "./demo/SKILL.md", data: SKILL_MD() }, { name: "./demo/x.sh", data: "#!", mode: 0o755 }], "a.tgz"), out);
    expect(readFileSync(join(out, "SKILL.md"), "utf8")).toBe(SKILL_MD());
    expect(statSync(join(out, "x.sh")).mode & 0o111).not.toBe(0);
  });
  test("refuses symlink and hard link", () => {
    refused(tgz([{ name: "SKILL.md", data: SKILL_MD() }, { name: "l", type: "2", link: "/etc/passwd" }]), /symbolic/);
    refused(tgz([{ name: "SKILL.md", data: SKILL_MD() }, { name: "h", type: "1", link: "SKILL.md" }]), /hard link/);
  });
  test("refuses device files", () => refused(tgz([{ name: "SKILL.md", data: SKILL_MD() }, { name: "d", type: "3" }]), /special/));
  test("refuses absolute, .. and duplicates", () => {
    refused(tgz([{ name: "SKILL.md", data: SKILL_MD() }, { name: "/abs", data: "x" }]), /absolute/);
    refused(tgz([{ name: "SKILL.md", data: SKILL_MD() }, { name: "a/../b", data: "x" }]), /not allowed/);
    refused(tgz([{ name: "SKILL.md", data: SKILL_MD() }, { name: "d", data: "1" }, { name: "d", data: "2" }]), /duplicate/);
  });
  test("refuses oversize entry, too many entries, high ratio", () => {
    refused(tgz([{ name: "SKILL.md", data: SKILL_MD() }, { name: "big", data: randomBytes(64 * 1024 * 1024 + 1) }]), /too large/);
    const many = [{ name: "SKILL.md", data: SKILL_MD() }];
    for (let i = 0; i < 1100; i += 1) many.push({ name: `f${i}`, data: "x" });
    refused(tgz(many), /more than 1024/);
    refused(tgz([{ name: "SKILL.md", data: SKILL_MD() }, { name: "z", data: Buffer.alloc(4 * 1024 * 1024) }]), /ratio/);
  });
  test("refuses corrupt checksum and non-gzip", () => {
    const raw = buildTarGz([{ name: "SKILL.md", data: SKILL_MD() }]);
    const f = join(tmp(), "c.tgz");
    writeFileSync(f, raw.subarray(0, 10));
    refused(f, /gzip|expands/);
    const g = join(tmp(), "n.tgz");
    writeFileSync(g, "plain");
    refused(g, /Not a gzip/);
  });
});
