import { randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

import { agentSkillRefSchema } from "../domain.ts";
import { inspectAgentSkillPackage, MAX_DEPTH, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES } from "../skills/agent-skill-store.ts";

/**
 * Executor skill delivery (K3). The parent freezes, per run, the skill refs the executor may use (Agent-selected and
 * shared library skills) and the snapshot directory behind each; the executor fetches missing packages over the link,
 * recomputes the store digest and only then publishes them into `<executorRoot>/skill-cache/<digest>/<name>/`.
 * No path ever crosses the link: the executor names (digest, name) and the parent resolves them from its own registry.
 */

export type SkillFetchCode = "skill_fetch_denied" | "skill_fetch_mismatch" | "skill_fetch_failed";
export class SkillFetchError extends Error {
  constructor(readonly code: SkillFetchCode) { super(code); this.name = "SkillFetchError"; }
}

const skillOwnerWire = z.union([
  z.object({ kind: z.literal("platform") }).strict(),
  z.object({ kind: z.literal("account"), accountId: z.string().min(1).max(256) }).strict(),
]);
/** The trusted per-run skill record the parent sends with `run.dispatch`. References only; never paths. */
export const skillScopeWireSchema = z.object({
  agent: z.array(agentSkillRefSchema).max(64),
  extra: z.array(agentSkillRefSchema.extend({ origin: z.enum(["account_library", "group_grant"]), owner: skillOwnerWire, level: z.enum(["read", "write", "high"]).optional() }).strict()).max(256),
}).strict();
export type SkillScopeWire = z.infer<typeof skillScopeWireSchema>;

/** Multi-file pages stay well below the link frame limit; a single file may be 64 MiB and then rides its own page. */
export const SKILL_FETCH_PAGE_BYTES = 12 * 1024 * 1024;
const BASE64_FILE_MAX = Math.ceil(MAX_FILE_BYTES / 3) * 4 + 4;

export const skillFetchParamsSchema = z.object({
  digest: agentSkillRefSchema.shape.digest,
  name: agentSkillRefSchema.shape.name,
  cursor: z.number().int().min(0).max(MAX_FILES).default(0),
}).strict();
export const skillFetchResultSchema = z.object({
  files: z.array(z.object({
    path: z.string().min(1).max(1024),
    mode: z.number().int().min(0).max(0o777),
    base64: z.string().max(BASE64_FILE_MAX),
  }).strict()).max(MAX_FILES),
  /** Cursor for the next page; null when the package is complete. */
  next: z.number().int().min(1).max(MAX_FILES).nullable(),
}).strict();
export type SkillFetchPage = z.infer<typeof skillFetchResultSchema>;

export const skillSourceKey = (digest: string, name: string): string => `${digest}/${name}`;

interface ListedFile { absolute: string; relative: string; mode: number; size: number }

/** Lists a snapshot package: no symlinks or special files, store limits enforced. Deterministic order. */
function listPackage(directory: string): ListedFile[] {
  const files: ListedFile[] = [];
  let total = 0;
  const root = resolve(directory);
  if (lstatSync(root).isSymbolicLink() || realpathSync(root) !== root || !lstatSync(root).isDirectory()) throw new SkillFetchError("skill_fetch_failed");
  const walk = (current: string, prefix: string, depth: number): void => {
    if (depth > MAX_DEPTH) throw new SkillFetchError("skill_fetch_failed");
    for (const name of readdirSync(current).sort((a, b) => a.localeCompare(b, "en"))) {
      const absolute = join(current, name);
      const stat = lstatSync(absolute);
      const relative = prefix === "" ? name : `${prefix}/${name}`;
      if (stat.isSymbolicLink()) throw new SkillFetchError("skill_fetch_failed");
      if (stat.isDirectory()) { walk(absolute, relative, depth + 1); continue; }
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new SkillFetchError("skill_fetch_failed");
      total += stat.size;
      if (total > MAX_TOTAL_BYTES || files.length >= MAX_FILES) throw new SkillFetchError("skill_fetch_failed");
      files.push({ absolute, relative, mode: stat.mode & 0o777, size: stat.size });
    }
  };
  walk(root, "", 0);
  return files;
}

/** Parent side: one bounded page of the package at `directory`, starting at file index `cursor`. */
export function readSkillPackagePage(directory: string, cursor: number): SkillFetchPage {
  let listed: ListedFile[];
  try { listed = listPackage(directory); } catch { throw new SkillFetchError("skill_fetch_failed"); }
  if (cursor > listed.length) throw new SkillFetchError("skill_fetch_denied");
  const files: SkillFetchPage["files"] = [];
  let bytes = 0;
  let index = cursor;
  for (; index < listed.length; index += 1) {
    const file = listed[index]!;
    if (files.length > 0 && bytes + file.size > SKILL_FETCH_PAGE_BYTES) break;
    let content: Buffer;
    try {
      const fd = openSync(file.absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new SkillFetchError("skill_fetch_failed");
        content = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < content.length) {
          const count = readSync(fd, content, offset, content.length - offset, offset);
          if (count === 0) throw new SkillFetchError("skill_fetch_failed");
          offset += count;
        }
      } finally { closeSync(fd); }
    } catch { throw new SkillFetchError("skill_fetch_failed"); }
    bytes += content.byteLength;
    files.push({ path: file.relative, mode: file.mode, base64: content.toString("base64") });
  }
  return { files, next: index < listed.length ? index : null };
}

export interface SkillCacheOptions {
  /** `<executorRoot>/skill-cache`. */
  cacheRoot: string;
  /** Fetches one page of a package from the parent; throws SkillFetchError (denied) or any other error (failed). */
  fetchPage(ref: { name: string; digest: string }, cursor: number, runRef: string): Promise<SkillFetchPage>;
}

