/**
 * `voxloom.agent-bundle.v1` (design 2026-11-14-self-contained-agent-design.md section 7): one `.vxagent` file, a flat
 * store-only zip written deterministically, holding the Agent definition, its skill archives and, on request, memory
 * records and knowledge descriptions. The manifest pins every other file by sha256: integrity, not authenticity.
 *
 * Pure: bytes in, bytes out. Reading verifies everything before anything is returned; a failure carries a stable `code`.
 */
import { createHash } from "node:crypto";
import { z } from "zod";

import { crc32 } from "../../knowledge/kb-create/zip-writer.ts";
import { dreamTimeSchema } from "../../domain.ts";
import { snapshotSchema } from "../agent-export.ts";

export const BUNDLE_SCHEMA_ID = "voxloom.agent-bundle.v1";
export const BUNDLE_MEDIA_TYPE = "application/vnd.voxloom.agent-bundle+zip";
export const BUNDLE_EXTENSION = ".vxagent";
export const BUNDLE_LIMITS = {
  totalBytes: 72 * 1024 * 1024,
  jsonBytes: 2 * 1024 * 1024,
  memoryRecords: 5_000,
  memoryBytes: 8 * 1024 * 1024,
  memoryTextChars: 4_000,
  skills: 64,
  knowledgeBases: 64,
} as const;
export const MEMORY_MODES = ["none", "agent", "agent+person"] as const;
export const KNOWLEDGE_MODES = ["none", "describe"] as const;
export type MemoryMode = typeof MEMORY_MODES[number];
export type KnowledgeMode = typeof KNOWLEDGE_MODES[number];

export type BundleErrorCode =
  | "bundle_invalid" | "bundle_too_large" | "bundle_unsupported_schema" | "bundle_unknown_file" | "bundle_file_missing" | "bundle_digest_mismatch";
export class BundleError extends Error {
  constructor(readonly code: BundleErrorCode, message: string) { super(message); this.name = "BundleError"; }
}
const refuse = (code: BundleErrorCode, message: string): never => { throw new BundleError(code, message); };

// ---- schemas -------------------------------------------------------------------------------------------------

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/u);
const SKILL_PATH = /^skills\/[a-z0-9-]{1,128}\.zip$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export const manifestSchema = z.object({
  schema: z.literal(BUNDLE_SCHEMA_ID),
  bundleId: z.string().regex(UUID),
  createdAt: z.number().int().nonnegative(),
  producer: z.object({ product: z.literal("voxloom"), version: z.string().min(1).max(64) }).strict(),
  agent: z.object({ displayName: z.string().min(1).max(120), sourceRevision: z.number().int() }).strict(),
  includes: z.object({
    skills: z.number().int().min(0).max(BUNDLE_LIMITS.skills),
    memory: z.object({ mode: z.enum(MEMORY_MODES), records: z.number().int().min(0).max(BUNDLE_LIMITS.memoryRecords), skipped: z.number().int().min(0) }).strict(),
    knowledge: z.enum(KNOWLEDGE_MODES),
  }).strict(),
  files: z.array(z.object({ path: z.string().min(1).max(200), sha256: sha256Hex, size: z.number().int().nonnegative() }).strict()).max(BUNDLE_LIMITS.skills + 3),
}).strict();
export type BundleManifest = z.infer<typeof manifestSchema>;

/** The snapshot fields of the operator export that describe the Agent, plus the plain behaviour flags it drops. */
export const bundleAgentSchema = snapshotSchema
  .omit({ schema: true, exportId: true, sourceAgentId: true, sourceRevision: true, createdAt: true, note: true, knowledge: true })
  .extend({
    skills: z.array(z.object({ name: z.string(), digest: z.string(), archive: z.string().regex(SKILL_PATH) }).strict()).max(BUNDLE_LIMITS.skills),
    discloseKnowledgeSources: z.boolean(), discloseCodePaths: z.boolean(), dreamTime: dreamTimeSchema.nullable(),
  }).strict();
export type BundleAgent = z.infer<typeof bundleAgentSchema>;

