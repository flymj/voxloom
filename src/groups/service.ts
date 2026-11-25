/**
 * The group chat service (G1): the operations behind the Agent API `groups` capability, and the turn engine that makes Agents answer.
 *
 * Authority. A group belongs to the account that created it; every operation takes that account's id and nothing else grants access
 * (another account sees `not_found`). Who may add an Agent is its owner (design section 1): an Agent of another account, an imported
 * `kind: "a2a"` Agent and a QCA Agent are refused with reason `not_owner` / `qca_unsupported`.
 *
 * Turns. A message that addresses Agents (or follows the routing policy) is committed together with its `turn.granted` events, in
 * one transaction. Each grant runs as an Agent API turn of the Agent's owner in the conversation `group.<groupId>.<agent digest>`,
 * source `groupChat` (group-sourced: no personal memory is read or learned). The reply is committed together with its `turn.ended`
 * and the relay grants it causes. `turn.ended` is recorded for every grant, whatever happened.
 */
import { randomBytes } from "node:crypto";
import { CHAIN_RUNS } from "../chat/chain-limits.ts";
import {
  admitTurn, agentRefs, cascadeOfRemoving, checkRouting, clampChain, defaultRouting, foldGroup, grantsOfChain, handleBase, handlesOf, hasAgent, hasHuman, mentionsInText,
  clampWaiting, openGrants, planAddAgents, renderTurnInput, reserveHandle, routeMessage, routingAfterMembership, groupConversationId, waitsOfGrant,
} from "./rules.ts";
import { GroupStore, type NewEvent } from "./store.ts";
import {
  agentKey, agentMember, DEFAULT_SETTINGS, GROUP_LIMITS, GroupError, OWNER_TIMEOUT_SECONDS, sameAgent, ROUTING_POLICIES, TURN_DETAIL_MAX_CHARS,
  type WaitKind, type AgentRef, type EventAuthor, type GroupEvent, type GroupRouting, type GroupSettings, type GroupState, type HumanRef, type LiveFrame, type MemberRef, type Mention, type TurnOutcome,
} from "./model.ts";

/** What the service needs to know about an Agent of an account. `kind` is the catalog's: `local` Agents and `qca` Agents (a Qoder Cloud Agent its owner connected) can be members. */
export interface GroupAgentInfo { ref: AgentRef; name: string; kind: string; enabled: boolean }
export interface GroupDirectory {
  /** The Agent as the account may use it (owned or granted); null when it does not resolve. */
  agent(accountId: string, ref: AgentRef): GroupAgentInfo | null;
  /** The name shown for an account (its username). */
  accountLabel(accountId: string): string;
  accountEnabled(accountId: string): boolean;
}

export type TurnPoll =
  | { state: "running"; cursor: number; deltas: string[] }
  | { state: "done"; cursor: number; deltas: string[]; status: "completed" | "failed" | "cancelled"; text: string | null; reason?: string; detail?: string }
  /** The run is parked for its owner: an approval of one of its actions, or a question only the owner can answer. */
  | { state: "waiting"; cursor: number; deltas: string[]; kind: WaitKind }
  | { state: "refused"; cursor: number; deltas: string[]; outcome: "unavailable" | "failed"; reason: string; detail?: string };
/** Runs a granted turn as the Agent owner's Agent API turn. Implemented over the personal task service in `ports.ts`; faked in unit tests. */
export interface GroupTurnPort {
  /** Starts the turn, or finds the one the same `idempotencyKey` started. Throws {@link TurnRefused} when the Agent cannot run now. */
  start(input: { accountId: string; agent: AgentRef; input: string; idempotencyKey: string; conversation: string; groupId: string; /** The `turn.granted` this runs. */ grantSeq: number }): Promise<{ runId: string }>;
  poll(accountId: string, runId: string, cursor: number): Promise<TurnPoll>;
  cancel(accountId: string, runId: string): Promise<void>;
}
export class TurnRefused extends Error {
  /** `detail` is the reason in words for a person (logged on `turn.ended`); `message` stays out of the log. */
  constructor(readonly outcome: "unavailable" | "failed", readonly reason: string, message?: string, readonly detail?: string) { super(message ?? reason); this.name = "TurnRefused"; }
}

export type GroupActivity = (accountId: string, body: { type: "group.changed"; groupId: string } | { type: "group.activity"; groupId: string; groupSeq: number }) => void;

export interface GroupServiceOptions {
  store: GroupStore;
  directory: GroupDirectory;
  turns: GroupTurnPort;
  /** Tells the account's event stream (`group.changed`, `group.activity`). */
  activity?: GroupActivity;
  now?: () => number;
  /** Delay between two looks at a running turn. */
  pollMs?: number;
  /** A turn still running after this long is cancelled and ended `failed` (`timeout`). */
  turnTimeoutMs?: number;
  /** Test seam: replaces the group's `settings.waiting.ownerTimeoutSeconds` (whose lower bound is a minute). */
  ownerTimeoutMs?: number;
}

