/**
 * What this account took over from another VoxLoom of the same person (`/transfer…`): which Agent became which, which runs of
 * its conversations arrived, and which memory texts were already offered. It is what makes a transfer repeatable: a second one
 * finds the first one's rows and only adds what is new. Additive tables of the control database, scoped by user id.
 *
 * `transfer_links` is the other half, for two engines that hold copies of the same Agent: "that Agent there is this one of mine". What comes
 * from it then goes into the one that is here, instead of making a copy of the copy.
 */
import type { Database } from "bun:sqlite";

export interface TransferSource { accountId: string; agentId: string }
/** `creating`: the id was chosen and the Agent may or may not exist yet. `ready`: the Agent is complete. */
export interface TransferredAgent { agentId: string; state: "creating" | "ready" }
/** One Agent of another engine and the one it is here. `linked`: the one here was not made by a transfer, it was named as the same. */
export interface TransferLink { account: string; agent: string; to: string; linked: boolean }
/** What a transferred Agent looked like when a transfer last wrote it: a later one may write it again only while it is still that. */
export interface TransferBaseline { revision: number; digest: string }
export type TransferredWake = { kind: "background" | "watch" | "a2a"; title: string };
export interface TransferredRun { agentId: string; conversationId: string; sourceAccountId: string; sourceRunId: string; wake: TransferredWake | null }

interface RunRow { agent_id: string; conversation_id: string; source_account_id: string; source_run_id: string; wake_json: string | null }
const runOf = (row: RunRow): TransferredRun => ({
  agentId: row.agent_id, conversationId: row.conversation_id, sourceAccountId: row.source_account_id, sourceRunId: row.source_run_id,
  wake: row.wake_json === null ? null : JSON.parse(row.wake_json) as TransferredWake,
});

