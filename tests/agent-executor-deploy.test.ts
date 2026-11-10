import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const dir = join(root, "deploy", "agent-executor");
const linux = join(dir, "linux", "install.sh");
const macos = join(dir, "macos", "install.sh");
const updater = join(dir, "linux", "update-code.sh");
const scripts = [join(dir, "common.sh"), linux, updater, join(dir, "linux", "uninstall.sh"), macos, join(dir, "macos", "uninstall.sh")];

function run(script: string, args: string[], kernel?: "Linux" | "Darwin") {
  const platformBin = kernel === undefined ? null : mkdtempSync(join(tmpdir(), "ae-platform-"));
  try {
    // A root-guard probe must pass the earlier OS guard on every test host. The process stays unprivileged.
    if (platformBin !== null) writeFileSync(join(platformBin, "uname"), `#!/bin/sh\nprintf '%s\\n' '${kernel}'\n`, { mode: 0o755 });
    const result = spawnSync("bash", [script, ...args], { encoding: "utf8", env: { PATH: `${platformBin === null ? "" : `${platformBin}:`}${process.env.PATH ?? ""}` } });
    return { status: result.status, out: result.stdout, err: result.stderr };
  } finally { if (platformBin !== null) rmSync(platformBin, { recursive: true, force: true }); }
}
const baseArgs = ["--admin-user", "alice", "--admin-data-root", "/home/alice/.voxloom/data", "--source-binary", "/bin/sh"];
const lines = (text: string) => text.split("\n").map((line) => line.replace(/^\|   /u, "").trim());

