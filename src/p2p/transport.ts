/**
 * Unified C3 Key-Dialed P2P Transport Coordinator (C3 of Flybots design 2026-12-10-p2p-contacts.md).
 *
 * Strategy:
 *   1. Direct pinned TLS (`https://...` + `certPin`) first when the target has a direct origin.
 *      Never falls back on a certificate pin mismatch or TLS error (`A2aTlsError`), except another certificate at a private
 *      address: `192.168.1.2` is one machine at home and another at a friend's, so that says nothing about the peer. The relay
 *      checks the peer's own key, so the fallback cannot reach anybody else.
 *   2. End-to-end encrypted key-dialed relay fallback when direct reachability fails (NAT / firewall / offline LAN)
 *      or immediately when the target origin is key-dialed (`vxp2p://<engineId>`).
 *   3. Maintains the engine's primary relay connection (so others can dial THIS engine by key) plus pooled
 *      on-demand clients for any peer-advertised external relay URL.
 */
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { A2aTlsError, createPinnedTlsFetch, normalizeCertPin } from "../accounts/personal-tools/a2a-tls.ts";
import { isPrivateAddress } from "../accounts/personal-tools/net-policy.ts";
import { isEngineId, isPublicKey, type EngineIdentity } from "../groups/identity.ts";
import { isP2pOrigin, normalizeRelayCertPin, normalizeRelayUrl, p2pOriginOf } from "./crypto.ts";
import { P2pRelayClient, type P2pHttpHandler } from "./relay-client.ts";

export interface P2pRelayConfig {
  url: string;
  /** Where this engine itself connects, when the relay runs in this very process. */
  dialUrl?: string;
  certPin?: string;
  /** `"external"` for a configured fixed relay or account server; `"local"` for the built-in local HTTP relay fallback. */
  mode?: "external" | "local";
  /** Dynamic advertised URL for local mode so LAN IP changes are picked up immediately without restarting. */
  advertiseUrl?: () => string;
}

export interface P2pRelayStatus {
  configured: boolean;
  connected: boolean;
  url?: string;
  mode?: "external" | "local";
}

/** Picks the primary non-loopback, non-link-local IPv4 address (`en0` first), falling back to `127.0.0.1`. */
export function primaryLanIpv4(interfaces = networkInterfaces()): string {
  const ordered: Array<[string, NonNullable<ReturnType<typeof networkInterfaces>[string]>]> = [];
  if (interfaces.en0 !== undefined) ordered.push(["en0", interfaces.en0]);
  for (const [name, items] of Object.entries(interfaces)) {
    if (name !== "en0" && items !== undefined) ordered.push([name, items]);
  }
  for (const [, items] of ordered) {
    for (const item of items) {
      if (item.family !== "IPv4" || item.internal || item.address === "0.0.0.0" || item.address.startsWith("127.") || item.address.startsWith("169.254.")) continue;
      return item.address;
    }
  }
  return "127.0.0.1";
}

export interface P2pDialTarget {
  engineId?: string | null | undefined;
  publicKey?: string | null | undefined;
  /** Direct `https://...` origin OR key-dialed `vxp2p://<engineId>`. */
  origin?: string | null | undefined;
  certPin?: string | null | undefined;
  resolvedAddress?: string | undefined;
  /** Optional relay URL advertised by the target peer (falls back to this engine's primary relay). */
  relayUrl?: string | null | undefined;
  relayCertPin?: string | null | undefined;
}

export interface P2pTransportOptions {
  identity: EngineIdentity;
  relay?: P2pRelayConfig;
  handler?: P2pHttpHandler;
  /** Optional direct fetch factory override (tests). */
  directFetch?: (input: { origin: string; certPin: string; resolvedAddress?: string }) => typeof fetch;
  now?: () => number;
  connectTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  /** Maximum time to try a direct address before falling back to relay when a relay is also available. */
  directFallbackTimeoutMs?: number;
}

