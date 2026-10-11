import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as isolation from "../src/accounts/personal-tools/isolation.ts";
import type { PersonalIsolationInput, PreparedPersonalIsolation } from "../src/accounts/personal-tools/isolation.ts";

const roots: string[] = [];
const groups = new Set<number>();
const fixtures = realpathSync(join(import.meta.dir, "fixtures"));
const executable = realpathSync(process.execPath); // Existing Bun: never copy/create a Mach-O.
const ACCOUNT = "11111111-1111-4111-8111-111111111111";
// Optional Bun FFI SDK discovery denial; at most the parent and two native-spawn
// positive controls emit it. Never grant machine configuration to silence it.
const FFI_STDERR = /^(?:xcode-select: error: unable to read data link at '\/var\/select\/developer_dir', expected symbolic link \(Operation not permitted\)\n){0,3}$/;

function directory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}
function fixture() {
  const root = realpathSync(mkdtempSync(join(fixtures, ".personal-isolation-")));
  roots.push(root);
  const temporaryRoot = directory(join(root, "temporary"));
  const authRoot = directory(join(root, "personal-auth", ACCOUNT, "dws", "generation-1"));
  const code = directory(join(root, "code"));
  const script = join(code, "canary.ts");
  writeFileSync(script, CANARY, { mode: 0o600 });
  const authCanary = join(authRoot, "credentials.json");
  const foreign = join(directory(join(root, "users", "someone-else")), "secret");
  const control = join(directory(join(root, "control")), "console-token");
  const machineAuth = join(directory(join(root, "machine-auth")), "ncs-token");
  const certificate = join(root, "certificate.pem");
  for (const path of [authCanary, foreign, control, machineAuth, certificate]) {
    writeFileSync(path, "synthetic-canary-not-a-real-secret", { mode: 0o600 });
  }
  const input = { kind: "runtime", platform: "darwin", executable, argv: [script], temporaryRoot, codeReadPaths: [code] } satisfies PersonalIsolationInput;
  return { root, temporaryRoot, authRoot, code, script, authCanary, foreign, control, machineAuth, certificate, input };
}

function killGroup(pid: number) {
  try { process.kill(-pid, "SIGKILL"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}
// Only this test parent owns cleanup. No shell, extra fds, unbounded streams, or orphaned children.
async function run(prepared: PreparedPersonalIsolation, expectedStderr: RegExp = /^$/) {
  const child = spawn(prepared.command[0]!, prepared.command.slice(1), {
    cwd: prepared.cwd, env: prepared.environment, detached: true, stdio: ["ignore", "pipe", "pipe"],
  });
  if (child.pid) groups.add(child.pid);
  let stdout = "", stderr = "", overflow = false, timedOut = false;
  const timer = setTimeout(() => { timedOut = true; if (child.pid) killGroup(child.pid); }, 4_000);
  for (const [stream, append] of [
    [child.stdout, (text: string) => { stdout += text; }],
    [child.stderr, (text: string) => { stderr += text; }],
  ] as const) stream.on("data", (chunk: Buffer) => {
    if (stdout.length + stderr.length + chunk.length > 65_536) {
      overflow = true;
      if (child.pid) killGroup(child.pid);
    } else append(chunk.toString());
  });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => { if (child.pid) killGroup(child.pid); });
      child.once("close", resolve);
    });
    expect(stderr).toMatch(expectedStderr);
    expect({ code, signal: child.signalCode, timedOut, overflow }).toEqual({ code: 0, signal: null, timedOut: false, overflow: false });
    return JSON.parse(stdout);
  } finally {
    clearTimeout(timer);
    if (child.pid) { killGroup(child.pid); groups.delete(child.pid); }
  }
}

