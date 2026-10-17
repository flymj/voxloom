import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";

test("the removed personalRunEventStreaming key is tolerated on read and dropped on the next write", () => {
  const root = mkdtempSync(join(tmpdir(), "vox-settings-legacy-"));
  try {
    const paths = resolvePaths(join(root, "data"), {}); mkdirSync(paths.root, { recursive: true });
    const file = join(paths.root, "settings.json");
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, personalRunEventStreaming: false, maxConcurrentInbox: 3 }));
    const settings = readSettings(paths);
    expect(settings.maxConcurrentInbox).toBe(3);
    expect(settings).not.toHaveProperty("personalRunEventStreaming");
    writeSettings(paths, { maxConcurrentInbox: 4 });
    expect(JSON.parse(readFileSync(file, "utf8"))).not.toHaveProperty("personalRunEventStreaming");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
