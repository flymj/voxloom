import type { Database } from "bun:sqlite";

/** Discovery preferences contain no grants, credentials or KB content. Missing rows mean private. */
export const KNOWLEDGE_OFFER_SCHEMA = `CREATE TABLE IF NOT EXISTS knowledge_offers (
  owner_account_id TEXT NOT NULL,
  kb_id TEXT NOT NULL,
  discoverable INTEGER NOT NULL DEFAULT 0 CHECK(discoverable IN (0,1)),
  PRIMARY KEY(owner_account_id,kb_id)
);`;

export class KnowledgeOfferStore {
  constructor(private readonly db: Database) {}

  isDiscoverable(owner: string, kbId: string): boolean {
    const row = this.db.query("SELECT discoverable FROM knowledge_offers WHERE owner_account_id=? AND kb_id=?")
      .get(owner, kbId) as { discoverable: number } | null;
    return row?.discoverable === 1;
  }

  listDiscoverable(owner: string): string[] {
    const rows = this.db.query("SELECT kb_id FROM knowledge_offers WHERE owner_account_id=? AND discoverable=1")
      .all(owner) as { kb_id: string }[];
    return rows.map((row) => row.kb_id);
  }

  set(owner: string, kbId: string, discoverable: boolean): void {
    this.db.query(`INSERT INTO knowledge_offers(owner_account_id,kb_id,discoverable) VALUES(?,?,?)
      ON CONFLICT(owner_account_id,kb_id) DO UPDATE SET discoverable=excluded.discoverable`)
      .run(owner, kbId, discoverable ? 1 : 0);
  }
}
