/**
 * Where the Workbench's peer cards are decided: which Agents a person may read a card of (the ones their session lists: their
 * own, shared to their Groups, or on the roster of a room they belong to) and how the session response gets its compact cards.
 * Anything else is the same "not found" as an unknown Agent.
 */
import type { AgentCatalog, CatalogRow } from "../../accounts/agent-catalog.ts";
import type { AccountStore, AgentGrantRef } from "../../accounts/store.ts";
import type { AgentRecord } from "../../accounts/personal-tools/agent-record.ts";
import { boundSessionCards, type WorkbenchCards } from "./agent-cards.ts";
import type { WorkbenchCardCompact } from "./collaboration-wire.ts";
import { sharedAgentsOf } from "./group-sharing.ts";
import type { WorkbenchRooms } from "./rooms.ts";

export interface CardRouteDeps {
  cards: WorkbenchCards;
  catalog: Pick<AgentCatalog, "get" | "rowsOf">;
  accounts: Pick<AccountStore, "workbenchAgentsGrantedTo" | "workbenchShareFor">;
  rooms: Pick<WorkbenchRooms, "roomAgentRow" | "visibleAgentRefs">;
}

const same = (a: AgentGrantRef, b: AgentGrantRef) => a.ownerAccountId === b.ownerAccountId && a.agentId === b.agentId;

/** `ref` is the Agent id a session entry uses: an own `agentId`, `shared:<owner>:<agent>` or `room:<room>:<owner>:<agent>`. */
export function resolveCardRow(deps: CardRouteDeps, userId: string, ref: string): CatalogRow | null {
  try {
    const parts = ref.split(":");
    if (parts[0] === "shared" && parts.length === 3) {
      const wanted = { ownerAccountId: parts[1]!, agentId: decodeURIComponent(parts[2]!) };
      return sharedAgentsOf(deps.accounts, deps.catalog, userId).find(item => same(item.ref, wanted))?.row ?? null;
    }
    if (parts[0] === "room" && parts.length === 4) return deps.rooms.roomAgentRow(parts[1]!, userId, { ownerAccountId: parts[2]!, agentId: decodeURIComponent(parts[3]!) });
    if (parts.length !== 1) return null;
    const row = deps.catalog.get({ ownerAccountId: userId, agentId: ref });
    return row !== null && row.enabled && row.kind === "local" ? row : null;
  } catch { return null; }
}

/** Every Agent the person's session shows, for reading their observed records in one go. */
export function sessionAgentRefs(deps: CardRouteDeps, userId: string, ownAgentIds: readonly string[]): AgentGrantRef[] {
  return [...ownAgentIds.map(agentId => ({ ownerAccountId: userId, agentId })),
    ...sharedAgentsOf(deps.accounts, deps.catalog, userId).map(item => item.ref), ...deps.rooms.visibleAgentRefs(userId)];
}

export async function warmSessionCards(deps: CardRouteDeps, userId: string, ownAgentIds: readonly string[], source: (refs: AgentGrantRef[]) => Promise<Array<AgentRecord | null>>): Promise<void> {
  await deps.cards.warm(sessionAgentRefs(deps, userId, ownAgentIds), source);
}

/** Adds the compact card to each of the person's own Agents, then bounds all cards of the response. */
export function decorateSession<T extends { agentId: string; card?: WorkbenchCardCompact }>(deps: CardRouteDeps, userId: string, own: T[]): T[] {
  const rows = new Map(deps.catalog.rowsOf(userId).map(row => [row.agentId, row] as const));
  return own.map(agent => {
    const row = rows.get(agent.agentId), card = row === undefined ? null : deps.cards.compact(userId, row);
    return card === null ? agent : { ...agent, card };
  });
}

export { boundSessionCards };
