// Sign-in codes: one code signs one more computer or phone in to an account that is already in use, without an address, a username or a
// password. A signed-in computer asks for one (`/api/auth/v1/codes`), or whoever runs the server does (`voxloom account-server code`).
//
// The text a person scans or types also says where to sign in. For a plain http address of the internal network on the usual port it is
// 16 characters: the IPv4 address, the secret and a check byte in Crockford's base32. For any other address it is `https://HOST/#SECRET`.
// Flybots reads the same two forms (its `src/main/sign-in-code.ts` and `ios/App/App/AccountSession.swift`).
//
// Each code is a file named by the digest of its secret, like an invitation (`invites.ts`): the command and the running server never
// write the same file. A code works once, for ten minutes, and only while the computer that asked for it is still signed in.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { DEFAULT_ACCOUNT_SERVER_PORT } from "./config.ts";

export const SIGN_IN_CODE_MS = 10 * 60_000;
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** 40 bits. A guess has to hit a code that is open now, and one address has only a few guesses (`devices.ts`). */
const SECRET_BYTES = 5;
export const SIGN_IN_SECRET = /^[0-9A-HJKMNP-TV-Z]{8}$/u;
const CODE_ID = /^[a-f0-9-]{36}$/u;

const openSchema = z.object({ id: z.string().regex(CODE_ID), userId: z.string().min(1), by: z.string().nullable(), expiresAt: z.number() }).strict();
const usedSchema = z.object({ computer: z.string(), expiresAt: z.number() }).strict();
type OpenCode = z.output<typeof openSchema>;

function base32(bytes: Uint8Array): string {
  let bits = 0, held = 0, text = "";
  for (const byte of bytes) {
    held = (held << 8) | byte; bits += 8;
    while (bits >= 5) { bits -= 5; text += ALPHABET[(held >> bits) & 31]; held &= (1 << bits) - 1; }
  }
  return text;
}
const grouped = (text: string): string => text.match(/.{4}/gu)!.join("-");

/** What the person scans or types: the address and the secret in one. */
export function signInCodeText(origin: string, secret: string, secretBytes: Uint8Array): string {
  const url = new URL(origin), parts = url.hostname.split(".").map(Number);
  if (url.protocol !== "http:" || url.port !== String(DEFAULT_ACCOUNT_SERVER_PORT) || !/^\d+(?:\.\d+){3}$/u.test(url.hostname) || parts[0] === 127) return `${origin}/#${grouped(secret)}`;
  const body = Uint8Array.from([...parts, ...secretBytes]);
  return grouped(base32(Uint8Array.from([...body, createHash("sha256").update("flybots-sign-in-v1:").update(body).digest()[0]!])));
}

const folder = (root: string): string => join(resolve(root), "control", "sign-in-codes");
const openFile = (root: string, secret: string): string => join(folder(root), `${createHash("sha256").update(secret).digest("hex")}.json`);
const usedFile = (root: string, id: string): string => join(folder(root), `used-${id}.json`);
const remove = (path: string): void => { try { unlinkSync(path); } catch { /* gone */ } };
function read<T>(path: string, schema: z.ZodType<T>): T | null { try { return schema.parse(JSON.parse(readFileSync(path, "utf8"))); } catch { return null; } }
const names = (root: string): string[] => { try { return readdirSync(folder(root)); } catch { return []; } };
const openCodes = (root: string): Array<{ path: string; code: OpenCode }> => names(root).filter((name) => /^[a-f0-9]{64}\.json$/u.test(name))
  .flatMap((name) => { const path = join(folder(root), name), code = read(path, openSchema); return code === null ? [] : [{ path, code }]; });

/** Ends the open codes of an account: all of them, or those one computer asked for (`by`; null is the server itself). */
export function dropSignInCodes(root: string, userId: string, by?: string | null): void {
  for (const { path, code } of openCodes(root)) if (code.userId === userId && (by === undefined || code.by === by)) remove(path);
}

/** A new code. It replaces the one the same computer asked for before. */
export function createSignInCode(root: string, origin: string, owner: { userId: string; by: string | null }, now = Date.now()): { id: string; code: string; expiresAt: number } {
  mkdirSync(folder(root), { recursive: true, mode: 0o700 });
  dropSignInCodes(root, owner.userId, owner.by);
  // What ended by itself is cleared here, so nothing has to run for it.
  for (const name of names(root)) {
    const path = join(folder(root), name), held = read<{ expiresAt: number }>(path, z.object({ expiresAt: z.number() }));
    if (held !== null && held.expiresAt <= now) remove(path);
  }
  const bytes = randomBytes(SECRET_BYTES), secret = base32(bytes), id = randomUUID(), expiresAt = now + SIGN_IN_CODE_MS;
  writeFileSync(openFile(root, secret), `${JSON.stringify({ id, ...owner, expiresAt } satisfies OpenCode)}\n`, { flag: "wx", mode: 0o600 });
  return { id, code: signInCodeText(origin, secret, bytes), expiresAt };
}

/** Takes the code, so nobody else can. `giveBack` is for when no sign-in came of it. Null: no such code, or it is used or too old. */
export function claimSignInCode(root: string, secret: string, now = Date.now()): { userId: string; by: string | null; used(computer: string): void; giveBack(): void } | null {
  if (!SIGN_IN_SECRET.test(secret)) return null;
  const path = openFile(root, secret), claimed = `${path}.claimed`;
  try { renameSync(path, claimed); } catch { return null; }
  const code = read(claimed, openSchema);
  if (code === null || code.expiresAt <= now) { remove(claimed); return null; }
  return {
    userId: code.userId, by: code.by,
    used: (computer) => { remove(claimed); try { writeFileSync(usedFile(root, code.id), `${JSON.stringify({ computer, expiresAt: now + SIGN_IN_CODE_MS })}\n`, { mode: 0o600 }); } catch { /* only tells the person who made it */ } },
    giveBack: () => { try { renameSync(claimed, path); } catch { /* gone */ } },
  };
}

/** For whoever made the code and knows its id: whether it was used, and by which computer. */
export function signInCodeState(root: string, id: string, now = Date.now()): { state: "open" } | { state: "used"; computer: string } | { state: "ended" } {
  const used = CODE_ID.test(id) ? read(usedFile(root, id), usedSchema) : null;
  if (used !== null) return { state: "used", computer: used.computer };
  return openCodes(root).some(({ code }) => code.id === id && code.expiresAt > now) ? { state: "open" } : { state: "ended" };
}
