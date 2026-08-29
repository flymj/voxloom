#!/usr/bin/env bun

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dataDir = process.env.VIBE_CODING_RUNTIME_DATA_DIR;
if (!dataDir) throw new Error("readiness fixture requires an Aerie data directory");
mkdirSync(dataDir, { recursive: true });
const mode = readFileSync(join(dataDir, "probe-mode"), "utf8").trim();
writeFileSync(join(dataDir, `${mode}.pid`), String(process.pid), "utf8");

process.on("SIGTERM", () => {
  // The readiness boundary must escalate and reap an uncooperative probe.
});

if (mode === "stdout-overflow") {
  process.stdout.write("x".repeat(70 * 1024));
} else if (mode === "stderr-overflow") {
  process.stderr.write("x".repeat(70 * 1024));
} else if (mode !== "timeout-block") {
  throw new Error(`unsupported readiness fixture mode: ${mode}`);
}

await new Promise(() => {});
