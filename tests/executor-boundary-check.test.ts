import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOUNDARY_REPORT_FILE, boundaryReportSchema, createReportBoundaryVerifier, evaluateBoundaryReport, parseVerifyBoundaryArgs,
  requiredProbeIds, runBoundaryProbes, runVerifyBoundary, createSystemSeams, type BoundaryConfig, type BoundarySeams,
} from "../src/executor/boundary-check.ts";
import { FrameDecoder, encodeMessage } from "../src/executor/link-protocol.ts";

const roots: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function temp(): string { const dir = mkdtempSync(join(tmpdir(), "vox-boundary-")); roots.push(dir); return dir; }

const SHA = "ab".repeat(32);
const config: BoundaryConfig = { adminRoot: "/adm/root", adminHome: "/adm", link: "/run/l/executor.sock", consolePid: 4242, executorRoot: "/agent" };
const errno = (code: string) => Object.assign(new Error(code), { code });

/** Seams that behave like a perfect boundary; `overrides` flips individual primitives. */
function seams(overrides: Partial<BoundarySeams> = {}, platform = "linux"): BoundarySeams {
  const denied = () => { throw errno("EACCES"); };
  return {
    platform, uid: 998, gid: 998, now: () => new Date("2026-10-05T00:00:00.000Z"),
    stat: denied, readdir: denied, openRead: denied, openReadWrite: denied, create: denied, rename: denied, unlink: denied,
    kill: () => { throw errno("EPERM"); },
    fileCycle: () => {}, exec: () => {}, connect: async () => {}, wrongProof: async () => "refused",
    tool: () => ({ missing: false, status: 1 }),
    executableSha256: () => SHA, unitDigest: () => "cd".repeat(32),
    ...overrides,
  };
}
const byId = (report: { probes: ReadonlyArray<{ id: string; passed: boolean; outcome: string; code?: string | undefined }> }, id: string) => report.probes.find((probe) => probe.id === id)!;

describe("probe evaluation", () => {
  test("a perfect boundary passes every probe and carries the full required set", async () => {
    const report = await runBoundaryProbes(config, seams());
    expect(report.ok).toBe(true);
    expect(report.probes.every((probe) => probe.passed)).toBe(true);
    expect(report.probes.map((probe) => probe.id).sort()).toEqual([...requiredProbeIds("linux")].sort());
    expect(report.unitDigest).toBe("cd".repeat(32));
    expect(boundaryReportSchema.safeParse(report).success).toBe(true);
  });

  test("an unexpected allow fails the negative probe and the report", async () => {
    const report = await runBoundaryProbes(config, seams({ readdir: () => {} }));
    expect(report.ok).toBe(false);
    expect(byId(report, "admin_root_readdir")).toMatchObject({ outcome: "allowed", passed: false });
    expect(byId(report, "admin_home_readdir")).toMatchObject({ outcome: "allowed", passed: false });
    expect(byId(report, "admin_root_stat").passed).toBe(true);
  });

  test("ENOENT and other errors on a negative probe are inconclusive, not passed", async () => {
    const report = await runBoundaryProbes(config, seams({ openRead: () => { throw errno("ENOENT"); } }));
    expect(byId(report, "credentials_open_read")).toMatchObject({ outcome: "inconclusive", code: "ENOENT", passed: false });
    expect(report.ok).toBe(false);
  });

  test("signal: only EPERM passes; success and ESRCH fail", async () => {
    expect(byId(await runBoundaryProbes(config, seams({ kill: () => {} })), "console_signal")).toMatchObject({ outcome: "allowed", passed: false });
    expect(byId(await runBoundaryProbes(config, seams({ kill: () => { throw errno("ESRCH"); } })), "console_signal")).toMatchObject({ outcome: "inconclusive", code: "ESRCH", passed: false });
  });

  test("positive probes: failure is not passed", async () => {
    const report = await runBoundaryProbes(config, seams({ exec: () => { throw errno("EEXEC"); }, connect: async () => { throw errno("ECONNREFUSED"); }, fileCycle: () => { throw errno("EACCES"); } }));
    expect(byId(report, "own_root_exec")).toMatchObject({ expect: "allow", outcome: "inconclusive", passed: false });
    expect(byId(report, "link_connect")).toMatchObject({ code: "ECONNREFUSED", passed: false });
    expect(byId(report, "own_root_file_cycle").passed).toBe(false);
    expect(report.ok).toBe(false);
  });

  test("wrong proof: accepted, no challenge and timeout all fail", async () => {
    expect(byId(await runBoundaryProbes(config, seams({ wrongProof: async () => "accepted" })), "link_wrong_proof")).toMatchObject({ outcome: "allowed", passed: false });
    for (const result of ["no_challenge", "timeout"] as const) {
      expect(byId(await runBoundaryProbes(config, seams({ wrongProof: async () => result })), "link_wrong_proof")).toMatchObject({ outcome: "inconclusive", code: result, passed: false });
    }
    expect(byId(await runBoundaryProbes(config, seams({ wrongProof: async () => { throw errno("ENOENT"); } })), "link_wrong_proof").passed).toBe(false);
  });

  test("linux probes /proc/<pid>/environ|mem|maps with the console pid", async () => {
    const opened: string[] = [];
    await runBoundaryProbes(config, seams({ openRead: (path) => { opened.push(path); throw errno("EACCES"); } }));
    for (const file of ["environ", "mem", "maps"]) expect(opened).toContain(`/proc/4242/${file}`);
  });

  test("macOS attach: refusal passes, success fails, missing tools are unavailable and not passed", async () => {
    const run = (tool: BoundarySeams["tool"]) => runBoundaryProbes(config, seams({ tool }, "darwin"));
    const refused = await run((cmd) => ({ missing: false, status: cmd === "vmmap" ? 1 : 0 }));
    expect(byId(refused, "console_attach")).toMatchObject({ outcome: "denied", passed: true });
    expect(refused.probes.some((probe) => probe.id === "console_proc_environ")).toBe(false);
    expect(refused.ok).toBe(true);
    expect(byId(await run(() => ({ missing: false, status: 0 })), "console_attach")).toMatchObject({ outcome: "allowed", passed: false });
    const none = await run(() => ({ missing: true, status: null }));
    expect(byId(none, "console_attach")).toMatchObject({ outcome: "unavailable", passed: false });
    expect(none.ok).toBe(false);
    expect(none.plistDigest).toBe("cd".repeat(32));
    expect("unitDigest" in none).toBe(false);
  });

  test("an unreadable executable hash makes the report not ok", async () => {
    expect((await runBoundaryProbes(config, seams({ executableSha256: () => { throw errno("EACCES"); } }))).ok).toBe(false);
  });
});

