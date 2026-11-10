import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  accountSandboxEnabled,
  accountWorkerCommand,
  accountWorkerEnvironment,
  prepareAccountTenant,
  type AccountTenantLayout,
} from "../src/accounts/tenant-layout.ts";
import { BUILD_INFO } from "../src/build-info.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";

const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";
const roots: string[] = [];

test('account worker carries explicit outbound proxy settings', () => {
  const { paths } = fixture();
  const proxySettings = {
    VOXLOOM_A1_HTTP_PROXY: 'http://a1-proxy.example:3128',
    VOXLOOM_DWS_HTTP_PROXY: 'http://dws-proxy.example:3128',
    VOXLOOM_GITHUB_HTTP_PROXY: 'http://github-proxy.example:3128',
    VOXLOOM_WEB_HTTP_PROXY: 'http://web-proxy.example:3128',
  };
  withEnvironment({ ...proxySettings, HTTPS_PROXY: 'http://ambient.example:1' }, () => {
    const environment = accountWorkerEnvironment(prepareAccountTenant(paths, FIRST));
    expect(environment).toMatchObject(proxySettings);
    expect(environment.HTTPS_PROXY).toBeUndefined();
  });
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-tenants-")));
  roots.push(outside);
  const platformRoot = join(outside, 'platform "quoted" root');
  mkdirSync(platformRoot, { mode: 0o700 });
  return { outside, platformRoot, paths: resolvePaths(platformRoot, {}) };
}

function withEnvironment(values: Record<string, string>, run: () => void) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, values);
    run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("prepares private canonical account roots without inheriting machine state", () => {
  const { paths, platformRoot } = fixture();
  writeFileSync(join(platformRoot, "settings.json"), '{"schemaVersion":1,"knowloomMcpUrl":"http://machine/mcp"}');
  writeFileSync(paths.credentialsFile, "machine-credentials");
  mkdirSync(paths.runtimeDataDir);
  writeFileSync(join(paths.runtimeDataDir, "models.json"), "machine-models");
  writeFileSync(paths.registryDb, "machine-agents");

  const first = prepareAccountTenant(paths, FIRST);
  const second = prepareAccountTenant(paths, SECOND);
  expect(first.accountId).toBe(FIRST);
  expect(first.platformRoot).toBe(realpathSync(platformRoot));
  expect(first.root).toBe(join(platformRoot, "users", FIRST));
  expect(first.home).toBe(join(first.root, "home"));
  expect(first.temporary).toBe(join(first.root, "tmp"));
  expect(first.paths).toEqual(resolvePaths(first.root, {}));
  expect(second.paths).toEqual(resolvePaths(second.root, {}));
  expect(first.paths.codingExecutor).toBe("runtime");
  expect(first.paths.aerieDataDir).toBe(join(first.root, "aerie"));
  for (const directory of [dirname(first.root), first.root, first.home, first.temporary, join(first.root, "projects"), second.root]) {
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(realpathSync(directory)).toBe(directory);
  }
  expect(readdirSync(first.root).sort()).toEqual(["home", "projects", "settings.json", "tmp"]);
  expect(readSettings(first.paths).knowloomMcpUrl).toBe("");
  expect(JSON.parse(readFileSync(join(first.root, "settings.json"), "utf8"))).toEqual({ schemaVersion: 1, knowloomMcpUrl: "", webAccessEnabled: true });
  expect(statSync(join(first.root, "settings.json")).mode & 0o777).toBe(0o600);
  expect(existsSync(first.paths.credentialsFile)).toBe(false);
  expect(existsSync(first.paths.registryDb)).toBe(false);
  expect(existsSync(first.paths.runtimeDataDir)).toBe(false);
  writeFileSync(first.paths.credentialsFile, "first-only");
  mkdirSync(first.paths.runtimeDataDir);
  writeFileSync(join(first.paths.runtimeDataDir, "models.json"), "first-model");
  expect(existsSync(second.paths.credentialsFile)).toBe(false);
  expect(existsSync(join(second.paths.runtimeDataDir, "models.json"))).toBe(false);
  expect(readFileSync(paths.credentialsFile, "utf8")).toBe("machine-credentials");
});

