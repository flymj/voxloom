/**
 * Who must have signed a logged event, and whether the signature holds (G2). A replica runs this on every event the home sends before it
 * stores it; a failure is dropped and reported, never applied. Pure: the group so far and the event.
 */
import { verifyEvent, verifyPersonLink } from "./identity.ts";
import type { GroupEvent, GroupState } from "./model.ts";

export type VerifyResult = { ok: true } | { ok: false; reason: "bad_signature" | "unsigned" | "unknown_engine" | "bad_person_link" };

/** The engine whose key must verify `event`, given the group before it (null before `group.created`). */
export function signerOf(state: GroupState | null, event: GroupEvent): string | null {
  if (event.type === "group.created") return event.body.engine?.id ?? null;
  if (state === null) return null;
  if (event.type === "settings.changed" && event.body.homeEngine !== undefined && state.originEngineId === null) return event.body.homeEngine.id;
  if (event.author.kind === "system") {
    if (event.type === "home.term") return event.body.home.id;
    if (event.type === "home.moved" && event.body.forced === true) return event.body.to.id;
    return state.settings.home;
  }
  return event.author.engineId ?? state.originEngineId;
}

export function verifyLoggedEvent(state: GroupState | null, event: GroupEvent): VerifyResult {
  // The part of a log written before the group was replicated (a G1 group made replicable later) is unsigned; the home vouches for it over the link.
  const legacy = event.type === "group.created" ? event.body.engine === undefined : state !== null && state.originEngineId === null && !(event.type === "settings.changed" && event.body.homeEngine !== undefined);
  if (legacy) return { ok: true };
  if (event.sig === undefined) return { ok: false, reason: "unsigned" };
  const signer = signerOf(state, event);
  if (signer === null) return { ok: false, reason: "unknown_engine" };
  const key = event.type === "group.created" ? event.body.engine?.publicKey : event.type === "settings.changed" && event.body.homeEngine?.id === signer ? event.body.homeEngine.publicKey
    : event.type === "home.moved" && event.body.to.id === signer ? (state?.engines[signer] ?? event.body.to.publicKey) : state?.engines[signer];
  if (key === undefined) return { ok: false, reason: "unknown_engine" };
  if (!verifyEvent(key, event)) return { ok: false, reason: "bad_signature" };
  if (event.type === "member.joined" && event.body.sameAs !== undefined) {
    const { personLink, sameAs, ownerOf } = event.body;
    if (personLink === undefined || ownerOf === undefined || state === null) return { ok: false, reason: "bad_person_link" };
    const verdict = verifyPersonLink(personLink.link, personLink.signatures, id => state.engines[id]);
    const has = (ref: { accountId: string; engineId?: string }): boolean => personLink.link.accounts.some(account => account.accountId === ref.accountId && account.engineId === (ref.engineId ?? state.originEngineId));
    if (!verdict.ok || !has(sameAs) || !has(ownerOf)) return { ok: false, reason: "bad_person_link" };
  }
  return { ok: true };
}

/**
 * Whether `me` is the only person who was ever in the group, by its log: every human that joined is an account of theirs, and every Agent is theirs. Someone who
 * left again counts, because their text stays in the transcript, and so does an imported A2A Agent, because somebody else writes its answers. Another account is
 * the same person only by a person link that this engine signed too; the link is checked here again, because a home vouches for the first, unsigned part of a log.
 */
export function onlyOwnerEver(state: GroupState, events: readonly GroupEvent[], me: { accountId: string; engine?: { id: string; publicKey: string } }): boolean {
  // A group that was never replicated names no engine: all of it is on this one.
  const keyOf = (ref: { accountId: string; engineId?: string }): string => JSON.stringify([ref.engineId ?? state.originEngineId ?? me.engine?.id ?? null, ref.accountId]);
  const joins = events.flatMap(event => event.type === "member.joined" ? [event.body] : []);
  const self = keyOf({ accountId: me.accountId, ...(me.engine === undefined ? {} : { engineId: me.engine.id }) });
  const mine = new Set([self]);
  for (let before = 0; before < mine.size;) {
    before = mine.size;
    for (const { sameAs, ownerOf, personLink } of joins) {
      if (sameAs === undefined || ownerOf === undefined || personLink === undefined || mine.has(keyOf(sameAs)) === mine.has(keyOf(ownerOf))) continue;
      const accounts = new Set(personLink.link.accounts.map(keyOf));
      if (!accounts.has(self) || !accounts.has(keyOf(sameAs)) || !accounts.has(keyOf(ownerOf))) continue;
      if (!verifyPersonLink(personLink.link, personLink.signatures, id => id === me.engine?.id ? me.engine.publicKey : state.engines[id]).ok) continue;
      mine.add(keyOf(sameAs)).add(keyOf(ownerOf));
    }
  }
  return joins.length > 0 && joins.every(({ member, ownerOf, agentKind }) => member.kind === "human" ? mine.has(keyOf(member))
    : agentKind !== "a2a" && mine.has(keyOf({ accountId: member.ownerAccountId, ...(member.engineId === undefined ? {} : { engineId: member.engineId }) })) && (ownerOf === undefined || mine.has(keyOf(ownerOf))));
}
