/**
 * The group link, member side (G2): one connection per replicated group, from this engine to the group's home.
 *
 * For each linked group the manager keeps a loop: join (token + engine key), read the home's event stream from this copy's head (a hole is a
 * refusal, a bad signature is dropped and reported), send the outbox in order, heartbeat every 20 s, and when anything fails wait with backoff
 * and begin again. While the home is away the copy stays readable (`home.reachable: false`, `since`), posts wait in the outbox and are sent in
 * order on reconnect. The service owns every decision about events; this file is the transport.
 */
import { createPinnedTlsFetch } from "../accounts/personal-tools/a2a-tls.ts";
import { readSse } from "../../sdk/agent-client/src/sse.ts";
import { GROUP_LINK_PATH } from "./link-server.ts";
import { signLinkAuth } from "./identity.ts";
import type { GroupService, GroupServiceOptions, LinkState } from "./service.ts";

export interface GroupLinkTimings {
  /** Backoff between two attempts to reach the home. */
  backoffMs?: number[];
  heartbeatMs?: number;
  /** The home calls a member engine offline after this long without a heartbeat. */
  offlineAfterMs?: number;
  tickMs?: number;
  /** How long an Agent's engine waits for its replica to reach a grant's `upToSeq` before it ends the turn `replica_behind`. */
  replicaWaitMs?: number;
  /** How long the home waits for an engine that dropped mid-turn before it ends the turn `engine_offline`. */
  turnGraceMs?: number;
}
export const LINK_DEFAULTS = { backoffMs: [250, 500, 1_000, 2_000, 5_000, 10_000, 30_000], heartbeatMs: 20_000, offlineAfterMs: 60_000, tickMs: 2_000, replicaWaitMs: 10_000, turnGraceMs: 60_000 } as const satisfies Required<GroupLinkTimings>;
import { GroupError, type Attachment, type GroupEvent, type GroupPresence, type LiveFrame } from "./model.ts";
import type { ReplicaLink } from "./store.ts";

