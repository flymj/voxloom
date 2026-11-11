import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishConsoleOrigin, readPublishedConsoleOrigin, removeConsoleOrigin, trustedConsoleOrigin } from "../src/admin/console-origin.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "vox-console-origin-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const DEAD_PID = 2_147_483_646;

test("trustedConsoleOrigin accepts a bare http(s) origin and rejects anything else", () => {
  expect(trustedConsoleOrigin("http://30.21.200.104:47821")).toBe("http://30.21.200.104:47821");
  expect(trustedConsoleOrigin("https://console.example/")).toBe("https://console.example");
  expect(trustedConsoleOrigin(undefined)).toBeUndefined();
  for (const value of ["https://user:password@console.example", "https://console.example/leak", "https://console.example/?token=secret", "javascript:alert(1)", "ftp://console.example", "not a url"])
    expect(() => trustedConsoleOrigin(value)).toThrow("console_origin_invalid");
});

test("publish then read round-trips the origin while the publishing pid is alive", () => {
  const dir = root();
  publishConsoleOrigin(dir, "https://console.example", process.pid);
  expect(readPublishedConsoleOrigin(dir)).toBe("https://console.example");
  const file = join(dir, "console-origin.json");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ schemaVersion: 1, origin: "https://console.example", pid: process.pid });
});

test("read ignores a stale pid, a bad schema, an invalid origin and a missing file", () => {
  const dir = root();
  expect(readPublishedConsoleOrigin(dir)).toBeUndefined();
  const file = join(dir, "console-origin.json");
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, origin: "https://console.example", pid: DEAD_PID }));
  expect(readPublishedConsoleOrigin(dir)).toBeUndefined();
  writeFileSync(file, JSON.stringify({ schemaVersion: 2, origin: "https://console.example", pid: process.pid }));
  expect(readPublishedConsoleOrigin(dir)).toBeUndefined();
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, origin: "https://console.example/leak", pid: process.pid }));
  expect(readPublishedConsoleOrigin(dir)).toBeUndefined();
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, origin: "https://console.example", pid: "nope" }));
  expect(readPublishedConsoleOrigin(dir)).toBeUndefined();
  writeFileSync(file, "{not json");
  expect(readPublishedConsoleOrigin(dir)).toBeUndefined();
});

test("publish overwrites atomically and remove is idempotent", () => {
  const dir = root();
  publishConsoleOrigin(dir, "https://first.example", process.pid);
  publishConsoleOrigin(dir, "https://second.example", process.pid);
  expect(readPublishedConsoleOrigin(dir)).toBe("https://second.example");
  removeConsoleOrigin(dir);
  expect(existsSync(join(dir, "console-origin.json"))).toBe(false);
  expect(readPublishedConsoleOrigin(dir)).toBeUndefined();
  expect(() => removeConsoleOrigin(dir)).not.toThrow();
});
