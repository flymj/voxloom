// The owner's local `mcp` key (design 2026-11-14 section 5, item 4): minted on every `up` start against the console's
// actual origin, stored as the CLI login profile of that origin, with the previous local key revoked.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { VoxLoomPaths } from "../config/paths.ts";
import type { AccountStore } from "../accounts/store.ts";
import { CredentialStore } from "../secrets/credential-store.ts";
import { encodeMcpSession, parseMcpSession, parseProfileCookie, validatePersonalProfile } from "../cli/mcp-bridge/session.ts";
import { canonicalBridgeServer } from "../cli/mcp-bridge/stdio.ts";

const TRACK_FILE = "local-key.json";
interface Tracked { tokenId: string; accountId: string; origin: string }

function trackPath(paths: VoxLoomPaths): string { return join(paths.root, "control", TRACK_FILE); }
function readTracked(paths: VoxLoomPaths): Tracked | null {
  try {
    const value = JSON.parse(readFileSync(trackPath(paths), "utf8")) as Record<string, unknown>;
    return typeof value.tokenId === "string" && typeof value.accountId === "string" && typeof value.origin === "string" ? value as unknown as Tracked : null;
  } catch { return null; }
}
function writeTracked(paths: VoxLoomPaths, value: Tracked): void {
  mkdirSync(join(paths.root, "control"), { recursive: true, mode: 0o700 });
  const path = trackPath(paths), temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

export interface LocalKey { token: string; tokenId: string; expiresAt: number; origin: string }

/**
 * Issues first, then publishes the profile, then retires the previous key (the same order as `voxloom login`'s MCP step).
 * The profile holds the `mcp` entry only: `validatePersonalProfile` accepts that (the cookie entry is optional) and a
 * cookie entry of another account on this origin is dropped rather than loosening the validator.
 */
export function rotateLocalKey(paths: VoxLoomPaths, accounts: AccountStore, input: { accountId: string; origin: string; now?: number }): LocalKey {
  const origin = canonicalBridgeServer(input.origin);
  const previous = readTracked(paths);
  const issued = accounts.issueAccessToken(input.accountId, origin, input.now ?? Date.now(), { scope: "mcp", preset: "management" });
  const session = { token: issued.token, tokenId: issued.tokenId, accountId: input.accountId, expiresAt: issued.expiresAt };
  const raw = encodeMcpSession(origin, session);
  const store = CredentialStore.open(paths.credentialsFile);
  for (let attempt = 0; ; attempt += 1) {
    const before = CredentialStore.readPersonalProfile(paths.credentialsFile, origin);
    const cookie = parseProfileCookie(before.cookie, origin);
    const next = { cookie: cookie !== null && cookie.accountId === input.accountId ? before.cookie : null, mcp: raw };
    validatePersonalProfile(origin, next);
    if (store.replacePersonalProfile(origin, before, next)) break;
    if (attempt >= 4) throw new Error("the local login profile kept changing; try again");
  }
  writeTracked(paths, { tokenId: issued.tokenId, accountId: input.accountId, origin });
  if (previous !== null && previous.tokenId !== issued.tokenId) {
    try { accounts.revokeAccessToken(previous.accountId, previous.tokenId); } catch { /* already revoked or the account is gone */ }
    // An earlier port's profile would only hold the revoked key: forget it (only when it is that very key).
    if (previous.origin !== origin) {
      try {
        const old = CredentialStore.readPersonalProfile(paths.credentialsFile, previous.origin);
        if (parseMcpSession(old.mcp, previous.origin)?.tokenId === previous.tokenId) store.replacePersonalProfile(previous.origin, old, { cookie: old.cookie, mcp: null });
      } catch { /* a profile we cannot read is left for `voxloom logout` */ }
    }
  }
  return { token: issued.token, tokenId: issued.tokenId, expiresAt: issued.expiresAt, origin };
}
