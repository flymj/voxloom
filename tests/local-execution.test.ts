import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";
import { LOCAL_EXECUTION_ENV, resolveLocalExecution } from "../src/config/local-execution.ts";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const paths = () => { const r = mkdtempSync(join(tmpdir(), "local-exec-")); roots.push(r); return resolvePaths(r); };

test("localExecution defaults to allowed, validates and round-trips", () => {
  const p = paths();
  expect(readSettings(p).isolation).toEqual({ mode: "shared_host", localExecution: "allowed" });
  expect(writeSettings(p, { isolation: { localExecution: "disabled" } }).isolation).toEqual({ mode: "shared_host", localExecution: "disabled" });
  expect(readSettings(p).isolation.localExecution).toBe("disabled");
  expect(writeSettings(p, { webAccessEnabled: true }).isolation.localExecution).toBe("disabled");
  expect(() => writeSettings(p, { isolation: { localExecution: "nope" as never } })).toThrow();
  writeFileSync(join(p.root, "settings.json"), JSON.stringify({ schemaVersion: 1, isolation: { localExecution: "x" } }));
  expect(() => readSettings(p)).toThrow();
});

test("a root process takes the value from platform settings and ignores the env var", () => {
  const p = paths();
  expect(LOCAL_EXECUTION_ENV).toBe("VOXLOOM_LOCAL_EXECUTION");
  expect(resolveLocalExecution(p, {})).toEqual({ disabled: false });
  writeSettings(p, { isolation: { localExecution: "disabled" } });
  expect(resolveLocalExecution(p, {})).toEqual({ disabled: true });
  writeSettings(p, { isolation: { localExecution: "allowed" } });
  expect(resolveLocalExecution(p, { [LOCAL_EXECUTION_ENV]: "disabled" })).toEqual({ disabled: false });
});

test("an account worker reads only the env var; its tenant settings cannot loosen it", () => {
  const p = paths();
  writeSettings(p, { isolation: { localExecution: "allowed" } });
  const worker = { VOXLOOM_ACCOUNT_WORKER: "1" };
  expect(resolveLocalExecution(p, { ...worker, [LOCAL_EXECUTION_ENV]: "disabled" })).toEqual({ disabled: true });
  expect(resolveLocalExecution(p, worker)).toEqual({ disabled: false });
  writeSettings(p, { isolation: { localExecution: "disabled" } });
  expect(resolveLocalExecution(p, worker)).toEqual({ disabled: false });
});
