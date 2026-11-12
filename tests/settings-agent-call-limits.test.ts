import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_AGENT_CALL_LIMITS } from "../src/accounts/personal-tools/agent-call-limits.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const paths = () => { const r = mkdtempSync(join(tmpdir(), "settings-call-limits-")); roots.push(r); return resolvePaths(r); };
const put = (p: ReturnType<typeof paths>, body: Record<string, unknown>) => writeFileSync(join(p.root, "settings.json"), JSON.stringify({ schemaVersion: 1, ...body }));

test("with nothing stored the global agent_call limits are the shared defaults (the ceilings)", () => {
  expect(readSettings(paths()).agentCallLimits).toEqual({ ...DEFAULT_AGENT_CALL_LIMITS });
  expect(readSettings(paths()).agentCallLimits).toEqual({ maxChildrenPerTask: 12, maxDepth: 4 });
  const p = paths(); put(p, {});
  expect(readSettings(p).agentCallLimits).toEqual({ maxChildrenPerTask: 12, maxDepth: 4 });
});

test("a stored admin limit wins over the new default, on read and across later writes", () => {
  const p = paths();
  put(p, { agentCallLimits: { maxChildrenPerTask: 6, maxDepth: 2 } }); // what a pre-change default or an operator's choice looks like on disk
  expect(readSettings(p).agentCallLimits).toEqual({ maxChildrenPerTask: 6, maxDepth: 2 });
  writeSettings(p, { maxConcurrentInbox: 3 }); // an unrelated save must not reset it
  expect(readSettings(p).agentCallLimits).toEqual({ maxChildrenPerTask: 6, maxDepth: 2 });
  writeSettings(p, { agentCallLimits: { maxDepth: 3 } }); // a partial patch keeps the other stored value
  expect(readSettings(p).agentCallLimits).toEqual({ maxChildrenPerTask: 6, maxDepth: 3 });
  expect(JSON.parse(readFileSync(join(p.root, "settings.json"), "utf8")).agentCallLimits).toEqual({ maxChildrenPerTask: 6, maxDepth: 3 });
});

test("an operator who stored only one limit gets the new default for the other only", () => {
  const p = paths();
  put(p, { agentCallLimits: { maxDepth: 1 } });
  expect(readSettings(p).agentCallLimits).toEqual({ maxChildrenPerTask: 12, maxDepth: 1 });
});

test("the hard ceilings still bound a stored limit", () => {
  const p = paths();
  put(p, { agentCallLimits: { maxChildrenPerTask: 13 } });
  expect(() => readSettings(p)).toThrow();
});
