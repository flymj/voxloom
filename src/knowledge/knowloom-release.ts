import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

export const MAX_RELEASE_FILES = 10_000;
export const MAX_RELEASE_BYTES = 512 * 1024 * 1024;
export const MAX_SEGMENT_LINE_BYTES = 1024 * 1024;
export const MAX_SEGMENTS = 100_000;
export const MAX_SEGMENT_TEXT = 256_000;

const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const releaseManifestSchema = z
  .object({
    schema_version: z.literal(2),
    build_id: z.string().trim().min(1).max(512),
    payload_checksums: z.record(digestSchema),
    created_at: z.string().min(1).max(100),
  })
  .strict();
const runtimeManifestSchema = z
  .object({
    build_id: z.string().trim().min(1).max(512),
  })
  .passthrough();
const segmentSchema = z
  .object({
    segment_id: z.string().trim().min(1).max(512),
    segment_set: z.string().trim().min(1).max(120),
    doc_id: z.string().trim().min(1).max(512),
    section_id: z.string().max(512).nullable().optional(),
    page_range: z.tuple([z.number().int(), z.number().int()]).nullable().optional(),
    block_ids: z.array(z.string().max(512)).max(100_000).optional(),
    text: z.string().trim().min(1).max(MAX_SEGMENT_TEXT),
    token_count: z.number().int().nonnegative().optional(),
    parent_segment_id: z.string().max(512).nullable().optional(),
    strategy: z.string().max(512).optional(),
    metadata: z.record(z.unknown()).optional(),
  })
  .strict();

export interface VerifiedSegment {
  segmentId: string;
  segmentSet: string;
  docId: string;
  sectionId: string;
  text: string;
  sourceLocatorJson: string;
  contentDigest: string;
}

export interface VerifiedKnowLoomRelease {
  sourceDir: string;
  buildId: string;
  createdAt: string;
  releaseDigest: string;
  payloadChecksums: Readonly<Record<string, string>>;
  segments: readonly VerifiedSegment[];
}

function sha256(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function safePayloadPath(value: string): string {
  if (
    value === "" ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes("\0") ||
    value.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error(`KnowLoom release has an unsafe payload path: ${value}`);
  }
  return value;
}

function lstatOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function regularFile(path: string, label: string): Buffer {
  const metadata = lstatOrNull(path);
  if (metadata == null) throw new Error(`${label} is missing`);
  if (metadata.isSymbolicLink()) throw new Error(`${label} must not be a symlink`);
  if (!metadata.isFile()) throw new Error(`${label} must be a regular file`);
  return readFileSync(path);
}

// Only files listed in payload_checksums are part of the release identity.
// KnowLoom build directories commonly contain extra sidecar files such as
// traces/build_events.jsonl; those must not fail verification and are not copied.
function declaredPayloads(
  root: string,
  expected: ReadonlyMap<string, string>,
): Map<string, Buffer> {
  if (expected.size > MAX_RELEASE_FILES) {
    throw new Error("KnowLoom release file limit exceeded");
  }
  const files = new Map<string, Buffer>();
  let totalBytes = 0;
  for (const relative of [...expected.keys()].sort()) {
    const path = join(root, ...relative.split("/"));
    let bytes: Buffer;
    try {
      bytes = regularFile(path, `KnowLoom payload ${relative}`);
    } catch (error) {
      if (error instanceof Error && error.message.includes("must not be a symlink")) {
        throw new Error(`KnowLoom release payload must not be a symlink: ${relative}`);
      }
      if (error instanceof Error && error.message.includes("must be a regular file")) {
        throw new Error(`KnowLoom release payload must be a regular file: ${relative}`);
      }
      throw new Error("KnowLoom release inventory mismatch");
    }
    totalBytes += bytes.length;
    if (totalBytes > MAX_RELEASE_BYTES) throw new Error("KnowLoom release byte limit exceeded");
    files.set(relative, bytes);
  }
  return files;
}

function parseSegments(bytes: Buffer): VerifiedSegment[] {
  const lines = bytes.toString("utf8").split("\n");
  const segments: VerifiedSegment[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line === "" && index === lines.length - 1) continue;
    if (line.trim() === "") throw new Error(`KnowLoom segment line ${index + 1} is empty`);
    if (Buffer.byteLength(line, "utf8") > MAX_SEGMENT_LINE_BYTES) {
      throw new Error(`KnowLoom segment line ${index + 1} exceeds the byte limit`);
    }
    if (segments.length >= MAX_SEGMENTS) throw new Error("KnowLoom segment limit exceeded");
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`KnowLoom segment line ${index + 1} is invalid JSON`);
    }
    const parsed = segmentSchema.safeParse(value);
    if (!parsed.success) throw new Error(`KnowLoom segment line ${index + 1} is invalid`);
    if (ids.has(parsed.data.segment_id)) throw new Error("KnowLoom segment id is duplicated");
    ids.add(parsed.data.segment_id);
    const sourceLocator = parsed.data.metadata?.source_locator ?? {};
    const sourceLocatorJson = JSON.stringify(sourceLocator);
    if (sourceLocatorJson.length > 16_000) throw new Error("KnowLoom source locator is too large");
    segments.push({
      segmentId: parsed.data.segment_id,
      segmentSet: parsed.data.segment_set,
      docId: parsed.data.doc_id,
      sectionId: parsed.data.section_id ?? "",
      text: parsed.data.text,
      sourceLocatorJson,
      contentDigest: sha256(parsed.data.text),
    });
  }
  if (segments.length === 0) throw new Error("KnowLoom release has no segments");
  return segments;
}

