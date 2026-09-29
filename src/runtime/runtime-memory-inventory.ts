import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * M1R R3: counts what Runtime's native memory store under VoxLoom's Runtime
 * data directory already holds. VoxLoom no longer reads or writes this store
 * (memoryTools is disabled), so these rows are pre-isolation leftovers.
 *
 * The report carries counts only. Record content, record IDs and scope
 * identities (principal, profile, session, workspace) are never read out;
 * scopes are reduced to their kind. Cleanup is an owner decision and is
 * never performed here.
 */
export interface RuntimeNativeMemoryInventory {
  status: "absent" | "present" | "unreadable";
  records: number;
  byScopeKind: Record<string, number>;
  byStatus: Record<string, number>;
  legacyFiles: string[];
}

const STORE_FILE = "memory.sqlite3";
/** Pre-canonical JSON files an explicit offline import would migrate. */
const LEGACY_FILES = ["items.json", "memory-port-idempotency.json"] as const;

function scopeKind(scopeKey: string): string {
  try {
    const parsed: unknown = JSON.parse(scopeKey);
    if (parsed !== null && typeof parsed === "object") {
      const kind = (parsed as { kind?: unknown }).kind;
      if (typeof kind === "string" && /^[a-z_]{1,32}$/.test(kind)) return kind;
    }
  } catch {
    // Unparseable scope keys are counted without exposing their text.
  }
  return "unknown";
}

function increment(counts: Record<string, number>, key: string, amount: number): void {
  counts[key] = (counts[key] ?? 0) + amount;
}

export function inspectRuntimeNativeMemory(runtimeDataDir: string): RuntimeNativeMemoryInventory {
  const root = join(runtimeDataDir, "memory");
  const legacyFiles = LEGACY_FILES.filter((name) => {
    try {
      return statSync(join(root, name)).isFile();
    } catch {
      return false;
    }
  });
  const inventory: RuntimeNativeMemoryInventory = {
    status: "absent",
    records: 0,
    byScopeKind: {},
    byStatus: {},
    legacyFiles: [...legacyFiles],
  };
  const storePath = join(root, STORE_FILE);
  if (!existsSync(storePath)) return inventory;

  let db: Database | null = null;
  try {
    db = new Database(storePath, { readonly: true });
    const hasRecords = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_records'",
      )
      .get();
    if (hasRecords !== null) {
      const rows = db
        .query<{ scope_key: string; status: string; n: number }, []>(
          "SELECT scope_key, status, COUNT(*) AS n FROM memory_records GROUP BY scope_key, status",
        )
        .all();
      for (const row of rows) {
        const count = Number(row.n);
        inventory.records += count;
        increment(inventory.byScopeKind, scopeKind(row.scope_key), count);
        const status = /^[a-z_]{1,32}$/.test(row.status) ? row.status : "unknown";
        increment(inventory.byStatus, status, count);
      }
    }
    inventory.status = "present";
  } catch {
    // A corrupt or locked store is reported without SQLite diagnostics, which
    // could echo stored payloads.
    inventory.status = "unreadable";
    inventory.records = 0;
    inventory.byScopeKind = {};
    inventory.byStatus = {};
  } finally {
    db?.close();
  }
  return inventory;
}
