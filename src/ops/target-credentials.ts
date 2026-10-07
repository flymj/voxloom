import { createHash, createPrivateKey, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { isAbsolute, join, parse, resolve } from "node:path";
import { z } from "zod";
import type { VoxLoomPaths } from "../config/paths.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import { executionTargetConfigDigest, targetIdSchema, targetRevisionSchema, type ExecutionTarget, type ExecutionTargetConfig } from "./target-model.ts";
import { TargetRevisionConflictError, type TargetRegistry } from "./target-registry.ts";

export interface TargetAdminDependencies {
  /** All three dependencies MUST belong to the authenticated owner's account. */
  registry: TargetRegistry;
  credentials: CredentialStore;
  paths: VoxLoomPaths;
}

export type TargetCredentialStatus = "configured" | "needs_runtime_key_verification" | "missing" | "invalid" | "inactive";
export class TargetCredentialError extends Error {
  constructor(readonly code: "credential_missing" | "credential_invalid" | "needs_runtime_key_verification" | "unsafe_credential_path" | "target_unavailable" | "runtime_connection_unsupported" | "trust_cache_busy") {
    super(code);
    this.name = "TargetCredentialError";
  }
}

const MAX_KEY_BYTES = 8192;
const MAX_HOSTS_BYTES = 4096;
const MAX_DOCUMENT_BYTES = 16384; // Existing CredentialStore's bounded value, not a second vault.
const refSchema = z.string().regex(/^ssh-target:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
const documentSchema = z.object({
  schemaVersion: z.literal(1), kind: z.literal("ssh-target"), targetId: targetIdSchema,
  ref: refSchema, generation: z.literal(1), configVersion: targetRevisionSchema,
  configDigest: z.string().regex(/^[0-9a-f]{64}$/u), secret: z.string().max(MAX_KEY_BYTES),
  knownHosts: z.string().max(MAX_HOSTS_BYTES), acceptNewConfirmed: z.boolean(),
}).strict();
type TargetCredentialDocument = z.output<typeof documentSchema>;

function invalid(): never { throw new TargetCredentialError("credential_invalid"); }
function boundedText(value: unknown, maximum: number): string {
  if (typeof value !== "string" || Buffer.byteLength(value) > maximum) return invalid();
  return value.replace(/\r\n/gu, "\n").trim();
}
function base64(value: string): Buffer {
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) return invalid();
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64").replace(/=+$/u, "") !== value.replace(/=+$/u, "")) return invalid();
  return bytes;
}
class SshReader {
  offset = 0;
  constructor(readonly bytes: Buffer) {}
  uint(): number {
    if (this.offset + 4 > this.bytes.length) return invalid();
    const value = this.bytes.readUInt32BE(this.offset); this.offset += 4; return value;
  }
  string(): Buffer {
    const size = this.uint();
    if (this.offset + size > this.bytes.length) return invalid();
    const value = this.bytes.subarray(this.offset, this.offset + size); this.offset += size; return value;
  }
  end(): void { if (this.offset !== this.bytes.length) invalid(); }
}

/** Bounded noninteractive key framing, NOT proof of remote login or key ownership. */
export function normalizeTargetPrivateKey(value: unknown): string {
  const text = boundedText(value, MAX_KEY_BYTES);
  const match = /^-----BEGIN (OPENSSH PRIVATE KEY|RSA PRIVATE KEY|EC PRIVATE KEY|PRIVATE KEY)-----\n([A-Za-z0-9+/=\n]+)\n-----END \1-----$/u.exec(text);
  if (!match) return invalid();
  const bytes = base64(match[2]!.replace(/\n/gu, ""));
  if (match[1] === "OPENSSH PRIVATE KEY") {
    const magic = Buffer.from("openssh-key-v1\0");
    if (!bytes.subarray(0, magic.length).equals(magic)) return invalid();
    const reader = new SshReader(bytes.subarray(magic.length));
    if (reader.string().toString() !== "none" || reader.string().toString() !== "none" || reader.string().length !== 0 || reader.uint() !== 1) return invalid();
    if (reader.string().length === 0) return invalid();
    const privateBlock = new SshReader(reader.string()); reader.end();
    if (privateBlock.uint() !== privateBlock.uint() || !/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521))$/u.test(privateBlock.string().toString()) ||
      privateBlock.offset >= privateBlock.bytes.length) return invalid();
  } else {
    // PEM parser is in-process; encrypted PEM is excluded by the framing above.
    try { createPrivateKey({ key: text, format: "pem" }); } catch { return invalid(); }
  }
  return text;
}

