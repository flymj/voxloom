import { lstatSync } from "node:fs";
import type { ChannelCapabilities, FinalizedSend, SendReceipt, StreamStart, StreamUpdate } from "../../../channels/contracts.ts";
import type { StreamSendPort } from "../../../dispatch/stream-pump.ts";
import type { PrivateTaskStreamSendPort } from "../../private-task-channel.ts";

export type StreamCapabilities = ChannelCapabilities & { isolatesStaleUpdates: boolean };

export interface CachedSyncStreamPortOptions {
  port: PrivateTaskStreamSendPort;
  verdictPath: string;
  connectionIds?: readonly string[];
  syncSource?: (connectionId: string) => StreamCapabilities;
}

function verdictMtimeMs(path: string): number | null {
  try { return lstatSync(path).mtimeMs; } catch { return null; }
}

export class CachedSyncStreamPort implements StreamSendPort {
  readonly #port: PrivateTaskStreamSendPort;
  readonly #verdictPath: string;
  readonly #syncSource: ((connectionId: string) => StreamCapabilities) | null;
  readonly #cache = new Map<string, StreamCapabilities>();
  #known: string[] = [];
  #verdictMtimeMs: number | null;

  constructor(options: CachedSyncStreamPortOptions) {
    this.#port = options.port;
    this.#verdictPath = options.verdictPath;
    this.#syncSource = options.syncSource ?? null;
    this.#known = [...(options.connectionIds ?? [])];
    this.#verdictMtimeMs = verdictMtimeMs(options.verdictPath);
  }

  async prefetch(connectionIds?: readonly string[]): Promise<void> {
    const ids = connectionIds ?? this.#known;
    this.#known = [...new Set([...this.#known, ...ids])];
    await Promise.all(ids.map(async (connectionId) => {
      try { this.#cache.set(connectionId, await this.#port.capabilities(connectionId)); } catch { /* a miss serves from syncSource */ }
    }));
  }

  capabilities(connectionId: string): StreamCapabilities {
    this.#invalidateIfVerdictChanged();
    const cached = this.#cache.get(connectionId);
    if (cached !== undefined) return cached;
    if (this.#syncSource === null) throw new Error("stream_capabilities_unavailable");
    return this.#syncSource(connectionId);
  }

  startStream(input: StreamStart): Promise<SendReceipt | void> { return this.#port.startStream(input); }

  updateStream(input: StreamUpdate): Promise<SendReceipt | void> { return this.#port.updateStream(input); }

  sendFinalized(input: FinalizedSend): Promise<SendReceipt> { return this.#port.sendFinalized(input); }

  #invalidateIfVerdictChanged(): void {
    const current = verdictMtimeMs(this.#verdictPath);
    if (current === this.#verdictMtimeMs) return;
    this.#verdictMtimeMs = current;
    this.#cache.clear();
    void this.prefetch();
  }
}

export async function createCachedSyncStreamPort(options: CachedSyncStreamPortOptions): Promise<CachedSyncStreamPort> {
  const port = new CachedSyncStreamPort(options);
  await port.prefetch();
  return port;
}