export const MEMORY_RECORD_KINDS = ["solution", "decision", "suggestion", "issue", "convention", "preference"] as const;
export const memoryRecordSchema = z.object({
  layer: z.enum(["agent", "person"]),
  kind: z.enum(MEMORY_RECORD_KINDS),
  factType: z.enum(["fact", "preference", "procedure", "episode", "decision"]).optional(),
  title: z.string().min(1).max(120),
  content: z.string().min(1).max(BUNDLE_LIMITS.memoryTextChars),
  subject: z.string().min(1).max(200).optional(),
  validFrom: z.number().int().optional(),
  validUntil: z.number().int().optional(),
  confidence: z.number().min(0).max(1).optional(),
  tier: z.enum(["confirmed", "observation", "legacy_auto"]),
  use: z.enum(["profile", "retrieval"]),
  createdAt: z.number().int(),
}).strict();
export type BundleMemoryRecord = z.infer<typeof memoryRecordSchema>;

export const knowledgeSchema = z.object({
  bases: z.array(z.object({
    name: z.string().min(1).max(200),
    /** A label only: ids of one KnowLoom instance mean nothing on another. */
    kbId: z.string().min(1).max(300),
    source: z.enum(["dingtalk", "upload", "unknown"]),
    dingtalk: z.object({ links: z.array(z.string().max(2048)).max(200), excludeNodeIds: z.array(z.string().max(200)).max(5_000) }).strict().optional(),
  }).strict()).max(BUNDLE_LIMITS.knowledgeBases),
}).strict();
export type BundleKnowledge = z.infer<typeof knowledgeSchema>;

// ---- container zip ---------------------------------------------------------------------------------------------

const LOCAL = 30;
const CENTRAL = 46;
const EOCD = 22;
const DOS_DATE = (1 << 5) | 1; // 1980-01-01
const UTF8_FLAG = 0x0800;

