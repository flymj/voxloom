import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { materializeUpload, planBatches } from "../src/knowledge/kb-create/packer.ts";
import { classifyFile, LIMITS, MiB, normalizeRelPath, spoolFilePath } from "../src/knowledge/kb-create/spool.ts";
import { crc32, readStoredMember, readZipDirectory, storedZipSize, writeStoredZip } from "../src/knowledge/kb-create/zip-writer.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "kb-pack-")); dirs.push(dir); return dir; };
const ok = () => ({ entries: 1, expanded: 1 }) as const;

test("stored ZIP round trip: unzip accepts it, CRCs and bytes match, output is deterministic", () => {
  const dir = tmp();
  const inputs: Array<[string, Buffer]> = [["a/b/中文 文档.md", Buffer.from("# 你好\n")], ["empty.md", Buffer.alloc(0)], ["big.pdf", Buffer.alloc(300_000, 7)], ["x y/z.html", Buffer.from("<p>1</p>")]];
  const files = inputs.map(([name, data], index) => { const path = join(dir, `in${index}`); writeFileSync(path, data); return { name, path }; });
  const first = writeStoredZip(join(dir, "one.zip"), files);
  const second = writeStoredZip(join(dir, "two.zip"), files);
  expect(first.sha256).toBe(second.sha256);
  expect(first.size).toBe(storedZipSize(inputs.map(([name, data]) => ({ name, size: data.length }))));
  expect(first.size).toBe(statSync(join(dir, "one.zip")).size);
  expect(first.sha256).toBe(createHash("sha256").update(readFileSync(join(dir, "one.zip"))).digest("hex"));
  const test = Bun.spawnSync(["unzip", "-t", join(dir, "one.zip")]);
  expect(test.exitCode).toBe(0);
  expect(new TextDecoder().decode(test.stdout)).toContain("No errors detected");
  // Python's ZIP reader honors UTF-8 names on both macOS and Linux; system
  // unzip may convert names through the locale, and GNU tar cannot read ZIPs.
  const listed = Bun.spawnSync(["python3", "-c", "import json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1]) as archive:\n print(json.dumps(archive.namelist()))", join(dir, "one.zip")]);
  expect(listed.exitCode).toBe(0);
  const listing = JSON.parse(new TextDecoder().decode(listed.stdout));
  expect(listing).toEqual(inputs.map(([name]) => name));
  for (const [name, data] of inputs) expect(readStoredMember(join(dir, "one.zip"), name).equals(data)).toBe(true);
  const directory = readZipDirectory(join(dir, "one.zip"));
  expect(directory.every(entry => entry.method === 0 && !entry.directory && !entry.encrypted)).toBe(true);
  expect(directory[0]!.crc).toBe(crc32(inputs[0]![1]));
  expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
});

test("an untrusted ZIP with a damaged directory is rejected, not trusted", () => {
  const dir = tmp();
  writeFileSync(join(dir, "bad.zip"), Buffer.from("not a zip at all, definitely not"));
  expect(() => readZipDirectory(join(dir, "bad.zip"))).toThrow("zip_invalid");
});

test("path normalization: traversal, absolute, control characters, hidden segments, backslashes, colons", () => {
  const good = (raw: string) => { const r = normalizeRelPath(raw); return r.ok ? r.path : r.reason; };
  expect(good("docs\\sub\\a.md")).toBe("docs/sub/a.md");
  expect(good("x/a:b.md")).toBe("x/a_b.md");
  for (const bad of ["/etc/passwd", "../a.md", "a/../b.md", "a//b.md", "a/", "", ".", "a/./b", "C:\\x\\y.md", "a\u0000b.md", "a\nb.md", "x".repeat(300) + ".md"]) expect(good(bad)).toBe("invalid_path");
  expect(good(".git/config")).toBe("hidden_path");
  expect(good("a/.hidden/b.md")).toBe("hidden_path");
  expect(normalizeRelPath(42).ok).toBe(false);
});

test("extension allowlist: documents, code, .txt/.markdown behind one constant, .zip passthrough", () => {
  for (const name of ["a.pdf", "a.MD", "a.docx", "a.xlsx", "a.html", "a.py", "a.ts", "n.txt", "n.markdown", "d/x.zip"]) expect(classifyFile(name)).toBeNull();
  for (const name of ["a.exe", "a", "a.png", "a.pptx"]) expect(classifyFile(name)).toBe("unsupported_format");
  expect(classifyFile(".env")).toBe("hidden_path");
});

test("spool paths cannot escape the job directory", () => {
  const dir = tmp();
  expect(() => spoolFilePath(dir, "../x.md")).toThrow();
  expect(spoolFilePath(dir, "a/b.md")).toBe(join(dir, "files", "a", "b.md"));
});

function checkPlan(plan: ReturnType<typeof planBatches>, inputCount: number) {
  let placed = 0;
  for (const batch of plan.batches) {
    expect(batch.bytes).toBeLessThanOrEqual(LIMITS.stageBytes);
    expect(batch.entries).toBeLessThanOrEqual(LIMITS.stageEntries);
    expect(batch.uploads.length).toBeLessThanOrEqual(256);
    expect(batch.bytes).toBe(batch.uploads.reduce((sum, upload) => sum + upload.size, 0));
    for (const upload of batch.uploads) {
      expect(upload.size).toBeLessThanOrEqual(LIMITS.uploadBytes);
      if (upload.kind === "zip") expect(upload.size).toBe(storedZipSize(upload.files.map(file => ({ name: file.archivePath, size: file.size }))));
      placed += upload.files.length;
    }
  }
  expect(placed + plan.skipped.length).toBe(inputCount);
}

