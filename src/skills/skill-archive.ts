import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { gunzipSync, inflateRawSync } from "node:zlib";

import { MAX_DEPTH, MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES } from "./agent-skill-store.ts";

/** Compressed archives are read into memory; stored data plus headers must still fit under this. */
const MAX_ARCHIVE_FILE_BYTES = MAX_TOTAL_BYTES + 8 * 1024 * 1024;
const MAX_RATIO = 100;
/** Ratios are meaningless for tiny payloads (a few KiB of zeros deflates >100x); size caps bound those anyway. */
const RATIO_FLOOR = 64 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export class SkillArchiveError extends Error {
  readonly code = "skill_archive_invalid";
  constructor(message: string) {
    super(message);
    this.name = "SkillArchiveError";
  }
}

const refuse = (message: string): never => {
  throw new SkillArchiveError(message);
};

interface CollectedFile { data: Buffer; executable: boolean }

/** Applies the shared path, count, size and depth rules to entries from any format. */
class Collector {
  readonly files = new Map<string, CollectedFile>();
  readonly directories = new Set<string>();
  #entries = 0;
  #total = 0;

  entry(rawPath: string): string | null {
    let path = rawPath;
    while (path.startsWith("./")) path = path.slice(2);
    if (path === "" || path === ".") return null;
    if (++this.#entries > MAX_FILES) refuse(`Archive has more than ${MAX_FILES} entries`);
    if (path.includes("\0")) refuse("Archive entry path contains a NUL byte");
    if (path.includes("\\")) refuse(`Archive entry path contains a backslash: ${path}`);
    if (path.startsWith("/") || /^[A-Za-z]:/u.test(path)) refuse(`Archive entry path is absolute: ${path}`);
    const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
    const parts = trimmed.split("/");
    if (parts.some((part) => part === "" || part === "." || part === "..")) {
      refuse(`Archive entry path is not allowed: ${path}`);
    }
    if (parts.length > MAX_DEPTH) refuse(`Archive entry is nested deeper than ${MAX_DEPTH}: ${path}`);
    return trimmed;
  }

  addDirectory(path: string): void {
    if (this.files.has(path)) refuse(`Archive path is both a file and a directory: ${path}`);
    this.directories.add(path);
    this.#parents(path);
  }

  addFile(path: string, data: Buffer, executable: boolean): void {
    if (this.files.has(path)) refuse(`Archive contains a duplicate path: ${path}`);
    if (this.directories.has(path)) refuse(`Archive path is both a file and a directory: ${path}`);
    if (data.byteLength > MAX_FILE_BYTES) refuse(`Archive entry is too large: ${path}`);
    this.#total += data.byteLength;
    if (this.#total > MAX_TOTAL_BYTES) refuse("Archive content is too large");
    this.#parents(path);
    this.files.set(path, { data, executable });
  }

  #parents(path: string): void {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      const parent = parts.slice(0, index).join("/");
      if (this.files.has(parent)) refuse(`Archive path is both a file and a directory: ${parent}`);
      this.directories.add(parent);
    }
  }
}

