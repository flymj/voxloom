import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addLogSink, log, rateLimited, resetLoggerForTest, setLogWriterForTest } from "../src/observability/logger.ts";
import { installProcessLogMirror, processLogFile } from "../src/observability/process-log.ts";
import { CredentialStore, installRedactingConsole } from "../src/secrets/credential-store.ts";

let lines: string[] = [];
let restore: () => void = () => {};
const saved = process.env.VOXLOOM_LOG_LEVEL;
const roots: string[] = [];
beforeEach(() => { resetLoggerForTest(); lines = []; restore = setLogWriterForTest(line => lines.push(line)); });
afterEach(() => {
  restore(); resetLoggerForTest();
  if (saved === undefined) delete process.env.VOXLOOM_LOG_LEVEL; else process.env.VOXLOOM_LOG_LEVEL = saved;
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

test("one JSON line with at, level, component, correlation_id and fields; default level is info", () => {
  delete process.env.VOXLOOM_LOG_LEVEL;
  log("debug", "x", "hidden");
  log("info", "coord", "hello", { correlation_id: "corr-1", delivery_id: "d1" });
  expect(lines).toHaveLength(1);
  const record = JSON.parse(lines[0]!);
  expect(record).toMatchObject({ level: "info", component: "coord", msg: "hello", correlation_id: "corr-1", delivery_id: "d1" });
  expect(new Date(record.at).toISOString()).toBe(record.at);
});

test("VOXLOOM_LOG_LEVEL sets the threshold", () => {
  process.env.VOXLOOM_LOG_LEVEL = "warn";
  log("info", "x", "no"); log("warn", "x", "yes"); log("error", "x", "yes2");
  expect(lines.map(l => JSON.parse(l).msg)).toEqual(["yes", "yes2"]);
  process.env.VOXLOOM_LOG_LEVEL = "debug";
  log("debug", "x", "now");
  expect(lines.map(l => JSON.parse(l).msg)).toContain("now");
  process.env.VOXLOOM_LOG_LEVEL = "bogus";
  log("debug", "x", "ignored");
  expect(lines.map(l => JSON.parse(l).msg)).not.toContain("ignored");
});

test("rateLimited lets a key through at most once per window", () => {
  expect(rateLimited("k", 60_000, 1_000)).toBe(true);
  expect(rateLimited("k", 60_000, 30_000)).toBe(false);
  expect(rateLimited("other", 60_000, 30_000)).toBe(true);
  expect(rateLimited("k", 60_000, 61_001)).toBe(true);
});

test("secret shapes and labelled values never reach the output", () => {
  log("warn", "worker", "failed with token: abc123secretvalue and vlu_ABCDEFGHIJKLMNOPQRSTUVWX1234567890 plus Bearer xyz987", { account_id: "a" });
  expect(lines[0]).not.toContain("abc123secretvalue");
  expect(lines[0]).not.toContain("vlu_ABCDEFGH");
  expect(lines[0]).not.toContain("xyz987");
  expect(lines[0]).toContain("[REDACTED]");
});

test("stored credential values (MCP bearer, oauth refresh, secret headers) are redacted by the root console; the mirror writes logger lines to logs/voxloom.log", () => {
  const root = mkdtempSync(join(tmpdir(), "logger-")); roots.push(root);
  const store = CredentialStore.open(join(root, "credentials.json"));
  store.putMcpCredential("srv", { kind: "bearer", accessToken: "mcp-bearer-SECRET-0001", headers: { "X-Key": "header-SECRET-0002" } });
  store.putMcpCredential("oauth", { kind: "oauth", accessToken: "oauth-access-SECRET-0003", refreshToken: "oauth-refresh-SECRET-0004" });
  const secrets = store.secretValues();
  for (const value of ["mcp-bearer-SECRET-0001", "header-SECRET-0002", "oauth-access-SECRET-0003", "oauth-refresh-SECRET-0004"]) expect(secrets).toContain(value);
  installRedactingConsole(secrets);
  const uninstall = installProcessLogMirror(root);
  try {
    log("error", "worker", "upstream said mcp-bearer-SECRET-0001 and oauth-refresh-SECRET-0004", { account_id: "acct" });
  } finally { uninstall(); }
  expect(lines[0]).not.toContain("SECRET-000");
  const file = readFileSync(processLogFile(root), "utf8");
  expect(file).toContain('"component":"worker"');
  expect(file).not.toContain("SECRET-000");
});

test("a sink that throws never breaks the caller", () => {
  addLogSink(() => { throw new Error("sink"); });
  expect(() => log("info", "x", "ok")).not.toThrow();
  expect(lines).toHaveLength(1);
});

test("R4 a one-time login link token is redacted wherever the URL or path shows up", () => {
  const token = "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MDEyMzQ1Njc4OTBhYg";
  log("warn", "console", `GET https://voxloom.example/login/link/${token} failed`, { path: `/login/link/${token}`, nested: { url: `see /login/link/${token}?x=1` } });
  const line = lines.join("\n");
  expect(line).not.toContain(token);
  expect(line).toContain("/login/link/[REDACTED]");
  expect(JSON.parse(lines[0]!).path).toBe("/login/link/[REDACTED]");
});
