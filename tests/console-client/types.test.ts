import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const projectRoot = resolve(import.meta.dir, "../..");
const temporaryRoots: string[] = [];
const browserSource = `const title: string = document.title;
const nodes: Iterable<Node> = document.querySelectorAll("main");
export { title, nodes };\n`;
const serverSource = "export const version: string = Bun.version;\nexport const args: string[] = process.argv;\n";

async function put(root: string, path: string, source: string) {
  const absolute = join(root, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, source);
}

async function fixture() {
  expect(await Bun.file(join(projectRoot, "tsconfig.console.json")).exists()).toBe(true);
  const root = await realpath(await mkdtemp(join(tmpdir(), "voxloom-console-types-")));
  temporaryRoots.push(root);
  for (const file of ["tsconfig.json", "tsconfig.console.json", "tsconfig.workbench-ime.json", "tsconfig.workbench-markdown.json", "package.json"]) {
    await cp(join(projectRoot, file), join(root, file));
  }
  await symlink(join(projectRoot, "node_modules"), join(root, "node_modules"));
  await put(root, "src/admin/console/client/entry.ts", browserSource);
  await put(root, "src/server.ts", serverSource);
  // The Workbench IME client is the third (browser) type domain.
  await put(root, "src/channels/workbench/ime/client/entry.ts", browserSource);
  await put(root, "src/channels/workbench/markdown/client/entry.ts", browserSource);
  // Build tests live in the Bun/server domain; never import browser TS into them.
  await put(root, "tests/console-client/spine.test.ts", 'import { expect, test } from "bun:test";\ntest("Bun environment", () => expect(Bun.version).toBeString());\n');
  return root;
}

function run(root: string, args: string[]) {
  const result = spawnSync(process.execPath, args, {
    cwd: root, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL",
  });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  return { status: result.status, output: result.stdout + result.stderr };
}

function tsc(root: string, config: string) {
  return run(root, [join(projectRoot, "node_modules/typescript/bin/tsc"), "--noEmit", "-p", join(root, config)]);
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Console and server type boundaries", () => {
  test("package scripts expose explicit generation, all four type domains and the unchanged verify order", async () => {
    const { scripts } = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"));
    expect(scripts["console:build"]).toBe("bun scripts/build-console.ts --write");
    expect(scripts["console:check"]).toBe("bun scripts/build-console.ts --check");
    expect(scripts["typecheck:server"]).toBe("tsc --noEmit");
    expect(scripts["typecheck:console"]).toBe("tsc --noEmit -p tsconfig.console.json");
    expect(scripts["typecheck:workbench-ime"]).toBe("tsc --noEmit -p tsconfig.workbench-ime.json");
    expect(scripts["typecheck:workbench-markdown"]).toBe("tsc --noEmit -p tsconfig.workbench-markdown.json");
    expect(scripts.typecheck).toBe("bun run typecheck:server && bun run typecheck:console && bun run typecheck:workbench-ime && bun run typecheck:workbench-markdown");
    expect(scripts.verify).toBe("bun test && bun run typecheck && bun run compile && bun run smoke:compiled && bun run compile:all");
    expect(scripts["compile:all"]).toBe("VOXLOOM_FEATURES=all bun scripts/build.ts");
  });

  test("browser tsc accepts DOM and DOM.Iterable with the actual inherited config", async () => {
    const root = await fixture();
    expect(tsc(root, "tsconfig.console.json")).toEqual({ status: 0, output: "" });
  }, 30_000);

  for (const [value, expression] of [["Bun", "Bun.version"], ["process", "process.argv"]]) {
    test(`browser tsc rejects server runtime value ${value}`, async () => {
      const root = await fixture();
      await put(root, "src/admin/console/client/entry.ts", `${browserSource}\nexport const leaked = ${expression};\n`);
      const result = tsc(root, "tsconfig.console.json");
      expect(result.status).not.toBe(0);
      expect(result.output).toContain(`Cannot find name '${value}'`);
    }, 30_000);
  }

  test("server tsc accepts Bun and process, excludes browser source but keeps build tests", async () => {
    const root = await fixture();
    expect(tsc(root, "tsconfig.json")).toEqual({ status: 0, output: "" });
    await put(root, "tests/console-client/spine.test.ts", "export const forbidden = document.title;\n");
    const result = tsc(root, "tsconfig.json");
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("tests/console-client/spine.test.ts");
    expect(result.output).toContain("Cannot find name 'document'");
  }, 60_000);

  test("server tsc rejects DOM values rather than inheriting browser libs", async () => {
    const root = await fixture();
    await put(root, "src/server.ts", `${serverSource}\nexport const forbidden = document.title;\n`);
    const result = tsc(root, "tsconfig.json");
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("src/server.ts");
    expect(result.output).toContain("Cannot find name 'document'");
  }, 30_000);

  test("default typecheck really executes all four domains and stops on a server failure", async () => {
    const root = await fixture();
    const valid = run(root, ["run", "typecheck"]);
    expect(valid.status).toBe(0);
    expect(valid.output).toContain("$ tsc --noEmit");
    expect(valid.output).toContain("$ tsc --noEmit -p tsconfig.console.json");
    expect(valid.output).toContain("$ tsc --noEmit -p tsconfig.workbench-ime.json");
    expect(valid.output).toContain("$ tsc --noEmit -p tsconfig.workbench-markdown.json");
    await put(root, "src/admin/console/client/entry.ts", `${browserSource}\nexport const forbidden = process.argv;\n`);
    const invalidClient = run(root, ["run", "typecheck"]);
    expect(invalidClient.status).not.toBe(0);
    expect(invalidClient.output).toContain("src/admin/console/client/entry.ts");
    expect(invalidClient.output).toContain("Cannot find name 'process'");
    await put(root, "src/server.ts", `${serverSource}\nexport const forbidden = document.title;\n`);
    const invalidServer = run(root, ["run", "typecheck"]);
    expect(invalidServer.status).not.toBe(0);
    expect(invalidServer.output).toContain("Cannot find name 'document'");
    expect(invalidServer.output).not.toContain("$ tsc --noEmit -p tsconfig.console.json");
    expect(invalidServer.output).not.toContain("Cannot find name 'process'");
  }, 60_000);
});