describe("agent executor deployment scripts", () => {
  test("system Bash renders paths with spaces without introducing literal quotes", () => {
    const result = spawnSync("/bin/bash", ["-c", 'set -euo pipefail; source "$1"; ae_render "$2" AGENT_USER=voxloom-agent CODE_DIR=/usr/local/lib/voxloom-agent "EXECUTOR_ROOT=/Library/Application Support/VoxLoom/agent" "LINK_DIR=/Library/Application Support/VoxLoom/link" "SECRET_FILE=/Library/Application Support/VoxLoom/agent-secret/link-secret"', "sh", join(dir, "common.sh"), join(dir, "macos", "com.voxloom.agent-executor.plist")], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("<string>/usr/local/lib/voxloom-agent/voxloom</string>");
    expect(result.stdout).toContain("<string>/Library/Application Support/VoxLoom/agent</string>");
    expect(result.stdout).toContain("<string>voxloom-agent</string>");
  });

  test("every script parses with bash -n", () => {
    for (const script of scripts) {
      const result = spawnSync("bash", ["-n", script], { encoding: "utf8" });
      expect({ script, status: result.status, err: result.stderr }).toEqual({ script, status: 0, err: "" });
    }
  });

  const shellcheck = spawnSync("sh", ["-c", "command -v shellcheck"], { encoding: "utf8" }).stdout.trim();
  (shellcheck ? test : test.skip)("shellcheck is clean", () => {
    const result = spawnSync(shellcheck, ["-x", "-S", "warning", ...scripts], { encoding: "utf8" });
    expect(result.stdout).toBe("");
    expect(result.status).toBe(0);
  });

  test("the scripts are executable", () => {
    for (const script of scripts.slice(1)) expect(statSync(script).mode & 0o111).not.toBe(0);
    expect(existsSync(join(dir, "README.md"))).toBe(true);
  });

  test("linux dry-run renders the unit hardening, credential, ExecStart and tmpfiles line", () => {
    const { status, out } = run(linux, [...baseArgs, "--dry-run"]);
    expect(status).toBe(0);
    const text = lines(out);
    for (const expected of [
      "User=voxloom-agent", "Group=voxloom-agent", "SupplementaryGroups=voxloom-link",
      "LoadCredential=link-secret:/etc/voxloom-agent/link-secret",
      "ExecStart=/usr/local/lib/voxloom-agent/voxloom agent-executor --data-dir /var/lib/voxloom-agent --link /run/voxloom-link/executor.sock --secret-file %d/link-secret",
      "Restart=always", "RestartSec=2s", "NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=yes",
      "ReadWritePaths=/var/lib/voxloom-agent", "ReadOnlyPaths=/run/voxloom-link", "PrivateTmp=yes",
      "RestrictSUIDSGID=yes", "ProtectKernelTunables=yes", "ProtectControlGroups=yes", "LockPersonality=yes",
      "UMask=0077", "CapabilityBoundingSet=", "AmbientCapabilities=",
      "d /run/voxloom-link 0750 alice voxloom-link -",
    ]) expect(text).toContain(expected);
    expect(text).toContain("+ groupadd --system voxloom-link");
    expect(text).toContain("+ useradd --system --gid voxloom-agent --home-dir /var/lib/voxloom-agent --no-create-home --shell /usr/sbin/nologin voxloom-agent");
    expect(text).toContain("+ usermod -aG voxloom-link alice");
    expect(text).toContain("+ usermod -aG voxloom-link voxloom-agent");
    expect(text).toContain("+ install -d -m 0700 -o voxloom-agent -g voxloom-agent /var/lib/voxloom-agent");
    // The admin-chosen binary is read AS the admin into a root-created file; root never opens the admin path.
    expect(text).toContain("+ runuser -u alice -- cat -- /bin/sh");
    expect(text).toContain("+ mv -f /usr/local/lib/voxloom-agent/voxloom.new /usr/local/lib/voxloom-agent/voxloom");
    expect(text.some((line) => line.startsWith("+ install -m 0755 -o root -g root /bin/sh"))).toBe(false);
    expect(text).toContain("+ write /etc/voxloom-agent/link-secret (mode 0400, owner root:root)");
    // Admin-owned paths are written as the admin, never by root.
    expect(text).toContain("+ write /home/alice/.voxloom/data/control/executor-link-secret (mode 0600, written as alice)");
    expect(text).toContain("+ runuser -u alice -- mkdir -p -- /home/alice/.voxloom/data/control");
    expect(text).toContain("+ runuser -u alice -- chmod 0700 /home/alice/.voxloom/data/control");
    expect(text).toContain("+ runuser -u alice -- mkdir -p -- /home/alice/.config/systemd/user/voxloom-console.service.d");
    expect(text.some((line) => /^\+ (install|chown|chmod) .*\/home\/alice/u.test(line))).toBe(false);
    expect(text).toContain("+ systemd-tmpfiles --create /etc/tmpfiles.d/voxloom-link.conf");
    expect(text).toContain("+ systemctl enable --now voxloom-agent-executor.service");
    expect(text).toContain("+ write /home/alice/.config/systemd/user/voxloom-console.service.d/executor.conf (mode 0644, written as alice)");
    expect(text).toContain("Environment=VOXLOOM_EXECUTOR_LINK_DIR=/run/voxloom-link");
    expect(text).toContain("Environment=VOXLOOM_EXECUTOR_LINK_GROUP=voxloom-link");
    expect(text).toContain("Environment=VOXLOOM_EXECUTOR_SECRET_FILE=/home/alice/.voxloom/data/control/executor-link-secret");
    expect(text.filter((line) => line.startsWith("+ runuser -u voxloom-agent -- test -r /home/alice/.voxloom/data ")).length).toBe(2);
    expect(text.filter((line) => /^[0-9a-f]{64}$/u.test(line))).toEqual([]);
    expect(out).toContain("<registration secret: 32 random bytes as hex, not shown>");
  });

  test("dry-run output never contains secret material and changes nothing", () => {
    const first = run(linux, [...baseArgs, "--dry-run"]).out;
    const second = run(linux, [...baseArgs, "--dry-run"]).out;
    expect(first).toBe(second);
    for (const secretLine of first.split("\n").filter((line) => line.includes("<registration secret"))) {
      expect(secretLine).toContain("not shown");
    }
  });

  test("linux dry-run renders custom paths and names", () => {
    const { status, out } = run(linux, [
      ...baseArgs, "--dry-run", "--agent-user", "agentx", "--link-group", "linkx", "--executor-root", "/srv/agentx/root",
      "--link-dir", "/run/linkx", "--code-dir", "/opt/agentx/code",
    ]);
    expect(status).toBe(0);
    const text = lines(out);
    expect(text).toContain("User=agentx");
    expect(text).toContain("SupplementaryGroups=linkx");
    expect(text).toContain("ReadWritePaths=/srv/agentx/root");
    expect(text).toContain("ReadOnlyPaths=/run/linkx");
    expect(text).toContain("ExecStart=/opt/agentx/code/voxloom agent-executor --data-dir /srv/agentx/root --link /run/linkx/executor.sock --secret-file %d/link-secret");
    expect(text).toContain("d /run/linkx 0750 alice linkx -");
    expect(text).toContain("Environment=VOXLOOM_EXECUTOR_LINK_GROUP=linkx");
    expect(out).not.toMatch(/@[A-Z_]+@/u);
  });

  test("macOS dry-run renders hidden account, directories, secrets and the LaunchDaemon", () => {
    const { status, out } = run(macos, ["--admin-user", "alice", "--admin-data-root", "/Users/alice/.voxloom", "--source-binary", "/bin/sh", "--dry-run"]);
    expect(status).toBe(0);
    const text = lines(out);
    for (const expected of [
      "<key>UserName</key>", "<string>voxloom-agent</string>", "<key>GroupName</key>", "<key>KeepAlive</key>",
      "<key>StandardErrorPath</key>", "<string>/Library/Application Support/VoxLoom/agent/executor.err.log</string>",
      "<key>ProgramArguments</key>", "<string>/usr/local/lib/voxloom-agent/voxloom</string>", "<string>agent-executor</string>",
      "<string>/Library/Application Support/VoxLoom/link/executor.sock</string>",
      "<string>/Library/Application Support/VoxLoom/agent-secret/link-secret</string>",
      "+ write /Library/LaunchDaemons/com.voxloom.agent-executor.plist (mode 0644, owner root:wheel)",
      "+ launchctl bootstrap system /Library/LaunchDaemons/com.voxloom.agent-executor.plist",
      "+ write /Library/Application Support/VoxLoom/agent-secret/link-secret (mode 0400, owner voxloom-agent:voxloom-agent)",
      // root:wheel 0755: the agent can read its secret file but cannot rename or replace anything in the directory.
      "+ install -d -m 0755 -o root -g wheel /Library/Application\\ Support/VoxLoom/agent-secret",
      "+ write /Users/alice/.voxloom/control/executor-link-secret (mode 0600, written as alice)",
      "+ sudo -n -u alice -- mkdir -p -- /Users/alice/.voxloom/control",
      "+ sudo -n -u alice -- cat -- /bin/sh",
      "+ install -d -m 0700 -o voxloom-agent -g voxloom-agent /Library/Application\\ Support/VoxLoom/agent",
      "+ install -d -m 0750 -o alice -g voxloom-link /Library/Application\\ Support/VoxLoom/link",
      "+ dscl . -create /Users/voxloom-agent IsHidden 1",
      "+ dseditgroup -o edit -a alice -t user voxloom-link",
      "+ mv -f /usr/local/lib/voxloom-agent/voxloom.new /usr/local/lib/voxloom-agent/voxloom",
    ]) expect(text).toContain(expected);
    expect(text).not.toContain("+ install -d -m 0700 -o voxloom-agent -g voxloom-agent /Library/Application\\ Support/VoxLoom/agent-secret");
    expect(text.filter((line) => line.startsWith("+ sudo -u voxloom-agent test -r /Users/alice/.voxloom ")).length).toBe(2);
    expect(out).toContain("<registration secret: 32 random bytes as hex, not shown>");
    expect(out).not.toMatch(/@[A-Z_]+@/u);
  });

  test("uninstall dry-run removes service, code and secrets; the account only with --purge", () => {
    const plain = run(linux, ["--uninstall", "--dry-run", "--admin-user", "alice", "--admin-data-root", "/home/alice/.voxloom/data"]);
    expect(plain.status).toBe(0);
    expect(plain.out).toContain("+ systemctl disable --now voxloom-agent-executor.service");
    expect(plain.out).toContain("+ rm -rf /usr/local/lib/voxloom-agent /etc/voxloom-agent");
    expect(plain.out).not.toContain("userdel");
    expect(plain.out).not.toContain("/var/lib/voxloom-agent\n");
    const purge = run(linux, ["--uninstall", "--purge", "--dry-run"]);
    expect(purge.out).toContain("+ userdel voxloom-agent");
    expect(purge.out).toContain("+ rm -rf /var/lib/voxloom-agent");
    const mac = run(macos, ["--uninstall", "--purge", "--dry-run"]);
    expect(mac.out).toContain("+ launchctl bootout system/com.voxloom.agent-executor");
    expect(mac.out).toContain("+ dscl . -delete /Users/voxloom-agent");
  });

  test("install places the updater and its recorded admin in the root-owned code dir", () => {
    const { out } = run(linux, [...baseArgs, "--dry-run"]);
    const text = lines(out);
    expect(text.some((line) => line.startsWith("+ install -m 0755 -o root -g root ") && line.endsWith("/linux/update-code.sh /usr/local/lib/voxloom-agent/update-code.sh"))).toBe(true);
    expect(text.some((line) => line.startsWith("+ install -m 0644 -o root -g root ") && line.endsWith("/common.sh /usr/local/lib/voxloom-agent/common.sh"))).toBe(true);
    expect(text).toContain("+ write /usr/local/lib/voxloom-agent/admin-user (mode 0644, owner root:root)");
    expect(text).toContain("alice");
    expect(run(linux, [...baseArgs, "--update-code-only", "--dry-run"]).status).toBe(64);
  });

  test("the updater dry-run touches only the code copy and restarts once", () => {
    const { status, out } = run(updater, ["--dry-run", "--source-binary", "/bin/sh"]);
    expect(status).toBe(0);
    const text = lines(out);
    expect(text.some((line) => line.startsWith("+ read /bin/sh as the recorded admin user, never as root"))).toBe(true);
    expect(text.some((line) => line.startsWith("+ runuser -u ") && line.endsWith("-- cat -- /bin/sh"))).toBe(true);
    expect(text.some((line) => line.startsWith("+ install ") && line.includes("/bin/sh"))).toBe(false);
    expect(text).toContain("+ mv -f /usr/local/lib/voxloom-agent/voxloom.new /usr/local/lib/voxloom-agent/voxloom");
    expect(text).toContain("+ write /usr/local/lib/voxloom-agent/voxloom.sha256 (mode 0644, owner root:root)");
    expect(text).toContain("+ systemctl restart voxloom-agent-executor.service");
    expect(out).not.toContain("useradd");
    expect(out).not.toContain("link-secret");
    expect(run(updater, ["--dry-run"]).status).toBe(64);
  });

  test("the updater refuses to run for real without root", () => {
    if (process.getuid?.() === 0) return;
    const result = run(updater, ["--source-binary", "/bin/sh"], "Linux");
    expect(result.status).toBe(77);
    expect(result.err).toContain("must run as root");
  });

  test("deploy-remote calls the root-owned updater, opt-in, never the checkout", () => {
    const deploy = readFileSync(join(root, "scripts", "deploy-remote.sh"), "utf8");
    expect(deploy).toContain('sudo -n /usr/local/lib/voxloom-agent/update-code.sh --source-binary "${REMOTE_BIN}"');
    expect(deploy).toContain('if test -n "${VOXLOOM_REMOTE_EXECUTOR_UPDATE:-}"; then');
    expect(deploy).not.toContain("agent-executor/linux");
  });

  test("missing required arguments and bad values are refused", () => {
    for (const [args, message] of [
      [["--admin-data-root", "/home/alice/d/x", "--dry-run"], "--admin-user is required"],
      [["--admin-user", "alice", "--dry-run"], "--admin-data-root is required"],
      [["--admin-user", "alice", "--admin-data-root", "relative/path", "--dry-run"], "absolute"],
      [["--admin-user", "alice", "--admin-data-root", "/home/alice/d", "--executor-root", "/", "--dry-run"], "two levels"],
      [["--admin-user", "root", "--admin-data-root", "/home/alice/d", "--dry-run"], "root"],
      [["--admin-user", "alice", "--admin-data-root", "/home/alice/d x", "--dry-run"], "spaces"],
      [["--admin-user", "alice", "--admin-data-root", "/home/alice/d", "--bogus"], "unknown argument"],
    ] as Array<[string[], string]>) {
      const result = run(linux, args);
      expect({ args, status: result.status }).toEqual({ args, status: 64 });
      expect(result.err).toContain(message);
    }
    expect(run(macos, ["--dry-run"]).status).toBe(64);
  });

  test("a real (non-dry-run) install refuses without root and touches nothing", () => {
    if (process.getuid?.() === 0) return; // never run an installer as root from tests
    for (const script of [linux, macos]) {
      const result = run(script, baseArgs, script === linux ? "Linux" : "Darwin");
      expect(result.status).toBe(77);
      expect(result.out).toBe("");
      expect(result.err).toContain("must run as root");
    }
    expect(readdirSync(join(dir, "linux")).sort()).toEqual(["install.sh", "uninstall.sh", "update-code.sh", "voxloom-agent-executor.service", "voxloom-link.tmpfiles.conf"]);
  });
});

/**
 * The root-side helpers run as the current user in temp dirs: "root" is the current account (AE_ROOT_USER/GROUP) and
 * ae_as_user is replaced by a logging pass-through, so what is checked is the sequencing and the validation, not
 * privilege itself. Real privilege separation is verified by reading the scripts (see the README).
 */
describe("root-side helpers (scratch probes, no root needed)", () => {
  const common = join(dir, "common.sh");
  const me = spawnSync("id", ["-un"], { encoding: "utf8" }).stdout.trim();
  const myGroup = spawnSync("id", ["-gn"], { encoding: "utf8" }).stdout.trim();
  const temps: string[] = [];
  const scratch = () => { const d = mkdtempSync(join(tmpdir(), "ae-probe-")); temps.push(d); return d; };
  afterAll(() => { for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true }); });

  function bash(script: string, work: string, extraEnv: Record<string, string> = {}) {
    const prelude = `set -euo pipefail
source ${JSON.stringify(common)}
AE_ROOT_USER=${me}; AE_ROOT_GROUP=${myGroup}; AE_ADMIN_USER=${me}; AE_DRY_RUN=0
LOG=${JSON.stringify(join(work, "as.log"))}
ae_as_user() { local u="$1"; shift; printf 'AS:%s %s\\n' "$u" "$*" >>"$LOG"; "$@"; }
`;
    const result = spawnSync("bash", ["-c", prelude + script], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
    return { status: result.status, out: result.stdout, err: result.stderr, log: existsSync(join(work, "as.log")) ? readFileSync(join(work, "as.log"), "utf8") : "" };
  }
  const codeDir = (work: string) => { const d = join(work, "code"); mkdirSync(d, { mode: 0o755 }); chmodSync(d, 0o755); return d; };

  test("refresh copies the source through the admin, hashes the copy, installs 0755 atomically and is idempotent", () => {
    const work = scratch(), code = codeDir(work), src = join(work, "src-bin");
    copyFileSync("/bin/sh", src);
    const first = bash(`ae_refresh_code ${src} ${code}; echo "changed=$AE_CODE_CHANGED sha=$AE_STAGED_SHA"`, work);
    expect(first.err).toBe("");
    const sha = spawnSync("sha256sum", [join(code, "voxloom")], { encoding: "utf8" }).stdout.split(" ")[0];
    expect(first.out).toContain(`changed=1 sha=${sha}`);
    expect(statSync(join(code, "voxloom")).mode & 0o7777).toBe(0o755);
    expect(first.log).toContain(`AS:${me} cat -- ${src}`);
    expect(readdirSync(code)).toEqual(["voxloom"]);
    const again = bash(`ae_refresh_code ${src} ${code}; echo "changed=$AE_CODE_CHANGED"`, work);
    expect(again.out).toContain("changed=0");
    expect(readdirSync(code)).toEqual(["voxloom"]);
  });

  test("the source is only ever opened by the admin runner, so a path swapped to a symlink gains root nothing", () => {
    if (process.getuid?.() === 0) return; // root reads mode 000 files; this probe needs an unprivileged "admin"
    const work = scratch(), code = codeDir(work);
    const secret = join(work, "shadow");
    writeFileSync(secret, "root:x:0\n", { mode: 0o000 });
    const link = join(work, "bin-link");
    symlinkSync(secret, link);
    // The runner stands in for the admin: it cannot read the target, so the staging fails and nothing lands.
    const result = bash(`ae_refresh_code ${link} ${code}`, work);
    expect(result.status).not.toBe(0);
    expect(readdirSync(code)).toEqual([]);
    expect(result.log).toContain(`cat -- ${link}`);
    // The script text must never read the source as root.
    const text = readFileSync(common, "utf8");
    const stage = text.slice(text.indexOf("ae_stage_binary()"), text.indexOf("ae_refresh_code()"));
    expect(stage).not.toMatch(/\binstall\b.*"\$src"/u);
    expect(stage).not.toMatch(/\bcp\b/u);
  });

  test("an empty or non-executable source is refused and leaves the code dir clean", () => {
    const work = scratch(), code = codeDir(work);
    const empty = join(work, "empty"); writeFileSync(empty, "");
    const text = join(work, "text"); writeFileSync(text, "just some words\n");
    for (const bad of [empty, text]) {
      const result = bash(`ae_refresh_code ${bad} ${code}`, work);
      expect({ bad, status: result.status }).toEqual({ bad, status: 1 });
      expect(readdirSync(code)).toEqual([]);
    }
    const script = join(work, "script"); writeFileSync(script, "#!/bin/sh\nexit 0\n");
    expect(bash(`ae_refresh_code ${script} ${code}`, work).status).toBe(0);
  });

  test("a code dir that others can write, or that is not root-owned, is refused", () => {
    const work = scratch(), code = codeDir(work), src = join(work, "src-bin");
    copyFileSync("/bin/sh", src);
    chmodSync(code, 0o775);
    expect(bash(`ae_refresh_code ${src} ${code}`, work).status).toBe(1);
    chmodSync(code, 0o755);
    const foreign = bash(`AE_ROOT_USER=somebody-else; ae_refresh_code ${src} ${code}`, work);
    expect(foreign.status).toBe(1);
    expect(foreign.err).toContain("must be owned by somebody-else");
    expect(readdirSync(code)).toEqual([]);
  });

  test("secrets: written 0400 through a temp file in a closed directory, never in a writable one", () => {
    const work = scratch(), sdir = join(work, "secret-dir");
    mkdirSync(sdir, { mode: 0o755 }); chmodSync(sdir, 0o755);
    const value = "ab".repeat(32);
    const ok = bash(`AE_SECRET=${value}; ae_write_secret ${sdir}/link-secret 0400 ${me} ${myGroup}`, work);
    expect(ok.status).toBe(0);
    expect(readFileSync(join(sdir, "link-secret"), "utf8")).toBe(`${value}\n`);
    expect(statSync(join(sdir, "link-secret")).mode & 0o7777).toBe(0o400);
    expect(readdirSync(sdir)).toEqual(["link-secret"]);
    chmodSync(sdir, 0o777);
    const bad = bash(`AE_SECRET=${value}; ae_write_secret ${sdir}/other 0400 ${me} ${myGroup}`, work);
    expect(bad.status).toBe(1);
    expect(existsSync(join(sdir, "other"))).toBe(false);
  });

  test("an existing secret is reused only when it is a plain file with the expected owner, mode and shape", () => {
    const work = scratch(), sdir = join(work, "secret-dir");
    mkdirSync(sdir, { mode: 0o755 }); chmodSync(sdir, 0o755);
    const value = "cd".repeat(32), file = join(sdir, "link-secret");
    const read = () => bash(`ae_read_existing_secret ${file} ${me} 400`, work);
    writeFileSync(file, `${value}\n`, { mode: 0o400 });
    expect(read()).toMatchObject({ status: 0, out: value });
    expect(bash(`ae_read_existing_secret ${file} someone-else 400`, work).status).toBe(1);
    chmodSync(file, 0o640);
    expect(read().status).toBe(1);
    chmodSync(file, 0o400);
    const real = join(work, "real-secret"); writeFileSync(real, `${value}\n`, { mode: 0o400 });
    rmSync(file); symlinkSync(real, file);
    expect(read().status).toBe(1); // a symlink is never followed, even to a perfect file
    rmSync(file); writeFileSync(file, "not-hex\n", { mode: 0o400 });
    expect(read().status).toBe(1);
    rmSync(file);
    expect(read().status).toBe(1);
  });

  test("a secret directory that is a symlink or foreign is replaced, never adopted", () => {
    const work = scratch(), target = join(work, "elsewhere"), sdir = join(work, "agent-secret");
    mkdirSync(target); writeFileSync(join(target, "link-secret"), "keep\n");
    symlinkSync(target, sdir);
    const result = bash(`ae_secure_root_dir ${sdir} 0755; echo reset=$AE_DIR_RESET`, work);
    expect(result.status).toBe(0);
    expect(result.out).toContain("reset=1");
    expect(statSync(sdir).isDirectory()).toBe(true);
    expect(spawnSync("test", ["-L", sdir]).status).toBe(1);
    expect(readdirSync(sdir)).toEqual([]);
    expect(readFileSync(join(target, "link-secret"), "utf8")).toBe("keep\n"); // the symlink target was not touched
    expect(bash(`ae_secure_root_dir ${sdir} 0755; echo reset=$AE_DIR_RESET`, work).out).toContain("reset=0");
  });

  test("admin-side writes go through the admin runner; the secret value never reaches an argument list", () => {
    const work = scratch(), control = join(work, "data", "control");
    mkdirSync(join(work, "data"));
    const value = "ef".repeat(32);
    const result = bash(`ae_admin_private_dir ${control}
AE_SECRET=${value}; ae_admin_write_secret ${control}/executor-link-secret 0600
ae_admin_write_file ${control}/note.conf 0644 "line one"`, work);
    expect(result.err).toBe("");
    expect(result.status).toBe(0);
    expect(statSync(control).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(control, "executor-link-secret"), "utf8")).toBe(`${value}\n`);
    expect(statSync(join(control, "executor-link-secret")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(control, "note.conf"), "utf8")).toBe("line one\n");
    expect(statSync(join(control, "note.conf")).mode & 0o777).toBe(0o644);
    expect(readdirSync(control).sort()).toEqual(["executor-link-secret", "note.conf"]);
    expect(result.log).toContain("mkdir -p --");
    expect(result.log).not.toContain(value);
  });
});

