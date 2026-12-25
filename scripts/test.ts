// `bun run test`: the whole suite on several workers, slowest files first. Arguments go to `bun test` as they are, for example the files
// to run. `bun test` alone still runs everything in one process.
import { mkdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";

/** Tests start servers, executors and Runs, so a machine is left some room; past eight, the slowest files decide the time. */
export function testWorkers(env: Record<string, string | undefined>, cpus = availableParallelism()): number {
  const raw = env.VOXLOOM_TEST_WORKERS;
  if (raw === undefined) return Math.max(2, Math.min(8, cpus - 2));
  if (!/^([1-9]|[12]\d|3[0-2])$/u.test(raw)) throw new Error("VOXLOOM_TEST_WORKERS must be an integer from 1 through 32");
  return Number(raw);
}

/** `timings` remembers how long each file took here, which is what puts the slowest first the next time. */
export function testArgs(workers: number, timings: string, args: readonly string[] = []): string[] {
  return ["test", `--parallel=${workers}`, `--timings=${timings}`, "--update-timings", ...args];
}

export function timingsFile(root: string): string {
  const path = join(root, "node_modules/.cache/voxloom/test-timings.json");
  mkdirSync(dirname(path), { recursive: true });
  return path;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const child = Bun.spawn([process.execPath, ...testArgs(testWorkers(process.env), timingsFile(root), process.argv.slice(2))], {
    cwd: root, stdin: "inherit", stdout: "inherit", stderr: "inherit",
  });
  const status = await child.exited;
  process.exitCode = child.signalCode ? status || 1 : status;
}