/** Store-only, fixed timestamps, member order as given: the same members always yield the same bytes. */
export function writeContainer(members: ReadonlyArray<{ name: string; data: Uint8Array }>): Uint8Array {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const member of members) {
    const name = Buffer.from(member.name, "utf8");
    const crc = crc32(member.data) >>> 0;
    const local = Buffer.alloc(LOCAL);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(DOS_DATE, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(member.data.length, 18); local.writeUInt32LE(member.data.length, 22); local.writeUInt16LE(name.length, 26);
    const header = Buffer.alloc(CENTRAL);
    header.writeUInt32LE(0x02014b50, 0); header.writeUInt16LE(0x031e, 4); header.writeUInt16LE(20, 6); header.writeUInt16LE(UTF8_FLAG, 8);
    header.writeUInt16LE(DOS_DATE, 14); header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(member.data.length, 20); header.writeUInt32LE(member.data.length, 24); header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE((0o100644 << 16) >>> 0, 38); header.writeUInt32LE(offset, 42);
    parts.push(local, name, Buffer.from(member.data.buffer, member.data.byteOffset, member.data.byteLength));
    central.push(header, name);
    offset += LOCAL + name.length + member.data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(EOCD);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(members.length, 8); end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

const ALLOWED_TOP = new Set(["manifest.json", "agent.json", "memory.jsonl", "knowledge.json"]);
const allowedName = (name: string): boolean => ALLOWED_TOP.has(name) || SKILL_PATH.test(name);

/**
 * Reads a store-only flat zip with the hardened skill reader's protections: one EOCD, no zip64, no multi-disk, no
 * encryption, no symbolic links or special files, no directories, no duplicates, only the bundle's file names, local
 * headers equal to the central directory, stored sizes equal to declared sizes, CRC verified. Nothing is inflated.
 */
export function readContainer(bytes: Uint8Array): Map<string, Buffer> {
  if (bytes.length > BUNDLE_LIMITS.totalBytes) refuse("bundle_too_large", "The bundle is larger than the 72 MiB limit.");
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < EOCD) refuse("bundle_invalid", "Not a bundle file.");
  let eocd = -1;
  for (let index = buffer.length - EOCD; index >= Math.max(0, buffer.length - EOCD - 0xffff); index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) { eocd = index; break; }
  }
  if (eocd < 0) return refuse("bundle_invalid", "Not a bundle file.");
  const entries = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff || (eocd >= 20 && buffer.readUInt32LE(eocd - 20) === 0x07064b50)) refuse("bundle_invalid", "Zip64 is not supported.");
  if (buffer.readUInt16LE(eocd + 4) !== 0 || buffer.readUInt16LE(eocd + 6) !== 0 || buffer.readUInt16LE(eocd + 8) !== entries) refuse("bundle_invalid", "Multi-disk archives are not supported.");
  if (entries > BUNDLE_LIMITS.skills + 8) refuse("bundle_invalid", "The bundle has too many files.");
  if (cdOffset + cdSize > eocd) refuse("bundle_invalid", "The zip directory is out of range.");
  const files = new Map<string, Buffer>();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let position = cdOffset;
  for (let index = 0; index < entries; index += 1) {
    if (position + CENTRAL > eocd || buffer.readUInt32LE(position) !== 0x02014b50) refuse("bundle_invalid", "The zip directory is corrupt.");
    const host = buffer[position + 5]!;
    const flags = buffer.readUInt16LE(position + 8);
    const method = buffer.readUInt16LE(position + 10);
    const crc = buffer.readUInt32LE(position + 16);
    const compressed = buffer.readUInt32LE(position + 20);
    const size = buffer.readUInt32LE(position + 24);
    const nameLength = buffer.readUInt16LE(position + 28);
    const extraLength = buffer.readUInt16LE(position + 30);
    const commentLength = buffer.readUInt16LE(position + 32);
    const attributes = buffer.readUInt32LE(position + 38);
    const localOffset = buffer.readUInt32LE(position + 42);
    const nameEnd = position + CENTRAL + nameLength;
    if (nameEnd + extraLength + commentLength > eocd) refuse("bundle_invalid", "The zip directory is corrupt.");
    let name: string;
    try { name = decoder.decode(buffer.subarray(position + CENTRAL, nameEnd)); } catch { return refuse("bundle_invalid", "A file name is not valid UTF-8."); }
    position = nameEnd + extraLength + commentLength;
    if (name.includes("..") || name.includes("\\") || name.startsWith("/") || name.endsWith("/") || name.includes("\0")) refuse("bundle_invalid", "A file name is not allowed.");
    const unixType = (attributes >>> 16) & 0xf000;
    if (unixType === 0xa000) refuse("bundle_invalid", "The bundle contains a symbolic link.");
    if (host === 3 && unixType !== 0 && unixType !== 0x8000) refuse("bundle_invalid", "The bundle contains a special file.");
    if ((flags & 0x1) !== 0 || (flags & 0x40) !== 0) refuse("bundle_invalid", "Encrypted entries are not supported.");
    if (compressed === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) refuse("bundle_invalid", "Zip64 entries are not supported.");
    if (!allowedName(name)) refuse("bundle_unknown_file", `The bundle contains an unknown file: ${name.slice(0, 80)}`);
    if (files.has(name)) refuse("bundle_invalid", `The bundle lists a file twice: ${name}`);
    if (method !== 0 || compressed !== size) refuse("bundle_invalid", `File is not stored uncompressed: ${name}`);
    if (localOffset + LOCAL > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) refuse("bundle_invalid", `A local header is corrupt: ${name}`);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    if (!buffer.subarray(localOffset + LOCAL, localOffset + LOCAL + localNameLength).equals(Buffer.from(name, "utf8"))) refuse("bundle_invalid", `A local header does not match the directory: ${name}`);
    const dataStart = localOffset + LOCAL + localNameLength + localExtraLength;
    if (dataStart + size > cdOffset) refuse("bundle_invalid", `File data is out of range: ${name}`);
    const data = Buffer.from(buffer.subarray(dataStart, dataStart + size));
    if ((crc32(data) >>> 0) !== crc) refuse("bundle_invalid", `File checksum mismatch: ${name}`);
    files.set(name, data);
  }
  return files;
}

// ---- build / read ------------------------------------------------------------------------------------------------

export interface BundleParts {
  bundleId: string;
  createdAt: number;
  producerVersion: string;
  sourceRevision: number;
  agent: BundleAgent;
  skills: ReadonlyMap<string, Uint8Array>;
  memory: { mode: MemoryMode; records: readonly BundleMemoryRecord[]; skipped: number };
  knowledge: { mode: KnowledgeMode; bases: BundleKnowledge["bases"] };
}

