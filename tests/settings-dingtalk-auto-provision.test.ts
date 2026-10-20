import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const paths = () => { const r = mkdtempSync(join(tmpdir(), "settings-dtap-")); roots.push(r); return resolvePaths(r); };

test("dingtalkAutoProvision defaults to enabled without a cap and patches partially", () => {
  const p = paths();
  expect(readSettings(p).dingtalkAutoProvision).toEqual({ enabled: true, maxAccountsPerCorp: null });
  expect(writeSettings(p, { dingtalkAutoProvision: { maxAccountsPerCorp: 5 } }).dingtalkAutoProvision).toEqual({ enabled: true, maxAccountsPerCorp: 5 });
  expect(writeSettings(p, { dingtalkAutoProvision: { enabled: false } }).dingtalkAutoProvision).toEqual({ enabled: false, maxAccountsPerCorp: 5 });
  expect(writeSettings(p, { dingtalkAutoProvision: { maxAccountsPerCorp: null } }).dingtalkAutoProvision).toEqual({ enabled: false, maxAccountsPerCorp: null });
  expect(writeSettings(p, { webAccessEnabled: true }).dingtalkAutoProvision.enabled).toBe(false);
  expect(() => writeSettings(p, { dingtalkAutoProvision: { maxAccountsPerCorp: 0 } })).toThrow();
});