test("preserves existing settings bytes and inode instead of overwriting account choices", () => {
  const { paths } = fixture();
  const layout = prepareAccountTenant(paths, FIRST);
  const file = join(layout.root, "settings.json");
  const existing = '{ "schemaVersion": 1, "knowloomMcpUrl": "https://personal/mcp", "webAccessEnabled": true }\n';
  writeFileSync(file, existing);
  const inode = statSync(file).ino;
  prepareAccountTenant(paths, FIRST);
  expect(readFileSync(file, "utf8")).toBe(existing);
  expect(statSync(file).ino).toBe(inode);
});

test.each(["", "../escape", `${FIRST}/../${SECOND}`, `${FIRST}\n`, `${FIRST}/child`, "not-a-uuid", "/tmp/escape"])(
  "rejects invalid account ID %j without changing the filesystem",
  (accountId) => {
    const { paths, platformRoot } = fixture();
    expect(() => prepareAccountTenant(paths, accountId)).toThrow(/UUID/i);
    expect(readdirSync(platformRoot)).toEqual([]);
  },
);

test.each(["platform", "ancestor", "users", "account", "home", "tmp", "projects", "settings"])(
  "rejects a symlink at %s before provisioning or changing target data",
  (location) => {
    const { outside, paths, platformRoot } = fixture();
    const target = join(outside, "target");
    mkdirSync(target, { mode: 0o755 });
    // Keep the sentinel mode distinct from a tenant directory even under umask 077.
    chmodSync(target, 0o755);
    writeFileSync(join(target, "marker"), "unchanged");
    const account = join(platformRoot, "users", FIRST);
    let input = paths;
    let link: string;
    if (location === "platform" || location === "ancestor") {
      link = join(outside, "alias");
      symlinkSync(platformRoot, link);
      input = { ...paths, root: location === "ancestor" ? join(link, "nested") : link };
    } else {
      link = location === "users" ? join(platformRoot, "users")
        : location === "account" ? account
        : join(account, location === "settings" ? "settings.json" : location);
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(target, link);
    }
    const before = readdirSync(platformRoot, { recursive: true }).sort();
    expect(() => prepareAccountTenant(input, FIRST)).toThrow(/symlink|symbolic/i);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readdirSync(platformRoot, { recursive: true }).sort()).toEqual(before);
    expect(readdirSync(target)).toEqual(["marker"]);
    expect(readFileSync(join(target, "marker"), "utf8")).toBe("unchanged");
    expect(statSync(target).mode & 0o777).toBe(0o755);
  },
);

test("rejects noncanonical traversal before creating any directories", () => {
  const { outside, paths, platformRoot } = fixture();
  const input = { ...paths, root: `${platformRoot}/../escaped` };
  expect(() => prepareAccountTenant(input, FIRST)).toThrow(/canonical|traversal/i);
  expect(readdirSync(platformRoot)).toEqual([]);
  expect(existsSync(join(outside, "escaped"))).toBe(false);
});