function writeOut(collector: Collector, outputDir: string, subdirectory = "", allowCollection = false): void {
  const files = collector.files;
  let strip = "";
  if (subdirectory !== "") {
    // `subdirectory` is relative to the archive root, or to its single top-level directory (the usual repository-archive layout).
    const tops = new Set<string>();
    for (const path of files.keys()) if (!path.startsWith("__MACOSX/")) tops.add(path.split("/")[0]!);
    const candidates = [`${subdirectory}/`, ...(tops.size === 1 ? [`${[...tops][0]!}/${subdirectory}/`] : [])];
    const found = candidates.find(prefix => files.has(`${prefix}SKILL.md`) || (allowCollection && [...files.keys()].some(path => path.startsWith(prefix) && path.endsWith("/SKILL.md"))));
    if (found === undefined) refuse(`Archive subdirectory must contain SKILL.md: ${subdirectory}`);
    strip = found!;
    for (const path of [...files.keys()]) if (!path.startsWith(strip)) files.delete(path);
  } else if (!files.has("SKILL.md") && !(allowCollection && [...files.keys()].some(path => path.endsWith("/SKILL.md")))) {
    const tops = new Set<string>();
    for (const path of [...files.keys(), ...collector.directories]) {
      if (path.startsWith("__MACOSX/") || path === "__MACOSX") continue;
      tops.add(path.split("/")[0]!);
    }
    const [only] = [...tops];
    if (tops.size !== 1 || only === undefined || collector.files.has(only) || !files.has(`${only}/SKILL.md`)) {
      refuse("Archive must have SKILL.md at its root or exactly one top-level directory containing SKILL.md");
    }
    strip = `${only}/`;
  }
  mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  for (const [path, file] of files) {
    if (path.startsWith("__MACOSX/")) continue;
    if (strip !== "" && !path.startsWith(strip)) refuse(`Archive entry is outside the skill directory: ${path}`);
    const relativePath = strip === "" ? path : path.slice(strip.length);
    const target = join(outputDir, ...relativePath.split("/"));
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    const mode = file.executable ? 0o755 : 0o644;
    writeFileSync(target, file.data, { flag: "wx", mode });
    chmodSync(target, mode);
  }
}

// ---- zip ---------------------------------------------------------------

const S_IFMT = 0xf000;
const S_IFLNK = 0xa000;
const S_IFREG = 0x8000;
const S_IFDIR = 0x4000;

function readZip(buffer: Buffer, collector: Collector): void {
  if (buffer.length < 22) refuse("Not a zip archive");
  let eocd = -1;
  for (let index = buffer.length - 22; index >= Math.max(0, buffer.length - 22 - 0xffff); index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) { eocd = index; break; }
  }
  if (eocd < 0) refuse("Zip end of central directory not found");
  const disk = buffer.readUInt16LE(eocd + 4);
  const cdDisk = buffer.readUInt16LE(eocd + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocd + 8);
  const entries = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff || buffer.readUInt32LE(Math.max(0, eocd - 20)) === 0x07064b50) {
    refuse("Zip64 archives are not supported");
  }
  if (disk !== 0 || cdDisk !== 0 || entriesOnDisk !== entries) refuse("Multi-disk zip archives are not supported");
  if (entries > MAX_FILES) refuse(`Archive has more than ${MAX_FILES} entries`);
  if (cdOffset + cdSize > eocd) refuse("Zip central directory is out of range");

  let declaredTotal = 0;
  let compressedTotal = 0;
  let position = cdOffset;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let index = 0; index < entries; index += 1) {
    if (position + 46 > buffer.length || buffer.readUInt32LE(position) !== 0x02014b50) refuse("Zip central directory is corrupt");
    const madeByHost = buffer[position + 5]!;
    const flags = buffer.readUInt16LE(position + 8);
    const method = buffer.readUInt16LE(position + 10);
    const crc = buffer.readUInt32LE(position + 16);
    const compressedSize = buffer.readUInt32LE(position + 20);
    const size = buffer.readUInt32LE(position + 24);
    const nameLength = buffer.readUInt16LE(position + 28);
    const extraLength = buffer.readUInt16LE(position + 30);
    const commentLength = buffer.readUInt16LE(position + 32);
    const externalAttributes = buffer.readUInt32LE(position + 38);
    const localOffset = buffer.readUInt32LE(position + 42);
    const nameEnd = position + 46 + nameLength;
    if (nameEnd + extraLength + commentLength > buffer.length) refuse("Zip central directory is corrupt");
    let name: string;
    try { name = decoder.decode(buffer.subarray(position + 46, nameEnd)); } catch { return refuse("Zip entry name is not valid UTF-8"); }
    position = nameEnd + extraLength + commentLength;

    if ((flags & 0x1) !== 0 || (flags & 0x40) !== 0) refuse(`Encrypted zip entries are not supported: ${name}`);
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) refuse("Zip64 entries are not supported");
    const unixType = (externalAttributes >>> 16) & S_IFMT;
    if (unixType === S_IFLNK) refuse(`Archive contains a symbolic link: ${name}`);
    if (madeByHost === 3 && unixType !== 0 && unixType !== S_IFREG && unixType !== S_IFDIR) {
      refuse(`Archive contains a special file: ${name}`);
    }
    const path = collector.entry(name);
    if (path === null) continue;
    const isDirectory = name.endsWith("/");
    if (isDirectory) {
      if (size !== 0) refuse(`Zip directory entry has content: ${name}`);
      collector.addDirectory(path);
      continue;
    }
    if (method !== 0 && method !== 8) refuse(`Unsupported zip compression method ${method}: ${name}`);
    if (size > MAX_FILE_BYTES) refuse(`Archive entry is too large: ${name}`);
    declaredTotal += size;
    compressedTotal += compressedSize;
    if (declaredTotal > MAX_TOTAL_BYTES) refuse("Archive content is too large");
    if (size >= RATIO_FLOOR && (compressedSize === 0 || size / compressedSize > MAX_RATIO)) {
      refuse(`Archive entry compression ratio is too high: ${name}`);
    }
    if (method === 0 && compressedSize !== size) refuse(`Zip stored entry size mismatch: ${name}`);

    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) refuse(`Zip local header is corrupt: ${name}`);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const localName = buffer.subarray(localOffset + 30, localOffset + 30 + localNameLength);
    if (!localName.equals(Buffer.from(name, "utf8"))) refuse(`Zip local header does not match central directory: ${name}`);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > cdOffset) refuse(`Zip entry data is out of range: ${name}`);
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(raw);
    } else {
      try {
        data = inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) });
      } catch {
        return refuse(`Zip entry could not be inflated within its declared size: ${name}`);
      }
    }
    if (data.byteLength !== size) refuse(`Zip entry size does not match its header: ${name}`);
    if (crc32(data) !== crc) refuse(`Zip entry checksum mismatch: ${name}`);
    const executable = madeByHost === 3 && ((externalAttributes >>> 16) & 0o100) !== 0;
    collector.addFile(path, data, executable);
  }
  if (compressedTotal > 0 && declaredTotal >= RATIO_FLOOR && declaredTotal / compressedTotal > MAX_RATIO) {
    refuse("Archive overall compression ratio is too high");
  }
}

