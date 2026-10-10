import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function paths() { const root = mkdtempSync(join(tmpdir(), "vox-streaming-default-")); roots.push(root); return resolvePaths(root); }
test("streaming is enabled by default for new and existing settings missing the field", () => {
  const p = paths();
  expect(readSettings(p).personalRunEventStreaming).toBe(true);
  writeFileSync(join(p.root, "settings.json"), JSON.stringify({ schemaVersion: 1, webAccessEnabled: false }));
  expect(readSettings(p).personalRunEventStreaming).toBe(true);
});
test("explicit streaming rollback survives unrelated settings changes", () => {
  const p = paths();
  writeSettings(p, { personalRunEventStreaming: false });
  expect(readSettings(p).personalRunEventStreaming).toBe(false);
  writeSettings(p, { webAccessEnabled: true });
  expect(readSettings(p).personalRunEventStreaming).toBe(false);
  writeSettings(p, { personalRunEventStreaming: true });
  expect(readSettings(p).personalRunEventStreaming).toBe(true);
});

test("agentCallLimits defaults to 6 and 2, parses old files, and is patched partially", () => {
  const p = paths();
  expect(readSettings(p).agentCallLimits).toEqual({ maxChildrenPerTask: 6, maxDepth: 2 });
  writeFileSync(join(p.root, "settings.json"), JSON.stringify({ schemaVersion: 1, webAccessEnabled: true }));
  expect(readSettings(p).agentCallLimits).toEqual({ maxChildrenPerTask: 6, maxDepth: 2 });
  writeSettings(p, { agentCallLimits: { maxChildrenPerTask: 9 } });
  expect(readSettings(p).agentCallLimits).toEqual({ maxChildrenPerTask: 9, maxDepth: 2 });
  writeSettings(p, { agentCallLimits: { maxDepth: 4 }, webAccessEnabled: false });
  expect(readSettings(p).agentCallLimits).toEqual({ maxChildrenPerTask: 9, maxDepth: 4 });
  expect(() => writeSettings(p, { agentCallLimits: { maxChildrenPerTask: 13 } })).toThrow();
  expect(() => writeSettings(p, { agentCallLimits: { maxDepth: 0 } })).toThrow();
  expect(readSettings(p).agentCallLimits).toEqual({ maxChildrenPerTask: 9, maxDepth: 4 });
});