test("packer: 5000 small files stay under KnowLoom's 256-entry and 64 MiB stage budgets with margin", () => {
  const files = Array.from({ length: 5000 }, (_, index) => ({ relPath: `d${index % 40}/file-${String(index).padStart(5, "0")}.md`, size: 1000 + index }));
  const plan = planBatches(files, ok);
  checkPlan(plan, 5000);
  expect(plan.skipped).toEqual([]);
  expect(plan.batches.length).toBe(Math.ceil(5000 / LIMITS.stageEntries));
});

test("packer: large files split on the 16 MiB upload cap and the 57 MiB stage budget", () => {
  const files = Array.from({ length: 70 }, (_, index) => ({ relPath: `big/${index}.pdf`, size: 12 * MiB }));
  const plan = planBatches(files, ok);
  checkPlan(plan, 70);
  expect(plan.batches.every(batch => batch.uploads.every(upload => upload.files.length === 1))).toBe(true); // 12 MiB + 12 MiB > 16 MiB
  expect(plan.batches.every(batch => batch.uploads.length <= 4)).toBe(true);
  // 1 GiB of 16 MiB-ish files: every stage's uploaded bytes stay under 64 MiB with >=10% margin
  const huge = planBatches(Array.from({ length: 64 }, (_, index) => ({ relPath: `h/${index}.pdf`, size: 16 * MiB - 400 })), ok);
  checkPlan(huge, 64);
  expect(Math.max(...huge.batches.map(batch => batch.bytes))).toBeLessThan(64 * MiB * 0.9);
});

test("packer: a file whose own archive cannot fit one upload is skipped with a fixed reason", () => {
  const plan = planBatches([{ relPath: "a.pdf", size: 16 * MiB }, { relPath: "b.pdf", size: 16 * MiB - 1000 }], ok);
  expect(plan.skipped).toEqual([{ path: "a.pdf", reason: "too_large_for_archive" }]);
  expect(plan.batches).toHaveLength(1);
  checkPlan(plan, 2);
});

test("packer: user ZIPs pass through, own stage, admitted only if their directory fits", () => {
  const facts = (relPath: string) => relPath === "bad.zip" ? "invalid" as const : relPath === "many.zip" ? { entries: 300, expanded: 10 } : relPath === "huge.zip" ? { entries: 3, expanded: 70 * MiB } : { entries: 5, expanded: 5 * MiB };
  const plan = planBatches([{ relPath: "good.zip", size: 1000 }, { relPath: "bad.zip", size: 9 }, { relPath: "many.zip", size: 9 }, { relPath: "huge.zip", size: 9 }, { relPath: "a.md", size: 5 }], facts);
  expect(plan.skipped.map(item => [item.path, item.reason])).toEqual([["bad.zip", "archive_invalid"], ["huge.zip", "archive_too_large"], ["many.zip", "archive_too_large"]]);
  const pass = plan.batches.find(batch => batch.uploads[0]!.kind === "passthrough")!;
  expect(pass.uploads).toHaveLength(1);
  expect(pass.uploads[0]!.files[0]!.relPath).toBe("good.zip");
  expect(plan.batches).toHaveLength(2);
});

test("packer: .markdown becomes .md in the archive unless that would collide", () => {
  const plan = planBatches([{ relPath: "a.markdown", size: 1 }, { relPath: "b.markdown", size: 1 }, { relPath: "b.md", size: 1 }], ok);
  const names = plan.batches[0]!.uploads[0]!.files.map(file => [file.relPath, file.archivePath]);
  expect(names).toEqual([["a.markdown", "a.md"], ["b.markdown", "b.markdown"], ["b.md", "b.md"]]);
});

test("materializeUpload writes the exact planned bytes (ZIP) or hashes the user's file (passthrough)", () => {
  const spool = tmp();
  for (const [rel, data] of [["a/x.md", "hello"], ["y.markdown", "# t"], ["u.zip", "PK-not-really"]] as const) {
    mkdirSync(dirname(spoolFilePath(spool, rel)), { recursive: true });
    writeFileSync(spoolFilePath(spool, rel), data);
  }
  const plan = planBatches([{ relPath: "a/x.md", size: 5 }, { relPath: "y.markdown", size: 3 }, { relPath: "u.zip", size: 13 }], ok);
  const zip = materializeUpload(spool, plan.batches.find(batch => batch.uploads[0]!.kind === "zip")!.uploads[0]!);
  expect(zip.size).toBe(statSync(zip.path).size);
  expect(readStoredMember(zip.path, "y.md").toString()).toBe("# t");
  const pass = materializeUpload(spool, plan.batches.find(batch => batch.uploads[0]!.kind === "passthrough")!.uploads[0]!);
  expect(pass.sha256).toBe(createHash("sha256").update("PK-not-really").digest("hex"));
});
