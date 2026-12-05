// Per-process temp root for the test run. Every test file in one `bun test` process shares it; it is removed
// when the process exits. The preload (tests/support/preload.ts, wired by bunfig.toml) points TMPDIR at it, so
// `mkdtemp(join(tmpdir(), ...))` in tests and in the code they exercise, and in child processes that inherit
// TMPDIR, all land inside one tree that a single removal cleans up.
//
// The name is short on purpose: unix socket paths are limited to ~104 bytes and tests put sockets under temp dirs.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const TEST_ROOT_PREFIX = "vxt-";
const ROOT_ENV = "VOXLOOM_TEST_TMP_ROOT";

/** Remove a tree even when it holds read-only files or directories. Never throws. */
export function removeTree(path: string): void {
  try { spawnSync("chmod", ["-R", "u+rwX", path], { stdio: "ignore" }); } catch { /* best effort */ }
  try { rmSync(path, { recursive: true, force: true, maxRetries: 2 }); } catch { /* ENOENT or a racing writer: the next run sweeps it */ }
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Remove roots left by test processes that no longer exist (killed, timed out, crashed). */
export function sweepStaleRoots(parent: string): number {
  let removed = 0;
  let names: string[];
  try { names = readdirSync(parent); } catch { return 0; }
  for (const name of names) {
    const match = /^vxt-(\d+)-[0-9A-Za-z]+$/.exec(name);
    if (!match || pidAlive(Number(match[1]))) continue;
    removeTree(join(parent, name));
    removed++;
  }
  return removed;
}

let root: string | undefined;

/** The per-process root, created on first use. A nested `bun test` inherits its parent's root and does not own it. */
export function testRoot(): string {
  if (root) return root;
  const inherited = process.env[ROOT_ENV];
  if (inherited) { try { mkdirSync(inherited, { recursive: true }); } catch { /* use as is */ } return (root = inherited); }
  const parent = realpathSync(tmpdir());
  sweepStaleRoots(parent);
  root = mkdtempSync(join(parent, `${TEST_ROOT_PREFIX}${process.pid}-`));
  process.env[ROOT_ENV] = root;
  process.env.TMPDIR = root;
  const owned = root;
  // `bun test` does not run process exit handlers when it finishes, so a detached watcher outlives it and
  // removes the root once this pid is gone (also after a kill or timeout). It runs from "/" and holds nothing.
  try {
    const script = 'while kill -0 "$1" 2>/dev/null; do sleep 0.5; done; chmod -R u+rwX "$2" 2>/dev/null; rm -rf "$2"; sleep 3; chmod -R u+rwX "$2" 2>/dev/null; rm -rf "$2"';
    spawn("sh", ["-c", script, "vxt-watch", String(process.pid), owned], { detached: true, stdio: "ignore", cwd: "/" }).unref();
  } catch { /* the next run's sweep removes it */ }
  process.on("exit", () => removeTree(owned)); // runs under plain `bun`/node; harmless if never reached
  return root;
}

/** A fresh directory inside the per-process root. */
export function makeTempDir(prefix = "t-"): string {
  return mkdtempSync(join(testRoot(), prefix));
}

/** A short, symlink-free directory for tests whose data directory holds a unix socket.
 * macOS `tmpdir()` alone is ~56 bytes, which leaves no room for
 * `control/local-link/executor.sock` inside the 103-byte limit, and `/tmp` is a symlink
 * there, which the account path check refuses. */
export function makeShortTempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join("/tmp", prefix)));
}
