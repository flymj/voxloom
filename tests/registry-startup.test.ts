import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";

test("registry startup recovers when the WAL transition encounters a competing process", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-registry-startup-"));
  const path = join(root, "registry.sqlite");
  const blocked = join(root, "blocked");
  const released = join(root, "released");
  const holder = new Database(path);
  holder.exec("CREATE TABLE fixture(value); BEGIN; SELECT * FROM fixture");
  const child = Bun.spawn([process.execPath, "-e", `
    import { Database } from "bun:sqlite";
    import { existsSync, writeFileSync } from "node:fs";
    import { Registry } from ${JSON.stringify(new URL("../src/storage/registry.ts", import.meta.url).href)};
    const execute = Database.prototype.exec;
    let observedBusy = false;
    Database.prototype.exec = function(sql) {
      // Concurrent WAL lock upgrades may skip SQLite's busy handler. Force the
      // same immediate, real SQLite error without depending on process timing.
      if (sql === "PRAGMA busy_timeout=5000") return execute.call(this, "PRAGMA busy_timeout=0");
      try { return execute.call(this, sql); }
      catch (error) {
        if (sql === "PRAGMA journal_mode=WAL" && error.code === "SQLITE_BUSY" && !observedBusy) {
          observedBusy = true;
          writeFileSync(${JSON.stringify(blocked)}, "");
          const deadline = Date.now() + 5000;
          while (!existsSync(${JSON.stringify(released)})) {
            if (Date.now() >= deadline) throw new Error("Lock release barrier timed out");
            Bun.sleepSync(5);
          }
        }
        throw error;
      }
    };
    const registry = Registry.open(${JSON.stringify(path)});
    console.log(JSON.stringify({ observedBusy, version: registry.schemaVersion() }));
    registry.close();
  `], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  try {
    const deadline = Date.now() + 5000;
    while (!existsSync(blocked) && Date.now() < deadline) await Bun.sleep(5);
    expect(existsSync(blocked)).toBe(true);
    holder.exec("ROLLBACK");
    writeFileSync(released, "");
    const [status, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({ observedBusy: true, version: REGISTRY_SCHEMA_VERSION });
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    holder.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);