export interface LinkStatus { state: LinkState; since: number; reason?: string }
interface Runner {
  groupId: string;
  status: LinkStatus;
  controller: AbortController;
  wake: (() => void) | null;
  kicked: boolean;
  stopped: boolean;
  problems: Array<{ at: number; seq: number | null; reason: string }>;
  poke: (() => void) | null;
  live: LiveFrame[];
  liveTimer: ReturnType<typeof setTimeout> | null;
  attempt: number;
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise(resolve => {
  const timer = setTimeout(done, ms);
  function done(): void { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
  signal.addEventListener("abort", done, { once: true });
});

class Refused extends Error { constructor(readonly reason: string) { super(reason); } }
/** The home refused a file for a reason that will not change by trying again (too large, over quota, not a member). */
class BlobRefused extends Error { constructor(readonly reason: string) { super(reason); } }
/** One range of a blob in either direction (the home accepts up to 8 MiB a request). */
const BLOB_RANGE_BYTES = 4 * 1024 * 1024;
const UNBOUNDED = { maxFileBytes: Number.MAX_SAFE_INTEGER, quotaBytes: Number.MAX_SAFE_INTEGER } as const;

export class GroupLinkManager {
  readonly #service: GroupService;
  readonly #options: GroupServiceOptions;
  readonly #runners = new Map<string, Runner>();
  #closed = false;

  constructor(service: GroupService, options: GroupServiceOptions) { this.#service = service; this.#options = options; }

  get #timing(): Required<GroupLinkTimings> { return { ...LINK_DEFAULTS, ...(this.#options.link ?? {}) }; }
  #now(): number { return (this.#options.now ?? Date.now)(); }

  /** Starts the link of every replicated group (after a restart). */
  startAll(): void {
    for (const link of this.#options.store.links()) {
      // G6: a link the home closed for good stays closed across a restart: the copy reports why instead of trying again.
      if (link.closedReason !== undefined) this.refuse(link.groupId, link.closedReason);
      else this.start(link.groupId);
    }
  }

  start(groupId: string): void {
    if (this.#closed) return;
    this.stop(groupId);
    const runner: Runner = { groupId, status: { state: "connecting", since: this.#now() }, controller: new AbortController(), wake: null, kicked: false, stopped: false, problems: [], poke: null, live: [], liveTimer: null, attempt: 0 };
    this.#runners.set(groupId, runner);
    void this.#run(runner).catch(() => undefined);
  }

  stop(groupId: string): void {
    const runner = this.#runners.get(groupId);
    if (runner === undefined) return;
    runner.stopped = true;
    runner.controller.abort();
    if (runner.liveTimer !== null) clearTimeout(runner.liveTimer);
    this.#runners.delete(groupId);
  }

  /** The link cannot continue without someone's action (the home moved, the token is gone): stop trying and say why. */
  refuse(groupId: string, reason: string): void {
    const runner = this.#runners.get(groupId);
    if (runner === undefined) { this.#runners.set(groupId, { groupId, status: { state: "refused", since: this.#now(), reason }, controller: new AbortController(), wake: null, kicked: false, stopped: true, problems: [], poke: null, live: [], liveTimer: null, attempt: 0 }); this.#service.linkChanged(groupId); return; }
    runner.controller.abort();
    runner.stopped = true;
    this.#set(runner, "refused", reason);
  }

  close(): void { this.#closed = true; for (const id of [...this.#runners.keys()]) this.stop(id); }
  /** Periodic housekeeping hook (the service ticks it); the loops keep their own time. */
  tick(): void { /* nothing: each link's loop owns its timers */ }

  status(groupId: string): LinkStatus | undefined { return this.#runners.get(groupId)?.status; }
  problems(groupId: string): Array<{ at: number; seq: number | null; reason: string }> { return this.#runners.get(groupId)?.problems ?? []; }

  /** Every link's heartbeat is sent now (the owner's presence changed). */
  pokeAll(): void { for (const runner of this.#runners.values()) runner.poke?.(); }

  /** Something was queued: send it now. */
  kick(groupId: string): void {
    const runner = this.#runners.get(groupId);
    if (runner === undefined) return;
    runner.kicked = true;
    runner.wake?.();
  }

  /** A live frame of this engine's running Agent for the home (batched, best effort, never queued across a reconnect). */
  sendLive(groupId: string, frame: LiveFrame): void {
    const runner = this.#runners.get(groupId);
    if (runner === undefined || runner.status.state !== "linked") return;
    runner.live.push(frame);
    runner.liveTimer ??= setTimeout(() => { runner.liveTimer = null; void this.#flushLive(runner); }, 60);
  }

  #set(runner: Runner, state: LinkState, reason?: string): void {
    if (runner.status.state === state && runner.status.reason === reason) return;
    runner.status = { state, since: this.#now(), ...(reason === undefined ? {} : { reason }) };
    this.#service.linkChanged(runner.groupId);
  }
  #problem(runner: Runner, seq: number | null, reason: string): void {
    runner.problems.push({ at: this.#now(), seq, reason });
    if (runner.problems.length > 20) runner.problems.shift();
  }

  #fetchFor(link: ReplicaLink): typeof fetch {
    if (this.#options.transport !== undefined) return this.#options.transport(link);
    if (link.homeCertPin === null) throw new Refused("pin_required");
    return createPinnedTlsFetch({ certPin: link.homeCertPin, expectedOrigin: link.homeOrigin });
  }

  async #run(runner: Runner): Promise<void> {
    const timing = this.#timing;
    while (!runner.stopped && !this.#closed) {
      const link = this.#options.store.link(runner.groupId);
      if (link === null) { this.stop(runner.groupId); return; }
      try {
        await this.#connect(runner, link);
        runner.attempt = 0;
      } catch (error) {
        if (runner.stopped) return;
        if (error instanceof Refused) { if (error.reason === "home_moved") void this.#service.homeMovedAway(runner.groupId); this.#set(runner, "refused", error.reason); this.#service.acceptPresence(runner.groupId, null); runner.stopped = true; return; }
        this.#set(runner, runner.status.state === "linked" || runner.status.state === "connecting" ? "unreachable" : runner.status.state, error instanceof Error ? error.message.slice(0, 120) : "unreachable");
      }
      this.#service.acceptPresence(runner.groupId, null);
      if (runner.stopped) return;
      this.#set(runner, "unreachable", runner.status.reason);
      const wait = timing.backoffMs[Math.min(runner.attempt, timing.backoffMs.length - 1)]!;
      runner.attempt += 1;
      await sleep(wait, runner.controller.signal);
    }
  }

  /**
   * The `Authorization` of a call to the home: this engine's signed identity (G6; term independent, nothing a home had to hand out), or, for an engine
   * without an identity, the home's bearer token.
   */
  #auth(link: ReplicaLink, method: string, url: string, token: string | null): string {
    const identity = this.#options.engine?.identity;
    if (identity === undefined) return `Bearer ${token ?? ""}`;
    const parsed = new URL(url);
    return signLinkAuth(identity, { audience: link.homeEngineId, groupId: parsed.pathname.split("/")[5] ? decodeURIComponent(parsed.pathname.split("/")[5]!) : "", method, path: parsed.pathname + parsed.search, at: (this.#options.authNow ?? Date.now)() });
  }

  async #call(runner: Runner, link: ReplicaLink, fetcher: typeof fetch, token: string | null, method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    const url = `${link.homeOrigin}${GROUP_LINK_PATH}/groups/${encodeURIComponent(runner.groupId)}${path}`;
    const response = await fetcher(url, {
      method, headers: { authorization: this.#auth(link, method, url, token), ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: signal ?? runner.controller.signal,
    });
    if (response.status === 401) { await response.body?.cancel().catch(() => undefined); throw new Refused("token_refused"); }
    if (response.status === 403) {
      // The home says this engine's people are gone (G6): report that, not a refused token.
      const reason = ((await response.clone().json().catch(() => null)) as { details?: { reason?: string } } | null)?.details?.reason;
      if (reason === "left" || reason === "removed" || reason === "group_deleted") { await response.body?.cancel().catch(() => undefined); throw new Refused(reason); }
    }
    return response;
  }

  /**
   * A call to another member engine (G6: to ask for its term, or to give it a claim), signed with this engine's identity. Null when it cannot be reached
   * or does not answer 2xx. Never throws.
   */
  async peerCall(groupId: string, peer: { engineId: string; publicKey?: string | undefined; origin: string; certPin: string | undefined; relayUrl?: string | undefined; relayCertPin?: string | undefined }, method: "GET" | "POST", path: string, body?: unknown): Promise<unknown | null> {
    const identity = this.#options.engine?.identity;
    if (identity === undefined) return null;
    try {
      const pseudo: ReplicaLink = {
        groupId, localAccountId: "", homeEngineId: peer.engineId, homePublicKey: peer.publicKey ?? "", homeOrigin: peer.origin, homeCertPin: peer.certPin ?? null,
        ...(peer.relayUrl === undefined ? {} : { homeRelayUrl: peer.relayUrl }),
        ...(peer.relayCertPin === undefined ? {} : { homeRelayCertPin: peer.relayCertPin }),
        createdAt: 0,
      };
      const fetcher = this.#fetchFor(pseudo);
      const url = `${peer.origin}${GROUP_LINK_PATH}/groups/${encodeURIComponent(groupId)}${path}`;
      const response = await fetcher(url, { method, headers: { authorization: this.#auth(pseudo, method, url, null), ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5_000) });
      if (!response.ok) { await response.body?.cancel().catch(() => undefined); return null; }
      return await response.json().catch(() => ({}));
    } catch { return null; }
  }

  /** Offers the events a rollback set aside to the home this copy now follows (G6); what the home answered is dropped here. */
  async #offerAside(runner: Runner, link: ReplicaLink, fetcher: typeof fetch, token: string | null): Promise<void> {
    for (let rounds = 0; rounds < 16; rounds += 1) {
      const events = this.#service.asideOf(runner.groupId);
      if (events.length === 0) return;
      const response = await this.#call(runner, link, fetcher, token, "POST", "/tail", { events: events.map(event => ({ seq: event.seq, eventId: event.eventId, type: event.type, author: event.author, body: event.body, sig: event.sig, at: event.at })) });
      const answered = await response.json().catch(() => null) as { results?: Array<{ eventId: string; status: string }> } | null;
      if (!response.ok || answered?.results === undefined) throw new Error(`tail: http_${response.status}`);
      this.#service.asideAnswered(runner.groupId, answered.results.length > 0 ? answered.results.filter(result => result.eventId !== "") : []);
      if (answered.results.length === 0) return;
    }
  }

  async #connect(runner: Runner, link: ReplicaLink): Promise<void> {
    const identity = this.#options.engine!.identity;
    const token = this.#options.secrets?.get(runner.groupId) ?? null;
    // G6: the engine's identity authenticates the link; a bearer token is needed only by an engine that has none.
    if (token === null && identity === undefined) throw new Refused("no_token");
    const fetcher = this.#fetchFor(link);
    const store = this.#options.store;
    this.#set(runner, "connecting");
    const join = await this.#call(runner, link, fetcher, token, "POST", "/join", { engineId: identity.id, publicKey: identity.publicKey, tail: this.#service.tailOf(runner.groupId), ...this.#service.claimToPresent(runner.groupId) });
    const joined = await join.json().catch(() => null) as { home?: { engineId?: string; publicKey?: string }; commonSeq?: number | null; code?: string; details?: { reason?: string } } | null;
    if (!join.ok) {
      const reason = joined?.details?.reason ?? joined?.code ?? `http_${join.status}`;
      if (join.status === 403) throw new Refused(reason === "not_member" ? "removed" : reason);
      if (join.status === 409 || join.status === 404) throw new Refused(reason === "home_moved" ? "home_moved" : reason);
      throw new Error(`join: ${reason}`);
    }
    if (joined?.home?.engineId !== link.homeEngineId || joined.home.publicKey !== link.homePublicKey) throw new Refused("home_key_mismatch");
    // Where the two logs part (a forced move left a tail only this copy has): keep what is common, send this engine's people's posts again.
    const own = store.head(runner.groupId);
    if (own > 0) {
      if (joined?.commonSeq === null || joined?.commonSeq === undefined) throw new Refused("diverged_far");
      if (joined.commonSeq < own) this.#service.dropDivergentTail(runner.groupId, joined.commonSeq + 1);
    }
    this.#service.linked(runner.groupId);
    // G6: what an earlier term's tail left on this copy goes to the home that now has the group (kept when it cannot be sent yet).
    await this.#offerAside(runner, link, fetcher, token).catch(() => undefined);
    // Anything the previous connection had in flight is sent again: the home answers a repeated eventId with the event it already has.
    store.setInFlight(runner.groupId, store.outbox(runner.groupId).map(item => item.eventId), false);
    const connection = new AbortController();
    const abort = (): void => connection.abort();
    runner.controller.signal.addEventListener("abort", abort, { once: true });
    try {
      const head = store.head(runner.groupId);
      const stream = await this.#call(runner, link, fetcher, token, "GET", `/events?after=${head}`, undefined, connection.signal);
      if (!stream.ok || stream.body === null) {
        const detail = await stream.json().catch(() => null) as { details?: { reason?: string } } | null;
        if (stream.status === 404 && detail?.details?.reason === "cursor_ahead") throw new Refused("diverged_ahead");
        throw new Error(`events: http_${stream.status}${detail?.details?.reason === undefined ? "" : ` ${detail.details.reason}`}`);
      }
      this.#set(runner, "linked");
      const pump = this.#pump(runner, link, fetcher, token, connection);
      const beat = this.#heartbeat(runner, link, fetcher, token, connection);
      try {
        for await (const message of readSse(stream.body)) {
          let frame: { type?: string };
          try { frame = JSON.parse(message.data) as { type?: string }; } catch { continue; }
          if (message.event === "ready") continue;
          if (message.id !== undefined) {
            const result = this.#service.applyFromHome(runner.groupId, [frame as GroupEvent]);
            if (result.refused !== undefined) {
              this.#problem(runner, result.refused.seq, result.refused.reason);
              // A bad signature or hole is dropped and reported. The stream is closed and the link stays refused until someone looks: nothing is guessed.
              throw new Refused(result.refused.reason);
            }
            runner.kicked = true;
            runner.wake?.();
            runner.poke?.();
          } else if (frame.type === "presence.changed") this.#service.acceptPresence(runner.groupId, (frame as { presence: GroupPresence }).presence);
          else if (frame.type === "turn.typing" || frame.type === "message.delta") this.#service.acceptLive(runner.groupId, frame as LiveFrame);
          else if (frame.type === "term.changed") {
            // This home stepped down (G6): the claim is checked and followed; the stream ends.
            const verdict = this.#service.considerClaim(runner.groupId, (frame as { claim: GroupEvent }).claim);
            if (verdict.outcome === "followed" || verdict.outcome === "stepped_down") return;
          } else if (frame.type === "link.closed") {
            // The home ends this link for good (left, removed, group deleted): said once; the copy stays and stops updating.
            const reason = (frame as { reason?: unknown }).reason;
            this.#service.linkClosedByHome(runner.groupId, reason === "left" || reason === "group_deleted" ? reason : "removed");
            return;
          }
        }
      } finally { connection.abort(); await Promise.allSettled([pump, beat]); }
      if (!runner.stopped) throw new Error("the home closed the stream");
    } finally { runner.controller.signal.removeEventListener("abort", abort); connection.abort(); }
  }

  /** Resolves when something was kicked (queued, or applied) since the last wait; a kick that came first is not lost. */
  async #waitKick(runner: Runner, signal: AbortSignal): Promise<void> {
    if (runner.kicked) { runner.kicked = false; return; }
    await new Promise<void>(resolve => { runner.wake = resolve; signal.addEventListener("abort", () => resolve(), { once: true }); });
    runner.wake = null;
    runner.kicked = false;
  }

  /** Sends the outbox in order; what the home has is answered `replayed`, what it refuses is dropped and reported. */
  async #pump(runner: Runner, link: ReplicaLink, fetcher: typeof fetch, token: string | null, connection: AbortController): Promise<void> {
    const store = this.#options.store;
    try {
      while (!connection.signal.aborted) {
        let waiting = store.outbox(runner.groupId).filter(item => !item.inFlight).slice(0, 8);
        if (waiting.length === 0) { await this.#waitKick(runner, connection.signal); continue; }
        // G4: the home logs a message only when it holds the files the message names, so they go first (resumable; a refusal that will not change drops the post).
        for (const item of [...waiting]) {
          const list = (item.body as { attachments?: Attachment[] }).attachments;
          if (list === undefined || list.length === 0) continue;
          try { for (const attachment of list) await this.#pushBlob(runner, link, fetcher, token, attachment, connection.signal); }
          catch (error) {
            if (!(error instanceof BlobRefused)) throw error;
            store.removeOutbox(runner.groupId, item.eventId);
            this.#problem(runner, null, `proposal ${item.eventId}: ${error.reason}`);
            this.#service.linkChanged(runner.groupId);
            waiting = waiting.filter(other => other.eventId !== item.eventId);
          }
        }
        if (waiting.length === 0) continue;
        store.setInFlight(runner.groupId, waiting.map(item => item.eventId), true);
        let response: Response;
        try {
          response = await this.#call(runner, link, fetcher, token, "POST", "/proposals", { proposals: waiting.map(item => ({ eventId: item.eventId, type: item.type, body: item.body, author: item.author, sig: item.sig, at: item.at })) }, connection.signal);
        } catch (error) { store.setInFlight(runner.groupId, waiting.map(item => item.eventId), false); throw error; }
        const answered = await response.json().catch(() => null) as { results?: Array<{ eventId: string; status: string; reason?: string }> } | null;
        if (!response.ok || answered?.results === undefined) { store.setInFlight(runner.groupId, waiting.map(item => item.eventId), false); throw new Error(`proposals: http_${response.status}`); }
        for (const result of answered.results) {
          // Accepted ones stay (in flight) until their event comes back on the stream; refused ones are dropped here and reported.
          if (result.status === "rejected") {
            store.removeOutbox(runner.groupId, result.eventId);
            this.#problem(runner, null, `proposal ${result.eventId}: ${result.reason ?? "rejected"}`);
            this.#service.linkChanged(runner.groupId);
          }
        }
        for (const item of waiting) if (!answered.results.some(result => result.eventId === item.eventId)) store.setInFlight(runner.groupId, [item.eventId], false);
      }
    } catch { if (!connection.signal.aborted) connection.abort(); }
  }

  /** Sends one blob this engine holds to the home, from the offset the home already has. */
  async #pushBlob(runner: Runner, link: ReplicaLink, fetcher: typeof fetch, token: string | null, attachment: Attachment, signal: AbortSignal): Promise<void> {
    const blobs = this.#options.store.blobs();
    if (blobs === null || blobs.facts(runner.groupId, attachment.sha256) === null) throw new BlobRefused("blob_missing");
    const url = `${link.homeOrigin}${GROUP_LINK_PATH}/groups/${encodeURIComponent(runner.groupId)}/blobs/${attachment.sha256}`;
    const headers = { authorization: this.#auth(link, "HEAD", url, token) };
    const head = await fetcher(url, { method: "HEAD", headers, signal });
    await head.body?.cancel().catch(() => undefined);
    if (head.status === 401) throw new Refused("token_refused");
    if (head.status === 200 && head.headers.get("x-blob-state") === "held") return;
    let offset = head.status === 202 ? Number(head.headers.get("x-blob-received") ?? "0") || 0 : 0;
    for (let attempts = 0; ; attempts += 1) {
      const end = Math.min(attachment.size - 1, offset + BLOB_RANGE_BYTES - 1);
      const body = await blobs.readRange(runner.groupId, attachment.sha256, offset, end);
      const response = await fetcher(url, { method: "PUT", headers: { authorization: this.#auth(link, "PUT", url, token), "content-range": `bytes ${offset}-${end}/${attachment.size}`, "content-type": "application/octet-stream" }, body, signal });
      const answer = await response.json().catch(() => null) as { state?: string; received?: number; details?: { toolCode?: string; received?: number } } | null;
      if (response.status === 401) throw new Refused("token_refused");
      if (response.status === 200 && answer?.state === "complete") return;
      if (response.status === 202 && typeof answer?.received === "number") { offset = answer.received; continue; }
      if (response.status === 409 && typeof answer?.details?.received === "number" && attempts < 4) { offset = answer.details.received; continue; }
      if (response.status >= 400 && response.status < 500) throw new BlobRefused(answer?.details?.toolCode ?? `http_${response.status}`);
      throw new Error(`blob upload: http_${response.status}`);
    }
  }

  /** Fetches one blob from the home into this engine's store, from where an earlier attempt stopped; the store verifies the hash. */
  async fetchBlob(groupId: string, sha256: string, size: number): Promise<void> {
    const store = this.#options.store;
    const link = store.link(groupId);
    const token = this.#options.secrets?.get(groupId) ?? null;
    const blobs = store.blobs();
    if (link === null || (token === null && this.#options.engine === undefined) || blobs === null) throw new GroupError("unavailable", "blob_unavailable", "This engine has no link to the group's home.");
    const fetcher = this.#fetchFor(link);
    const url = `${link.homeOrigin}${GROUP_LINK_PATH}/groups/${encodeURIComponent(groupId)}/blobs/${sha256}`;
    let offset = Math.min(blobs.partial(groupId, sha256), Math.max(0, size - 1));
    for (let guard = 0; offset < size && guard < 64 * 1024; guard += 1) {
      const end = Math.min(size - 1, offset + BLOB_RANGE_BYTES - 1);
      const response = await fetcher(url, { method: "GET", headers: { authorization: this.#auth(link, "GET", url, token), range: `bytes=${offset}-${end}` }, signal: AbortSignal.timeout(60_000) });
      if (response.status === 404 || response.status === 410) { await response.body?.cancel().catch(() => undefined); throw new GroupError("not_found", "blob_unavailable", "The group's home no longer holds this file."); }
      if (response.status !== 206) { await response.body?.cancel().catch(() => undefined); throw new GroupError("unavailable", "blob_unavailable", `The home answered ${response.status} for the file.`); }
      const result = await blobs.receive(groupId, sha256, { start: offset, total: size, body: new Uint8Array(await response.arrayBuffer()), limits: UNBOUNDED });
      offset = result.state === "complete" ? size : result.received;
    }
  }

  /** Heartbeat every 20 s, and right after this copy applied something (the home hands the group over only to a copy that reports it is complete). */
  async #heartbeat(runner: Runner, link: ReplicaLink, fetcher: typeof fetch, token: string | null, connection: AbortController): Promise<void> {
    const beat = async (): Promise<void> => {
      // G5: the beat also says whether this engine's person is there (their client's report) and the state of the QCA Agents it hosts.
      const response = await this.#call(runner, link, fetcher, token, "POST", "/heartbeat", this.#service.heartbeatBody(runner.groupId), connection.signal);
      if (!response.ok) throw new Error(`heartbeat: http_${response.status}`);
      this.#service.acceptPresence(runner.groupId, ((await response.json().catch(() => null)) as { presence?: GroupPresence } | null)?.presence ?? null);
      this.#service.homeHeard(runner.groupId);
    };
    let poked = false;
    runner.poke = () => { poked = true; };
    try {
      await beat();
      let last = Date.now();
      while (!connection.signal.aborted) {
        await sleep(Math.min(100, this.#timing.heartbeatMs), connection.signal);
        if (connection.signal.aborted) break;
        if (poked || Date.now() - last >= this.#timing.heartbeatMs) { poked = false; last = Date.now(); await beat(); }
      }
    } catch { connection.abort(); } finally { runner.poke = null; }
  }

  async #flushLive(runner: Runner): Promise<void> {
    const frames = runner.live.splice(0);
    const link = this.#options.store.link(runner.groupId);
    const token = this.#options.secrets?.get(runner.groupId);
    if (frames.length === 0 || link === null || (token === undefined && this.#options.engine === undefined) || runner.status.state !== "linked") return;
    try {
      const response = await this.#call(runner, link, this.#fetchFor(link), token ?? null, "POST", "/live", { frames });
      await response.body?.cancel().catch(() => undefined);
    } catch { /* live frames are best effort */ }
  }
}
