/**
 * Pool of per-user dedicated executors (design §6A.3).
 *
 * `<platformRoot>/control/executor-pool.json`:
 *   { "version": 1, "executors": [ { "userId": "<uuid>", "linkDir": "/abs", "linkGroup": "name" | "linkGroupGid": 123, "secretFile": "/abs" } ] }
 * Written by the operator (root-owned install step or the admin account); the console only reads it. Any violation
 * empties the pool and yields a fixed reason code (never a path or a value), so nothing is half-loaded.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { z } from "zod";

export const EXECUTOR_POOL_FILE = "executor-pool.json";
export const MAX_POOL_ENTRIES = 64;
const MAX_POOL_BYTES = 64 * 1024;

export type ExecutorPoolReason =
  | "pool_unsafe" | "pool_invalid" | "pool_too_large" | "pool_duplicate_user" | "pool_duplicate_dir" | "pool_path_invalid";

const canonicalAbsolute = z.string().min(2).max(1024).refine((value) => value.startsWith("/") && value === normalize(value) && (value === "/" || !value.endsWith("/")) && !value.includes("\0"));
const entrySchema = z.object({
  userId: z.string().uuid(),
  linkDir: canonicalAbsolute,
  linkGroup: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/u).optional(),
  linkGroupGid: z.number().int().min(0).max(2 ** 31).optional(),
  secretFile: canonicalAbsolute,
}).strict().refine((entry) => (entry.linkGroup === undefined) !== (entry.linkGroupGid === undefined));
const poolSchema = z.object({ version: z.literal(1), executors: z.array(entrySchema) }).strict();
export type ExecutorPoolEntry = z.infer<typeof entrySchema>;
export type ExecutorPoolResult = { executors: ExecutorPoolEntry[]; reason: ExecutorPoolReason | null };

const EMPTY = (reason: ExecutorPoolReason | null): ExecutorPoolResult => ({ executors: [], reason });

export function readExecutorPool(platformRoot: string, options: { uid?: number } = {}): ExecutorPoolResult {
  const uid = options.uid ?? process.getuid?.() ?? -1;
  const path = join(platformRoot, "control", EXECUTOR_POOL_FILE);
  let text: string;
  try {
    let fd: number;
    try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch (error) {
      return (error as { code?: unknown } | null)?.code === "ENOENT" ? EMPTY(null) : EMPTY("pool_unsafe");
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== uid || (st.mode & 0o077) !== 0 || st.size > MAX_POOL_BYTES) return EMPTY("pool_unsafe");
      text = readFileSync(fd, "utf8");
    } finally { closeSync(fd); }
  } catch { return EMPTY("pool_unsafe"); }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return EMPTY("pool_invalid"); }
  // Count first so an oversized pool is reported as such even when its entries are otherwise fine.
  const count = (raw as { executors?: unknown } | null)?.executors;
  if (Array.isArray(count) && count.length > MAX_POOL_ENTRIES) return EMPTY("pool_too_large");
  const parsed = poolSchema.safeParse(raw);
  if (!parsed.success) {
    const pathInvalid = parsed.error.issues.some((issue) => issue.code === "custom" && (issue.path.at(-1) === "linkDir" || issue.path.at(-1) === "secretFile"));
    return EMPTY(pathInvalid ? "pool_path_invalid" : "pool_invalid");
  }
  const users = new Set<string>(), dirs = new Set<string>();
  for (const entry of parsed.data.executors) {
    if (users.has(entry.userId)) return EMPTY("pool_duplicate_user");
    if (dirs.has(entry.linkDir)) return EMPTY("pool_duplicate_dir");
    users.add(entry.userId); dirs.add(entry.linkDir);
  }
  return { executors: parsed.data.executors, reason: null };
}
