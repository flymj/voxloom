/** Operator-only, explicit in-place adoption. Services must be stopped before apply. No file data is changed. */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { executorWorkspaceScopeSchema, type ExecutorWorkspaceScope } from "../executor/workspace-bindings.ts";

const relativeFile = z.string().min(1).max(4096).refine(path => !isAbsolute(path) && !/[\\\u0000-\u001f\u007f]/u.test(path) && !/^[A-Za-z]:/u.test(path) && path.split("/").every(part => part !== "" && part !== "." && part !== ".."));
export const workspaceAdoptionManifestSchema = z.object({
    version: z.literal(1), executorRoot: z.string().min(1).max(4096),
    entries: z.array(z.object({ scope: executorWorkspaceScopeSchema, path: z.string().min(1).max(4096), files: z.array(z.object({ relativePath: relativeFile, sha256: z.string().regex(/^[a-f0-9]{64}$/u) }).strict()).max(100_000) }).strict()).max(10_000),
    blocked: z.array(z.object({ scope: executorWorkspaceScopeSchema, reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u).optional() }).strict()).max(10_000),
}).strict();
export type WorkspaceAdoptionManifest = z.infer<typeof workspaceAdoptionManifestSchema>;
export interface WorkspaceAdoptionOptions { apply?: boolean; servicesStopped?: boolean; maxHashBytes?: number }
export interface WorkspaceAdoptionResult { mode: "dry_run" | "applied"; entries: number; blocked: number; verifiedFiles: number }
const FAILURES = ["manifest_invalid", "path_invalid", "digest_mismatch", "file_changed", "conflict", "database_invalid", "services_must_be_stopped", "hash_limit", "apply_failed"] as const;
export type WorkspaceAdoptionErrorCode = `workspace_adoption_${typeof FAILURES[number]}`;
function fail(code: typeof FAILURES[number]): never { throw new Error(`workspace_adoption_${code}`); }
/** Same versioned tuple identity used by ExecutorWorkspaceBindings. */
function scopeId(scope: ExecutorWorkspaceScope): string { return createHash("sha256").update(JSON.stringify([scope.version, scope.accountId, scope.agentOwnerId, scope.agentId, scope.contextKey])).digest("hex"); }
function ancestors(path: string): void {
    let current = path;
    for (;;) {
        try { const stat = lstatSync(current); if (stat.isSymbolicLink()) fail("path_invalid"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        if (current === dirname(current)) break;
        current = dirname(current);
    }
}
function canonicalDirectory(path: string): void {
    if (!isAbsolute(path) || path !== resolve(path) || /[\u0000-\u001f\u007f]/u.test(path)) fail("path_invalid");
    try { ancestors(path); if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) fail("path_invalid"); }
    catch { fail("path_invalid"); }
}
function contained(root: string, path: string): boolean { const suffix = relative(root, path); return suffix !== "" && suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix); }
function overlap(a: string, b: string): boolean { return a === b || contained(a, b) || contained(b, a); }
interface BindingRow { scope_id: string; physical_path: string }
function existing(db: Database): BindingRow[] {
    try { return db.query<BindingRow, []>("SELECT scope_id,physical_path FROM workspace_bindings").all(); }
    catch { return fail("database_invalid"); }
}
function conflicts(manifest: WorkspaceAdoptionManifest, rows: BindingRow[]): void {
    const ids = new Set<string>();
    for (const entry of manifest.entries) {
        const id = scopeId(entry.scope); if (ids.has(id)) fail("conflict"); ids.add(id);
        for (const row of rows) if ((row.scope_id === id && row.physical_path !== entry.path) || (row.scope_id !== id && overlap(row.physical_path, entry.path))) fail("conflict");
    }
    for (const block of manifest.blocked) { const id = scopeId(block.scope); if (ids.has(id)) fail("conflict"); ids.add(id); }
    for (let i = 0; i < manifest.entries.length; i++) for (let j = i + 1; j < manifest.entries.length; j++) if (overlap(manifest.entries[i]!.path, manifest.entries[j]!.path)) fail("conflict");
}
function validatePaths(manifest: WorkspaceAdoptionManifest): void {
    canonicalDirectory(manifest.executorRoot);
    const root = join(manifest.executorRoot, "workspaces");
    for (const entry of manifest.entries) {
        canonicalDirectory(entry.path);
        const suffix = relative(root, entry.path);
        if (!contained(root, entry.path) || suffix.split(sep).length < 2) fail("path_invalid");
        const paths = new Set<string>();
        for (const file of entry.files) { if (paths.has(file.relativePath)) fail("manifest_invalid"); paths.add(file.relativePath); }
    }
    const database = join(manifest.executorRoot, "workspace-bindings.sqlite");
    ancestors(database);
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        const path = database + suffix;
        // Sidecar symlinks are also refused before SQLite can open them.
        try { const stat = lstatSync(path); if (!stat.isFile() || stat.isSymbolicLink()) fail("path_invalid"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
}
function verifyFiles(manifest: WorkspaceAdoptionManifest, maxHashBytes: number): number {
    let total = 0, files = 0;
    for (const entry of manifest.entries) {
        canonicalDirectory(entry.path);
        for (const expected of entry.files) {
            const path = join(entry.path, ...expected.relativePath.split("/")); let descriptor: number | null = null;
            try {
                ancestors(path);
                const stat = lstatSync(path);
                if (!stat.isFile() || stat.isSymbolicLink()) fail("path_invalid");
                if (total + stat.size > maxHashBytes) fail("hash_limit");
                descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
                const before = fstatSync(descriptor);
                if (before.ino !== stat.ino || before.dev !== stat.dev || !before.isFile()) fail("file_changed");
                const digest = createHash("sha256"), buffer = Buffer.alloc(64 * 1024); let size = 0;
                for (;;) { const read = readSync(descriptor, buffer, 0, buffer.length, null); if (read === 0) break; total += read; size += read; if (total > maxHashBytes) fail("hash_limit"); digest.update(buffer.subarray(0, read)); }
                const after = fstatSync(descriptor);
                if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || size !== before.size) fail("file_changed");
                if (digest.digest("hex") !== expected.sha256) fail("digest_mismatch");
                files++;
            } catch (error) {
                if (error instanceof Error && error.message.startsWith("workspace_adoption_")) throw error;
                fail("path_invalid");
            } finally { if (descriptor !== null) closeSync(descriptor); }
        }
    }
    return files;
}
/** Dry-run is the default. All hashes and conflicts are checked before opening a writable database. */
export function adoptWorkspaceManifest(input: unknown, options: WorkspaceAdoptionOptions = {}): WorkspaceAdoptionResult {
    const parsed = workspaceAdoptionManifestSchema.safeParse(input); if (!parsed.success) fail("manifest_invalid");
    const manifest = parsed.data, maxHashBytes = options.maxHashBytes ?? 16 * 1024 * 1024 * 1024;
    if (!Number.isSafeInteger(maxHashBytes) || maxHashBytes < 1) fail("manifest_invalid");
    if (options.apply && options.servicesStopped !== true) fail("services_must_be_stopped");
    validatePaths(manifest);
    const databasePath = join(manifest.executorRoot, "workspace-bindings.sqlite"); let reader: Database | null = null;
    try {
        if (existsSync(databasePath)) { reader = new Database(databasePath, { readonly: true, strict: true }); reader.exec("BEGIN"); conflicts(manifest, existing(reader)); reader.exec("COMMIT"); }
        else conflicts(manifest, []);
    } catch (error) { if (error instanceof Error && error.message.startsWith("workspace_adoption_")) throw error; fail("database_invalid"); }
    finally { reader?.close(); }
    const verifiedFiles = verifyFiles(manifest, maxHashBytes);
    if (!options.apply) return { mode: "dry_run", entries: manifest.entries.length, blocked: manifest.blocked.length, verifiedFiles };
    let db: Database | null = null;
    try {
        validatePaths(manifest);
        db = new Database(databasePath, { create: true, strict: true }); chmodSync(databasePath, 0o600);
        const writer = db;
        // One connection and one immediate transaction provide all-or-nothing batch semantics. SQL mirrors bindings.adopt/block.
        writer.transaction(() => {
            writer.exec("CREATE TABLE IF NOT EXISTS workspace_bindings (scope_id TEXT PRIMARY KEY, physical_path TEXT NOT NULL UNIQUE, origin TEXT NOT NULL, created_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS blocked_workspaces (scope_id TEXT PRIMARY KEY, reason TEXT NOT NULL)");
            validatePaths(manifest); conflicts(manifest, existing(writer)); verifyFiles(manifest, maxHashBytes);
            for (const entry of manifest.entries) {
                const id = scopeId(entry.scope);
                writer.query("INSERT OR IGNORE INTO workspace_bindings VALUES (?,?,?,?)").run(id, entry.path, "adopted", Date.now());
                writer.query("DELETE FROM blocked_workspaces WHERE scope_id=?").run(id);
            }
            for (const block of manifest.blocked) writer.query("INSERT INTO blocked_workspaces VALUES (?,?) ON CONFLICT(scope_id) DO UPDATE SET reason=excluded.reason").run(scopeId(block.scope), block.reason ?? "workspace_migration_required");
        }).immediate();
        return { mode: "applied", entries: manifest.entries.length, blocked: manifest.blocked.length, verifiedFiles };
    } catch (error) { if (error instanceof Error && error.message.startsWith("workspace_adoption_")) throw error; return fail("apply_failed"); }
    finally { db?.close(); }
}
