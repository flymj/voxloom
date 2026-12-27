import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import * as tenants from "../src/accounts/tenant-layout.ts";
import { resolvePaths } from "../src/config/paths.ts";

const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const roots: string[] = [];
function supportsSandbox(): boolean {
  const executable = process.platform === "darwin" ? "/usr/bin/sandbox-exec" : process.platform === "linux" ? "/usr/bin/bwrap" : "";
  try { accessSync(executable, constants.X_OK); return executable !== ""; } catch { return false; }
}
const sandboxTest = supportsSandbox() ? test : test.skip;
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-tool-boundary-")));
  roots.push(root);
  const paths = resolvePaths(join(root, "platform"), {});
  const alice = tenants.prepareAccountTenant(paths, ALICE);
  const bob = tenants.prepareAccountTenant(paths, BOB);
  return { root, alice, bob };
}

function workerMode(run: () => void) {
  const previous = process.env.VOXLOOM_ACCOUNT_WORKER;
  try { process.env.VOXLOOM_ACCOUNT_WORKER = "1"; run(); }
  finally {
    if (previous === undefined) delete process.env.VOXLOOM_ACCOUNT_WORKER;
    else process.env.VOXLOOM_ACCOUNT_WORKER = previous;
  }
}

test("account resource authorization rejects outside, prefix-sibling and escaping symlink paths", () => {
  const { root, alice, bob } = fixture();
  const own = join(alice.root, "projects", "repo");
  mkdirSync(own, { recursive: true });
  const prefix = `${alice.root}-extra`;
  mkdirSync(prefix);
  symlinkSync(bob.root, join(own, "escape"));
  symlinkSync(own, join(alice.home, "local-link"));
  expect(typeof tenants.assertAccountResourcePath).toBe("function");
  workerMode(() => {
    expect(tenants.assertAccountResourcePath(alice.paths, own)).toBe(own);
    expect(tenants.assertAccountResourcePath(alice.paths, join(alice.home, "local-link"))).toBe(own);
    for (const path of [root, bob.root, prefix, join(own, "escape"), join(import.meta.dir, "../src")]) {
      expect(() => tenants.assertAccountResourcePath(alice.paths, path)).toThrow(/account|tenant|outside/i);
    }
    expect(() => tenants.assertAccountResourcePath(alice.paths, join(own, "missing"))).toThrow();
  });
});

test("root operator retains canonical external resource paths", () => {
  const { root, alice } = fixture();
  const previous = process.env.VOXLOOM_ACCOUNT_WORKER;
  try {
    delete process.env.VOXLOOM_ACCOUNT_WORKER;
    expect(typeof tenants.assertAccountResourcePath).toBe("function");
    expect(tenants.assertAccountResourcePath(alice.paths, root)).toBe(root);
  } finally {
    if (previous !== undefined) process.env.VOXLOOM_ACCOUNT_WORKER = previous;
  }
});

function copiedProgram(root: string) {
  const app = join(root, "shared-program");
  for (const relative of ["src/accounts/tenant-layout.ts", "src/accounts/shared-skill-roots.ts", "src/build-info.ts",
    "src/storage/sqlite-mode.ts", "src/storage/publish-exclusive.ts", "src/config/paths.ts", "src/config/account-integrations.ts", "src/config/skill-roots.ts", "src/config/git-hosts.ts", "src/config/settings.ts", "src/web/platform-web-access.ts"]) {
    const target = join(app, relative);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(import.meta.dir, "..", relative), target);
  }
  // Shared-root settings must resolve inside the independent copied program too.
  cpSync(join(import.meta.dir, "../node_modules/zod"), join(app, "node_modules/zod"), { recursive: true, dereference: true });
  mkdirSync(join(app, "node_modules/@aerie"));
  symlinkSync(realpathSync(join(import.meta.dir, "../node_modules/@aerie/agent-core")), join(app, "node_modules/@aerie/agent-core"));
  const executable = join(root, "shared-bin", "bun");
  mkdirSync(dirname(executable));
  copyFileSync(process.execPath, executable);
  chmodSync(executable, 0o755);
  const entrypoint = join(app, "src/main.ts");
  const dependency = join(app, "node_modules/example/index.js");
  mkdirSync(dirname(dependency), { recursive: true });
  writeFileSync(dependency, "module.exports = 'original-dependency';\n");
  writeFileSync(entrypoint, "console.log(require('../node_modules/example/index.js'));\n");
  writeFileSync(join(app, "package.json"), '{"name":"boundary-fixture","type":"module"}');
  writeFileSync(join(app, ".env"), "DUMMY_SHARED_SECRET=not-a-real-credential", { mode: 0o600 });
  return { app, executable, entrypoint, dependency };
}

