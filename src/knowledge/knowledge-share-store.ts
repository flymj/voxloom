import type { Database } from "bun:sqlite";

// Platform registry table behind KnowledgeShare (K1): an account lends read access to some of its own `self` KBs to
// the platform or to one group installation. Rows never hold a secret; the KnowLoom token lives in the root CredentialStore.

export const KNOWLEDGE_SHARE_SCHEMA = `
CREATE TABLE IF NOT EXISTS knowledge_shares(
  share_id TEXT PRIMARY KEY CHECK(length(share_id) BETWEEN 1 AND 64),
  owner_account_id TEXT NOT NULL,
  kb_ids_json TEXT NOT NULL CHECK(json_valid(kb_ids_json)),
  audience_kind TEXT NOT NULL CHECK(audience_kind IN ('platform','installation')),
  audience_installation_id TEXT,
  label TEXT NOT NULL DEFAULT '' CHECK(length(label) <= 200),
  state TEXT NOT NULL CHECK(state IN ('active','withdrawn')),
  created_at INTEGER NOT NULL,
  withdrawn_at INTEGER,
  token_principal TEXT,
  CHECK((audience_kind='installation') = (audience_installation_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS knowledge_shares_owner ON knowledge_shares(owner_account_id, created_at);
CREATE INDEX IF NOT EXISTS knowledge_shares_state ON knowledge_shares(state, audience_kind);`;

export type KnowledgeShareAudience = { kind: "platform" } | { kind: "installation"; installationId: string };
export type KnowledgeShareState = "active" | "withdrawn";

export interface KnowledgeShare {
  shareId: string;
  ownerAccountId: string;
  kbIds: string[];
  audience: KnowledgeShareAudience;
  label: string;
  state: KnowledgeShareState;
  createdAt: number;
  withdrawnAt: number | null;
  /** The KnowLoom principal of the issued token; null once the token is known to be gone at the source. */
  tokenPrincipal: string | null;
}

interface Row {
  share_id: string; owner_account_id: string; kb_ids_json: string; audience_kind: "platform" | "installation";
  audience_installation_id: string | null; label: string; state: KnowledgeShareState; created_at: number;
  withdrawn_at: number | null; token_principal: string | null;
}

export const knowledgeSharePrincipal = (shareId: string): string => `voxloom:share:${shareId}`;

function toShare(row: Row): KnowledgeShare {
  return {
    shareId: row.share_id, ownerAccountId: row.owner_account_id, kbIds: JSON.parse(row.kb_ids_json) as string[],
    audience: row.audience_kind === "platform" ? { kind: "platform" } : { kind: "installation", installationId: row.audience_installation_id! },
    label: row.label, state: row.state, createdAt: row.created_at, withdrawnAt: row.withdrawn_at, tokenPrincipal: row.token_principal,
  };
}

export class KnowledgeShareStore {
  constructor(private readonly db: Database) {}

  create(input: { shareId: string; ownerAccountId: string; kbIds: readonly string[]; audience: KnowledgeShareAudience; label: string; now: number }): KnowledgeShare {
    this.db.query(`INSERT INTO knowledge_shares(share_id,owner_account_id,kb_ids_json,audience_kind,audience_installation_id,label,state,created_at,withdrawn_at,token_principal)
      VALUES(?,?,?,?,?,?,'active',?,NULL,?)`).run(
      input.shareId, input.ownerAccountId, JSON.stringify([...input.kbIds]), input.audience.kind,
      input.audience.kind === "installation" ? input.audience.installationId : null, input.label, input.now,
      knowledgeSharePrincipal(input.shareId),
    );
    return this.get(input.shareId)!;
  }

  get(shareId: string): KnowledgeShare | null {
    const row = this.db.query("SELECT * FROM knowledge_shares WHERE share_id=?").get(shareId) as Row | null;
    return row === null ? null : toShare(row);
  }

  listByOwner(ownerAccountId: string): KnowledgeShare[] {
    return (this.db.query("SELECT * FROM knowledge_shares WHERE owner_account_id=? ORDER BY created_at DESC, share_id").all(ownerAccountId) as Row[]).map(toShare);
  }

  /** Active shares visible to an audience: `platform` ones, plus the installation's own when given. */
  listActiveByAudience(installationId?: string): KnowledgeShare[] {
    const rows = installationId === undefined
      ? this.db.query("SELECT * FROM knowledge_shares WHERE state='active' AND audience_kind='platform' ORDER BY created_at, share_id").all()
      : this.db.query(`SELECT * FROM knowledge_shares WHERE state='active'
          AND (audience_kind='platform' OR audience_installation_id=?) ORDER BY created_at, share_id`).all(installationId);
    return (rows as Row[]).map(toShare);
  }

  listActive(): KnowledgeShare[] {
    return (this.db.query("SELECT * FROM knowledge_shares WHERE state='active' ORDER BY created_at, share_id").all() as Row[]).map(toShare);
  }

  /** Withdrawn shares whose KnowLoom token deletion has not been confirmed yet. */
  listPendingTokenRevocations(): KnowledgeShare[] {
    return (this.db.query("SELECT * FROM knowledge_shares WHERE state='withdrawn' AND token_principal IS NOT NULL ORDER BY created_at, share_id").all() as Row[]).map(toShare);
  }

  /** Active -> withdrawn. False when the share is absent or already withdrawn. */
  withdraw(shareId: string, now: number): boolean {
    return this.db.query("UPDATE knowledge_shares SET state='withdrawn', withdrawn_at=? WHERE share_id=? AND state='active'").run(now, shareId).changes > 0;
  }

  removeKb(owner: string, shareId: string, kbId: string): void {
    const share = this.get(shareId);
    if (share?.ownerAccountId !== owner || share.state !== "active") return;
    this.db.query("UPDATE knowledge_shares SET kb_ids_json=? WHERE share_id=? AND owner_account_id=? AND state='active'")
      .run(JSON.stringify(share.kbIds.filter(id => id !== kbId)), shareId, owner);
  }

  markTokenRevoked(shareId: string): void {
    this.db.query("UPDATE knowledge_shares SET token_principal=NULL WHERE share_id=?").run(shareId);
  }
}
