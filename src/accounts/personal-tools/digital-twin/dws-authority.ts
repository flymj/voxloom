// Bind persisted work to a unique active DWS slot in the current SQLite snapshot.
// Re-read inside each transaction. An account's retained generation alone is not an identity.
import type { Database } from "bun:sqlite";
import { resolveDwsSlot, type DwsBindingRow } from "../dws-connections.ts";
import type { TwinIdentity } from "./model.ts";

export function liveTwinIdentities(db: Database, owner: string): (identity: TwinIdentity) => boolean {
  type Row = {provider:string; state:string; generation:number|null; organizationId:string|null; subjectId:string|null};
  const rows: DwsBindingRow[] = db.query<Row,[string]>(`SELECT provider,state,generation,
    CASE WHEN json_valid(identity_json) THEN json_extract(identity_json,'$.organizationId') END AS organizationId,
    CASE WHEN json_valid(identity_json) THEN json_extract(identity_json,'$.subjectId') END AS subjectId
    FROM personal_accounts WHERE user_id=? AND state='connected' AND (provider='dws' OR provider GLOB 'dws-*')`).all(owner)
    .map(({provider,state,generation,organizationId,subjectId}) => ({provider,state,generation,identity: typeof organizationId === "string" && typeof subjectId === "string" ? {organizationId,subjectId} : null}));
  return identity => identity.ownerAccountId === owner && resolveDwsSlot(rows, identity) !== null;
}

export function twinIdentityCurrent(db: Database, owner: string, identity: TwinIdentity): boolean {
  return liveTwinIdentities(db, owner)(identity);
}