function copiedCommand(program: ReturnType<typeof copiedProgram>, layout: tenants.AccountTenantLayout) {
  const result = spawnSync(program.executable, ["-e", `import {accountWorkerCommand} from ${JSON.stringify(join(program.app, "src/accounts/tenant-layout.ts"))}; console.log(JSON.stringify(accountWorkerCommand(${JSON.stringify(layout)}, 'console', { sandbox: true })))`], {
    cwd: layout.home, env: { PATH: `/:${dirname(program.app)}:/usr/bin:/bin`, HOME: dirname(program.app) }, encoding: "utf8", timeout: 10_000,
  });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as string[];
}

function workerInvocation(command: string[]): string[] {
  const separator = command.indexOf("--");
  return separator === -1 ? command.slice(3) : command.slice(separator + 1);
}

function replaceWorkerInvocation(command: string[], invocation: string[]): string[] {
  const separator = command.indexOf("--");
  return separator === -1 ? [...command.slice(0, 3), ...invocation] : [...command.slice(0, separator + 1), ...invocation];
}

sandboxTest("independent shared program, executable, dependencies and parents cannot be poisoned for Bob", () => {
  const { root, alice, bob } = fixture();
  const program = copiedProgram(root);
  const command = copiedCommand(program, alice);
  const bobData = join(bob.root, "private.txt");
  const credential = join(root, "dummy-host-home", ".credential");
  const hostAlias = process.platform === "darwin" ? `/System/Volumes/Data${credential}` : `/proc/self/root${credential}`;
  mkdirSync(dirname(credential));
  writeFileSync(credential, "dummy-0600-credential", { mode: 0o600 });
  expect(readFileSync(hostAlias, "utf8")).toBe("dummy-0600-credential");
  writeFileSync(bobData, "bob-private-data", { mode: 0o600 });
  symlinkSync(credential, join(alice.home, "credential-link"));
  const protectedFiles = [program.entrypoint, program.dependency, program.executable];
  const replaced = replaceWorkerInvocation(command, [program.executable, "-e", `
    const fs = require('node:fs');
    const denied = action => { try { action(); return false; } catch (e) { return ['ENOENT','EPERM','EACCES','EROFS','ETXTBSY'].includes(e.code); } };
    const reads = ${JSON.stringify([bobData, credential, hostAlias, join(alice.home, "credential-link"), join(program.app, ".env")])}.map(p => denied(() => fs.readFileSync(p)));
    const code = ${JSON.stringify([program.entrypoint, program.dependency])}.map(p => fs.readFileSync(p, 'utf8').length > 0);
    const writes = ${JSON.stringify(protectedFiles)}.map(p => denied(() => { const fd = fs.openSync(p, 'r+'); fs.closeSync(fd); }));
    const replacements = ${JSON.stringify([program.entrypoint, program.dependency, program.executable, dirname(program.entrypoint), dirname(program.dependency), program.app, dirname(program.executable)])}.map(p => denied(() => fs.renameSync(p, p + '.poisoned')));
    const own = ${JSON.stringify(join(alice.home, "own.txt"))}; fs.writeFileSync(own, 'alice');
    console.log(JSON.stringify({reads, code, writes, replacements, own: fs.readFileSync(own, 'utf8')}));
  `]);
  const result = spawnSync(replaced[0]!, replaced.slice(1), { cwd: alice.home, env: tenants.accountWorkerEnvironment(alice), encoding: "utf8", timeout: 10_000 });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ reads: Array(5).fill(true), code: [true, true], writes: Array(3).fill(true), replacements: Array(7).fill(true), own: "alice" });
  const bobCommand = copiedCommand(program, bob);
  const executed = spawnSync(bobCommand[0]!, bobCommand.slice(1), { cwd: bob.home, env: tenants.accountWorkerEnvironment(bob), encoding: "utf8", timeout: 10_000 });
  expect(executed.status, executed.stderr).toBe(0);
  expect(executed.stdout.trim()).toBe("original-dependency");
  expect(readFileSync(credential, "utf8")).toBe("dummy-0600-credential");
}, 30_000);

