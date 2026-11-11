import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

/** Public entry point for owner-authenticated task pages, supplied only by host configuration. */
export function trustedConsoleOrigin(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || (value !== url.origin && value !== url.origin + "/")) throw new Error();
    return url.origin;
  } catch { throw new Error("console_origin_invalid"); }
}

const ORIGIN_FILE = "console-origin.json";

/** The console publishes its public origin so a separate serve process can build report links. */
export function publishConsoleOrigin(root: string, origin: string, pid: number): void {
  const path = join(root, ORIGIN_FILE);
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try { writeSync(fd, `${JSON.stringify({ schemaVersion: 1, origin, pid, updatedAt: Date.now() })}\n`); } finally { closeSync(fd); }
  try { renameSync(tmp, path); } catch (error) {
    try { unlinkSync(tmp); } catch { /* best effort */ }
    throw error;
  }
}

export function readPublishedConsoleOrigin(root: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(root, ORIGIN_FILE), "utf8")) as { schemaVersion?: unknown; origin?: unknown; pid?: unknown };
    if (raw.schemaVersion !== 1 || typeof raw.origin !== "string" || typeof raw.pid !== "number" || !Number.isSafeInteger(raw.pid) || raw.pid <= 0) return undefined;
    const origin = trustedConsoleOrigin(raw.origin);
    if (origin === undefined) return undefined;
    try {
      process.kill(raw.pid, 0);
    } catch (error) {
      // ESRCH means the publishing console is gone; EPERM means it lives under another user.
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return undefined;
    }
    return origin;
  } catch { return undefined; }
}

export function removeConsoleOrigin(root: string): void {
  try { unlinkSync(join(root, ORIGIN_FILE)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