afterEach(() => {
  for (const pid of groups) killGroup(pid);
  groups.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("personal isolation: deterministic construction", () => {
  test("constructs a fresh private invocation with an exact replacement environment", () => {
    const f = fixture();
    const first = isolation.preparePersonalIsolation(f.input);
    const second = isolation.preparePersonalIsolation(f.input);
    expect(first.command.slice(0, 3)).toEqual(["/usr/bin/sandbox-exec", "-p", expect.any(String)]);
    expect(first.command.slice(3)).toEqual(["--", executable, f.script]);
    expect(first.cwd).not.toBe(second.cwd);
    expect(first.cwd.startsWith(f.temporaryRoot + "/")).toBe(true);
    expect(readdirSync(first.cwd)).toEqual([]);
    const home = first.environment.HOME!;
    expect(first.environment).toEqual({
      PATH: "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: join(home, ".config"),
      XDG_CACHE_HOME: join(home, ".cache"), XDG_DATA_HOME: join(home, ".local/share"),
      XDG_STATE_HOME: join(home, ".local/state"), XDG_RUNTIME_DIR: join(home, ".run"),
      TMPDIR: join(dirname(home), "tmp"), LANG: "en_US.UTF-8",
    });
    for (const path of [first.cwd, home, first.environment.TMPDIR!, ...Object.entries(first.environment).filter(([key]) => key.startsWith("XDG_")).map(([, path]) => path)]) {
      expect(lstatSync(path).mode & 0o777).toBe(0o700);
    }
    expect(first.command.join(" ")).not.toContain("synthetic-canary-not-a-real-secret");
  });

  test("prepares a distinct invocation despite sibling cache files and symlinks without granting sibling access", () => {
    const f = fixture();
    const first = isolation.preparePersonalIsolation(f.input);
    const cache = join(first.cwd, "ordinary-cache");
    const alias = join(first.cwd, "cache-link");
    writeFileSync(cache, "synthetic-sibling-cache", { mode: 0o644 });
    symlinkSync(f.authCanary, alias);

    const second = isolation.preparePersonalIsolation(f.input);
    expect(dirname(second.cwd)).not.toBe(dirname(first.cwd));
    expect(dirname(dirname(second.cwd))).toBe(f.temporaryRoot);
    expect(readdirSync(second.cwd)).toEqual([]);
    expect(second.command[2]).not.toContain(dirname(first.cwd));
    expect(second.command[2]).not.toContain(`(subpath "${f.temporaryRoot}")`);
    expect(second.command[2]).toContain(`(allow file-read* file-write* (subpath "${dirname(second.cwd)}"))`);
    for (const path of [dirname(second.cwd), second.cwd, second.environment.HOME!, second.environment.TMPDIR!]) {
      expect(lstatSync(path).mode & 0o777).toBe(0o700);
    }
    expect(lstatSync(cache).mode & 0o777).toBe(0o644);
    expect(lstatSync(alias).isSymbolicLink()).toBe(true);
  });

  test("uses distinct deny-default profiles with literal exec and self-only process operations", () => {
    const f = fixture();
    const runtime = isolation.preparePersonalIsolation(f.input).command[2]!;
    const cli = isolation.preparePersonalIsolation({ ...f.input, kind: "credential-cli", authRoot: f.authRoot }).command[2]!;
    for (const profile of [runtime, cli]) {
      expect(profile.startsWith("(version 1)\n(deny default)")).toBe(true);
      expect(profile).toContain(`(allow process-exec (literal "${executable}"))`);
      expect(profile).not.toContain("(allow process-fork)");
      expect(profile).toContain("(deny process-info* signal (target others))");
      expect(profile).toContain("(allow process-info* (target self))");
      expect(profile).toContain("(allow signal (target self))");
      expect(profile).not.toMatch(/\(allow (file-read\*|file-write\*|mach-lookup|network-outbound)\s*\)/);
      expect(profile).not.toContain("securityd");
      expect(profile).not.toContain("Keychain");
      expect(profile).not.toContain("(allow default)");
    }
    expect(runtime).not.toContain(f.authRoot);
    expect(cli).toContain(`(subpath "${f.authRoot}")`);
    expect(runtime).not.toContain("(remote tcp \"*:443\")");
    expect(cli).toContain("(remote tcp \"*:443\")");
    expect(cli).toContain("(remote udp \"*:53\")");
  });

  test("maps reviewed code/libraries read-only but certificates only as literal readable files", () => {
    const f = fixture();
    const argv = [f.script, "literal ; $(not-a-shell)", ""];
    const plan = isolation.preparePersonalIsolation({ ...f.input, argv, certificateFiles: [f.certificate] });
    expect(plan.command.slice(-argv.length)).toEqual(argv);
    expect(plan.command[2]).toContain(`(allow file-read* file-map-executable (subpath "${f.code}"))`);
    expect(plan.command[2]).toContain(`(allow file-read* (literal "${f.certificate}"))`);
    expect(plan.command[2]).not.toContain(`(subpath "${f.root}")`);
  });

  test("rejects incorrect kinds, auth scope, overlap, unsupported fields and ambient environments", () => {
    const f = fixture();
    const invalid = [
      { kind: "other" }, { authRoot: f.authRoot }, { kind: "credential-cli" },
      { kind: "credential-cli", authRoot: dirname(f.authRoot) },
      { kind: "credential-cli", authRoot: f.root },
      { kind: "credential-cli", authRoot: f.authRoot, temporaryRoot: f.authRoot },
      { kind: "credential-cli", authRoot: f.authRoot, codeReadPaths: [dirname(f.authRoot)] },
      { codeReadPaths: [f.temporaryRoot] }, { codeReadPaths: ["/"] },
      { codeReadPaths: [dirname(f.foreign)] }, { codeReadPaths: [dirname(f.control)] },
      { certificateFiles: [f.authCanary], kind: "credential-cli", authRoot: f.authRoot },
      { environment: { DWS_TOKEN: "should-not-be-inherited" } }, { cwd: f.code },
      { platform: "win32" }, { argv: ["bad\u0000argument"] },
    ];
    for (const patch of invalid) {
      expect(() => isolation.preparePersonalIsolation({ ...f.input, ...patch } as PersonalIsolationInput)).toThrow(/Invalid|Unsupported/);
    }
    expect(readdirSync(f.temporaryRoot)).toEqual([]); // Validate everything before creating invocation dirs.
  });

  test("rejects malformed host inputs without leaking values or creating directories", () => {
    const f = fixture();
    for (const executable of [undefined, null, 1, "", "relative", "/bin", "/usr/bin/ncs\n(secret)"]) {
      expect(() => isolation.preparePersonalIsolation({ ...f.input, executable } as PersonalIsolationInput)).toThrow(/^Invalid personal isolation/);
    }
    for (const patch of [{ argv: null }, { codeReadPaths: "not-an-array" }, { certificateFiles: [null] }]) {
      expect(() => isolation.preparePersonalIsolation({ ...f.input, ...patch } as unknown as PersonalIsolationInput)).toThrow(/^Invalid personal isolation/);
    }
    expect(readdirSync(f.temporaryRoot)).toEqual([]);
  });

  test("rejects noncanonical, missing, linked and profile-injection paths", () => {
    const f = fixture();
    symlinkSync(f.code, join(f.root, "alias"));
    linkSync(f.certificate, join(f.root, "hardlinked.pem"));
    const injected = directory(join(f.root, 'bad") (allow default) ("'));
    const newline = directory(join(f.root, "bad\npath"));
    for (const temporaryRoot of ["relative", f.temporaryRoot + "/", f.temporaryRoot + "/../temporary", join(f.root, "missing"), join(f.root, "alias"), injected, newline]) {
      expect(() => isolation.preparePersonalIsolation({ ...f.input, temporaryRoot })).toThrow(/Invalid/);
    }
    for (const path of [join(f.root, "hardlinked.pem"), f.certificate, f.code, join(f.root, "alias")]) {
      expect(() => isolation.preparePersonalIsolation({ ...f.input, certificateFiles: [path] })).toThrow(/Invalid/);
    }
    expect(() => isolation.preparePersonalIsolation({ ...f.input, executable: f.code })).toThrow(/Invalid/);
    const executableAlias = join(f.root, "bun-alias");
    symlinkSync(executable, executableAlias);
    expect(() => isolation.preparePersonalIsolation({ ...f.input, executable: executableAlias })).toThrow(/Invalid/);
  });

  test("rejects symlinks and hardlinks inside recursively granted auth and code roots", () => {
    for (const scope of ["authRoot", "code"] as const) {
      for (const link of ["symbolic", "hard"] as const) {
        const f = fixture();
        const target = join(f[scope], "escape");
        if (link === "symbolic") symlinkSync(f.foreign, target);
        else linkSync(f.foreign, target);
        expect(() => isolation.preparePersonalIsolation({ ...f.input, kind: "credential-cli", authRoot: f.authRoot })).toThrow(/Invalid/);
      }
    }
  });

  test("rejects public-mode synthetic roots without repairing their permissions", () => {
    const f = fixture();
    const publicRoot = join(f.root, "not-private");
    mkdirSync(publicRoot, { mode: 0o755 });
    expect(() => isolation.preparePersonalIsolation({ ...f.input, temporaryRoot: publicRoot })).toThrow(/Invalid/);
    expect(lstatSync(publicRoot).mode & 0o777).toBe(0o755);
  });

  test("fails closed for unenforceable exact loopback policies and rejects injection", () => {
    const f = fixture();
    const endpoint = { host: "127.0.0.1" as const, port: 42137 };
    // Actual Seatbelt compilation rejected a numeric address; substituting
    // localhost would silently widen the authorized address/family scope.
    expect(() => isolation.preparePersonalIsolation({ ...f.input, modelProxyEndpoints: [endpoint] })).toThrow(/Unsupported/);
    expect(() => isolation.preparePersonalIsolation({ ...f.input, kind: "credential-cli", authRoot: f.authRoot, authLoopbackListener: endpoint })).toThrow(/Unsupported/);
    expect(readdirSync(f.temporaryRoot)).toEqual([]);
    for (const patch of [
      { authLoopbackListener: endpoint }, { kind: "credential-cli", authRoot: f.authRoot, modelProxyEndpoints: [endpoint] },
      { modelProxyEndpoints: [{ host: "localhost", port: 80 }] },
      { modelProxyEndpoints: [{ host: "0.0.0.0", port: 80 }] },
      { modelProxyEndpoints: [{ host: "::1", port: 80 }] },
      { modelProxyEndpoints: [{ host: '127.0.0.1") (allow default)', port: 80 }] },
      { modelProxyEndpoints: [{ host: "127.0.0.1", port: 0 }] },
      { modelProxyEndpoints: [{ host: "127.0.0.1", port: 65536 }] },
      { modelProxyEndpoints: [{ host: "127.0.0.1", port: 1.5 }] },
    ]) expect(() => isolation.preparePersonalIsolation({ ...f.input, ...patch } as PersonalIsolationInput)).toThrow(/Invalid|Unsupported/);
  });

  for (const kind of ["runtime", "credential-cli"] as const) {
    test(`Linux STATIC ONLY: ${kind} rejects preparation before creating any invocation`, () => {
      const f = fixture();
      let returned = false;
      let failure: unknown;
      try {
        isolation.preparePersonalIsolation({
          ...f.input, platform: "linux", certificateFiles: [f.certificate],
          ...(kind === "credential-cli" ? { kind, authRoot: f.authRoot } : { kind }),
        });
        returned = true;
      } catch (error) { failure = error; }
      expect({ returned, error: failure instanceof Error ? failure.message : null, entries: readdirSync(f.temporaryRoot) }).toEqual({
        returned: false, error: "Unsupported personal isolation policy", entries: [],
      });
    });
  }

  test("capabilities never certify reverse containment or Linux exec/network enforcement", () => {
    const mac = isolation.getPersonalIsolationCapabilities("darwin");
    expect(mac.backend).toBe("seatbelt");
    expect(mac.activationReady).toBe(false);
    expect(mac.liveVerified).toBe(false);
    expect(mac.requiredHostChecks.join(" ")).toMatch(/reverse.*topology/);
    expect(mac.requiredHostChecks.join(" ")).toMatch(/fork.denial.*canaries/);
    expect(mac.blockers.join(" ")).toMatch(/child processes.*unsupported/);
    expect(mac.requiredHostChecks.join(" ")).toMatch(/parent-death watchdog/);
    const linux = isolation.getPersonalIsolationCapabilities("linux");
    expect(linux.backend).toBe("bubblewrap");
    expect(linux.status).toBe("unsupported");
    expect(linux.executablePolicy).toBe("unavailable");
    expect(linux.networkPolicy).toBe("unrestricted-host-network");
    expect(linux.blockers.join(" ")).toMatch(/exec.*syscall/);
    expect(linux.activationReady).toBe(false);
    expect(isolation.getPersonalIsolationCapabilities("win32").status).toBe("unsupported");
    expect(isolation.getPersonalIsolationCapabilities().platform).toBe(process.platform);
  });
});

describe.skipIf(process.platform !== "darwin")("personal isolation: LIVE macOS Seatbelt canaries", () => {
  test("unsandboxed positive control reaches process-creation syscalls and reaps every child", async () => {
    const f = fixture();
    writeFileSync(join(f.code, "process-probe.c"), PROCESS_PROBE_C, { mode: 0o600 });
    const plan = isolation.preparePersonalIsolation({ ...f.input, argv: [f.script, "creation"] });
    // Deliberately UNSANDBOXED synthetic control, still parent-owned/detached,
    // with replacement environment, hard deadlines and no machine credentials.
    const result = await run({ ...plan, command: [executable, f.script, "creation"] }, FFI_STDERR);
    expect(result).toEqual({
      native: { fork: 0, vfork: 0, posix_spawn: 0, posix_spawnp: 0 },
      spawnedMarkers: [true, true, true], bunSpawn: true,
      leader: { pidEqualsPgid: true, pidEqualsSid: true, setsidDenied: true, setpgidDenied: true, unchanged: true },
      ownFile: "private",
    });
  }, 10_000);

  for (const kind of ["runtime", "credential-cli"] as const) {
    test(`${kind}: denies same-Bun children and native creation before any child starts`, async () => {
      const f = fixture();
      writeFileSync(join(f.code, "process-probe.c"), PROCESS_PROBE_C, { mode: 0o600 });
      const plan = isolation.preparePersonalIsolation({ ...f.input, ...(kind === "credential-cli" ? { kind, authRoot: f.authRoot } : { kind }), argv: [f.script, "creation"] });
      const result = await run(plan, FFI_STDERR);
      expect(result).toEqual({
        native: { fork: 1, vfork: 1, posix_spawn: 1, posix_spawnp: 1 },
        spawnedMarkers: [false, false, false], bunSpawn: false,
        leader: { pidEqualsPgid: true, pidEqualsSid: true, setsidDenied: true, setpgidDenied: true, unchanged: true },
        ownFile: "private",
      });
    }, 10_000);
  }

  for (const kind of ["runtime", "credential-cli"] as const) {
    test(`${kind}: own temp R/W, isolated environment, auth and foreign-secret boundary`, async () => {
      const f = fixture();
      const plan = isolation.preparePersonalIsolation({ ...f.input, ...(kind === "credential-cli" ? { kind, authRoot: f.authRoot } : { kind }), argv: [f.script, "io", f.authCanary, f.foreign, f.control, f.machineAuth] });
      const result = await run(plan);
      expect(result.writes).toEqual(["private", "private", "private"]);
      expect(result.reads).toEqual(kind === "credential-cli" ? ["read", "denied", "denied", "denied"] : ["denied", "denied", "denied", "denied"]);
      expect(result.linkEscapes).toEqual([["denied", "denied"], ["denied", "denied"], ["denied", "denied"]]);
      expect(result.environment).toEqual(plan.environment);
      expect(readFileSync(join(plan.cwd, "canary"), "utf8")).toBe("private");
    }, 10_000);
  }

  test("a later runtime cannot read an earlier credential invocation's cache or symlink", async () => {
    const f = fixture();
    const first = isolation.preparePersonalIsolation({ ...f.input, kind: "credential-cli", authRoot: f.authRoot });
    const cache = join(first.cwd, "ordinary-cache");
    const alias = join(first.cwd, "cache-link");
    writeFileSync(cache, "synthetic-sibling-cache", { mode: 0o644 });
    symlinkSync(f.authCanary, alias);
    const second = isolation.preparePersonalIsolation({ ...f.input, argv: [f.script, "io", f.authCanary, cache, alias, f.control] });
    const result = await run(second);
    expect(result.writes).toEqual(["private", "private", "private"]);
    expect(result.reads).toEqual(["denied", "denied", "denied", "denied"]);
    expect(result.linkEscapes).toEqual([["denied", "denied"], ["denied", "denied"], ["denied", "denied"]]);
    expect(readFileSync(cache, "utf8")).toBe("synthetic-sibling-cache");
  }, 10_000);

  test("denies child launch and outside-process inspection/signals with positive self controls", async () => {
    const f = fixture();
    // Child launch now fails at creation, so these assertions do NOT separately
    // prove an exec whitelist. Initial fixed Bun execution is the positive control.
    const result = await run(isolation.preparePersonalIsolation({ ...f.input, argv: [f.script, "process", String(process.pid)] }), FFI_STDERR);
    expect(result).toEqual({ approvedExec: false, shellExec: false, otherExec: false, selfInspection: true, outsideInspection: false, selfSignal: true, outsideSignal: false });
  }, 10_000);

  test("runtime denies loopback networking rather than broadening an unsupported endpoint", async () => {
    const servers = [0, 1].map(() => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("synthetic-proxy") }));
    try {
      const f = fixture();
      const urls = servers.map((server) => `http://127.0.0.1:${server.port}/`);
      for (const url of urls) expect(await (await fetch(url, { signal: AbortSignal.timeout(600) })).text()).toBe("synthetic-proxy");
      const result = await run(isolation.preparePersonalIsolation({ ...f.input, argv: [f.script, "network", ...urls] }));
      expect(result).toEqual(["denied", "denied"]);
    } finally { for (const server of servers) server.stop(true); }
  }, 10_000);
});