test("whitelists the worker environment and ignores inherited path and secret overrides", () => {
  const { paths } = fixture();
  const secrets = Object.fromEntries([
    "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "DASHSCOPE_API_KEY", "BRAVE_API_KEY", "TAVILY_API_KEY",
    "QCA_TOKEN", "QODER_TOKEN", "SSH_AUTH_SOCK", "NODE_OPTIONS", "BUN_OPTIONS", "BUN_INSPECT",
    "VOXLOOM_DATA_DIR", "VOXLOOM_CODING_EXECUTOR", "VOXLOOM_AERIE_DATA_DIR", "VOXLOOM_AERIE_BINARY",
    "VOXLOOM_QCA_ENDPOINT", "AERIE_DATA_DIR", "AERIE_RECORDING_DIR", "VOXLOOM_RECORDING_DIR",
    "VOXLOOM_ACCOUNT_TOKEN", "VOXLOOM_PLATFORM_ROOT", "VOXLOOM_ACCOUNT_WORKER", "VOXLOOM_ACCOUNT_ID",
    "VOXLOOM_SHARED_SKILL_ROOTS", "VOXLOOM_SKILL_SOURCE_HOSTS", "VOXLOOM_WEB_ACCESS_DEFAULT",
    "VOXLOOM_KNOWLOOM_SUPERVISE_URL", "VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN", "KNOWLOOM_SUPERVISE_TOKEN",
    "HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "TMPDIR", "TMP", "TEMP",
  ].map((key) => [key, `sentinel-secret-${key}`]));
  const safe = { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", LC_ALL: "C", TZ: "UTC", SSL_CERT_FILE: "/certs/ssl.pem", NODE_EXTRA_CA_CERTS: "/certs/node.pem" };
  withEnvironment({ ...secrets, ...safe }, () => {
    const layout = prepareAccountTenant(paths, FIRST);
    expect(layout.paths).toEqual(resolvePaths(layout.root, {}));
    const environment = accountWorkerEnvironment(layout);
    expect(environment).toEqual({
      ...safe,
      HOME: layout.home,
      XDG_CONFIG_HOME: join(layout.home, ".config"),
      XDG_DATA_HOME: join(layout.home, ".local", "share"),
      XDG_CACHE_HOME: join(layout.home, ".cache"),
      TMPDIR: layout.temporary,
      TMP: layout.temporary,
      TEMP: layout.temporary,
      VOXLOOM_ACCOUNT_WORKER: "1",
      VOXLOOM_ACCOUNT_ID: FIRST,
      VOXLOOM_PLATFORM_ROOT: layout.platformRoot,
      VOXLOOM_SHARED_SKILL_ROOTS: "[]",
      VOXLOOM_SKILL_SOURCE_HOSTS: JSON.stringify(["github.com", "gitlab.com", "code.alibaba-inc.com"]),
      VOXLOOM_GIT_HOSTS: JSON.stringify(["github.com", "gitlab.com", "code.alibaba-inc.com"]),
      VOXLOOM_REPO_CACHE: JSON.stringify({ maxBytes: 20 * 1024 ** 3, maxAgeDays: 30 }),
      VOXLOOM_WEB_ACCESS_DEFAULT: "1",
    });
    expect(Object.values(environment).some((value) => value.includes("sentinel-secret"))).toBe(false);
    expect(resolvePaths(layout.root, environment)).toEqual(layout.paths);
    expect(process.env.OPENAI_API_KEY).toBe(secrets.OPENAI_API_KEY);
  });
});

test("rejects ambiguous backslash paths before creating directories", () => {
  const { paths, platformRoot } = fixture();
  expect(() => prepareAccountTenant({ ...paths, root: `${platformRoot}/back\\slash` }, FIRST)).toThrow(/canonical/i);
  expect(readdirSync(platformRoot)).toEqual([]);
});

function workerInvocation(command: string[]): string[] {
  const separator = command.indexOf("--");
  return separator === -1 ? command.slice(3) : command.slice(separator + 1);
}

function sandboxPrefix(command: string[]): string[] {
  const separator = command.indexOf("--");
  return separator === -1 ? command.slice(0, 3) : command.slice(0, separator + 1);
}

function sandboxRun(layout: AccountTenantLayout, executable: string, args: string[]) {
  const prefix = sandboxPrefix(accountWorkerCommand(layout, "console", { sandbox: true }));
  return spawnSync(prefix[0]!, [...prefix.slice(1), executable, ...args], {
    cwd: layout.home,
    env: accountWorkerEnvironment(layout),
    encoding: "utf8",
    timeout: 5_000,
    killSignal: "SIGKILL",
  });
}

const sandboxTest = process.platform === "darwin" || process.platform === "linux" ? test : test.skip;

sandboxTest("wraps both source worker kinds in a sandbox without depending on cwd", () => {
  const { paths } = fixture();
  const layout = prepareAccountTenant(paths, FIRST);
  expect(BUILD_INFO.binaryMode).toBe("source");
  for (const kind of ["console", "serve"] as const) {
    const command = accountWorkerCommand(layout, kind, { sandbox: true });
    if (process.platform === "darwin") {
      expect(command.slice(0, 2)).toEqual(["/usr/bin/sandbox-exec", "-p"]);
    } else {
      expect(command[0]).toBe("/usr/bin/bwrap");
      for (const option of ["--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--die-with-parent"]) {
        expect(command).toContain(option);
      }
      expect(command).not.toContain("--unshare-net");
      expect(command).not.toContain("--new-session");
      expect(command.some((value, index) => value === "--ro-bind" && command[index + 1] === "/" && command[index + 2] === "/")).toBe(false);
    }
    const invocation = workerInvocation(command);
    expect(invocation).toEqual([
      process.execPath, join(import.meta.dir, "../src/main.ts"),
      "--data-dir", layout.root, "account-worker", "--kind", kind,
    ]);
    const result = sandboxRun(layout, process.execPath, ["-e", "process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8'))", invocation[1]!]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(readFileSync(invocation[1]!, "utf8"));
  }
});

sandboxTest("source workers can read the smart pinyin assets but cannot write them", () => {
  const layout = prepareAccountTenant(fixture().paths, FIRST);
  const assets = ["pinyin-bigram/pinyin-bigram.bin", "pinyin-ice/pinyin.dict"]
    .map(asset => join(import.meta.dir, "../../aerie/packaging", asset));
  const result = sandboxRun(layout, process.execPath, ["-e", `
    const fs = require("node:fs");
    for (const asset of ${JSON.stringify(assets)}) {
      const fd = fs.openSync(asset, "r");
      const bytes = fs.readSync(fd, Buffer.alloc(1), 0, 1, 0);
      fs.closeSync(fd);
      if (bytes !== 1) process.exit(2);
      try { fs.closeSync(fs.openSync(asset, "a")); process.exit(3); } catch {}
    }
    process.stdout.write("read-only");
  `]);
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("read-only");
});

sandboxTest("allows own data but denies arbitrary outside coding paths and other tenants", () => {
  const { paths, outside, platformRoot } = fixture();
  const layout = prepareAccountTenant(paths, FIRST);
  const other = prepareAccountTenant(paths, SECOND);
  const chat = prepareAccountTenant(resolvePaths(join(platformRoot, "chat-sandboxes"), {}), FIRST);
  const own = join(layout.root, "own.txt");
  const ordinary = join(outside, "coding.txt");
  const protectedFiles = [
    join(platformRoot, "accounts.sqlite"), join(platformRoot, "credentials.json"),
    join(platformRoot, "session.sqlite"), join(platformRoot, "invite.sqlite"),
    join(other.root, "private.txt"), ordinary, join(chat.root, "visitor-history.txt"),
  ];
  for (const file of protectedFiles) writeFileSync(file, "protected");
  const alias = join(layout.home, "protected-link");
  symlinkSync(protectedFiles[0]!, alias);
  const prefixSibling = `${layout.root}-extra`;
  mkdirSync(prefixSibling);
  const prefixFile = join(prefixSibling, "private.txt");
  writeFileSync(prefixFile, "protected");
  const result = sandboxRun(layout, process.execPath, ["-e", `
    const fs = require('node:fs');
    const own = ${JSON.stringify(own)}, ordinary = ${JSON.stringify(ordinary)};
    fs.writeFileSync(own, 'own');
    const denied = [];
    for (const file of ${JSON.stringify([...protectedFiles, alias, prefixFile])}) {
      for (const action of [() => fs.readFileSync(file), () => fs.writeFileSync(file, 'clobbered')]) {
        try { action(); denied.push(false); } catch (error) { denied.push(['ENOENT', 'EPERM', 'EACCES', 'EROFS'].includes(error.code)); }
      }
    }
    for (const file of ${JSON.stringify([join(platformRoot, "new.txt"), join(other.root, "new.txt")])}) {
      try { fs.writeFileSync(file, 'new'); denied.push(false); } catch (error) { denied.push(['ENOENT', 'EPERM', 'EACCES', 'EROFS'].includes(error.code)); }
    }
    console.log(JSON.stringify({own: fs.readFileSync(own, 'utf8'), denied}));
  `]);
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ own: "own", denied: Array(20).fill(true) });
  for (const file of [...protectedFiles, prefixFile]) expect(readFileSync(file, "utf8")).toBe("protected");
  expect(existsSync(join(platformRoot, "new.txt"))).toBe(false);
  expect(existsSync(join(other.root, "new.txt"))).toBe(false);
});

