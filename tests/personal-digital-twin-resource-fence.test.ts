import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Database } from "bun:sqlite";
import { TwinResourceFence } from "../src/accounts/personal-tools/digital-twin/resource-fence.ts";

test("resource revocation survives rollback of a separate control transaction and restart", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "twin-fence-")));
  const control = new Database(join(root, "control.sqlite")); control.exec("CREATE TABLE operations(id INTEGER)");
  let fence = new TwinResourceFence(root);
  const key = { owner: "owner", identity: "full-identity", group: "group", scope: "scope-fingerprint" };
  try {
    expect(fence.has(key)).toBe(false);
    expect(() => control.transaction(() => { control.exec("INSERT INTO operations VALUES(1)"); fence.mark(key); throw Error("deny"); })()).toThrow();
    expect(control.query("SELECT * FROM operations").all()).toEqual([]);
    fence.close(); fence = new TwinResourceFence(root);
    expect(fence.has(key)).toBe(true);
    expect(fence.has({ ...key, scope: "new-confirmation" })).toBe(false);
  } finally { fence.close(); control.close(); rmSync(root, { recursive: true, force: true }); }
});
test("another process sees a committed scope fence without reopening its handle", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "twin-fence-process-")));
  const fence = new TwinResourceFence(root);
  const key = { owner: "owner", identity: "identity", group: "group", scope: "scope" };
  try {
    const moduleUrl = pathToFileURL(resolve(import.meta.dir, "../src/accounts/personal-tools/digital-twin/resource-fence.ts")).href;
    const child = Bun.spawn([process.execPath, "-e", `import { TwinResourceFence } from ${JSON.stringify(moduleUrl)}; const f=new TwinResourceFence(${JSON.stringify(root)}); f.mark(${JSON.stringify(key)}); f.close();`], { stdout: "pipe", stderr: "pipe" });
    expect(await child.exited).toBe(0);
    expect(fence.has(key)).toBe(true);
  } finally { fence.close(); rmSync(root, { recursive: true, force: true }); }
});
test("resource fence rejects a symlink and an unrecognized existing database", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "twin-fence-path-")));
  try {
    mkdirSync(join(root, "control"), { mode: 0o700 }); const target = new Database(join(root, "target")); target.close();
    const path = join(root, "control", "twin-resource-fences.sqlite"); symlinkSync(join(root, "target"), path);
    expect(() => new TwinResourceFence(root)).toThrow(); rmSync(path);
    writeFileSync(path, "invalid", { mode: 0o600 }); expect(() => new TwinResourceFence(root)).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