sandboxTest("own coding shell, git, temporary files and child processes still work", () => {
  const { alice } = fixture();
  const command = replaceWorkerInvocation(tenants.accountWorkerCommand(alice, "console", { sandbox: true }), ["/bin/sh", "-c", `
    set -eu
    mkdir -p "$HOME/.config" "$TMPDIR/build" "${alice.root}/projects/repo"
    cd "${alice.root}/projects/repo"
    git init -q
    printf 'own repository\\n' > source.txt
    git add source.txt
    git write-tree > "$TMPDIR/build/tree"
    git show :source.txt
    cp source.txt "$TMPDIR/build/output"
    test -s "$TMPDIR/build/output"
  `]);
  const result = spawnSync(command[0]!, command.slice(1), { cwd: alice.home, env: tenants.accountWorkerEnvironment(alice), encoding: "utf8", timeout: 10_000 });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("own repository");
});

sandboxTest("compiled-mode bundle starts both real account worker kinds without source reads", async () => {
  const { root, alice } = fixture();
  const entry = join(root, "compiled-probe.ts");
  const bundle = join(alice.root, "compiled-probe.js");
  writeFileSync(entry, `
    import { accountWorkerCommand } from ${JSON.stringify(join(import.meta.dir, "../src/accounts/tenant-layout.ts"))};
    if (Bun.argv[2] === '--boundary-command') {
      console.log(JSON.stringify(accountWorkerCommand(JSON.parse(Bun.argv[3]), Bun.argv[4], { sandbox: true })));
    } else { await import(${JSON.stringify(join(import.meta.dir, "../src/main.ts"))}); }
  `);
  const built = spawnSync(process.execPath, ["build", "--target=bun", '--define=VOXLOOM_BINARY_MODE="compiled"', entry, "--outdir", alice.root], {
    cwd: root, encoding: "utf8", timeout: 30_000,
  });
  expect(built.status, built.stderr).toBe(0);
  for (const kind of ["console", "serve"] as const) {
    const generated = spawnSync(process.execPath, [bundle, "--boundary-command", JSON.stringify(alice), kind], {
      cwd: alice.home, env: tenants.accountWorkerEnvironment(alice), encoding: "utf8", timeout: 10_000,
    });
    expect(generated.status, `${generated.error ?? ""} ${generated.signal ?? ""} ${generated.stderr}`).toBe(0);
    const command = JSON.parse(generated.stdout) as string[];
    const invocation = workerInvocation(command);
    expect(invocation).toEqual([process.execPath, "--data-dir", alice.root, "account-worker", "--kind", kind]);
    expect(command.join("\n")).not.toContain(join(import.meta.dir, "../src"));
    const ready = Promise.withResolvers<{ origin: string; token: string }>();
    // Exercise real bundled workers, not a fresh Mach-O whose dyld bootstrap is host-gated.
    const child = Bun.spawn({
      cmd: replaceWorkerInvocation(command, [process.execPath, bundle, ...invocation.slice(1)]), cwd: alice.root, env: tenants.accountWorkerEnvironment(alice),
      stdout: "ignore", stderr: "pipe", timeout: 15_000,
      ipc(message) {
        const value = message as { type: string; origin: string; token: string };
        if (value.type === "ready") ready.resolve(value);
      },
    });
    const diagnostic = new Response(child.stderr).text();
    try {
      const handle = await Promise.race([
        ready.promise,
        child.exited.then(async code => { throw new Error(`${kind} exited ${code}: ${await diagnostic}`); }),
      ]);
      const route = kind === "console" ? "/api/admin/v1/models" : "/api/workbench/v1/session";
      const response = await fetch(handle.origin + route, {
        headers: { authorization: `Bearer ${handle.token}` }, signal: AbortSignal.timeout(5_000),
      });
      expect(response.status, await response.text()).toBe(200);
    } finally {
      child.kill("SIGTERM");
      await child.exited;
      child.disconnect();
    }
  }
}, 60_000);