sandboxTest("approved shared Skill directories are readable and readonly without exposing platform settings or sibling paths", () => {
  const { paths, outside, platformRoot } = fixture();
  const shared = join(outside, "approved"), sibling = join(outside, "sibling");
  mkdirSync(shared); mkdirSync(sibling);
  const source = join(shared, "SKILL.md"), denied = join(sibling, "secret.txt");
  writeFileSync(source, "approved"); writeFileSync(denied, "private");
  const roots = [{ id: "shared", label: "Shared", path: shared }];
  writeSettings(paths, { skillRoots: roots, knowloomMcpUrl: "https://private-platform.invalid" });
  const layout = prepareAccountTenant(paths, FIRST);
  const environment = accountWorkerEnvironment(layout);
  expect(JSON.parse(environment.VOXLOOM_SHARED_SKILL_ROOTS!)).toEqual(roots);
  expect(JSON.stringify(environment)).not.toContain("private-platform.invalid");
  const result = sandboxRun(layout, process.execPath, ["-e", `
    const fs = require('node:fs'), denied = [];
    const source = ${JSON.stringify(source)};
    const value = fs.readFileSync(source, 'utf8');
    for (const action of [() => fs.writeFileSync(source, 'clobbered'),
      () => fs.writeFileSync(${JSON.stringify(join(shared, "new.txt"))}, 'new'),
      () => fs.readFileSync(${JSON.stringify(denied)}),
      () => fs.readFileSync(${JSON.stringify(join(platformRoot, "settings.json"))})]) {
      try { action(); denied.push(false); } catch (error) { denied.push(['ENOENT', 'EPERM', 'EACCES', 'EROFS'].includes(error.code)); }
    }
    console.log(JSON.stringify({value, denied}));
  `]);
  expect(result.error).toBeUndefined(); expect(result.status).toBe(0); expect(result.stderr).toBe("");
  expect(JSON.parse(result.stdout)).toEqual({ value: "approved", denied: [true, true, true, true] });
  expect(readFileSync(source, "utf8")).toBe("approved");
  writeSettings(paths, { skillRoots: [] });
  const revoked = sandboxRun(layout, process.execPath, ["-e", `try { require('node:fs').readFileSync(${JSON.stringify(source)}); process.exit(1); } catch { process.exit(0); }`]);
  expect(revoked.error).toBeUndefined(); expect(revoked.status).toBe(0);
});