const DEFAULT_DIRECT_FALLBACK_TIMEOUT_MS = 4_000;
const OLD_RELAY_WAIT_MS = 3_000;
const HOST_WAIT_MS = 8_000;

// mDNS names are link-local. A remote recipient would reject the card before reaching relay fallback.
export function advertiseDirectOrigin(origin: string, hasRelay: boolean): boolean {
  return !hasRelay || !new URL(origin).hostname.endsWith(".local");
}

/** Reads C3 relay configuration from process environment (`VOXLOOM_P2P_RELAY_URL`, `VOXLOOM_P2P_RELAY_CERT_PIN`). */
export function p2pRelayConfigFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): P2pRelayConfig | undefined {
  const url = normalizeRelayUrl(env.VOXLOOM_P2P_RELAY_URL);
  if (url === null) return undefined;
  const certPin = normalizeRelayCertPin(env.VOXLOOM_P2P_RELAY_CERT_PIN);
  return { url, ...(certPin === undefined ? {} : { certPin }) };
}

export class P2pTransport {
  readonly #identity: EngineIdentity;
  #primary: P2pRelayClient | null;
  #primaryMode: "external" | "local" | undefined;
  #primaryAdvertiseUrl: (() => string) | undefined;
  #started = false;
  readonly #external = new Map<string, P2pRelayClient>();
  readonly #directFetch: P2pTransportOptions["directFetch"];
  readonly #now: (() => number) | undefined;
  readonly #connectTimeoutMs: number | undefined;
  readonly #handshakeTimeoutMs: number | undefined;
  readonly #directFallbackTimeoutMs: number;
  #handler: P2pHttpHandler | null;

  constructor(options: P2pTransportOptions) {
    this.#identity = options.identity;
    this.#directFetch = options.directFetch;
    this.#now = options.now;
    this.#connectTimeoutMs = options.connectTimeoutMs;
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs;
    this.#directFallbackTimeoutMs = options.directFallbackTimeoutMs ?? DEFAULT_DIRECT_FALLBACK_TIMEOUT_MS;
    this.#handler = options.handler ?? null;
    this.#primary = options.relay === undefined ? null : this.#client(options.relay);
    this.#primaryMode = options.relay === undefined ? undefined : (options.relay.mode ?? "external");
    this.#primaryAdvertiseUrl = options.relay?.advertiseUrl;
  }

