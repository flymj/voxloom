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

// ---- T4: optional executor / DWS variables in the console LaunchAgent ------------------------------------------

const trialVars = {
  VOXLOOM_EXECUTOR_LINK_DIR: "/Library/Application Support/VoxLoom/link",
  VOXLOOM_EXECUTOR_LINK_GROUP: "voxloom-link",
  VOXLOOM_EXECUTOR_MODE: "local",
  VOXLOOM_A1_BINARY: "/Users/alice/bin/a1", VOXLOOM_A1_SHA256: "a".repeat(64),
  VOXLOOM_GH_BINARY: "/Users/alice/bin/gh", VOXLOOM_GH_SHA256: "b".repeat(64),
  VOXLOOM_EXECUTOR_LINK_GROUP_GID: "20",
  VOXLOOM_EXECUTOR_SECRET_FILE: "/Users/alice/.voxloom/control/executor-link-secret",
  VOXLOOM_DWS_BINARY: "/Users/alice/bin/dws",
  VOXLOOM_DWS_SHA256: "70323e14".padEnd(64, "a"),
  VOXLOOM_PERSONAL_PROVIDER_SANDBOX: "required",
};
const trialKeys = [...Object.keys(trialVars), "VOXLOOM_EXECUTOR_CODE_DIR"];

