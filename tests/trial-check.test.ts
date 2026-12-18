// T3: read-only single-user trial preflight (`voxloom trial check`).
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { requiredProbeIds } from "../src/executor/boundary-check.ts";
import { runCli } from "../src/cli.ts";
import {
  parseDwsVersion, parseSystemdEnvironment, probeLinkSocket, readChannelTaskSnapshot, renderTrialReport, runTrialCheck, type ChannelTaskSnapshot, type TrialDeps, type TrialItem, type TrialReport, type TrialRunOptions, type TrialRunResult,
} from "../src/trial/check.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const FIXTURE_VERSION = readFileSync(join(import.meta.dir, "fixtures/dws-1.0.62/00-version.txt"), "utf8");
const SECRET = "SUPERSECRET-trial-value-0123456789";
const AGENT_UID = 54321;
const UID = process.getuid!();
const GID = process.getgid!();

function tmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  chmodSync(dir, 0o700);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Rig {
  root: string; codeDir: string; unit: string; linkDir: string; secretFile: string; dws: string;
  env: Record<string, string>; calls: Array<{ command: string; args: readonly string[]; env: Record<string, string> }>;
  deps: Partial<TrialDeps>;
}
function reportJson(rig: { codeDir: string; unit: string }, over: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1, ok: true, platform: "linux", uid: AGENT_UID, gid: AGENT_UID,
    executorBinarySha256: sha(readFileSync(join(rig.codeDir, "voxloom"))), unitDigest: sha(readFileSync(rig.unit)),
    createdAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
    probes: requiredProbeIds("linux").map((id) => ({ id, expect: "deny", outcome: "denied", passed: true })).map((p) =>
      ["own_root_file_cycle", "own_root_exec", "link_connect"].includes(p.id) ? { ...p, expect: "allow", outcome: "allowed" } : p),
    ...over,
  };
}
/** A fully healthy Linux installation; every test breaks one thing. */
function rig(): Rig {
  const root = tmp("trial-root-");
  const area = tmp("trial-area-");
  const codeDir = join(area, "code"); mkdirSync(codeDir, { mode: 0o755 });
  writeFileSync(join(codeDir, "voxloom"), "executor-binary-bytes", { mode: 0o755 });
  writeFileSync(join(codeDir, "voxloom.sha256"), `${sha("executor-binary-bytes")}  voxloom\n`, { mode: 0o644 });
  const unit = join(area, "voxloom-agent-executor.service");
  writeFileSync(unit, "[Service]\nUser=voxloom-agent\n");
  const linkDir = join(area, "link"); mkdirSync(linkDir, { mode: 0o750 }); chmodSync(linkDir, 0o750);
  mkdirSync(join(root, "control"), { mode: 0o700 });
  const secretFile = join(root, "control", "executor-link-secret");
  writeFileSync(secretFile, SECRET, { mode: 0o600 });
  const dws = join(area, "dws"); writeFileSync(dws, "#!/bin/sh\necho dws\n", { mode: 0o755 });
  writeFileSync(join(root, "control", "executor-boundary-report.json"), JSON.stringify(reportJson({ codeDir, unit })), { mode: 0o600 });
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "alpha", label: "Alpha", baseUrl: "https://upstream.example.com/v1", apiKey: SECRET, apiFormat: "openai", models: ["m-1"], sharedModels: ["m-1"] },
  ] });
  const env: Record<string, string> = {
    VOXLOOM_EXECUTOR_CODE_DIR: codeDir, VOXLOOM_EXECUTOR_UNIT_PATH: unit, VOXLOOM_EXECUTOR_LINK_DIR: linkDir,
    VOXLOOM_EXECUTOR_LINK_GROUP_GID: String(GID), VOXLOOM_EXECUTOR_SECRET_FILE: secretFile,
    VOXLOOM_DWS_BINARY: dws, VOXLOOM_DWS_SHA256: sha("#!/bin/sh\necho dws\n"),
    SOME_API_TOKEN: SECRET,
  };
  const calls: Rig["calls"] = [];
  const run = async (command: string, args: readonly string[], opts: { env: Record<string, string> }): Promise<TrialRunResult> => {
    calls.push({ command, args, env: opts.env });
    if (command === dws) return { status: 0, stdout: FIXTURE_VERSION, timedOut: false };
    if (command === "systemctl") return { status: 0, stdout: "active\n", timedOut: false };
    if (command === "launchctl") return { status: 0, stdout: "state = running\n", timedOut: false };
    return { status: 127, stdout: "", timedOut: false, missing: true };
  };
  const deps: Partial<TrialDeps> = {
    env, platform: "linux", uid: UID, agentUid: AGENT_UID, home: tmp("trial-home-"), run, probeSocket: async () => "connected",
    connectedAccounts: () => ({ kind: "count", count: 1 }),
  };
  return { root, codeDir, unit, linkDir, secretFile, dws, env, calls, deps };
}
const item = (report: TrialReport, id: string): TrialItem => {
  const found = report.items.find((i) => i.id === id);
  if (!found) throw new Error(`no item ${id}: ${report.items.map((i) => i.id).join(",")}`);
  return found;
};
const IDS = ["config_source", "executor_code", "executor_unit", "executor_console_config", "executor_link_dir", "executor_secret", "executor_session",
  "boundary_report", "dws_binary", "dws_version", "dws_run_mode", "workspace_write", "model_provisions", "dws_account", "channel_users", "channel_installation", "channel_ledger", "personal_gate"];

describe("healthy installation", () => {
  test("every required item passes; the session is the one honest warning; ready", async () => {
    const r = rig();
    const report = await runTrialCheck(r.root, r.deps);
    expect(report.items.map((i) => i.id)).toEqual(IDS);
    for (const i of report.items) expect(["ok", "warn", "skip"]).toContain(i.status);
    expect(report.items.filter((i) => i.status === "warn").map((i) => i.id)).toEqual(["config_source", "executor_session", "personal_gate"]); // no Console config under the rig home: the shell env is used, and says so
    expect(report.ready).toBe(true);
    const text = renderTrialReport(report);
    expect(text).toContain("可以开始单用户试用");
    expect(text).toContain("✅");
    expect(text).toContain("⚠️");
    expect(item(report, "personal_gate").detail).toContain("会话");
  });
  test("every item has title, Chinese detail and a fix string", async () => {
    const report = await runTrialCheck(rig().root, rig().deps);
    for (const i of report.items) { expect(i.title.length).toBeGreaterThan(0); expect(i.detail.length).toBeGreaterThan(0); expect(typeof i.fix).toBe("string"); }
  });
});