/** Deliberately bounded known_hosts subset: literal target names, ordinary keys.
 * Wildcards, hashed names, CA/revocation markers and certificates are not accepted.
 * The caller can configure fingerprints instead and await the Runtime verifier. */
export function normalizeTargetKnownHosts(value: unknown, target: Pick<ExecutionTargetConfig, "host" | "port" | "hostKeyFingerprints">): string {
  const text = boundedText(value, MAX_HOSTS_BYTES);
  if (!text || /[^\x09\x0a\x20-\x7e]/u.test(text)) return invalid();
  const hostToken = target.port === 22 ? target.host : `[${target.host}]:${target.port}`;
  let matching = false;
  for (const line of text.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const [hosts, kind, encoded] = line.trim().split(/\s+/u);
    if (!hosts || !kind || !encoded || !/^[A-Za-z0-9.,:\[\]-]+$/u.test(hosts)) return invalid();
    const blob = base64(encoded);
    const reader = new SshReader(blob);
    if (reader.string().toString() !== kind) return invalid();
    if (kind === "ssh-ed25519") {
      if (reader.string().length !== 32) return invalid();
    } else if (kind === "ssh-rsa") {
      if (reader.string().length === 0 || reader.string().length < 128) return invalid();
    } else if (/^ecdsa-sha2-nistp(?:256|384|521)$/u.test(kind)) {
      if (reader.string().toString() !== kind.slice("ecdsa-sha2-".length) || reader.string().length < 32) return invalid();
    } else return invalid();
    reader.end();
    if (hosts.toLowerCase().split(",").includes(hostToken)) {
      matching = true;
      const fingerprint = `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/u, "")}`;
      if (target.hostKeyFingerprints.length && !target.hostKeyFingerprints.includes(fingerprint)) return invalid();
    }
  }
  if (!matching) return invalid();
  return text;
}

export function targetCredentialDocument(config: ExecutionTargetConfig, configVersion: number, secret: string, knownHosts: string, acceptNewConfirmed: boolean): string {
  const document = documentSchema.parse({ schemaVersion: 1, kind: "ssh-target", targetId: config.targetId,
    ref: config.credentialRef, generation: 1, configVersion, configDigest: executionTargetConfigDigest(config),
    secret: normalizeTargetPrivateKey(secret), knownHosts: knownHosts ? normalizeTargetKnownHosts(knownHosts, config) : "", acceptNewConfirmed });
  if (config.hostKeyPolicy === "accept-new" && !acceptNewConfirmed) return invalid();
  const text = JSON.stringify(document);
  if (Buffer.byteLength(text) > MAX_DOCUMENT_BYTES) return invalid();
  return text;
}