export class TransferStore {
  constructor(private readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS transfer_agents (
      user_id TEXT NOT NULL, source_account_id TEXT NOT NULL, source_agent_id TEXT NOT NULL, agent_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('creating','ready')), updated_at INTEGER NOT NULL,
      PRIMARY KEY(user_id,source_account_id,source_agent_id)
    );
    CREATE TABLE IF NOT EXISTS transfer_runs (
      request_id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, agent_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
      source_account_id TEXT NOT NULL, source_run_id TEXT NOT NULL, wake_json TEXT, shown_in TEXT
    );
    CREATE INDEX IF NOT EXISTS transfer_runs_conversation ON transfer_runs(user_id,agent_id,conversation_id);
    CREATE TABLE IF NOT EXISTS transfer_memories (
      user_id TEXT NOT NULL, text_key TEXT NOT NULL, PRIMARY KEY(user_id,text_key)
    );
    CREATE TABLE IF NOT EXISTS transfer_links (
      user_id TEXT NOT NULL, source_account_id TEXT NOT NULL, source_agent_id TEXT NOT NULL, agent_id TEXT NOT NULL,
      PRIMARY KEY(user_id,source_account_id,source_agent_id)
    );
    CREATE TABLE IF NOT EXISTS transfer_baselines (
      user_id TEXT NOT NULL, agent_id TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(user_id,agent_id)
    );`);
  }

  agent(userId: string, source: TransferSource): TransferredAgent | null {
    const linked = this.db.query<{ agentId: string }, [string, string, string]>(
      "SELECT agent_id AS agentId FROM transfer_links WHERE user_id=? AND source_account_id=? AND source_agent_id=?").get(userId, source.accountId, source.agentId);
    if (linked !== null) return { agentId: linked.agentId, state: "ready" };
    return this.db.query<{ agentId: string; state: "creating" | "ready" }, [string, string, string]>(
      "SELECT agent_id AS agentId,state FROM transfer_agents WHERE user_id=? AND source_account_id=? AND source_agent_id=?").get(userId, source.accountId, source.agentId);
  }
  setAgent(userId: string, source: TransferSource, agent: TransferredAgent, now: number): void {
    this.db.query(`INSERT INTO transfer_agents(user_id,source_account_id,source_agent_id,agent_id,state,updated_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(user_id,source_account_id,source_agent_id) DO UPDATE SET agent_id=excluded.agent_id,state=excluded.state,updated_at=excluded.updated_at`)
      .run(userId, source.accountId, source.agentId, agent.agentId, agent.state, now);
  }

  /** Names an Agent of this account as the same one as `source`; an earlier transfer or link of that source gives way. */
  link(userId: string, source: TransferSource, agentId: string): void {
    this.db.query(`INSERT INTO transfer_links(user_id,source_account_id,source_agent_id,agent_id) VALUES(?,?,?,?)
      ON CONFLICT(user_id,source_account_id,source_agent_id) DO UPDATE SET agent_id=excluded.agent_id`).run(userId, source.accountId, source.agentId, agentId);
  }
  /** A link whose Agent is gone; the next transfer makes a new one. */
  unlink(userId: string, source: TransferSource): void {
    this.db.query("DELETE FROM transfer_links WHERE user_id=? AND source_account_id=? AND source_agent_id=?").run(userId, source.accountId, source.agentId);
  }
  links(userId: string): TransferLink[] {
    const rows = (sql: string) => this.db.query<{ account: string; agent: string; to: string }, [string]>(sql).all(userId);
    const linked = rows("SELECT source_account_id AS account,source_agent_id AS agent,agent_id AS \"to\" FROM transfer_links WHERE user_id=? ORDER BY 1,2");
    const named = new Set(linked.map(row => JSON.stringify([row.account, row.agent])));
    return [...linked.map(row => ({ ...row, linked: true })),
      ...rows("SELECT source_account_id AS account,source_agent_id AS agent,agent_id AS \"to\" FROM transfer_agents WHERE user_id=? AND state='ready' ORDER BY 1,2")
        .filter(row => !named.has(JSON.stringify([row.account, row.agent]))).map(row => ({ ...row, linked: false }))];
  }

  baseline(userId: string, agentId: string): TransferBaseline | null {
    return this.db.query<TransferBaseline, [string, string]>("SELECT revision,digest FROM transfer_baselines WHERE user_id=? AND agent_id=?").get(userId, agentId);
  }
  setBaseline(userId: string, agentId: string, baseline: TransferBaseline): void {
    this.db.query(`INSERT INTO transfer_baselines(user_id,agent_id,revision,digest) VALUES(?,?,?,?)
      ON CONFLICT(user_id,agent_id) DO UPDATE SET revision=excluded.revision,digest=excluded.digest`).run(userId, agentId, baseline.revision, baseline.digest);
  }

  recordRun(userId: string, requestId: string, run: TransferredRun): void {
    this.db.query("INSERT INTO transfer_runs(request_id,user_id,agent_id,conversation_id,source_account_id,source_run_id,wake_json) VALUES(?,?,?,?,?,?,?)")
      .run(requestId, userId, run.agentId, run.conversationId, run.sourceAccountId, run.sourceRunId, run.wake === null ? null : JSON.stringify(run.wake));
  }
  run(requestId: string): TransferredRun | null {
    const row = this.db.query<RunRow, [string]>("SELECT * FROM transfer_runs WHERE request_id=?").get(requestId);
    return row === null ? null : runOf(row);
  }

  /** Runs of one conversation that arrived by transfer, with the native run whose model input carried them (null: none yet). */
  conversationRuns(userId: string, agentId: string, conversationId: string): Array<{ requestId: string; shownIn: string | null }> {
    return this.db.query<{ requestId: string; shownIn: string | null }, [string, string, string]>(
      "SELECT request_id AS requestId,shown_in AS shownIn FROM transfer_runs WHERE user_id=? AND agent_id=? AND conversation_id=?").all(userId, agentId, conversationId);
  }
  markShown(requestIds: readonly string[], shownIn: string): void {
    this.db.transaction(() => { for (const id of requestIds) this.db.query("UPDATE transfer_runs SET shown_in=? WHERE request_id=?").run(shownIn, id); }).immediate();
  }

  memorySeen(userId: string, key: string): boolean {
    return this.db.query("SELECT 1 FROM transfer_memories WHERE user_id=? AND text_key=?").get(userId, key) !== null;
  }
  markMemories(userId: string, keys: readonly string[]): void {
    this.db.transaction(() => { for (const key of keys) this.db.query("INSERT OR IGNORE INTO transfer_memories(user_id,text_key) VALUES(?,?)").run(userId, key); }).immediate();
  }
}