describe("T4 trial wiring", () => {
  const macArgs = ["--admin-user", "alice", "--admin-data-root", "/Users/alice/.voxloom", "--source-binary", "/bin/sh"];
  const plist = "/Users/alice/Library/LaunchAgents/com.voxloom.console.plist";
  const dws = ["--dws-binary", "/Users/alice/bin/dws", "--dws-sha256", "ab".repeat(32), "--provider-sandbox", "required"];

  test("macOS without --wire-console keeps printing the instructions and touches no console plist", () => {
    const { status, out } = run(macos, [...macArgs, "--dry-run"]);
    expect(status).toBe(0);
    expect(out).toContain("Add these to the environment of the admin console");
    expect(out).not.toContain("PlistBuddy");
    expect(out).not.toContain("cp -p");
  });

  test("macOS --dry-run --wire-console backs up, edits as the admin, and prints the reload commands", () => {
    const { status, out } = run(macos, [...macArgs, "--dry-run", "--wire-console", ...dws]);
    expect(status).toBe(0);
    const text = lines(out);
    expect(text.some((l) => new RegExp(`^\\+ sudo -n -u alice -- cp -p -- ${plist.replaceAll("/", "\\/")} \\S*com\\.voxloom\\.console\\.plist\\.bak\\.\\d{8}`, "u").test(l))).toBe(true);
    for (const [key, value] of [
      ["VOXLOOM_EXECUTOR_LINK_DIR", "/Library/Application Support/VoxLoom/link"],
      ["VOXLOOM_EXECUTOR_LINK_GROUP", "voxloom-link"],
      ["VOXLOOM_EXECUTOR_SECRET_FILE", "/Users/alice/.voxloom/control/executor-link-secret"],
      ["VOXLOOM_DWS_BINARY", "/Users/alice/bin/dws"],
      ["VOXLOOM_DWS_SHA256", "ab".repeat(32)],
      ["VOXLOOM_PERSONAL_PROVIDER_SANDBOX", "required"],
    ]) {
      const line = text.find((l) => l.startsWith("+ sudo -n -u alice -- /usr/libexec/PlistBuddy") && l.includes(`:EnvironmentVariables:${key}`));
      expect({ key, line: Boolean(line) }).toEqual({ key, line: true });
      expect(line!.replaceAll("\\", "")).toContain(value as string);
    }
    expect(text.some((l) => l.startsWith("+ sudo -n -u alice -- plutil -lint"))).toBe(true);
    expect(out).toContain("launchctl bootout gui/");
    expect(out).toContain("/com.voxloom.console");
    expect(out).toContain("launchctl bootstrap gui/");
    expect(out).toContain("deploy/launchd/install.sh");
    expect(out).toContain("VOXLOOM_EXECUTOR_SECRET_FILE=");
    // Root never writes the admin-owned plist directly, and no secret material is printed.
    expect(text.some((l) => l.startsWith("+ PlistBuddy") || l.startsWith("+ /usr/libexec/PlistBuddy") || l.startsWith("+ cp "))).toBe(false);

  });

  test("--wire-console without DWS options sets only the three executor variables", () => {
    const { status, out } = run(macos, [...macArgs, "--dry-run", "--wire-console"]);
    expect(status).toBe(0);
    expect(out.match(/PlistBuddy/gu)?.length).toBeGreaterThanOrEqual(3);
    expect(out).not.toContain("VOXLOOM_DWS_BINARY");
    expect(out).not.toContain("VOXLOOM_PERSONAL_PROVIDER_SANDBOX");
  });

  test("--unwire-console and uninstall with an admin user remove the keys as the admin", () => {
    for (const args of [["--unwire-console", "--admin-user", "alice", "--admin-home", "/Users/alice", "--dry-run"], ["--uninstall", "--admin-user", "alice", "--admin-home", "/Users/alice", "--dry-run"]]) {
      const { status, out } = run(macos, args);
      expect(status).toBe(0);
      for (const key of ["VOXLOOM_EXECUTOR_LINK_DIR", "VOXLOOM_EXECUTOR_LINK_GROUP", "VOXLOOM_EXECUTOR_SECRET_FILE", "VOXLOOM_DWS_BINARY", "VOXLOOM_DWS_SHA256", "VOXLOOM_PERSONAL_PROVIDER_SANDBOX", "VOXLOOM_PERSONAL_REHEARSAL"]) {
        expect(out).toMatch(new RegExp(`sudo -n -u alice -- /usr/libexec/PlistBuddy .*Delete.*EnvironmentVariables:${key}`, "u"));
      }
      expect(out).toContain("launchctl bootstrap gui/");
    }
    expect(run(macos, ["--unwire-console", "--dry-run"]).status).toBe(64);
  });

  test("Linux drop-in gains the DWS variables only when passed", () => {
    const plain = run(linux, [...baseArgs, "--dry-run"]).out;
    expect(plain).not.toContain("VOXLOOM_DWS");
    expect(plain).not.toContain("VOXLOOM_PERSONAL_PROVIDER_SANDBOX");
    const { status, out } = run(linux, [...baseArgs, "--dry-run", ...dws.map((v) => v.replace("/Users/alice", "/home/alice"))]);
    expect(status).toBe(0);
    const text = lines(out);
    expect(text).toContain("Environment=VOXLOOM_DWS_BINARY=/home/alice/bin/dws");
    expect(text).toContain(`Environment=VOXLOOM_DWS_SHA256=${"ab".repeat(32)}`);
    expect(text).toContain("Environment=VOXLOOM_PERSONAL_PROVIDER_SANDBOX=required");
    expect(text).toContain("Environment=VOXLOOM_EXECUTOR_SECRET_FILE=/home/alice/.voxloom/data/control/executor-link-secret");
  });

  test("Linux refuses macOS-only flags and both platforms validate the new options", () => {
    expect(run(linux, [...baseArgs, "--dry-run", "--wire-console"]).status).toBe(64);
    expect(run(linux, [...baseArgs, "--dry-run", "--unwire-console"]).status).toBe(64);
    for (const script of [linux, macos]) {
      for (const bad of [["--dws-binary", "dws"], ["--dws-binary", "/x/../y/dws"], ["--dws-sha256", "xyz"], ["--dws-sha256", "AB".repeat(32)], ["--provider-sandbox", "optional"], ["--provider-sandbox", ""]]) {
        const result = run(script, [...baseArgs, "--dry-run", ...bad]);
        expect({ script, bad, status: result.status }).toEqual({ script, bad, status: 64 });
      }
    }
  });

  test("bash -n parses every touched script", () => {
    for (const script of [...scripts, join(root, "deploy", "launchd", "install.sh")]) {
      expect(spawnSync("bash", ["-n", script], { encoding: "utf8" }).status).toBe(0);
    }
  });

  const temps: string[] = [];
  afterAll(() => { for (const t of temps) rmSync(t, { recursive: true, force: true }); });

  // Real mode on a Linux host: stub uname/id/sudo/PlistBuddy/plutil, exercise only the wire step.
  function rig() {
    const base = mkdtempSync(join(tmpdir(), "voxloom-wire-"));
    temps.push(base);
    const bin = join(base, "bin");
    const agents = join(base, "home", "Library", "LaunchAgents");
    mkdirSync(bin, { recursive: true });
    mkdirSync(agents, { recursive: true });
    const log = join(base, "calls");
    const stub = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    stub("uname", 'echo Darwin');
    stub("id", `if [[ "$1" == "-u" && $# -eq 1 ]]; then echo 0; elif [[ "$1" == "-u" ]]; then echo 501; else exec /usr/bin/id "$@"; fi`);
    stub("sudo", `echo "sudo $*" >> "${log}"; shift; shift; shift; shift; exec "$@"`);
    stub("plutil", `echo "plutil $*" >> "${log}"`);
    // State lives in the plist file itself as KEY=VALUE lines below a [env] marker.
    stub("PlistBuddy", `
file="\${@: -1}"; cmd="$2"; echo "PlistBuddy $cmd" >> "${log}"
case "$cmd" in
  "Print :EnvironmentVariables:"*) key="\${cmd#Print :EnvironmentVariables:}"; grep -E "^$key=" "$file" | head -1 | cut -d= -f2- | grep . ;;
  "Print :EnvironmentVariables") grep -q '^\\[env\\]' "$file" ;;
  "Add :EnvironmentVariables dict") echo '[env]' >> "$file" ;;
  "Add :EnvironmentVariables:"*) rest="\${cmd#Add :EnvironmentVariables:}"; key="\${rest%% *}"; val="\${rest#* string }"; val="\${val#\\"}"; val="\${val%\\"}"; grep -qE "^$key=" "$file" && exit 1; echo "$key=$val" >> "$file" ;;
  "Set :EnvironmentVariables:"*) rest="\${cmd#Set :EnvironmentVariables:}"; key="\${rest%% *}"; val="\${rest#* }"; val="\${val#\\"}"; val="\${val%\\"}"; grep -qE "^$key=" "$file" || exit 1; sed -i.x "s|^$key=.*|$key=$val|" "$file" ;;
  "Delete :EnvironmentVariables:"*) key="\${cmd#Delete :EnvironmentVariables:}"; grep -qE "^$key=" "$file" || exit 1; sed -i.x "/^$key=/d" "$file" ;;
  *) exit 2 ;;
esac`);
    const me = spawnSync("/usr/bin/id", ["-un"], { encoding: "utf8" }).stdout.trim();
    const file = join(agents, "com.voxloom.console.plist");
    const exec = (args: string[]) => {
      const r = spawnSync("bash", [macos, "--admin-user", me, "--admin-home", join(base, "home"), "--admin-data-root", "/Users/alice/.voxloom", ...args], {
        encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, AE_PLISTBUDDY: join(bin, "PlistBuddy") }, timeout: 5_000,
      });
      return { status: r.status, out: r.stdout, err: r.stderr };
    };
    return { base, me, file, exec, log: () => (existsSync(log) ? readFileSync(log, "utf8") : ""), backups: () => readdirSync(agents).filter((n) => n.includes(".bak.")) };
  }

  test("real wiring (stubbed tools): backs up once, sets the keys, is idempotent, and unwire removes them", () => {
    if (process.getuid?.() === 0) return;
    const r = rig();
    writeFileSync(r.file, "[env]\nPATH=/usr/bin\n");
    const first = r.exec(["--wire-console-only", ...dws]);
    expect(first.status, first.err).toBe(0);
    const body = readFileSync(r.file, "utf8");
    expect(body).toContain("PATH=/usr/bin");
    expect(body).toContain("VOXLOOM_EXECUTOR_LINK_GROUP=voxloom-link");
    expect(body).toContain("VOXLOOM_EXECUTOR_SECRET_FILE=/Users/alice/.voxloom/control/executor-link-secret");
    expect(body).toContain("VOXLOOM_DWS_BINARY=/Users/alice/bin/dws");
    expect(r.backups().length).toBe(1);
    expect(readFileSync(join(r.file, "..", r.backups()[0]!), "utf8")).toBe("[env]\nPATH=/usr/bin\n");
    expect(first.out).toContain("launchctl bootstrap gui/");
    expect(r.log()).toContain("plutil -lint");
    // Second run: nothing changes, no new backup.
    const second = r.exec(["--wire-console-only", ...dws]);
    expect(second.status, second.err).toBe(0);
    expect(r.backups().length).toBe(1);
    expect(readFileSync(r.file, "utf8")).toBe(body);
    // A changed value is updated in place and backed up again.
    const third = r.exec(["--wire-console-only", "--provider-sandbox", "required", "--dws-binary", "/Users/alice/bin/dws2", "--dws-sha256", "cd".repeat(32)]);
    expect(third.status, third.err).toBe(0);
    expect(readFileSync(r.file, "utf8")).toContain("VOXLOOM_DWS_BINARY=/Users/alice/bin/dws2");
    // The rehearsal flag is written by deploy/launchd/install.sh, never by wiring, but unwire removes it with the rest.
    expect(readFileSync(r.file, "utf8")).not.toContain("VOXLOOM_PERSONAL_REHEARSAL");
    writeFileSync(r.file, readFileSync(r.file, "utf8") + "VOXLOOM_PERSONAL_REHEARSAL=1\n");
    // Unwire removes only the managed keys.
    const gone = r.exec(["--unwire-console"]);
    expect(gone.status, gone.err).toBe(0);
    expect(readFileSync(r.file, "utf8")).toBe("[env]\nPATH=/usr/bin\n");
  }, 20_000); // Four bounded script invocations; the aggregate is longer than Bun's 5-second unit-test default.

  test("real wiring without the plist prints how to generate it and changes nothing", () => {
    if (process.getuid?.() === 0) return;
    const r = rig();
    const result = r.exec(["--wire-console-only", ...dws]);
    expect(result.status).toBe(0);
    expect(result.out).toContain("deploy/launchd/install.sh");
    expect(result.out).toContain("VOXLOOM_DWS_SHA256=");
    expect(existsSync(r.file)).toBe(false);
    expect(r.log()).not.toContain("PlistBuddy");
  });
});
