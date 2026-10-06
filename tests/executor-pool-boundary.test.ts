import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDedicatedBoundaryVerifier, dedicatedReportFile, evaluatePoolIsolation, runBoundaryProbes, type BoundaryConfig, type BoundarySeams,
} from "../src/executor/boundary-check.ts";
import { EXECUTOR_POOL_FILE, MAX_POOL_ENTRIES, readExecutorPool } from "../src/executor/executor-pool.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function temp(): string { const dir = mkdtempSync(join(tmpdir(), "vox-pool-")); roots.push(dir); return dir; }
const ME = process.getuid?.() ?? 0;
const U1 = "11111111-1111-4111-8111-111111111111", U2 = "22222222-2222-4222-8222-222222222222";

describe("executor pool file", () => {
  const entry = (n: number, extra: Record<string, unknown> = {}) => ({
    userId: `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`, linkDir: `/run/l${n}`, linkGroup: "grp", secretFile: `/etc/s${n}`, ...extra,
  });
  function root(content: unknown, mode = 0o600) {
    const dir = temp(); mkdirSync(join(dir, "control"));
    const path = join(dir, "control", EXECUTOR_POOL_FILE);
    writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content), { mode }); chmodSync(path, mode);
    return { dir, path };
  }
  const refused = (result: ReturnType<typeof readExecutorPool>, reason: string, secrets: string[] = []) => {
    expect(result.executors).toEqual([]);
    expect(result.reason).toBe(reason as never);
    expect(result.reason).toMatch(/^pool_[a-z_]+$/u);
    for (const text of secrets) expect(String(result.reason)).not.toContain(text);
  };

  test("missing file is an empty pool without a reason", () => {
    expect(readExecutorPool(temp())).toEqual({ executors: [], reason: null });
  });
  test("happy path, both group spellings", () => {
    const f = root({ version: 1, executors: [entry(1), entry(2, { linkGroup: undefined, linkGroupGid: 4242 })] });
    const result = readExecutorPool(f.dir);
    expect(result.reason).toBeNull();
    expect(result.executors.map((e) => e.linkDir)).toEqual(["/run/l1", "/run/l2"]);
    expect(result.executors[1]!.linkGroupGid).toBe(4242);
  });
  test("every refusal empties the pool with a fixed code and no path text", () => {
    refused(readExecutorPool(root({ version: 1, executors: [entry(1)] }, 0o640).dir), "pool_unsafe");
    refused(readExecutorPool(root({ version: 1, executors: [entry(1)] }, 0o604).dir), "pool_unsafe");
    const f = root({ version: 1, executors: [entry(1)] });
    refused(readExecutorPool(f.dir, { uid: ME + 1 }), "pool_unsafe");
    const link = root({ version: 1, executors: [] }); const real = join(link.dir, "real.json");
    writeFileSync(real, "{}", { mode: 0o600 }); rmSync(link.path); symlinkSync(real, link.path);
    refused(readExecutorPool(link.dir), "pool_unsafe", [link.dir]);
    refused(readExecutorPool(root({ version: 1, executors: [entry(1), entry(2, { userId: entry(1).userId })] }).dir), "pool_duplicate_user");
    refused(readExecutorPool(root({ version: 1, executors: [entry(1), entry(2, { linkDir: "/run/l1" })] }).dir), "pool_duplicate_dir");
    refused(readExecutorPool(root({ version: 1, executors: [entry(1, { linkDir: "run/rel" })] }).dir), "pool_path_invalid", ["run/rel"]);
    refused(readExecutorPool(root({ version: 1, executors: [entry(1, { secretFile: "/etc/../s" })] }).dir), "pool_path_invalid");
    refused(readExecutorPool(root({ version: 1, executors: Array.from({ length: MAX_POOL_ENTRIES + 1 }, (_, i) => entry(i + 1)) }).dir), "pool_too_large");
    refused(readExecutorPool(root({ version: 1, executors: [entry(1, { extra: 1 })] }).dir), "pool_invalid");
    refused(readExecutorPool(root({ version: 1, executors: [entry(1)], other: 1 }).dir), "pool_invalid");
    refused(readExecutorPool(root({ version: 1, executors: [entry(1, { linkGroupGid: 3 })] }).dir), "pool_invalid");
    refused(readExecutorPool(root("not json").dir), "pool_invalid");
  });
  test("exactly 64 entries are accepted", () => {
    expect(readExecutorPool(root({ version: 1, executors: Array.from({ length: MAX_POOL_ENTRIES }, (_, i) => entry(i + 1)) }).dir).executors).toHaveLength(64);
  });
});