export const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const jsonFile = (value: unknown): Uint8Array => text(`${JSON.stringify(value, null, 2)}\n`);

export interface BuiltBundle { bytes: Uint8Array; bundleId: string; sha256: string }

/** Validates every part against its schema and limits, then writes the container. Deterministic in its inputs. */
export function buildBundle(parts: BundleParts): BuiltBundle {
  const agent = bundleAgentSchema.parse(parts.agent);
  const skillNames = [...parts.skills.keys()].sort();
  if (JSON.stringify(skillNames) !== JSON.stringify(agent.skills.map(skill => skill.name).sort())) refuse("bundle_invalid", "The skill archives do not match the Agent's skills.");
  const members: Array<{ name: string; data: Uint8Array }> = [{ name: "agent.json", data: jsonFile(agent) }];
  if (parts.memory.mode !== "none") {
    const records = parts.memory.records.map(record => memoryRecordSchema.parse(record));
    if (records.length > BUNDLE_LIMITS.memoryRecords) refuse("bundle_too_large", "Too many memory records.");
    const file = text(records.map(record => JSON.stringify(record)).join("\n") + (records.length === 0 ? "" : "\n"));
    if (file.length > BUNDLE_LIMITS.memoryBytes) refuse("bundle_too_large", "The memory records are too large.");
    members.push({ name: "memory.jsonl", data: file });
  }
  if (parts.knowledge.mode !== "none") members.push({ name: "knowledge.json", data: jsonFile(knowledgeSchema.parse({ bases: parts.knowledge.bases })) });
  for (const name of skillNames) members.push({ name: `skills/${name}.zip`, data: parts.skills.get(name)! });
  const manifest: BundleManifest = manifestSchema.parse({
    schema: BUNDLE_SCHEMA_ID, bundleId: parts.bundleId, createdAt: parts.createdAt,
    producer: { product: "voxloom", version: parts.producerVersion },
    agent: { displayName: agent.displayName, sourceRevision: parts.sourceRevision },
    includes: { skills: skillNames.length, memory: { mode: parts.memory.mode, records: parts.memory.mode === "none" ? 0 : parts.memory.records.length, skipped: parts.memory.skipped }, knowledge: parts.knowledge.mode },
    files: members.map(member => ({ path: member.name, sha256: sha256(member.data), size: member.data.length })),
  });
  const bytes = writeContainer([{ name: "manifest.json", data: jsonFile(manifest) }, ...members]);
  if (bytes.length > BUNDLE_LIMITS.totalBytes) refuse("bundle_too_large", "The bundle is larger than the 72 MiB limit.");
  return { bytes, bundleId: parts.bundleId, sha256: sha256(bytes) };
}

export interface VerifiedBundle {
  manifest: BundleManifest;
  agent: BundleAgent;
  memory: BundleMemoryRecord[] | null;
  knowledge: BundleKnowledge["bases"] | null;
  skills: Map<string, Buffer>;
  /** sha256 of the whole file. */
  sha256: string;
  size: number;
}

function parseJson<T>(file: Buffer, schema: z.ZodType<T, z.ZodTypeDef, unknown>, what: string): T {
  if (file.length > BUNDLE_LIMITS.jsonBytes) refuse("bundle_too_large", `${what} is too large.`);
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file)); } catch { return refuse("bundle_invalid", `${what} is not valid JSON.`); }
  const parsed = schema.safeParse(value);
  if (!parsed.success) return refuse("bundle_invalid", `${what} is invalid: ${parsed.error.issues[0]?.path.join(".") ?? ""} ${parsed.error.issues[0]?.message ?? ""}`.trim());
  return parsed.data;
}