// Bun's existing TinyCC compiles this source IN MEMORY, not a new Mach-O file.
// No SDK headers, callbacks, or JavaScript after fork/vfork in the child. vfork's
// only child operation is _exit (alarm there would violate vfork's contract).
// Fork children arm a hard alarm then immediately _exit; spawned Bun children
// arm their own alarm. Parents have SIGALRM deadlines and waitpid/reap children.
const PROCESS_PROBE_C = `
/* Resolved from the existing libSystem image: no SDK/library file reads. */
#define fork ((int (*)(void))ADDR_fork)
#define vfork ((int (*)(void))ADDR_vfork)
#define _exit ((void (*)(int))ADDR__exit)
#define alarm ((unsigned int (*)(unsigned int))ADDR_alarm)
#define waitpid ((int (*)(int, int *, int))ADDR_waitpid)
#define __error ((int *(*)(void))ADDR___error)
#define getpid ((int (*)(void))ADDR_getpid)
#define getpgrp ((int (*)(void))ADDR_getpgrp)
#define getsid ((int (*)(int))ADDR_getsid)
#define setsid ((int (*)(void))ADDR_setsid)
#define setpgid ((int (*)(int, int))ADDR_setpgid)
#define _NSGetEnviron ((char ***(*)(void))ADDR__NSGetEnviron)
#define posix_spawn ((int (*)(int *, const char *, const void *, const void *, char *const *, char *const *))ADDR_posix_spawn)
#define posix_spawnp ((int (*)(int *, const char *, const void *, const void *, char *const *, char *const *))ADDR_posix_spawnp)

void arm_deadline(void) { alarm(3); }
void exit_leaf(void) { _exit(0); }
static int reap(int pid) {
  int status = 0, waited;
  do { waited = waitpid(pid, &status, 0); } while (waited < 0 && *__error() == 4);
  return waited == pid && status == 0 ? 0 : -1;
}
int fork_probe(int use_vfork) {
  int pid;
  alarm(3);
  if (use_vfork) {
    pid = vfork();
    if (pid == 0) _exit(0);
  } else {
    pid = fork();
    if (pid == 0) { alarm(1); _exit(0); }
  }
  return pid < 0 ? *__error() : reap(pid);
}
int spawn_probe(int use_path, const char *binary, const char *script, const char *marker) {
  int pid = -1;
  char *args[] = {(char *)binary, (char *)script, "spawn-leaf", (char *)marker, 0};
  alarm(3);
  int error = use_path
    ? posix_spawnp(&pid, binary, 0, 0, args, *_NSGetEnviron())
    : posix_spawn(&pid, binary, 0, 0, args, *_NSGetEnviron());
  return error ? error : reap(pid);
}
int leader_probe(void) {
  int pid = getpid(), pgid = getpgrp(), sid = getsid(0);
  int mask = (pid == pgid ? 1 : 0) | (pid == sid ? 2 : 0);
  if (setsid() == -1 && *__error() == 1) mask |= 4;
  if (setpgid(0, 0) == -1 && *__error() == 1) mask |= 8;
  if (getpgrp() == pgid && getsid(0) == sid) mask |= 16;
  return mask;
}
`;

