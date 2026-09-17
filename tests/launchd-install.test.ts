import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-launchd-review-"));
  roots.push(root);
  const scripts = join(root, "repo", "deploy", "launchd");
  cpSync(join(import.meta.dir, "..", "deploy", "launchd"), scripts, { recursive: true });
  const home = join(root, "user home");
  const bin = join(root, "bin");
  const data = join(home, "data");
  const agents = join(home, "Library", "LaunchAgents");
  for (const path of [home, bin, data, agents]) mkdirSync(path, { recursive: true });
  const calls = join(root, "calls");
  function executable(name: string, body: string): string {
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o700 });
    return path;
  }
  executable("launchctl", 'printf "launchctl %s\\n" "$*" >> "$TEST_CALLS"');
  executable("plutil", 'printf "plutil %s\\n" "$*" >> "$TEST_CALLS"');
  executable("python3", 'printf "python3\\n" >> "$TEST_CALLS"; exit 99');
  const voxloom = executable("voxloom", "exit 0");
  const knowloom = executable("knowloom", 'printf "knowloom %s\\n" "$*" >> "$TEST_CALLS"; [[ "$*" == "supervise --help" ]]; printf "%s\\n" "Usage: knowloom supervise --voxloom-data-dir DIR --port PORT"');
  const env = {
    HOME: home,
    PATH: `${bin}:/usr/bin:/bin`,
    VOXLOOM_AGENT_PATH: `${bin}:/usr/bin:/bin`,
    VOXLOOM_BIN: voxloom,
    VOXLOOM_DATA_DIR: data,
    VOXLOOM_CODING_EXECUTOR: "runtime",
    KNOWLOOM_BIN: knowloom,
    TEST_CALLS: calls,
  };
  const run = (args: string[] = [], overrides: Record<string, string> = {}, cwd?: string) => spawnSync("/bin/bash", [join(scripts, "install.sh"), ...args], {
    env: { ...env, ...overrides }, cwd, encoding: "utf8", timeout: 10_000,
  });
  return {
    root, scripts, home, data, agents, env, run, executable,
    tokenPath: join(data, "knowloom-supervise-token"),
    calls: () => existsSync(calls) ? readFileSync(calls, "utf8") : "",
    plist: (label: string) => readFileSync(join(agents, `${label}.plist`), "utf8"),
  };
}

test("default launchd install has no KnowLoom or Python dependency and preserves an existing supervisor", () => {
  const f = fixture();
  const supervisor = join(f.agents, "com.knowloom.supervise.plist");
  writeFileSync(supervisor, "existing operator supervisor");
  const result = f.run([], { KNOWLOOM_BIN: join(f.root, "not-installed"), KNOWLOOM_SUPERVISE_PORT: "invalid" });
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(supervisor, "utf8")).toBe("existing operator supervisor");
  expect(f.calls()).not.toContain("com.knowloom.supervise");
  expect(f.calls()).not.toContain("knowloom supervise");
  expect(f.calls()).not.toContain("python3");
  expect(existsSync(f.tokenPath)).toBe(false);
  for (const label of ["com.voxloom.serve", "com.voxloom.console"]) {
    expect(f.plist(label)).not.toContain("load-knowloom-env.sh");
    expect(f.plist(label)).not.toContain("VOXLOOM_KNOWLOOM_SUPERVISE_URL");
    expect(f.calls()).toContain(`bootstrap gui/${process.getuid!()} ${join(f.agents, `${label}.plist`)}`);
  }
});

test("opt-in installs the supervisor first with a private file-backed token", () => {
  const f = fixture();
  const result = f.run(["--with-knowloom"], { KNOWLOOM_SUPERVISE_PORT: "18234" });
  expect(result.status, result.stderr).toBe(0);
  const token = readFileSync(f.tokenPath, "utf8").trim();
  expect(token).toMatch(/^[A-Za-z0-9_-]{32,}$/);
  expect(statSync(f.tokenPath).mode & 0o777).toBe(0o600);
  expect(f.calls()).toContain("knowloom supervise --help");
  expect(f.calls()).not.toContain("python3");
  for (const label of ["com.knowloom.supervise", "com.voxloom.serve", "com.voxloom.console"]) {
    const plist = f.plist(label);
    expect(plist).toContain("load-knowloom-env.sh");
    expect(plist).toContain("http://127.0.0.1:18234");
    expect(plist).not.toContain(token);
    expect(plist).not.toContain("<key>KNOWLOOM_SUPERVISE_TOKEN</key>");
    expect(plist).not.toContain("<key>VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN</key>");
  }
  expect(f.calls().indexOf("bootstrap gui/")).toBeLessThan(f.calls().indexOf("com.voxloom.serve.plist"));
  expect(f.plist("com.knowloom.supervise")).toContain("<string>supervise</string>");
  expect(f.plist("com.knowloom.supervise")).toContain("<string>18234</string>");
});

test.each(["0", "65536", "8abc", "-1"])("opt-in rejects invalid supervisor port %s before changing services", (port) => {
  const f = fixture();
  const result = f.run(["--with-knowloom"], { KNOWLOOM_SUPERVISE_PORT: port });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("KNOWLOOM_SUPERVISE_PORT");
  expect(f.calls()).not.toContain("launchctl");
});

