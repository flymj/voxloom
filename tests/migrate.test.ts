// Everything that can go wrong while a server moves, on small made-up data directories and through the real command line.
// The servers are shell commands; a filter between them plays the bad connection.
import { Database } from "bun:sqlite";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readAccountServer, writeAccountServer } from "../src/account-server/config.ts";
import { checkManifest, describeTree, type Manifest } from "../src/migrate/snapshot.ts";
import { readDataOrigin, readIncoming, readOutgoing } from "../src/migrate/state.ts";
import { acquireInstanceLock } from "../src/personal/instance-lock.ts";
import { Registry } from "../src/storage/registry.ts";
import { makeShortTempDir } from "./support/temp.ts";

setDefaultTimeout(120_000);
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const main = resolve(import.meta.dir, "../src/main.ts");

function place(): string {
  const base = realpathSync(makeShortTempDir("vlmv-"));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

const BIG = Buffer.alloc(3_000_000, "0123456789abcdef-");
/** A data directory with one of each kind of thing that needs care. */
function server(root: string): string {
  const memory = join(root, "resource-workspaces/personal-memory/one");
  for (const dir of [memory, join(root, "artifacts/u1/r1"), join(root, "workspaces/w1"), join(root, "control"), join(root, "empty")]) mkdirSync(dir, { recursive: true });
  Registry.open(join(root, "registry.sqlite")).close();
  const db = new Database(join(memory, "workspace.sqlite"));
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE dynamic_candidates (id INTEGER PRIMARY KEY, statement TEXT, file_path TEXT)");
  db.query("INSERT INTO dynamic_candidates (statement, file_path) VALUES (?, ?), (?, ?)").run(`likes ${root}/x`, join(root, "artifacts/u1/r1/big.bin"), "likes tea", "/elsewhere/file");
  db.close();
  writeFileSync(join(root, "artifacts/u1/r1/big.bin"), BIG);
  writeFileSync(join(root, "artifacts/u1/r1/报告 1.md"), "report\n");
  writeFileSync(join(root, "control/instance-key"), "test-key", { mode: 0o600 });
  writeAccountServer(root, { name: "Test" });
  mkdirSync(join(root, "control/computers")); writeFileSync(join(root, "control/computers/u1.json"), '{"computers":["c1"]}');
  writeFileSync(join(root, "workspaces/w1/run.sh"), "#!/bin/sh\n"); chmodSync(join(root, "workspaces/w1/run.sh"), 0o755);
  writeFileSync(join(root, "workspaces/w1/own.sqlite"), "the Agent's own file, not a database");
  symlinkSync(join(root, "artifacts"), join(root, "workspaces/w1/results"));
  symlinkSync("run.sh", join(root, "workspaces/w1/relative"));
  return root;
}

const at = (root: string): string => `'${process.execPath}' '${main}' --data-dir '${root}'`;
async function migrate(root: string, ...args: string[]) {
  const child = Bun.spawn([process.execPath, main, "--data-dir", root, "migrate", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}
/** The server on `root`, seen through a connection that `body` (a Bun script with `chunk` and `state`) alters. */
function through(base: string, root: string, name: string, body: string): string {
  const filter = join(base, `${name}.ts`), script = join(base, `${name}.sh`);
  writeFileSync(filter, `import { existsSync, writeFileSync } from "node:fs";
const child = Bun.spawn(process.argv.slice(2), { stdin: "inherit", stdout: "pipe", stderr: "inherit" });
const out = (data) => new Promise((done) => process.stdout.write(data, done));
const cut = async () => { child.kill("SIGKILL"); await child.exited; process.exit(255); };
let sent = 0;
for await (const raw of child.stdout) { const chunk = Buffer.from(raw); ${body}; await out(chunk); sent += chunk.length; }
process.exit(await child.exited);
`);
  writeFileSync(script, `exec '${process.execPath}' '${filter}' ${at(root)} "$@"\n`);
  return `sh '${script}'`;
}
const statements = (root: string) => {
  const db = new Database(join(root, "resource-workspaces/personal-memory/one/workspace.sqlite"), { readonly: true });
  try { return db.query("SELECT statement, file_path FROM dynamic_candidates ORDER BY id").all(); } finally { db.close(); }
};
const own = (root: string) => describeTree(root).filter(entry => /^(?:artifacts|workspaces|empty)/u.test(entry.path) && entry.type !== "link");

test("everything arrives, paths into the data directory follow it, and the old server is kept but refuses to run", async () => {
  const base = place(), a = server(join(base, "a")), b = join(base, "new place", "b");
  const before = own(a);
  const moved = await migrate(a, "copy", "--to", at(b), "--json");
  expect(moved.stderr).not.toContain("voxloom migrate:");
  expect(JSON.parse(moved.stdout)).toMatchObject({ event: "installed", memories: 2, artifacts: 2, previous: null, dataDir: b });
  expect(own(b)).toEqual(before);
  expect(statements(b)).toEqual([{ statement: `likes ${a}/x`, file_path: join(b, "artifacts/u1/r1/big.bin") }, { statement: "likes tea", file_path: "/elsewhere/file" }]);
  expect(readlinkSync(join(b, "workspaces/w1/results"))).toBe(join(b, "artifacts"));
  expect(readlinkSync(join(b, "workspaces/w1/relative"))).toBe("run.sh");
  expect(statSync(join(b, "control/instance-key")).mode & 0o777).toBe(0o600);
  expect(readAccountServer(b)).toEqual(readAccountServer(a)); // the same serverId
  expect(readFileSync(join(b, "control/computers/u1.json"), "utf8")).toBe('{"computers":["c1"]}');
  expect(readDataOrigin(b)).toBe(a);
  expect(existsSync(`${b}.incoming`)).toBe(false);
  expect(readOutgoing(a)?.state).toBe("moved");
  expect(own(a)).toEqual(before);
  const refused = Bun.spawnSync([process.execPath, main, "--data-dir", a, "up", "--json"]);
  expect(refused.exitCode).toBe(8);

  // Said again, nothing happens to a server that may be in use by now.
  writeFileSync(join(b, "artifacts/u1/r1/later.txt"), "later");
  expect((await migrate(a, "copy", "--to", at(b))).code).toBe(0);
  expect(readFileSync(join(b, "artifacts/u1/r1/later.txt"), "utf8")).toBe("later");

  // And back, with what was added: the abandoned copy makes room by itself.
  expect((await migrate(b, "copy", "--to", at(a))).code).toBe(0);
  expect(readFileSync(join(a, "artifacts/u1/r1/later.txt"), "utf8")).toBe("later");
  expect(readOutgoing(a)).toBeNull();
  expect(readDataOrigin(a)).toBe(a);
  expect(statements(a)).toContainEqual({ statement: `likes ${a}/x`, file_path: join(a, "artifacts/u1/r1/big.bin") });
});

test("a lost connection leaves the new server untouched, and the next attempt goes on where it stopped", async () => {
  const base = place(), a = server(join(base, "a")), b = join(base, "b");
  const lossy = through(base, a, "lossy", "if (sent > 1_500_000) await cut()");
  const lost = await migrate(b, "copy", "--from", lossy);
  expect(lost.code).toBe(1);
  expect(existsSync(b)).toBe(false);
  const partial = statSync(join(`${b}.incoming`, "data/artifacts/u1/r1/big.bin")).size;
  expect(partial).toBeGreaterThan(500_000);
  expect(partial).toBeLessThan(BIG.length);
  expect(Bun.spawnSync([process.execPath, main, "--data-dir", a, "up", "--json"]).exitCode).toBe(8); // half-way: still stopped

  const again = await migrate(b, "copy", "--from", at(a), "--json");
  expect(again.code).toBe(0);
  const copied = again.stderr.split("\n").filter(line => line.includes('"copying"')).map(line => (JSON.parse(line) as { total: number }).total);
  expect(copied[0]).toBeLessThan(BIG.length);
  expect(own(b)).toEqual(own(a));
});

test("bytes damaged on the way are noticed and sent again; a connection that always damages them never switches", async () => {
  const base = place(), a = server(join(base, "a")), b = join(base, "b"), c = join(base, "c");
  const flip = "if (chunk.length > 60_000) chunk[chunk.length >> 1] ^= 1";
  const always = through(base, a, "always", flip);
  const failed = await migrate(b, "copy", "--from", always);
  expect(failed.code).toBe(1);
  expect(failed.stderr).toContain("damaged every time");
  expect(existsSync(b)).toBe(false);
  const once = through(base, a, "once", `if (chunk.length > 60_000 && !existsSync("${base}/flipped")) { writeFileSync("${base}/flipped", ""); ${flip}; }`);
  expect((await migrate(c, "copy", "--from", once)).code).toBe(0);
  expect(existsSync(join(base, "flipped"))).toBe(true);
  expect(own(c)).toEqual(own(a));
});

test("the confirmation gets lost after the switch: the old server stays stopped, and saying it again settles it", async () => {
  const base = place(), a = server(join(base, "a")), b = join(base, "b");
  const mute = through(base, b, "mute", `if (chunk.includes('"installed"')) await cut()`);
  expect((await migrate(a, "copy", "--to", mute)).code).toBe(1);
  expect(existsSync(join(b, "registry.sqlite"))).toBe(true);
  expect(readOutgoing(a)?.state).toBe("sent");
  expect(Bun.spawnSync([process.execPath, main, "--data-dir", a, "up", "--json"]).exitCode).toBe(8);
  const id = readIncoming(b)!.id;
  expect((await migrate(a, "copy", "--to", at(b))).code).toBe(0);
  expect(readIncoming(b)!.id).toBe(id);
  expect(readOutgoing(a)?.state).toBe("moved");
});

test("undo gives the old server back, but not over data the new one has added", async () => {
  const base = place(), a = server(join(base, "a")), b = join(base, "b"), wrong = join(base, "wrong");
  expect((await migrate(a, "copy", "--to", at(b))).code).toBe(0);
  const lost = await migrate(a, "undo", "--to", at(wrong));
  expect(lost.code).toBe(1);
  expect(lost.stderr).toContain("does not hold the data");
  const db = new Database(join(b, "registry.sqlite")); db.exec("CREATE TABLE used (x)"); db.close(); // the new server ran
  const kept = await migrate(a, "undo", "--to", at(b));
  expect(kept.code).toBe(1);
  expect(kept.stderr).toContain("--discard-new-data");
  expect(readOutgoing(a)?.state).toBe("moved");
  const undone = await migrate(a, "undo", "--to", at(b), "--discard-new-data", "--json");
  expect(undone.code).toBe(0);
  expect(existsSync(b)).toBe(false);
  expect(existsSync(join((JSON.parse(undone.stdout) as { aside: string }).aside, "registry.sqlite"))).toBe(true);
  expect(readOutgoing(a)).toBeNull();
  const memory = new Database(join(a, "resource-workspaces/personal-memory/one/workspace.sqlite"), { readonly: true });
  expect(memory.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  memory.close();

  // Once more, and this time the new server is gone.
  expect((await migrate(a, "copy", "--to", at(b))).code).toBe(0);
  rmSync(b, { recursive: true });
  expect((await migrate(a, "undo", "--without-new-server")).code).toBe(0);
  expect(readOutgoing(a)).toBeNull();
});

test("a server that is in use, damaged or already filled is refused before anything changes", async () => {
  const base = place(), a = server(join(base, "a")), b = server(join(base, "b"));
  writeFileSync(join(b, "artifacts/u1/r1/mine.txt"), "of the other server");
  const filled = await migrate(a, "copy", "--to", at(b));
  expect(filled.code).toBe(1);
  expect(filled.stderr).toContain("--replace");
  expect((await migrate(a, "undo", "--to", at(b))).code).toBe(0); // nothing was handed over

  const lock = acquireInstanceLock(a);
  const running = await migrate(a, "copy", "--to", at(join(base, "c")));
  lock.release();
  expect(running.stderr).toContain("--stop-server");
  expect(readOutgoing(a)).toBeNull();

  const memory = join(a, "resource-workspaces/personal-memory/one/workspace.sqlite");
  const holder = new Database(memory); holder.exec("BEGIN IMMEDIATE");
  const busy = await migrate(a, "copy", "--to", at(join(base, "c")));
  holder.exec("ROLLBACK"); holder.close();
  expect(busy.stderr).toContain("in use by another process");
  expect(readOutgoing(a)).toBeNull();

  expect((await migrate(a, "copy", "--to", at(b), "--replace")).code).toBe(0);
  const aside = readIncoming(b)!.previous!;
  expect(readFileSync(join(aside, "artifacts/u1/r1/mine.txt"), "utf8")).toBe("of the other server");
  expect((await migrate(a, "undo", "--to", at(b))).code).toBe(0);
  expect(readFileSync(join(b, "artifacts/u1/r1/mine.txt"), "utf8")).toBe("of the other server"); // back in its place

  const damaged = join(base, "damaged"); cpSync(a, damaged, { recursive: true });
  const file = join(damaged, "resource-workspaces/personal-memory/one/workspace.sqlite"), bytes = readFileSync(file);
  bytes.fill(0xff, 4096); writeFileSync(file, bytes);
  const refused = await migrate(damaged, "copy", "--to", at(join(base, "d")));
  expect(refused.code).toBe(1);
  expect(existsSync(join(base, "d"))).toBe(false);
  expect(readOutgoing(damaged)).toBeNull();
});

test("an executor is refused for the data directory it works in, not for the default one", () => {
  const base = place(), home = join(base, "home"), moved = join(base, "moved"), other = join(base, "other");
  for (const root of [join(home, ".voxloom"), moved]) {
    mkdirSync(join(root, "migration"), { recursive: true });
    writeFileSync(join(root, "migration/outgoing.json"), JSON.stringify({ v: 1, id: "0".repeat(32), state: "moved", at: 1 }));
  }
  const executor = (dir: string) => Bun.spawnSync([process.execPath, main, "agent-executor", "--data-dir", dir], { env: { ...process.env, HOME: home } });
  const allowed = executor(join(other, "local-executor"));
  expect(allowed.exitCode).not.toBe(8);
  expect(allowed.stderr.toString()).toContain("executor_args_invalid"); // past the check, stopped by its own missing options
  for (const dir of [moved, join(moved, "local-executor")]) expect(executor(dir).exitCode).toBe(8);
});

test("a list of files that points outside its directory is refused", () => {
  const good: Manifest = { v: 1, id: "0".repeat(32), version: "1.0.0", host: "h", root: "/a", origin: "/a", databases: {}, wal: [], entries: [{ path: "x", type: "dir", mode: 0o700 }] };
  expect(checkManifest(good)).toBe(good);
  const file = (path: string) => ({ path, type: "file" as const, mode: 0o600, mtimeMs: 1, size: 0, sha256: "0".repeat(64) });
  for (const path of ["../x", "/etc/x", "x/../../y", "x//y", "migration/outgoing.json", ""]) expect(() => checkManifest({ ...good, entries: [good.entries[0]!, file(path)] })).toThrow("invalid list");
  // Nothing is ever written through a link.
  expect(() => checkManifest({ ...good, entries: [{ path: "l", type: "link", target: "/etc" }, file("l/passwd")] })).toThrow("invalid list");
});
