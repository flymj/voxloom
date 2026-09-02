import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCli } from "../src/cli.ts";
import { BUILD_INFO } from "../src/build-info.ts";
import {
  latestChangelogNotes,
  productManifestPath,
  readCatalog,
} from "../src/release/family.ts";
import { installLocal } from "../src/release/install-local.ts";
import { publishOta } from "../src/release/publish.ts";
import { compareVersions, inspectUpdate, parseManifest } from "../src/release/update.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("reads changelog notes for a version heading", () => {
  expect(latestChangelogNotes(`# Changelog\n\n## 0.1.0 - 2026-09-02\n\n- first\n\n## 0.0.9\n\n- old\n`, "0.1.0"))
    .toContain("- first");
  expect(latestChangelogNotes(`## 0.1.0\n\n- first\n`, "0.2.0")).toContain("- first");
});

test("publishes family artifacts and catalog from compiled binaries", () => {
  const distDir = mkdtempSync(join(tmpdir(), "voxloom-dist-"));
  const familyRoot = mkdtempSync(join(tmpdir(), "voxloom-family-"));
  roots.push(distDir, familyRoot);
  writeFileSync(join(distDir, "voxloom"), "native-binary\n");
  writeFileSync(join(distDir, "voxloom-linux-arm64"), "linux-binary\n");
  chmodSync(join(distDir, "voxloom"), 0o755);
  const published = publishOta({
    product: "voxloom",
    version: "0.1.0",
    distDir,
    outDir: join(familyRoot, "voxloom"),
    familyRoot,
    notes: "first family release",
    releasedAt: "2026-09-02T00:00:00.000Z",
  });
  expect(published.artifacts.map((item) => item.platform).sort()).toEqual(
    [`${process.platform}-${process.arch}`, "linux-arm64"].toSorted(),
  );
  const manifest = parseManifest(
    JSON.parse(readFileSync(published.manifestPath, "utf8")),
    published.manifestPath,
  );
  expect(manifest).toMatchObject({
    version: "0.1.0",
    notes: "first family release",
    schema_version: "flyclaw.ota.v1",
  });
  expect(readCatalog(familyRoot).products.voxloom).toMatchObject({
    kind: "binary",
    name: "voxloom",
    manifest: "voxloom/manifest.json",
    version: "0.1.0",
  });
  expect(productManifestPath(familyRoot, "voxloom")).toBe(published.manifestPath);
});

test("install:local copies the native binary without publishing", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-install-"));
  const distDir = join(root, "dist");
  const bin = join(root, "bin", "voxloom");
  mkdirSync(distDir);
  writeFileSync(join(distDir, "voxloom"), "installed-binary\n");
  roots.push(root);
  const result = installLocal({
    root,
    argv: ["--no-build", "--no-publish", "--bin", bin, "--dist", distDir],
    build: () => {
      throw new Error("must not build");
    },
  });
  expect(result.destination).toBe(bin);
  expect(result.published).toBeNull();
  expect(readFileSync(bin, "utf8")).toBe("installed-binary\n");
});

test("version command reports the package version", async () => {
  const result = await runCli(["version", "--json"]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    version: BUILD_INFO.version,
    binary: BUILD_INFO.binaryMode,
  });
  const text = await runCli(["--version"]);
  expect(text.code).toBe(0);
  expect(text.stdout).toContain(`voxloom ${BUILD_INFO.version}`);
});

test("update --check reads a local family manifest", async () => {
  const familyRoot = mkdtempSync(join(tmpdir(), "voxloom-update-"));
  const distDir = join(familyRoot, "dist");
  mkdirSync(distDir);
  writeFileSync(join(distDir, "voxloom"), "artifact\n");
  roots.push(familyRoot);
  publishOta({
    product: "voxloom",
    version: "9.9.9",
    distDir,
    outDir: join(familyRoot, "voxloom"),
    familyRoot,
    notes: "newer",
  });
  const result = await runCli([
    "update",
    "--check",
    "--family-root",
    familyRoot,
    "--json",
  ]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    latest: "9.9.9",
    newer: true,
    notes: "newer",
  });
});

test("compares dotted versions for family updates", () => {
  expect(compareVersions("0.1.0", "0.1.0")).toBe(0);
  expect(compareVersions("0.1.0", "0.1.1")).toBe(-1);
  expect(compareVersions("0.2.0", "0.1.9")).toBe(1);
  const manifest = parseManifest({
    version: "0.2.0",
    artifacts: {
      "darwin-arm64": { url: "voxloom-0.2.0-darwin-arm64", sha256: "a".repeat(64) },
    },
  }, "/tmp/manifest.json");
  expect(inspectUpdate(manifest, "/tmp/manifest.json", "0.1.0").newer).toBe(true);
});