describe("executor installation", () => {
  test("code copy: missing, unreadable sha record, and sha mismatch fail with fixes; match passes", async () => {
    const r = rig();
    expect(item(await runTrialCheck(r.root, r.deps), "executor_code").status).toBe("ok");
    writeFileSync(join(r.codeDir, "voxloom"), "tampered");
    const mismatch = item(await runTrialCheck(r.root, r.deps), "executor_code");
    expect(mismatch.status).toBe("fail");
    expect(mismatch.detail).toContain("不一致");
    expect(mismatch.fix).toContain("install.sh");
    rmSync(join(r.codeDir, "voxloom.sha256"));
    expect(item(await runTrialCheck(r.root, r.deps), "executor_code").status).toBe("fail");
    rmSync(join(r.codeDir, "voxloom"));
    const gone = item(await runTrialCheck(r.root, r.deps), "executor_code");
    expect(gone.status).toBe("fail");
    expect(gone.detail).toContain(r.codeDir);
  });
  test("unit: present passes, absent fails; macOS selects the plist and LaunchDaemons path, Linux the unit", async () => {
    const r = rig();
    expect(item(await runTrialCheck(r.root, r.deps), "executor_unit").status).toBe("ok");
    rmSync(r.unit);
    const missing = item(await runTrialCheck(r.root, r.deps), "executor_unit");
    expect(missing.status).toBe("fail");
    expect(missing.fix).toContain("linux/install.sh");
    const noOverride = { ...r.env }; delete noOverride.VOXLOOM_EXECUTOR_UNIT_PATH;
    const linux = item(await runTrialCheck(r.root, { ...r.deps, env: noOverride }), "executor_unit");
    expect(linux.detail).toContain("/etc/systemd/system/voxloom-agent-executor.service");
    const mac = item(await runTrialCheck(r.root, { ...r.deps, env: noOverride, platform: "darwin" }), "executor_unit");
    expect(mac.detail).toContain("/Library/LaunchDaemons/com.voxloom.agent-executor.plist");
    const missingPlist = join(tmp("trial-missing-plist-"), "absent.plist");
    const absentMac = item(await runTrialCheck(r.root, { ...r.deps, env: { ...noOverride, VOXLOOM_EXECUTOR_PLIST_PATH: missingPlist }, platform: "darwin" }), "executor_unit");
    expect(absentMac.status).toBe("fail");
    expect(absentMac.fix).toContain("macos/install.sh");
    const plist = join(tmp("trial-plist-"), "x.plist"); writeFileSync(plist, "<plist/>");
    const macOverride = item(await runTrialCheck(r.root, { ...r.deps, env: { ...noOverride, VOXLOOM_EXECUTOR_PLIST_PATH: plist }, platform: "darwin" }), "executor_unit");
    expect(macOverride.status).toBe("ok");
  });
  test("console config: unresolved fails and dependants are skipped; partial env fails", async () => {
    const r = rig();
    const env = { ...r.env }; delete env.VOXLOOM_EXECUTOR_LINK_DIR;
    const report = await runTrialCheck(r.root, { ...r.deps, env });
    const config = item(report, "executor_console_config");
    expect(config.status).toBe("fail");
    expect(config.fix).toContain("VOXLOOM_EXECUTOR_LINK_DIR");
    for (const id of ["executor_link_dir", "executor_secret", "executor_session"]) expect(item(report, id).status).toBe("skip");
    expect(report.ready).toBe(false);
  });
  test("link dir: owner, group and mode 0750 are all required", async () => {
    const r = rig();
    expect(item(await runTrialCheck(r.root, r.deps), "executor_link_dir").status).toBe("ok");
    chmodSync(r.linkDir, 0o755);
    const wide = item(await runTrialCheck(r.root, r.deps), "executor_link_dir");
    expect(wide.status).toBe("fail");
    expect(wide.detail).toContain("0755");
    expect(wide.fix).toContain("0750");
    chmodSync(r.linkDir, 0o750);
    const wrongGroup = item(await runTrialCheck(r.root, { ...r.deps, env: { ...r.env, VOXLOOM_EXECUTOR_LINK_GROUP_GID: String(GID + 4242) } }), "executor_link_dir");
    expect(wrongGroup.status).toBe("fail");
    expect(wrongGroup.detail).toContain("组");
    const wrongOwner = item(await runTrialCheck(r.root, { ...r.deps, uid: UID + 1 }), "executor_link_dir");
    expect(wrongOwner.status).toBe("fail");
    expect(wrongOwner.detail).toContain("属主");
    rmSync(r.linkDir, { recursive: true });
    const missing = item(await runTrialCheck(r.root, r.deps), "executor_link_dir");
    expect(missing.status).toBe("fail");
    expect(missing.fix.length).toBeGreaterThan(0);
  });
  test("admin secret: owner and mode <= 0600; missing, loose or foreign fail; contents are never read into output", async () => {
    const r = rig();
    expect(item(await runTrialCheck(r.root, r.deps), "executor_secret").status).toBe("ok");
    chmodSync(r.secretFile, 0o640);
    const loose = item(await runTrialCheck(r.root, r.deps), "executor_secret");
    expect(loose.status).toBe("fail");
    expect(loose.fix).toContain("chmod 600");
    chmodSync(r.secretFile, 0o400);
    expect(item(await runTrialCheck(r.root, r.deps), "executor_secret").status).toBe("ok");
    expect(item(await runTrialCheck(r.root, { ...r.deps, uid: UID + 1 }), "executor_secret").status).toBe("fail");
    rmSync(r.secretFile);
    expect(item(await runTrialCheck(r.root, r.deps), "executor_secret").status).toBe("fail");
  });
});

describe("executor session", () => {
  test("never performs a handshake; uses the OS service state and a connect-only socket probe", async () => {
    const r = rig();
    const probed: string[] = [];
    const report = await runTrialCheck(r.root, { ...r.deps, probeSocket: async (path) => { probed.push(path); return "connected"; } });
    const session = item(report, "executor_session");
    expect(session.status).toBe("warn");
    expect(session.detail).toContain("无法从命令行确认会话在线");
    expect(probed).toEqual([join(r.linkDir, "executor.sock")]);
    expect(r.calls.find((c) => c.command === "systemctl")?.args).toEqual(["is-active", "voxloom-agent-executor"]);
  });
  test("macOS queries launchctl print system/<label>", async () => {
    const r = rig();
    await runTrialCheck(r.root, { ...r.deps, platform: "darwin" });
    expect(r.calls.find((c) => c.command === "launchctl")?.args).toEqual(["print", "system/com.voxloom.agent-executor"]);
  });
  test("service inactive or absent fails with a start hint; unknown state tolerated", async () => {
    const r = rig();
    const inactive = item(await runTrialCheck(r.root, { ...r.deps, run: async (c, a, o) => c === "systemctl" ? { status: 3, stdout: "inactive\n", timedOut: false } : r.deps.run!(c, a, o) }), "executor_session");
    expect(inactive.status).toBe("fail");
    expect(inactive.fix).toContain("systemctl");
    const absent = item(await runTrialCheck(r.root, { ...r.deps, run: async (c, a, o) => c === "systemctl" ? { status: null, stdout: "", timedOut: false, missing: true } : r.deps.run!(c, a, o) }), "executor_session");
    expect(absent.status).toBe("warn");
    const macGone = item(await runTrialCheck(r.root, { ...r.deps, platform: "darwin", run: async () => ({ status: 113, stdout: "Could not find service", timedOut: false }) }), "executor_session");
    expect(macGone.status).toBe("fail");
    expect(macGone.fix).toContain("launchctl");
  });
  test("socket missing, permission denied and refused fail with specific fixes", async () => {
    const r = rig();
    for (const [result, needle] of [["missing", "Console"], ["denied", "voxloom-link"], ["refused", "监听"], ["timeout", "监听"]] as const) {
      const session = item(await runTrialCheck(r.root, { ...r.deps, probeSocket: async () => result }), "executor_session");
      expect(session.status).toBe("fail");
      expect(session.fix).toContain(needle);
    }
  });
  test("probeLinkSocket: connect to a real listener, report missing and non-socket paths", async () => {
    const dir = tmp("trial-sock-");
    const path = join(dir, "s.sock");
    expect(await probeLinkSocket(path)).toBe("missing");
    writeFileSync(join(dir, "plain"), "x");
    expect(await probeLinkSocket(join(dir, "plain"))).toBe("refused");
    let connections = 0; let received = 0;
    const listener = Bun.listen({ unix: path, socket: { open() { connections++; }, data() { received++; }, close() {}, error() {} } });
    try {
      expect(await probeLinkSocket(path)).toBe("connected");
      await Bun.sleep(30);
      expect(connections).toBe(1);
      expect(received).toBe(0); // connect-only: nothing is ever written to the link
    } finally { listener.stop(true); }
  });
});

