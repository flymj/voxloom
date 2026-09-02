#!/usr/bin/env bun

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { BUILD_INFO } from "../src/build-info.ts";
import { productDir, resolveFamilyRoot } from "../src/release/family.ts";
import { publishOta } from "../src/release/publish.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const familyRoot = resolveFamilyRoot(process.env, flag("--family-root"));
const result = publishOta({
  product: "voxloom",
  version: flag("--version") || BUILD_INFO.version,
  distDir: resolve(flag("--dist") || resolve(root, "dist")),
  outDir: resolve(flag("--out") || productDir(familyRoot, "voxloom")),
  familyRoot,
  notes: flag("--notes"),
  baseUrl: flag("--base-url"),
});
process.stdout.write(`${result.manifestPath}\n`);
if (result.catalogPath !== "") process.stdout.write(`${result.catalogPath}\n`);

function flag(name: string): string {
  const index = process.argv.indexOf(name);
  if (index < 0) return "";
  return String(process.argv[index + 1] ?? "").trim();
}