sandboxTest("blocks outside-process environment inspection and signaling while allowing child control", async () => {
  const { paths } = fixture();
  const layout = prepareAccountTenant(paths, FIRST);
  const sentinel = "tenant-private-parent-environment-928af";
  const target = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
    env: { PATH: "/usr/bin:/bin", TENANT_SENTINEL: sentinel },
    stdout: "ignore", stderr: "ignore", timeout: 8_000,
  });
  try {
    const args = ["eww", "-p", String(target.pid), "-o", "command="];
    const baseline = spawnSync("/bin/ps", args, { encoding: "utf8", timeout: 2_000 });
    expect(baseline.status).toBe(0);
    expect(baseline.stdout).toContain(sentinel);
    const inspected = sandboxRun(layout, "/bin/ps", args);
    expect(inspected.error).toBeUndefined();
    expect(inspected.stdout).not.toContain(sentinel);
    const signaled = sandboxRun(layout, process.execPath, ["-e", `
      const { spawn } = require('node:child_process');
      let denied = false;
      try { process.kill(${target.pid}, 0); } catch (error) { denied = ['EPERM', 'ESRCH'].includes(error.code); }
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
      const killed = child.kill('SIGTERM');
      child.on('exit', () => console.log(JSON.stringify({denied, killed})));
    `]);
    expect(signaled.error).toBeUndefined();
    expect(signaled.status).toBe(0);
    expect(JSON.parse(signaled.stdout)).toEqual({ denied: true, killed: true });
  } finally {
    target.kill();
    await target.exited;
  }
});

test("fails closed on unsupported platforms when the sandbox is requested", () => {
  const { paths } = fixture();
  const layout = prepareAccountTenant(paths, FIRST);
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    expect(() => accountWorkerCommand(layout, "console", { sandbox: true })).toThrow(/unsupported/i);
    expect(accountWorkerCommand(layout, "console", { sandbox: false })).toEqual([
      process.execPath, join(import.meta.dir, "../src/main.ts"),
      "--data-dir", layout.root, "account-worker", "--kind", "console",
    ]);
  } finally {
    Object.defineProperty(process, "platform", original);
  }
});

