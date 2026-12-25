import { chmodSync, closeSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { testArgs, testWorkers, timingsFile } from "./test.ts";

export interface VerifySpawnOptions {
  cwd: string;
  env: Record<string, string | undefined>;
  stdout: "inherit" | number;
  stderr: "inherit" | number;
}
interface VerifyChild { exited: Promise<number>; readonly signalCode?: string | null }
interface VerifyOptions {
  cwd?: string;
  /** Arguments of the unsharded test run; the default is what `bun run test` uses. */
  testCommand?: readonly string[];
  env?: Record<string, string | undefined>;
  execPath?: string;
  logParent?: string;
  spawn?: (command: readonly string[], options: VerifySpawnOptions) => VerifyChild;
  report?: (line: string) => void;
}

/** Keep the complete test stage as the gate for the existing release checks. */
export async function runVerify(options: VerifyOptions = {}): Promise<number> {
  const sourceEnv = options.env ?? process.env;
  const raw = sourceEnv.VOXLOOM_VERIFY_SHARDS;
  if (raw !== undefined && !/^[1-8]$/u.test(raw)) throw new Error("VOXLOOM_VERIFY_SHARDS must be an integer from 1 through 8");
  const timeout = sourceEnv.VOXLOOM_VERIFY_TEST_TIMEOUT_MS;
  if (timeout !== undefined && (!/^[1-9]\d{3,5}$/u.test(timeout) || Number(timeout) < 5000 || Number(timeout) > 300000)) {
    throw new Error("VOXLOOM_VERIFY_TEST_TIMEOUT_MS must be an integer from 5000 through 300000");
  }
  const timeoutArgs = timeout === undefined ? [] : ["--timeout", timeout];
  const execPath = options.execPath ?? process.execPath;
  const env = { ...sourceEnv, PATH: `${dirname(execPath)}${delimiter}${sourceEnv.PATH ?? ""}` };
  const cwd = options.cwd ?? resolve(import.meta.dir, "..");
  const spawn = options.spawn ?? ((command, settings) => Bun.spawn([...command], settings));
  const report = options.report ?? console.log;
  const inherited: VerifySpawnOptions = { cwd, env, stdout: "inherit", stderr: "inherit" };
  const run = async (args: string[]) => {
    const child = spawn([execPath, ...args], inherited);
    const status = await child.exited;
    return child.signalCode ? status || 1 : status;
  };

  if (raw === undefined) {
    const status = await run([...(options.testCommand ?? testArgs(testWorkers(sourceEnv), timingsFile(cwd))), ...timeoutArgs]);
    if (status !== 0) return status;
  } else {
    const count = Number(raw);
    const directory = mkdtempSync(join(options.logParent ?? tmpdir(), "voxloom-verify-"));
    chmodSync(directory, 0o700);
    report(`Running ${count} native test shards; private logs: ${directory}`);
    // allSettled waits for every shard even when one fails to launch or exits early.
    const results = await Promise.allSettled(Array.from({ length: count }, async (_, index) => {
      const file = join(directory, `shard-${index + 1}.log`);
      const fd = openSync(file, "wx", 0o600);
      let child: VerifyChild;
      try { child = spawn([execPath, "test", ...timeoutArgs, `--shard=${index + 1}/${count}`], { cwd, env, stdout: fd, stderr: fd }); }
      finally { closeSync(fd); }
      const status = await child.exited;
      const summary = readFileSync(file, "utf8").split(/\r?\n/u)
        .filter(line => /^\s*(?:\d+ (?:pass|fail|skip|todo)\b|Ran \d+ tests?\b)/u.test(line)).map(line => line.trim()).join("; ");
      report(`Shard ${index + 1}/${count}: exit ${status}${child.signalCode ? ` (${child.signalCode})` : ""}${summary ? `; ${summary}` : ""}; log: ${file}`);
      return child.signalCode ? status || 1 : status;
    }));
    let failed = false;
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") {
        failed = true;
        report(`Shard ${index + 1}/${count} failed: ${String(result.reason)}; log: ${join(directory, `shard-${index + 1}.log`)}`);
      } else if (result.value !== 0) failed = true;
    }
    if (failed) return 1;
  }

  for (const step of ["typecheck", "compile", "smoke:compiled", "compile:all"]) {
    const status = await run(["run", step]);
    if (status !== 0) return status;
  }
  return 0;
}

if (import.meta.main) {
  try { process.exitCode = await runVerify(); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