// ---- tar.gz --------------------------------------------------------------

function tarString(block: Buffer, start: number, length: number): string {
  const slice = block.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end < 0 ? slice.length : end).toString("utf8");
}

function tarNumber(block: Buffer, start: number, length: number, label: string): number {
  if ((block[start]! & 0x80) !== 0) return refuse(`Tar ${label} uses an unsupported binary encoding`);
  const text = tarString(block, start, length).trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/u.test(text)) return refuse(`Tar ${label} is not a valid number`);
  return Number.parseInt(text, 8);
}

function paxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    const length = space < 0 ? NaN : Number.parseInt(data.subarray(offset, space).toString("ascii"), 10);
    if (!Number.isInteger(length) || length <= 0 || offset + length > data.length) refuse("Tar pax header is corrupt");
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals > 0) records.set(record.slice(0, equals), record.slice(equals + 1));
    offset += length;
  }
  return records;
}

function readTarGz(buffer: Buffer, collector: Collector): void {
  const outputLimit = MAX_TOTAL_BYTES + MAX_FILES * 2 * 512 + MAX_FILES * 512 + 1024 * 1024;
  let tar: Buffer;
  try {
    tar = gunzipSync(buffer, { maxOutputLength: outputLimit });
  } catch {
    return refuse("Archive is not valid gzip data or expands beyond the allowed size");
  }
  if (tar.length >= RATIO_FLOOR && tar.length / Math.max(buffer.length, 1) > MAX_RATIO) {
    refuse("Archive overall compression ratio is too high");
  }
  let offset = 0;
  let pendingPath: string | undefined;
  let pendingSize: number | undefined;
  for (;;) {
    if (offset + 512 > tar.length) break;
    const block = tar.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) break;
    let checksum = 0;
    for (let index = 0; index < 512; index += 1) checksum += index >= 148 && index < 156 ? 0x20 : block[index]!;
    if (checksum !== tarNumber(block, 148, 8, "checksum")) refuse("Tar header checksum mismatch");
    let size = tarNumber(block, 124, 12, "size");
    const type = String.fromCharCode(block[156] === 0 ? 0x30 : block[156]!);
    const mode = tarNumber(block, 100, 8, "mode");
    let name = tarString(block, 0, 100);
    const prefix = tarString(block, 345, 155);
    if (prefix !== "" && tarString(block, 257, 5) === "ustar") name = `${prefix}/${name}`;
    if (pendingPath !== undefined) { name = pendingPath; pendingPath = undefined; }
    if (pendingSize !== undefined) { size = pendingSize; pendingSize = undefined; }
    if (size > MAX_TOTAL_BYTES) refuse("Archive entry is too large");
    offset += 512;
    const padded = Math.ceil(size / 512) * 512;
    if (offset + size > tar.length) refuse("Tar archive is truncated");
    const data = tar.subarray(offset, offset + size);
    offset += padded;

    if (type === "x") {
      const records = paxRecords(data);
      const path = records.get("path");
      if (path !== undefined) pendingPath = path;
      const paxSize = records.get("size");
      if (paxSize !== undefined) {
        if (!/^\d+$/u.test(paxSize)) refuse("Tar pax size is invalid");
        pendingSize = Number(paxSize);
      }
      continue;
    }
    if (type === "g") continue;
    if (type === "L") {
      const end = data.indexOf(0);
      pendingPath = data.subarray(0, end < 0 ? data.length : end).toString("utf8");
      continue;
    }
    if (type === "5") {
      const path = collector.entry(name.endsWith("/") ? name : `${name}/`);
      if (path !== null) collector.addDirectory(path);
      continue;
    }
    if (type === "2" || type === "1") refuse(`Archive contains a ${type === "2" ? "symbolic" : "hard"} link: ${name}`);
    if (type !== "0") refuse(`Archive contains a special file (type ${type}): ${name}`);
    const path = collector.entry(name);
    if (path === null) continue;
    if (name.endsWith("/")) refuse(`Tar file entry has a directory name: ${name}`);
    if (data.byteLength > MAX_FILE_BYTES) refuse(`Archive entry is too large: ${name}`);
    collector.addFile(path, Buffer.from(data), (mode & 0o100) !== 0);
  }
}

