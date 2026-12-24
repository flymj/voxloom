/**
 * The teams store: one SQLite file per server (`<data>/teams/teams.db`). Rows name accounts and Agents by id only, never a computer or an
 * address, so the file moves with the data directory. A team code's text is not here: only its digest (the text is in the credential store).
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { configureSqliteJournalMode } from "../storage/sqlite-mode.ts";
import type { TeamRole } from "./model.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS teams(team_id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS team_members(team_id TEXT NOT NULL REFERENCES teams(team_id) ON DELETE CASCADE, account_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('owner','admin','member')), code_id TEXT, joined_at INTEGER NOT NULL, PRIMARY KEY(team_id, account_id));
CREATE INDEX IF NOT EXISTS team_members_account ON team_members(account_id);
CREATE UNIQUE INDEX IF NOT EXISTS team_members_owner ON team_members(team_id) WHERE role = 'owner';
CREATE TABLE IF NOT EXISTS team_codes(team_id TEXT PRIMARY KEY REFERENCES teams(team_id) ON DELETE CASCADE, code_id TEXT NOT NULL, digest TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, max_uses INTEGER NOT NULL, uses INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS team_bots(team_id TEXT NOT NULL, owner_id TEXT NOT NULL, agent_id TEXT NOT NULL, daily_runs INTEGER NOT NULL, opened_at INTEGER NOT NULL,
  PRIMARY KEY(team_id, owner_id, agent_id), FOREIGN KEY(team_id, owner_id) REFERENCES team_members(team_id, account_id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS team_usage(team_id TEXT NOT NULL REFERENCES teams(team_id) ON DELETE CASCADE, owner_id TEXT NOT NULL, agent_id TEXT NOT NULL, day TEXT NOT NULL,
  runs INTEGER NOT NULL, PRIMARY KEY(team_id, owner_id, agent_id, day));
CREATE TABLE IF NOT EXISTS team_remote_bots(team_id TEXT NOT NULL, owner_id TEXT NOT NULL, agent_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
  PRIMARY KEY(team_id, owner_id, agent_id), FOREIGN KEY(team_id, owner_id, agent_id) REFERENCES team_bots(team_id, owner_id, agent_id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS away_bots(account_id TEXT NOT NULL, server_id TEXT NOT NULL, team_id TEXT NOT NULL, agent_id TEXT NOT NULL, daily_runs INTEGER NOT NULL,
  opened_at INTEGER NOT NULL, day TEXT NOT NULL DEFAULT '', runs INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(account_id, server_id, team_id, agent_id));
CREATE TABLE IF NOT EXISTS away_callers(caller TEXT PRIMARY KEY, account_id TEXT NOT NULL, server_id TEXT NOT NULL, team_id TEXT NOT NULL, agent_id TEXT NOT NULL, label TEXT NOT NULL);
`;

export interface TeamRow { teamId: string; name: string; description: string; createdAt: number }
export interface MemberRow { accountId: string; role: TeamRole; codeId: string | null; joinedAt: number }
/** A team has one code at a time: a reset replaces the row, so the old code is gone at once. */
export interface CodeRow { teamId: string; codeId: string; createdAt: number; expiresAt: number; maxUses: number; uses: number }
/** `remoteName` is set for an Agent that runs on its owner's own computer: what that computer said about it. */
export interface BotRow { ownerId: string; agentId: string; dailyRuns: number; openedAt: number; remoteName: string | null; remoteDescription: string | null }
/** An own Agent opened to a team on another server (`away.ts`). */
export interface AwayRef { serverId: string; teamId: string; agentId: string }
export interface AwayRow extends AwayRef { accountId: string; dailyRuns: number; openedAt: number }

const TEAM = "team_id AS teamId, name, description, created_at AS createdAt";
const MEMBER = "account_id AS accountId, role, code_id AS codeId, joined_at AS joinedAt";
const CODE = "team_id AS teamId, code_id AS codeId, created_at AS createdAt, expires_at AS expiresAt, max_uses AS maxUses, uses";
const BOT = "owner_id AS ownerId, agent_id AS agentId, daily_runs AS dailyRuns, opened_at AS openedAt, r.name AS remoteName, r.description AS remoteDescription";
const BOTS = "team_bots LEFT JOIN team_remote_bots r USING(team_id, owner_id, agent_id)";
const AWAY = "account_id AS accountId, server_id AS serverId, team_id AS teamId, agent_id AS agentId, daily_runs AS dailyRuns, opened_at AS openedAt";
const ONE_AWAY = "account_id=? AND server_id=? AND team_id=? AND agent_id=?";