export function readTargetCredential(credentials: CredentialStore, target: ExecutionTarget): TargetCredentialDocument {
  let entry;
  try { entry = credentials.getDingTalkSecret(target.credentialRef); }
  catch (error) {
    throw new TargetCredentialError(error instanceof Error && error.message.endsWith(" is unavailable") ? "credential_missing" : "credential_invalid");
  }
  try {
    if (Buffer.byteLength(entry.value) > MAX_DOCUMENT_BYTES || entry.generation !== 1) return invalid();
    const document = documentSchema.parse(JSON.parse(entry.value));
    if (document.ref !== target.credentialRef || document.targetId !== target.targetId || document.configVersion !== target.configVersion ||
      document.configDigest !== executionTargetConfigDigest(target) ||
      (document.knownHosts ? target.knownHostsRef !== target.credentialRef : target.knownHostsRef !== undefined) ||
      (target.hostKeyPolicy === "accept-new" && !document.acceptNewConfirmed)) return invalid();
    normalizeTargetPrivateKey(document.secret);
    if (document.knownHosts) normalizeTargetKnownHosts(document.knownHosts, target);
    return document;
  } catch { return invalid(); }
}

/** Host-private structural counterpart of Runtime's RemoteSshConnection. Never a public DTO. */
export interface RemoteSshConnection {
  targetId: string; configVersion: number; host: string; user: string; port: number;
  identityFile: string; knownHostsFile: string; knownHostsVerified: true;
  hostKeyPolicy: "strict" | "accept-new"; defaultCwd: string;
  limits: { timeoutMs: number; maxOutputBytes: number };
}

