import { afterEach, expect, test } from "bun:test";
import { fstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
async function fixture() {
  const path = join(import.meta.dir, "../scripts/verify.ts");
  expect(await Bun.file(path).exists()).toBe(true);
  const { runVerify } = await import("../scripts/verify.ts");
  const logParent = mkdtempSync(join(tmpdir(), "verify-runner-")); roots.push(logParent);
  const calls: string[][] = [], reports: string[] = [];
  const options = { cwd: logParent, testCommand: ["test"], execPath: "/pinned/bin/bun", logParent, env: { PATH: "/usr/bin" }, report: (line: string) => reports.push(line) };
  return { runVerify, options, calls, reports, logParent };
}

test("default verify runs the full test command then the existing release checks in order", async () => {
  const f = await fixture();
  expect(await f.runVerify({ ...f.options, spawn: (command, options) => {
    f.calls.push([...command]);
    expect(options.stdout).toBe("inherit"); expect(options.stderr).toBe("inherit");
    expect(options.env.PATH).toBe("/pinned/bin:/usr/bin");
    return { exited: Promise.resolve(0) };
  } })).toBe(0);
  expect(f.calls).toEqual([
    ["/pinned/bin/bun", "test"], ["/pinned/bin/bun", "run", "typecheck"],
    ["/pinned/bin/bun", "run", "compile"], ["/pinned/bin/bun", "run", "smoke:compiled"], ["/pinned/bin/bun", "run", "compile:all"],
  ]);
  expect(readdirSync(f.logParent)).toEqual([]);
});

test.each([undefined, "2"])("explicit test timeout reaches every test process with shards=%j", async shards => {
  const f = await fixture();
  expect(await f.runVerify({ ...f.options, env: { ...f.options.env, VOXLOOM_VERIFY_TEST_TIMEOUT_MS: "30000", ...(shards ? { VOXLOOM_VERIFY_SHARDS: shards } : {}) }, spawn: command => {
    f.calls.push([...command]); return { exited: Promise.resolve(0) };
  } })).toBe(0);
  const tests = f.calls.filter(command => command[1] === "test");
  expect(tests).toHaveLength(shards ? 2 : 1);
  for (const command of tests) expect(command.slice(1, 4)).toEqual(["test", "--timeout", "30000"]);
  expect(f.calls.filter(command => command[1] === "run").map(command => command[2])).toEqual(["typecheck", "compile", "smoke:compiled", "compile:all"]);
});

test.each(["", "0", "4999", "300001", "30s", "30000.5", "030000"])("rejects invalid test timeout %j before spawning", async value => {
  const f = await fixture(); let spawned = false;
  await expect(f.runVerify({ ...f.options, env: { VOXLOOM_VERIFY_TEST_TIMEOUT_MS: value }, spawn: () => { spawned = true; return { exited: Promise.resolve(0) }; } })).rejects.toThrow("VOXLOOM_VERIFY_TEST_TIMEOUT_MS");
  expect(spawned).toBe(false); expect(readdirSync(f.logParent)).toEqual([]);
});

test("native shards cover every index once, wait for every process and keep logs private before release checks", async () => {
  const f = await fixture(), finish: Array<(code: number) => void> = [];
  const verifying = f.runVerify({ ...f.options, env: { ...f.options.env, VOXLOOM_VERIFY_SHARDS: "3" }, spawn: (command, options) => {
    f.calls.push([...command]);
    if (command[1] !== "test") return { exited: Promise.resolve(0) };
    expect(typeof options.stdout).toBe("number");
    expect(options.stderr).toBe(options.stdout);
    expect(fstatSync(options.stdout as number).mode & 0o777).toBe(0o600);
    writeSync(options.stdout as number, " 2 pass\n 0 fail\nRan 2 tests across 1 file.\n");
    return { exited: new Promise<number>(resolve => finish.push(resolve)) };
  } });
  expect(f.calls).toEqual([
    ["/pinned/bin/bun", "test", "--shard=1/3"], ["/pinned/bin/bun", "test", "--shard=2/3"], ["/pinned/bin/bun", "test", "--shard=3/3"],
  ]);
  finish[2]!(0); finish[0]!(0); await Promise.resolve();
  expect(f.calls).toHaveLength(3);
  finish[1]!(0); expect(await verifying).toBe(0);
  expect(f.calls.slice(3).map(command => command[2])).toEqual(["typecheck", "compile", "smoke:compiled", "compile:all"]);
  const [directory] = readdirSync(f.logParent);
  expect(statSync(join(f.logParent, directory!)).mode & 0o777).toBe(0o700);
  expect(readdirSync(join(f.logParent, directory!))).toHaveLength(3);
  expect(f.reports.join("\n")).toContain("2 pass");
  expect(f.reports.join("\n")).toContain("shard-3.log");
});

test("any failed shard still waits for its peers and prevents every later check", async () => {
  const f = await fixture(), finish: Array<(code: number) => void> = [];
  const verifying = f.runVerify({ ...f.options, env: { VOXLOOM_VERIFY_SHARDS: "2" }, spawn: command => {
    f.calls.push([...command]); return { exited: new Promise<number>(resolve => finish.push(resolve)) };
  } });
  finish[0]!(7); await Promise.resolve();
  expect(f.calls).toHaveLength(2);
  finish[1]!(0); expect(await verifying).toBe(1);
  expect(f.calls).toHaveLength(2);
  expect(f.reports.join("\n")).toContain("exit 7");
});

test.each(["", "0", "-1", "9", "1.5", "2x", "01"])("rejects invalid shard count %j before spawning or creating logs", async value => {
  const f = await fixture(); let spawned = false;
  await expect(f.runVerify({ ...f.options, env: { VOXLOOM_VERIFY_SHARDS: value }, spawn: () => { spawned = true; return { exited: Promise.resolve(0) }; } })).rejects.toThrow("VOXLOOM_VERIFY_SHARDS");
  expect(spawned).toBe(false); expect(readdirSync(f.logParent)).toEqual([]);
});

test("a failed release check stops the remaining checks and preserves its exit status", async () => {
  const f = await fixture();
  expect(await f.runVerify({ ...f.options, spawn: command => {
    f.calls.push([...command]); return { exited: Promise.resolve(command[2] === "compile" ? 3 : 0) };
  } })).toBe(3);
  expect(f.calls.map(command => command.slice(1))).toEqual([["test"], ["run", "typecheck"], ["run", "compile"]]);
});

test("spawn failure cannot hide another running shard or start release checks", async () => {
  const f = await fixture(); let finish!: (code: number) => void;
  const verifying = f.runVerify({ ...f.options, env: { VOXLOOM_VERIFY_SHARDS: "2" }, spawn: command => {
    f.calls.push([...command]);
    if (command[2] === "--shard=1/2") throw new Error("fixture launch failure");
    return { exited: new Promise<number>(resolve => { finish = resolve; }) };
  } });
  expect(f.calls).toHaveLength(2); finish(0);
  expect(await verifying).toBe(1); expect(f.calls).toHaveLength(2);
  expect(f.reports.join("\n")).toContain("fixture launch failure");
});

test("a signalled child cannot permit release checks even if its status is reported as zero", async () => {
  const f = await fixture();
  expect(await f.runVerify({ ...f.options, spawn: command => {
    f.calls.push([...command]); return { exited: Promise.resolve(0), signalCode: "SIGTERM" };
  } })).not.toBe(0);
  expect(f.calls).toEqual([["/pinned/bin/bun", "test"]]);
});

test("native shards run every file in a small real project exactly once", async () => {
  const f = await fixture();
  for (const marker of ["alpha", "beta", "gamma", "delta"]) {
    writeFileSync(join(f.logParent, `${marker}.test.ts`), `import { test } from "bun:test"; test("${marker}", () => console.log("COVERAGE:${marker}"));`);
  }
  expect(await f.runVerify({ ...f.options, execPath: process.execPath, env: { PATH: process.env.PATH, VOXLOOM_VERIFY_SHARDS: "2" }, spawn: (command, options) => {
    f.calls.push([...command]);
    return command[1] === "test" ? Bun.spawn([...command], options) : { exited: Promise.resolve(0) };
  } })).toBe(0);
  const directory = readdirSync(f.logParent).find(name => name.startsWith("voxloom-verify-"))!;
  const output = readdirSync(join(f.logParent, directory)).map(file => readFileSync(join(f.logParent, directory, file), "utf8")).join("\n");
  expect([...output.matchAll(/^COVERAGE:(\w+)$/gmu)].map(match => match[1]).sort()).toEqual(["alpha", "beta", "delta", "gamma"]);
});

test("without shards the full test stage is the one `bun run test` runs", async () => {
  const f = await fixture(); const { testCommand: _seam, ...options } = f.options;
  expect(await f.runVerify({ ...options, env: { ...options.env, VOXLOOM_TEST_WORKERS: "3", VOXLOOM_VERIFY_TEST_TIMEOUT_MS: "30000" }, spawn: command => {
    f.calls.push([...command]); return { exited: Promise.resolve(command[1] === "test" ? 1 : 0) };
  } })).toBe(1);
  const timings = join(f.logParent, "node_modules/.cache/voxloom/test-timings.json");
  expect(f.calls).toEqual([["/pinned/bin/bun", "test", "--parallel=3", `--timings=${timings}`, "--update-timings", "--timeout", "30000"]]);
});

test("the number of workers leaves the machine room and can be set", async () => {
  const { testArgs, testWorkers } = await import("../scripts/test.ts");
  expect([1, 2, 4, 8, 10, 64].map(cpus => testWorkers({}, cpus))).toEqual([2, 2, 2, 6, 8, 8]);
  expect(testWorkers({ VOXLOOM_TEST_WORKERS: "1" }, 10)).toBe(1);
  for (const value of ["", "0", "33", "2.5", "-1", "04"]) expect(() => testWorkers({ VOXLOOM_TEST_WORKERS: value }, 10)).toThrow("VOXLOOM_TEST_WORKERS");
  expect(testArgs(2, "/t.json", ["--bail", "tests/a.test.ts"])).toEqual(["test", "--parallel=2", "--timings=/t.json", "--update-timings", "--bail", "tests/a.test.ts"]);
});
