#!/usr/bin/env bun
import { runCli } from "../src/cli.ts";

const args = Bun.argv.slice(2);
const dataDirIndex = args.indexOf("--data-dir");
if (dataDirIndex < 0 || args[dataDirIndex + 1]?.startsWith("--") !== false) {
  throw new Error("--data-dir is required");
}
const installationIndex = args.indexOf("--installation");
if (
  installationIndex < 0 ||
  args[installationIndex + 1]?.startsWith("--") !== false
) {
  throw new Error("--installation is required");
}
const invocation = [
  "--data-dir",
  args[dataDirIndex + 1]!,
  "coding",
  "projection",
  "verify",
  "--installation",
  args[installationIndex + 1]!,
  ...(args.includes("--json") ? ["--json"] : []),
];
const result = await runCli(invocation);
if (result.stdout !== "") process.stdout.write(`${result.stdout}\n`);
if (result.stderr !== "") process.stderr.write(`${result.stderr}\n`);
process.exitCode = result.code;