function baselineConsolePlist(f: ReturnType<typeof fixture>): string {
  const logs = join(f.home, "Library", "Logs", "voxloom");
  const path = `${f.env.PATH}`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.voxloom.console</string>
    <key>Comment</key>
    <string>VoxLoom administration console (loopback) on port 47821</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>${f.scripts}/load-qca-env.sh</string>
        <string>${f.data}</string>
        <string>/bin/bash</string>
        <string>${f.scripts}/wait-then-exec.sh</string>
        <string>http://127.0.0.1:47823/</string>
        <string>${f.env.VOXLOOM_BIN}</string>
        <string>--data-dir</string>
        <string>${f.data}</string>
        <string>console</string>
        <string>--port</string>
        <string>47821</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>${path}</string>
        <key>HOME</key>
        <string>${f.home}</string>
        <key>VOXLOOM_LAUNCHD_STDOUT</key>
        <string>${logs}/console.out.log</string>
        <key>VOXLOOM_LAUNCHD_STDERR</key>
        <string>${logs}/console.err.log</string>
        <key>VOXLOOM_CODING_EXECUTOR</key>
        <string>runtime</string>



    </dict>
    <key>WorkingDirectory</key>
    <string>${f.home}</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>ExitTimeOut</key>
    <integer>30</integer>
    <key>StandardOutPath</key>
    <string>${logs}/console.out.log</string>
    <key>StandardErrorPath</key>
    <string>${logs}/console.err.log</string>
</dict>
</plist>
`;
}

test("without trial variables the console plist matches the managed logging baseline", () => {
  const f = fixture();
  const result = f.run();
  expect(result.status, result.stderr).toBe(0);
  expect(f.plist("com.voxloom.console")).toBe(baselineConsolePlist(f));
  for (const key of trialKeys) {
    expect(f.plist("com.voxloom.console")).not.toContain(key);
    expect(f.plist("com.voxloom.serve")).not.toContain(key);
  }
});

test("T4: the new variables go into the console plist only, as plain paths, hash and mode", () => {
  const f = fixture();
  const result = f.run([], { ...trialVars, VOXLOOM_EXECUTOR_CODE_DIR: "/opt/voxloom-agent" });
  expect(result.status, result.stderr).toBe(0);
  const console = f.plist("com.voxloom.console");
  for (const [key, value] of [...Object.entries(trialVars), ["VOXLOOM_EXECUTOR_CODE_DIR", "/opt/voxloom-agent"]]) {
    expect(console).toContain(`<key>${key}</key>\n        <string>${value}</string>`);
    expect(f.plist("com.voxloom.serve")).not.toContain(key);
  }
  // Still inside EnvironmentVariables, before WorkingDirectory.
  expect(console.indexOf("VOXLOOM_DWS_SHA256")).toBeLessThan(console.indexOf("<key>WorkingDirectory</key>"));
  expect(console.indexOf("VOXLOOM_DWS_SHA256")).toBeGreaterThan(console.indexOf("<key>EnvironmentVariables</key>"));
  expect(f.calls()).toContain("plutil -lint");
});

test("T4: only the path of the secret file is written, never its content", () => {
  const f = fixture();
  const secretFile = join(f.root, "executor-link-secret");
  writeFileSync(secretFile, "super-secret-value-0123456789\n", { mode: 0o600 });
  const result = f.run([], { VOXLOOM_EXECUTOR_SECRET_FILE: secretFile });
  expect(result.status, result.stderr).toBe(0);
  expect(f.plist("com.voxloom.console")).toContain(secretFile);
  for (const label of ["com.voxloom.serve", "com.voxloom.console"]) expect(f.plist(label)).not.toContain("super-secret-value");
  expect(result.stdout + result.stderr).not.toContain("super-secret-value");
});

test("T4: invalid values are refused before anything is written or loaded", () => {
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ VOXLOOM_EXECUTOR_LINK_DIR: "relative/link" }, /VOXLOOM_EXECUTOR_LINK_DIR/u],
    [{ VOXLOOM_EXECUTOR_SECRET_FILE: "/Users/a/../b/secret" }, /VOXLOOM_EXECUTOR_SECRET_FILE/u],
    [{ VOXLOOM_EXECUTOR_CODE_DIR: "/opt/x\"y" }, /VOXLOOM_EXECUTOR_CODE_DIR/u],
    [{ VOXLOOM_EXECUTOR_LINK_GROUP: "Bad Group" }, /VOXLOOM_EXECUTOR_LINK_GROUP/u],
    [{ VOXLOOM_DWS_BINARY: "dws" }, /VOXLOOM_DWS_BINARY/u],
    [{ VOXLOOM_PERSONAL_PROVIDER_SANDBOX: "optional" }, /VOXLOOM_PERSONAL_PROVIDER_SANDBOX/u],
  ];
  for (const [env, message] of cases) {
    const f = fixture();
    const result = f.run([], env);
    expect({ env, status: result.status }).toEqual({ env, status: 64 });
    expect(result.stderr).toMatch(message);
    expect(existsSync(join(f.agents, "com.voxloom.console.plist"))).toBe(false);
    expect(f.calls()).toBe("");
  }
  // The DWS digest is accepted and carried through, never enforced: readiness no longer reads it.
  const relaxed = fixture();
  const carried = relaxed.run([], { VOXLOOM_DWS_SHA256: "abc123" });
  expect(carried.status, carried.stderr).toBe(0);
  expect(relaxed.plist("com.voxloom.console")).toContain("<key>VOXLOOM_DWS_SHA256</key>\n        <string>abc123</string>");
  // An empty sandbox value means "unset", which is valid and writes nothing.
  const f = fixture();
  expect(f.run([], { VOXLOOM_PERSONAL_PROVIDER_SANDBOX: "" }).status).toBe(0);
  expect(f.plist("com.voxloom.console")).not.toContain("VOXLOOM_PERSONAL_PROVIDER_SANDBOX");
});

test("T4: --print-plists renders both plists on stdout without installing, and the default install is unchanged", () => {
  const f = fixture();
  const result = f.run(["--print-plists"], { ...trialVars, VOXLOOM_BIN: join(f.root, "not-built-yet") });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("<string>com.voxloom.serve</string>");
  expect(result.stdout).toContain("<string>com.voxloom.console</string>");
  expect(result.stdout).toContain("<key>VOXLOOM_DWS_BINARY</key>");
  expect(result.stdout.split("<key>VOXLOOM_DWS_BINARY</key>").length).toBe(2);
  expect(f.calls()).toBe("");
  expect(existsSync(join(f.agents, "com.voxloom.console.plist"))).toBe(false);
  expect(existsSync(join(f.home, "Library", "Logs"))).toBe(false);
  expect(f.run(["--print-plists"], { VOXLOOM_EXECUTOR_LINK_DIR: "nope" }).status).toBe(64);
  expect(f.run(["--print-plists", "--with-knowloom"]).status).toBe(64);
  expect(f.run(["--print-plists", "--remove"]).status).toBe(64);
});

test("T4: bash -n parses the launchd installer", () => {
  expect(spawnSync("bash", ["-n", join(import.meta.dir, "..", "deploy", "launchd", "install.sh")], { encoding: "utf8" }).status).toBe(0);
});

/** A plutil stub that answers the two `-extract` reads the installer makes from the plist XML itself, and records every call. */
function plutilReader(f: ReturnType<typeof fixture>) {
  f.executable("plutil", String.raw`printf "plutil %s\n" "$*" >> "$TEST_CALLS"
if [ "$1" = "-extract" ]; then
  file="$6"
  [ -f "$file" ] || exit 1
  case "$2" in
    EnvironmentVariables.*)
      awk -v k="\${2#EnvironmentVariables.}" '/<key>EnvironmentVariables<\/key>/{e=1} e && index($0,"<key>" k "</key>"){getline; sub(/.*<string>/,""); sub(/<\/string>.*/,""); print; f=1; exit} END{exit f?0:1}' "$file" ;;
    EnvironmentVariables)
      awk '/<key>EnvironmentVariables<\/key>/{e=1;next} e&&/<\/dict>/{exit} e&&/<key>/{k=$0;sub(/.*<key>/,"",k);sub(/<\/key>.*/,"",k);getline;v=$0;sub(/.*<string>/,"",v);sub(/<\/string>.*/,"",v);printf "%s\"%s\":\"%s\"",(n++?",":"{"),k,v} END{print "}"}' "$file" ;;
    *) exit 1 ;;
  esac
