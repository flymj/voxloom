import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_API_VERSION } from "../src/agents/api/contract.ts";
import { connectableOrigin, readEndpointFile, removeEndpointFile, writeEndpointFile } from "../src/admin/endpoint-file.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "vox-endpoint-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const DEAD_PID = 2_147_483_646;
const file = (dir: string) => join(dir, "endpoint.json");

test("write is atomic, mode 0600, and read round-trips while the pid is alive", () => {
  const dir = root();
  writeEndpointFile(dir, { origin: "http://127.0.0.1:47821", audience: "https://console.example", pid: process.pid, startedAt: 123 });
  expect(statSync(file(dir)).mode & 0o777).toBe(0o600);
  expect(readdirSync(dir)).toEqual(["endpoint.json"]);
  const raw = JSON.parse(readFileSync(file(dir), "utf8"));
  expect(raw).toEqual({ schema: "voxloom.endpoint.v1", origin: "http://127.0.0.1:47821", audience: "https://console.example", pid: process.pid, startedAt: 123,
    api: { agent: { major: AGENT_API_VERSION.major, revision: AGENT_API_VERSION.revision } } });
  expect(readEndpointFile(dir)).toEqual(raw);
  writeEndpointFile(dir, { origin: "http://127.0.0.1:1", audience: "http://127.0.0.1:1", pid: process.pid });
  expect(readEndpointFile(dir)?.origin).toBe("http://127.0.0.1:1");
});

test("read returns null for a missing, malformed or stale file", () => {
  const dir = root();
  expect(readEndpointFile(dir)).toBeNull();
  writeFileSync(file(dir), "{nope");
  expect(readEndpointFile(dir)).toBeNull();
  writeEndpointFile(dir, { origin: "http://127.0.0.1:1", audience: "http://127.0.0.1:1", pid: DEAD_PID });
  expect(readEndpointFile(dir)).toBeNull();
  const good = { schema: "voxloom.endpoint.v1", origin: "http://127.0.0.1:1", pid: process.pid, startedAt: 1, api: { agent: { major: 1, revision: 1 } } };
  for (const bad of [{ ...good, schema: "x" }, { ...good, origin: "http://127.0.0.1:1/path" }, { ...good, origin: "ftp://h:1" }, { ...good, pid: 0 }, { ...good, api: {} }]) {
    writeFileSync(file(dir), JSON.stringify(bad));
    expect(readEndpointFile(dir)).toBeNull();
  }
  writeFileSync(file(dir), JSON.stringify(good));
  expect(readEndpointFile(dir)?.audience).toBe("http://127.0.0.1:1"); // an absent audience falls back to the origin
});

test("remove deletes the file only while it still names this pid", () => {
  const dir = root();
  writeEndpointFile(dir, { origin: "http://127.0.0.1:1", audience: "http://127.0.0.1:1", pid: DEAD_PID });
  removeEndpointFile(dir, process.pid);
  expect(existsSync(file(dir))).toBe(true);
  removeEndpointFile(dir, DEAD_PID);
  expect(existsSync(file(dir))).toBe(false);
  removeEndpointFile(dir, DEAD_PID); // already gone
});

test("a wildcard listener is advertised on loopback", () => {
  expect(connectableOrigin("127.0.0.1", 47821)).toBe("http://127.0.0.1:47821");
  expect(connectableOrigin("0.0.0.0", 5)).toBe("http://127.0.0.1:5");
  expect(connectableOrigin("::", 5)).toBe("http://[::1]:5");
  expect(connectableOrigin("::1", 5)).toBe("http://[::1]:5");
  expect(connectableOrigin("localhost", 5)).toBe("http://localhost:5");
});