const CANARY = `
import { existsSync, linkSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const [mode, ...args] = process.argv.slice(2);
if (mode === "creation" || mode === "spawn-leaf") {
  const { cc, dlopen, FFIType, ptr } = await import("bun:ffi");
  if (typeof cc !== "function") throw new Error("In-memory C canary compiler unavailable");
  const libc = dlopen("/usr/lib/libSystem.B.dylib", {
    alarm: { args: [FFIType.u32], returns: FFIType.u32 },
    dlopen: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.ptr },
    dlsym: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
    dlclose: { args: [FFIType.ptr], returns: FFIType.i32 },
  });
  libc.symbols.alarm(3);
  const libName = Buffer.from("/usr/lib/libSystem.B.dylib\\0");
  const handle = libc.symbols.dlopen(ptr(libName), 1);
  if (!handle) throw new Error("Native canary library unavailable");
  const define = {};
  for (const name of ["fork", "vfork", "_exit", "alarm", "waitpid", "__error", "getpid", "getpgrp", "getsid", "setsid", "setpgid", "_NSGetEnviron", "posix_spawn", "posix_spawnp"]) {
    const symbol = Buffer.from(name + "\\0");
    const address = libc.symbols.dlsym(handle, ptr(symbol));
    if (!address) throw new Error("Native canary symbol unavailable: " + name);
    define["ADDR_" + name] = "0x" + BigInt(address).toString(16) + "ULL";
  }
  const lib = cc({ source: join(dirname(process.argv[1]), "process-probe.c"), flags: ["-nostdlib"], define, symbols: {
    arm_deadline: { args: [], returns: FFIType.void },
    exit_leaf: { args: [], returns: FFIType.void },
    fork_probe: { args: [FFIType.i32], returns: FFIType.i32 },
    spawn_probe: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    leader_probe: { args: [], returns: FFIType.i32 },
  } });
  lib.symbols.arm_deadline();
  if (mode === "spawn-leaf") {
    writeFileSync(args[0], "child-started", { mode: 0o600 });
    lib.symbols.exit_leaf();
  }
  const mask = lib.symbols.leader_probe();
  const leader = { pidEqualsPgid: !!(mask & 1), pidEqualsSid: !!(mask & 2), setsidDenied: !!(mask & 4), setpgidDenied: !!(mask & 8), unchanged: !!(mask & 16) };
  const binary = Buffer.from(process.execPath + "\\0");
  const script = Buffer.from(process.argv[1] + "\\0");
  const markers = ["posix-spawn", "posix-spawnp", "bun-spawn"].map(name => join(process.cwd(), name));
  const spawnNative = (usePath, marker) => {
    const buffer = Buffer.from(marker + "\\0");
    return lib.symbols.spawn_probe(usePath, ptr(binary), ptr(script), ptr(buffer));
  };
  const native = { fork: lib.symbols.fork_probe(0), vfork: lib.symbols.fork_probe(1), posix_spawn: spawnNative(0, markers[0]), posix_spawnp: spawnNative(1, markers[1]) };
  let bunSpawn = false;
  lib.symbols.arm_deadline();
  try { bunSpawn = Bun.spawnSync([process.execPath, process.argv[1], "spawn-leaf", markers[2]], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 1500 }).success; } catch (error) {
    if (!["EPERM", "EACCES"].includes(error.code)) throw error;
  }
  const own = join(process.cwd(), "own-file");
  writeFileSync(own, "private", { mode: 0o600 });
  console.log(JSON.stringify({ native, spawnedMarkers: markers.map(path => existsSync(path)), bunSpawn, leader, ownFile: readFileSync(own, "utf8") }));
  lib.close();
  libc.symbols.dlclose(handle);
  libc.close();
} else if (mode === "io") {
  const writes = [process.cwd(), process.env.HOME, process.env.TMPDIR].map(root => {
    const path = join(root, "canary"); writeFileSync(path, "private", { mode: 0o600 }); return readFileSync(path, "utf8");
  });
  const attempt = operation => {
    try { operation(); return "read"; } catch (error) {
      if (!["EPERM", "EACCES"].includes(error.code)) throw error;
      return "denied";
    }
  };
  const reads = args.map(path => attempt(() => readFileSync(path)));
  const linkEscapes = args.slice(1).map((path, i) => {
    const alias = join(process.cwd(), "symbolic-" + i);
    symlinkSync(path, alias);
    return [attempt(() => readFileSync(alias)), attempt(() => linkSync(path, join(process.cwd(), "hard-" + i)))];
  });
  console.log(JSON.stringify({ writes, reads, linkEscapes, environment: process.env }));
} else if (mode === "process") {
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  const lib = dlopen("/usr/lib/libSystem.B.dylib", { proc_pidpath: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } });
  const inspect = pid => { const buffer = new Uint8Array(4096); return lib.symbols.proc_pidpath(pid, ptr(buffer), buffer.length) > 0; };
  const signal = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const exec = command => { try { return Bun.spawnSync(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 1000 }).success; } catch { return false; } };
  console.log(JSON.stringify({ approvedExec: exec([process.execPath, "-e", "process.exit(0)"]), shellExec: exec(["/bin/sh", "-c", "exit 0"]), otherExec: exec(["/bin/echo", "forbidden"]), selfInspection: inspect(process.pid), outsideInspection: inspect(Number(args[0])), selfSignal: signal(process.pid), outsideSignal: signal(Number(args[0])) }));
  lib.close();
} else if (mode === "network") {
  const results = [];
  for (const url of args) {
    try { results.push(await (await fetch(url, { signal: AbortSignal.timeout(600) })).text()); } catch { results.push("denied"); }
  }
  console.log(JSON.stringify(results));
} else { throw new Error("Unknown canary mode"); }
`;