test("starts workers without an OS sandbox by default or when explicitly disabled", () => {
  const { paths } = fixture();
  const layout = prepareAccountTenant(paths, FIRST);
  const previous = process.env.VOXLOOM_ACCOUNT_SANDBOX;
  delete process.env.VOXLOOM_ACCOUNT_SANDBOX;
  try {
    expect(accountSandboxEnabled({})).toBe(false);
    expect(accountSandboxEnabled({ VOXLOOM_ACCOUNT_SANDBOX: " " })).toBe(false);
    expect(accountSandboxEnabled({ VOXLOOM_ACCOUNT_SANDBOX: "0" })).toBe(false);
    expect(accountSandboxEnabled({ VOXLOOM_ACCOUNT_SANDBOX: "false" })).toBe(false);
    expect(accountSandboxEnabled({ VOXLOOM_ACCOUNT_SANDBOX: "true" })).toBe(true);
    expect(() => accountSandboxEnabled({ VOXLOOM_ACCOUNT_SANDBOX: "sometimes" })).toThrow(/VOXLOOM_ACCOUNT_SANDBOX/);
    for (const kind of ["console", "serve"] as const) {
      const expected = [
        process.execPath, join(import.meta.dir, "../src/main.ts"),
        "--data-dir", layout.root, "account-worker", "--kind", kind,
      ];
      expect(accountWorkerCommand(layout, kind)).toEqual(expected);
      process.env.VOXLOOM_ACCOUNT_SANDBOX = "0";
      expect(accountWorkerCommand(layout, kind)).toEqual(expected);
      delete process.env.VOXLOOM_ACCOUNT_SANDBOX;
    }
  } finally {
    if (previous === undefined) delete process.env.VOXLOOM_ACCOUNT_SANDBOX;
    else process.env.VOXLOOM_ACCOUNT_SANDBOX = previous;
  }
});

sandboxTest("VOXLOOM_ACCOUNT_SANDBOX=1 wraps the default command in the platform sandbox", () => {
  const { paths } = fixture();
  const layout = prepareAccountTenant(paths, FIRST);
  const previous = process.env.VOXLOOM_ACCOUNT_SANDBOX;
  process.env.VOXLOOM_ACCOUNT_SANDBOX = "1";
  try {
    const command = accountWorkerCommand(layout, "console");
    if (process.platform === "darwin") expect(command.slice(0, 2)).toEqual(["/usr/bin/sandbox-exec", "-p"]);
    else expect(command[0]).toBe("/usr/bin/bwrap");
  } finally {
    if (previous === undefined) delete process.env.VOXLOOM_ACCOUNT_SANDBOX;
    else process.env.VOXLOOM_ACCOUNT_SANDBOX = previous;
  }
});

sandboxTest("rejects a tampered layout rather than broadening sandbox access", () => {
  const { paths, outside } = fixture();
  const layout = prepareAccountTenant(paths, FIRST);
  expect(() => accountWorkerCommand({ ...layout, root: outside }, "serve", { sandbox: true })).toThrow(/canonical|account root/i);
  rmSync(layout.home, { recursive: true });
  symlinkSync(outside, layout.home);
  expect(() => accountWorkerCommand(layout, "serve", { sandbox: true })).toThrow(/symlink/i);
});

sandboxTest("compiled build metadata omits the entrypoint even when the executable is Bun", () => {
  const { paths, outside } = fixture();
  const layout = prepareAccountTenant(paths, FIRST);
  const entry = join(outside, "probe.ts");
  const bundle = join(outside, "probe.mjs");
  writeFileSync(entry, `import { accountWorkerCommand } from ${JSON.stringify(join(import.meta.dir, "../src/accounts/tenant-layout.ts"))};\nconsole.log(JSON.stringify(accountWorkerCommand(${JSON.stringify(layout)}, 'serve', { sandbox: true })));\n`);
  // Stamp the same build define without requiring macOS to launch a fresh ad-hoc Mach-O on every test.
  const built = spawnSync(process.execPath, ["build", "--target=bun", '--define=VOXLOOM_BINARY_MODE="compiled"', entry, "--outfile", bundle], {
    encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL",
  });
  expect(built.error).toBeUndefined();
  expect(built.status).toBe(0);
  const result = spawnSync(process.execPath, [bundle], { encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  const command: string[] = JSON.parse(result.stdout);
  expect(command[0]).toBe(process.platform === "darwin" ? "/usr/bin/sandbox-exec" : "/usr/bin/bwrap");
  expect(workerInvocation(command)).toEqual([process.execPath, "--data-dir", layout.root, "account-worker", "--kind", "serve"]);
}, 20_000);