export interface GroupMemberView { ref: MemberRef; handle: string; displayName: string; role: "admin" | "member"; via: AgentRef[]; own: boolean; /** Present (`qca`) on a Qoder Cloud Agent member; absent on every other member. */ agentKind?: "qca"; joinedSeq: number }
export interface ActiveTurnView { agent: AgentRef; grantSeq: number; chainId: string; triggerSeq: number }
export interface GroupSummary { groupId: string; name: string; routing: GroupRouting; memberCount: number; agentCount: number; headSeq: number; createdAt: number; lastActivityAt: number; lastMessage: { seq: number; at: number; author: EventAuthor; text: string } | null; readSeq: number; unread: number }
/** A turn parked for its Agent's owner. `runId` is the Agent API run to decide through the ordinary run routes; it is shown to the owner only and is never part of the log. */
export interface WaitingTurnView { agent: AgentRef; grantSeq: number; runId: string; kind: WaitKind; /** The seq of the logged `turn.waiting`. */ sinceSeq: number }
export interface GroupView extends GroupSummary { settings: GroupSettings; creator: HumanRef; members: GroupMemberView[]; activeTurns: ActiveTurnView[]; /** Owner-scoped (management scope, the group's one person in G1; in G5 only the Agent's owner sees its entry). */ waiting: WaitingTurnView[] }

const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** A 26-character, time-ordered identifier (ULID layout). */
export function newGroupId(now: number): string {
  let time = "";
  for (let value = now, i = 0; i < 10; i += 1, value = Math.floor(value / 32)) time = ULID_ALPHABET[value % 32]! + time;
  let random = "";
  for (const byte of randomBytes(16)) random += ULID_ALPHABET[byte % 32]!;
  return time + random;
}

const EVENT_ID = new RegExp(GROUP_LIMITS.eventIdPattern, "u");
const GROUP_ID = new RegExp(GROUP_LIMITS.groupIdPattern, "u");
export const GROUP_TURN_TIMEOUT_MS = 10 * 60_000;

export class GroupService {
  readonly #store: GroupStore;
  readonly #options: GroupServiceOptions;
  readonly #listeners = new Map<string, Set<(item: GroupEvent | LiveFrame) => void>>();
  /** One turn at a time per (group, Agent): an Agent API conversation admits one run at a time. */
  readonly #lanes = new Map<string, Promise<void>>();
  readonly #running = new Set<string>();
  /** Turns parked for their owner right now, by `groupId|grantSeq`. Memory only: `resume()` re-attaches every open turn after a restart. */
  readonly #waits = new Map<string, WaitingTurnView & { groupId: string }>();
  #closed = false;

  constructor(options: GroupServiceOptions) {
    this.#options = options;
    this.#store = options.store;
  }

  get #now(): number { return (this.#options.now ?? Date.now)(); }

  close(): void { this.#closed = true; this.#listeners.clear(); }
  /** The store behind the service (the host closes it with the service). */
  store(): GroupStore { return this.#store; }

  // ---- reads ----------------------------------------------------------------------------------------------------------------

  #own(accountId: string, groupId: string): GroupState {
    if (!GROUP_ID.test(groupId)) throw new GroupError("not_found", "group_not_found", "Group not found.");
    const state = this.#store.creatorOf(groupId) === accountId ? this.#store.state(groupId) : null;
    if (state === null || state.deleted) throw new GroupError("not_found", "group_not_found", "Group not found.");
    return state;
  }

  #summary(accountId: string, state: GroupState): GroupSummary {
    const events = this.#store.events(state.groupId, Math.max(0, state.headSeq - 200));
    const last = [...events].reverse().find((event): event is Extract<GroupEvent, { type: "message.posted" }> => event.type === "message.posted") ?? null;
    return {
      groupId: state.groupId, name: state.name, routing: state.routing, memberCount: state.members.length, agentCount: agentRefs(state).length, headSeq: state.headSeq, createdAt: state.createdAt,
      lastActivityAt: events.length === 0 ? state.createdAt : events[events.length - 1]!.at,
      lastMessage: last === null ? null : { seq: last.seq, at: last.at, author: last.author, text: last.body.text.slice(0, 200) },
      readSeq: this.#store.readMarker(state.groupId, accountId), unread: this.#store.unread(state.groupId, accountId),
    };
  }

