import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";

const TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  return table;
})();
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// Store-only (method 0) ZIP with fixed timestamps, so the same inputs always yield the same bytes (a resumed
// upload re-derives an identical archive and digest). No directory entries, no data descriptors, no ZIP64.
const LOCAL = 30;
const CENTRAL = 46;
const EOCD = 22;
const DOS_DATE = (1 << 5) | 1; // 1980-01-01
const UTF8_FLAG = 0x0800;
const MAX_ZIP = 0xfffffffe;

export interface ZipFile { name: string; path: string }
export interface ZipDirectoryEntry { name: string; size: number; compressedSize: number; method: number; crc: number; encrypted: boolean; directory: boolean }

/** Exact archive bytes for these (name, size) members. */
export function storedZipSize(members: ReadonlyArray<{ name: string; size: number }>): number {
  let total = EOCD;
  for (const member of members) total += LOCAL + CENTRAL + 2 * Buffer.byteLength(member.name) + member.size;
  return total;
}

export function zipMemberOverhead(name: string): number {
  return LOCAL + CENTRAL + 2 * Buffer.byteLength(name);
}

export function zipEmptySize(): number { return EOCD; }

function readExact(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("not_a_file");
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

/** Writes the archive at `dest` (0600, exclusive create) and returns its size and sha256. */
export function writeStoredZip(dest: string, files: readonly ZipFile[]): { size: number; sha256: string; members: Array<{ name: string; size: number; crc: number }> } {
  const fd = openSync(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  const hash = createHash("sha256");
  const central: Buffer[] = [];
  const members: Array<{ name: string; size: number; crc: number }> = [];
  let offset = 0;
  const put = (buffer: Buffer) => {
    let done = 0;
    while (done < buffer.length) done += writeSync(fd, buffer, done, buffer.length - done);
    hash.update(buffer);
    offset += buffer.length;
  };
  try {
    for (const file of files) {
      const data = readExact(file.path);
      const name = Buffer.from(file.name, "utf8");
      const crc = crc32(data) >>> 0;
      if (offset + data.length > MAX_ZIP) throw new Error("zip_too_large");
      const local = Buffer.alloc(LOCAL);
      local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(UTF8_FLAG, 6);
      local.writeUInt16LE(0, 8); local.writeUInt16LE(0, 10); local.writeUInt16LE(DOS_DATE, 12);
      local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
      const header = Buffer.alloc(CENTRAL);
      header.writeUInt32LE(0x02014b50, 0); header.writeUInt16LE(0x031e, 4); header.writeUInt16LE(20, 6);
      header.writeUInt16LE(UTF8_FLAG, 8); header.writeUInt16LE(0, 10); header.writeUInt16LE(0, 12); header.writeUInt16LE(DOS_DATE, 14);
      header.writeUInt32LE(crc, 16); header.writeUInt32LE(data.length, 20); header.writeUInt32LE(data.length, 24);
      header.writeUInt16LE(name.length, 28); header.writeUInt32LE((0o100600 << 16) >>> 0, 38); header.writeUInt32LE(offset, 42);
      central.push(header, name);
      put(local); put(name); put(data);
      members.push({ name: file.name, size: data.length, crc });
    }
    if (files.length > 0xffff) throw new Error("zip_too_many");
    const start = offset;
    for (const part of central) put(part);
    const end = Buffer.alloc(EOCD);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(offset - start, 12); end.writeUInt32LE(start, 16);
    put(end);
  } finally { closeSync(fd); }
  return { size: offset, sha256: hash.digest("hex"), members };
}

/** Central directory of an untrusted ZIP, without extracting anything. Throws `zip_invalid` for anything unusual. */
export function readZipDirectory(path: string): ZipDirectoryEntry[] {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let bytes: Buffer;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < EOCD || stat.size > 64 * 1024 * 1024) throw new Error("zip_invalid");
    bytes = Buffer.alloc(stat.size);
    let done = 0;
    while (done < bytes.length) { const n = readSync(fd, bytes, done, bytes.length - done, done); if (n === 0) break; done += n; }
    if (done !== bytes.length) throw new Error("zip_invalid");
  } finally { closeSync(fd); }
  let eocd = -1;
  for (let at = bytes.length - EOCD; at >= Math.max(0, bytes.length - EOCD - 0xffff); at--) {
    if (bytes.readUInt32LE(at) === 0x06054b50) { eocd = at; break; }
  }
  if (eocd < 0) throw new Error("zip_invalid");
  const count = bytes.readUInt16LE(eocd + 10);
  const size = bytes.readUInt32LE(eocd + 12);
  const offset = bytes.readUInt32LE(eocd + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff || offset + size > eocd) throw new Error("zip_invalid");
  const entries: ZipDirectoryEntry[] = [];
  let at = offset;
  for (let index = 0; index < count; index++) {
    if (at + CENTRAL > eocd || bytes.readUInt32LE(at) !== 0x02014b50) throw new Error("zip_invalid");
    const flags = bytes.readUInt16LE(at + 8);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extra = bytes.readUInt16LE(at + 30);
    const comment = bytes.readUInt16LE(at + 32);
    if (at + CENTRAL + nameLength + extra + comment > eocd) throw new Error("zip_invalid");
    const name = bytes.toString("utf8", at + CENTRAL, at + CENTRAL + nameLength);
    entries.push({
      name, method: bytes.readUInt16LE(at + 10), crc: bytes.readUInt32LE(at + 16),
      compressedSize: bytes.readUInt32LE(at + 20), size: bytes.readUInt32LE(at + 24),
      encrypted: (flags & 1) !== 0, directory: name.endsWith("/"),
    });
    at += CENTRAL + nameLength + extra + comment;
  }
  return entries;
}

/** Test/verification helper: the bytes of one stored member, with its CRC checked. */
export function readStoredMember(path: string, name: string): Buffer {
  const bytes = readExact(path);
  const entry = readZipDirectory(path).find(item => item.name === name);
  if (entry === undefined || entry.method !== 0) throw new Error("zip_member_missing");
  // Walk local headers: the member is the one whose name matches.
  let at = 0;
  while (at + LOCAL <= bytes.length && bytes.readUInt32LE(at) === 0x04034b50) {
    const nameLength = bytes.readUInt16LE(at + 26);
    const extra = bytes.readUInt16LE(at + 28);
    const length = bytes.readUInt32LE(at + 18);
    const local = bytes.toString("utf8", at + LOCAL, at + LOCAL + nameLength);
    const start = at + LOCAL + nameLength + extra;
    if (local === name) {
      const data = bytes.subarray(start, start + length);
      if ((crc32(data) >>> 0) !== entry.crc) throw new Error("zip_crc_mismatch");
      return data;
    }
    at = start + length;
  }
  throw new Error("zip_member_missing");
}
