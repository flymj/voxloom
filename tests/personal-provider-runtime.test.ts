import {installBuiltinFixture,removeBuiltinFixture} from './helpers/plugin-builtins.ts';
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { verifyDwsBinary } from "../src/accounts/personal-tools/dws-binary.ts";
import { createPersonalCredentialDirs } from "../src/accounts/personal-tools/credential-dirs.ts";
import { buildDwsLaunch, resolveProviderRunMode } from "../src/accounts/personal-tools/provider-runner.ts";
import { createDwsProviderRuntime, dwsReadiness } from "../src/accounts/personal-tools/provider-runtime.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const roots: string[] = [];
const stores: PersonalControlStore[] = [];
const runtimes: Array<{ shutdown(): Promise<void> }> = [];
function tmp(parent = tmpdir()) {
  const root = realpathSync(mkdtempSync(join(parent, "personal-provider-runtime-")));
  roots.push(root); return root;
}
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
function script(root: string, body = "#!/bin/sh\necho hi\n", mode = 0o755, name = "dws") {
  const path = join(root, name);
  writeFileSync(path, body); chmodSync(path, mode); return path;
}
afterEach(async () => {
  for (const rt of runtimes.splice(0)) await rt.shutdown();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) removeBuiltinFixture(root);
});

describe("DWS binary verification", () => {
  test("unconfigured, relative and malformed configuration", () => {
    expect(verifyDwsBinary({ env: {} })).toEqual({ ok: false, reason: "dws_binary_unconfigured" });
    const root = tmp(); const path = script(root);
    expect(verifyDwsBinary({ env: { VOXLOOM_DWS_BINARY: path } })).toEqual({ ok: false, reason: "dws_binary_unconfigured" });
    expect(verifyDwsBinary({ env: { VOXLOOM_DWS_BINARY: "dws", VOXLOOM_DWS_SHA256: sha("x") } }))
      .toEqual({ ok: false, reason: "dws_binary_invalid" });
    expect(verifyDwsBinary({ env: { VOXLOOM_DWS_BINARY: path, VOXLOOM_DWS_SHA256: "abc" } }))
      .toEqual({ ok: false, reason: "dws_binary_invalid" });
  });
  test("missing, directory, symlink, non-executable and writable files are invalid", () => {
    const root = tmp(); const body = "#!/bin/sh\necho hi\n"; const path = script(root, body);
    const expected = sha(body);
    const invalid = { ok: false as const, reason: "dws_binary_invalid" as const };
    expect(verifyDwsBinary({ path: join(root, "absent"), sha256: expected })).toEqual(invalid);
    expect(verifyDwsBinary({ path: root, sha256: expected })).toEqual(invalid);
    const link = join(root, "link"); symlinkSync(path, link);
    expect(verifyDwsBinary({ path: link, sha256: expected })).toEqual(invalid);
    expect(verifyDwsBinary({ path: script(root, body, 0o644, "noexec"), sha256: expected })).toEqual(invalid);
    expect(verifyDwsBinary({ path: script(root, body, 0o775, "gw"), sha256: expected })).toEqual(invalid);
    expect(verifyDwsBinary({ path: script(root, body, 0o757, "ow"), sha256: expected })).toEqual(invalid);
  });
  test("a group/other-writable ancestor directory is refused; a private one is accepted", () => {
    const root = tmp(); const body = "#!/bin/sh\necho hi\n"; const path = script(root, body);
    expect(verifyDwsBinary({ path, sha256: sha(body) }).ok).toBe(true);
    chmodSync(root, 0o775);
    expect(verifyDwsBinary({ path, sha256: sha(body) })).toEqual({ ok: false, reason: "dws_binary_invalid" });
    chmodSync(root, 0o757);
    expect(verifyDwsBinary({ path, sha256: sha(body) })).toEqual({ ok: false, reason: "dws_binary_invalid" });
    chmodSync(root, 0o755);
    const nested = join(root, "bin"); mkdirSync(nested, { mode: 0o755 });
    const inner = script(nested, body);
    expect(verifyDwsBinary({ path: inner, sha256: sha(body) }).ok).toBe(true);
    chmodSync(nested, 0o777);
    expect(verifyDwsBinary({ path: inner, sha256: sha(body) })).toEqual({ ok: false, reason: "dws_binary_invalid" });
  });
  test("hash mismatch and success", () => {
    const root = tmp(); const body = "#!/bin/sh\necho hi\n"; const path = script(root, body);
    expect(verifyDwsBinary({ path, sha256: sha("other") })).toEqual({ ok: false, reason: "dws_binary_mismatch" });
    expect(verifyDwsBinary({ path, sha256: sha(body).toUpperCase() })).toEqual({ ok: true, path, sha256: sha(body) });
    expect(verifyDwsBinary({ env: { VOXLOOM_DWS_BINARY: path, VOXLOOM_DWS_SHA256: sha(body) } }))
      .toEqual({ ok: true, path, sha256: sha(body) });
  });
  test("cache is keyed by file identity and invalidated when the file changes", () => {
    const root = tmp(); const body = "#!/bin/sh\necho hi\n"; const path = script(root, body);
    expect(verifyDwsBinary({ path, sha256: sha(body) }).ok).toBe(true);
    // Same size, content swapped, mtime/ctime move forward: must be re-hashed.
    const swapped = "#!/bin/sh\necho ho\n";
    writeFileSync(path, swapped);
    utimesSync(path, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    expect(verifyDwsBinary({ path, sha256: sha(body) })).toEqual({ ok: false, reason: "dws_binary_mismatch" });
    expect(verifyDwsBinary({ path, sha256: sha(swapped) }).ok).toBe(true);
  });
});

describe("credential generation directories", () => {
  test("removal cleans a non-private tree we own (late DWS writes) but still refuses a symlinked or foreign target", () => {
    const root = tmp(); const dirs = createPersonalCredentialDirs(root);
    const made = dirs.ensureGenerationDir(USER, "dws", 1);
    chmodSync(made.config, 0o755); writeFileSync(join(made.config, "token"), "tok", { mode: 0o644 });
    const loose = join(made.dir, "extra"); mkdirSync(loose, { mode: 0o000 });
    symlinkSync("/etc", join(made.home, "link"));
    expect(dirs.removeProviderDirs(USER, "dws")).toBe(true);
    expect(existsSync(join(root, "personal-auth", USER, "dws"))).toBe(false);
    expect(existsSync("/etc/passwd")).toBe(true);
    // A symlinked provider directory is never followed.
    const outside = join(root, "outside"); mkdirSync(outside);
    dirs.ensureGenerationDir(USER, "dws", 2);
    rmSync(join(root, "personal-auth", USER, "dws"), { recursive: true });
    symlinkSync(outside, join(root, "personal-auth", USER, "dws"));
    expect(() => dirs.removeProviderDirs(USER, "dws")).toThrow();
    expect(existsSync(outside)).toBe(true);
  });
  test("creates the private tree with exact modes", () => {
    const root = tmp(); const dirs = createPersonalCredentialDirs(root);
    const made = dirs.ensureGenerationDir(USER, "dws", 3);
    const base = join(root, "personal-auth", USER, "dws", "generation-3");
    expect(made).toEqual({ dir: base, config: join(base, "config"), keychain: join(base, "keychain"), home: join(base, "home"), tmp: join(base, "tmp") });
    for (const path of [join(root, "personal-auth"), join(root, "personal-auth", USER), join(root, "personal-auth", USER, "dws"), base, made.config, made.keychain, made.home, made.tmp]) {
      const stat = lstatSync(path);
      expect(stat.isDirectory() && !stat.isSymbolicLink()).toBe(true);
      expect(stat.mode & 0o777).toBe(0o700);
      expect(stat.uid).toBe(process.getuid!());
    }
    expect(dirs.ensureGenerationDir(USER, "dws", 3)).toEqual(made); // idempotent
    expect(base.includes("/users/") || base.includes("/chat-sandboxes/")).toBe(false);
  });
  test("refuses planted symlinks at every level and wrong modes", () => {
    const root = tmp(); const outside = tmp();
    const dirs = createPersonalCredentialDirs(root);
    // symlinked user dir
    mkdirSync(join(root, "personal-auth"), { mode: 0o700 });
    symlinkSync(outside, join(root, "personal-auth", USER));
    expect(() => dirs.ensureGenerationDir(USER, "dws", 1)).toThrow();
    expect(existsSync(join(outside, "dws"))).toBe(false);
    // symlinked generation dir
    mkdirSync(join(root, "personal-auth", OTHER, "dws"), { recursive: true, mode: 0o700 });
    symlinkSync(outside, join(root, "personal-auth", OTHER, "dws", "generation-2"));
    expect(() => dirs.ensureGenerationDir(OTHER, "dws", 2)).toThrow();
    // symlinked leaf
    const made = dirs.ensureGenerationDir(OTHER, "dws", 5);
    rmSync(made.config, { recursive: true }); symlinkSync(outside, made.config);
    expect(() => dirs.ensureGenerationDir(OTHER, "dws", 5)).toThrow();
    // loose mode
    const loose = dirs.ensureGenerationDir(OTHER, "dws", 6); chmodSync(loose.home, 0o755);
    expect(() => dirs.ensureGenerationDir(OTHER, "dws", 6)).toThrow();
  });
  test("refuses a symlinked or loose credential root", () => {
    const root = tmp(); const outside = tmp();
    symlinkSync(outside, join(root, "personal-auth"));
    expect(() => createPersonalCredentialDirs(root).ensureGenerationDir(USER, "dws", 1)).toThrow();
    const root2 = tmp(); mkdirSync(join(root2, "personal-auth"), { mode: 0o755 }); chmodSync(join(root2, "personal-auth"), 0o755);
    expect(() => createPersonalCredentialDirs(root2).ensureGenerationDir(USER, "dws", 1)).toThrow();
    expect(() => createPersonalCredentialDirs(join(root, "users")).ensureGenerationDir(USER, "dws", 1)).toThrow();
  });
  test("refuses bad ids, providers and generations", () => {
    const dirs = createPersonalCredentialDirs(tmp());
    for (const bad of ["", "../x", "not-a-uuid", `${USER}/..`, USER.toUpperCase().replace(/-/g, "_")]) {
      expect(() => dirs.ensureGenerationDir(bad, "dws", 1)).toThrow();
      expect(() => dirs.removeGenerationDir(bad, "dws", 1)).toThrow();
      expect(() => dirs.removeProviderDirs(bad, "dws")).toThrow();
    }
    for (const bad of [0, -1, 1.5, Number.NaN, 2 ** 60, "1" as unknown as number]) {
      expect(() => dirs.ensureGenerationDir(USER, "dws", bad)).toThrow();
      expect(() => dirs.removeGenerationDir(USER, "dws", bad)).toThrow();
    }
    expect(() => dirs.ensureGenerationDir(USER, "../unknown" as "dws", 1)).toThrow();
  });
  test("remove deletes only inside the root and never follows symlinks", () => {
    const root = tmp(); const outside = tmp(); writeFileSync(join(outside, "keep"), "x");
    const dirs = createPersonalCredentialDirs(root);
    const one = dirs.ensureGenerationDir(USER, "dws", 1); const two = dirs.ensureGenerationDir(USER, "dws", 2);
    writeFileSync(join(one.config, "token"), "t");
    expect(dirs.removeGenerationDir(USER, "dws", 1)).toBe(true);
    expect(existsSync(one.dir)).toBe(false); expect(existsSync(two.dir)).toBe(true);
    expect(dirs.removeGenerationDir(USER, "dws", 1)).toBe(false);
    // symlink inside the tree is unlinked, not followed
    symlinkSync(outside, join(two.config, "escape"));
    expect(dirs.removeProviderDirs(USER, "dws")).toBe(true);
    expect(existsSync(two.dir)).toBe(false); expect(readFileSync(join(outside, "keep"), "utf8")).toBe("x");
    // symlinked provider / generation dir is refused
    const again = dirs.ensureGenerationDir(USER, "dws", 4);
    rmSync(again.dir, { recursive: true }); symlinkSync(outside, again.dir);
    expect(() => dirs.removeGenerationDir(USER, "dws", 4)).toThrow();
    rmSync(join(root, "personal-auth", USER, "dws"), { recursive: true, force: true });
    symlinkSync(outside, join(root, "personal-auth", USER, "dws"));
    expect(() => dirs.removeProviderDirs(USER, "dws")).toThrow();
    expect(readFileSync(join(outside, "keep"), "utf8")).toBe("x");
  });
});

describe("provider run mode", () => {
  test("default unsandboxed on both platforms", () => {
    for (const platform of ["linux", "darwin"] as const) {
      expect(resolveProviderRunMode({}, platform)).toBe("unsandboxed");
      expect(resolveProviderRunMode({ VOXLOOM_PERSONAL_PROVIDER_SANDBOX: "" }, platform)).toBe("unsandboxed");
    }
  });
  test("required: sandboxed on darwin, not ready on linux and elsewhere", () => {
    const env = { VOXLOOM_PERSONAL_PROVIDER_SANDBOX: "required" };
    expect(resolveProviderRunMode(env, "darwin")).toBe("sandboxed");
    expect(resolveProviderRunMode(env, "linux")).toEqual({ notReady: "dws_sandbox_unavailable" });
    expect(resolveProviderRunMode(env, "win32")).toEqual({ notReady: "dws_sandbox_unavailable" });
  });
  test("any other value is invalid, never a silent downgrade", () => {
    for (const value of ["optional", "off", "REQUIRED", "1", "true", " required"]) {
      for (const platform of ["linux", "darwin"] as const)
        expect(resolveProviderRunMode({ VOXLOOM_PERSONAL_PROVIDER_SANDBOX: value }, platform)).toEqual({ notReady: "dws_sandbox_setting_invalid" });
    }
  });
});

describe("buildDwsLaunch", () => {
  function setup(parent?: string) {
    const root = tmp(parent); const path = script(root);
    const made = createPersonalCredentialDirs(root).ensureGenerationDir(USER, "dws", 1);
    return { root, path, made, binary: { ok: true as const, path, sha256: sha("#!/bin/sh\necho hi\n") } };
  }
  test("unsandboxed launch has the exact replaced environment, cwd and argv", () => {
    const { binary, made } = setup();
    process.env.VOXLOOM_CANARY_SECRET = "leak"; process.env.DWS_CLIENT_SECRET = "leak";
    const ambientProxy = process.env.VOXLOOM_DWS_HTTP_PROXY;
    delete process.env.VOXLOOM_DWS_HTTP_PROXY;
    try {
      const deadline = Date.now() + 5_000;
      const launch = buildDwsLaunch({ mode: "unsandboxed", binary, dir: made.dir, argv: ["auth", "login", "--device"], deadline });
      expect(launch.deadlineAt).toBe(deadline);
      expect(launch.prepared.command).toEqual([binary.path, "auth", "login", "--device"]);
      expect(launch.prepared.cwd).toBe(made.home);
      expect(launch.prepared.environment).toEqual({
        PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", HOME: made.home, TMPDIR: made.tmp,
        DWS_CONFIG_DIR: made.config, DWS_KEYCHAIN_DIR: made.keychain, DWS_DISABLE_KEYCHAIN: "1",
      });
      expect(JSON.stringify(launch)).not.toContain("leak");
    } finally {
      delete process.env.VOXLOOM_CANARY_SECRET; delete process.env.DWS_CLIENT_SECRET;
      if (ambientProxy !== undefined) process.env.VOXLOOM_DWS_HTTP_PROXY = ambientProxy;
    }
  });
  test("the operator DWS proxy is mapped into both launch modes and never taken from ambient env", () => {
    const { binary, made } = setup();
    const proxy = "http://ptg-green-proxy.eng.t-head.cn:3128";
    const env = { VOXLOOM_DWS_HTTP_PROXY: proxy, HTTPS_PROXY: "http://ambient.example:1" };
    const unsandboxed = buildDwsLaunch({ mode: "unsandboxed", binary, dir: made.dir, argv: [], deadline: Date.now() + 5_000, env });
    expect(unsandboxed.prepared.environment.HTTPS_PROXY).toBe(proxy);
    expect(unsandboxed.prepared.environment.HTTP_PROXY).toBe(proxy);
    expect(unsandboxed.prepared.environment.NO_PROXY).toBe("localhost,127.0.0.1,::1");
    const fixture = setup(realpathSync(join(import.meta.dir, "fixtures")));
    const invocations = join(fixture.root, "invocations"); mkdirSync(invocations, { mode: 0o700 });
    const sandboxed = buildDwsLaunch({ mode: "sandboxed", binary: fixture.binary, dir: fixture.made.dir, argv: [], deadline: Date.now() + 5_000, platform: "darwin", temporaryRoot: invocations, env });
    expect(sandboxed.prepared.environment.HTTPS_PROXY).toBe(proxy);
    const bare = buildDwsLaunch({ mode: "unsandboxed", binary, dir: made.dir, argv: [], deadline: Date.now() + 5_000, env: {} });
    expect(bare.prepared.environment.HTTPS_PROXY).toBeUndefined();
    expect(() => buildDwsLaunch({ mode: "unsandboxed", binary, dir: made.dir, argv: [], deadline: Date.now() + 5_000, env: { VOXLOOM_DWS_HTTP_PROXY: "http://user:pw@proxy.example:1" } })).toThrow("plugin_proxy_invalid");
  });
  test("rejects directories outside the layout, bad argv and past deadlines", () => {
    const { binary, made, root } = setup();
    const base = { mode: "unsandboxed" as const, binary, dir: made.dir, argv: [] as string[], deadline: Date.now() + 5_000 };
    expect(() => buildDwsLaunch({ ...base, dir: root })).toThrow();
    expect(() => buildDwsLaunch({ ...base, dir: made.dir + "/../generation-1" })).toThrow();
    expect(() => buildDwsLaunch({ ...base, argv: ["a\0b"] })).toThrow();
    expect(() => buildDwsLaunch({ ...base, deadline: Number.NaN })).toThrow();
  });
  test("sandboxed on a non-darwin platform fails closed instead of downgrading", () => {
    const { binary, made, root } = setup();
    expect(() => buildDwsLaunch({ mode: "sandboxed", binary, dir: made.dir, argv: [], deadline: Date.now() + 5_000, platform: "linux", temporaryRoot: root })).toThrow();
  });
  test("sandboxed plan construction is delegated to the Seatbelt builder (platform injected)", () => {
    // preparePersonalIsolation accepts an injected platform and is pure path/FS work, so the
    // darwin plan can be built on this host without sandbox-exec ever running.
    // The builder rejects OS-private temp categories as executable inventories.
    // Keep the synthetic code beneath the reviewed fixture directory instead.
    const { binary, made, root } = setup(realpathSync(join(import.meta.dir, "fixtures")));
    const invocations = join(root, "invocations"); mkdirSync(invocations, { mode: 0o700 });
    const launch = buildDwsLaunch({ mode: "sandboxed", binary, dir: made.dir, argv: ["x"], deadline: Date.now() + 5_000, platform: "darwin", temporaryRoot: invocations });
    expect(launch.prepared.command.slice(0, 2)).toEqual(["/usr/bin/sandbox-exec", "-p"]);
    expect(launch.prepared.command.slice(-2)).toEqual([binary.path, "x"]);
    expect(launch.prepared.environment.DWS_CONFIG_DIR).toBe(made.config);
    expect(launch.prepared.environment.DWS_DISABLE_KEYCHAIN).toBe("1");
    expect(launch.invocationDir).toBeString();
  });
});

describe("DWS readiness and assertReady", () => {
  function configured() {
    const root = tmp(); const body = "#!/bin/sh\necho hi\n"; const path = script(root, body);
    return { root, path, env: { VOXLOOM_DWS_BINARY: path, VOXLOOM_DWS_SHA256: sha(body) } as Record<string, string | undefined> };
  }
  function runtime(root: string, env: Record<string, string | undefined>, platform = process.platform) {
    const store = PersonalControlStore.open(root, { isUserEnabled: () => true }); stores.push(store);
    const rt = createDwsProviderRuntime({ platformRoot: root, store, env, platform }); runtimes.push(rt); return rt;
  }
  test("ready by default and reports the run mode", () => {
    const { root, env } = configured();
    expect(dwsReadiness({ platformRoot: root, env, platform: "linux" })).toEqual({ ready: true, runMode: "unsandboxed", reason: null });
    expect(() => runtime(root, env).assertReady()).not.toThrow();
  });
  test("each failure reason", () => {
    const { root, path, env } = configured();
    const reason = (e: Record<string, string | undefined>, platform = "linux", platformRoot = root) => dwsReadiness({ platformRoot, env: e, platform });
    expect(reason({})).toEqual({ ready: false, runMode: "unsandboxed", reason: "dws_binary_unconfigured" });
    expect(reason({ ...env, VOXLOOM_DWS_SHA256: sha("zzz") })).toMatchObject({ ready: false, reason: "dws_binary_mismatch" });
    expect(reason({ ...env, VOXLOOM_DWS_BINARY: "rel" })).toMatchObject({ ready: false, reason: "dws_binary_invalid" });
    expect(reason({ ...env, VOXLOOM_PERSONAL_PROVIDER_SANDBOX: "required" })).toEqual({ ready: false, runMode: "sandboxed", reason: "dws_sandbox_unavailable" });
    expect(reason({ ...env, VOXLOOM_PERSONAL_PROVIDER_SANDBOX: "bogus" })).toMatchObject({ ready: false, reason: "dws_sandbox_setting_invalid" });
    const bad = tmp(); symlinkSync(tmp(), join(bad, "personal-auth"));
    expect(reason(env, "linux", bad)).toMatchObject({ ready: false, reason: "dws_credential_root_invalid" });
    expect(reason(env, "linux", join(root, "missing-root"))).toMatchObject({ ready: false, reason: "dws_credential_root_invalid" });
    expect(path).toBeString();
  });
  test("assertReady throws synchronously with the reason code for each failure", () => {
    const { root, env } = configured();
    expect(() => runtime(root, {}).assertReady()).toThrow("dws_binary_unconfigured");
    expect(() => runtime(root, { ...env, VOXLOOM_DWS_SHA256: sha("zzz") }).assertReady()).toThrow("dws_binary_mismatch");
    expect(() => runtime(root, { ...env, VOXLOOM_PERSONAL_PROVIDER_SANDBOX: "required" }, "linux").assertReady()).toThrow("dws_sandbox_unavailable");
    const r = runtime(root, env); rmSync(join(root, "dws"));
    expect(() => r.assertReady()).toThrow("dws_binary_invalid");
  });
  test("a changed binary flips readiness on the next call", () => {
    const { root, path, env } = configured();
    const r = runtime(root, env); r.assertReady();
    writeFileSync(path, "#!/bin/sh\necho evil\n");
    utimesSync(path, new Date(Date.now() + 9_000), new Date(Date.now() + 9_000));
    expect(() => r.assertReady()).toThrow("dws_binary_mismatch");
  });
});

describe("fake DWS binary through the production PersonalProcessHost", () => {
  test("runs unsandboxed with only the replaced environment", async () => {
    const root = tmp();
    const body = "#!/bin/sh\nenv | sort\necho \"cwd=$(pwd)\"\necho \"args=$*\"\necho err >&2\n";
    const path = script(root, body);
    const env = { VOXLOOM_DWS_BINARY: path, VOXLOOM_DWS_SHA256: sha(body) };
    const store = PersonalControlStore.open(root, { isUserEnabled: () => true }); stores.push(store);
    const rt = createDwsProviderRuntime({ platformRoot: root, store, env, platform: "linux" }); runtimes.push(rt);
    installBuiltinFixture(store,USER,"dws");
    const claim = store.claimProvider(USER, "dws", "auth");
    const { generation } = store.beginCandidate(claim, "fake-dws-run");
    const intent = store.armCandidate(claim, "fake-dws-run", generation);
    const dir = rt.dirs.ensureGenerationDir(USER, "dws", generation);
    process.env.VOXLOOM_CANARY_SECRET = "leak";
    const chunks: string[] = [];
    try {
      const binary = rt.verifyBinary();
      if (!binary.ok) throw new Error("fixture binary must verify");
      const launch = buildDwsLaunch({ mode: "unsandboxed", binary, dir: dir.dir, argv: ["auth", "login"], deadline: Date.now() + 15_000 });
      const outcome = await rt.host.run({ intent, runId: "fake-dws-run", prepared: launch.prepared, deadlineAt: launch.deadlineAt,
        signal: new AbortController().signal, onOutput: (_stream, chunk) => { chunks.push(chunk); } });
      expect(outcome).toMatchObject({ processStatus: "completed", returncode: 0, cleanup: "confirmed", publicError: null });
      const lines = outcome.stdout.trim().split("\n");
      const vars = Object.fromEntries(lines.filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
      expect(vars.DWS_CONFIG_DIR).toBe(dir.config);
      expect(vars.DWS_KEYCHAIN_DIR).toBe(dir.keychain);
      expect(vars.DWS_DISABLE_KEYCHAIN).toBe("1");
      expect(vars.HOME).toBe(dir.home);
      expect(vars.TMPDIR).toBe(dir.tmp);
      expect(vars.PATH).toBe("/usr/bin:/bin");
      expect(vars.VOXLOOM_CANARY_SECRET).toBeUndefined();
      expect(Object.keys(vars).filter((k) => !["PATH", "LANG", "HOME", "TMPDIR", "DWS_CONFIG_DIR", "DWS_KEYCHAIN_DIR", "DWS_DISABLE_KEYCHAIN", "PWD", "SHLVL", "_", "OLDPWD"].includes(k))).toEqual([]);
      expect(outcome.stdout).toContain(`cwd=${dir.home}`);
      expect(outcome.stdout).toContain("args=auth login");
      expect(outcome.stderr).toContain("err");
      expect(chunks.join("")).toContain("args=auth login");
      store.cancelCandidate(claim, "fake-dws-run", generation); store.releaseClaim(claim);
    } finally { delete process.env.VOXLOOM_CANARY_SECRET; }
  });
  test("host refuses to run when not ready", async () => {
    const root = tmp();
    const store = PersonalControlStore.open(root, { isUserEnabled: () => true }); stores.push(store);
    const rt = createDwsProviderRuntime({ platformRoot: root, store, env: {}, platform: "linux" }); runtimes.push(rt);
    installBuiltinFixture(store,USER,"dws");
    const claim = store.claimProvider(USER, "dws", "auth");
    const { generation } = store.beginCandidate(claim, "not-ready-run");
    const intent = store.armCandidate(claim, "not-ready-run", generation);
    await expect(rt.host.run({ intent, runId: "not-ready-run", deadlineAt: Date.now() + 5_000, signal: new AbortController().signal,
      prepared: { command: ["/bin/true"], cwd: root, environment: {} } })).rejects.toMatchObject({ code: "NOT_READY" });
  });
});
