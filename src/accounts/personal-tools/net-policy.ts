/**
 * Outbound address policy for everything VoxLoom fetches on behalf of an A2A exchange: Agent Cards, JSON-RPC
 * endpoints and artifact URLs, in both directions. The rule is the same everywhere: https only (plain http solely for
 * loopback when the deployment opted in), no credentials in the URL, and the host must resolve to public addresses.
 * Private, link-local, loopback, unspecified and multicast ranges are refused after DNS resolution, so a public name
 * pointing at an internal address is refused too. Decisions are fixed codes; the URL itself is never echoed.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export type NetPolicyDecision = "ok" | "scheme" | "credentials" | "host" | "resolve" | "private";
export interface NetPolicyOptions {
  /** `VOXLOOM_A2A_ALLOW_INSECURE_LOOPBACK=1`: plain http to loopback is allowed and loopback addresses are not "private". */
  allowInsecureLoopback: boolean;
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

/**
 * Checks scheme, credentials and the resolved addresses of `url`. Loopback is accepted only under the opt-in (and only
 * when the URL names loopback explicitly: a public name resolving to 127.0.0.1 is still refused).
 */
export async function checkOutboundUrl(url: URL, options: NetPolicyOptions): Promise<NetPolicyDecision> {
  if (url.username !== "" || url.password !== "") return "credentials";
  const host = url.hostname.toLowerCase();
  const loopbackName = LOOPBACK_NAMES.has(host);
  if (url.protocol === "http:") {
    if (!(options.allowInsecureLoopback && loopbackName)) return "scheme";
  } else if (url.protocol !== "https:") return "scheme";
  if (host === "") return "host";
  if (loopbackName) return options.allowInsecureLoopback ? "ok" : "private";
  const literal = host.replace(/^\[|\]$/g, "");
  if (isIP(literal) !== 0) return isPrivateAddress(literal) ? "private" : "ok";
  let addresses: string[];
  try { addresses = await (options.resolve ?? defaultResolve)(host); } catch { return "resolve"; }
  if (addresses.length === 0) return "resolve";
  return addresses.some(address => isPrivateAddress(address)) ? "private" : "ok";
}
