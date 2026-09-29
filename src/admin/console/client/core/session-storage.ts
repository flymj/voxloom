import { sha256Bytes } from "./sha256.ts";

export interface StoragePort {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const sessionKeys = Object.freeze({
  mode: "voxloom.console.auth-mode",
  token: "voxloom.console.token",
  epoch: "voxloom.console.logout-epoch",
  record: "voxloom.console.saved-login-epoch",
});
export type SavedMode = "account" | "operator" | "signed_out" | "";
export interface StorageSnapshot {
  epoch: string | null;
  record: string | null;
  mode: SavedMode | null;
  readonly trackMode: boolean;
}

// Missing is the legacy empty string; null means a failed read, never absence.
export function readStored(storage: StoragePort, key: string): string | null {
  try { return storage.getItem(key) || ""; } catch { return null; }
}
export function readMode(storage: StoragePort): SavedMode | null {
  const value = readStored(storage, sessionKeys.mode);
  return value === null || value === "account" || value === "operator" || value === "signed_out" ? value : "";
}
export function readSnapshot(storage: StoragePort): StorageSnapshot {
  const epoch = readStored(storage, sessionKeys.epoch);
  const record = readStored(storage, sessionKeys.record);
  const mode = readMode(storage);
  return { epoch, record, mode, trackMode: mode !== null };
}
export function storageMatches(storage: StoragePort, expected: StorageSnapshot): boolean | null {
  const epoch = readStored(storage, sessionKeys.epoch);
  const record = readStored(storage, sessionKeys.record);
  const mode = expected.trackMode ? readMode(storage) : expected.mode;
  if (epoch === null || record === null || expected.epoch === null || expected.record === null || (expected.trackMode && mode === null)) return null;
  return epoch === expected.epoch && record === expected.record && mode === expected.mode;
}
export function writeStored(storage: StoragePort, key: string, value: string | null): boolean {
  try {
    if (value === null) storage.removeItem(key); else storage.setItem(key, value);
    return true;
  } catch { return false; }
}

// This hash only detects torn saved-login writes; it never authenticates a
// principal. Preserve the historical empty-text sentinel (not SHA-256 of empty).
export function tokenFingerprint(value: string): string {
  return value ? sha256Bytes(new TextEncoder().encode(value)) : "";
}

export function savedLoginMatches(snapshot: StorageSnapshot, token: string): boolean {
  if (!snapshot.record) return snapshot.epoch === "";
  if (snapshot.mode !== "account" && snapshot.mode !== "operator") return false;
  try {
    const saved: unknown = JSON.parse(snapshot.record);
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return false;
    const value = saved as Record<string, unknown>;
    return value.epoch === snapshot.epoch && value.mode === snapshot.mode
      && typeof value.id === "string" && value.id.length > 0
      && value.tokenHash === tokenFingerprint(snapshot.mode === "operator" ? token : "");
  } catch { return false; }
}