export class TeamStore {
  private constructor(private readonly db: Database) {}

  static open(path: string): TeamStore {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const db = new Database(path, { create: true, strict: true });
    db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
    configureSqliteJournalMode(db);
    db.exec(SCHEMA);
    return new TeamStore(db);
  }

  close(): void { this.db.close(); }
  transaction<T>(work: () => T): T { return this.db.transaction(work).immediate(); }

  team(teamId: string): TeamRow | null { return this.db.query<TeamRow, [string]>(`SELECT ${TEAM} FROM teams WHERE team_id=?`).get(teamId); }
  teamsOf(accountId: string): TeamRow[] {
    return this.db.query<TeamRow, [string]>(`SELECT ${TEAM} FROM teams WHERE team_id IN (SELECT team_id FROM team_members WHERE account_id=?) ORDER BY created_at, team_id`).all(accountId);
  }
  addTeam(row: TeamRow): void { this.db.query("INSERT INTO teams(team_id,name,description,created_at) VALUES(?,?,?,?)").run(row.teamId, row.name, row.description, row.createdAt); }
  updateTeam(teamId: string, name: string, description: string): void { this.db.query("UPDATE teams SET name=?, description=? WHERE team_id=?").run(name, description, teamId); }
  deleteTeam(teamId: string): void { this.db.query("DELETE FROM teams WHERE team_id=?").run(teamId); }

  members(teamId: string): MemberRow[] { return this.db.query<MemberRow, [string]>(`SELECT ${MEMBER} FROM team_members WHERE team_id=? ORDER BY joined_at, account_id`).all(teamId); }
  member(teamId: string, accountId: string): MemberRow | null { return this.db.query<MemberRow, [string, string]>(`SELECT ${MEMBER} FROM team_members WHERE team_id=? AND account_id=?`).get(teamId, accountId); }
  addMember(teamId: string, row: MemberRow): void {
    this.db.query("INSERT INTO team_members(team_id,account_id,role,code_id,joined_at) VALUES(?,?,?,?,?)").run(teamId, row.accountId, row.role, row.codeId, row.joinedAt);
  }
  setRole(teamId: string, accountId: string, role: TeamRole): void { this.db.query("UPDATE team_members SET role=? WHERE team_id=? AND account_id=?").run(role, teamId, accountId); }
  /** Their opened Agents go with them. */
  removeMember(teamId: string, accountId: string): void { this.db.query("DELETE FROM team_members WHERE team_id=? AND account_id=?").run(teamId, accountId); }

  code(teamId: string): CodeRow | null { return this.db.query<CodeRow, [string]>(`SELECT ${CODE} FROM team_codes WHERE team_id=?`).get(teamId); }
  codeByDigest(digest: string): CodeRow | null { return this.db.query<CodeRow, [string]>(`SELECT ${CODE} FROM team_codes WHERE digest=?`).get(digest); }
  putCode(row: CodeRow, digest: string): void {
    this.db.query("INSERT OR REPLACE INTO team_codes(team_id,code_id,digest,created_at,expires_at,max_uses,uses) VALUES(?,?,?,?,?,?,?)")
      .run(row.teamId, row.codeId, digest, row.createdAt, row.expiresAt, row.maxUses, row.uses);
  }
  useCode(teamId: string): void { this.db.query("UPDATE team_codes SET uses=uses+1 WHERE team_id=?").run(teamId); }

  bots(teamId: string): BotRow[] { return this.db.query<BotRow, [string]>(`SELECT ${BOT} FROM ${BOTS} WHERE team_id=? ORDER BY opened_at, owner_id, agent_id`).all(teamId); }
  bot(teamId: string, ownerId: string, agentId: string): BotRow | null {
    return this.db.query<BotRow, [string, string, string]>(`SELECT ${BOT} FROM ${BOTS} WHERE team_id=? AND owner_id=? AND agent_id=?`).get(teamId, ownerId, agentId);
  }
  putBot(teamId: string, row: BotRow): void {
    this.db.query("INSERT INTO team_bots(team_id,owner_id,agent_id,daily_runs,opened_at) VALUES(?,?,?,?,?) ON CONFLICT DO UPDATE SET daily_runs=excluded.daily_runs")
      .run(teamId, row.ownerId, row.agentId, row.dailyRuns, row.openedAt);
    if (row.remoteName === null) this.db.query("DELETE FROM team_remote_bots WHERE team_id=? AND owner_id=? AND agent_id=?").run(teamId, row.ownerId, row.agentId);
    else this.db.query("INSERT OR REPLACE INTO team_remote_bots(team_id,owner_id,agent_id,name,description) VALUES(?,?,?,?,?)").run(teamId, row.ownerId, row.agentId, row.remoteName, row.remoteDescription ?? "");
  }
  removeBot(teamId: string, ownerId: string, agentId: string): void { this.db.query("DELETE FROM team_bots WHERE team_id=? AND owner_id=? AND agent_id=?").run(teamId, ownerId, agentId); }

