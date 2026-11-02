// Stored `voxloom operator` sessions: one Bearer token per canonical service origin, separate from `voxloom my`
// cookie sessions (keys are `operator-session:<origin>`, never `cli-session:`).
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { VoxLoomPaths } from "../../config/paths.ts";
import { CredentialStore } from "../../secrets/credential-store.ts";
import { canonicalOrigin } from "../my/session.ts";

export { canonicalOrigin };

export interface OperatorSession {
  schemaVersion: 1;
  origin: string;
  /** The platform operator Bearer token. Never printed. */
  token: string;
}

export function openOperatorSessionStore(paths: VoxLoomPaths): CredentialStore {
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  return CredentialStore.open(paths.credentialsFile);
}

function parseSession(text: string): OperatorSession | null {
  try {
    const value = JSON.parse(text) as Partial<OperatorSession>;
    if (value.schemaVersion !== 1 || typeof value.origin !== "string" || typeof value.token !== "string" || value.token === "") return null;
    return value as OperatorSession;
  } catch { return null; }
}

export function saveOperatorSession(paths: VoxLoomPaths, session: Omit<OperatorSession, "schemaVersion">): void {
  openOperatorSessionStore(paths).putOperatorSession(session.origin, JSON.stringify({ schemaVersion: 1, ...session }));
  writeLastOrigin(paths, session.origin);
}

export function loadOperatorSession(paths: VoxLoomPaths, origin: string): OperatorSession | null {
  const text = openOperatorSessionStore(paths).getOperatorSession(origin);
  return text === null ? null : parseSession(text);
}

export function deleteOperatorSession(paths: VoxLoomPaths, origin: string): void {
  openOperatorSessionStore(paths).deleteOperatorSession(origin);
}

export function listOperatorSessions(paths: VoxLoomPaths): OperatorSession[] {
  return openOperatorSessionStore(paths).listOperatorSessions().flatMap((text) => parseSession(text) ?? []);
}

/** Every stored operator token, for the error-message redaction list. */
export function operatorSessionSecrets(paths: VoxLoomPaths): string[] {
  return existsSync(paths.credentialsFile) ? listOperatorSessions(paths).map((item) => item.token) : [];
}

const pointerPath = (paths: VoxLoomPaths) => join(paths.root, "operator-session.json");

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

export const NO_SESSION_HINT = "尚未登录：请先 voxloom operator login --server URL --token-stdin";

/** Session for `--server` (canonicalized) or the last login; throws the login hint when none is stored. */
export function resolveOperatorSession(paths: VoxLoomPaths, server: string | undefined): OperatorSession {
  if (!existsSync(paths.credentialsFile)) throw new Error(NO_SESSION_HINT);
  const origin = server !== undefined ? canonicalOrigin(server) : readLastOrigin(paths);
  if (origin === null) throw new Error(NO_SESSION_HINT);
  const session = loadOperatorSession(paths, origin);
  if (session === null) throw new Error(NO_SESSION_HINT);
  return session;
}