  list(accountId: string): GroupSummary[] {
    return this.#store.groupIdsOf(accountId).flatMap(id => { const state = this.#store.state(id); return state === null || state.deleted ? [] : [this.#summary(accountId, state)]; })
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt || (a.groupId < b.groupId ? -1 : 1));
  }

  get(accountId: string, groupId: string): GroupView {
    const state = this.#own(accountId, groupId);
    const events = this.#store.events(groupId);
    return {
      ...this.#summary(accountId, state), settings: state.settings, creator: state.creator,
      members: state.members.map(member => ({ ref: member.ref, handle: member.handle, displayName: member.displayName, role: member.role, via: member.via, own: member.own, ...(member.agentKind === undefined ? {} : { agentKind: member.agentKind }), joinedSeq: member.joinedSeq })),
      activeTurns: openGrants(events).map(grant => ({ agent: grant.body.agent, grantSeq: grant.seq, chainId: grant.body.chainId, triggerSeq: grant.body.triggerSeq })),
      waiting: [...this.#waits.values()].filter(wait => wait.groupId === groupId).sort((a, b) => a.sinceSeq - b.sinceSeq).map(({ groupId: _group, ...wait }) => wait),
    };
  }

  /** Logged events after a cursor; a cursor ahead of the log is refused (a hole is never guessed over). */
  eventsAfter(accountId: string, groupId: string, after: number): GroupEvent[] {
    const state = this.#own(accountId, groupId);
    if (after > state.headSeq) throw new GroupError("not_found", "cursor_ahead", "The resume position is ahead of this group's log.");
    return this.#store.events(groupId, after);
  }

  /** Live subscription for the SSE stream: logged events and live-only frames, from now on. */
  subscribe(accountId: string, groupId: string, listener: (item: GroupEvent | LiveFrame) => void): () => void {
    this.#own(accountId, groupId);
    let set = this.#listeners.get(groupId);
    if (set === undefined) { set = new Set(); this.#listeners.set(groupId, set); }
    set.add(listener);
    return () => { set!.delete(listener); if (set!.size === 0) this.#listeners.delete(groupId); };
  }

  subscribers(groupId: string): number { return this.#listeners.get(groupId)?.size ?? 0; }

  // ---- writes ---------------------------------------------------------------------------------------------------------------

  /** Checks one Agent may be added by `accountId`. Only an Agent's owner adds it. */
  #checkAddable(accountId: string, ref: AgentRef): GroupAgentInfo {
    if (ref.ownerAccountId !== accountId) throw new GroupError("not_granted", "not_owner", "Only an Agent's owner can add it to a group. Ask its owner to add it from their own account.");
    const info = this.#options.directory.agent(accountId, ref);
    if (info === null) throw new GroupError("not_found", "agent_not_found", "That Agent does not exist or is not available to you.");
    if (info.kind === "a2a") throw new GroupError("not_granted", "not_owner", "An imported A2A Agent belongs to its provider, not to the person who imported it, so it cannot be added to a group. Its owner can add it from their own VoxLoom.");
    if (info.kind !== "local" && info.kind !== "qca") throw new GroupError("not_granted", "qca_unsupported", "This kind of Agent cannot be a group member in this version; only local Agents and Qoder Cloud Agents you connected can.");
    if (!info.enabled) throw new GroupError("invalid_request", "agent_disabled", "That Agent is disabled.");
    return info;
  }

  create(accountId: string, input: { name: string; agents: AgentRef[]; routing?: GroupRouting; home?: string | null }): GroupView {
    const name = cleanName(input.name);
    if (input.home !== undefined && input.home !== null) throw new GroupError("invalid_request", "home_unsupported", "A group lives on this engine in this version; home must be omitted or null.");
    if (input.agents.length > GROUP_LIMITS.agentsPerRequestMax) throw new GroupError("invalid_request", "member_limit", `At most ${GROUP_LIMITS.agentsPerRequestMax} Agents can be added at once.`);
    if (!this.#options.directory.accountEnabled(accountId)) throw new GroupError("not_found", "group_not_found", "Group not found.");
    if (this.#store.groupCountOf(accountId) >= GROUP_LIMITS.groupsPerAccountMax) throw new GroupError("invalid_request", "group_limit", `An account has at most ${GROUP_LIMITS.groupsPerAccountMax} groups.`);
    const infos = dedupeAgents(input.agents).map(ref => this.#checkAddable(accountId, ref));
    const creator: HumanRef = { kind: "human", accountId };
    const routing = input.routing ?? defaultRouting(infos.length);
    checkRouting(routing, infos.map(info => info.ref));
    const groupId = newGroupId(this.#now);
    const label = this.#options.directory.accountLabel(accountId);
    const written = this.#store.append(groupId, () => {
      const at = this.#now;
      const empty = foldGroup([{ groupId, seq: 1, eventId: "-", author: creator, at, type: "group.created", body: { name, routing, settings: DEFAULT_SETTINGS(), creator } }])!;
      const creatorHandle = reserveHandle(new Set(), handleBase(label, "Me"));
      const plans = planAddAgents({ ...empty, members: [{ ref: creator, handle: creatorHandle, displayName: label, role: "admin", via: [], own: true, joinedSeq: 2 }] }, new Set([creatorHandle]),
        infos.map(info => ({ ref: info.ref, name: info.name, ownerLabel: label, kind: info.kind })));
      return [
        { eventId: `create-${groupId}`, author: creator, at, event: { type: "group.created", body: { name, routing, settings: DEFAULT_SETTINGS(), creator } } },
        { eventId: `join-${groupId}-creator`, author: creator, at, event: { type: "member.joined", body: { member: creator, role: "admin", handle: creatorHandle, displayName: label, own: true } } },
        ...plans.map((plan, index): NewEvent => ({ eventId: `join-${groupId}-${index}`, author: creator, at, event: { type: "member.joined", body: { member: agentMember(plan.member), role: "member", handle: plan.handle, displayName: plan.displayName, ...(plan.agentKind === undefined ? {} : { agentKind: plan.agentKind }), ownerOf: plan.ownerOf } } })),
      ];
    }, accountId);
    this.#emit(accountId, written);
    return this.get(accountId, groupId);
  }

  patch(accountId: string, groupId: string, input: { name?: string; routing?: GroupRouting; settings?: { chain?: Partial<GroupSettings["chain"]>; waiting?: Partial<GroupSettings["waiting"]>; home?: string | null; history?: GroupSettings["history"] } }): GroupView {
    const written = this.#store.append(groupId, state => {
      const current = this.#own(accountId, groupId);
      if (state === null) throw new GroupError("not_found", "group_not_found", "Group not found.");
      const body: Extract<GroupEvent, { type: "settings.changed" }>["body"] = {};
      if (input.name !== undefined) { const name = cleanName(input.name); if (name !== current.name) body.name = name; }
      if (input.routing !== undefined) { checkRouting(input.routing, agentRefs(current)); if (JSON.stringify(input.routing) !== JSON.stringify(current.routing)) body.routing = input.routing; }
      if (input.settings !== undefined) {
        const next: Partial<GroupSettings> = {};
        if (input.settings.home !== undefined) { if (input.settings.home !== null) throw new GroupError("invalid_request", "home_unsupported", "A group lives on this engine in this version; home must be null."); }
        if (input.settings.history !== undefined && input.settings.history !== current.settings.history) {
          if (input.settings.history !== "all" && input.settings.history !== "from_join") throw new GroupError("invalid_request", "invalid_history", "history must be all or from_join.");
          next.history = input.settings.history;
        }
        if (input.settings.waiting !== undefined) {
          const given = input.settings.waiting.ownerTimeoutSeconds;
          if (given !== undefined && (!Number.isSafeInteger(given) || given < OWNER_TIMEOUT_SECONDS.min || given > OWNER_TIMEOUT_SECONDS.max)) {
            throw new GroupError("invalid_request", "invalid_waiting", `settings.waiting.ownerTimeoutSeconds must be an integer from ${OWNER_TIMEOUT_SECONDS.min} to ${OWNER_TIMEOUT_SECONDS.max}.`);
          }
          const waiting = clampWaiting({ ...current.settings.waiting, ...input.settings.waiting });
          if (JSON.stringify(waiting) !== JSON.stringify(current.settings.waiting)) next.waiting = waiting;
        }
        if (input.settings.chain !== undefined) {
          const chain = clampChain({ ...current.settings.chain, ...input.settings.chain });
          for (const key of ["maxRuns", "maxRunsPerAgent"] as const) {
            const given = input.settings.chain[key];
            if (given !== undefined && (!Number.isSafeInteger(given) || given < 1 || given > (key === "maxRuns" ? CHAIN_RUNS : 3))) throw new GroupError("invalid_request", "invalid_chain", `settings.chain.${key} must be an integer from 1 to ${key === "maxRuns" ? CHAIN_RUNS : 3}.`);
          }
          if (JSON.stringify(chain) !== JSON.stringify(current.settings.chain)) next.chain = chain;
        }
        if (Object.keys(next).length > 0) body.settings = next;
      }
      if (Object.keys(body).length === 0) return [];
      return [{ eventId: `set-${newGroupId(this.#now)}`, author: current.creator, at: this.#now, event: { type: "settings.changed", body } }];
    });
    this.#emit(accountId, written);
    return this.get(accountId, groupId);
  }

  /** Leaving as the group's one person ends the group: the log is kept, the group is no longer listed or served, and its running turns are cancelled. */
  remove(accountId: string, groupId: string): void {
    const written = this.#store.append(groupId, () => {
      const current = this.#own(accountId, groupId);
      return [{ eventId: `del-${newGroupId(this.#now)}`, author: current.creator, at: this.#now, event: { type: "group.deleted", body: { by: current.creator } } }];
    });
    this.#emit(accountId, written);
  }

  addMembers(accountId: string, groupId: string, agents: AgentRef[]): GroupView {
    this.#own(accountId, groupId); // another account's group is not found, whatever is being added
    if (agents.length === 0 || agents.length > GROUP_LIMITS.agentsPerRequestMax) throw new GroupError("invalid_request", "invalid_agents", `agents must list 1 to ${GROUP_LIMITS.agentsPerRequestMax} Agents.`);
    const infos = dedupeAgents(agents).map(ref => this.#checkAddable(accountId, ref));
    const written = this.#store.append(groupId, () => {
      const current = this.#own(accountId, groupId);
      const taken = new Set(handlesOf(this.#store.events(groupId)).values());
      const plans = planAddAgents(current, taken, infos.map(info => ({ ref: info.ref, name: info.name, ownerLabel: this.#options.directory.accountLabel(info.ref.ownerAccountId), kind: info.kind })));
      const out: NewEvent[] = plans.map(plan => ({ eventId: `join-${newGroupId(this.#now)}`, author: current.creator as EventAuthor, at: this.#now, event: { type: "member.joined" as const,
        body: { member: agentMember(plan.member), role: "member" as const, handle: plan.handle, displayName: plan.displayName, ...(plan.agentKind === undefined ? {} : { agentKind: plan.agentKind }), ownerOf: plan.ownerOf, ...(plan.ownerHandle === undefined ? {} : { ownerHandle: plan.ownerHandle, ownerDisplayName: plan.ownerDisplayName! }) } } }));
      const after = [...agentRefs(current), ...plans.map(plan => plan.member)];
      const changed = routingAfterMembership(current.routing, after);
      if (changed !== null) out.push({ eventId: `set-${newGroupId(this.#now)}`, author: { kind: "system" }, at: this.#now, event: { type: "settings.changed", body: { routing: changed.routing, reason: changed.reason } } });
      return out;
    });
    this.#emit(accountId, written);
    return this.get(accountId, groupId);
  }

  removeAgent(accountId: string, groupId: string, ref: AgentRef): GroupView {
    const written = this.#store.append(groupId, () => {
      const current = this.#own(accountId, groupId);
      if (!hasAgent(current, ref)) throw new GroupError("not_found", "member_not_found", "That Agent is not in the group.");
      const cascade = cascadeOfRemoving(current, ref);
      const out: NewEvent[] = [{ eventId: `rm-${newGroupId(this.#now)}`, author: current.creator, at: this.#now, event: { type: "member.removed", body: { member: agentMember(ref), by: current.creator, cascade } } }];
      const changed = routingAfterMembership(current.routing, agentRefs(current).filter(agent => !sameAgent(agent, ref)));
      if (changed !== null) out.push({ eventId: `set-${newGroupId(this.#now)}`, author: { kind: "system" }, at: this.#now, event: { type: "settings.changed", body: { routing: changed.routing, reason: "facilitator_removed" } } });
      return out;
    });
    this.#emit(accountId, written);
    return this.get(accountId, groupId);
  }

  /** Posts the person's message. Idempotent on `eventId`: the same submission again answers the event already logged (`replayed`); a different one under that id is a conflict. */
  post(accountId: string, groupId: string, input: { eventId: string; text: string; mentions?: Mention[]; replyTo?: string }): { event: Extract<GroupEvent, { type: "message.posted" }>; replayed: boolean } {
    if (typeof input.eventId !== "string" || !EVENT_ID.test(input.eventId)) throw new GroupError("invalid_request", "invalid_event_id", "eventId must be 8-64 characters from A-Z a-z 0-9 . _ -.");
    const text = input.text;
    if (typeof text !== "string" || text.trim() === "" || !text.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) throw new GroupError("invalid_request", "invalid_text", "text must be a non-empty string without control characters.");
    if (text.length > GROUP_LIMITS.messageMaxChars) throw new GroupError("payload_too_large", "text_too_long", `A message has at most ${GROUP_LIMITS.messageMaxChars} characters.`);
    const explicit = input.mentions ?? [];
    if (explicit.length > GROUP_LIMITS.mentionsMax) throw new GroupError("invalid_request", "invalid_mentions", `At most ${GROUP_LIMITS.mentionsMax} mentions.`);
    const state = this.#own(accountId, groupId);
    const existing = this.#store.byEventId(groupId, input.eventId);
    if (existing !== null) {
      if (existing.type === "message.posted" && existing.author.kind === "human" && existing.author.accountId === accountId && existing.body.text === text && existing.body.replyTo === input.replyTo
        && explicit.every(mention => existing.body.mentions.some(stored => sameAgent(stored, mention)))) return { event: existing, replayed: true };
      throw new GroupError("idempotency_conflict", "event_id_reused", "This eventId was already used for a different event.");
    }
    if (!hasHuman(state, accountId)) throw new GroupError("not_granted", "not_member", "You are not a member of this group.");
    for (const mention of explicit) if (!hasAgent(state, mention)) throw new GroupError("invalid_request", "unknown_mention", "A mentioned Agent is not in the group.");
    if (input.replyTo !== undefined) {
      const target = typeof input.replyTo === "string" ? this.#store.byEventId(groupId, input.replyTo) : null;
      if (target === null || target.type !== "message.posted") throw new GroupError("invalid_request", "unknown_reply_target", "replyTo must be the eventId of a message in this group.");
    }
    const author: MemberRef = { kind: "human", accountId };
    const written = this.#store.append(groupId, (current, head) => {
      const live = current ?? state;
      const merged = dedupeAgents([...mentionsInText(live, text), ...explicit]).map(ref => ({ ownerAccountId: ref.ownerAccountId, agentId: ref.agentId }));
      const posted: NewEvent = { eventId: input.eventId, author, at: this.#now, event: { type: "message.posted", body: { text, mentions: merged, ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }) } } };
      return [posted, ...this.#planTurns(live, groupId, head + 1, input.eventId, author, merged, input.eventId, head + 1)];
    });
    this.#emit(accountId, written);
    this.#startGrants(accountId, written);
    return { event: written[0] as Extract<GroupEvent, { type: "message.posted" }>, replayed: false };
  }

  /** Moves the read marker of the caller forward (never back, never past the head). */
  read(accountId: string, groupId: string, seq: number): { readSeq: number; unread: number } {
    const state = this.#own(accountId, groupId);
    if (!Number.isSafeInteger(seq) || seq < 0) throw new GroupError("invalid_request", "invalid_seq", "seq must be a non-negative integer.");
    const readSeq = this.#store.markRead(groupId, accountId, Math.min(seq, state.headSeq));
    return { readSeq, unread: this.#store.unread(groupId, accountId) };
  }

  // ---- turns ----------------------------------------------------------------------------------------------------------------

  /**
   * The events a posted message causes: one `turn.granted` per Agent that gets the turn, or a `turn.ended` that says why it did not
   * (chain caps); the grants planned so far in the same call count against the chain.
   */
  #planTurns(state: GroupState, groupId: string, triggerSeq: number, triggerEventId: string, author: MemberRef, mentions: AgentRef[], chainId: string, upToSeq: number): NewEvent[] {
    const out: NewEvent[] = [];
    const chain = grantsOfChain(this.#store.events(groupId), chainId);
    for (const target of routeMessage(state, author, mentions)) {
      const eventId = `grant-${triggerEventId}-${agentKey(target.agent)}`.slice(0, 200);
      if (this.#store.byEventId(groupId, eventId) !== null) continue;
      const verdict = admitTurn(state.settings, chain, target.agent);
      if (verdict === "ok") {
        chain.push(target.agent);
        out.push({ eventId, author: { kind: "system" }, at: this.#now, event: { type: "turn.granted", body: { agent: target.agent, upToSeq, chainId, triggerSeq, reason: target.reason } } });
      } else {
        out.push({ eventId: `end-${eventId}`, author: agentMember(target.agent), at: this.#now, event: { type: "turn.ended", body: { agent: target.agent, outcome: "unavailable", chainId, grantSeq: null, triggerSeq, reason: verdict } } });
      }
    }
    return out;
  }

  #startGrants(accountId: string, events: readonly GroupEvent[]): void {
    for (const event of events) if (event.type === "turn.granted") this.#enqueueTurn(accountId, event);
  }

  /** Resumes the turns a restart interrupted (grants without an end). Call once after the ports are wired. */
  resume(): void {
    for (const groupId of this.#store.allOpenGroupIds()) {
      const accountId = this.#store.creatorOf(groupId);
      if (accountId === null) continue;
      for (const grant of openGrants(this.#store.events(groupId))) this.#enqueueTurn(accountId, grant);
    }
  }

  #enqueueTurn(accountId: string, grant: Extract<GroupEvent, { type: "turn.granted" }>): void {
    const lane = `${grant.groupId}|${agentKey(grant.body.agent)}`;
    const key = `${lane}|${grant.seq}`;
    if (this.#running.has(key)) return;
    this.#running.add(key);
    const previous = this.#lanes.get(lane) ?? Promise.resolve();
    const next = previous.then(() => this.#runTurn(accountId, grant)).catch(() => {}).finally(() => { this.#running.delete(key); if (this.#lanes.get(lane) === next) this.#lanes.delete(lane); });
    this.#lanes.set(lane, next);
  }

  /** Resolves when no turn is running (tests, shutdown). */
  async idle(): Promise<void> { while (this.#lanes.size > 0) await Promise.allSettled([...this.#lanes.values()]); }

  #live(groupId: string, frame: LiveFrame): void {
    for (const listener of [...(this.#listeners.get(groupId) ?? [])]) { try { listener(frame); } catch { /* one reader never blocks the turn */ } }
  }

  #gone(groupId: string, agent: AgentRef): boolean {
    const state = this.#store.state(groupId);
    return this.#closed || state === null || state.deleted || !hasAgent(state, agent);
  }

  async #runTurn(accountId: string, grant: Extract<GroupEvent, { type: "turn.granted" }>): Promise<void> {
    const { groupId } = grant;
    const { agent, chainId, triggerSeq } = grant.body;
    const end = (outcome: TurnOutcome, reason?: string, detail?: string): void => { this.#commitEnd(accountId, grant, outcome, reason, detail); };
    if (this.#closed) return;
    if (this.#store.events(groupId, grant.seq).some(event => event.type === "turn.ended" && event.body.grantSeq === grant.seq)) return;
    let state = this.#store.state(groupId);
    if (state === null || state.deleted) return;
    if (!hasAgent(state, agent)) { end("cancelled", "not_member"); return; }
    const events = this.#store.events(groupId).filter(event => event.seq <= grant.body.upToSeq);
    const input = renderTurnInput({ state, events, agent, triggerSeq, upToSeq: grant.body.upToSeq });
    this.#live(groupId, { type: "turn.typing", groupId, agent, chainId, grantSeq: grant.seq });
    let runId: string;
    try {
      ({ runId } = await this.#options.turns.start({ accountId, agent, input, idempotencyKey: `group:${groupId}:${grant.seq}`, conversation: groupConversationId(groupId, agent), groupId, grantSeq: grant.seq }));
    } catch (error) {
      if (error instanceof TurnRefused) end(error.outcome, error.reason, error.detail);
      else end("failed", "start_failed");
      return;
    }
    const waitKey = `${groupId}|${grant.seq}`;
    let deadline = Date.now() + (this.#options.turnTimeoutMs ?? GROUP_TURN_TIMEOUT_MS);
    let cursor = 0;
    /** When the current wait for the owner began (null while the run is working), and the last wait kind the log shows for this turn. */
    let waitingSince: number | null = null;
    let loggedKind: WaitKind | null = waitsOfGrant(this.#store.events(groupId, grant.seq), grant.seq).at(-1)?.body.kind ?? null;
    try {
      for (;;) {
        // Shutting the service down leaves the run as it is (a parked approval survives a restart; `resume()` picks the turn up again).
        if (this.#closed) return;
        if (this.#gone(groupId, agent)) {
          try { await this.#options.turns.cancel(accountId, runId); } catch { /* the run ends by its own limits */ }
          state = this.#store.state(groupId);
          if (state !== null && !state.deleted) end("cancelled", "removed");
          return;
        }
        let poll: TurnPoll;
        try { poll = await this.#options.turns.poll(accountId, runId, cursor); }
        catch { end("failed", "poll_failed"); return; }
        cursor = poll.cursor;
        for (const delta of poll.deltas) this.#live(groupId, { type: "message.delta", groupId, agent, chainId, grantSeq: grant.seq, delta });
        if (poll.state === "waiting") {
          // The turn stays open and parked: only the Agent's owner can decide (the run's own approval routes), nobody else's message moves it.
          waitingSince ??= Date.now();
          if (loggedKind !== poll.kind) { loggedKind = poll.kind; this.#commitWaiting(accountId, grant, poll.kind); }
          const sinceSeq = waitsOfGrant(this.#store.events(groupId, grant.seq), grant.seq).at(-1)?.seq ?? grant.seq;
          this.#waits.set(waitKey, { groupId, agent, grantSeq: grant.seq, runId, kind: poll.kind, sinceSeq });
          const limit = this.#options.ownerTimeoutMs ?? clampWaiting(this.#store.state(groupId)?.settings.waiting).ownerTimeoutSeconds * 1000;
          if (Date.now() - waitingSince > limit) { try { await this.#options.turns.cancel(accountId, runId); } catch { /* best effort */ } end("failed", "owner_timeout"); return; }
          await Bun.sleep((this.#options.pollMs ?? 100) * 5);
          continue;
        }
        if (waitingSince !== null) {
          // The owner decided: the run works again. The time spent waiting is not the Agent's time.
          deadline += Date.now() - waitingSince;
          waitingSince = null;
          loggedKind = null;
          this.#waits.delete(waitKey);
          this.#live(groupId, { type: "turn.typing", groupId, agent, chainId, grantSeq: grant.seq });
        }
        if (poll.state === "refused") { try { await this.#options.turns.cancel(accountId, runId); } catch { /* best effort */ } end(poll.outcome, poll.reason, poll.detail); return; }
        if (poll.state === "done") { this.#commitResult(accountId, grant, poll); return; }
        if (Date.now() > deadline) { try { await this.#options.turns.cancel(accountId, runId); } catch { /* best effort */ } end("failed", "timeout"); return; }
        await Bun.sleep(this.#options.pollMs ?? 100);
      }
    } finally { this.#waits.delete(waitKey); }
  }

  #commitWaiting(accountId: string, grant: Extract<GroupEvent, { type: "turn.granted" }>, kind: WaitKind): void {
    if (this.#closed) return;
    try {
      const written = this.#store.append(grant.groupId, state => {
        if (state === null || state.deleted) return [];
        const count = waitsOfGrant(this.#store.events(grant.groupId, grant.seq), grant.seq).length;
        return [{ eventId: `wait-${grant.seq}-${count}`, author: agentMember(grant.body.agent), at: this.#now, event: { type: "turn.waiting", body: { agent: grant.body.agent, chainId: grant.body.chainId, grantSeq: grant.seq, kind } } }];
      });
      this.#emit(accountId, written);
    } catch { /* a repeated record (the eventId is unique) or a closed store */ }
  }

  #commitEnd(accountId: string, grant: Extract<GroupEvent, { type: "turn.granted" }>, outcome: TurnOutcome, reason?: string, detail?: string): void {
    if (this.#closed) return;
    try {
      const written = this.#store.append(grant.groupId, state => {
        if (state === null || state.deleted) return [];
        return [{ eventId: `end-${grant.seq}`, author: agentMember(grant.body.agent), at: this.#now, event: { type: "turn.ended", body: { agent: grant.body.agent, outcome, chainId: grant.body.chainId, grantSeq: grant.seq, triggerSeq: grant.body.triggerSeq, ...(reason === undefined ? {} : { reason }), ...(detail === undefined || detail === "" ? {} : { detail: Array.from(detail).slice(0, TURN_DETAIL_MAX_CHARS).join("") }) } } }];
      });
      this.#emit(accountId, written);
    } catch { /* a repeated end (the eventId is unique) or a closed store: the first record stands */ }
  }

  #commitResult(accountId: string, grant: Extract<GroupEvent, { type: "turn.granted" }>, done: Extract<TurnPoll, { state: "done" }>): void {
    const { groupId } = grant;
    const { agent, chainId, triggerSeq } = grant.body;
    const text = done.text?.trim() ?? "";
    if (done.status === "cancelled") { this.#commitEnd(accountId, grant, "cancelled", done.reason, done.detail); return; }
    if (done.status === "failed") { this.#commitEnd(accountId, grant, "failed", done.reason ?? "run_failed", done.detail); return; }
    if (text === "" || text === "NO_REPLY") { this.#commitEnd(accountId, grant, "silent"); return; }
    if (this.#closed) return;
    try {
      const written = this.#store.append(groupId, (state, head) => {
        if (state === null || state.deleted) return [];
        if (!hasAgent(state, agent)) return [{ eventId: `end-${grant.seq}`, author: agentMember(agent), at: this.#now, event: { type: "turn.ended", body: { agent, outcome: "cancelled", chainId, grantSeq: grant.seq, triggerSeq, reason: "removed" } } }];
        const clipped = Array.from(text).slice(0, GROUP_LIMITS.messageMaxChars).join("");
        const author = agentMember(agent);
        const mentions = mentionsInText(state, clipped).filter(mention => !sameAgent(mention, agent));
        const trigger = this.#store.event(groupId, triggerSeq);
        const posted: NewEvent = { eventId: `reply-${grant.seq}`, author, at: this.#now, event: { type: "message.posted", body: { text: clipped, mentions, ...(trigger?.type === "message.posted" ? { replyTo: trigger.eventId } : {}) } } };
        const ended: NewEvent = { eventId: `end-${grant.seq}`, author, at: this.#now, event: { type: "turn.ended", body: { agent, outcome: "replied", chainId, grantSeq: grant.seq, triggerSeq, messageSeq: head + 1 } } };
        return [posted, ended, ...this.#planTurns(state, groupId, head + 1, `reply-${grant.seq}`, author, mentions, chainId, head + 1)];
      });
      this.#emit(accountId, written);
      this.#startGrants(accountId, written);
    } catch { /* a repeated commit (the reply's eventId is unique): the first record stands */ }
  }

  // ---- fan-out --------------------------------------------------------------------------------------------------------------

  #emit(accountId: string, events: readonly GroupEvent[]): void {
    const changed = new Set<string>();
    for (const event of events) {
      for (const listener of [...(this.#listeners.get(event.groupId) ?? [])]) { try { listener(event); } catch { /* one reader never blocks the writer */ } }
      this.#options.activity?.(accountId, { type: "group.activity", groupId: event.groupId, groupSeq: event.seq });
      if (event.type === "group.created" || event.type === "group.deleted" || event.type === "settings.changed" || event.type === "member.joined" || event.type === "member.left" || event.type === "member.removed") changed.add(event.groupId);
    }
    for (const groupId of changed) this.#options.activity?.(accountId, { type: "group.changed", groupId });
  }
}

function cleanName(value: unknown): string {
  if (typeof value !== "string") throw new GroupError("invalid_request", "invalid_name", "name must be a string.");
  const name = value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").replace(/\s+/gu, " ").trim();
  if (name === "" || name.length > GROUP_LIMITS.nameMaxChars) throw new GroupError("invalid_request", "invalid_name", `name must be 1-${GROUP_LIMITS.nameMaxChars} characters.`);
  return name;
}

function dedupeAgents<T extends AgentRef>(agents: readonly T[]): T[] {
  const seen = new Set<string>();
  return agents.filter(agent => { const key = agentKey(agent); if (seen.has(key)) return false; seen.add(key); return true; });
}

export const isRoutingPolicy = (value: unknown): value is GroupRouting["policy"] => (ROUTING_POLICIES as readonly unknown[]).includes(value);
