import { Database } from "bun:sqlite";
import { configureSqliteJournalMode } from "../storage/sqlite-mode.ts";
import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import type { GroupSkillInstallScope } from "./group-skill-install.ts";

export interface SkillRunAuthority {
  agentId: string | undefined;
  revision: number;
  sessionId: string;
  scope: GroupSkillInstallScope | undefined;
  humanGrant: { installationId: string; source: string; senderId: string } | undefined;
  chatIsolation: boolean;
}
/** Host-owned durable identity only: never stores prompts, paths, credentials or tool arguments. */
export class GroupSkillRunStore {
  readonly #db: Database;
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, "host-skill-scopes.sqlite");
    const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try { if (!fstatSync(fd).isFile()) throw new Error("Unsafe Host Skill scope store"); fchmodSync(fd, 0o600); }
    finally { closeSync(fd); }
    this.#db = new Database(file);
    configureSqliteJournalMode(this.#db, { path: file });
    this.#db.exec("CREATE TABLE IF NOT EXISTS host_skill_scopes (client_request_id TEXT PRIMARY KEY, authority_json TEXT NOT NULL)");
  }
  freeze(clientRequestId: string, authority: SkillRunAuthority): void {
    this.#db.query("INSERT OR IGNORE INTO host_skill_scopes(client_request_id,authority_json) VALUES (?,?)").run(clientRequestId, JSON.stringify(authority));
  }
  read(clientRequestId: string): SkillRunAuthority | null {
    const row = this.#db.query("SELECT authority_json FROM host_skill_scopes WHERE client_request_id=?").get(clientRequestId) as { authority_json: string } | null;
    return row === null ? null : JSON.parse(row.authority_json) as SkillRunAuthority;
  }
  close(): void { this.#db.close(); }
}

/** Follow only Runtime-owned predecessors; every edge must retain the exact management identity. */
export async function resolveSkillRunAuthority(store: GroupSkillRunStore, context: { run_id: string; session_id: string; subject_id: string; subject_revision: number }, loadRun: (runId: string) => Promise<Record<string, unknown>>): Promise<SkillRunAuthority> {
  let runId = context.run_id;
  const seen = new Set<string>();
  for (let depth = 0; depth < 64; depth++) {
    if (seen.has(runId)) break;
    seen.add(runId);
    const run = await loadRun(runId);
    const catalog = run.catalog as Record<string, unknown> | undefined;
    const binding = (run.host_skill_binding ?? catalog?.host_skill_binding) as Record<string, unknown> | undefined;
    if (run.run_id !== runId || run.session_id !== context.session_id || binding?.subject_id !== context.subject_id || binding.subject_revision !== context.subject_revision) break;
    const saved = typeof run.client_request_id === "string" ? store.read(run.client_request_id) : null;
    if (saved !== null) {
      if (saved.sessionId !== context.session_id || saved.agentId !== context.subject_id || saved.revision !== context.subject_revision) break;
      return saved;
    }
    if (typeof run.predecessor_run_id !== "string" || run.predecessor_run_id === "") break;
    runId = run.predecessor_run_id;
  }
  throw new Error("Host Skill run identity is unavailable");
}