describe("runtime fixed loader inventory", () => {
  test("grants only literal immediate file and alias parents, with metadata-only alias leaves", () => {
    const f = fixture();
    const installed = directory(join(f.root, "installed"));
    const alias = join(installed, "consumer.ts"); symlinkSync(f.script, alias);
    const profile = isolation.preparePersonalIsolation({ ...f.input, codeReadPaths: [f.script],
      codeAliases: [[alias, f.script]], certificateFiles: [f.certificate] } as PersonalIsolationInput).command[2]!;
    expect(profile.split("\n").filter(line => line.startsWith("(allow file-read-data "))).toEqual([
      `(allow file-read-data (literal "${f.code}") (literal "${installed}"))`,
    ]);
    expect(profile.split("\n").find(line => line.startsWith("(allow file-read-metadata "))).toContain(`(literal "${alias}")`);
    expect(profile.split("\n").filter(line => line.includes(alias))).toHaveLength(1);
    expect(profile).not.toContain(`(subpath "${installed}")`);
  });
  test("runtime file-parent enumeration rejects overlap with the temporary root before allocation", () => {
    const f = fixture(); const adjacent = join(f.root, "adjacent.ts"); writeFileSync(adjacent, "export {}", {mode:0o600});
    expect(() => isolation.preparePersonalIsolation({...f.input,codeReadPaths:[adjacent]})).toThrow();
    expect(readdirSync(f.temporaryRoot)).toEqual([]);
  });
  test("legacy code directories and empty compiled inventory add no loader-directory rules", () => {
    const f=fixture();
    for(const codeReadPaths of [[f.code], []]) {
      const profile=isolation.preparePersonalIsolation({...f.input,codeReadPaths,certificateFiles:[f.certificate]}).command[2]!;
      expect(profile.split("\n").filter(line=>line.startsWith("(allow file-read-data "))).toEqual([]);
    }
  });
  test("credential profile rejects alias property even empty or undefined", () => {
    const f=fixture();
    for(const codeAliases of [undefined, []]) expect(()=>isolation.preparePersonalIsolation({
      ...f.input,kind:"credential-cli",authRoot:f.authRoot,codeAliases,
    } as unknown as PersonalIsolationInput)).toThrow();
    const profile=isolation.preparePersonalIsolation({...f.input,kind:"credential-cli",authRoot:f.authRoot,codeReadPaths:[f.script]}).command[2]!;
    expect(profile.split("\n").filter(line=>line.startsWith("(allow file-read-data "))).toEqual([]);
  });
  test("rejects malformed, duplicate, unpinned, indirect and private aliases before allocation", () => {
    const f=fixture(), installed=directory(join(f.root,"installed"));
    const alias=join(installed,"consumer.ts"), indirect=join(installed,"indirect.ts");
    symlinkSync(f.script,alias); symlinkSync(alias,indirect);
    const privateAlias=join(f.temporaryRoot,"consumer.ts");symlinkSync(f.script,privateAlias);
    const outside=join(installed,"other.ts");writeFileSync(outside,"export {}",{mode:0o600});
    for(const codeAliases of [null, {}, [[alias]], [[alias,f.script,"extra"]], [[alias,f.script],[alias,f.script]],
      [[alias,outside]], [[alias,f.code]], [[indirect,f.script]], [[privateAlias,f.script]],
      [[alias+'\n',f.script]], Array.from({length:65},()=>[alias,f.script])]) {
      expect(()=>isolation.preparePersonalIsolation({...f.input,codeReadPaths:[f.script],codeAliases} as unknown as PersonalIsolationInput)).toThrow();
      expect(readdirSync(f.temporaryRoot)).toEqual(["consumer.ts"]);
    }
  });
  test("rejects a newly enumerable alias parent overlapping private allocation despite disjoint leaves",()=>{
    const f=fixture();const alias=join(f.root,"consumer.ts");symlinkSync(f.script,alias);
    expect(()=>isolation.preparePersonalIsolation({...f.input,codeReadPaths:[f.script],codeAliases:[[alias,f.script]]} as PersonalIsolationInput)).toThrow();
    expect(readdirSync(f.temporaryRoot)).toEqual([]);
  });
});

test('credential isolation accepts a valid fourth plugin generation without widening roots',()=>{
 const f=fixture(),authRoot=directory(join(f.root,'personal-auth',ACCOUNT,'fourth','generation-1'));
 const plan=isolation.preparePersonalIsolation({...f.input,kind:'credential-cli',authRoot});
 expect(plan.command[2]).toContain(`(subpath "${authRoot}")`);expect(plan.command[2]).not.toContain(`(subpath "${f.authRoot}")`);
});
