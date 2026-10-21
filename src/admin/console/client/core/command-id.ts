let sequence = 0;

// Nonsecret idempotency IDs, not tokens. Keep UUID shape even on ordinary HTTP,
// where randomUUID is unavailable but strict create contracts still require UUIDs.
export function newCommandId(): string {
  const crypto = globalThis.crypto;
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto?.getRandomValues === "function") crypto.getRandomValues(bytes);
  else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    const now = Date.now(), serial = ++sequence;
    for (let i = 0; i < 6; i++) bytes[i] = bytes[i]! ^ (Math.floor(now / 2 ** (8 * i)) & 255);
    for (let i = 0; i < 4; i++) bytes[12 + i] = bytes[12 + i]! ^ (serial >>> (8 * i) & 255);
  }
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