  /** The teams an account opened an Agent of its own computer to. */
  remoteTeamsOf(ownerId: string): string[] { return this.db.query<{ teamId: string }, [string]>("SELECT DISTINCT team_id AS teamId FROM team_remote_bots WHERE owner_id=?").all(ownerId).map(row => row.teamId); }

  awayOf(accountId: string): AwayRow[] { return this.db.query<AwayRow, [string]>(`SELECT ${AWAY} FROM away_bots WHERE account_id=? ORDER BY opened_at, agent_id`).all(accountId); }
  away(accountId: string, ref: AwayRef): AwayRow | null { return this.db.query<AwayRow, [string, string, string, string]>(`SELECT ${AWAY} FROM away_bots WHERE ${ONE_AWAY}`).get(accountId, ref.serverId, ref.teamId, ref.agentId); }
  putAway(row: AwayRow): void {
    this.db.query("INSERT INTO away_bots(account_id,server_id,team_id,agent_id,daily_runs,opened_at) VALUES(?,?,?,?,?,?) ON CONFLICT DO UPDATE SET daily_runs=excluded.daily_runs")
      .run(row.accountId, row.serverId, row.teamId, row.agentId, row.dailyRuns, row.openedAt);
  }
  /** Its callers' names stay: the owner's record of past requests still shows them. */
  removeAway(accountId: string, ref: AwayRef): void { this.db.query(`DELETE FROM away_bots WHERE ${ONE_AWAY}`).run(accountId, ref.serverId, ref.teamId, ref.agentId); }
  awayUsage(accountId: string, ref: AwayRef, day: string): number {
    return this.db.query<{ runs: number }, [string, string, string, string, string]>(`SELECT runs FROM away_bots WHERE ${ONE_AWAY} AND day=?`).get(accountId, ref.serverId, ref.teamId, ref.agentId, day)?.runs ?? 0;
  }
  addAwayUsage(accountId: string, ref: AwayRef, day: string, runs: 1 | -1): void {
    this.db.query(`UPDATE away_bots SET runs=max(0, CASE WHEN day=? THEN runs ELSE 0 END + ?), day=? WHERE ${ONE_AWAY}`).run(day, runs, day, accountId, ref.serverId, ref.teamId, ref.agentId);
  }
  putAwayCaller(caller: string, accountId: string, ref: AwayRef, label: string): void {
    this.db.query("INSERT OR REPLACE INTO away_callers(caller,account_id,server_id,team_id,agent_id,label) VALUES(?,?,?,?,?,?)").run(caller, accountId, ref.serverId, ref.teamId, ref.agentId, label);
  }
  awayCallers(accountId: string, ref: AwayRef): string[] { return this.db.query<{ caller: string }, [string, string, string, string]>(`SELECT caller FROM away_callers WHERE ${ONE_AWAY}`).all(accountId, ref.serverId, ref.teamId, ref.agentId).map(row => row.caller); }
  awayCallerLabel(caller: string): string | null { return this.db.query<{ label: string }, [string]>("SELECT label FROM away_callers WHERE caller=?").get(caller)?.label ?? null; }

  usage(teamId: string, ownerId: string, agentId: string, day: string): number {
    return this.db.query<{ runs: number }, [string, string, string, string]>("SELECT runs FROM team_usage WHERE team_id=? AND owner_id=? AND agent_id=? AND day=?").get(teamId, ownerId, agentId, day)?.runs ?? 0;
  }
  addUsage(teamId: string, ownerId: string, agentId: string, day: string, runs: 1 | -1): void {
    this.db.query("INSERT INTO team_usage(team_id,owner_id,agent_id,day,runs) VALUES(?,?,?,?,max(0,?)) ON CONFLICT DO UPDATE SET runs=max(0,runs+?)").run(teamId, ownerId, agentId, day, runs, runs);
  }
}
