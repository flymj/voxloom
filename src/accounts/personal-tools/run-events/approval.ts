import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";

let db: Database | null = null;
let dbPath = "";

/**
 * Whether the personal request has been revoked.
 * `null` when there is no store or no such request. `true` when the read itself fails, so a send withholds body.
 */
export function personalRequestRevoked(platformRoot: string, requestId: string): boolean | null {
  const path = join(platformRoot, "control", "personal-tools.sqlite");
  if (!existsSync(path)) return null;
  try {
    if (db === null || dbPath !== path) {
      db?.close();
      db = new Database(path, { readonly: true, strict: true });
      db.exec("PRAGMA busy_timeout=1000; PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;");
      dbPath = path;
    }
    const row = db.query<{ revoked_at: number | null }, [string]>("SELECT revoked_at FROM personal_requests WHERE request_id=?").get(requestId);
    if (row === null) return null;
    return row.revoked_at !== null;
  } catch {
    try { db?.close(); } catch { /* the next read opens it again */ }
    db = null;
    return true;
  }
}
