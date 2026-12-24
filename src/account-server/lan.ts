// Where plain http is acceptable for an account server: this computer itself, and a computer of the same internal network, for people who
// cannot have a certificate there. Every other address needs https. Flybots applies the same rule (its `src/shared/account-server.ts`).

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
export const isLoopbackHost = (hostname: string): boolean => LOOPBACK.has(hostname.toLowerCase());

/**
 * `hostname` as `URL` gives it. Private ranges, the shared range of carriers and VPNs (100.64/10), a name without a dot or under a suffix that
 * is never public. 11/8, 30/8 and 33/8 belong to a network that is not on the internet; companies use them for their own machines.
 */
export function isLanHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/u.exec(host);
  if (v4 !== null) {
    const a = Number(v4[1]), b = Number(v4[2]);
    return a === 10 || a === 11 || a === 30 || a === 33 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (host.startsWith("[")) return /^\[f[cd][0-9a-f]{2}:/u.test(host);
  return !isLoopbackHost(host) && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9-]+)*$/u.test(host) && (!host.includes(".") || /\.(local|lan|internal|home\.arpa)$/u.test(host));
}

/** Whether a password may go to this address without TLS. */
export const plainHttpAllowed = (hostname: string): boolean => isLoopbackHost(hostname) || isLanHost(hostname);
