// Invitation codes: one code makes one account. Each is a file named by the code's digest, so that the command that makes
// one and the running server that spends it never write the same file.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const CODE = /^vli_[A-Za-z0-9_-]{24}$/u;
const MAX_OPEN = 1_000;
const folder = (root: string): string => join(resolve(root), "control", "account-invites");
const fileOf = (root: string, code: string): string => join(folder(root), `${createHash("sha256").update(code).digest("hex")}.json`);

export function createInvite(root: string, lifetimeMs: number, now = Date.now()): { code: string; expiresAt: number } {
  mkdirSync(folder(root), { recursive: true, mode: 0o700 });
  const open = readdirSync(folder(root)).filter((name) => {
    const path = join(folder(root), name);
    try { if ((JSON.parse(readFileSync(path, "utf8")) as { expiresAt: number }).expiresAt > now) return name.endsWith(".json"); unlinkSync(path); } catch { /* being spent */ }
    return false;
  });
  if (open.length >= MAX_OPEN) throw new Error("there are too many unused invitation codes");
  const code = `vli_${randomBytes(18).toString("base64url")}`, expiresAt = now + lifetimeMs;
  writeFileSync(fileOf(root, code), `${JSON.stringify({ expiresAt })}\n`, { flag: "wx", mode: 0o600 });
  return { code, expiresAt };
}

/** Takes the code, so nobody else can. `giveBack` is for when no account came of it. Null: no such code, or it is spent or too old. */
export function claimInvite(root: string, code: string, now = Date.now()): { spent(): void; giveBack(): void } | null {
  if (!CODE.test(code)) return null;
  const path = fileOf(root, code), claimed = `${path}.claimed`;
  try {
    renameSync(path, claimed);
    if ((JSON.parse(readFileSync(claimed, "utf8")) as { expiresAt: number }).expiresAt <= now) { unlinkSync(claimed); return null; }
  } catch { return null; }
  return { spent: () => { try { unlinkSync(claimed); } catch { /* gone */ } }, giveBack: () => { try { renameSync(claimed, path); } catch { /* gone */ } } };
}
