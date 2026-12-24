/**
 * Account event stream of the Agent API (`capabilities.accountEvents`, `GET /events`).
 *
 * Events say WHAT changed, never its content: a client re-reads the list the event names. Three parts:
 *  - {@link AccountEventHub}: one bounded in-memory ring per account (newest {@link ACCOUNT_EVENTS.ringMax} events, at most
 *    {@link ACCOUNT_EVENTS.ringMs} old), a live fan-out to subscribers, and the resume rule. Publishing never throws.
 *  - {@link AccountEventWatcher}: turns "something may have changed" nudges into exact events by comparing what the
 *    endpoints would answer now with what they answered before. Agent definitions live in per-account worker processes, so
 *    the registry write layer cannot call this process; every write funnel the parent can see nudges instead, and a slow
 *    safety-net tick catches the rest. Comparing the endpoint's own answer also gives the ordering guarantee: `models.changed`
 *    is published only once `GET /models` returns the new list.
 *  - {@link sseFrame} / {@link openAccountEventStream}: the SSE framing and backpressure.
 *
 * Sequence numbers are per account and start above this process's start time in milliseconds, so a cursor from a previous
 * process is always older than the ring and answered with `reset`.
 */
import { AGENT_API_ACCOUNT_EVENTS } from "./contract.ts";

export const ACCOUNT_EVENTS = {
  ...AGENT_API_ACCOUNT_EVENTS,
  /** A subscriber that has this many frames queued unread is closed; it resumes from its cursor. */
  backlogMax: 256,
  /** The watcher's safety-net pass over watched accounts. */
  watchTickMs: 2_000,
  /** The delay that folds a burst of nudges into one comparison. */
  nudgeDebounceMs: 50,
} as const;

export type AccountChangeState = "pending" | "approved" | "applied" | "rejected" | "expired" | "stale" | "failed";

/** What happened; `seq` and `at` are added by the hub. */
export type AccountEventBody =
  | { type: "agent.changed"; ownerAccountId: string; agentId: string; /** The Agent's new revision; null when it is gone from the caller's Agent list (deleted, disabled or no longer granted). */ revision: number | null }
  /** An inbound A2A task parked waiting for the owner's approval; decide it in the Console. `approvals` never carries confirmation codes. */
  | { type: "a2a.approval"; taskId: string; ownerAccountId: string; approvals: Array<{ kind: "mcp_tool" | "personal_action"; tool: string; serverId: string; level: "write" | "high"; argsSummary: string; reason?: "destructive" | "external_send" }> }
  /** `capabilities.a2aInbox`: an inbound A2A exchange on an owned Agent settled (re-read `GET /agents/:owner/:agent/a2a-inbox`). */
  | { type: "a2a.inbound"; ownerAccountId: string; agentId: string; taskId: string; state: string }
  | { type: "models.changed" }
  /** G3: the Agent's nightly Dream wrote a report with group sections (read it with `GET /agents/:owner/:agent/dream-report`). */
  | { type: "dream.report"; reportId: string; ownerAccountId: string; agentId: string }
  /** G3: a pin proposal or a pin of this group changed (a proposal waits for a human, a pin was added or removed): re-read `GET /groups/:id`. */
  | { type: "pin.changed"; groupId: string }
  | { type: "group.changed"; groupId: string }
  | { type: "group.activity"; groupId: string; /** The group's own sequence of the logged event (the frame's `seq` is the account cursor). */ groupSeq: number }
  | { type: "change.pending"; changeId: string }
  | { type: "change.settled"; changeId: string; state: Exclude<AccountChangeState, "pending"> }
  /** `capabilities.contacts`: a contact or contact request of this account changed (a request arrived, was answered, or a contact ended): re-read `GET /contacts`. */
  | { type: "contact.changed"; contactId: string }
  /** `capabilities.friends`: a friend request of this account came, was answered or ended: re-read `GET /friends`. */
  | { type: "friend.changed" }
  /** `capabilities.friendAsks`: an Agent wants something done with the account's friends; the first app that takes it (`POST /friends/asks/:id/take`) does it. */
  | { type: "friend.asked"; askId: string }
  /** `capabilities.teams`: a team of this account changed (members, opened Agents, its code), or the account is no longer in it: re-read `GET /teams`. */
  | { type: "team.changed"; teamId: string }
  | { type: "watch.changed"; watchId: string; status: string }
  | { type: "watch.triggered"; watchId: string; status: string; title: string; ownerAccountId: string; agentId: string; conversationId: string | null }
  /** `capabilities.twinDrafts`: a digital twin reply draft entered approval or settled; re-read `GET /twin-drafts`. */
  | { type: "twin.draft"; draftId: string; status: string }
  /** `capabilities.conversationWake`: a run began in a conversation without the client having started it (`origin: "wake"`, the Agent was woken by finished background work): attach to `runId`. */
  | { type: "conversation.run_started"; conversationId: string; ownerAccountId: string; agentId: string; runId: string; origin: "wake" };