describe("boundary report", () => {
  test("ok shows its age and expiry; the stale/missing/mismatch codes each map to a Chinese reason and fix", async () => {
    const r = rig();
    const ok = item(await runTrialCheck(r.root, r.deps), "boundary_report");
    expect(ok.status).toBe("ok");
    expect(ok.detail).toContain("3 天前");
    expect(ok.detail).toContain("到期");
    const reportPath = join(r.root, "control", "executor-boundary-report.json");
    writeFileSync(reportPath, JSON.stringify(reportJson(r, { createdAt: new Date(Date.now() - 40 * 86_400_000).toISOString() })));
    const stale = item(await runTrialCheck(r.root, r.deps), "boundary_report");
    expect(stale.status).toBe("fail");
    expect(stale.detail).toContain("过期");
    expect(stale.fix).toContain("verify-agent-boundary.sh");
    writeFileSync(reportPath, JSON.stringify(reportJson(r, { executorBinarySha256: "a".repeat(64) })));
    expect(item(await runTrialCheck(r.root, r.deps), "boundary_report").detail).toContain("代码副本");
    writeFileSync(reportPath, JSON.stringify(reportJson(r, { unitDigest: "b".repeat(64) })));
    expect(item(await runTrialCheck(r.root, r.deps), "boundary_report").detail).toContain("单元");
    writeFileSync(reportPath, "{not json");
    expect(item(await runTrialCheck(r.root, r.deps), "boundary_report").status).toBe("fail");
    writeFileSync(reportPath, JSON.stringify(reportJson(r, { ok: false })));
    expect(item(await runTrialCheck(r.root, r.deps), "boundary_report").detail).toContain("未通过");
    writeFileSync(reportPath, JSON.stringify(reportJson(r)));
    expect(item(await runTrialCheck(r.root, { ...r.deps, agentUid: null }), "boundary_report").detail).toContain("voxloom-agent");
    expect(item(await runTrialCheck(r.root, { ...r.deps, agentUid: UID }), "boundary_report").status).toBe("fail");
    expect(item(await runTrialCheck(r.root, { ...r.deps, platform: "darwin" }), "boundary_report").status).toBe("fail");
    rmSync(reportPath);
    const missing = item(await runTrialCheck(r.root, r.deps), "boundary_report");
    expect(missing.status).toBe("fail");
    expect(missing.detail).toContain("没有边界报告");
    expect(missing.fix).toContain("verify-agent-boundary.sh");
  });
});

describe("DWS", () => {
  test("binary: unconfigured and invalid map to Chinese reasons with fixes; a stale digest no longer gates; version/mode skip when unconfigured", async () => {
    const r = rig();
    const none = { ...r.env }; delete none.VOXLOOM_DWS_BINARY; delete none.VOXLOOM_DWS_SHA256;
    const report = await runTrialCheck(r.root, { ...r.deps, env: none });
    const binary = item(report, "dws_binary");
    expect(binary.status).toBe("fail");
    expect(binary.fix).toContain("VOXLOOM_DWS_BINARY");
    expect(item(report, "dws_version").status).toBe("skip");
    expect(r.calls.some((c) => c.command === r.dws)).toBe(false);
    const drifted = item(await runTrialCheck(r.root, { ...r.deps, env: { ...r.env, VOXLOOM_DWS_SHA256: "c".repeat(64) } }), "dws_binary");
    expect(drifted.status).toBe("ok");
    const invalid = item(await runTrialCheck(r.root, { ...r.deps, env: { ...r.env, VOXLOOM_DWS_BINARY: "relative/dws" } }), "dws_binary");
    expect(invalid.status).toBe("fail");
    expect(invalid.fix).toContain("绝对路径");
    expect(item(await runTrialCheck(r.root, r.deps), "dws_binary").status).toBe("ok");
  });
  test("parseDwsVersion reads the real 1.0.62 capture, with or without the v prefix", () => {
    expect(parseDwsVersion(FIXTURE_VERSION)).toEqual({ version: "1.0.62", commit: "70323e14" });
    expect(parseDwsVersion("Version:        1.0.62\nCommit:         70323e14\n")).toEqual({ version: "1.0.62", commit: "70323e14" });
    expect(parseDwsVersion("Version: v1.0.63\n")).toEqual({ version: "1.0.63", commit: null });
    expect(parseDwsVersion("Version:        v1.0.52.1\nCommit:         4fb8794\n")).toEqual({ version: "1.0.52.1", commit: "4fb8794" });
    expect(parseDwsVersion("Version:        v1.0.72-rc.1\nCommit:         abc1234\n")).toEqual({ version: "1.0.72-rc.1", commit: "abc1234" });
    expect(parseDwsVersion("dws version v1.0.52.1 (4fb8794, 2026-07-24T08:01:49Z)\n")).toEqual({ version: "1.0.52.1", commit: "4fb8794" });
    expect(parseDwsVersion("garbage")).toBeNull();
  });
  test("version: any build that answers with a parseable version passes; timeout, crash and unparseable output fail", async () => {
    const r = rig();
    const ok = item(await runTrialCheck(r.root, r.deps), "dws_version");
    expect(ok.status).toBe("ok");
    expect(ok.detail).toContain("1.0.62");
    const withRun = (out: Partial<TrialRunResult>) => ({ ...r.deps, run: async (c: string, a: readonly string[], o: TrialRunOptions) =>
      c === r.dws ? { status: 0, stdout: "", timedOut: false, ...out } as TrialRunResult : r.deps.run!(c, a, o) });
    const other = item(await runTrialCheck(r.root, withRun({ stdout: "Version:        v1.0.70\nCommit:         70323e14\n" })), "dws_version");
    expect(other.status).toBe("ok");
    expect(other.detail).toContain("1.0.70");
    const commit = item(await runTrialCheck(r.root, withRun({ stdout: "Version:        v1.0.62\nCommit:         deadbeef\n" })), "dws_version");
    expect(commit.status).toBe("ok");
    expect(commit.detail).toContain("deadbeef");
    expect(item(await runTrialCheck(r.root, withRun({ timedOut: true, status: null })), "dws_version").status).toBe("fail");
    expect(item(await runTrialCheck(r.root, withRun({ status: 1 })), "dws_version").status).toBe("fail");
    expect(item(await runTrialCheck(r.root, withRun({ stdout: "hello" })), "dws_version").status).toBe("fail");
  });
  test("the dws child gets argv [version], a replaced minimal env and a short timeout", async () => {
    const r = rig();
    const seen: Array<{ command: string; args: readonly string[]; env: Record<string, string>; timeoutMs?: number }> = [];
    await runTrialCheck(r.root, { ...r.deps, run: async (command, args, opts) => { seen.push({ command, args, env: opts.env, timeoutMs: opts.timeoutMs }); return r.deps.run!(command, args, opts); } });
    const call = seen.find((c) => c.command === r.dws)!;
    expect(call.args).toEqual(["version"]);
    expect(Object.keys(call.env).sort()).toEqual(["HOME", "LANG", "PATH"]);
    expect(JSON.stringify(call.env)).not.toContain(SECRET);
    expect(call.timeoutMs).toBeLessThanOrEqual(10_000);
    // The only other commands are the service-state query.
    expect(seen.map((c) => c.command).filter((c) => c !== r.dws)).toEqual(["systemctl"]);
  });
  test("workspace_write: skip by default, ok with an active sandbox, warn once the override is on", async () => {
    const r = rig();
    const check = async (env: Record<string, string> = {}) =>
      item(await runTrialCheck(r.root, { ...r.deps, env: { ...r.env, ...env } }), "workspace_write");
    const plain = await check();
    expect(plain.status).toBe("skip");
    expect(plain.detail).toContain("只读");
    const sealed = await check({ VOXLOOM_ACCOUNT_SANDBOX_ACTIVE: "1" });
    expect(sealed.status).toBe("ok");
    expect(sealed.detail).toContain("沙箱已启用");
    mkdirSync(r.root, { recursive: true });
    writeFileSync(join(r.root, "settings.json"), JSON.stringify({ workspaceWriteWithoutSandbox: true }));
    const risky = await check();
    expect(risky.status).toBe("warn");
    expect(risky.detail).toContain("当前系统账号权限");
  });
  test("run mode: unsandboxed default, sandboxed on macOS, not ready elsewhere or for an invalid value", async () => {
    const r = rig();
    const mode = async (over: Partial<TrialDeps>, extra: Record<string, string> = {}) =>
      item(await runTrialCheck(r.root, { ...r.deps, ...over, env: { ...r.env, ...extra, ...(over.env ?? {}) } }), "dws_run_mode");
    const plain = await mode({});
    expect(plain.status).toBe("ok");
    expect(plain.detail).toContain("未沙箱");
    const mac = await mode({ platform: "darwin" }, { VOXLOOM_PERSONAL_PROVIDER_SANDBOX: "required" });
    expect(mac.status).toBe("ok");
    expect(mac.detail).toContain("沙箱");
    expect(mac.detail).not.toContain("未沙箱");
    const linux = await mode({}, { VOXLOOM_PERSONAL_PROVIDER_SANDBOX: "required" });
    expect(linux.status).toBe("fail");
    expect(linux.fix).toContain("VOXLOOM_PERSONAL_PROVIDER_SANDBOX");
    const bad = await mode({}, { VOXLOOM_PERSONAL_PROVIDER_SANDBOX: "yes" });
    expect(bad.status).toBe("fail");
    expect(bad.detail).toContain("无效");
  });
});

