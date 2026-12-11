// C1d: the executor's record of the Runtime runs it released at their park (`run.release`), kept across an executor restart so that
// `run.cancelParked` and a keyless continuation still work afterwards. Same trust boundary as `executor-sessions.json`: a file in the
// executor's own runtime data directory (0600, tmp + fsync + rename). It holds ids only: no grants, no tokens, no credentials. What it
// buys (C1e): after an executor restart the parent can still cancel a released Runtime run by id (the executor proves the run is its own
// from this file), the run's private session stays fenced until then, a keyless task's Runtime session mapping survives (it lives only
// in its park entry, so the sessions file never grows by one record per keyless task), and the run-scoped catalog entries the run froze
// (`scopeNames`: `knowloom-scope-<hex>`, `mcp-mount-<hex>`) can be retired. A continuation dispatch re-prepares those scopes from the
// parent's current grants, so nothing else needs to survive.
import { chmodSync, closeSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import type { RuntimeSessionRecord } from "../storage/registry.ts";
import { bestEffortFsync } from "../storage/sqlite-mode.ts";

/** A park nobody continued or cancelled for this long is forgotten (the parent's own expiry is far shorter). */
export const PERSISTED_PARK_MAX_AGE_MS = 8 * 24 * 3_600_000;
const MAX_PERSISTED_PARKS = 1024;

export interface PersistedPark {
  runtimeRunId: string;
  runRef: string;
  sessionKey: string | null;
  clientRequestIds: string[];
  releasedAt: number;
  /** Runtime server names of the run's scoped catalog entries (identifiers only). */
  scopeNames: string[];
  /** The Runtime session record of a keyless task (scope `executor:<runRef>`); null for a keyed task, whose record is in executor-sessions.json. */
  session: RuntimeSessionRecord | null;
}

export class ExecutorParkFile {
  constructor(private readonly file: string) {}
  load(now: number): PersistedPark[] {
    try {
      const data = JSON.parse(readFileSync(this.file, "utf8")) as { parks?: unknown };
      if (!Array.isArray(data.parks)) return [];
      return (data.parks as PersistedPark[]).filter(park => park !== null && typeof park === "object"
        && typeof park.runtimeRunId === "string" && typeof park.runRef === "string" && Array.isArray(park.clientRequestIds)
        && (park.sessionKey === null || typeof park.sessionKey === "string") && typeof park.releasedAt === "number" && now - park.releasedAt < PERSISTED_PARK_MAX_AGE_MS)
        .slice(-MAX_PERSISTED_PARKS)
        // An entry from before C1e has neither field: no scoped entries to retire, and (keyless) no session to restore.
        .map(park => ({ ...park, scopeNames: Array.isArray(park.scopeNames) ? park.scopeNames.filter((name): name is string => typeof name === "string") : [],
          session: park.session !== null && typeof park.session === "object" && typeof park.session.sessionScopeId === "string" ? park.session : null }));
    } catch { return []; } // first start or a damaged file: a park whose record is gone is answered `run_unknown`, as before
  }
  save(parks: readonly PersistedPark[]): void {
    const tmp = `${this.file}.${randomBytes(6).toString("hex")}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try { writeSync(fd, `${JSON.stringify({ version: 1, parks })}\n`); bestEffortFsync(fd); } finally { closeSync(fd); }
    try { chmodSync(tmp, 0o600); } catch { /* best effort */ }
    renameSync(tmp, this.file);
  }
}