export type AccountEvent = AccountEventBody & { seq: number; at: number };
/** `ready`: first frame of every stream, carrying the account's newest cursor. `reset`: the cursor is unusable; re-read everything, then continue from `seq`. */
export type AccountControlEvent = { type: "ready" | "reset"; seq: number };

export const isManagementOnly = (type: string): boolean => (ACCOUNT_EVENTS.managementOnly as readonly string[]).includes(type);

export interface AccountSubscription {
  /** Frames after the requested cursor, or `reset` when the cursor cannot be honoured. Live events follow through `onEvent`. */
  initial: Array<AccountEvent | AccountControlEvent>;
  unsubscribe(): void;
}

interface AccountRing { events: AccountEvent[]; head: number; floor: number; listeners: Set<(event: AccountEvent) => void> }

export class AccountEventHub {
  readonly #rings = new Map<string, AccountRing>();
  readonly #base: number;
  readonly #now: () => number;
  readonly #nudges = new Set<() => void>();

  constructor(now: () => number = Date.now) {
    this.#now = now;
    this.#base = now();
  }

  #ring(accountId: string): AccountRing {
    let ring = this.#rings.get(accountId);
    if (ring === undefined) { ring = { events: [], head: this.#base, floor: this.#base, listeners: new Set() }; this.#rings.set(accountId, ring); }
    return ring;
  }

  #trim(ring: AccountRing): void {
    const oldest = this.#now() - ACCOUNT_EVENTS.ringMs;
    let drop = Math.max(0, ring.events.length - ACCOUNT_EVENTS.ringMax);
    while (drop < ring.events.length && ring.events[drop]!.at < oldest) drop += 1;
    if (drop > 0) { ring.floor = ring.events[drop - 1]!.seq; ring.events.splice(0, drop); }
  }

