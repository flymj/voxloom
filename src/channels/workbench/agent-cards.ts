/**
 * Peer cards for the Workbench: what a person sees of an Agent when choosing whom to talk to. Every card is built by
 * `peerCardOf` from the owner-written profile (and, for the full card, derived facts) with the viewer's relation to the
 * owner, so `cardFacts: "profile"` hides facts from other accounts. The private instructions are never an input.
 */
import { agentRecordLine, type AgentRecord } from "../../accounts/personal-tools/agent-record.ts";
import { limitFactsToShare, peerCardOf, peerFactsOf, type AgentPeerCard, type PeerFactsDefinition } from "../../accounts/agent-capability.ts";
import type { CatalogRow } from "../../accounts/agent-catalog.ts";
import type { AgentGrantRef } from "../../accounts/store.ts";
import type { WorkbenchCardCompact, WorkbenchCardFull, WorkbenchRoomCards } from "./collaboration-wire.ts";

export type CardRow = Pick<CatalogRow, "ownerAccountId" | "ownerDisplayName" | "agentId" | "name" | "serviceProfile" | "kind" | "maxTaskRuntimeSeconds">;

/** Compact cards of one session response stay within this many UTF-8 bytes of JSON (all entries together). */
export const SESSION_CARD_BUDGET_BYTES = 64 * 1024;
const RECORD_TTL_MS = 60_000;
const RECORD_FAILURE_TTL_MS = 60_000;
const WHEN_MAX = 200;

const keyOf = (ref: AgentGrantRef): string => `${ref.ownerAccountId}\u0000${ref.agentId}`;
const clip = (text: string, max: number): string => Array.from(text).slice(0, max).join("");

export interface WorkbenchCardsOptions {
  /** The derived facts of an Agent's definition (skill names, knowledge-base labels, MCP server ids); never its instructions. */
  definition(ref: AgentGrantRef): PeerFactsDefinition | null;
  /**
   * What the owner's Workbench share lends a run when `viewerId` reaches the Agent through it; null when the viewer has no such share
   * (then the card follows the owner's `cardFacts` alone). Without it a shared Agent's card is not narrowed.
   */
  shareChoices?(viewerId: string, ref: AgentGrantRef): { knowledge?: boolean | undefined; readTools?: boolean | undefined } | null;
  now?: () => number;
}

export class WorkbenchCards {
  readonly #records = new Map<string, { until: number; record: AgentRecord | null }>();
  constructor(private readonly options: WorkbenchCardsOptions) {}

