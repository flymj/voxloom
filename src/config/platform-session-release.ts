import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sessionManager } from "@aerie/agent-core";
import { canonicalDigest } from "../coding/canonical-digest.ts";
import { withPlatformModelLock } from "./platform-model-sync.ts";
interface ReleasePlan {
  digest: string;
  sessions: Array<{ sessionId: string; modelId: string }>;
}
function rootOnly() {
  if (process.env.VOXLOOM_ACCOUNT_WORKER === "1")
    throw Error("platform_root_required");
}
function plan(root: string, db: Database): ReleasePlan {
  let snapshot: Record<string, any>;
  try {
    snapshot = JSON.parse(
      readFileSync(join(root, "runtime/runtime-models.json"), "utf8"),
    );
  } catch {
    throw Error("platform_model_source_invalid");
  }
  const sessions: Array<{ sessionId: string; modelId: string }> = [],
    fingerprints: Array<{ id: string; digest: string }> = [];
  for (const row of db
    .query("SELECT session_id,payload FROM coding_sessions ORDER BY session_id")
    .all() as { session_id: string; payload: string }[]) {
    const session = JSON.parse(row.payload),
      modelId = session.default_model_id as string;
    if (!modelId) continue;
    const model = snapshot.catalog?.[modelId];
    if (!model || ["AMD", "claude", "opencode-zen"].includes(model.provider)) {
      sessions.push({ sessionId: row.session_id, modelId });
      fingerprints.push({
        id: row.session_id,
        digest: canonicalDigest(session),
      });
    }
  }
  return { digest: canonicalDigest({ snapshot, fingerprints }), sessions };
}
export async function previewLegacySessionDefaults(
  root: string,
): Promise<ReleasePlan> {
  rootOnly();
  return withPlatformModelLock(root, async () => {
    const path = join(root, "runtime/coding/coding.sqlite3");
    if (!existsSync(path)) return { digest: canonicalDigest([]), sessions: [] };
    const db = new Database(path, { readonly: true });
    try {
      return plan(root, db);
    } finally {
      db.close();
    }
  });
}
export async function releaseLegacySessionDefaults(
  root: string,
  expectedDigest: string,
): Promise<{ released: number; digest: string }> {
  rootOnly();
  return withPlatformModelLock(root, async () => {
    const store = new sessionManager.SqliteCodingSessionStore(
      join(root, "runtime/coding"),
    );
    try {
      store.database.db.exec(
        "CREATE TABLE IF NOT EXISTS voxloom_platform_session_releases(digest TEXT PRIMARY KEY,receipt TEXT NOT NULL)",
      );
      return store.journal.withImmediateTransaction(() => {
        const previous = store.database.db
          .query(
            "SELECT receipt FROM voxloom_platform_session_releases WHERE digest=?",
          )
          .get(expectedDigest) as { receipt: string } | null;
        if (previous)
          return JSON.parse(previous.receipt) as {
            released: number;
            digest: string;
          };
        const current = plan(root, store.database.db);
        if (current.digest !== expectedDigest)
          throw Error("platform_model_plan_stale");
        for (const session of current.sessions) {
          const updated=store.updateDefaults(session.sessionId, { defaultModelId: "" });
          if(!updated || updated.default_model_id!=="")throw Error("platform_session_release_failed");
        }
        const receipt = {
          released: current.sessions.length,
          digest: expectedDigest,
        };
        store.database.db
          .query("INSERT INTO voxloom_platform_session_releases VALUES(?,?)")
          .run(expectedDigest, JSON.stringify(receipt));
        return receipt;
      });
    } finally {
      store.close();
    }
  });
}
