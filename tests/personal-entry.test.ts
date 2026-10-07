import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const entry = resolve(root, "src/main.ts");
const cli = resolve(root, "src/cli.ts");
const executable = realpathSync(process.execPath);
let directory: string;
const fixtures = new Map<string, string>();

// Only the two entry dependencies are substituted. Their evaluation sentinels
// make static-import regressions visible without loading real account settings,
// CLI plugins or FFI in this loader test. Actual guardian conformance is separate.
beforeAll(async () => {
  const cache = resolve(root, "node_modules/.cache");
  mkdirSync(cache, { recursive: true });
  directory = mkdtempSync(resolve(cache, "personal-entry-"));
  for (const behavior of ["exit", "return", "throw", "import-throw"]) {
    const output = resolve(directory, behavior + ".js");
    const built = await Bun.build({ entrypoints: [entry], target: "bun", define: { VOXLOOM_BINARY_MODE: '"compiled"' }, plugins: [{
      name: "entry-import-sentinels",
      setup(build) {
        build.onLoad({ filter: /\/cli\.ts$/ }, args => {
          if (args.path !== cli) return;
          return { loader: "ts", contents: `
            process.stdout.write("cli-imported\\n");
            export async function runCli(args) {
              return { code: 0, stdout: JSON.stringify(args), stderr: "" };
            }
          ` };
        });
        build.onResolve({ filter: /^@aerie\/agent-core\/process-supervision$/ }, () => ({
          path: "supervision", namespace: "entry-fixture",
        }));
        build.onLoad({ filter: /.*/, namespace: "entry-fixture" }, () => ({ loader: "ts", contents: `
          ${behavior === "import-throw" ? 'throw new Error("synthetic-private-import-error");' : 'process.stdout.write("supervision-imported\\n");'}
          export async function runProcessSupervisionRole(role) {
            process.stdout.write("role:" + role + "\\n");
            ${behavior === "exit" ? "process.exit(81);" : behavior === "throw" ? 'throw new Error("synthetic-private-loader-error");' : "return false;"}
          }
        ` }));
      },
    }] });
    expect(built.success).toBe(true);
    expect(built.outputs.length).toBe(1);
    await Bun.write(output, built.outputs[0]!);
    fixtures.set(behavior, output);
  }
});
afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

function run(behavior: string, args: string[]) {
  const result = Bun.spawnSync([executable, fixtures.get(behavior)!, ...args], {
    cwd: directory, env: { PATH: "/usr/bin:/bin", LANG: "C" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5000,
  });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

describe("minimal personal process role entry", () => {
  for (const role of ["--runtime-process-bootstrap-v1", "--runtime-process-guardian-v1", "--runtime-process-invalid"]) {
    test(`${role} dispatches before ordinary CLI evaluation`, () => {
      const result = run("exit", [role]);
      expect(result.code).toBe(81);
      expect(result.stdout).toBe(`supervision-imported\nrole:${role}\n`);
      expect(result.stderr).toBe("");
    });
  }
  test("reserved role import rejection fails closed without error disclosure", () => {
    expect(run("import-throw", ["--runtime-process-bootstrap-v1"])).toEqual({ code: 78, stdout: "", stderr: "" });
  });
  for (const behavior of ["return", "throw"]) {
    test(`reserved role ${behavior} fails closed without CLI fallback or error disclosure`, () => {
      const result = run(behavior, ["--runtime-process-bootstrap-v1"]);
      expect(result.code).toBe(78);
      expect(result.stdout).toBe("supervision-imported\nrole:--runtime-process-bootstrap-v1\n");
      expect(result.stderr).toBe("");
    });
  }
  for (const args of [[], ["--help"], ["doctor", "--format", "json"], ["--runtime-other"]]) {
    test(`ordinary invocation ${JSON.stringify(args)} keeps CLI arguments without loading supervision`, () => {
      expect(run("throw", args)).toEqual({ code: 0, stdout: `cli-imported\n${JSON.stringify(args)}\n`, stderr: "" });
    });
  }
});