describe("dedicated boundary reports", () => {
  const NOW = Date.parse("2026-10-05T12:00:00.000Z");
  const SHA = "ab".repeat(32);
  const config: BoundaryConfig = { adminRoot: "/adm/root", adminHome: "/adm", link: "/run/l/executor.sock", consolePid: 4242, executorRoot: "/agent" };
  const errno = (code: string) => Object.assign(new Error(code), { code });
  function seams(uid: number): BoundarySeams {
    const denied = () => { throw errno("EACCES"); };
    return {
      platform: "linux", uid, gid: uid, now: () => new Date(NOW - 86_400_000),
      stat: denied, readdir: denied, openRead: denied, openReadWrite: denied, create: denied, rename: denied, unlink: denied,
      kill: () => { throw errno("EPERM"); }, fileCycle: () => {}, exec: () => {}, connect: async () => {}, wrongProof: async () => "refused",
      tool: () => ({ missing: false, status: 1 }), executableSha256: () => SHA, unitDigest: () => null,
    };
  }
  async function fixture() {
    const dir = temp(); const adminRoot = join(dir, "admin"), codeDir = join(dir, "code");
    mkdirSync(join(adminRoot, "control"), { recursive: true }); mkdirSync(codeDir);
    writeFileSync(join(codeDir, "voxloom.sha256"), `${SHA}  voxloom\n`);
    const put = async (file: string, uid: number, mutate: (r: any) => void = () => {}) => {
      const report: any = await runBoundaryProbes(config, seams(uid)); mutate(report);
      const path = join(adminRoot, "control", file); writeFileSync(path, JSON.stringify(report), { mode: 0o600 }); chmodSync(path, 0o600);
    };
    const opts = { adminRoot, codeDir, now: () => NOW, platform: "linux", env: {}, userIds: [U1, U2] };
    return { adminRoot, put, opts };
  }

  test("the per-user report file name", () => expect(dedicatedReportFile(U1)).toBe(`executor-boundary-report.${U1}.json`));
  test("two valid reports with distinct non-admin uids are ok", async () => {
    const f = await fixture(); await f.put(dedicatedReportFile(U1), 5001); await f.put(dedicatedReportFile(U2), 5002);
    expect(evaluatePoolIsolation(f.opts)).toBe("ok");
  });
  test("missing, expired and invalid reports", async () => {
    const f = await fixture(); await f.put(dedicatedReportFile(U1), 5001);
    expect(evaluatePoolIsolation(f.opts)).toBe("report_missing");
    await f.put(dedicatedReportFile(U2), 5002, (r) => { r.createdAt = new Date(NOW - 60 * 86_400_000).toISOString(); });
    expect(evaluatePoolIsolation(f.opts)).toBe("report_stale");
    await f.put(dedicatedReportFile(U2), 5002, (r) => { r.extra = 1; });
    expect(evaluatePoolIsolation(f.opts)).toBe("report_invalid");
    // The uid is a required field of the report schema: a report without it is invalid, never accepted.
    await f.put(dedicatedReportFile(U2), 5002, (r) => { delete r.uid; });
    expect(evaluatePoolIsolation(f.opts)).toBe("report_invalid");
  });
  test("duplicate uid, admin uid and shared uid", async () => {
    const f = await fixture(); await f.put(dedicatedReportFile(U1), 5001); await f.put(dedicatedReportFile(U2), 5001);
    expect(evaluatePoolIsolation(f.opts)).toBe("uid_duplicate");
    await f.put(dedicatedReportFile(U2), ME);
    expect(evaluatePoolIsolation(f.opts)).toBe("uid_is_admin");
    await f.put(dedicatedReportFile(U2), 5002); await f.put("executor-boundary-report.json", 5002);
    expect(evaluatePoolIsolation(f.opts)).toBe("uid_is_shared");
    await f.put("executor-boundary-report.json", 998);
    expect(evaluatePoolIsolation(f.opts)).toBe("ok");
  });
  test("an empty pool is not isolation", () => expect(evaluatePoolIsolation({ adminRoot: "/nope", userIds: [] })).toBe("pool_empty"));
  test("a user's verifier needs its own report and pool-wide distinctness", async () => {
    const f = await fixture(); await f.put(dedicatedReportFile(U1), 5001); await f.put(dedicatedReportFile(U2), 5002);
    const make = (userId: string) => createDedicatedBoundaryVerifier({ ...f.opts, userId, userIds: () => f.opts.userIds, cacheMs: 0 });
    expect(make(U1)()).toBe(true);
    await f.put(dedicatedReportFile(U2), 5001);
    const v1 = make(U1);
    expect(v1()).toBe(false);
    expect(make(U2)()).toBe(false);
    expect(createDedicatedBoundaryVerifier({ ...f.opts, userId: "33333333-3333-4333-8333-333333333333", userIds: () => f.opts.userIds, cacheMs: 0 })()).toBe(false);
  });
});

describe("verify-agent-boundary.sh --for-user", () => {
  const script = join(import.meta.dir, "..", "scripts", "verify-agent-boundary.sh");
  const run = (args: string[]) => spawnSync("bash", [script, "--admin-root", "/srv/vox/data", "--admin-home", "/srv/vox", "--dry-run", ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: "/srv/vox" } });
  test("dry-run stores the suffixed report and keeps the shared one untouched", () => {
    const result = run(["--for-user", U1, "--agent-user", "voxloom-agent-u1", "--link", "/run/u1/executor.sock"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("sudo -H -u voxloom-agent-u1 --");
    expect(result.stdout).toContain("--link /run/u1/executor.sock");
    expect(result.stdout).toContain(`control/executor-boundary-report.${U1}.json (0600`);
    expect(run([]).stdout).toContain("control/executor-boundary-report.json (0600");
  });
  test("a bad uuid, or no dedicated account name, is a usage error", () => {
    expect(run(["--for-user", "../x", "--agent-user", "u1"]).status).toBe(64);
    expect(run(["--for-user", U1]).status).toBe(64);
  });
});
