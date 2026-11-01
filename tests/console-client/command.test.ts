import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildConsoleBundle, serializeConsoleBundle } from "../../scripts/lib/console-bundle.ts";

const projectRoot = resolve(import.meta.dir, "../..");
const commandPath = join(projectRoot, "scripts/build-console.ts");
const generatedRelative = "src/admin/console/generated.ts";
const clientRelative = "src/admin/console/client";
const temporaryRoots: string[] = [];

async function temporaryRoot() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "voxloom-console-command-")));
  temporaryRoots.push(root);
  return root;
}

async function fixture() {
  const root = await temporaryRoot();
  const client = join(root, clientRelative);
  await cp(join(projectRoot, clientRelative), client, { recursive: true });
  return { root, client, generated: join(root, generatedRelative) };
}

async function command() {
  // Missing implementation is a contract assertion, not a module-loader error in RED.
  expect(await Bun.file(commandPath).exists()).toBe(true);
  return import("../../scripts/build-console.ts");
}

async function copyScript(root: string, name: string) {
  const target = join(root, "scripts", name);
  await mkdir(dirname(target), { recursive: true });
  await cp(join(projectRoot, "scripts", name), target);
}

async function copyCommand(root: string) {
  await copyScript(root, "lib/console-bundle.ts");
  await cp(join(projectRoot, "src/agent-instructions.ts"), join(root, "src/agent-instructions.ts"));
  // build.ts reads the feature registry (R10); the copied script needs it next to the copied src tree.
  await mkdir(join(root, "src/config"), { recursive: true });
  await cp(join(projectRoot, "src/config/features.ts"), join(root, "src/config/features.ts"));
  await symlink(join(projectRoot, "node_modules"), join(root, "node_modules"));
  // The old binary build must run in RED even before build-console.ts exists.
  if (await Bun.file(commandPath).exists()) await copyScript(root, "build-console.ts");
}

async function snapshot(root: string): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  async function visit(path: string) {
    const absolute = join(root, path);
    const info = await lstat(absolute, { bigint: true });
    const common = { mtime: String(info.mtimeNs) };
    if (info.isSymbolicLink()) {
      result[path] = { ...common, link: await readlink(absolute) };
    } else if (info.isDirectory()) {
      result[path] = { ...common, directory: true };
      for (const child of (await readdir(absolute)).sort()) await visit(join(path, child));
    } else {
      result[path] = { ...common, bytes: (await readFile(absolute)).toString("hex") };
    }
  }
  await visit(".");
  return result;
}

function run(cwd: string, args: string[], timeout = 15_000, executable = process.execPath) {
  const result = spawnSync(executable, args, {
    cwd, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024,
  });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  return { status: result.status, stdout: result.stdout, output: result.stdout + result.stderr };
}

