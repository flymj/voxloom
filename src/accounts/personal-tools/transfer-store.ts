/**
 * What this account took over from another VoxLoom of the same person (`/transfer…`): which Agent became which, which runs of
 * its conversations arrived, and which memory texts were already offered. It is what makes a transfer repeatable: a second one
 * finds the first one's rows and only adds what is new. Additive tables of the control database, scoped by user id.
 */
import type { Database } from "bun:sqlite";

export interface TransferSource { accountId: string; agentId: string }
/** `creating`: the id was chosen and the Agent may or may not exist yet. `ready`: the Agent is complete. */
export interface TransferredAgent { agentId: string; state: "creating" | "ready" }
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
    );`);
  }

  agent(userId: string, source: TransferSource): TransferredAgent | null {
    return this.db.query<{ agentId: string; state: "creating" | "ready" }, [string, string, string]>(
      "SELECT agent_id AS agentId,state FROM transfer_agents WHERE user_id=? AND source_account_id=? AND source_agent_id=?").get(userId, source.accountId, source.agentId);
  }
  setAgent(userId: string, source: TransferSource, agent: TransferredAgent, now: number): void {
    this.db.query(`INSERT INTO transfer_agents(user_id,source_account_id,source_agent_id,agent_id,state,updated_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(user_id,source_account_id,source_agent_id) DO UPDATE SET agent_id=excluded.agent_id,state=excluded.state,updated_at=excluded.updated_at`)
      .run(userId, source.accountId, source.agentId, agent.agentId, agent.state, now);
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
