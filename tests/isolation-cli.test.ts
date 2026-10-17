import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { renderIsolation, runIsolation, RESTART_NOTE } from "../src/accounts/personal-tools/isolation-cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings } from "../src/config/settings.ts";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const setup = () => { const r = mkdtempSync(join(tmpdir(), "isolation-cli-")); roots.push(r); return resolvePaths(r, {}); };

test("isolation: defaults to shared_host/allowed; set writes only the setting, shows pool state and the restart note", () => {
  const paths = setup();
  expect(runIsolation({ paths, action: "show" })).toMatchObject({ mode: "shared_host", localExecution: "allowed", gates: null, restartRequired: false });
  const set = runIsolation({ paths, action: "set", mode: "dedicated_executors" });
  expect(readSettings(paths).isolation).toEqual({ mode: "dedicated_executors", localExecution: "allowed" });
  expect(set.gates).toMatchObject({ pool: { reason: null, entries: [] } });
  const text = renderIsolation(set);
  expect(text).toContain("dedicated_executors");
  expect(text).toContain("local_execution_enabled");
  expect(text).toContain(RESTART_NOTE);
  expect(renderIsolation(runIsolation({ paths, action: "show" }))).not.toContain(RESTART_NOTE);
  runIsolation({ paths, action: "set", mode: "shared_host", localExecution: "disabled" });
  expect(readSettings(paths).isolation).toEqual({ mode: "shared_host", localExecution: "disabled" });
});

test("isolation: set changes only the named field and refuses bad values; the text explains what disabled turns off", () => {
  const paths = setup();
  runIsolation({ paths, action: "set", mode: "dedicated_executors" });
  const report = runIsolation({ paths, action: "set", localExecution: "disabled" });
  expect(readSettings(paths).isolation).toEqual({ mode: "dedicated_executors", localExecution: "disabled" });
  const text = renderIsolation(report);
  expect(text).toContain("重启");
  expect(text).toContain("编码任务");
  expect(text).toContain("带写权限的对话");
  expect(() => runIsolation({ paths, action: "set", mode: "everyone" })).toThrow("--mode");
  expect(() => runIsolation({ paths, action: "set", localExecution: "off" })).toThrow("--local-execution");
  expect(() => runIsolation({ paths, action: "set" })).toThrow("--mode");
  expect(readSettings(paths).isolation).toEqual({ mode: "dedicated_executors", localExecution: "disabled" });
});