async function changeClient(client: string) {
  const path = join(client, "entry.ts");
  const before = await readFile(path, "utf8");
  const after = before + '\ndocument.documentElement.setAttribute("data-build-check", "changed");\n';
  expect(after).not.toBe(before);
  await writeFile(path, after);
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Console bundle commands", () => {
  test("missing check preserves every file byte, mtime and directory without creating generated", async () => {
    const { checkConsoleBundle } = await command();
    const { root, generated } = await fixture();
    const before = await snapshot(root);
    await expect(checkConsoleBundle(root)).rejects.toThrow(/generated.*missing[\s\S]*bun run console:build/i);
    expect(await snapshot(root)).toEqual(before);
    expect(await Bun.file(generated).exists()).toBe(false);
  });

  test("stale check reads bytes without executing generated content or changing the fixture", async () => {
    const { checkConsoleBundle } = await command();
    const { root, generated } = await fixture();
    const marker = join(root, "must-not-execute");
    await writeFile(generated, `await Bun.write(${JSON.stringify(marker)}, "executed");\n`);
    await utimes(generated, 946684800, 946684800);
    const before = await snapshot(root);
    await expect(checkConsoleBundle(root)).rejects.toThrow(/generated.*stale[\s\S]*bun run console:build/i);
    expect(await snapshot(root)).toEqual(before);
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  test("check compares exact serialized bytes, including trailing whitespace", async () => {
    const { checkConsoleBundle } = await command();
    const { root, generated } = await fixture();
    await writeFile(generated, serializeConsoleBundle(await buildConsoleBundle(root)) + "\n");
    const before = await snapshot(root);
    await expect(checkConsoleBundle(root)).rejects.toThrow(/generated.*stale[\s\S]*bun run console:build/i);
    expect(await snapshot(root)).toEqual(before);
  });

  test("only explicit write creates or repairs generated and successful check remains read-only", async () => {
    const { checkConsoleBundle, writeConsoleBundle } = await command();
    const { root, client, generated } = await fixture();
    const paths = Object.keys(await snapshot(root)).sort();
    await writeConsoleBundle(root);
    expect(await readFile(generated)).toEqual(Buffer.from(serializeConsoleBundle(await buildConsoleBundle(root))));
    expect(Object.keys(await snapshot(root)).sort()).toEqual([...paths, generatedRelative].sort());
    await utimes(generated, 946684800, 946684800);
    const fresh = await snapshot(root);
    await checkConsoleBundle(root);
    expect(await snapshot(root)).toEqual(fresh);
    await changeClient(client);
    const stale = await snapshot(root);
    await expect(checkConsoleBundle(root)).rejects.toThrow(/generated.*stale[\s\S]*bun run console:build/i);
    expect(await snapshot(root)).toEqual(stale);
    await writeConsoleBundle(root);
    await checkConsoleBundle(root);
    expect(await readFile(generated)).toEqual(Buffer.from(serializeConsoleBundle(await buildConsoleBundle(root))));
    expect(Object.keys(await snapshot(root)).sort()).toEqual([...paths, generatedRelative].sort());
  });

  test("failed bundle build does not touch the previous artifact or leave temporary output", async () => {
    const { writeConsoleBundle } = await command();
    const { root, client, generated } = await fixture();
    await writeFile(generated, "previous artifact");
    await writeFile(join(client, "entry.ts"), "export const value = ;");
    const before = await snapshot(root);
    await expect(writeConsoleBundle(root)).rejects.toThrow(/build failed/i);
    expect(await snapshot(root)).toEqual(before);
  });

  test("failed atomic replacement cleans its own temporary file and preserves the target", async () => {
    const { writeConsoleBundle } = await command();
    const { root, generated } = await fixture();
    await mkdir(generated);
    await writeFile(join(generated, "keep"), "existing directory");
    const paths = Object.keys(await snapshot(root)).sort();
    await expect(writeConsoleBundle(root)).rejects.toThrow();
    expect(Object.keys(await snapshot(root)).sort()).toEqual(paths);
    expect(await readFile(join(generated, "keep"), "utf8")).toBe("existing directory");
  });

  for (const args of [
    [], ["--check", "--write"], ["--write", "--check"], ["--check", "--check"],
    ["--write", "--write"], ["--unknown"], ["--write", "--unknown"], ["--root", "."],
  ]) {
    test(`CLI rejects ${JSON.stringify(args)} before writing`, async () => {
      await command();
      const { root, generated } = await fixture();
      await copyCommand(root);
      await writeFile(generated, "stale artifact");
      const before = await snapshot(root);
      const result = run(root, [join(root, "scripts/build-console.ts"), ...args]);
      expect(result.status).not.toBe(0);
      expect(result.output).toMatch(/usage.*--check.*--write/i);
      expect(await snapshot(root)).toEqual(before);
    });
  }

  test("importing the module with write-like argv neither executes CLI nor changes files", async () => {
    await command();
    const { root } = await fixture();
    await copyCommand(root);
    const importer = join(root, "importer.ts");
    await writeFile(importer, `process.argv = [process.execPath, ${JSON.stringify(join(root, "scripts/build-console.ts"))}, "--write"];
const api = await import("./scripts/build-console.ts");
console.log(JSON.stringify([typeof api.checkConsoleBundle, typeof api.writeConsoleBundle]));\n`);
    const before = await snapshot(root);
    const result = run(root, [importer]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(["function", "function"]);
    expect(await snapshot(root)).toEqual(before);
  });

  test("CLI resolves its own project from another cwd and writes only that fixture", async () => {
    const { writeConsoleBundle } = await command();
    const { root, client, generated } = await fixture();
    const caller = await fixture();
    await copyCommand(root);
    await writeConsoleBundle(root);
    await writeFile(caller.generated, "stale caller artifact");
    const callerBefore = await snapshot(caller.root);
    await utimes(generated, 946684800, 946684800);
    const before = await snapshot(root);
    const script = join(root, "scripts/build-console.ts");
    expect(run(caller.root, [script, "--check"]).status).toBe(0);
    expect(await snapshot(root)).toEqual(before);
    await changeClient(client);
    const stale = await snapshot(root);
    const checked = run(caller.root, [script, "--check"]);
    expect(checked.status).not.toBe(0);
    expect(checked.output).toMatch(/generated.*stale[\s\S]*bun run console:build/i);
    expect(await snapshot(root)).toEqual(stale);
    expect(run(caller.root, [script, "--write"]).status).toBe(0);
    expect(await readFile(generated)).toEqual(Buffer.from(serializeConsoleBundle(await buildConsoleBundle(root))));
    const written = await snapshot(root);
    expect(run(caller.root, [script, "--check"]).status).toBe(0);
    expect(await snapshot(root)).toEqual(written);
    expect(await snapshot(caller.root)).toEqual(callerBefore);
  }, 30_000);

  test("CLI check invalidates generated output when the pure builtin instruction changes", async () => {
    const { root, generated } = await fixture();
    await copyCommand(root);
    const script = join(root, "scripts/build-console.ts");
    const written = run(root, [script, "--write"]);
    expect(written.status, written.output).toBe(0);
    const before = await readFile(generated, "utf8");
    const purePath = join(root, "src/agent-instructions.ts");
    const pure = await readFile(purePath, "utf8");
    await writeFile(purePath, pure.replace("专业助手", "专业助手（更新）"));
    const stale = await snapshot(root);
    const checked = run(root, [script, "--check"]);
    expect(checked.status).not.toBe(0); expect(checked.output).toMatch(/generated.*stale/i);
    expect(await snapshot(root)).toEqual(stale);
    expect(run(root, [script, "--write"]).status).toBe(0);
    expect(await readFile(generated, "utf8")).not.toBe(before);
    expect(run(root, [script, "--check"]).status).toBe(0);
  });

  test("binary build rejects stale generated before Git provenance or Runtime inspection", async () => {
    const { root, generated } = await fixture();
    await copyCommand(root);
    await copyScript(root, "build.ts");
    await copyScript(root, "build-workbench-ime.ts");
    await copyScript(root, "build-workbench-markdown.ts");
    await copyScript(root, "binary-paths.ts");
    await writeFile(join(root, "package.json"), JSON.stringify({ version: "0.0.0", type: "module" }));
    await writeFile(generated, "stale artifact");
    const before = await snapshot(root);
    const result = run(root, [join(root, "scripts/build.ts")]);
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/generated.*stale[\s\S]*bun run console:build/i);
    expect(result.output).not.toMatch(/cannot inspect git|Runtime package|runtimeSourceForInstalledPackage/);
    expect(await snapshot(root)).toEqual(before);
  });

  test("compiled string exports survive removal of the temporary source tree", async () => {
    // macOS may stall a newly compiled executable in the system temporary
    // directory before dyld enters user code. Use an ignored workspace-local
    // fixture; the copied source is still removed before executing the binary.
    const fixtures = join(projectRoot, ".qoder");
    await mkdir(fixtures, { recursive: true });
    const root = await realpath(await mkdtemp(join(fixtures, "console-embedded-test-")));
    temporaryRoots.push(root);
    const source = join(root, "source");
    await mkdir(source);
    await cp(join(projectRoot, generatedRelative), join(source, "generated.ts"));
    const entry = join(source, "entry.ts");
    await writeFile(entry, `import { CONSOLE_HTML, CONSOLE_CSS, CONSOLE_JS } from "./generated.ts";
console.log(JSON.stringify({ html: CONSOLE_HTML, css: CONSOLE_CSS, js: CONSOLE_JS }));\n`);
    const expected = await buildConsoleBundle(projectRoot);
    const binary = join(root, "console-embedded");
    const built = run(root, ["build", "--compile", entry, "--outfile", binary], 45_000);
    expect(built.status).toBe(0);
    await rm(source, { recursive: true });
    expect((await readdir(root)).includes("source")).toBe(false);
    const executed = run(root, [], 10_000, binary);
    expect(executed.status).toBe(0);
    expect(JSON.parse(executed.stdout)).toEqual(expected);
  }, 60_000);
});
