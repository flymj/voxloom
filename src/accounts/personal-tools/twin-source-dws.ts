// Only the persisted, host-issued request selects a DWS connection. In a twin
// run neither a tool argument nor the account's current default can change it.
import type { PersonalControlStore } from "./control-store.ts";
import type { PersonalRequestSource } from "./model.ts";
import { dwsSlotForIdentity } from "./dws-connections.ts";
import { fail } from "./control-validation.ts";

export function dwsSlotForTaskSource(store: Pick<PersonalControlStore, "accounts">, owner: string, source?: PersonalRequestSource): string {
  if (source?.provider !== "digital_twin") return "dws";
  const identity = source.digitalTwin?.identity;
  if (!identity || identity.ownerAccountId !== owner) fail("CONFLICT");
  return dwsSlotForIdentity(store, identity);
}
