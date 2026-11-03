// Stored `voxloom my` sessions: one credential per canonical service origin, plus a small pointer to the last login.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { VoxLoomPaths } from "../../config/paths.ts";
import { CredentialStore, type PersonalProfile } from "../../secrets/credential-store.ts";
import { parseProfileCookie, validatePersonalProfile } from "../mcp-bridge/session.ts";

export interface CliSession {
  schemaVersion: 1;
  origin: string;
  accountId: string;
  username: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  /** The 43-char `voxloom_session` cookie value. Never printed. */
  secret: string;
}

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "::1", "localhost"]);

/** Origin form used as the credential key and as the Origin header: scheme + lowercase host + explicit port, no path. */
export function canonicalOrigin(raw: string): string {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new Error(`--server 不是有效的地址：${raw}`); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("--server 只支持 http 或 https 地址");
  if (url.protocol === "http:" && !LOOPBACK.has(url.hostname.toLowerCase())) throw new Error("非 loopback 地址只允许 https");
  return url.origin;
}

export function openSessionStore(paths: VoxLoomPaths): CredentialStore {
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  return CredentialStore.open(paths.credentialsFile);
}

function parseSession(text: string): CliSession | null {
  try {
    const value = JSON.parse(text) as Partial<CliSession>;
    if (
      value.schemaVersion !== 1 || typeof value.origin !== "string" || typeof value.accountId !== "string" ||
      typeof value.username !== "string" || typeof value.expiresAt !== "number" || typeof value.secret !== "string" || value.secret === ""
    ) return null;
    return value as CliSession;
  } catch { return null; }
}

export function saveSession(paths: VoxLoomPaths, session: Omit<CliSession, "schemaVersion">): void {
  const store = openSessionStore(paths);
  store.putCliSession(session.origin, JSON.stringify({ schemaVersion: 1, ...session, role: "personal" }));
  writeLastOrigin(paths, session.origin);
}

/** Full login publishes the cookie and MCP identity in a single atomic replacement; `mcp` is null when the service has no inbound MCP. */
export function savePersonalSession(paths: VoxLoomPaths, session: CliSession, mcp: string | null, expected: PersonalProfile): void {
  const store = openSessionStore(paths);
  const next = { cookie: JSON.stringify({ ...session, role: "personal" }), mcp };
  validatePersonalProfile(session.origin, next);
  if (!store.replacePersonalProfile(session.origin, expected, next)) throw new Error("登录期间本地 profile 已更换，请重新登录");
  writeLastOrigin(paths, session.origin);
}

export function loadSession(paths: VoxLoomPaths, origin: string): CliSession | null {
  return parseProfileCookie(CredentialStore.readPersonalProfile(paths.credentialsFile, origin).cookie, origin);
}

export function deleteSession(paths: VoxLoomPaths, origin: string): void {
  openSessionStore(paths).deleteCliSession(origin);
}

export function listSessions(paths: VoxLoomPaths): CliSession[] {
  return openSessionStore(paths).listCliSessions().flatMap((text) => parseSession(text) ?? []);
}

/** Every stored session secret, for the error-message redaction list. */
export function sessionSecrets(paths: VoxLoomPaths): string[] {
  return existsSync(paths.credentialsFile) ? listSessions(paths).map((item) => item.secret) : [];
}

const pointerPath = (paths: VoxLoomPaths) => join(paths.root, "cli-session.json");

function writeLastOrigin(paths: VoxLoomPaths, origin: string): void {
  const target = pointerPath(paths);
  const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ schemaVersion: 1, lastOrigin: origin }), { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, target);
  } catch (error) {
    if (existsSync(temporary)) unlinkSync(temporary);
    throw error;
  }
}

export function readLastOrigin(paths: VoxLoomPaths): string | null {
  try {
    const value = JSON.parse(readFileSync(pointerPath(paths), "utf8")) as { schemaVersion?: unknown; lastOrigin?: unknown };
    return value.schemaVersion === 1 && typeof value.lastOrigin === "string" ? value.lastOrigin : null;
  } catch { return null; }
}

export const NO_SESSION_HINT = "尚未登录，请先 voxloom my login --server URL --username USER";

/** Session for `--server` (canonicalized) or the last login; throws the login hint when none is stored. */
export function resolveSession(paths: VoxLoomPaths, server: string | undefined): CliSession {
  if (!existsSync(paths.credentialsFile)) throw new Error(NO_SESSION_HINT);
  const origin = server !== undefined ? canonicalOrigin(server) : readLastOrigin(paths);
  if (origin === null) throw new Error(NO_SESSION_HINT);
  const { cookie: session } = validatePersonalProfile(origin, CredentialStore.readPersonalProfile(paths.credentialsFile, origin));
  if (session === null) throw new Error(NO_SESSION_HINT);
  if (session.expiresAt <= Date.now()) throw new Error("会话已过期，请重新 voxloom my login");
  return session;
}
