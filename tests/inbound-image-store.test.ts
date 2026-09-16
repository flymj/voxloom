import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RuntimeImageAttachment } from "../src/intake/intake-model.ts";
import {
  readInboundImages,
  storeInboundImages,
  validateInboundImages,
} from "../src/media/inbound-image-store.ts";

const roots: string[] = [];
const image: RuntimeImageAttachment = {
  mime: "image/png",
  filename: "original.png",
  dataBase64: "iVBORw0KGgoBAg==",
};

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), "voxloom-inbound-images-"));
  roots.push(root);
  return root;
}

function snapshotFile(root: string): string {
  const directory = join(root, ".inbound-images");
  const entries = readdirSync(directory);
  expect(entries).toHaveLength(1);
  return join(directory, entries[0]!);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("persists original bytes for a fresh reader and keeps the snapshot private", () => {
  const root = workspace();
  const input = [{ ...image }];
  expect(storeInboundImages(root, "inbox-1", input)).toEqual([image]);
  input[0]!.dataBase64 = "AQ==";

  expect(readInboundImages(root, "inbox-1")).toEqual([image]);
  const file = snapshotFile(root);
  expect(statSync(join(root, ".inbound-images")).mode & 0o777).toBe(0o700);
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

test("missing and explicitly empty snapshots are distinct and reads create no files", () => {
  const root = workspace();
  expect(readInboundImages(root, "inbox-1")).toBeNull();
  expect(readdirSync(root)).toEqual([]);
  expect(storeInboundImages(root, "inbox-empty", [])).toEqual([]);
  expect(readInboundImages(root, "inbox-empty")).toEqual([]);
  expect(readInboundImages(root, "inbox-missing")).toBeNull();
});

test("isolates identical inbox IDs across workspaces and hashes traversal-like IDs", () => {
  const first = workspace();
  const second = workspace();
  const other = { ...image, dataBase64: "AQID" };
  const inboxId = "../../outside/../inbox";
  storeInboundImages(first, inboxId, [image]);
  expect(readInboundImages(second, inboxId)).toBeNull();
  storeInboundImages(second, inboxId, [other]);

  expect(readInboundImages(first, inboxId)).toEqual([image]);
  expect(readInboundImages(second, inboxId)).toEqual([other]);
  expect(readdirSync(first)).toEqual([".inbound-images"]);
  expect(readdirSync(join(first, ".inbound-images"))[0]).toMatch(/^[a-f0-9]{64}\.json$/u);
});

test("identical retries are idempotent and conflicts cannot replace original bytes", () => {
  const root = workspace();
  storeInboundImages(root, "inbox-1", [image]);
  const original = readFileSync(snapshotFile(root), "utf8");
  expect(storeInboundImages(root, "inbox-1", [{ ...image }])).toEqual([image]);
  expect(() => storeInboundImages(root, "inbox-1", [{ ...image, dataBase64: "AQ==" }]))
    .toThrow(/conflict/iu);
  expect(readInboundImages(root, "inbox-1")).toEqual([image]);
  expect(readFileSync(snapshotFile(root), "utf8")).toBe(original);
});

test("accepts supported image types and the exact count and byte limits", () => {
  for (const mime of ["image/png", "image/jpeg", "image/webp", "image/gif"]) {
    expect(validateInboundImages([{ ...image, mime }])).toEqual([{ ...image, mime }]);
  }
  expect(validateInboundImages(Array.from({ length: 8 }, () => image))).toHaveLength(8);
  const dataBase64 = Buffer.alloc(8 * 1024 * 1024).toString("base64");
  expect(validateInboundImages([{ ...image, dataBase64 }])).toHaveLength(1);
  const fiveMiB = Buffer.alloc(5 * 1024 * 1024).toString("base64");
  expect(validateInboundImages(Array.from({ length: 4 }, () => ({ ...image, dataBase64: fiveMiB }))))
    .toHaveLength(4);
});

test("rejects unsupported types, invalid filenames, and noncanonical base64 before writing", () => {
  const root = workspace();
  const invalid: RuntimeImageAttachment[] = [
    { ...image, mime: "image/svg+xml" },
    { ...image, filename: "" },
    { ...image, filename: "a".repeat(256) },
    { ...image, filename: "图".repeat(86) },
    { ...image, filename: "../image.png" },
    { ...image, filename: "image\u0000.png" },
    ...["", "AQ", "AQ=", "AR==", "AQ==\n", "AQ--", "AQ==junk", "===="].map(
      (dataBase64) => ({ ...image, dataBase64 }),
    ),
  ];
  for (const candidate of invalid) {
    expect(() => validateInboundImages([candidate])).toThrow();
    expect(() => storeInboundImages(root, "bad", [candidate])).toThrow();
  }
  expect(readdirSync(root)).toEqual([]);
});

test("enforces count, individual bytes, and aggregate bytes without leaving snapshots", () => {
  const root = workspace();
  const overIndividual = Buffer.alloc(8 * 1024 * 1024 + 1).toString("base64");
  const sevenMiB = Buffer.alloc(7 * 1024 * 1024).toString("base64");
  const cases = [
    Array.from({ length: 9 }, () => image),
    [{ ...image, dataBase64: overIndividual }],
    Array.from({ length: 3 }, () => ({ ...image, dataBase64: sevenMiB })),
  ];
  for (const images of cases) expect(() => storeInboundImages(root, "bad", images)).toThrow();
  expect(readdirSync(root)).toEqual([]);
});

test("rejects sparse or malformed image arrays before publishing an unreadable snapshot", () => {
  const root = workspace();
  const invalid = [new Array(1), [null], [{}], { length: 0 }] as unknown as RuntimeImageAttachment[][];
  for (const images of invalid) expect(() => storeInboundImages(root, "bad", images)).toThrow();
  expect(readdirSync(root)).toEqual([]);
});

test("corrupt snapshot content fails without exposing image bytes in errors", () => {
  const root = workspace();
  storeInboundImages(root, "inbox-1", [image]);
  const file = snapshotFile(root);
  writeFileSync(file, `{"images":[{"dataBase64":"${image.dataBase64}"`);
  let failure: unknown;
  try { readInboundImages(root, "inbox-1"); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(Error);
  expect(String(failure)).not.toContain(image.dataBase64);
  expect(() => storeInboundImages(root, "inbox-1", [image])).toThrow();
});

test("revalidates stored attachment bounds and rejects snapshots for a different inbox", () => {
  const root = workspace();
  storeInboundImages(root, "inbox-1", [image]);
  const file = snapshotFile(root);
  const snapshot = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...snapshot, images: [{ ...image, dataBase64: "AR==" }] }));
  expect(() => readInboundImages(root, "inbox-1")).toThrow();
  writeFileSync(file, JSON.stringify({ ...snapshot, inboxId: "another-inbox" }));
  expect(() => readInboundImages(root, "inbox-1")).toThrow();
  writeFileSync(file, JSON.stringify({ ...snapshot, version: 99 }));
  expect(() => readInboundImages(root, "inbox-1")).toThrow();
});

test("rejects oversized snapshot files before parsing", () => {
  const root = workspace();
  storeInboundImages(root, "inbox-1", [image]);
  truncateSync(snapshotFile(root), 32 * 1024 * 1024);
  expect(() => readInboundImages(root, "inbox-1")).toThrow();
});

test("refuses symlinked snapshot folders without reading or writing another workspace", () => {
  const root = workspace();
  const foreign = workspace();
  storeInboundImages(foreign, "inbox-1", [image]);
  symlinkSync(join(foreign, ".inbound-images"), join(root, ".inbound-images"));
  expect(() => readInboundImages(root, "inbox-1")).toThrow();
  expect(() => storeInboundImages(root, "inbox-2", [image])).toThrow();
  expect(readInboundImages(foreign, "inbox-2")).toBeNull();
});

test("refuses symlinked snapshot files", () => {
  const root = workspace();
  const foreign = workspace();
  storeInboundImages(root, "inbox-1", [image]);
  const file = snapshotFile(root);
  const foreignFile = join(foreign, "foreign.json");
  writeFileSync(foreignFile, readFileSync(file), { mode: 0o600 });
  rmSync(file);
  symlinkSync(foreignFile, file);
  expect(() => readInboundImages(root, "inbox-1")).toThrow();
  expect(() => storeInboundImages(root, "inbox-1", [image])).toThrow();
});

test("reads the published snapshot after a crash leaves its temporary hardlink behind", () => {
  const root = workspace();
  storeInboundImages(root, "inbox-1", [image]);
  const file = snapshotFile(root);
  linkSync(file, join(root, ".inbound-images", ".interrupted-publication.tmp"));

  expect(readInboundImages(root, "inbox-1")).toEqual([image]);
  expect(storeInboundImages(root, "inbox-1", [{ ...image }])).toEqual([image]);
  expect(() => storeInboundImages(root, "inbox-1", [{ ...image, dataBase64: "AQ==" }]))
    .toThrow(/conflict/iu);
  expect(readInboundImages(root, "inbox-1")).toEqual([image]);
});

test("refuses a workspace-root symlink and unsafe existing permissions", () => {
  const root = workspace();
  const foreign = workspace();
  const alias = join(root, "alias");
  symlinkSync(foreign, alias);
  expect(() => storeInboundImages(alias, "inbox-1", [image])).toThrow();
  expect(() => readInboundImages(alias, "inbox-1")).toThrow();

  const directory = join(root, ".inbound-images");
  mkdirSync(directory, { mode: 0o755 });
  chmodSync(directory, 0o755);
  expect(() => storeInboundImages(root, "inbox-1", [image])).toThrow();
  chmodSync(directory, 0o700);
  storeInboundImages(root, "inbox-1", [image]);
  chmodSync(snapshotFile(root), 0o644);
  expect(() => readInboundImages(root, "inbox-1")).toThrow();
});
