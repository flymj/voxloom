import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const dir = join(root, "deploy", "agent-executor");
const linux = join(dir, "linux", "install.sh");
const macos = join(dir, "macos", "install.sh");
const updater = join(dir, "linux", "update-code.sh");
const scripts = [join(dir, "common.sh"), linux, updater, join(dir, "linux", "uninstall.sh"), macos, join(dir, "macos", "uninstall.sh")];

function run(script: string, args: string[]) {
  const result = spawnSync("bash", [script, ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
  return { status: result.status, out: result.stdout, err: result.stderr };
}
const baseArgs = ["--admin-user", "alice", "--admin-data-root", "/home/alice/.voxloom/data", "--source-binary", "/bin/sh"];
const lines = (text: string) => text.split("\n").map((line) => line.replace(/^\|   /u, "").trim());

describe("agent executor deployment scripts", () => {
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
    expect(text).toContain("+ install -d -m 0700 -o voxloom-agent -g voxloom-agent /var/lib/voxloom-agent");
    expect(text).toContain("+ install -m 0755 -o root -g root /bin/sh /usr/local/lib/voxloom-agent/voxloom.new");
    expect(text).toContain("+ write /etc/voxloom-agent/link-secret (mode 0400, owner root:root)");
    expect(text).toContain("+ write /home/alice/.voxloom/data/control/executor-link-secret (mode 0600, owner alice:alice)");
    expect(text).toContain("+ install -d -m 0700 -o alice -g alice /home/alice/.voxloom/data/control");
    expect(text).toContain("+ systemd-tmpfiles --create /etc/tmpfiles.d/voxloom-link.conf");
    expect(text).toContain("+ systemctl enable --now voxloom-agent-executor.service");
    expect(text).toContain("+ write /home/alice/.config/systemd/user/voxloom-console.service.d/executor.conf (mode 0644, owner alice:alice)");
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
      "+ write /Users/alice/.voxloom/control/executor-link-secret (mode 0600, owner alice:staff)",
      "+ install -d -m 0700 -o voxloom-agent -g voxloom-agent /Library/Application\\ Support/VoxLoom/agent",
      "+ install -d -m 0750 -o alice -g voxloom-link /Library/Application\\ Support/VoxLoom/link",
      "+ dscl . -create /Users/voxloom-agent IsHidden 1",
      "+ dseditgroup -o edit -a alice -t user voxloom-link",
      "+ install -m 0755 -o root -g wheel /bin/sh /usr/local/lib/voxloom-agent/voxloom.new",
    ]) expect(text).toContain(expected);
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
    expect(text.some((line) => line.startsWith("+ verify /bin/sh is a regular file (not a symlink) owned by root or the recorded admin user"))).toBe(true);
    expect(text).toContain("+ install -m 0755 -o root -g root /bin/sh /usr/local/lib/voxloom-agent/voxloom.new");
    expect(text).toContain("+ mv -f /usr/local/lib/voxloom-agent/voxloom.new /usr/local/lib/voxloom-agent/voxloom");
    expect(text).toContain("+ write /usr/local/lib/voxloom-agent/voxloom.sha256 (mode 0644, owner root:root)");
    expect(text).toContain("+ systemctl restart voxloom-agent-executor.service");
    expect(out).not.toContain("useradd");
    expect(out).not.toContain("link-secret");
    expect(run(updater, ["--dry-run"]).status).toBe(64);
  });

  test("the updater refuses to run for real without root", () => {
    if (process.getuid?.() === 0) return;
    const result = run(updater, ["--source-binary", "/bin/sh"]);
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
      const result = run(script, baseArgs);
      expect(result.status).toBe(77);
      expect(result.out).toBe("");
      // The macOS script on a non-Darwin host refuses even earlier, with the same exit code.
      expect(result.err).toMatch(script === linux ? /must run as root/u : /must run as root|for macOS/u);
    }
    expect(readdirSync(join(dir, "linux")).sort()).toEqual(["install.sh", "uninstall.sh", "update-code.sh", "voxloom-agent-executor.service", "voxloom-link.tmpfiles.conf"]);
  });
});
