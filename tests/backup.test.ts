// The copy that is made before another version opens the data directory, and going back to it.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runBackup } from "../src/backup/cli.ts";
import { backupBeforeUpgrade, deleteBackup, listBackups, restoreBackup, skippedBackup, stampBuild, thisBuild, type BackupInfo } from "../src/backup/store.ts";
import { acquireInstanceLock } from "../src/personal/instance-lock.ts";
import { Registry } from "../src/storage/registry.ts";
import { makeShortTempDir } from "./support/temp.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const DAY = 86_400_000, NOW = Date.UTC(2026, 11, 24);
const build = (revision: string) => ({ version: "1.0.0", revision });
const full = async () => ({ neededBytes: 5e9, freeBytes: 1e9 });

function data(): string {
  const root = realpathSync(makeShortTempDir("vlbk-")), plugin = join(root, "plugins/packages/one/1.0.0");
  cleanups.push(() => { Bun.spawnSync(["chmod", "-R", "u+rwX", root]); rmSync(root, { recursive: true, force: true }); });
  for (const dir of ["control", "users/u1/agent-homes/a1", "users/u1/runtime", "local-executor/workspaces/w1", "artifacts/u1", "groups", "plugins/packages/one/1.0.0"]) mkdirSync(join(root, dir), { recursive: true });
  Registry.open(join(root, "registry.sqlite")).close();
  writeFileSync(join(root, "credentials.json"), "old keys", { mode: 0o600 });
  writeFileSync(join(root, "users/u1/runtime/journal"), "old journal");
  writeFileSync(join(root, "users/u1/agent-homes/a1/note.md"), "old note");
  writeFileSync(join(root, "local-executor/workspaces/w1/code.ts"), "old code");
  writeFileSync(join(root, "artifacts/u1/report.md"), "report");
  writeFileSync(join(root, "plugins/packages/one/1.0.0/plugin.json"), "{}"); chmodSync(plugin, 0o500);
  key(root, "k1");
  return root;
}
const key = (root: string, tokenId: string) => writeFileSync(join(root, "control/local-key.json"), JSON.stringify({ tokenId }));
const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");
const made = (value: unknown): BackupInfo => { if (value === null || !("id" in (value as object))) throw new Error("no backup was made"); return value as BackupInfo; };

test("a new directory needs none; data of another build is copied once, without the files of the Agents", async () => {
  const empty = realpathSync(makeShortTempDir("vlbk-")); cleanups.push(() => rmSync(empty, { recursive: true, force: true }));
  expect(await backupBeforeUpgrade(empty)).toBeNull();
  const root = data(), seen: number[] = [];
  // What a database still has in its log is part of it.
  const db = new Database(join(root, "groups/groups.db")); db.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES (7)");
  const first = made(await backupBeforeUpgrade(root, { build: build("a"), now: NOW, onProgress: bytes => { seen.push(bytes); } }));
  db.close();
  expect(first).toMatchObject({ reason: "upgrade", from: null });
  expect(seen[0]).toBe(0); expect(seen.at(-1)).toBe(first.bytes);
  const copy = join(root, "backups", first.id, "data");
  expect(read(copy, "users/u1/runtime/journal")).toBe("old journal");
  expect(statSync(join(copy, "credentials.json")).mode & 0o777).toBe(0o600);
  for (const path of ["users/u1/agent-homes", "local-executor/workspaces", "artifacts", "backups"]) expect(existsSync(join(copy, path)), path).toBe(false);
  const copied = new Database(join(copy, "groups/groups.db")); expect(copied.query("SELECT x FROM t").get()).toEqual({ x: 7 }); copied.close();
  expect(await backupBeforeUpgrade(root, { build: build("a") })).toBeNull();
  expect(made(await backupBeforeUpgrade(root, { build: build("b") })).from).toEqual(build("a"));
});

test("a version that knows nothing of backups was here in between: the next start makes one", async () => {
  const root = data();
  await backupBeforeUpgrade(root, { build: build("a") });
  key(root, "k2"); stampBuild(root, build("a"));
  expect(await backupBeforeUpgrade(root, { build: build("a") })).toBeNull();
  key(root, "k3");
  expect(made(await backupBeforeUpgrade(root, { build: build("a") })).from).toBeNull();
});

