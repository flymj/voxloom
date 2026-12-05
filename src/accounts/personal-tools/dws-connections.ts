import { randomUUID } from "node:crypto";
import type { PersonalControlStore } from "./control-store.ts";
import { fail } from "./control-validation.ts";
import type { TwinIdentity } from "./digital-twin/model.ts";

/** Slot names are local storage keys. The managed adapter package is always dws. */
import { isExtraDwsSlot } from "../../plugins/account-slot.ts";
export function isDwsSlot(key: string): boolean { return key === "dws" || isExtraDwsSlot(key); }
export function newDwsSlot(): string { return `dws-${randomUUID()}`; }
export function packageForSlot(slot: string): string { return isDwsSlot(slot) ? "dws" : slot; }

export interface DwsBindingRow {
  provider: string;
  state: string;
  generation: number | null;
  identity: {organizationId?: string | null; subjectId?: string} | null;
}
/** Rows must already be scoped to identity.ownerAccountId by the caller. Fail closed on ambiguous/corrupt state. */
export function resolveDwsSlot(rows: readonly DwsBindingRow[], identity: TwinIdentity): string | null {
  if (!identity.organizationId || !identity.subjectId || !Number.isSafeInteger(identity.generation) || identity.generation < 1) return null;
  const candidates = rows.filter(row => isDwsSlot(row.provider) && row.state === "connected" && row.identity &&
    row.identity.organizationId === identity.organizationId && row.identity.subjectId === identity.subjectId);
  const row = candidates[0];
  return candidates.length === 1 && row?.generation === identity.generation && row.identity?.organizationId === identity.organizationId && row.identity.subjectId === identity.subjectId ? row.provider : null;
}

/** Duty and organization selectors never fall back to a person's display name, a native selector, or a storage key. */
export function dwsConnectionLabel(organizationName: string | null | undefined): string {
  const clean = organizationName?.replace(/[\p{Cf}\u0000-\u001f\u007f-\u009f]/gu,"").trim();
  return clean?.slice(0,256).replace(/[\uD800-\uDBFF]$/u,"") || "组织名待确认";
}

export function dwsConnections(control: Pick<PersonalControlStore, "accounts"> & Partial<Pick<PersonalControlStore,"dwsOrganizationName"|"nativeDwsTwinRouteAvailable">>, owner: string) {
  const rows = control.accounts(owner);
  return rows.flatMap(row => {
    const id = row.identity;
    if (!isDwsSlot(row.provider) || control.nativeDwsTwinRouteAvailable?.(owner,row.provider,row.generation)===false || row.state !== "connected" || !id?.organizationId || !id.subjectId) return [];
    const identity = { ownerAccountId: owner, organizationId: id.organizationId, subjectId: id.subjectId, generation: row.generation };
    if (resolveDwsSlot(rows, identity) !== row.provider) return [];
    const org = control.dwsOrganizationName?.(owner,row.provider,row.generation);
    return [{ profileId: row.provider, label: dwsConnectionLabel(org), identity, ...(org ? {aliases:[org]} : {}) }];
  });
}

export function dwsSlotForIdentity(control: Pick<PersonalControlStore, "accounts"> & Partial<Pick<PersonalControlStore,"nativeDwsTwinRouteAvailable">>, identity: TwinIdentity): string {
  const slot=resolveDwsSlot(control.accounts(identity.ownerAccountId),identity)??fail("CONFLICT");
  if(control.nativeDwsTwinRouteAvailable?.(identity.ownerAccountId,slot,identity.generation)===false)fail("CONFLICT");
  return slot;
}
