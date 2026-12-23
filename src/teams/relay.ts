/**
 * The way to an Agent that a member opened from their own computer. That computer keeps a stream open (it needs no address of its own); a
 * request for its Agent goes down the stream and the answer comes back in a call of its own. Nothing is kept: when no stream serves an
 * Agent, it is offline. The computer decides what it runs; this side only carries JSON.
 */
import { randomUUID } from "node:crypto";

export const TEAM_RELAY = {
  keepaliveMs: 10_000, answerMs: 30_000, streamsMax: 8, agentsMax: 100, waitingMax: 64, answerMaxBytes: 4 * 1024 * 1024,
  /** Runs start and are read in single requests: no stream of an Agent's answer goes through here. */
  methods: ["CancelTask", "GetTask", "SendMessage"],
} as const;

export interface RelayTarget { teamId: string; agentId: string }
export interface RelayCaller { accountId: string; name: string; teamName: string }
export interface RelayAnswer { status: number; body: string }
interface Stream { agents: ReadonlySet<string>; send(event: string, data: unknown): void; close(): void }
interface Waiting { ownerId: string; stream: Stream; done(answer: RelayAnswer | null): void }

export class TeamRelay {
  readonly #streams = new Map<string, Set<Stream>>();
  readonly #waiting = new Map<string, Waiting>();
  /** Told when an account's Agents came online or went offline. */
  onChange: (ownerId: string) => void = () => undefined;
  constructor(private readonly times: { keepaliveMs?: number; answerMs?: number } = {}) {}

  #serving(ownerId: string, agentId: string): Stream | undefined { return [...this.#streams.get(ownerId) ?? []].findLast(stream => stream.agents.has(agentId)); }
  online(ownerId: string, agentId: string): boolean { return this.#serving(ownerId, agentId) !== undefined; }

  /** The stream of one computer; null when the account has too many. The newest one that serves an Agent gets its requests. */
  open(ownerId: string, agents: readonly string[], signal: AbortSignal): ReadableStream<Uint8Array> | null {
    const mine = this.#streams.get(ownerId) ?? new Set<Stream>();
    if (mine.size >= TEAM_RELAY.streamsMax) return null;
    const encoder = new TextEncoder();
    let end = (): void => undefined;
    return new ReadableStream<Uint8Array>({
      start: controller => {
        const write = (text: string): void => { try { controller.enqueue(encoder.encode(text)); } catch { end(); } };
        const stream: Stream = { agents: new Set(agents), send: (event, data) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`), close: () => end() };
        const timer = setInterval(() => write(": keepalive\n\n"), this.times.keepaliveMs ?? TEAM_RELAY.keepaliveMs);
        end = () => {
          if (!mine.delete(stream)) return;
          clearInterval(timer);
          signal.removeEventListener("abort", end);
          if (mine.size === 0) this.#streams.delete(ownerId);
          for (const waiting of [...this.#waiting.values()]) if (waiting.stream === stream) waiting.done(null);
          try { controller.close(); } catch { /* already gone */ }
          this.onChange(ownerId);
        };
        mine.add(stream);
        this.#streams.set(ownerId, mine);
        if (signal.aborted) { end(); return; }
        signal.addEventListener("abort", end);
        stream.send("ready", {});
        this.onChange(ownerId);
      },
      cancel: () => end(),
    });
  }

  /** Null when nobody answers. A computer that keeps silent (asleep, off the network) counts as offline until it connects again. */
  async ask(ownerId: string, target: RelayTarget, caller: RelayCaller, request: unknown): Promise<RelayAnswer | null> {
    const stream = this.#serving(ownerId, target.agentId);
    if (stream === undefined || [...this.#waiting.values()].filter(item => item.ownerId === ownerId).length >= TEAM_RELAY.waitingMax) return null;
    const requestId = randomUUID();
    return await new Promise(resolve => {
      const timer = setTimeout(() => stream.close(), this.times.answerMs ?? TEAM_RELAY.answerMs);
      this.#waiting.set(requestId, { ownerId, stream, done: answer => { clearTimeout(timer); this.#waiting.delete(requestId); resolve(answer); } });
      stream.send("request", { requestId, ...target, caller, request });
    });
  }

  /** False when nobody waits for it (any more). Only the account that was asked can answer. */
  answer(ownerId: string, requestId: string, answer: RelayAnswer): boolean {
    const waiting = this.#waiting.get(requestId);
    if (waiting === undefined || waiting.ownerId !== ownerId) return false;
    waiting.done(answer);
    return true;
  }

  /** A caller lost access to an Agent (`accountId` null: everybody did). A computer that is offline finds out when it connects. */
  cancel(ownerId: string, target: RelayTarget, accountId: string | null): void { this.#serving(ownerId, target.agentId)?.send("cancel", { ...target, accountId }); }

  /** The account is gone or signed out. */
  drop(ownerId: string): void { for (const stream of [...this.#streams.get(ownerId) ?? []]) stream.close(); }
  close(): void { this.onChange = () => undefined; for (const ownerId of [...this.#streams.keys()]) this.drop(ownerId); }
}