describe("model", () => {
  test("a shared model gives an ok item with counts only; none or a broken provisions file fails", async () => {
    const r = rig();
    const ok = item(await runTrialCheck(r.root, r.deps), "model_provisions");
    expect(ok.status).toBe("ok");
    expect(ok.detail).toContain("1 个");
    const empty = tmp("trial-empty-model-");
    expect(item(await runTrialCheck(empty, r.deps), "model_provisions").status).toBe("fail");
    expect(item(await runTrialCheck(empty, r.deps), "model_provisions").fix).toContain("provisions");
    writeFileSync(join(r.root, "provisions.json"), "{broken");
    const broken = item(await runTrialCheck(r.root, r.deps), "model_provisions");
    expect(broken.status).toBe("fail");
    expect(JSON.stringify(broken)).not.toContain("{broken");
  });
});

describe("personal gate and account", () => {
  test("gate lists every blocking reason when the executor, boundary and DWS are all broken", async () => {
    const r = rig();
    rmSync(join(r.root, "control", "executor-boundary-report.json"));
    const report = await runTrialCheck(r.root, { ...r.deps, probeSocket: async () => "missing", env: { ...r.env, VOXLOOM_DWS_BINARY: "relative/dws" } });
    const gate = item(report, "personal_gate");
    expect(gate.status).toBe("fail");
    expect(gate.detail).toContain("unavailable");
    expect(gate.detail).toContain("执行服务");
    expect(gate.detail).toContain("边界");
    expect(gate.detail).toContain("DWS");
  });
  test("account: connected count ok, none warns, store needing migration says to start the Console once", async () => {
    const r = rig();
    const acct = async (connectedAccounts: TrialDeps["connectedAccounts"]) => item(await runTrialCheck(r.root, { ...r.deps, connectedAccounts }), "dws_account");
    expect((await acct(() => ({ kind: "count", count: 2 }))).status).toBe("ok");
    const none = await acct(() => ({ kind: "count", count: 0 }));
    expect(none.status).toBe("warn");
    expect(none.fix).toContain("我的账号");
    const migrate = await acct(() => ({ kind: "needs_migration" }));
    expect(migrate.status).toBe("warn");
    expect(migrate.fix).toContain("先启动一次 Console");
    expect((await acct(() => ({ kind: "no_store" }))).fix).toContain("先启动一次 Console");
    expect((await acct(() => ({ kind: "unavailable" }))).status).toBe("warn");
    const busy = await acct(() => ({ kind: "busy" }));
    expect(busy.status).toBe("warn");
    expect(busy.detail).toContain("Console 正在写入，稍后重试");
  });
  test("the real read-only store: counts connected DWS accounts, no_store when absent, needs_migration for an older schema", async () => {
    const r = rig();
    const real = { ...r.deps }; delete real.connectedAccounts;
    expect(item(await runTrialCheck(r.root, real), "dws_account").fix).toContain("先启动一次 Console");
    const store = PersonalControlStore.open(r.root, { isUserEnabled: () => true }); store.close();
    const db = new Database(join(r.root, "control", "personal-tools.sqlite"));
    db.exec("INSERT INTO personal_accounts (user_id, provider, state) VALUES ('11111111-1111-4111-8111-111111111111','dws','connected')");
    db.exec("INSERT INTO personal_accounts (user_id, provider, state) VALUES ('22222222-2222-4222-8222-222222222222','dws','not_connected')");
    db.close();
    const connected = item(await runTrialCheck(r.root, real), "dws_account");
    expect(connected.status).toBe("ok");
    expect(connected.detail).toContain("1 位");
    const old = new Database(join(r.root, "control", "personal-tools.sqlite")); old.exec("PRAGMA user_version=6"); old.close();
    const stale = item(await runTrialCheck(r.root, real), "dws_account");
    expect(stale.status).toBe("warn");
    expect(stale.fix).toContain("先启动一次 Console");
    // A lone -journal sidecar means a live writer: busy, not a migration (and nothing is touched).
    const fresh = new Database(join(r.root, "control", "personal-tools.sqlite")); fresh.exec("PRAGMA user_version=7"); fresh.close();
    writeFileSync(join(r.root, "control", "personal-tools.sqlite-journal"), "live writer", { mode: 0o600 });
    const busy = item(await runTrialCheck(r.root, real), "dws_account");
    expect(busy.status).toBe("warn");
    expect(busy.detail).toContain("Console 正在写入，稍后重试");
    expect(busy.fix ?? "").not.toContain("先启动一次 Console");
  });
});

function treeHash(root: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const st = statSync(path);
      hash.update(`${path}|${st.mode}|${st.size}|${st.mtimeMs}|${st.isDirectory() ? "d" : "f"}\n`);
      if (st.isDirectory()) walk(path); else hash.update(readFileSync(path));
    }
  };
  walk(root);
  return hash.digest("hex");
}

describe("strictly read-only", () => {
  test("a real data dir with a real store is byte-identical (including mtimes and file list) before and after, and no secret is printed", async () => {
    const r = rig();
    const store = PersonalControlStore.open(r.root, { isUserEnabled: () => true }); store.close();
    writeFileSync(join(r.root, "registry.sqlite"), "registry-bytes");
    const real = { ...r.deps }; delete real.connectedAccounts;
    const before = treeHash(r.root);
    const report = await runTrialCheck(r.root, real);
    const human = renderTrialReport(report);
    const json = JSON.stringify(report);
    expect(treeHash(r.root)).toBe(before);
    for (const output of [human, json]) {
      expect(output).not.toContain(SECRET);
      expect(output).not.toContain("upstream.example.com");
    }
  });
  test("a data dir that does not exist is not created", async () => {
    const r = rig();
    const missing = join(tmp("trial-parent-"), "nope");
    const report = await runTrialCheck(missing, r.deps);
    expect(report.ready).toBe(false);
    expect(() => statSync(missing)).toThrow();
  });
});

describe("rendering", () => {
  test("all-fail output is a checklist with indented fixes and a count", async () => {
    const empty = tmp("trial-allfail-");
    const none = { env: {}, platform: "linux", uid: UID, agentUid: null, run: async () => ({ status: null, stdout: "", timedOut: false, missing: true }) as TrialRunResult,
      probeSocket: async () => "missing" as const, connectedAccounts: () => ({ kind: "no_store" as const }) };
    const report = await runTrialCheck(empty, none);
    const text = renderTrialReport(report);
    expect(text).toContain("❌");
    expect(text).toMatch(/\n {4}修复：/);
    const fails = report.items.filter((i) => i.status === "fail").length;
    expect(text.trimEnd().split("\n").pop()).toBe(`还不能试用：${fails} 项未通过`);
    expect(report.ready).toBe(false);
  });
});