function unsafe(): never { throw new TargetCredentialError("unsafe_credential_path"); }
function sameInode(left: Pick<Stats, "dev" | "ino">, right: Pick<Stats, "dev" | "ino">): boolean { return left.dev === right.dev && left.ino === right.ino; }
function privateMode(stat: Stats, mode: number): boolean {
  return typeof process.getuid === "function" && stat.uid === process.getuid() && (stat.mode & 0o7777) === mode;
}
interface DirectorySnapshot { path: string; stat: Stats; private: boolean }
function checkDirectories(chain: DirectorySnapshot[]): void {
  for (const item of chain) {
    const stat = lstatSync(item.path);
    if (!stat.isDirectory() || !sameInode(stat, item.stat) || (item.private && !privateMode(stat, 0o700))) unsafe();
  }
}
function assertPrivateFile(fd: number, filename: string): Stats {
  const stat = fstatSync(fd);
  const named = lstatSync(filename);
  if (!stat.isFile() || !privateMode(stat, 0o600) || stat.nlink !== 1 || !named.isFile() || !sameInode(stat, named)) return unsafe();
  return stat;
}
function readPrivateFile(fd: number, filename: string, maximum: number): Buffer {
  const stat = assertPrivateFile(fd, filename);
  if (stat.size > maximum) return unsafe();
  const bytes = Buffer.alloc(stat.size);
  if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length || assertPrivateFile(fd, filename).size !== bytes.length) return unsafe();
  return bytes;
}
const inodeSchema = z.object({ dev: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), ino: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict();
const tofuCacheSchema = z.object({
  schemaVersion: z.literal(1), kind: z.literal("ssh-target-tofu-cache"), ref: refSchema,
  targetId: targetIdSchema, configVersion: targetRevisionSchema,
  identityFile: inodeSchema, knownHostsFile: inodeSchema, digest: z.string().regex(/^[0-9a-f]{64}$/u).nullable(),
}).strict();
type TofuCache = z.output<typeof tofuCacheSchema>;
const MAX_CACHE_BYTES = 2048;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const createFlags = constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
function inode(stat: Stats): { dev: number; ino: number } { return { dev: stat.dev, ino: stat.ino }; }
function digest(bytes: Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }

/** Exclusive, non-waiting cooperative lock. Never steal a stale/unknown lock. */
function withTofuLock<T>(directory: string, chain: DirectorySnapshot[], operation: () => T): T {
  checkDirectories(chain);
  const path = join(directory, ".tofu-lock");
  let fd: number;
  try { fd = openSync(path, createFlags, 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const stat = lstatSync(path);
    if (!stat.isFile() || !privateMode(stat, 0o600) || stat.nlink !== 1) return unsafe();
    throw new TargetCredentialError("trust_cache_busy");
  }
  try { assertPrivateFile(fd, path); checkDirectories(chain); return operation(); }
  finally {
    try { checkDirectories(chain); assertPrivateFile(fd, path); unlinkSync(path); }
    finally { closeSync(fd); }
  }
}

/** Publish complete metadata atomically, while holding the per-generation lock.
 * The first publication is no-replace; pinning replaces only the inspected metadata.
 * This metadata is a trust-cache receipt, not another store of credential material. */
function publishTofuCache(directory: string, chain: DirectorySnapshot[], cache: TofuCache, previous: { fd: number; bytes: Buffer } | null): void {
  const path = join(directory, "tofu-state.json");
  const temporary = join(directory, `.tofu-state-${randomUUID()}.tmp`);
  const bytes = Buffer.from(JSON.stringify(tofuCacheSchema.parse(cache)));
  if (bytes.length > MAX_CACHE_BYTES) return unsafe();
  checkDirectories(chain);
  const fd = openSync(temporary, createFlags, 0o600);
  try {
    assertPrivateFile(fd, temporary);
    writeFileSync(fd, bytes); fsyncSync(fd);
    checkDirectories(chain);
    if (previous === null) {
      linkSync(temporary, path); // Atomic no-replace initial receipt.
      unlinkSync(temporary);
    } else {
      if (!readPrivateFile(previous.fd, path, MAX_CACHE_BYTES).equals(previous.bytes)) return unsafe();
      renameSync(temporary, path); // Atomic unlearned -> pinned transition.
    }
    checkDirectories(chain);
  } finally {
    try {
      // Only remove the temporary inode we created, never a substituted path.
      let stat: Stats | undefined;
      try { stat = lstatSync(temporary); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (stat) { if (!stat.isFile() || !sameInode(stat, fstatSync(fd))) unsafe(); unlinkSync(temporary); }
    } finally { closeSync(fd); }
  }
}

/** TOFU is explicitly accepted first-key trust, NOT verified-first-connection security.
 * Only a cache created here with an empty dedicated file may learn. Its first observed
 * valid target-only rows are pinned; later commands may reuse, never expand, that trust.
 * Strict and preseeded profiles never enter this branch. Missing/corrupt receipts or
 * interrupted initialization fail closed until explicit profile reconfiguration. */
function materializeTofu(directory: string, chain: DirectorySnapshot[], newGeneration: boolean, target: ExecutionTarget, document: TargetCredentialDocument): { identityFile: string; knownHostsFile: string } {
  return withTofuLock(directory, chain, () => {
    const files = { identityFile: join(directory, "identity"), knownHostsFile: join(directory, "known_hosts") };
    const metadataPath = join(directory, "tofu-state.json");
    const descriptors: number[] = [];
    const open = (path: string, flags: number): number => {
      const fd = openSync(path, flags, 0o600); descriptors.push(fd); assertPrivateFile(fd, path); return fd;
    };
    try {
      let cache: TofuCache | undefined;
      let previous: { fd: number; bytes: Buffer } | null = null;
      if (!newGeneration) {
        const fd = open(metadataPath, readFlags);
        const bytes = readPrivateFile(fd, metadataPath, MAX_CACHE_BYTES);
        cache = tofuCacheSchema.parse(JSON.parse(bytes.toString("utf8")));
        if (cache.ref !== document.ref || cache.targetId !== target.targetId || cache.configVersion !== target.configVersion) return unsafe();
        previous = { fd, bytes };
      }
      checkDirectories(chain);
      const identity = open(files.identityFile, newGeneration ? createFlags : readFlags);
      const hosts = open(files.knownHostsFile, newGeneration ? createFlags : readFlags);
      const expectedKey = Buffer.from(document.secret.trim() + "\n");
      if (newGeneration) writeFileSync(identity, expectedKey);
      if (!readPrivateFile(identity, files.identityFile, MAX_KEY_BYTES + 1).equals(expectedKey)) return unsafe();
      const hostBytes = readPrivateFile(hosts, files.knownHostsFile, MAX_HOSTS_BYTES);
      if (cache === undefined) {
        if (hostBytes.length !== 0) return unsafe();
        cache = { schemaVersion: 1, kind: "ssh-target-tofu-cache", ref: document.ref, targetId: target.targetId,
          configVersion: target.configVersion, identityFile: inode(fstatSync(identity)), knownHostsFile: inode(fstatSync(hosts)), digest: null };
        publishTofuCache(directory, chain, cache, null);
      } else {
        if (!sameInode(cache.identityFile, fstatSync(identity)) || !sameInode(cache.knownHostsFile, fstatSync(hosts))) return unsafe();
        if (cache.digest === null && hostBytes.length > 0) {
          const text = normalizeTargetKnownHosts(hostBytes.toString("utf8"), target);
          const token = target.port === 22 ? target.host : `[${target.host}]:${target.port}`;
          if (text.split("\n").some((line) => line.trim() && !line.trim().startsWith("#") && line.trim().split(/\s+/u)[0]?.toLowerCase() !== token)) return unsafe();
          cache = { ...cache, digest: digest(hostBytes) };
          publishTofuCache(directory, chain, cache, previous);
        } else if (cache.digest !== null && cache.digest !== digest(hostBytes)) return unsafe();
      }
      // Recheck the same file inodes/content after publication; never return a DTO
      // if authorized SSH or another local writer changed them during pinning.
      if (!readPrivateFile(hosts, files.knownHostsFile, MAX_HOSTS_BYTES).equals(hostBytes) ||
        !readPrivateFile(identity, files.identityFile, MAX_KEY_BYTES + 1).equals(expectedKey)) return unsafe();
      checkDirectories(chain);
      return files;
    } finally { for (const fd of descriptors) closeSync(fd); }
  });
}

function materialize(root: string, target: ExecutionTarget, document: TargetCredentialDocument): { identityFile: string; knownHostsFile: string } {
  const { ref, secret, knownHosts } = document;
  try {
    // Also avoid OpenSSH path expansion/list syntax. Never repair an existing directory's mode.
    if (!isAbsolute(root) || root !== resolve(root) || /[\s%$"'\\\u0000-\u001f\u007f]/u.test(root)) return unsafe();
    const chain: DirectorySnapshot[] = [];
    let path = parse(root).root;
    for (const part of root.slice(path.length).split("/").filter(Boolean)) {
      path = join(path, part);
      const stat = lstatSync(path);
      if (!stat.isDirectory()) return unsafe();
      chain.push({ path, stat, private: path === root });
    }
    if (!chain.length) return unsafe();
    checkDirectories(chain);
    let newGeneration = false;
    for (const part of ["ssh-target-credentials", createHash("sha256").update(ref).digest("hex")]) {
      checkDirectories(chain);
      path = join(path, part);
      newGeneration = false;
      try { mkdirSync(path, { mode: 0o700 }); newGeneration = true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      const stat = lstatSync(path);
      if (!stat.isDirectory() || !privateMode(stat, 0o700)) return unsafe();
      chain.push({ path, stat, private: true });
    }
    if (target.hostKeyPolicy === "accept-new" && document.acceptNewConfirmed && !knownHosts) {
      return materializeTofu(path, chain, newGeneration, target, document);
    }
    const files = { identityFile: join(path, "identity"), knownHostsFile: join(path, "known_hosts") };
    const opened: Array<{ fd: number; filename: string; contents: Buffer }> = [];
    try {
      for (const [filename, text] of [[files.identityFile, secret.trim() + "\n"], [files.knownHostsFile, knownHosts ? knownHosts.trim() + "\n" : ""]] as const) {
        checkDirectories(chain);
        let fd: number;
        let created = false;
        try {
          fd = openSync(filename, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          created = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        }
        opened.push({ fd, filename, contents: Buffer.from(text) });
        assertPrivateFile(fd, filename);
        checkDirectories(chain);
        if (created) writeFileSync(fd, text, "utf8");
      }
      // Keep both descriptors open until the final content/inode checks. Reads are
      // bounded even if another same-UID process grows a file during inspection.
      for (const { fd, filename, contents } of opened) {
        if (assertPrivateFile(fd, filename).size !== contents.length) return unsafe();
        const actual = Buffer.alloc(contents.length);
        if (readSync(fd, actual, 0, actual.length, 0) !== actual.length || !actual.equals(contents)) return unsafe();
        if (assertPrivateFile(fd, filename).size !== contents.length) return unsafe();
      }
      checkDirectories(chain);
      return files;
    } finally { for (const { fd } of opened) closeSync(fd); }
  } catch (error) {
    if (error instanceof TargetCredentialError && error.code === "trust_cache_busy") throw error;
    return unsafe();
  }
}

/** Preserve a verified first-use host key when the owner edits the same SSH
 * endpoint. Read through the same private-file and TOFU validation as Runtime. */
export function learnedTargetKnownHosts(dependencies: TargetAdminDependencies, target: ExecutionTarget): string {
  const document = readTargetCredential(dependencies.credentials, target);
  if (document.knownHosts || target.hostKeyPolicy !== "accept-new") return document.knownHosts;
  const files = materialize(dependencies.paths.root, target, document);
  const fd = openSync(files.knownHostsFile, readFlags);
  try {
    const bytes = readPrivateFile(fd, files.knownHostsFile, MAX_HOSTS_BYTES);
    materialize(dependencies.paths.root, target, document);
    return bytes.length ? normalizeTargetKnownHosts(bytes.toString("utf8"), target) : "";
  } finally { closeSync(fd); }
}

/** PRIVATE host/Runtime adapter. The caller separately validates task grants and binding revisions.
 * This prepares policy material; it never attests network connectivity or remote OS enforcement.
 * Account-private directories + no-follow leaf opens fence other accounts, not a hostile same-UID
 * process replacing paths after return. Runtime must consume promptly and keep its own use boundary. */
export class TargetConnectionResolver {
  readonly #dependencies: TargetAdminDependencies;
  constructor(dependencies: TargetAdminDependencies) { this.#dependencies = dependencies; }

  resolveConnection(targetId: string, expectedConfigVersion: number): RemoteSshConnection {
    if (!targetIdSchema.safeParse(targetId).success || !targetRevisionSchema.safeParse(expectedConfigVersion).success) {
      throw new TargetCredentialError("target_unavailable");
    }
    const { registry, credentials, paths } = this.#dependencies;
    const target = registry.getTarget(targetId);
    if (!target || !target.enabled) throw new TargetCredentialError("target_unavailable");
    if (target.configVersion !== expectedConfigVersion) throw new TargetRevisionConflictError("target revision conflict");
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u.test(target.user)) throw new TargetCredentialError("runtime_connection_unsupported");
    const document = readTargetCredential(credentials, target);
    if (target.hostKeyPolicy === "strict" && !document.knownHosts) throw new TargetCredentialError("needs_runtime_key_verification");
    const files = materialize(paths.root, target, document);
    const current = registry.getTarget(targetId);
    if (!current || !current.enabled || current.configVersion !== expectedConfigVersion) throw new TargetRevisionConflictError("target revision conflict");
    return { targetId, configVersion: target.configVersion, host: target.host, user: target.user, port: target.port,
      ...files, knownHostsVerified: true, hostKeyPolicy: target.hostKeyPolicy, defaultCwd: target.defaultCwd,
      // Current Runtime transport ceilings; never widen the owner's configured limits.
      limits: { timeoutMs: Math.min(target.limits.timeoutMs, 600_000), maxOutputBytes: Math.min(target.limits.maxOutputBytes, 1_048_576) } };
  }
}
