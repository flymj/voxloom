// C1d: the executor's record of the Runtime runs it released at their park (`run.release`), kept across an executor restart so that
// `run.cancelParked` and a keyless continuation still work afterwards. Same trust boundary as `executor-sessions.json`: a file in the
// executor's own runtime data directory (0600, tmp + fsync + rename). It holds ids only: no grants, no credentials (the knowledge/MCP
// scopes of a parked run live in the parent process and are not reachable after a restart anyway). What it buys: the parent can still
// cancel a released Runtime run by id after an executor restart (the executor proves the run is its own from this file), and the
// run's private session stays fenced until then. It does NOT make the run continuable: see the note on `Run has no saved knowledge scope`
// in the C1 design (the Runtime host keeps a run's public MCP scope in memory only).
import { chmodSync, closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";

/** A park nobody continued or cancelled for this long is forgotten (the parent's own expiry is far shorter). */
export const PERSISTED_PARK_MAX_AGE_MS = 8 * 24 * 3_600_000;
const MAX_PERSISTED_PARKS = 1024;

export interface PersistedPark {
  runtimeRunId: string;
  runRef: string;
  sessionKey: string | null;
  clientRequestIds: string[];
  releasedAt: number;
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
        .slice(-MAX_PERSISTED_PARKS);
    } catch { return []; } // first start or a damaged file: a park whose record is gone is answered `run_unknown`, as before
  }
  save(parks: readonly PersistedPark[]): void {
    const tmp = `${this.file}.${randomBytes(6).toString("hex")}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try { writeSync(fd, `${JSON.stringify({ version: 1, parks })}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }
}
