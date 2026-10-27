import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { extensionOf, LIMITS, MiB, spoolFilePath } from "./spool.ts";
import { storedZipSize, writeStoredZip, zipEmptySize, zipMemberOverhead } from "./zip-writer.ts";

export interface PlanFile { relPath: string; archivePath: string; size: number }
export interface PlanUpload {
  kind: "zip" | "passthrough";
  /** Filename sent to KnowLoom (always ends in .zip). */
  name: string;
  files: PlanFile[];
  /** Exact uploaded bytes (batch ZIPs are stored, so this is known before they are written). */
  size: number;
}
export interface PlanBatch { index: number; uploads: PlanUpload[]; bytes: number; entries: number }
export interface SkippedFile { path: string; reason: string }
export interface PackPlan { batches: PlanBatch[]; skipped: SkippedFile[] }
/** What the host may know about a user ZIP without unpacking it: its member count and total declared size. */
export type ZipFacts = { entries: number; expanded: number } | "invalid";

/**
 * KnowLoom counts a stage's 64 MiB on UPLOADED bytes (sum of upload sizes) and 256 on entries (every ZIP member,
 * directories included, plus one per plain upload). Each upload is capped at 16 MiB, and a ZIP's own expansion
 * is capped at 64 MiB per archive. A stored batch ZIP expands 1:1, so keeping every stage under LIMITS.stageBytes /
 * stageEntries (about 10% below KnowLoom's) bounds both. Batch ZIPs carry no directory entries.
 * A user .zip is never repacked: it gets its own stage, admitted only if its central directory fits.
 */
export function planBatches(files: ReadonlyArray<{ relPath: string; size: number }>, zipFacts: (relPath: string) => ZipFacts): PackPlan {
  const skipped: SkippedFile[] = [];
  const batches: PlanBatch[] = [];
  const sorted = [...files].sort((a, b) => a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0);
  const taken = new Set(sorted.map(file => file.relPath.toLowerCase()));
  const plain: PlanFile[] = [];
  for (const file of sorted) {
    if (extensionOf(file.relPath) === ".zip") {
      const facts = zipFacts(file.relPath);
      if (facts === "invalid") { skipped.push({ path: file.relPath, reason: "archive_invalid" }); continue; }
      if (facts.entries > LIMITS.stageEntries || facts.expanded > 60 * MiB || file.size > LIMITS.uploadBytes) {
        skipped.push({ path: file.relPath, reason: "archive_too_large" });
        continue;
      }
      const upload: PlanUpload = { kind: "passthrough", name: basename(file.relPath), files: [{ relPath: file.relPath, archivePath: file.relPath, size: file.size }], size: file.size };
      batches.push({ index: batches.length, uploads: [upload], bytes: file.size, entries: Math.max(1, facts.entries) });
      continue;
    }
    let archivePath = file.relPath;
    if (extensionOf(archivePath) === ".markdown") {
      const renamed = archivePath.slice(0, -".markdown".length) + ".md";
      if (!taken.has(renamed.toLowerCase())) { archivePath = renamed; taken.add(renamed.toLowerCase()); }
    }
    if (storedZipSize([{ name: archivePath, size: file.size }]) > LIMITS.uploadBytes) {
      skipped.push({ path: file.relPath, reason: "too_large_for_archive" });
      continue;
    }
    plain.push({ relPath: file.relPath, archivePath, size: file.size });
  }
  let batch: PlanBatch | null = null;
  let upload: PlanUpload | null = null;
  const close = () => { batch = null; upload = null; };
  for (const file of plain) {
    const cost = zipMemberOverhead(file.archivePath) + file.size;
    if (upload !== null && upload.size + cost > LIMITS.uploadBytes) upload = null;
    if (batch !== null) {
      const extra = upload === null ? zipEmptySize() + cost : cost;
      if (batch.bytes + extra > LIMITS.stageBytes || batch.entries + 1 > LIMITS.stageEntries) close();
    }
    if (batch === null) {
      batch = { index: batches.length, uploads: [], bytes: 0, entries: 0 };
      batches.push(batch);
    }
    if (upload === null) {
      upload = { kind: "zip", name: `part-${batch.index + 1}-${batch.uploads.length + 1}.zip`, files: [], size: zipEmptySize() };
      batch.uploads.push(upload);
      batch.bytes += upload.size;
    }
    upload.files.push(file);
    upload.size += cost;
    batch.bytes += cost;
    batch.entries += 1;
  }
  return { batches, skipped };
}

export function sha256File(path: string): { size: number; sha256: string } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("not_a_file");
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(1 * MiB);
    let size = 0;
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (n === 0) break;
      hash.update(buffer.subarray(0, n));
      size += n;
    }
    return { size, sha256: hash.digest("hex") };
  } finally { closeSync(fd); }
}

/** Materializes one planned upload on disk and returns its path, exact size and digest. */
export function materializeUpload(spoolDir: string, upload: PlanUpload): { path: string; size: number; sha256: string } {
  if (upload.kind === "passthrough") {
    const path = spoolFilePath(spoolDir, upload.files[0]!.relPath);
    return { path, ...sha256File(path) };
  }
  const dir = join(spoolDir, "batches");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, upload.name);
  const written = writeStoredZip(path, upload.files.map(file => ({ name: file.archivePath, path: spoolFilePath(spoolDir, file.relPath) })));
  if (written.size !== upload.size) throw new Error("pack_size_mismatch");
  return { path, size: written.size, sha256: written.sha256 };
}
