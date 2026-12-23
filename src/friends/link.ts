/**
 * The person's own engine's side of friends (personal mode): through which account server's relay other people reach it, and under which name
 * they know its owner. Flybots sets it when the person signs in there. Kept in `control/friend-link.json`; an engine that is an account server
 * itself, or that was started with a relay of its own, does not need the address and only uses the name.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { cleanText } from "../contacts/card.ts";
import type { EngineIdentity } from "../groups/identity.ts";
import { normalizeRelayUrl } from "../p2p/crypto.ts";
import { FriendError, friendEngineStatement } from "./model.ts";

export interface FriendLinkState { relayUrl: string; name: string }
export interface FriendLinkView { link: FriendLinkState | null; engine: { engineId: string; publicKey: string; proof: string } | null }

export class FriendLink {
  readonly #o: { file: string; ownerId: string; identity: EngineIdentity; onChange(state: FriendLinkState | null): void };
  #state: FriendLinkState | null = null;

  constructor(options: { file: string; ownerId: string; identity: EngineIdentity; onChange(state: FriendLinkState | null): void }) {
    this.#o = options;
    // Set again at the next sign-in, so a file that cannot be read is the same as none.
    try { this.#state = this.#parse(JSON.parse(readFileSync(options.file, "utf8"))); } catch { /* none */ }
  }

  get state(): FriendLinkState | null { return this.#state; }
  /** The name other people know this account by, when it differs from the one on this computer. */
  nameOf(accountId: string): string | null { return accountId === this.#o.ownerId ? this.#state?.name ?? null : null; }

  #parse(value: unknown): FriendLinkState | null {
    const input = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
    const relayUrl = normalizeRelayUrl(input.relayUrl), name = cleanText(input.name, 64);
    return relayUrl === null || name === null ? null : { relayUrl, name };
  }

  view(accountId: string): FriendLinkView {
    this.#check(accountId);
    const { identity } = this.#o, state = this.#state;
    return { link: state, engine: state === null ? null : { engineId: identity.id, publicKey: identity.publicKey, proof: identity.sign(friendEngineStatement(state.relayUrl, state.name)) } };
  }
  /** `relayUrl: null` ends it. Friends stay, and are reached again after the next sign-in. */
  set(accountId: string, input: Record<string, unknown>): FriendLinkView {
    this.#check(accountId);
    const next = input.relayUrl === null ? null : this.#parse(input);
    if (next === null && input.relayUrl !== null) throw new FriendError("invalid_request", "link_unavailable", "relayUrl must be an https address and name a plain name.");
    if (JSON.stringify(next) !== JSON.stringify(this.#state)) {
      mkdirSync(dirname(this.#o.file), { recursive: true, mode: 0o700 });
      const temp = `${this.#o.file}.${randomBytes(6).toString("hex")}.tmp`;
      writeFileSync(temp, `${JSON.stringify(next)}\n`, { flag: "wx", mode: 0o600 });
      renameSync(temp, this.#o.file);
      this.#state = next;
      this.#o.onChange(next);
    }
    return this.view(accountId);
  }
  /** One relay serves the whole engine, so only the person it belongs to may choose it. */
  #check(accountId: string): void { if (accountId !== this.#o.ownerId) throw new FriendError("not_granted", "link_unavailable", "Only the owner of this voxloom can do this."); }
}