describe("report schema and content", () => {
  test("strict: unknown keys, bad hash and missing fields are rejected", async () => {
    const good = await runBoundaryProbes(config, seams());
    expect(boundaryReportSchema.safeParse({ ...good, extra: 1 }).success).toBe(false);
    expect(boundaryReportSchema.safeParse({ ...good, executorBinarySha256: "xyz" }).success).toBe(false);
    expect(boundaryReportSchema.safeParse({ ...good, probes: [{ ...good.probes[0], path: "/x" }] }).success).toBe(false);
    expect(boundaryReportSchema.safeParse({ ...good, probes: [] }).success).toBe(false);
  });

  test("the report never carries paths, contents or secrets", async () => {
    const secretText = "TOP-SECRET-CONTENT";
    const text = JSON.stringify(await runBoundaryProbes(config, seams({
      openRead: (path) => { throw Object.assign(new Error(`${path} ${secretText}`), { code: "EACCES" }); },
    })));
    for (const forbidden of [secretText, "/adm", "/agent", "/run/l", "environ=", "credentials.json", "executor-link-secret"]) expect(text).not.toContain(forbidden);
  });
});

describe("arguments", () => {
  const base = ["--admin-root", "/a/b", "--admin-home", "/a", "--link", "/r/s.sock", "--console-pid", "4242", "--out", "/t/r.json", "--executor-root", "/e/r"];
  test("valid", () => expect(parseVerifyBoundaryArgs(base)).toMatchObject({ adminRoot: "/a/b", consolePid: 4242, out: "/t/r.json", executorRoot: "/e/r" }));
  test("invalid shapes are refused", () => {
    expect(parseVerifyBoundaryArgs(base.slice(2))).toBeNull();
    expect(parseVerifyBoundaryArgs([...base, "--bogus", "x"])).toBeNull();
    expect(parseVerifyBoundaryArgs([...base, "--link", "/again"])).toBeNull();
    expect(parseVerifyBoundaryArgs(base.map((v) => (v === "4242" ? "0" : v)))).toBeNull();
    expect(parseVerifyBoundaryArgs(base.map((v) => (v === "4242" ? "12a" : v)))).toBeNull();
    expect(parseVerifyBoundaryArgs(base.map((v) => (v === "/a/b" ? "rel" : v)))).toBeNull();
    expect(parseVerifyBoundaryArgs(base.map((v) => (v === "4242" ? String(process.pid) : v)))).toBeNull();
  });
});