describe("CLI", () => {
  const keys = ["VOXLOOM_EXECUTOR_LINK_DIR", "VOXLOOM_EXECUTOR_LINK_GROUP", "VOXLOOM_EXECUTOR_LINK_GROUP_GID", "VOXLOOM_EXECUTOR_SECRET_FILE", "VOXLOOM_DWS_BINARY", "VOXLOOM_DWS_SHA256"];
  const saved: Record<string, string | undefined> = {};
  const clear = () => { for (const k of keys) { saved[k] = process.env[k]; delete process.env[k]; } cleanups.push(() => { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }); };
  test("exit 1 with a human checklist when something fails; --json prints items and ready", async () => {
    clear();
    const root = tmp("trial-cli-");
    const before = treeHash(root);
    const human = await runCli(["--data-dir", root, "trial", "check", "--shell-env"]);
    expect(human.code).toBe(1);
    expect(human.stdout).toContain("还不能试用");
    const json = await runCli(["--data-dir", root, "trial", "check", "--shell-env", "--json"]);
    expect(json.code).toBe(1);
    const parsed = JSON.parse(json.stdout) as { items: TrialItem[]; ready: boolean };
    expect(parsed.ready).toBe(false);
    expect(parsed.items.map((i) => i.id)).toEqual(IDS);
    const trailing = await runCli(["trial", "check", "--shell-env", "--data-dir", root, "--json"]);
    expect(JSON.parse(trailing.stdout).items.length).toBe(IDS.length);
    expect(treeHash(root)).toBe(before);
  });
  test("usage errors exit 2", async () => {
    clear();
    const root = tmp("trial-cli-usage-");
    expect((await runCli(["--data-dir", root, "trial"])).code).toBe(2);
    expect((await runCli(["--data-dir", root, "trial", "nope"])).code).toBe(2);
    expect((await runCli(["--data-dir", root, "trial", "check", "--bogus"])).code).toBe(2);
    expect((await runCli(["--data-dir", root, "trial", "check", "extra"])).code).toBe(2);
  });
  test("a missing data dir is not created by the CLI", async () => {
    clear();
    const missing = join(tmp("trial-cli-parent-"), "nope");
    expect((await runCli(["--data-dir", missing, "trial", "check"])).code).toBe(1);
    expect(() => statSync(missing)).toThrow();
  });
  test("help documents the command", async () => {
    expect((await runCli(["help"])).stdout).toContain("trial check");
  });
});

describe("rehearsal mode (T5)", () => {
  const withRehearsal = (r: Rig, value: string, extra: Record<string, string> = {}) => ({ ...r.deps, env: { ...r.env, VOXLOOM_PERSONAL_REHEARSAL: value, ...extra } });
  test("off (unset): no item and the report says rehearsal is false; nothing else changes", async () => {
    const r = rig();
    const report = await runTrialCheck(r.root, r.deps);
    expect(report.items.map((i) => i.id)).toEqual(IDS);
    expect(report.rehearsal).toBe(false);
    expect(report.ready).toBe(true);
  });
  test("on with a healthy installation: an item says so, and the summary names rehearsal mode", async () => {
    const r = rig();
    const report = await runTrialCheck(r.root, withRehearsal(r, "1"));
    expect(report.items.map((i) => i.id)).toEqual([...IDS.slice(0, -1), "rehearsal", "personal_gate"]);
    expect(item(report, "rehearsal").detail).toContain("演练模式已开启");
    expect(report.rehearsal).toBe(true);
    expect(report.ready).toBe(true);
    const text = renderTrialReport(report);
    expect(text).toContain("演练模式已开启");
    expect(text).not.toContain("仅可演练，不能真实试用");
  });
  test("on, boundary and DWS broken: they become warnings, the gate warns, and the summary says rehearsal only", async () => {
    const r = rig();
    rmSync(join(r.root, "control", "executor-boundary-report.json"));
    const report = await runTrialCheck(r.root, withRehearsal(r, "1", { VOXLOOM_DWS_BINARY: "relative/dws" }));
    for (const id of ["boundary_report", "dws_binary"]) {
      expect(item(report, id).status).toBe("warn");
      expect(item(report, id).detail).toContain("演练");
    }
    expect(item(report, "dws_version").status).toBe("skip");
    expect(item(report, "personal_gate").status).toBe("warn");
    expect(item(report, "personal_gate").detail).toContain("仅可演练，不能真实试用");
    expect(report.items.some((i) => i.status === "fail")).toBe(false);
    expect(report.rehearsalReady).toBe(true);
    expect(report.ready).toBe(false); // a real trial is still not possible
    expect(renderTrialReport(report).trimEnd().split("\n").pop()).toBe("仅可演练，不能真实试用");
  });
  test("on, but the executor itself is missing: rehearsal needs it, so it still fails", async () => {
    const r = rig();
    const report = await runTrialCheck(r.root, { ...withRehearsal(r, "1"), probeSocket: async () => "missing" });
    expect(item(report, "executor_session").status).toBe("fail");
    expect(item(report, "personal_gate").status).toBe("fail");
    expect(report.rehearsalReady).toBe(false);
    expect(report.ready).toBe(false);
    expect(renderTrialReport(report)).toContain("还不能试用");
    expect(renderTrialReport(report)).not.toContain("仅可演练");
  });
  test("on, but there is no shared model: rehearsal still fails (the Agent needs a model)", async () => {
    const r = rig();
    writeProvisionsRoot(r.root, { schemaVersion: 1, revision: 2, channels: [], providers: [] });
    const report = await runTrialCheck(r.root, withRehearsal(r, "1"));
    expect(item(report, "model_provisions").status).toBe("fail");
    expect(report.rehearsalReady).toBe(false);
  });
  test("an invalid value is reported as ignored and treated as off: real failures stay failures", async () => {
    const r = rig();
    rmSync(join(r.root, "control", "executor-boundary-report.json"));
    const report = await runTrialCheck(r.root, withRehearsal(r, "yes"));
    expect(report.rehearsal).toBe(false);
    expect(item(report, "rehearsal").status).toBe("warn");
    expect(item(report, "rehearsal").detail).toContain("无效");
    expect(item(report, "rehearsal").detail).not.toContain("yes");
    expect(item(report, "boundary_report").status).toBe("fail");
    expect(report.ready).toBe(false);
  });
  test("the CLI JSON carries the flags, and the read-only guarantee still holds", async () => {
    const root = tmp("trial-cli-rehearsal-");
    const before = treeHash(root);
    const saved = process.env.VOXLOOM_PERSONAL_REHEARSAL;
    process.env.VOXLOOM_PERSONAL_REHEARSAL = "1";
    try {
      const json = await runCli(["--data-dir", root, "trial", "check", "--shell-env", "--json"]);
      const parsed = JSON.parse(json.stdout) as { rehearsal: boolean; rehearsalReady: boolean; ready: boolean };
      expect(parsed.rehearsal).toBe(true);
      expect(typeof parsed.rehearsalReady).toBe("boolean");
      expect(json.code).toBe(parsed.ready ? 0 : 1);
    } finally { if (saved === undefined) delete process.env.VOXLOOM_PERSONAL_REHEARSAL; else process.env.VOXLOOM_PERSONAL_REHEARSAL = saved; }
    expect(treeHash(root)).toBe(before);
  });
});