export function verifyKnowLoomRelease(sourceDir: string): VerifiedKnowLoomRelease {
  const rootMetadata = lstatOrNull(sourceDir);
  if (rootMetadata == null) throw new Error("KnowLoom release root must be a directory");
  if (rootMetadata.isSymbolicLink()) throw new Error("KnowLoom release root must not be a symlink");
  if (!rootMetadata.isDirectory()) throw new Error("KnowLoom release root must be a directory");
  const manifestBytes = regularFile(
    join(sourceDir, "release_manifest.json"),
    "KnowLoom release manifest",
  );
  let manifestValue: unknown;
  try {
    manifestValue = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    throw new Error("KnowLoom release manifest is invalid JSON");
  }
  const parsed = releaseManifestSchema.safeParse(manifestValue);
  if (!parsed.success) throw new Error("KnowLoom release manifest is invalid");
  if (!Number.isFinite(Date.parse(parsed.data.created_at))) {
    throw new Error("KnowLoom release created time is invalid");
  }
  const expected = new Map(
    Object.entries(parsed.data.payload_checksums).map(([path, digest]) => [
      safePayloadPath(path),
      digest,
    ]),
  );
  if (expected.size === 0) throw new Error("KnowLoom release inventory is empty");
  if (!expected.has("runtime_manifest.json") || !expected.has("store/segments.jsonl")) {
    throw new Error("KnowLoom release inventory lacks required payloads");
  }
  const actual = declaredPayloads(sourceDir, expected);
  for (const [path, expectedDigest] of expected) {
    const file = actual.get(path);
    if (file === undefined || sha256(file) !== expectedDigest) {
      throw new Error(`KnowLoom release checksum mismatch: ${path}`);
    }
  }
  const runtime = runtimeManifestSchema.safeParse(
    JSON.parse(actual.get("runtime_manifest.json")!.toString("utf8")),
  );
  if (!runtime.success || runtime.data.build_id !== parsed.data.build_id) {
    throw new Error("KnowLoom runtime build id does not match the release");
  }
  return {
    sourceDir,
    buildId: parsed.data.build_id,
    createdAt: parsed.data.created_at,
    releaseDigest: sha256(manifestBytes),
    payloadChecksums: Object.freeze({ ...parsed.data.payload_checksums }),
    segments: parseSegments(actual.get("store/segments.jsonl")!),
  };
}