export type SkillArchiveKind = "zip" | "tar.gz" | "skill_md";

export function skillArchiveKind(file: string): SkillArchiveKind | null {
  const name = basename(file).toLowerCase();
  if (name.endsWith(".zip")) return "zip";
  if (name.endsWith(".tar.gz") || name.endsWith(".tgz")) return "tar.gz";
  if (basename(file) === "SKILL.md") return "skill_md";
  return null;
}

/**
 * Extract a .zip, .tar.gz/.tgz or bare SKILL.md into `stagingDir` (created, must not hold other content)
 * and return the directory holding SKILL.md, ready for the normal store install path.
 */
export function extractSkillArchive(file: string, stagingDir: string, options: { subdirectory?: string; allowCollection?: boolean } = {}): string {
  const kind = skillArchiveKind(file);
  if (kind === null) refuse("Archive must be a .zip, .tar.gz, .tgz or SKILL.md file");
  let size: number;
  try { size = statSync(file).size; } catch { return refuse(`Archive cannot be read: ${file}`); }
  if (size > (kind === "skill_md" ? MAX_FILE_BYTES : MAX_ARCHIVE_FILE_BYTES)) refuse("Archive file is too large");
  const buffer = readFileSync(file);
  const collector = new Collector();
  if (kind === "skill_md") {
    collector.addFile("SKILL.md", buffer, false);
  } else if (kind === "zip") {
    if (buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50 && buffer.readUInt32LE(0) !== 0x06054b50) {
      refuse("Not a zip archive");
    }
    readZip(buffer, collector);
  } else {
    if (buffer.length < 2 || buffer[0] !== 0x1f || buffer[1] !== 0x8b) refuse("Not a gzip archive");
    readTarGz(buffer, collector);
  }
  writeOut(collector, stagingDir, kind === "skill_md" ? "" : options.subdirectory ?? "", options.allowCollection ?? false);
  return stagingDir;
}