describe("config source: the Console's own config wins over the shell", () => {
  /** The rig's healthy values, moved out of the shell and into the Console's Linux drop-in (some keys quoted, one on a second drop-in). */
  function linuxConsole(r: Rig) {
    const home = r.deps.home!;
    const dir = join(home, ".config", "systemd", "user", "voxloom-console.service.d");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "executor.conf"), [
      "[Service]", "# a comment",
      `Environment=VOXLOOM_EXECUTOR_LINK_DIR=${r.linkDir}`, `Environment="VOXLOOM_EXECUTOR_SECRET_FILE=${r.secretFile}" VOXLOOM_EXECUTOR_LINK_GROUP_GID=${GID}`,
      `Environment=VOXLOOM_EXECUTOR_CODE_DIR=${r.codeDir}`, "Environment=UNRELATED=1",
    ].join("\n"));
    writeFileSync(join(dir, "zz-dws.conf"), `[Service]\nEnvironment=VOXLOOM_DWS_BINARY=${r.dws} VOXLOOM_DWS_SHA256=${sha("#!/bin/sh\necho dws\n")}\n`);
  }
  const shellOnly = (r: Rig, extra: Record<string, string> = {}) => ({ ...r.deps, env: { VOXLOOM_EXECUTOR_UNIT_PATH: r.env.VOXLOOM_EXECUTOR_UNIT_PATH!, ...extra } });

  test("Linux: values come from the drop-ins, an empty shell is not needed, and the source item says which files were read", async () => {
    const r = rig(); linuxConsole(r);
    const report = await runTrialCheck(r.root, shellOnly(r));
    const source = item(report, "config_source");
    expect(source.status).toBe("ok");
    expect(source.detail).toContain("executor.conf");
    expect(source.detail).toContain("zz-dws.conf");
    for (const id of ["executor_code", "executor_console_config", "executor_link_dir", "executor_secret", "dws_binary", "dws_version"]) expect(item(report, id).status).toBe("ok");
    expect(report.items.filter((i) => i.id.startsWith("config_diff_"))).toEqual([]);
    expect(report.ready).toBe(true);
  });

  test("a shell value that differs from the Console config gets a warning per key, and the Console value is what is checked", async () => {
    const r = rig(); linuxConsole(r);
    const bogus = join(tmp("trial-bogus-"), "no-such-link-dir");
    const report = await runTrialCheck(r.root, shellOnly(r, { VOXLOOM_EXECUTOR_LINK_DIR: bogus, VOXLOOM_DWS_BINARY: "/nonexistent/dws", VOXLOOM_EXECUTOR_LINK_GROUP: "some-group" }));
    const diffs = report.items.filter((i) => i.id.startsWith("config_diff_"));
    expect(diffs.map((i) => i.id).sort()).toEqual(["config_diff_VOXLOOM_DWS_BINARY", "config_diff_VOXLOOM_EXECUTOR_LINK_DIR", "config_diff_VOXLOOM_EXECUTOR_LINK_GROUP"]);
    for (const d of diffs) expect(d.status).toBe("warn");
    expect(item(report, "config_diff_VOXLOOM_EXECUTOR_LINK_DIR").detail).toContain(bogus);
    expect(item(report, "config_diff_VOXLOOM_EXECUTOR_LINK_DIR").detail).toContain(r.linkDir);
    expect(item(report, "config_diff_VOXLOOM_EXECUTOR_LINK_GROUP").detail).toContain("没有设置"); // the Console has no value: the shell's is ignored
    expect(item(report, "executor_link_dir").status).toBe("ok"); // judged on the Console's directory, not the bogus shell one
    expect(item(report, "dws_binary").status).toBe("ok");
    expect(renderTrialReport(report)).toContain("⚠️ 配置差异 VOXLOOM_EXECUTOR_LINK_DIR");
  });

  test("a key the Console does not set is not borrowed from the shell", async () => {
    const r = rig(); linuxConsole(r);
    const dir = join(r.deps.home!, ".config", "systemd", "user", "voxloom-console.service.d");
    writeFileSync(join(dir, "zz-dws.conf"), "[Service]\n"); // the Console has no DWS binary
    const report = await runTrialCheck(r.root, { ...r.deps, env: { ...r.env } });
    expect(item(report, "dws_binary").status).toBe("fail");
    expect(item(report, "config_diff_VOXLOOM_DWS_BINARY").status).toBe("warn");
  });

  test("the rehearsal flag is read from the Console config too", async () => {
    const r = rig(); linuxConsole(r);
    const dir = join(r.deps.home!, ".config", "systemd", "user", "voxloom-console.service.d");
    writeFileSync(join(dir, "rehearsal.conf"), "[Service]\nEnvironment=VOXLOOM_PERSONAL_REHEARSAL=1\n");
    const report = await runTrialCheck(r.root, shellOnly(r));
    expect(report.rehearsal).toBe(true);
    expect((await runTrialCheck(r.root, shellOnly(r), { shellEnv: true })).rehearsal).toBe(false);
  });

  test("--shell-env forces the old behaviour: the shell's env only, and the item says so", async () => {
    const r = rig(); linuxConsole(r);
    const report = await runTrialCheck(r.root, r.deps, { shellEnv: true });
    expect(item(report, "config_source").detail).toContain("--shell-env");
    expect(report.items.filter((i) => i.id.startsWith("config_diff_"))).toEqual([]);
    const empty = await runTrialCheck(r.root, shellOnly(r), { shellEnv: true });
    expect(item(empty, "executor_console_config").status).toBe("fail"); // nothing in the shell, whatever the Console file says
  });

  test("no Console config file: falls back to the shell with a warning naming where it looked", async () => {
    const r = rig();
    const source = item(await runTrialCheck(r.root, r.deps), "config_source");
    expect(source.status).toBe("warn");
    expect(source.detail).toContain("voxloom-console.service");
  });

  test("macOS: the plist is read through plutil (injected runner); unreadable output falls back to the shell", async () => {
    const r = rig();
    const plist = join(r.deps.home!, "Library", "LaunchAgents", "com.voxloom.console.plist");
    mkdirSync(join(plist, ".."), { recursive: true }); writeFileSync(plist, "<plist/>");
    const calls: string[][] = [];
    const json = JSON.stringify({ PATH: "/usr/bin", VOXLOOM_EXECUTOR_LINK_DIR: r.linkDir, VOXLOOM_EXECUTOR_SECRET_FILE: r.secretFile, VOXLOOM_EXECUTOR_LINK_GROUP_GID: String(GID), VOXLOOM_DWS_BINARY: r.dws });
    const run = (stdout: string, status = 0) => async (command: string, args: readonly string[]): Promise<TrialRunResult> => {
      if (command === "plutil") { calls.push([...args]); return { status, stdout, timedOut: false }; }
      return { status: 0, stdout: "active\n", timedOut: false };
    };
    const report = await runTrialCheck(r.root, { ...r.deps, platform: "darwin", env: { VOXLOOM_DWS_BINARY: "/elsewhere/dws" }, run: run(json) });
    expect(calls).toEqual([["-extract", "EnvironmentVariables", "json", "-o", "-", plist]]);
    expect(item(report, "config_source").detail).toContain(plist);
    expect(item(report, "executor_console_config").status).toBe("ok");
    expect(item(report, "config_diff_VOXLOOM_DWS_BINARY").detail).toContain("/elsewhere/dws");
    const bad = await runTrialCheck(r.root, { ...r.deps, platform: "darwin", env: {}, run: run("not json") });
    expect(item(bad, "config_source").status).toBe("warn");
    expect(item(bad, "config_source").detail).toContain("无法读取");
    const failed = await runTrialCheck(r.root, { ...r.deps, platform: "darwin", env: {}, run: run("", 1) });
    expect(item(failed, "config_source").detail).toContain("无法读取");
  });

  test("a Console VOXLOOM_DATA_DIR is only a hint: it applies without an explicit --data-dir and never overrides one", async () => {
    const r = rig(); linuxConsole(r);
    const other = tmp("trial-other-root-");
    const dir = join(r.deps.home!, ".config", "systemd", "user", "voxloom-console.service.d");
    writeFileSync(join(dir, "data.conf"), `[Service]\nEnvironment=VOXLOOM_DATA_DIR=${other}\n`);
    expect(item(await runTrialCheck(r.root, shellOnly(r)), "model_provisions").status).toBe("fail"); // `other` holds no provisions
    expect(item(await runTrialCheck(r.root, shellOnly(r), { dataDirExplicit: true }), "model_provisions").status).toBe("ok");
  });

  test("strictly read-only: reading the Console config creates and changes nothing under the home", async () => {
    const r = rig(); linuxConsole(r);
    const before = treeHash(r.deps.home!);
    await runTrialCheck(r.root, shellOnly(r));
    expect(treeHash(r.deps.home!)).toBe(before);
  });
});

describe("parseSystemdEnvironment", () => {
  test("handles quotes, escapes, several assignments, and skips malformed tokens", () => {
    expect(parseSystemdEnvironment('A=1 "B=two words" C="x y" \'D=e f\' 9bad=1 noequals E=')).toEqual([["A", "1"], ["B", "two words"], ["C", "x y"], ["D", "e f"], ["E", ""]]);
    expect(parseSystemdEnvironment("P=/a\\ b/c")).toEqual([["P", "/a b/c"]]);
  });
});

