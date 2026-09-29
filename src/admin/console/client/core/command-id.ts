let sequence = 0;

// Nonsecret idempotency IDs, not tokens: ordinary HTTP must work without Web Crypto.
export function newCommandId(): string {
  const crypto = globalThis.crypto;
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  if (typeof crypto?.getRandomValues === "function") {
    return "console:" + Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
  }
  return `console:${Date.now()}:${++sequence}:${Math.random().toString(16).slice(2)}`;
}
