import { Database } from "bun:sqlite";
import { configureSqliteJournalMode } from "../../../storage/sqlite-mode.ts";
import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { assertPersonalPlatformStorageRoot } from "../control-store.ts";

export type ResourceFenceKey = { owner: string; identity: string; group: string; scope: string };
const keyOf = (key: ResourceFenceKey): string => {
  if (![key.owner, key.identity, key.group, key.scope].every(value => typeof value === "string" && value.length > 0 && value.length <= 4096)) throw Error("twin_fence_invalid");
  return createHash("sha256").update(JSON.stringify([key.owner, key.identity, key.group, key.scope])).digest("hex");
};

/** Independent durability: a denial must survive rollback of the control-store transaction. */
export class TwinResourceFence {
  private readonly db: Database;
  private closed = false;
  constructor(root: string) {
    assertPersonalPlatformStorageRoot(root);
    const dir = join(root, "control");
    try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || dirStat.uid !== process.getuid?.() || (dirStat.mode & 0o777) !== 0o700) throw Error("twin_fence_storage_invalid");
    const path = join(dir, "twin-resource-fences.sqlite");
    const valid = (file: string) => { try { const stat = lstatSync(file); if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600) throw Error("twin_fence_storage_invalid"); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; } };
    for (const suffix of ["", "-wal", "-shm", "-journal"]) valid(path + suffix);
    let created = false;
    if (!valid(path)) {
      try { const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); closeSync(fd); created = true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    valid(path);
    const db = new Database(path, { strict: true });
    try {
      configureSqliteJournalMode(db, { path, synchronous: "FULL" });
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON");
      if (created) db.transaction(() => { db.exec("CREATE TABLE revoked_scope (key TEXT PRIMARY KEY, recorded_at INTEGER NOT NULL); PRAGMA user_version=1"); })();
      if (db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version !== 1 || !db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='revoked_scope'").get() || db.query<{ integrity_check: string }, []>("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok") throw Error("twin_fence_storage_invalid");
      this.db = db;
    } catch (error) { db.close(); throw error; }
  }
  has(key: ResourceFenceKey): boolean { return !!this.db.query("SELECT 1 FROM revoked_scope WHERE key=?").get(keyOf(key)); }
  mark(key: ResourceFenceKey): void { this.db.query("INSERT OR IGNORE INTO revoked_scope VALUES(?,?)").run(keyOf(key), Date.now()); }
  close(): void { if (!this.closed) { this.closed = true; this.db.close(); } }
}