test("restoring brings the state back, leaves the files alone, and can itself be undone", async () => {
  const root = data(), before = made(await backupBeforeUpgrade(root, { build: build("a"), now: NOW }));
  writeFileSync(join(root, "credentials.json"), "new keys");
  mkdirSync(join(root, "teams")); writeFileSync(join(root, "teams/teams.db"), "new feature");
  writeFileSync(join(root, "users/u1/agent-homes/a1/note.md"), "new note");
  mkdirSync(join(root, "users/u2/agent-homes/a2"), { recursive: true }); writeFileSync(join(root, "users/u2/agent-homes/a2/n"), "theirs"); writeFileSync(join(root, "users/u2/registry.sqlite"), "x");
  const { replaced } = await restoreBackup(root, before.id, { now: NOW + 1000 });
  expect(read(root, "credentials.json")).toBe("old keys");
  expect(existsSync(join(root, "teams"))).toBe(false);
  expect(existsSync(join(root, "users/u2/registry.sqlite"))).toBe(false);
  expect(read(root, "users/u2/agent-homes/a2/n")).toBe("theirs");
  expect(read(root, "users/u1/agent-homes/a1/note.md")).toBe("new note");
  expect(statSync(join(root, "plugins/packages/one/1.0.0")).mode & 0o777).toBe(0o500);
  expect(await backupBeforeUpgrade(root)).toBeNull();
  await restoreBackup(root, replaced.id, { now: NOW + 2000 });
  expect(read(root, "credentials.json")).toBe("new keys");
  expect(read(root, "teams/teams.db")).toBe("new feature");
});

test("a restore and a backup that were cut off are finished or cleared by the next start", async () => {
  const root = data(), { id } = made(await backupBeforeUpgrade(root, { build: build("a") }));
  writeFileSync(join(root, "credentials.json"), "half written");
  rmSync(join(root, "registry.sqlite"));
  writeFileSync(join(root, "backups/restoring.json"), JSON.stringify({ id }));
  mkdirSync(join(root, "backups/20260101-000000-abcdef.partial/data"), { recursive: true });
  expect(() => deleteBackup(root, id)).toThrow("being restored");
  expect(await backupBeforeUpgrade(root)).toBeNull();
  expect(read(root, "credentials.json")).toBe("old keys");
  expect(readdirSync(join(root, "backups"))).toEqual([id]);
  Registry.open(join(root, "registry.sqlite")).close();
});

test("without disk space it goes on and says so, unless older versions could not go back", async () => {
  const root = data();
  expect(await backupBeforeUpgrade(root, { build: build("a"), missing: full })).toMatchObject({ neededBytes: 5e9 });
  expect(skippedBackup(root)).toMatchObject({ freeBytes: 1e9 });
  stampBuild(root, build("a"));
  expect(skippedBackup(root)).not.toBeNull();
  expect(listBackups(root)).toEqual([]);
  await expect(restoreBackup(root, "20260101-000000-abcdef", { missing: full })).rejects.toThrow("no backup");
  const db = new Database(join(root, "registry.sqlite")); db.exec("UPDATE schema_meta SET version=80"); db.close();
  await expect(backupBeforeUpgrade(root, { build: build("b"), missing: full })).rejects.toThrow("5.0 GB needed, 1.0 GB free");
  made(await backupBeforeUpgrade(root, { build: build("b") }));
  expect(skippedBackup(root)).toBeNull();
});

test("the two newest are kept, and the oldest for 90 days", async () => {
  const root = data(), ids: string[] = [];
  for (const [index, day] of [0, 1, 2, 3, 100].entries()) {
    ids.push(made(await backupBeforeUpgrade(root, { build: build(`r${index}`), now: NOW + day * DAY })).id);
    if (day === 3) expect(listBackups(root).map(backup => backup.id)).toEqual([ids[3]!, ids[2]!, ids[0]!]);
  }
  expect(listBackups(root).map(backup => backup.id)).toEqual([ids[4]!, ids[3]!]);
});

test("the command lists, restores and deletes, and refuses while voxloom runs", async () => {
  const root = data(), { id } = made(await backupBeforeUpgrade(root, { build: thisBuild() }));
  expect(JSON.parse((await runBackup(root, ["list"], true)).stdout)).toMatchObject({ backups: [{ id }], skipped: null });
  const lock = acquireInstanceLock(root, process.ppid);
  expect(await runBackup(root, ["restore", id], true)).toMatchObject({ code: 1, stderr: expect.stringContaining("stop it first") });
  lock.release();
  const { restored, replaced } = JSON.parse((await runBackup(root, ["restore", id, "--json"], false)).stdout) as { restored: string; replaced: string };
  expect(restored).toBe(id);
  expect((await runBackup(root, ["delete", replaced], false)).code).toBe(0);
  expect((await runBackup(root, ["delete", "../control"], false)).code).toBe(1);
  expect((await runBackup(root, ["restore"], false)).code).toBe(2);
  expect(listBackups(root).map(backup => backup.id)).toEqual([id]);
});