describe("DingTalk private tasks section", () => {
  const A = "11111111-1111-4111-8111-111111111111";
  const NOW = Date.now();
  const snap = (over: Partial<ChannelTaskSnapshot> = {}): ChannelTaskSnapshot =>
    ({ users: 0, installations: 0, ledger: { kind: "absent" }, ...over });
  const run = async (snapshot: ChannelTaskSnapshot) => {
    const r = rig();
    const report = await runTrialCheck(r.root, { ...r.deps, now: () => NOW, channelTasks: () => snapshot });
    return { report, ids: ["channel_users", "channel_installation", "channel_ledger"].map((id) => item(report, id)) };
  };
  test("not set up: every item is informational (skip) and never turns the verdict red", async () => {
    const { report, ids } = await run(snap());
    for (const i of ids) { expect(i.status).toBe("skip"); expect(i.detail).toContain("未启用"); }
    expect(report.ready).toBe(true);
  });
  test("set up and healthy: ok, missing ledger is fine before first use", async () => {
    const { report, ids } = await run(snap({ users: 1, installations: 1 }));
    expect(ids.map((i) => i.status)).toEqual(["ok", "ok", "ok"]);
    expect(report.ready).toBe(true);
  });
  test("private-task installation while no account may start tasks fails, with the CLI command as the fix", async () => {
    const { report, ids } = await run(snap({ users: 0, installations: 1 }));
    expect(ids[0]!.status).toBe("fail");
    expect(ids[0]!.fix).toContain("channel users enable");
    expect(report.ready).toBe(false);
  });
  test("accounts that may start tasks but no private-task installation: nothing is set up (skip)", async () => {
    const { report, ids } = await run(snap({ users: 1, installations: 0 }));
    expect(ids.map((i) => i.status)).toEqual(["skip", "skip", "skip"]);
    expect(report.ready).toBe(true);
  });
  test("a stuck ledger without any private-task installation still warns about the installation", async () => {
    const { ids } = await run(snap({ users: 1, installations: 0, ledger: { kind: "ok", oldestQueuedIntakeAt: NOW - 120_000, oldestStuckDeliveryAt: null } }));
    expect(ids[1]!.status).toBe("warn");
  });
  test("intake queued for more than 60 s, or a delivery stuck for more than 5 min, fails; fresher is fine", async () => {
    const stale = await run(snap({ users: 1, installations: 1, ledger: { kind: "ok", oldestQueuedIntakeAt: NOW - 61_000, oldestStuckDeliveryAt: null } }));
    expect(stale.ids[2]!.status).toBe("fail");
    expect(stale.ids[2]!.detail).toContain("60");
    expect(stale.report.ready).toBe(false);
    const stuck = await run(snap({ users: 1, installations: 1, ledger: { kind: "ok", oldestQueuedIntakeAt: null, oldestStuckDeliveryAt: NOW - 301_000 } }));
    expect(stuck.ids[2]!.status).toBe("fail");
    const fresh = await run(snap({ users: 1, installations: 1, ledger: { kind: "ok", oldestQueuedIntakeAt: NOW - 59_000, oldestStuckDeliveryAt: NOW - 299_000 } }));
    expect(fresh.ids[2]!.status).toBe("ok");
  });
  test("unreadable inputs warn, never fail", async () => {
    const { ids } = await run(snap({ users: null, installations: null, ledger: { kind: "unavailable" } }));
    expect(ids.map((i) => i.status)).toEqual(["warn", "warn", "warn"]);
  });
  test("a stuck ledger alone (nothing else set up) still reports broken", async () => {
    const { ids } = await run(snap({ ledger: { kind: "ok", oldestQueuedIntakeAt: NOW - 120_000, oldestStuckDeliveryAt: null } }));
    expect(ids[2]!.status).toBe("fail");
  });
  test("the real reader: settings, registry and ledger are read without creating anything", async () => {
    const root = join(tmp("trial-chan-"), "data");
    const before = await readChannelTaskSnapshot(root, NOW);
    expect(before).toEqual({ users: 0, installations: null, ledger: { kind: "absent" } });
    expect(() => statSync(root)).toThrow();
    mkdirSync(root, { recursive: true });
    const ledger = ChannelTaskLedger.open(root, { now: () => NOW - 120_000 });
    ledger.submitIntake({
      provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c", installationId: "i", conversationId: "x",
      conversationKind: "direct", messageId: "m", sender: { clientId: "a", corpId: "b", subjectKind: "staff", subjectId: "s", displayName: "d" },
      agentOwnerId: A, agentId: "assistant", agentRevision: 1, text: "hi",
    });
    ledger.close();
    const after = await readChannelTaskSnapshot(root, NOW);
    expect(after.users).toBe(0);
    expect(after.ledger).toEqual({ kind: "ok", oldestQueuedIntakeAt: NOW - 120_000, oldestStuckDeliveryAt: null });
  });
});

describe("multi-user gates in the DingTalk private tasks section", () => {
  const NOW = Date.now();
  const GATES = ["channel_access_local", "channel_access_pool"];
  const base: ChannelTaskSnapshot = { users: 0, installations: 0, ledger: { kind: "absent" } };
  const good = { localExecution: "disabled" as const, pool: { reason: null, entries: [{ report: "ok" }], isolation: "ok" } };
  const run = async (snapshot: ChannelTaskSnapshot) => {
    const r = rig();
    const report = await runTrialCheck(r.root, { ...r.deps, now: () => NOW, channelTasks: () => snapshot });
    return { report, gates: snapshot.multiUser ? GATES.map((id) => item(report, id)) : [] };
  };
  test("shared_host mode: the gate items are skipped (absent) and never affect ready", async () => {
    const plain = await run(base);
    expect(plain.report.items.some((i) => i.id.startsWith("channel_access_"))).toBe(false);
    expect((await run({ ...base, multiUser: null })).report.ready).toBe(plain.report.ready);
  });
  test("dedicated_executors mode: all gates ok", async () => {
    const { gates } = await run({ ...base, multiUser: good });
    expect(gates.map((i) => i.status)).toEqual(["ok", "ok"]);
  });
  test("dedicated_executors mode: each failure names its code and turns the verdict red", async () => {
    const local = await run({ ...base, multiUser: { ...good, localExecution: "allowed" } });
    expect(local.gates[0]!.status).toBe("fail");
    expect(local.gates[0]!.detail).toContain("local_execution_enabled");
    const pool = await run({ ...base, multiUser: { ...good, pool: { reason: null, entries: [{ report: "ok" }, { report: "report_stale" }], isolation: "ok" } } });
    expect(pool.gates[1]!.status).toBe("fail");
    expect(pool.gates[1]!.detail).toContain("report_stale");
    const overall = await run({ ...base, multiUser: { ...good, pool: { reason: null, entries: [{ report: "ok" }], isolation: "uid_duplicate" } } });
    expect(overall.gates[1]!.detail).toContain("uid_duplicate");
    expect([local, pool, overall].every((x) => x.report.ready === false)).toBe(true);
  });
});

