/**
 * Outbound address policy for everything VoxLoom fetches on behalf of an A2A exchange: Agent Cards, JSON-RPC
 * endpoints and artifact URLs, in both directions. The rule is the same everywhere: http and https alike, no credentials
 * in the URL, and a host that stays off the internal network unless explicitly permitted via `allowPrivate` for LAN peers.
 * Loopback peers are ordinary peers, so a deployment may reach one over plain http. Link-local/metadata, unspecified,
 * documentation and multicast ranges remain refused even with `allowPrivate: true`. Decisions are fixed codes; the URL
 * itself is never echoed.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export type NetPolicyDecision = "ok" | "scheme" | "credentials" | "host" | "resolve" | "private";
export interface NetPolicyOptions {
  /** Explicitly permits private LAN ranges (RFC1918, CGNAT 100.64/10, ULA fc00::/7); link-local/metadata stay blocked. */
  allowPrivate?: boolean;
  /** Test seam; defaults to the system resolver (all addresses). */
  resolve?: (hostname: string) => Promise<string[]>;
}

const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function v4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const out = parts.map(part => /^\d{1,3}$/.test(part) ? Number(part) : NaN);
  return out.some(n => !Number.isInteger(n) || n < 0 || n > 255) ? null : out;
}

/** Private, loopback, link-local, unspecified, multicast, broadcast, carrier NAT and documentation ranges. */
export function isPrivateV4(ip: string): boolean {
  const p = v4(ip);
  if (p === null) return true;
  const [a, b] = p as [number, number, number, number];
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0 && p[2] === 0)
    || (a === 192 && b === 0 && p[2] === 2) || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && p[2] === 100)
    || (a === 203 && b === 0 && p[2] === 113) || a >= 224;
}

export function isLoopback(ip: string): boolean {
  if (isIP(ip) === 4) { const p = v4(ip); return p !== null && p[0] === 127; }
  const n = normalizeV6(ip);
  return n === "::1" || (n.startsWith("::ffff:") && isLoopback(n.slice(7)));
}

function normalizeV6(ip: string): string {
  const bare = ip.replace(/^\[|\]$/g, "").toLowerCase();
  const zone = bare.indexOf("%");
  return zone === -1 ? bare : bare.slice(0, zone);
}

/**
 * Unspecified, link-local / cloud metadata, multicast, broadcast, and documentation addresses:
 * always refused, even when `allowPrivate: true`.
 */
export function isDisallowedSpecialAddress(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, "");
  const kind = isIP(bare);
  if (kind === 4) {
    const p = v4(bare);
    if (p === null) return true;
    const [a, b, c] = p as [number, number, number, number];
    return a === 0 || (a === 169 && b === 254) || a >= 224
      || (a === 192 && b === 0 && (c === 0 || c === 2))
      || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
  }
  if (kind !== 6) return true;
  const n = normalizeV6(ip);
  if (n.startsWith("::ffff:")) { const mapped = n.slice(7); return isIP(mapped) === 4 ? isDisallowedSpecialAddress(mapped) : true; }
  if (n === "::") return true;
  const head = Number.parseInt(n.split(":")[0] || "0", 16);
  if (Number.isNaN(head)) return true;
  if ((head & 0xffc0) === 0xfe80 || (head & 0xffc0) === 0xfec0 || (head & 0xff00) === 0xff00) return true;
  if (head === 0x2001 && (n.split(":")[1] || "") === "db8") return true;
  return false;
}

/** True unless the address is a globally routable unicast address. Unknown shapes count as private (fail closed). */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip.replace(/^\[|\]$/g, ""));
  if (kind === 4) return isPrivateV4(ip);
  if (kind !== 6) return true;
  const n = normalizeV6(ip);
  if (n.startsWith("::ffff:")) { const mapped = n.slice(7); return isIP(mapped) === 4 ? isPrivateV4(mapped) : true; }
  if (n === "::" || n === "::1") return true;
  const head = Number.parseInt(n.split(":")[0] || "0", 16);
  if (Number.isNaN(head)) return true;
  // fc00::/7 unique local, fe80::/10 link-local, fec0::/10 site-local (deprecated), ff00::/8 multicast, 2001:db8::/32 documentation.
  if ((head & 0xfe00) === 0xfc00 || (head & 0xffc0) === 0xfe80 || (head & 0xffc0) === 0xfec0 || (head & 0xff00) === 0xff00) return true;
  if (head === 0x2001 && (n.split(":")[1] || "") === "db8") return true;
  return false;
}

async function defaultResolve(hostname: string): Promise<string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map(record => record.address);
}

function addressAllowed(address: string, allowPrivate: boolean): boolean {
  if (isDisallowedSpecialAddress(address)) return false;
  if (isLoopback(address)) return true;
  if (isPrivateAddress(address)) return allowPrivate;
  return true;
}

export async function resolveAndCheckOutboundUrl(url: URL, options: NetPolicyOptions = {}): Promise<{
  decision: NetPolicyDecision;
  addresses: string[];
  hasPrivateAddress: boolean;
}> {
  if (url.username !== "" || url.password !== "") return { decision: "credentials", addresses: [], hasPrivateAddress: false };
  if (url.protocol !== "https:" && url.protocol !== "http:") return { decision: "scheme", addresses: [], hasPrivateAddress: false };
  const host = url.hostname.toLowerCase();
  if (host === "") return { decision: "host", addresses: [], hasPrivateAddress: false };
  const allowPrivate = options.allowPrivate === true;
  if (LOOPBACK_NAMES.has(host)) return { decision: "ok", addresses: [], hasPrivateAddress: false };
  const literal = host.replace(/^\[|\]$/g, "");
  if (isIP(literal) !== 0) {
    const hasPrivateAddress = isPrivateAddress(literal) && !isLoopback(literal);
    return { decision: addressAllowed(literal, allowPrivate) ? "ok" : "private", addresses: [literal], hasPrivateAddress };
  }
  let addresses: string[];
  try { addresses = await (options.resolve ?? defaultResolve)(host); } catch { return { decision: "resolve", addresses: [], hasPrivateAddress: false }; }
  if (addresses.length === 0) return { decision: "resolve", addresses: [], hasPrivateAddress: false };
  const hasPrivateAddress = addresses.some(address => isPrivateAddress(address) && !isLoopback(address));
  const ok = addresses.every(address => addressAllowed(address, allowPrivate));
  return { decision: ok ? "ok" : "private", addresses, hasPrivateAddress };
}

/**
 * Checks scheme, credentials and the resolved addresses of `url`. Loopback is accepted like any other reachable host
 * (only when the URL names loopback explicitly: a public name resolving to 127.0.0.1 is still refused). Private LAN ranges
 * are permitted only when `options.allowPrivate === true`.
 */
export async function checkOutboundUrl(url: URL, options: NetPolicyOptions = {}): Promise<NetPolicyDecision> {
  return (await resolveAndCheckOutboundUrl(url, options)).decision;
}
