#!/usr/bin/env bun
import { runCli } from "./cli.ts";

const result = await runCli(Bun.argv.slice(2));
if (result.stdout) process.stdout.write(`${result.stdout}\n`);
if (result.stderr) process.stderr.write(`${result.stderr}\n`);
process.exitCode = result.code;