/** Verifies a bundle completely (container, manifest, every pinned digest and size, every schema and limit). */
export function readBundle(bytes: Uint8Array): VerifiedBundle {
  const files = readContainer(bytes);
  const manifestFile = files.get("manifest.json");
  if (manifestFile === undefined) return refuse("bundle_file_missing", "manifest.json is missing.");
  // Schema first, so a bundle of another format reports that rather than a field error.
  try {
    const probe = JSON.parse(manifestFile.toString("utf8")) as { schema?: unknown };
    if (typeof probe === "object" && probe !== null && probe.schema !== BUNDLE_SCHEMA_ID) refuse("bundle_unsupported_schema", "This is not a voxloom.agent-bundle.v1 file.");
  } catch (error) { if (error instanceof BundleError) throw error; return refuse("bundle_invalid", "manifest.json is not valid JSON."); }
  const manifest = parseJson(manifestFile, manifestSchema, "manifest.json");
  const listed = new Map<string, { sha256: string; size: number }>();
  for (const entry of manifest.files) {
    if (entry.path === "manifest.json" || !allowedName(entry.path) || listed.has(entry.path)) refuse("bundle_invalid", `The manifest lists an unexpected file: ${entry.path}`);
    listed.set(entry.path, entry);
  }
  for (const name of files.keys()) if (name !== "manifest.json" && !listed.has(name)) refuse("bundle_unknown_file", `The bundle contains a file the manifest does not list: ${name}`);
  for (const [path, entry] of listed) {
    const file = files.get(path);
    if (file === undefined) refuse("bundle_file_missing", `A file the manifest lists is missing: ${path}`);
    if (file!.length !== entry.size || sha256(file!) !== entry.sha256) refuse("bundle_digest_mismatch", `A file does not match its pinned digest: ${path}`);
  }
  const agent = parseJson(files.get("agent.json") ?? refuse("bundle_file_missing", "agent.json is missing."), bundleAgentSchema, "agent.json");
  const skills = new Map<string, Buffer>();
  for (const skill of agent.skills) {
    const file = files.get(skill.archive);
    if (file === undefined || skill.archive !== `skills/${skill.name}.zip` || skills.has(skill.name)) return refuse("bundle_invalid", `The archive of skill ${skill.name} is missing or misnamed.`);
    skills.set(skill.name, file);
  }
  if ([...files.keys()].filter(name => name.startsWith("skills/")).length !== skills.size) refuse("bundle_unknown_file", "The bundle holds a skill archive the Agent does not use.");
  if (manifest.includes.skills !== skills.size) refuse("bundle_invalid", "The manifest skill count does not match.");
  let memory: BundleMemoryRecord[] | null = null;
  const memoryFile = files.get("memory.jsonl");
  if ((memoryFile !== undefined) !== (manifest.includes.memory.mode !== "none")) refuse("bundle_invalid", "The manifest memory mode does not match the files.");
  if (memoryFile !== undefined) {
    if (memoryFile.length > BUNDLE_LIMITS.memoryBytes) refuse("bundle_too_large", "The memory records are too large.");
    const lines = new TextDecoder("utf-8", { fatal: false }).decode(memoryFile).split("\n").filter(line => line !== "");
    if (lines.length > BUNDLE_LIMITS.memoryRecords) refuse("bundle_too_large", "Too many memory records.");
    memory = lines.map((line, index) => {
      let value: unknown;
      try { value = JSON.parse(line); } catch { return refuse("bundle_invalid", `Memory record ${index} is not valid JSON.`); }
      const parsed = memoryRecordSchema.safeParse(value);
      if (!parsed.success) return refuse("bundle_invalid", `Memory record ${index} is invalid.`);
      if (manifest.includes.memory.mode === "agent" && parsed.data.layer !== "agent") return refuse("bundle_invalid", `Memory record ${index} is of a layer the manifest does not include.`);
      return parsed.data;
    });
    if (memory.length !== manifest.includes.memory.records) refuse("bundle_invalid", "The manifest memory count does not match.");
  }
  let knowledge: BundleKnowledge["bases"] | null = null;
  const knowledgeFile = files.get("knowledge.json");
  if ((knowledgeFile !== undefined) !== (manifest.includes.knowledge !== "none")) refuse("bundle_invalid", "The manifest knowledge mode does not match the files.");
  if (knowledgeFile !== undefined) knowledge = parseJson(knowledgeFile, knowledgeSchema, "knowledge.json").bases;
  if (manifest.agent.displayName !== agent.displayName) refuse("bundle_invalid", "The manifest and agent.json disagree on the Agent name.");
  return { manifest, agent, memory, knowledge, skills, sha256: sha256(bytes), size: bytes.length };
}
