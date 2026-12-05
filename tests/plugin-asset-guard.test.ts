import { expect, test } from "bun:test";
import { assertRebuiltAssetsBumpVersions } from "../scripts/build-plugin-packages.ts";
import type { EmbeddedPluginPackage } from "../src/plugins/package-store.ts";

const asset = (id: string, version: string, body: string): EmbeddedPluginPackage => ({
  files: {
    "plugin.json": { text: JSON.stringify({ id, version }), executable: false },
    "commands/adapter.js": { text: body, executable: false },
  },
});

test("rebuilt assets must bump the version when their bytes change", () => {
  const previous = [asset("a1", "0.2.1", "old")];
  expect(() => assertRebuiltAssetsBumpVersions(previous, [asset("a1", "0.2.1", "new")]))
    .toThrow(/bump plugins\/a1\/plugin\.json/);
});

test("a bumped version, unchanged bytes and a new plugin all pass", () => {
  const previous = [asset("a1", "0.2.1", "old")];
  expect(() => assertRebuiltAssetsBumpVersions(previous, [asset("a1", "0.2.2", "new")])).not.toThrow();
  expect(() => assertRebuiltAssetsBumpVersions(previous, [asset("a1", "0.2.1", "old")])).not.toThrow();
  expect(() => assertRebuiltAssetsBumpVersions(previous, [asset("dws", "0.2.0", "new")])).not.toThrow();
  expect(() => assertRebuiltAssetsBumpVersions([], [asset("a1", "0.2.1", "new")])).not.toThrow();
});
