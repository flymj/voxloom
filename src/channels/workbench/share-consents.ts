import type { AgentCatalog } from "../../accounts/agent-catalog.ts";
import type { AccountStore, AgentGrantRef } from "../../accounts/store.ts";
import type { Registry } from "../../storage/registry.ts";

/** Most of the requester's own Agents one shared Agent may consult. */
export const CONSENT_LIMIT = 16;

interface Row { own_agent_ids_json: string; share_revision: number; revision: number; updated_at: number }
export interface ConsentView { agentIds: string[]; revision: number; updatedAt: number }

/**
 * The requester's standing permission for one shared Agent to consult some of the requester's OWN Agents, in the requester's
 * shared 1:1 conversation with it. Only the requester writes it. A stored row means nothing by itself: it reads as no consent unless
 * the share it was given under still holds, so a revoked share, a left group or a re-shared Agent can never bring it back.
 */
export class WorkbenchShareConsents {
  private readonly db;
  constructor(private readonly options: {
    registry: Registry;
    accounts: Pick<AccountStore, "workbenchShareFor">;
    catalog: Pick<AgentCatalog, "rowsOf" | "get">;
    now?: () => number;
  }) {
    this.db = options.registry.chatDatabase();
    this.db.exec(`CREATE TABLE IF NOT EXISTS workbench_share_consents(
      requester_id TEXT NOT NULL, owner_account_id TEXT NOT NULL, agent_id TEXT NOT NULL,
      own_agent_ids_json TEXT NOT NULL, share_revision INTEGER NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(requester_id, owner_account_id, agent_id));`);
  }

  /** The requester's own Agents that may be consulted right now; empty whenever any condition of the consent no longer holds. */
  read(requesterId: string, shared: AgentGrantRef): ConsentView | null {
    const row = this.db.query("SELECT own_agent_ids_json,share_revision,revision,updated_at FROM workbench_share_consents WHERE requester_id=? AND owner_account_id=? AND agent_id=?")
      .get(requesterId, shared.ownerAccountId, shared.agentId) as Row | null;
    if (row === null) return null;
    const share = this.options.accounts.workbenchShareFor(requesterId, shared);
    if (share === null || share.revision !== row.share_revision || !this.joinedBefore(requesterId, shared, row.updated_at)) return null;
    let stored: unknown;
    try { stored = JSON.parse(row.own_agent_ids_json); } catch { return null; }
    if (!Array.isArray(stored)) return null;
    const agentIds = stored.filter((id): id is string => typeof id === "string" && this.consultable(requesterId, id) !== null);
    return { agentIds, revision: row.revision, updatedAt: row.updated_at };
  }

  /** Whether this one Agent may be consulted for this shared Agent right now. */
  allows(requesterId: string, shared: AgentGrantRef, ownAgentId: string): boolean {
    return this.read(requesterId, shared)?.agentIds.includes(ownAgentId) === true;
  }

  /** The requester's enabled local Agents: the only ones that can be chosen. */
  consultable(requesterId: string, agentId: string) {
    const row = this.options.catalog.get({ ownerAccountId: requesterId, agentId });
    return row !== null && row.enabled && row.kind === "local" ? row : null;
  }
  choices(requesterId: string) {
    return this.options.catalog.rowsOf(requesterId).filter(row => row.enabled && row.kind === "local");
  }

  /** Replaces the choice. Returns null when an id is not one of the requester's own consultable Agents (nothing is stored). */
  write(requesterId: string, shared: AgentGrantRef, agentIds: readonly string[]): ConsentView | null {
    const ids = [...new Set(agentIds)];
    if (ids.length > CONSENT_LIMIT || ids.some(id => this.consultable(requesterId, id) === null)) return null;
    const share = this.options.accounts.workbenchShareFor(requesterId, shared);
    if (share === null) return null;
    const now = (this.options.now ?? Date.now)();
    const previous = this.db.query("SELECT revision FROM workbench_share_consents WHERE requester_id=? AND owner_account_id=? AND agent_id=?")
      .get(requesterId, shared.ownerAccountId, shared.agentId) as { revision: number } | null;
    const revision = (previous?.revision ?? 0) + 1;
    this.db.query(`INSERT INTO workbench_share_consents(requester_id,owner_account_id,agent_id,own_agent_ids_json,share_revision,revision,updated_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(requester_id,owner_account_id,agent_id) DO UPDATE SET own_agent_ids_json=excluded.own_agent_ids_json, share_revision=excluded.share_revision, revision=excluded.revision, updated_at=excluded.updated_at`)
      .run(requesterId, shared.ownerAccountId, shared.agentId, JSON.stringify(ids), share.revision, revision, now);
    return { agentIds: ids, revision, updatedAt: now };
  }

  /** A membership that began after the consent was given is a new membership: the old consent does not carry over. */
  private joinedBefore(requesterId: string, shared: AgentGrantRef, at: number): boolean {
    return this.db.query(`SELECT 1 FROM workbench_agent_shares s
      JOIN account_group_members m ON m.group_id=s.group_id
      JOIN account_group_members o ON o.group_id=s.group_id AND o.user_id=s.owner_account_id
      WHERE m.user_id=? AND s.owner_account_id=? AND s.agent_id=? AND m.added_at<=? LIMIT 1`).get(requesterId, shared.ownerAccountId, shared.agentId, at) !== null;
  }
}