describe("explicit local executor preflight", () => {
  function localRig(platform: "linux" | "darwin") {
    const r = rig(), home = r.deps.home!;
    const executable = join(home, "bin", "voxloom"); mkdirSync(join(home, "bin"));
    writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const unit = platform === "darwin" ? join(home, "Library/LaunchAgents/com.voxloom.local-executor.plist") : join(home, ".config/systemd/user/voxloom-local-executor.service");
    mkdirSync(join(unit, ".."), { recursive: true });
    writeFileSync(unit, platform === "darwin" ? "<plist/>" : `[Service]\nExecStart="${executable}" agent-executor --data-dir /example\nEnvironment=VOXLOOM_EXECUTOR_MODE=local\n`, { mode: 0o644 });
    const consolePath = platform === "darwin" ? join(home, "Library/LaunchAgents/com.voxloom.console.plist") : join(home, ".config/systemd/user/voxloom-console.service");
    const consoleEnv = { ...r.env, VOXLOOM_EXECUTOR_MODE: "local" };
    writeFileSync(consolePath, platform === "darwin" ? "<plist/>" : "[Service]\n" + Object.entries(consoleEnv).map(([key,value]) => `Environment="${key}=${value}"`).join("\n"));
    rmSync(join(r.root, "control/executor-boundary-report.json"));
    rmSync(r.codeDir, { recursive: true }); rmSync(r.unit);
    const originalRun = r.deps.run!;
    r.deps = { ...r.deps, platform, env: { ...r.env, VOXLOOM_EXECUTOR_MODE: "isolated", XDG_RUNTIME_DIR: `/run/user/${UID}` }, run: async (command,args,options) => {
      if (command === "plutil") {
        r.calls.push({ command,args,env:options.env });
        return { status:0, stdout:JSON.stringify(args[1] === "EnvironmentVariables" ? consoleEnv : [executable,"agent-executor","--data-dir","/example"]), timedOut:false };
      }
      return originalRun(command,args,options);
    } };
    return { ...r, executable, localUnit: unit, home };
  }
  function addEnvironmentFile(r: ReturnType<typeof localRig>, contents: string | null, optional = false) {
    const path = join(r.home,"console.env");
    if (contents !== null) writeFileSync(path,contents,{mode:0o600});
    appendFileSync(join(r.home,".config/systemd/user/voxloom-console.service"),`\nEnvironmentFile=${optional ? "-" : ""}${path}\n`);
    return path;
  }
  test("EnvironmentFile overrides inline local mode even when Environment is written later", async () => {
    const r = localRig("linux");
    addEnvironmentFile(r,"VOXLOOM_EXECUTOR_MODE=isolated\n");
    appendFileSync(join(r.home,".config/systemd/user/voxloom-console.service"),"Environment=VOXLOOM_EXECUTOR_MODE=local\n");
    const report = await runTrialCheck(r.root,r.deps);
    expect(item(report,"boundary_report").status).toBe("fail");
    expect(report.ready).toBe(false);
    expect(r.calls.find(c => c.command === "systemctl")!.args).toEqual(["is-active","voxloom-agent-executor"]);
  });
  test("EnvironmentFile order and reset preserve a later local value and ignore unrelated secrets literally", async () => {
    const r = localRig("linux"), first = addEnvironmentFile(r,"VOXLOOM_EXECUTOR_MODE=isolated\n");
    const second = join(r.home,"later.env"); writeFileSync(second,`# comment\nVOXLOOM_EXECUTOR_MODE='local'\nAPI_TOKEN='${SECRET} $(touch ${join(r.home,'never-execute')})'\n`);
    const consolePath=join(r.home,".config/systemd/user/voxloom-console.service");
    appendFileSync(consolePath,`EnvironmentFile=${second}\n`);
    const before = treeHash(r.home);
    let report = await runTrialCheck(r.root,r.deps);
    expect(report.ready).toBe(true); expect(item(report,"boundary_report").status).toBe("skip");
    expect(treeHash(r.home)).toBe(before);
    expect(JSON.stringify(report)).not.toContain(SECRET);
    appendFileSync(consolePath,`EnvironmentFile=\nEnvironmentFile=-${first}.missing\n`);
    report = await runTrialCheck(r.root,r.deps);
    expect(report.ready).toBe(true);
    appendFileSync(consolePath,"UnsetEnvironment=VOXLOOM_EXECUTOR_MODE\n");
    expect(item(await runTrialCheck(r.root,r.deps),"boundary_report").status).toBe("fail");
    appendFileSync(consolePath,"UnsetEnvironment=\n");
    expect((await runTrialCheck(r.root,r.deps)).ready).toBe(true);
  });
  test.each([null, 'VOXLOOM_EXECUTOR_MODE="local\n'])("an unreadable or unsupported EnvironmentFile leaves executor mode unconfirmed", async contents => {
    const r=localRig("linux"); addEnvironmentFile(r,contents);
    const report=await runTrialCheck(r.root,r.deps);
    expect(item(report,"config_source").status).toBe("fail");
    expect(item(report,"executor_console_config").status).toBe("fail");
    expect(report.ready).toBe(false);
    expect(JSON.stringify(report)).not.toContain("sudo");
    expect(JSON.stringify(report)).not.toContain("deploy/agent-executor/");
    expect(r.calls.some(c=>c.command==="systemctl")).toBe(false);
  });
  test("an interpreter argv is not proof that a configured VoxLoom executable exists", async () => {
    const r=localRig("linux");
    writeFileSync(r.localUnit,"[Service]\nExecStart=/bin/sh /definitely/missing/voxloom.sh agent-executor\n");
    const report=await runTrialCheck(r.root,r.deps);
    expect(item(report,"executor_code").status).toBe("fail");
    expect(report.ready).toBe(false);
    expect(r.calls.some(c=>c.command==="/bin/sh")).toBe(false);
  });
  test.each(["linux", "darwin"] as const)("%s uses Console local mode and the user's executable/service without an isolation report", async platform => {
    const r = localRig(platform), before = [treeHash(r.root),treeHash(r.home)];
    const report = await runTrialCheck(r.root,r.deps);
    expect(item(report,"executor_code").status).toBe("ok");
    expect(item(report,"executor_code").detail).toContain(r.executable);
    expect(item(report,"executor_unit").detail).toContain(r.localUnit);
    expect(item(report,"boundary_report").status).toBe("skip");
    expect(item(report,"executor_session").status).toBe("warn");
    expect(item(report,"executor_session").detail).toContain("不发送数据");
    expect(report.ready).toBe(true);
    expect(JSON.stringify(report)).not.toContain("sudo");
    expect(JSON.stringify(report)).not.toContain("deploy/agent-executor/");
    expect(JSON.stringify(report)).not.toContain(SECRET);
    const service = r.calls.find(c => c.command === (platform === "linux" ? "systemctl" : "launchctl"))!;
    expect(service.args).toEqual(platform === "linux" ? ["--user","is-active","voxloom-local-executor.service"] : ["print",`gui/${UID}/com.voxloom.local-executor`]);
    if (platform === "linux") { expect(service.env.XDG_RUNTIME_DIR).toBe(`/run/user/${UID}`); expect(service.env.HOME).toBe(r.home); }
    expect([treeHash(r.root),treeHash(r.home)]).toEqual(before);
  });
  test.each([undefined, "typo"])("Console mode %s never borrows shell local trust or relaxes isolated gates", async mode => {
    const r = localRig("linux");
    r.deps.env = { ...r.deps.env, VOXLOOM_EXECUTOR_MODE: "local" };
    writeFileSync(join(r.home,".config/systemd/user/voxloom-console.service"), "[Service]\n" + Object.entries({ ...r.env, VOXLOOM_EXECUTOR_MODE: mode }).filter(([,value]) => value !== undefined).map(([key,value]) => `Environment="${key}=${value}"`).join("\n"));
    const report = await runTrialCheck(r.root,r.deps);
    expect(item(report,"boundary_report").status).toBe("fail");
    expect(item(report,"executor_code").status).toBe("fail");
    expect(report.ready).toBe(false);
    expect(r.calls.find(c => c.command === "systemctl")!.args).toEqual(["is-active","voxloom-agent-executor"]);
  });
  test("local secret and socket permission failures give same-user guidance", async () => {
    const r = localRig("linux"); rmSync(r.secretFile);
    const report = await runTrialCheck(r.root,{ ...r.deps, probeSocket: async () => "denied" });
    expect(item(report,"executor_secret").status).toBe("fail");
    expect(item(report,"executor_session").status).toBe("fail");
    expect(item(report,"executor_secret").fix).toContain("当前用户");
    expect(item(report,"executor_session").fix).toContain("同一系统帐号");
    expect(JSON.stringify(report)).not.toContain("sudo");
    expect(JSON.stringify(report)).not.toContain("voxloom-link");
  });
  test("inactive local service, missing executable and unsafe link remain failures with user-service guidance", async () => {
    const r = localRig("linux"), original = r.deps.run!;
    r.deps.run = (command,args,options) => command === "systemctl" ? Promise.resolve({status:3,stdout:"inactive",timedOut:false}) : original(command,args,options);
    rmSync(r.executable); chmodSync(r.linkDir,0o777);
    const report = await runTrialCheck(r.root,r.deps);
    for (const id of ["executor_code","executor_session","executor_link_dir"]) expect(item(report,id).status).toBe("fail");
    expect(item(report,"executor_session").fix).toContain("systemctl --user");
    expect(JSON.stringify(report)).not.toContain("sudo");
    expect(JSON.stringify(report)).not.toContain("deploy/agent-executor/");
    expect(report.ready).toBe(false);
  });
});
