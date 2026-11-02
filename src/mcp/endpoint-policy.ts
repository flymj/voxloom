/**
 * One endpoint policy for every path that can make the host talk to an MCP server. A literal internal host is an
 * explicit owner choice and needs the `private` acknowledgement. A public name that resolves to an internal address
 * is never accepted by accident: DNS is resolved first, and a single link-local/metadata answer refuses the endpoint.
 */
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

const LOOPBACK_IPS = new BlockList();
LOOPBACK_IPS.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK_IPS.addAddress("::1", "ipv6");
const PRIVATE_IPS = new BlockList();
PRIVATE_IPS.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE_IPS.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE_IPS.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE_IPS.addSubnet("fc00::", 7, "ipv6");
const LINK_LOCAL_IPS = new BlockList();
LINK_LOCAL_IPS.addSubnet("169.254.0.0", 16, "ipv4");
LINK_LOCAL_IPS.addSubnet("0.0.0.0", 8, "ipv4");
LINK_LOCAL_IPS.addSubnet("fe80::", 10, "ipv6");

export type McpHostClass = "loopback" | "private" | "link_local" | "public";

/** Classify a host without letting brackets, mapped IPv6 or trailing dots bypass the private-endpoint gate. */
export function mcpHostClass(raw: string): McpHostClass {
  const host = raw.toLowerCase().replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
  if (host === "localhost" || host.endsWith(".localhost")) return "loopback";
  const family = isIP(host);
  if (family === 4) {
    if (LOOPBACK_IPS.check(host, "ipv4")) return "loopback";
    if (LINK_LOCAL_IPS.check(host, "ipv4")) return "link_local";
    if (PRIVATE_IPS.check(host, "ipv4")) return "private";
    return "public";
  }
  if (family === 6) {
    // IPv4-mapped addresses bypass IPv4 ranges when only BlockList is asked. Treat every mapped form as blocked;
    // keeping `::ffff:0:0/96` in the mixed BlockList also misclassifies unrelated IPv4 checks in Bun.
    if (host.startsWith("::ffff:")) return "link_local";
    if (LOOPBACK_IPS.check(host, "ipv6")) return "loopback";
    if (LINK_LOCAL_IPS.check(host, "ipv6")) return "link_local";
    if (PRIVATE_IPS.check(host, "ipv6")) return "private";
    return "public";
  }
  return "public";
}

export type McpEndpointDecision = "ok" | "scheme" | "credentials" | "host" | "resolve" | "private" | "link_local";
export interface McpEndpointOptions {
  /** The owner acknowledged a private/loopback endpoint. Link-local and metadata answers are still refused. */
  allowPrivate: boolean;
  /** Test seam; defaults to the system resolver. */
  resolve?: (hostname: string) => Promise<string[]>;
}

async function defaultResolve(hostname: string): Promise<string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map(record => record.address);
}

/** https everywhere, or http only for an acknowledged private/loopback endpoint. A public name resolving inward fails. */
export async function checkMcpEndpoint(url: URL, options: McpEndpointOptions): Promise<McpEndpointDecision> {
  if (url.username !== "" || url.password !== "") return "credentials";
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
  if (host === "") return "host";
  const literal = isIP(host) !== 0;
  const hostClass = mcpHostClass(host);
  const privateLike = hostClass === "loopback" || hostClass === "private";
  if (hostClass === "link_local") return "link_local";
  if (literal) {
    if (privateLike && !options.allowPrivate) return "private";
    return url.protocol === "https:" || (url.protocol === "http:" && privateLike) ? "ok" : "scheme";
  }
  if (url.protocol === "http:" && !options.allowPrivate) return "scheme";
  if (url.protocol !== "https:" && url.protocol !== "http:") return "scheme";
  let addresses: string[];
  try { addresses = await (options.resolve ?? defaultResolve)(host); } catch { return "resolve"; }
  if (addresses.length === 0) return "resolve";
  let privateAnswer = false;
  for (const address of addresses) {
    const answerClass = mcpHostClass(address);
    if (answerClass === "link_local") return "link_local";
    if (answerClass !== "public") privateAnswer = true;
  }
  if (privateAnswer && !options.allowPrivate) return "private";
  if (url.protocol === "http:" && !privateAnswer) return "scheme";
  return "ok";
}
