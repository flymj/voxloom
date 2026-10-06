import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const paths = () => { const r = mkdtempSync(join(tmpdir(), "settings-ctu-")); roots.push(r); return resolvePaths(r); };
const U = "11111111-1111-4111-8111-111111111111";

test("channelTaskUsers defaults to closed and round-trips", () => {
  const p = paths();
  expect(readSettings(p).channelTaskUsers).toEqual([]);
  expect(writeSettings(p, { channelTaskUsers: [U] }).channelTaskUsers).toEqual([U]);
  expect(readSettings(p).channelTaskUsers).toEqual([U]);
  expect(writeSettings(p, { webAccessEnabled: true }).channelTaskUsers).toEqual([U]);
});

test("channelTaskUsers rejects non-uuid, uppercase, duplicate and oversized lists", () => {
  const p = paths();
  expect(() => writeSettings(p, { channelTaskUsers: ["nope"] })).toThrow();
  expect(() => writeSettings(p, { channelTaskUsers: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".toUpperCase()] })).toThrow();
  expect(() => writeSettings(p, { channelTaskUsers: [U, U] })).toThrow();
  const many = Array.from({ length: 101 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
  expect(() => writeSettings(p, { channelTaskUsers: many })).toThrow();
  writeFileSync(join(p.root, "settings.json"), JSON.stringify({ schemaVersion: 1, channelTaskUsers: ["x"] }));
  expect(() => readSettings(p)).toThrow();
});