  /**
   * Fills the record cache for these Agents from `source`, which reads the process that owns the collaboration store. A source that
   * cannot answer leaves them without a record and never fails the caller.
   */
  async warm(refs: readonly AgentGrantRef[], source: (refs: AgentGrantRef[]) => Promise<Array<AgentRecord | null>>): Promise<void> {
    const now = (this.options.now ?? Date.now)();
    const missing = [...new Map(refs.filter(ref => (this.#records.get(keyOf(ref))?.until ?? 0) <= now).map(ref => [keyOf(ref), ref] as const)).values()].slice(0, 128);
    if (missing.length === 0) return;
    try {
      const found = await source(missing);
      missing.forEach((ref, index) => this.#records.set(keyOf(ref), { until: now + RECORD_TTL_MS, record: found[index] ?? null }));
    } catch {
      for (const ref of missing) this.#records.set(keyOf(ref), { until: now + RECORD_FAILURE_TTL_MS, record: null });
    }
    while (this.#records.size > 1024) this.#records.delete(this.#records.keys().next().value!);
  }

  #card(viewerId: string, row: CardRow, withFacts: boolean): AgentPeerCard {
    const definition = withFacts && row.kind === "local" ? this.options.definition({ ownerAccountId: row.ownerAccountId, agentId: row.agentId }) : null;
    const card = peerCardOf({ ownerAccountId: row.ownerAccountId, agentId: row.agentId, name: row.name, kind: row.kind, serviceProfile: row.serviceProfile,
      maxTaskRuntimeSeconds: row.maxTaskRuntimeSeconds, ...(definition === null ? {} : { facts: peerFactsOf(definition) }) },
    { ownerDisplayName: row.ownerDisplayName, viewer: viewerId === row.ownerAccountId ? "owner" : "other" });
    const shared = !withFacts || viewerId === row.ownerAccountId ? null : this.options.shareChoices?.(viewerId, { ownerAccountId: row.ownerAccountId, agentId: row.agentId }) ?? null;
    const shown = shared === null ? card : limitFactsToShare(card, { knowledge: shared.knowledge === true, readTools: shared.readTools === true });
    const record = this.#records.get(keyOf(row))?.record ?? null;
    return record === null ? shown : { ...shown, record };
  }

  /** Null when the Agent has nothing to show, so its row carries no extra. */
  compact(viewerId: string, row: CardRow): WorkbenchCardCompact | null {
    const card = this.#card(viewerId, row, false);
    const compact: WorkbenchCardCompact = { specialty: card.specialty, tagline: card.tagline || clip(card.intro, 100), strengths: card.strengths,
      whenToCall: clip(card.whenToCall, WHEN_MAX), notFor: clip(card.notFor, WHEN_MAX), ...(card.record === undefined ? {} : { record: agentRecordLine(card.record) }) };
    return compact.specialty === "" && compact.tagline === "" && compact.strengths.length === 0 && compact.whenToCall === "" && compact.notFor === "" && compact.record === undefined ? null : compact;
  }

  full(viewerId: string, row: CardRow): WorkbenchCardFull {
    const card = this.#card(viewerId, row, true);
    const profileFilled = [card.specialty, card.tagline, card.intro, card.whenToCall, card.notFor].some(text => text !== "") || card.strengths.length > 0 || card.examples.length > 0;
    return { agentId: card.agentId, name: card.name, ownerDisplayName: card.ownerDisplayName, isOwner: viewerId === card.ownerAccountId, profileFilled,
      specialty: card.specialty, tagline: card.tagline, intro: card.intro, strengths: card.strengths, whenToCall: card.whenToCall, notFor: card.notFor,
      examples: card.examples, skills: card.skills, knowledge: card.knowledge, tools: card.tools, maxTaskRuntimeSeconds: card.maxTaskRuntimeSeconds,
      ...(card.record === undefined ? {} : { record: card.record, recordLine: agentRecordLine(card.record) }) };
  }

  /** The cards of a room's Agent members, keyed by the member's actor id. */
  roomCards(viewerId: string, rows: ReadonlyArray<CardRow>): WorkbenchRoomCards {
    const cards: WorkbenchRoomCards = {};
    for (const row of rows) {
      const compact = this.compact(viewerId, row);
      if (compact !== null) cards[`${row.ownerAccountId}:${encodeURIComponent(row.agentId)}`] = compact;
    }
    return cards;
  }
}

type Holder = { card?: WorkbenchCardCompact | undefined; cards?: WorkbenchRoomCards | undefined };

/**
 * Keeps all compact cards of one session response within the byte budget by degrading every card one step at a time:
 * first the record line, then notFor and whenToCall, then strengths (to three, then none), then the tagline, and last
 * the cards of the final entries (the list's tail) are dropped whole. Specialty is the last text to go.
 */
export function boundSessionCards(entries: Holder[], budget: number = SESSION_CARD_BUDGET_BYTES): void {
  const all = (): WorkbenchCardCompact[] => entries.flatMap(entry => [...(entry.card === undefined ? [] : [entry.card]), ...Object.values(entry.cards ?? {})]);
  const size = (): number => Buffer.byteLength(JSON.stringify(entries.map(entry => [entry.card, entry.cards])), "utf8");
  const steps: Array<(card: WorkbenchCardCompact) => void> = [
    card => { delete card.record; },
    card => { card.notFor = ""; card.whenToCall = ""; },
    card => { card.strengths = card.strengths.slice(0, 3); },
    card => { card.strengths = []; },
    card => { card.tagline = ""; },
  ];
  for (const step of steps) {
    if (size() <= budget) return;
    for (const card of all()) step(card);
  }
  for (let index = entries.length - 1; index >= 0 && size() > budget; index -= 1) {
    delete entries[index]!.card;
    delete entries[index]!.cards;
  }
}