test("opt-in rejects an executable without supervise support before changing services", () => {
  const f = fixture();
  const oldKnowloom = f.executable("old-knowloom", "exit 0");
  const result = f.run(["--with-knowloom"], { KNOWLOOM_BIN: oldKnowloom });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("supervise");
  expect(f.calls()).not.toContain("launchctl");
});

test("managed removal is explicit and does not require installed binaries", () => {
  const f = fixture();
  const supervisor = join(f.agents, "com.knowloom.supervise.plist");
  writeFileSync(supervisor, "operator supervisor");
  expect(f.run(["--remove"]).status).toBe(0);
  expect(existsSync(supervisor)).toBe(true);
  expect(f.calls()).not.toContain("com.knowloom.supervise");
  expect(f.run(["--remove", "--with-knowloom"], { KNOWLOOM_BIN: "/missing" }).status).toBe(0);
  expect(existsSync(supervisor)).toBe(false);
  expect(f.calls()).toContain("com.knowloom.supervise");
});

test("opt-in preserves an existing valid token and repairs its permissions", () => {
  const f = fixture();
  const token = "existing-private-secret-".repeat(3);
  writeFileSync(f.tokenPath, token, { mode: 0o644 });
  const result = f.run(["--with-knowloom"]);
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(f.tokenPath, "utf8")).toBe(token);
  expect(statSync(f.tokenPath).mode & 0o777).toBe(0o600);
  expect(result.stdout + result.stderr).not.toContain(token);
});

test("opt-in refuses symlink and invalid token files without starting services", () => {
  const f = fixture();
  const target = join(f.root, "other-token");
  writeFileSync(target, "x".repeat(43), { mode: 0o644 });
  symlinkSync(target, f.tokenPath);
  const linked = f.run(["--with-knowloom"]);
  expect(linked.status).not.toBe(0);
  expect(linked.stderr).toContain("token");
  expect(statSync(target).mode & 0o777).toBe(0o644);
  rmSync(f.tokenPath);
  writeFileSync(f.tokenPath, "invalid secret!", { mode: 0o600 });
  const invalid = f.run(["--with-knowloom"]);
  expect(invalid.status).not.toBe(0);
  expect(invalid.stderr).not.toContain("invalid secret!");
  expect(f.calls()).not.toContain("launchctl");
});

test("credential wrapper requires a private valid token before executing its command", () => {
  const f = fixture();
  const token = "wrapper-secret-".repeat(3);
  writeFileSync(f.tokenPath, token, { mode: 0o600 });
  const wrapper = join(f.scripts, "load-knowloom-env.sh");
  const command = f.executable("check-credentials", '[[ "$KNOWLOOM_SUPERVISE_TOKEN" == "$EXPECTED_SECRET" ]]; [[ "$VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN" == "$EXPECTED_SECRET" ]]; [[ "$VOXLOOM_KNOWLOOM_SUPERVISE_URL" == "http://127.0.0.1:18234" ]]');
  const invoke = () => spawnSync("/bin/bash", [wrapper, f.data, command], {
    env: { ...f.env, EXPECTED_SECRET: token, VOXLOOM_KNOWLOOM_SUPERVISE_URL: "http://127.0.0.1:18234" }, encoding: "utf8",
  });
  expect(invoke().status).toBe(0);
  chmodSync(f.tokenPath, 0o644);
  const unsafe = invoke();
  expect(unsafe.status).not.toBe(0);
  expect(unsafe.stdout + unsafe.stderr).not.toContain(token);
  rmSync(f.tokenPath);
  expect(invoke().status).not.toBe(0);
});

test("relative KnowLoom executable survives launchd's working directory", () => {
  const f = fixture();
  const binary = f.executable("relative knowloom", `
if [[ "$*" == "supervise --help" ]]; then
  printf "%s\\n" "Usage: supervise --voxloom-data-dir DIR"
  exit 0
fi
[[ "$1" == "supervise" && "$2" == "--voxloom-data-dir" && "$3" == "$VOXLOOM_DATA_DIR" ]]
[[ "$PWD" -ef "$HOME" ]]
[[ "$KNOWLOOM_SUPERVISE_TOKEN" == "$VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN" ]]
printf "relative knowloom started\\n" >> "$TEST_CALLS"
`);
  const installed = f.run(["--with-knowloom"], { KNOWLOOM_BIN: relative(f.root, binary) }, f.root);
  expect(installed.status, installed.stderr).toBe(0);

  // Read the actual generated values and execute them as launchd does, with
  // its working directory and environment. No real launchctl command runs.
  const plist = f.plist("com.knowloom.supervise");
  const decode = (value: string) => value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  const argumentsXml = plist.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)![1]!;
  const args = [...argumentsXml.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((match) => decode(match[1]!));
  const cwd = decode(plist.match(/<key>WorkingDirectory<\/key>\s*<string>([\s\S]*?)<\/string>/)![1]!);
  const environmentXml = plist.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/)![1]!;
  const environment = Object.fromEntries([...environmentXml.matchAll(/<key>(.*?)<\/key>\s*<string>(.*?)<\/string>/g)]
    .map((match) => [decode(match[1]!), decode(match[2]!)]));
  const started = spawnSync(args[0]!, args.slice(1), {
    cwd, env: { ...f.env, ...environment }, encoding: "utf8", timeout: 10_000,
  });
  expect(started.status, started.stderr).toBe(0);
  expect(isAbsolute(args[3]!)).toBe(true);
  expect(f.calls()).toContain("relative knowloom started");
  expect(f.calls()).not.toContain("python3");
});