  #client(relay: P2pRelayConfig): P2pRelayClient {
    const normalized = normalizeRelayUrl(relay.url);
    if (normalized === null) throw new Error("Invalid P2P relay URL.");
    return new P2pRelayClient({
      identity: this.#identity,
      relayUrl: normalized,
      ...(relay.dialUrl === undefined ? {} : { dialUrl: relay.dialUrl }),
      ...(relay.certPin === undefined ? {} : { certPin: relay.certPin }),
      ...(this.#handler === null ? {} : { handler: this.#handler }),
      ...(this.#now === undefined ? {} : { now: this.#now }),
      ...(this.#connectTimeoutMs === undefined ? {} : { connectTimeoutMs: this.#connectTimeoutMs }),
      ...(this.#handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs: this.#handshakeTimeoutMs }),
    });
  }

  /** Changes the relay this engine is reached through. Calls in flight over the old one fail and are retried by their owners. */
  setRelay(relay: P2pRelayConfig | null): void {
    const nextMode = relay === null ? undefined : (relay.mode ?? "external");
    if (relay === null ? this.#primary === null : this.#primary?.relayUrl === normalizeRelayUrl(relay.url) && this.#primary.certPin === relay.certPin && this.#primaryMode === nextMode) return;
    const next = relay === null ? null : this.#client(relay);
    this.#primary?.close();
    this.#primary = next;
    this.#primaryMode = nextMode;
    this.#primaryAdvertiseUrl = relay?.advertiseUrl;
    // One engine has one connection to a relay: a pooled one to the same address would take turns with it.
    for (const [key, client] of this.#external) if (client.relayUrl === next?.relayUrl) { client.close(); this.#external.delete(key); }
    if (this.#started) next?.start();
  }

  get identity(): EngineIdentity { return this.#identity; }
  get p2pOrigin(): string { return p2pOriginOf(this.#identity.id); }

  friend(action: "get" | "lookup" | "rotate", code?: string) {
    if (!this.#primary) throw new Error("relay_unavailable");
    return this.#primary.friend(action, code);
  }

  /** The engine of the account server at this address, as its relay names it. Rejects with `relay_offline` when nothing answers there. */
  async hostOf(relayUrl: string): Promise<{ engineId: string; publicKey: string }> {
    const client = this.#relayClientFor(relayUrl);
    try { await client.waitConnected(HOST_WAIT_MS); } catch { throw new Error("relay_offline"); }
    const { engineId, publicKey } = await client.friend("host");
    if (!isEngineId(engineId) || !isPublicKey(publicKey)) throw new Error("directory_unavailable");
    return { engineId, publicKey };
  }

  #liveRelayUrl(): string | null {
    if (this.#primary === null) return null;
    if (this.#primaryMode === "local" && this.#primaryAdvertiseUrl !== undefined) {
      return normalizeRelayUrl(this.#primaryAdvertiseUrl()) ?? this.#primary.relayUrl;
    }
    return this.#primary.relayUrl;
  }

  relayLink(): P2pRelayConfig | undefined {
    const url = this.#liveRelayUrl();
    if (this.#primary === null || url === null) return undefined;
    return {
      url,
      ...(this.#primary.certPin === undefined ? {} : { certPin: this.#primary.certPin }),
      ...(this.#primaryMode === undefined ? {} : { mode: this.#primaryMode }),
    };
  }

  status(): P2pRelayStatus {
    const url = this.#liveRelayUrl();
    if (this.#primary === null || url === null) return { configured: false, connected: false };
    return {
      configured: true,
      connected: this.#primary.connected,
      url,
      ...(this.#primaryMode === undefined ? {} : { mode: this.#primaryMode }),
    };
  }

  setHandler(handler: P2pHttpHandler | null): void {
    this.#handler = handler;
    this.#primary?.setHandler(handler);
    for (const client of this.#external.values()) client.setHandler(handler);
  }

  start(): void { this.#started = true; this.#primary?.start(); }

  async waitConnected(timeoutMs?: number): Promise<void> {
    if (this.#primary !== null) await this.#primary.waitConnected(timeoutMs);
  }

  close(): void {
    this.#primary?.close();
    for (const client of this.#external.values()) client.close();
    this.#external.clear();
  }

  #relayClientFor(url: string, certPin?: string): P2pRelayClient {
    const normalized = normalizeRelayUrl(url);
    if (normalized === null) throw new Error("Invalid relay URL.");
    const pin = normalizeRelayCertPin(certPin);
    if (this.#primary !== null && (this.#primary.relayUrl === normalized || this.#liveRelayUrl() === normalized) && (pin === undefined || this.#primary.certPin === pin)) {
      return this.#primary;
    }
    const key = `${normalized}|${pin ?? ""}`;
    let client = this.#external.get(key);
    if (client === undefined) {
      client = new P2pRelayClient({
        identity: this.#identity,
        relayUrl: normalized,
        ...(pin === undefined ? {} : { certPin: pin }),
        // The server's people reach this engine over the same connection: it is the only way to one without an address.
        ...(this.#handler === null ? {} : { handler: this.#handler }),
        ...(this.#now === undefined ? {} : { now: this.#now }),
        ...(this.#connectTimeoutMs === undefined ? {} : { connectTimeoutMs: this.#connectTimeoutMs }),
        ...(this.#handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs: this.#handshakeTimeoutMs }),
      });
      client.start();
      this.#external.set(key, client);
    }
    return client;
  }

  /**
   * Builds a `typeof fetch` for one peer target:
   *  - Direct pinned TLS first when `origin` is a direct `https://` address with a valid `certPin`.
   *  - Automatic fallback to E2E-encrypted key-dialed relay on network errors (on `A2aTlsError` only as said above),
   *    or immediate key-dialed relay when `origin` is `vxp2p://<engineId>` (or absent).
   */
  fetchFor(target: P2pDialTarget): typeof fetch {
    const origin = target.origin ?? null;
    const directPin = typeof target.certPin === "string" ? normalizeCertPin(target.certPin) : null;
    const hasDirect = origin !== null && !isP2pOrigin(origin) && origin.startsWith("https://") && directPin !== null;
    const relayUrl = normalizeRelayUrl(target.relayUrl) ?? this.#primary?.relayUrl ?? null;
    const relayCertPin = normalizeRelayUrl(target.relayUrl) !== null
      ? normalizeRelayCertPin(target.relayCertPin)
      : this.#primary?.certPin;
    const canRelay = relayUrl !== null && isEngineId(target.engineId) && isPublicKey(target.publicKey);

    if (hasDirect && !canRelay) {
      return this.#directFetch !== undefined
        ? this.#directFetch({ origin, certPin: directPin, ...(target.resolvedAddress === undefined ? {} : { resolvedAddress: target.resolvedAddress }) })
        : createPinnedTlsFetch({ certPin: directPin, expectedOrigin: origin, ...(target.resolvedAddress === undefined ? {} : { resolvedAddress: target.resolvedAddress }) });
    }
    if (!hasDirect && canRelay) {
      const client = this.#relayClientFor(relayUrl, relayCertPin);
      const dial = client.dialFetch(target.engineId!, target.publicKey!);
      const own = this.#primary;
      if (own === null || client === own) return dial;
      // The address a peer gave long ago may be one its account server no longer has (it moved from http to https, say): both are then on ours.
      const viaOwn = own.dialFetch(target.engineId!, target.publicKey!);
      return Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
        const there = own.connected ? await client.waitConnected(OLD_RELAY_WAIT_MS).then(() => true, () => false) : true;
        return await (there ? dial : viaOwn)(input, init);
      }, { preconnect: () => {} }) as typeof fetch;
    }
    if (!hasDirect && !canRelay) {
      return Object.assign(async () => { throw new Error("p2p_no_route"); }, { preconnect: () => {} }) as typeof fetch;
    }

    const host = new URL(origin!).hostname.replace(/^\[|\]$/gu, "");
    const privateOrigin = isIP(host) !== 0 && isPrivateAddress(host);
    // Both direct and relay exist: attempt direct pinned TLS first, fall back to E2E relay on reachability failures.
    const direct = this.#directFetch !== undefined
      ? this.#directFetch({ origin: origin!, certPin: directPin!, ...(target.resolvedAddress === undefined ? {} : { resolvedAddress: target.resolvedAddress }) })
      : createPinnedTlsFetch({ certPin: directPin!, expectedOrigin: origin!, ...(target.resolvedAddress === undefined ? {} : { resolvedAddress: target.resolvedAddress }) });
    const relay = this.#relayClientFor(relayUrl!, relayCertPin).dialFetch(target.engineId!, target.publicKey!);

    return Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
      const fallbackTimer = AbortSignal.timeout(this.#directFallbackTimeoutMs);
      const directSignal = init?.signal ? AbortSignal.any([init.signal, fallbackTimer]) : fallbackTimer;
      try {
        return await direct(input, { ...init, signal: directSignal });
      } catch (error) {
        // Security invariant: never fall back past a TLS pin mismatch, expired cert, or origin/redirect refusal of an address that is the peer's alone.
        if (error instanceof A2aTlsError && !(error.code === "pin_mismatch" && privateOrigin)) throw error;
        if (init?.signal?.aborted) throw error;
        return await relay(input, init);
      }
    }, { preconnect: () => {} }) as typeof fetch;
  }
}