  /** Records and fans out one event of one account. Never throws and never waits for a subscriber. */
  publish(accountId: string, body: AccountEventBody): void {
    try {
      const ring = this.#ring(accountId);
      ring.head += 1;
      const event = { ...body, seq: ring.head, at: this.#now() } as AccountEvent;
      ring.events.push(event);
      this.#trim(ring);
      for (const listener of [...ring.listeners]) { try { listener(event); } catch { /* one subscriber never blocks another or the writer */ } }
    } catch { /* an event is a hint: losing one is repaired by the next list read */ }
  }

  /** The newest cursor of the account (a never-used account is at the process base). */
  head(accountId: string): number { return this.#rings.get(accountId)?.head ?? this.#base; }

  /** Number of live subscribers of the account. */
  subscribers(accountId: string): number { return this.#rings.get(accountId)?.listeners.size ?? 0; }

  /**
   * Subscribes to the account. `after` null starts live (nothing replayed). A cursor older than the ring (including every cursor of
   * an earlier process) or newer than the head yields one `reset`; `reset` and replay never mix. `accept` filters by the caller's scope.
   */
  subscribe(accountId: string, after: number | null, accept: (type: string) => boolean, onEvent: (event: AccountEvent) => void): AccountSubscription {
    const ring = this.#ring(accountId);
    this.#trim(ring);
    const initial: AccountSubscription["initial"] = [{ type: "ready", seq: ring.head }];
    if (after !== null) {
      if (after < ring.floor || after > ring.head) initial.push({ type: "reset", seq: ring.head });
      else for (const event of ring.events) if (event.seq > after && accept(event.type)) initial.push(event);
    }
    const listener = (event: AccountEvent): void => { if (accept(event.type)) onEvent(event); };
    ring.listeners.add(listener);
    return { initial, unsubscribe: () => { ring.listeners.delete(listener); } };
  }

  /** The watcher registers here; a write funnel calls {@link nudge}. */
  onNudge(listener: () => void): () => void { this.#nudges.add(listener); return () => { this.#nudges.delete(listener); }; }
  /** "Some Agent or model setting may have changed." Cheap, synchronous and safe to call from any write path. */
  nudge(): void { for (const listener of [...this.#nudges]) { try { listener(); } catch { /* never reaches the write */ } } }
}

/** One SSE frame. `data` is one line of JSON, so no event can break the framing. */
export function sseFrame(event: AccountEvent | AccountControlEvent): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** Parses `Last-Event-ID` / `?after=`: null when absent. Throws a TypeError message fit for `invalid_request` when malformed. */
export function parseEventCursor(header: string | null, query: string | null): number | null {
  const raw = header ?? query;
  if (raw === null) return null;
  if (!/^\d{1,15}$/u.test(raw)) throw new TypeError("The resume position must be a non-negative integer.");
  return Number(raw);
}

export interface AccountEventStreamOptions {
  hub: AccountEventHub;
  accountId: string;
  after: number | null;
  /** Whether this caller may see an event type (usage keys do not see management-only events). */
  accept(type: string): boolean;
  signal: AbortSignal;
  keepaliveMs?: number;
  backlogMax?: number;
}

/** The SSE response body: replay, then live events, `: keepalive` comments, closing on abort or when the reader falls behind. */
export function openAccountEventStream(options: AccountEventStreamOptions): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let finish: () => void = () => {};
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let timer: ReturnType<typeof setInterval> | undefined;
      let subscription: AccountSubscription | undefined;
      finish = (): void => {
        if (closed) return;
        closed = true;
        if (timer !== undefined) clearInterval(timer);
        subscription?.unsubscribe();
        options.signal.removeEventListener("abort", finish);
        try { controller.close(); } catch { /* already cancelled */ }
      };
      const write = (text: string): void => {
        if (closed) return;
        // A reader that does not drain reconnects with its cursor instead of growing an unbounded queue.
        if ((controller.desiredSize ?? 0) < -(options.backlogMax ?? ACCOUNT_EVENTS.backlogMax)) { finish(); return; }
        try { controller.enqueue(encoder.encode(text)); } catch { finish(); }
      };
      options.signal.addEventListener("abort", finish, { once: true });
      if (options.signal.aborted) { finish(); return; }
      subscription = options.hub.subscribe(options.accountId, options.after, options.accept, event => write(sseFrame(event)));
      for (const frame of subscription.initial) write(sseFrame(frame));
      if (closed) return;
      timer = setInterval(() => write(": keepalive\n\n"), options.keepaliveMs ?? ACCOUNT_EVENTS.keepaliveMs);
      (timer as { unref?: () => void }).unref?.();
    },
    cancel() { finish(); },
  });
}

/** What the watcher reads for one account: the same answers `GET /agents` and `GET /models` give. */
export interface AccountProbe {
  /** `ownerAccountId/agentId` to revision, as listed for this account now. */
  agents(): Map<string, number>;
  /** A fingerprint of the model list and default `GET /models` would return now; null when the caller cannot list models. */
  models(): Promise<string | null> | string | null;
}

interface Watched { probe: AccountProbe; agents: Map<string, number> | null; models: string | null | undefined; lastSeen: number }

/**
 * Publishes exact `agent.changed` / `models.changed` events for the accounts that have a subscriber now or had one within the ring's
 * window (so a reconnecting client's cursor stays valid). A comparison reads only; any failure leaves the previous baseline in place.
 */
export class AccountEventWatcher {
  readonly #watched = new Map<string, Watched>();
  readonly #hub: AccountEventHub;
  readonly #now: () => number;
  #timer: ReturnType<typeof setInterval> | undefined;
  #debounce: ReturnType<typeof setTimeout> | undefined;
  #running: Promise<void> | null = null;
  #again = false;
  #off: (() => void) | undefined;

  constructor(hub: AccountEventHub, now: () => number = Date.now) {
    this.#hub = hub; this.#now = now;
  }

  /** Starts watching (or refreshes) an account; its baseline is read on the first comparison and publishes nothing. Returns when that baseline exists. */
  async watch(accountId: string, probe: AccountProbe): Promise<void> {
    const known = this.#watched.get(accountId);
    if (known !== undefined) { known.probe = probe; known.lastSeen = this.#now(); return; }
    const entry: Watched = { probe, agents: null, models: undefined, lastSeen: this.#now() };
    this.#watched.set(accountId, entry);
    this.#start();
    await this.#baseline(entry);
  }

  async #baseline(entry: Watched): Promise<void> {
    try { entry.agents = entry.probe.agents(); } catch { /* retried by the next comparison */ }
    try { entry.models = await entry.probe.models(); } catch { /* same */ }
  }

  #start(): void {
    if (this.#timer !== undefined) return;
    this.#off = this.#hub.onNudge(() => this.nudge());
    this.#timer = setInterval(() => this.nudge(0), ACCOUNT_EVENTS.watchTickMs);
    (this.#timer as { unref?: () => void }).unref?.();
  }

  /** Schedules one comparison of every watched account; a burst becomes one pass. */
  nudge(delayMs: number = ACCOUNT_EVENTS.nudgeDebounceMs): void {
    if (this.#debounce !== undefined) return;
    this.#debounce = setTimeout(() => { this.#debounce = undefined; void this.compare(); }, delayMs);
    (this.#debounce as { unref?: () => void }).unref?.();
  }

  /** One comparison pass (exposed for tests). Passes never overlap; a nudge during a pass runs one more. */
  compare(): Promise<void> {
    if (this.#running !== null) { this.#again = true; return this.#running; }
    this.#running = (async () => {
      try {
        do {
          this.#again = false;
          for (const [accountId, entry] of [...this.#watched]) await this.#compareOne(accountId, entry);
        } while (this.#again);
      } finally { this.#running = null; }
    })();
    return this.#running;
  }

  async #compareOne(accountId: string, entry: Watched): Promise<void> {
    const time = this.#now();
    if (this.#hub.subscribers(accountId) > 0) entry.lastSeen = time;
    else if (time - entry.lastSeen > ACCOUNT_EVENTS.ringMs) { this.#watched.delete(accountId); if (this.#watched.size === 0) this.stop(); return; }
    try {
      const now = entry.probe.agents();
      const before = entry.agents;
      entry.agents = now;
      if (before !== null) {
        for (const [key, revision] of now) {
          if (before.get(key) !== revision) this.#agent(accountId, key, revision);
        }
        for (const key of before.keys()) if (!now.has(key)) this.#agent(accountId, key, null);
      }
    } catch { /* keep the old baseline: the next pass compares against it */ }
    try {
      const models = await entry.probe.models();
      const before = entry.models;
      entry.models = models;
      if (before !== undefined && models !== before && !(before === null && models === null)) this.#hub.publish(accountId, { type: "models.changed" });
    } catch { /* same */ }
  }

  #agent(accountId: string, key: string, revision: number | null): void {
    const slash = key.indexOf("/");
    if (slash <= 0) return;
    this.#hub.publish(accountId, { type: "agent.changed", ownerAccountId: key.slice(0, slash), agentId: key.slice(slash + 1), revision });
  }

  stop(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    if (this.#debounce !== undefined) clearTimeout(this.#debounce);
    this.#off?.();
    this.#timer = undefined; this.#debounce = undefined; this.#off = undefined;
  }
}