fi`.replace('"\\${2#EnvironmentVariables.}"', '"${2#EnvironmentVariables.}"'));
}
const ALL_KEYS = [...Object.keys(trialVars), "VOXLOOM_EXECUTOR_CODE_DIR", "VOXLOOM_PERSONAL_REHEARSAL"];
const wired = { ...trialVars, VOXLOOM_EXECUTOR_CODE_DIR: "/opt/voxloom-agent", VOXLOOM_PERSONAL_REHEARSAL: "1" };

test("rehearsal: VOXLOOM_PERSONAL_REHEARSAL accepts exactly 1 and refuses anything else before writing", () => {
  const f = fixture();
  expect(f.run([], { VOXLOOM_PERSONAL_REHEARSAL: "1" }).status).toBe(0);
  expect(f.plist("com.voxloom.console")).toContain("<key>VOXLOOM_PERSONAL_REHEARSAL</key>\n        <string>1</string>");
  expect(f.plist("com.voxloom.serve")).not.toContain("VOXLOOM_PERSONAL_REHEARSAL");
  for (const value of ["true", "0", "yes", "11", " 1"]) {
    const g = fixture();
    const result = g.run([], { VOXLOOM_PERSONAL_REHEARSAL: value });
    expect({ value, status: result.status }).toEqual({ value, status: 64 });
    expect(result.stderr).toContain("VOXLOOM_PERSONAL_REHEARSAL");
    expect(existsSync(join(g.agents, "com.voxloom.console.plist"))).toBe(false);
    expect(g.calls()).toBe("");
  }
});

test("re-running keeps every wired console key (rehearsal included) that the environment does not supply", () => {
  const f = fixture(); plutilReader(f);
  expect(f.run([], wired).status).toBe(0);
  const first = f.plist("com.voxloom.console");
  for (const key of ALL_KEYS) expect(first).toContain(`<key>${key}</key>`);
  const again = f.run();
  expect(again.status, again.stderr).toBe(0);
  expect(f.plist("com.voxloom.console")).toBe(first);
  expect(again.stderr).toContain("keeping from the existing console plist");
  expect(again.stderr).not.toContain("drop");
  // --print-plists shows the same inherited rendering and still installs nothing.
  const printed = f.run(["--print-plists"]);
  expect(printed.status, printed.stderr).toBe(0);
  for (const key of ALL_KEYS) expect(printed.stdout).toContain(`<key>${key}</key>`);
});

test("an environment value overrides the inherited one, and an empty-but-set variable clears just that key", () => {
  const f = fixture(); plutilReader(f);
  expect(f.run([], wired).status).toBe(0);
  const other = "/opt/other/dws";
  expect(f.run([], { VOXLOOM_DWS_BINARY: other, VOXLOOM_PERSONAL_REHEARSAL: "" }).status).toBe(0);
  const console = f.plist("com.voxloom.console");
  expect(console).toContain(`<string>${other}</string>`);
  expect(console).not.toContain(trialVars.VOXLOOM_DWS_BINARY);
  expect(console).not.toContain("VOXLOOM_PERSONAL_REHEARSAL");
  for (const key of ALL_KEYS.filter((k) => k !== "VOXLOOM_PERSONAL_REHEARSAL")) expect(console).toContain(`<key>${key}</key>`);
});

test("a key the installer does not write is listed in a warning; --reset-console-env drops everything deliberately", () => {
  const f = fixture(); plutilReader(f);
  expect(f.run([], wired).status).toBe(0);
  const path = join(f.agents, "com.voxloom.console.plist");
  writeFileSync(path, readFileSync(path, "utf8").replace("        <key>VOXLOOM_CODING_EXECUTOR</key>", "        <key>MY_MANUAL_KEY</key>\n        <string>keep-me</string>\n        <key>VOXLOOM_CODING_EXECUTOR</key>"));
  const warned = f.run();
  expect(warned.status, warned.stderr).toBe(0);
  expect(warned.stderr).toMatch(/warning: .*would drop.*MY_MANUAL_KEY/u);
  expect(warned.stderr).toContain("--reset-console-env");
  expect(warned.stderr).not.toMatch(/would drop[^\n]*VOXLOOM_DWS_BINARY/u); // the wired keys were kept, so they are not dropped
  expect(f.plist("com.voxloom.console")).not.toContain("MY_MANUAL_KEY");

  writeFileSync(path, readFileSync(path, "utf8").replace("        <key>VOXLOOM_CODING_EXECUTOR</key>", "        <key>MY_MANUAL_KEY</key>\n        <string>keep-me</string>\n        <key>VOXLOOM_CODING_EXECUTOR</key>"));
  const reset = f.run(["--reset-console-env"]);
  expect(reset.status, reset.stderr).toBe(0);
  expect(reset.stderr).toMatch(/--reset-console-env: dropping .*MY_MANUAL_KEY/u);
  for (const key of ALL_KEYS) expect(reset.stderr).toContain(key);
  expect(f.plist("com.voxloom.console")).toBe(baselineConsolePlist(f));
  expect(f.run(["--reset-console-env", "--remove"]).status).toBe(64);
  expect(f.run(["--reset-console-env", "--status"]).status).toBe(64);
});

test("no variables and no existing console plist: byte-identical rendering and a silent installer", () => {
  const f = fixture(); plutilReader(f);
  const result = f.run();
  expect(result.status, result.stderr).toBe(0);
  expect(f.plist("com.voxloom.console")).toBe(baselineConsolePlist(f));
  expect(result.stderr).toBe("");
  expect(f.calls()).not.toContain("-extract");
});
