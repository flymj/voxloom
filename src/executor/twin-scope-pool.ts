import { createHash } from "node:crypto";
import { z } from "zod";
import { Database } from "bun:sqlite";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname, normalize } from "node:path";

const identifier = z.string().min(1).max(1024).refine(value => !value.includes("\0"));
export const twinExecutionScopeSchema = z.object({
  owner: identifier, organization: identifier, subject: identifier, generation: z.number().int().positive().safe(),
  conversation: identifier, shareFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  agentOwner: identifier, agentId: identifier, agentRevision: z.number().int().nonnegative().safe(),
}).strict();
export type TwinExecutionScope = z.infer<typeof twinExecutionScopeSchema>;

/** Versioned and ordered; field boundaries cannot collide, and no caller-supplied digest is authority. */
export function twinScopeDigest(input: TwinExecutionScope): string {
  const scope = twinExecutionScopeSchema.parse(input);
  return createHash("sha256").update(JSON.stringify(["twin-execution-scope-v1", scope.owner, scope.organization,
    scope.subject, scope.generation, scope.conversation, scope.shareFingerprint, scope.agentOwner, scope.agentId,
    scope.agentRevision])).digest("hex");
}

const path = z.string().min(2).max(1024).refine(value => value.startsWith("/") && value === normalize(value) && !value.endsWith("/") && !value.includes("\0"));
const hex = z.string().regex(/^[a-f0-9]{64}$/u);
export const twinDomainSchema = z.object({
  incarnation: identifier, scopeDigest: hex, configDigest: hex, uid: z.number().int().positive().safe(), gid: z.number().int().positive().safe(),
  root: path, link: path, adminSecret: path, executorSecret: path, secretDigest: hex,
}).strict();
export type TwinDomain = z.infer<typeof twinDomainSchema>;
export const twinScopeEntrySchema = twinDomainSchema.extend({ scope: twinExecutionScopeSchema, executable: path,
  unit: z.string().regex(/^[a-zA-Z0-9_.@-]+\.service$/u), unitPath: path }).strict()
  .refine(entry => twinScopeDigest(entry.scope) === entry.scopeDigest);
export type TwinScopeEntry = z.infer<typeof twinScopeEntrySchema>;
export function twinEntryDigest(entry: Omit<TwinScopeEntry, "configDigest">): string {
  return createHash("sha256").update(JSON.stringify(["twin-executor-entry-v1", twinScopeDigest(entry.scope), entry.incarnation,
    entry.uid, entry.gid, entry.root, entry.link, entry.adminSecret, entry.executorSecret, entry.secretDigest,
    entry.executable, entry.unit, entry.unitPath])).digest("hex");
}
const twinScopeConfigSchema = z.object({ version: z.literal(1), executors: z.array(twinScopeEntrySchema).max(256) }).strict();
export function parseTwinScopeConfig(value: unknown): z.infer<typeof twinScopeConfigSchema> {
  const config = twinScopeConfigSchema.parse(value);
  if (config.executors.some(entry => entry.configDigest !== twinEntryDigest(entry))) throw new Error("twin_config_digest_mismatch");
  if (new Set(config.executors.map(entry => entry.incarnation)).size !== config.executors.length
    || new Set(config.executors.map(entry => entry.scopeDigest)).size !== config.executors.length) throw new Error("twin_scope_duplicate");
  return config;
}
type DomainRow = { incarnation: string; data: string; retired: number };
const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** Explicit initialization only; caller must place this in a private admin-owned directory. */
export function openTwinDomainRegistry(file: string, options: { initialize?: boolean } = {}) {
  const directory = lstatSync(dirname(file));
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0) throw new Error("twin_registry_unsafe");
  const marker = `${file}.provisioned`;
  if (options.initialize) {
    try { lstatSync(marker); throw new Error("twin_registry_exists"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    // Exclusive database creation precedes marker creation. Existing data can never be authorized by a failed init.
    const fd = openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    closeSync(fd);
  }
  if (!options.initialize) {
    const markerFd = openSync(marker, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const st = fstatSync(markerFd);
      if (!st.isFile() || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0 || st.size !== 25 || readFileSync(markerFd, "utf8") !== "voxloom-twin-registry-v1\n") throw new Error("twin_registry_unsafe");
    } finally { closeSync(markerFd); }
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new Error("twin_registry_unsafe");
  const db = new Database(file, { readwrite: true });
  try {
    if (options.initialize) db.exec("CREATE TABLE domains (incarnation TEXT PRIMARY KEY, data TEXT NOT NULL, retired INTEGER NOT NULL CHECK(retired IN (0,1)))");
    db.query("SELECT incarnation,data,retired FROM domains LIMIT 1").all();
    if (options.initialize) {
      const markerFd = openSync(marker, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { writeSync(markerFd, "voxloom-twin-registry-v1\n"); fsyncSync(markerFd); } finally { closeSync(markerFd); }
      const dirFd = openSync(dirname(file), constants.O_RDONLY);
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    }
  } catch (error) { db.close(); throw error; }
  const rows = () => db.query<DomainRow, []>("SELECT incarnation,data,retired FROM domains ORDER BY incarnation").all();
  const domains = () => rows().map(row => {
    const entry = twinScopeEntrySchema.parse(JSON.parse(row.data));
    if (entry.incarnation !== row.incarnation || entry.configDigest !== twinEntryDigest(entry) || (row.retired !== 0 && row.retired !== 1)) throw new Error("twin_registry_invalid");
    return { ...entry, retired: row.retired === 1 };
  });
  return {
    domains,
    reconcile(input: readonly TwinScopeEntry[]) {
      // A malformed candidate must not retire anything.
      const candidates = parseTwinScopeConfig({ version: 1, executors: input }).executors;
      db.exec("BEGIN IMMEDIATE");
      try {
        const previous = domains();
        const nextIds = new Set<string>();
        for (const entry of candidates) {
          if (nextIds.has(entry.incarnation)) throw new Error("twin_domain_duplicate");
          nextIds.add(entry.incarnation);
          const same = previous.find(old => old.incarnation === entry.incarnation);
          if (same) {
            const { retired, ...saved } = same;
            if (retired || JSON.stringify(saved) !== JSON.stringify(entry)) throw new Error("twin_domain_reused");
          }
          for (const other of [...previous.filter(old => old.incarnation !== entry.incarnation), ...candidates.filter(old => old.incarnation !== entry.incarnation)]) {
            if (entry.uid === other.uid || entry.gid === other.gid || entry.secretDigest === other.secretDigest
              || [entry.root, entry.link, entry.adminSecret, entry.executorSecret].some(a => [other.root, other.link, other.adminSecret, other.executorSecret].some(b => overlaps(a, b)))) throw new Error("twin_domain_reused");
          }
        }
        if (new Set(candidates.map(entry => entry.scopeDigest)).size !== candidates.length) throw new Error("twin_scope_duplicate");
        for (const old of previous) if (!old.retired && !nextIds.has(old.incarnation)) db.query("UPDATE domains SET retired=1 WHERE incarnation=?").run(old.incarnation);
        for (const entry of candidates) if (!previous.some(old => old.incarnation === entry.incarnation)) db.query("INSERT INTO domains VALUES(?,?,0)").run(entry.incarnation, JSON.stringify(entry));
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
    close() { db.close(); },
  };
}