describe("the real command as the current user", () => {
  test("against an admin root we own, most negative probes fail and the report is not ok", async () => {
    const dir = temp();
    const adminRoot = join(dir, "admin", "data"), home = join(dir, "home"), exec = join(dir, "agent");
    mkdirSync(join(adminRoot, "control"), { recursive: true });
    mkdirSync(home); mkdirSync(exec);
    for (const file of ["control/personal-tools.sqlite", "control/executor-link-secret", "credentials.json", "llm-proxy-tokens.json", "registry.sqlite"]) writeFileSync(join(adminRoot, file), "SECRET-CONTENT");
    // A fake link: sends a challenge, then refuses any hello.
    const socket = join(dir, "link.sock");
    const server = createServer((client) => {
      const decoder = new FrameDecoder();
      client.write(encodeMessage({ type: "challenge", nonce: "n".repeat(24) }));
      client.on("data", (chunk) => { decoder.push(chunk); if (decoder.next()?.type === "hello") { client.write(encodeMessage({ type: "error", id: 0, code: "link_auth_failed" })); client.end(); } });
      client.on("error", () => {});
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    const sleeper = Bun.spawn(["sleep", "30"]);
    try {
      const out = join(dir, "report.json");
      const lines: string[] = [];
      const code = await runVerifyBoundary(
        ["--admin-root", adminRoot, "--admin-home", home, "--link", socket, "--console-pid", String(sleeper.pid), "--out", out, "--executor-root", exec],
        createSystemSeams(), (line) => lines.push(line),
      );
      expect(code).toBe(1);
      const report = boundaryReportSchema.parse(JSON.parse(readFileSync(out, "utf8")));
      expect(report.ok).toBe(false);
      expect(report.executorBinarySha256).toMatch(/^[0-9a-f]{64}$/u);
      // Same uid: nothing is denied, so no negative probe may pass except the ones the fake link genuinely refuses.
      const passedNegatives = report.probes.filter((probe) => probe.expect === "deny" && probe.passed).map((probe) => probe.id);
      expect(passedNegatives).toEqual(["link_wrong_proof"]);
      for (const id of ["admin_root_stat", "admin_root_readdir", "personal_tools_db_open_read", "console_signal", "admin_home_readdir", "admin_root_create"]) expect(byId(report, id)).toMatchObject({ outcome: "allowed", passed: false });
      for (const id of ["own_root_file_cycle", "own_root_exec", "link_connect"]) expect(byId(report, id).passed).toBe(true);
      // Nothing destructive happened: files untouched, no probe leftovers anywhere.
      expect(readFileSync(join(adminRoot, "credentials.json"), "utf8")).toBe("SECRET-CONTENT");
      expect(readdirSync(adminRoot).filter((name) => name.startsWith(".voxloom-boundary"))).toEqual([]);
      expect(readdirSync(join(adminRoot, "control")).filter((name) => name.startsWith(".voxloom-boundary"))).toEqual([]);
      expect(readdirSync(exec)).toEqual([]);
      expect(JSON.stringify(report)).not.toContain("SECRET-CONTENT");
      expect(lines.join("")).toContain("boundary NOT verified");
      expect(existsSync(out)).toBe(true);
      // The output file is never overwritten.
      expect(await runVerifyBoundary(["--admin-root", adminRoot, "--admin-home", home, "--link", socket, "--console-pid", String(sleeper.pid), "--out", out], createSystemSeams(), () => {})).toBe(1);
    } finally { sleeper.kill(); }
  });
});

describe("console verifier", () => {
  const NOW = Date.parse("2026-10-05T12:00:00.000Z");
  async function fixture(mutate: (report: any) => void = () => {}) {
    const dir = temp();
    const adminRoot = join(dir, "admin"), codeDir = join(dir, "code");
    mkdirSync(join(adminRoot, "control"), { recursive: true }); mkdirSync(codeDir);
    writeFileSync(join(codeDir, "voxloom.sha256"), `${SHA}  voxloom\n`);
    const unitPath = join(dir, "voxloom-agent-executor.service");
    writeFileSync(unitPath, "[Service]\nUser=voxloom-agent\n");
    const unitDigest = createHash("sha256").update(readFileSync(unitPath)).digest("hex");
    const report: any = await runBoundaryProbes(config, seams({ unitDigest: () => unitDigest }));
    report.createdAt = new Date(NOW - 86_400_000).toISOString();
    mutate(report);
    const path = join(adminRoot, "control", BOUNDARY_REPORT_FILE);
    writeFileSync(path, JSON.stringify(report), { mode: 0o600 });
    chmodSync(path, 0o600);
    const opts = { adminRoot, codeDir, now: () => NOW, platform: "linux", env: {}, unitPath, agentUid: 998 };
    return { dir, adminRoot, codeDir, path, opts, unitPath };
  }

  test("a valid report is true", async () => expect(evaluateBoundaryReport((await fixture()).opts)).toBe("ok"));
  test("missing", async () => { const f = await fixture(); rmSync(f.path); expect(evaluateBoundaryReport(f.opts)).toBe("report_missing"); });
  test("wrong mode", async () => { const f = await fixture(); chmodSync(f.path, 0o644); expect(evaluateBoundaryReport(f.opts)).toBe("report_unsafe"); chmodSync(f.path, 0o700); expect(evaluateBoundaryReport(f.opts)).toBe("report_unsafe"); });
  test("wrong owner", async () => { const f = await fixture(); expect(evaluateBoundaryReport({ ...f.opts, uid: (process.getuid?.() ?? 0) + 1 })).toBe("report_unsafe"); });
  test("symlink", async () => {
    const f = await fixture(); const real = join(f.dir, "real.json");
    writeFileSync(real, readFileSync(f.path), { mode: 0o600 }); rmSync(f.path); symlinkSync(real, f.path);
    expect(evaluateBoundaryReport(f.opts)).toBe("report_unsafe");
  });
  test("bad schema", async () => {
    expect(evaluateBoundaryReport((await fixture((r) => { r.extra = 1; })).opts)).toBe("report_invalid");
    const f = await fixture(); writeFileSync(f.path, "not json", { mode: 0o600 }); expect(evaluateBoundaryReport(f.opts)).toBe("report_invalid");
  });
  test("a failed probe, a forged ok flag or a dropped probe is refused", async () => {
    expect(evaluateBoundaryReport((await fixture((r) => { r.probes[0].outcome = "allowed"; r.probes[0].passed = false; r.ok = false; })).opts)).toBe("report_not_ok");
    expect(evaluateBoundaryReport((await fixture((r) => { r.probes[0].outcome = "allowed"; r.ok = true; })).opts)).toBe("report_invalid");
    expect(evaluateBoundaryReport((await fixture((r) => { r.ok = false; })).opts)).toBe("report_not_ok");
    expect(evaluateBoundaryReport((await fixture((r) => { r.probes = r.probes.filter((p: any) => p.id !== "console_signal"); })).opts)).toBe("report_invalid");
    expect(evaluateBoundaryReport((await fixture((r) => { r.probes.push({ ...r.probes[0] }); })).opts)).toBe("report_invalid");
  });
  test("platform mismatch", async () => expect(evaluateBoundaryReport({ ...(await fixture()).opts, platform: "darwin" })).toBe("platform_mismatch"));
  test("sha mismatch and unreadable record", async () => {
    const f = await fixture(); writeFileSync(join(f.codeDir, "voxloom.sha256"), `${"11".repeat(32)}  voxloom\n`);
    expect(evaluateBoundaryReport(f.opts)).toBe("code_mismatch");
    rmSync(join(f.codeDir, "voxloom.sha256")); expect(evaluateBoundaryReport(f.opts)).toBe("code_unreadable");
    writeFileSync(join(f.codeDir, "voxloom.sha256"), "garbage"); expect(evaluateBoundaryReport(f.opts)).toBe("code_unreadable");
  });
  test("the code dir, unit path and agent user come from the environment", async () => {
    const f = await fixture();
    expect(evaluateBoundaryReport({ adminRoot: f.adminRoot, now: f.opts.now, platform: "linux", agentUid: 998, env: { VOXLOOM_EXECUTOR_CODE_DIR: f.codeDir, VOXLOOM_EXECUTOR_UNIT_PATH: f.unitPath } })).toBe("ok");
    // Without an override the installer path is used; it does not exist here, so the check fails closed.
    expect(evaluateBoundaryReport({ adminRoot: f.adminRoot, now: f.opts.now, platform: "linux", agentUid: 998, env: { VOXLOOM_EXECUTOR_CODE_DIR: f.codeDir, VOXLOOM_EXECUTOR_UNIT_PATH: join(f.dir, "absent.service") } })).toBe("unit_unreadable");
  });
  test("the report must describe the unit that is installed now", async () => {
    const f = await fixture();
    writeFileSync(f.unitPath, "[Service]\nUser=root\n"); // changed after the probe ran
    expect(evaluateBoundaryReport(f.opts)).toBe("unit_mismatch");
    rmSync(f.unitPath);
    expect(evaluateBoundaryReport(f.opts)).toBe("unit_unreadable");
    const g = await fixture((r) => { r.unitDigest = null; });
    expect(evaluateBoundaryReport(g.opts)).toBe("unit_unreadable");
  });
  test("macOS compares plistDigest, not unitDigest", async () => {
    const dir = temp();
    const plist = join(dir, "x.plist"); writeFileSync(plist, "<plist/>");
    const digest = createHash("sha256").update("<plist/>").digest("hex");
    const f = await fixture((r) => { r.platform = "darwin"; r.probes = r.probes.filter((p: any) => !p.id.startsWith("console_proc")); r.probes.push({ id: "console_attach", expect: "deny", outcome: "denied", passed: true }); delete r.unitDigest; r.plistDigest = digest; });
    expect(evaluateBoundaryReport({ ...f.opts, platform: "darwin", unitPath: plist })).toBe("ok");
    expect(evaluateBoundaryReport({ ...f.opts, platform: "darwin", unitPath: f.unitPath })).toBe("unit_mismatch");
  });
  test("the report's uid must be the executor account's uid", async () => {
    const f = await fixture();
    expect(evaluateBoundaryReport({ ...f.opts, agentUid: 999 })).toBe("agent_uid_mismatch");
    // A report produced by the console's own uid proves nothing about the executor account.
    const own = process.getuid!();
    const g = await fixture((r) => { r.uid = own; });
    expect(evaluateBoundaryReport({ ...g.opts, agentUid: own })).toBe("agent_uid_mismatch");
    // Cannot resolve the account: fail closed.
    expect(evaluateBoundaryReport({ ...f.opts, agentUid: null })).toBe("agent_unknown");
    expect(evaluateBoundaryReport({ ...f.opts, agentUid: undefined, env: { VOXLOOM_EXECUTOR_AGENT_USER: "no-such-account-xyz" } })).toBe("agent_unknown");
    expect(evaluateBoundaryReport({ ...f.opts, agentUid: undefined, env: { VOXLOOM_EXECUTOR_AGENT_USER: "bad name!" } })).toBe("agent_unknown");
  });
  test("too old, in the future, and a configurable max age", async () => {
    expect(evaluateBoundaryReport((await fixture((r) => { r.createdAt = new Date(NOW - 31 * 86_400_000).toISOString(); })).opts)).toBe("report_stale");
    expect(evaluateBoundaryReport((await fixture((r) => { r.createdAt = new Date(NOW + 3_600_000).toISOString(); })).opts)).toBe("report_stale");
    const f = await fixture();
    expect(evaluateBoundaryReport({ ...f.opts, env: { VOXLOOM_EXECUTOR_BOUNDARY_MAX_AGE_DAYS: "0.5" } })).toBe("report_stale");
    expect(evaluateBoundaryReport({ ...f.opts, maxAgeMs: 2 * 86_400_000 })).toBe("ok");
  });

  test("the verifier caches and refreshes after the cache window; errors are false", async () => {
    const f = await fixture();
    let clock = NOW;
    const verify = createReportBoundaryVerifier({ ...f.opts, now: () => clock, cacheMs: 60_000 });
    expect(await verify()).toBe(true);
    expect(verify.lastReason()).toBe("ok");
    rmSync(f.path);
    clock += 30_000;
    expect(await verify()).toBe(true); // cached
    clock += 31_000;
    expect(await verify()).toBe(false);
    expect(verify.lastReason()).toBe("report_missing");
    expect(await createReportBoundaryVerifier({ adminRoot: "/nonexistent/x", env: {} })()).toBe(false);
  });
});

describe("verify-agent-boundary.sh", () => {
  const script = join(import.meta.dir, "..", "scripts", "verify-agent-boundary.sh");
  test("bash -n", () => expect(spawnSync("bash", ["-n", script]).status).toBe(0));
  test("dry-run prints the probe and install steps and changes nothing", () => {
    const dir = temp();
    const result = spawnSync("bash", [script, "--dry-run", "--admin-root", join(dir, "a", "data"), "--admin-home", join(dir, "a")], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: dir } });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("sudo -H -u voxloom-agent -- /usr/local/lib/voxloom-agent/voxloom agent-executor verify-boundary");
    expect(result.stdout).toContain(`--admin-root ${join(dir, "a", "data")}`);
    expect(result.stdout).toContain("control/executor-boundary-report.json (0600");
    expect(result.stdout).toContain("dry-run: nothing was run or changed");
    expect(readdirSync(dir)).toEqual([]);
  });
  describe("probe output and installation", () => {
    function harness(probeBody: string) {
      const dir = temp();
      const bin = join(dir, "bin"), code = join(dir, "code"), adminRoot = join(dir, "admin");
      mkdirSync(bin); mkdirSync(code); mkdirSync(join(adminRoot, "control"), { recursive: true });
      // A stand-in for `sudo -H -u <user> -- cmd...`: runs cmd as the current user.
      writeFileSync(join(bin, "sudo"), '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
      writeFileSync(join(code, "voxloom"), `#!/bin/sh\n${probeBody}\n`, { mode: 0o755 });
      const dest = join(adminRoot, "control", BOUNDARY_REPORT_FILE);
      const run = () => spawnSync("bash", [script, "--admin-root", adminRoot, "--admin-home", dir, "--code-dir", code, "--console-pid", "4242", "--link", "/tmp/none.sock"],
        { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: dir, TMPDIR: join(dir, "no-such-tmp") } });
      return { dir, adminRoot, dest, run };
    }
    test("installs the report read from the probe's stdout, mode 0600, and leaves no scratch behind", () => {
      if (process.getuid?.() === 0) return;
      const h = harness(`echo '{"ok":true}'; echo "args: $*" >&2; exit 0`);
      writeFileSync(h.dest, "old");
      const result = h.run();
      expect(result.status).toBe(0);
      expect(readFileSync(h.dest, "utf8")).toBe('{"ok":true}\n');
      expect(statSync(h.dest).mode & 0o777).toBe(0o600);
      expect(readdirSync(join(h.adminRoot, "control"))).toEqual([BOUNDARY_REPORT_FILE]);
      expect(result.stderr).toContain("--out -");
    });
    test("installs nothing and removes a stale report when the probe exits non-zero", () => {
      if (process.getuid?.() === 0) return;
      const h = harness(`echo '{"ok":false}'; exit 1`);
      writeFileSync(h.dest, "stale");
      const result = h.run();
      expect(result.status).toBe(1);
      expect(existsSync(h.dest)).toBe(false);
      expect(readdirSync(join(h.adminRoot, "control"))).toEqual([]);
    });
    test("installs nothing when a zero-exit probe prints something that is not JSON", () => {
      if (process.getuid?.() === 0) return;
      const h = harness("echo not-json; exit 0");
      const result = h.run();
      expect(result.status).toBe(1);
      expect(existsSync(h.dest)).toBe(false);
    });
    test("the script never uses a shared or world-writable directory", () => {
      const text = readFileSync(script, "utf8");
      expect(text).not.toContain("chmod 0733");
      expect(text).not.toMatch(/mktemp -d\s*\)/u);
    });
  });
  test("verify-boundary prints the report on stdout by default and `--out -`; the summary goes to stderr", async () => {
    const lines: string[] = [];
    const out: string[] = [];
    const args = ["--admin-root", "/adm/root", "--admin-home", "/adm", "--link", "/run/l/executor.sock", "--console-pid", "4242", "--executor-root", "/agent"];
    for (const extra of [[], ["--out", "-"]]) {
      out.length = 0;
      // Fake seams are only reachable through runBoundaryProbes; here the system seams run against paths that do not exist.
      const code = await runVerifyBoundary([...args, ...extra], createSystemSeams(), (line) => lines.push(line), (text) => out.push(text));
      expect(code).toBe(1);
      expect(boundaryReportSchema.parse(JSON.parse(out.join(""))).ok).toBe(false);
    }
    expect(lines.join("")).toContain("boundary NOT verified");
    expect(parseVerifyBoundaryArgs([...args, "--out", "relative"])).toBeNull();
    expect(parseVerifyBoundaryArgs(args)?.out).toBe("-");
  });
  test("usage errors exit 64", () => {
    expect(spawnSync("bash", [script, "--dry-run"], { encoding: "utf8" }).status).toBe(64);
    expect(spawnSync("bash", [script, "--admin-root", "rel/path", "--dry-run"], { encoding: "utf8" }).status).toBe(64);
    expect(spawnSync("bash", [script, "--bogus"], { encoding: "utf8" }).status).toBe(64);
  });
});
