#!/usr/bin/env bun

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { installLocal } from "../src/release/install-local.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const result = installLocal({ root, argv: process.argv.slice(2) });
process.stdout.write(`installed ${result.destination}\n`);
process.stdout.write("this is a self-contained binary; bun is not required on other machines\n");
if (result.published !== null) {
  process.stdout.write(`published voxloom ${result.published.version} -> ${result.published.outDir}\n`);
  if (result.published.catalogPath !== "") {
    process.stdout.write(`catalog ${result.published.catalogPath}\n`);
  }
}