/** What one `ensure` did: `hit` found a verified package in the cache, `miss` fetched it over the link. `bytes` is the package size. */
export interface SkillFetchOutcome { name: string; digest: string; bytes: number; cache: "hit" | "miss" }
export interface SkillCache {
  /** Ensures `<cacheRoot>/<digest>/<name>/` exists with the exact digest; returns the digest root (the Runtime skill root). `observe` hears the outcome of a successful call. */
  ensure(ref: { name: string; digest: string }, runRef: string, observe?: (outcome: SkillFetchOutcome) => void): Promise<string>;
}

/** Total file bytes under a package directory (cache hits do not remember the size they were fetched with). */
function packageBytes(directory: string): number {
  let total = 0;
  try {
    for (const name of readdirSync(directory)) {
      const stat = lstatSync(join(directory, name));
      total += stat.isDirectory() ? packageBytes(join(directory, name)) : stat.isFile() ? stat.size : 0;
    }
  } catch { /* an unreadable entry does not change the outcome */ }
  return total;
}

const safeRelative = (path: string): string[] => {
  if (path.includes("\\") || path.includes("\0") || path.startsWith("/")) throw new SkillFetchError("skill_fetch_mismatch");
  const parts = path.split("/");
  if (parts.length > MAX_DEPTH + 1 || parts.some(part => part === "" || part === "." || part === "..")) throw new SkillFetchError("skill_fetch_mismatch");
  return parts;
};

/**
 * Executor side. A package is published only after its recomputed digest (the store's own recipe via
 * `inspectAgentSkillPackage`) equals the requested one; the directory is then immutable. A present directory is
 * re-verified once per process (cheap, small) and refetched when it no longer matches.
 */
export function createSkillCache(options: SkillCacheOptions): SkillCache {
  const verified = new Set<string>();
  const inflight = new Map<string, Promise<{ root: string; bytes: number; cache: "hit" | "miss" }>>();
  let root: string | null = null;
  const cacheRoot = (): string => {
    if (root === null) { mkdirSync(options.cacheRoot, { recursive: true, mode: 0o700 }); root = realpathSync(options.cacheRoot); }
    return root;
  };

  const matches = async (directory: string, ref: { name: string; digest: string }): Promise<boolean> => {
    try {
      const inspected = await inspectAgentSkillPackage(directory);
      return inspected.name === ref.name && inspected.digest === ref.digest;
    } catch { return false; }
  };

  const load = async (ref: { name: string; digest: string }, runRef: string): Promise<{ root: string; bytes: number; cache: "hit" | "miss" }> => {
    const base = cacheRoot();
    const digestRoot = join(base, ref.digest);
    const final = join(digestRoot, ref.name);
    const key = skillSourceKey(ref.digest, ref.name);
    let present = true;
    try { lstatSync(final); } catch { present = false; }
    if (present) {
      if (verified.has(key) || await matches(final, ref)) { verified.add(key); return { root: digestRoot, bytes: packageBytes(final), cache: "hit" }; }
      rmSync(final, { recursive: true, force: true });
    }
    const staging = join(base, ".staging", randomUUID());
    const staged = join(staging, ref.name);
    try {
      mkdirSync(staged, { recursive: true, mode: 0o700 });
      const seen = new Set<string>();
      const modes: Array<[string, number]> = [];
      let total = 0;
      let cursor = 0;
      for (;;) {
        let page: SkillFetchPage;
        try { page = skillFetchResultSchema.parse(await options.fetchPage(ref, cursor, runRef)); }
        catch (error) { throw error instanceof SkillFetchError ? error : new SkillFetchError("skill_fetch_failed"); }
        for (const file of page.files) {
          const parts = safeRelative(file.path);
          if (seen.has(file.path) || seen.size >= MAX_FILES) throw new SkillFetchError("skill_fetch_mismatch");
          seen.add(file.path);
          const content = Buffer.from(file.base64, "base64");
          total += content.byteLength;
          if (content.byteLength > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES) throw new SkillFetchError("skill_fetch_mismatch");
          const target = join(staged, ...parts);
          mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
          writeFileSync(target, content, { flag: "wx", mode: 0o600 });
          modes.push([target, file.mode]);
        }
        if (page.next === null) break;
        if (page.next <= cursor || page.files.length === 0) throw new SkillFetchError("skill_fetch_mismatch");
        cursor = page.next;
      }
      // Read-only copies; only the exec bits take part in the digest, so they are kept exactly.
      for (const [target, mode] of modes) chmodSync(target, (mode & 0o555) | 0o400);
      if (!await matches(staged, ref)) throw new SkillFetchError("skill_fetch_mismatch");
      mkdirSync(digestRoot, { recursive: true, mode: 0o700 });
      try { renameSync(staged, final); }
      catch (error) {
        // A concurrent identical publish won the race; accept it only if it verifies.
        if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "") || !await matches(final, ref)) throw new SkillFetchError("skill_fetch_failed");
      }
      verified.add(key);
      return { root: digestRoot, bytes: total, cache: "miss" };
    } finally { rmSync(staging, { recursive: true, force: true }); }
  };

  return {
    async ensure(ref, runRef, observe) {
      const key = skillSourceKey(ref.digest, ref.name);
      let running = inflight.get(key);
      if (running === undefined) {
        const started = load(ref, runRef).finally(() => inflight.delete(key));
        inflight.set(key, started);
        running = started;
      }
      const done = await running;
      try { observe?.({ name: ref.name, digest: ref.digest, bytes: done.bytes, cache: done.cache }); } catch { /* a trace sink never changes delivery */ }
      return done.root;
    },
  };
}
