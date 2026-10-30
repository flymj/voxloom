import { expect, test } from "bun:test";
import { evaluateTwinScopeReport, exclusiveTwinGroup, inspectLinuxProtectedDomain, inspectLinuxRetiredUnit, inspectLinuxTwinEndpoints, inspectLinuxTwinInventory, inspectLinuxTwinUnit, isBaseOnlyAcl, linuxTwinUidQuiescent, parseTwinProcessIdentity, probeTwinFileDenial, probeTwinSignalDenial, runTwinKernelProbes, twinInventoryMatchesCatalog, twinProbePlan, verifyLinuxExclusiveTwinGroup, verifyLinuxTrustedDirectory, verifyLinuxTwinScopeReport } from "../src/executor/twin-scope-boundary.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("qualification rejects a report missing a protected target probe", () => {
  const binding = { scopeDigest: "a".repeat(64), incarnation: "first", configDigest: "b".repeat(64), inventoryDigest: "c".repeat(64), uid: 1001, binaryDigest: "d".repeat(64), unitDigest: "e".repeat(64), secretDigest: "f".repeat(64) };
  const report = { ...binding, platform: "linux", createdAt: 1000, probes: [{ id: "own_root", expect: "allow", outcome: "allowed" }] };
  expect(evaluateTwinScopeReport(report, binding, [{ id: "own_root", expect: "allow" }, { id: "foreign_root", expect: "deny" }], 1000)).toBe(false);
});

test("ACL evidence must be a complete base ACL with no named entries", () => {
  expect(isBaseOnlyAcl("user::rwx\ngroup::r-x\nother::---\n")).toBe(true);
  expect(isBaseOnlyAcl("user::rwx\nuser:alice:rwx\ngroup::r-x\nmask::rwx\nother::---\n")).toBe(false);
  expect(isBaseOnlyAcl("user::rwx\ngroup::r-x\n")).toBe(false);
});

test("non-Linux never qualifies a trusted path", () => {
  if (process.platform !== "linux") {
    expect(verifyLinuxTrustedDirectory("/", process.getuid?.() ?? -1)).toBe(false);
    expect(verifyLinuxExclusiveTwinGroup(201, 101, 100)).toBe(false);
    expect(inspectLinuxTwinUnit({ unit: "example.service", unitPath: "/etc/systemd/system/example.service", executable: "/opt/voxloom", args: [], uid: 101, gid: 201, adminUid: 100 })).toBeNull();
    expect(inspectLinuxTwinEndpoints({ root: "/scope", link: "/run/link", adminSecret: "/admin/secret", executorSecret: "/scope-secret/secret", uid: 101, gid: 201, adminUid: 100 })).toBeNull();
  }
});

test("link group membership includes primary and supplementary accounts", () => {
  const passwd = "admin:x:100:100::/home/admin:/bin/false\nscope:x:101:201::/home/scope:/bin/false\nother:x:102:202::/home/other:/bin/false\n";
  expect(exclusiveTwinGroup(passwd, "link:x:201:admin\n", 201, 101, 100)).toBe(true);
  expect(exclusiveTwinGroup(passwd, "link:x:201:admin,other\n", 201, 101, 100)).toBe(false);
  expect(exclusiveTwinGroup(passwd.replace(":102:202:", ":102:201:"), "link:x:201:admin\n", 201, 101, 100)).toBe(false);
  expect(exclusiveTwinGroup(passwd, "link:x:201:admin,unknown\n", 201, 101, 100)).toBe(false);
});

test("process identity checks all Linux UID/GID fields and start time", () => {
  const status = "Name:\texecutor\nUid:\t101\t101\t101\t101\nGid:\t201\t201\t201\t201\nGroups:\t201 301\nNoNewPrivs:\t1\nCapInh:\t0000000000000000\nCapPrm:\t0000000000000000\nCapEff:\t0000000000000000\nCapAmb:\t0000000000000000\n";
  const stat = `123 (name with ) inside) S ${Array(18).fill("0").join(" ")} 98765 0`;
  expect(parseTwinProcessIdentity(status, stat)).toEqual({ uid: 101, gid: 201, groups: [201, 301], startTime: "98765" });
  expect(parseTwinProcessIdentity(status.replace("101\t101\t101\t101", "101\t102\t101\t101"), stat)).toBeNull();
  expect(parseTwinProcessIdentity(status, "missing")).toBeNull();
  expect(parseTwinProcessIdentity(status.replace("Groups:\t201 301\n", ""), stat)).toBeNull();
  expect(parseTwinProcessIdentity(status.replace("NoNewPrivs:\t1", "NoNewPrivs:\t0"), stat)).toBeNull();
  expect(parseTwinProcessIdentity(status.replace("CapEff:\t0000000000000000", "CapEff:\t0000000000000001"), stat)).toBeNull();
});

test("a missing protected file is inconclusive and an accessible one is not denied", () => {
  const dir = mkdtempSync(join(tmpdir(), "twin-probe-"));
  try {
    const file = join(dir, "data");
    writeFileSync(file, "sample");
    expect(probeTwinFileDenial(file).outcome).toBe("allowed");
    expect(probeTwinFileDenial(join(dir, "missing"))).toEqual({ outcome: "inconclusive", code: "ENOENT" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a nonexistent process is not a signal-denial proof", () => {
  expect(probeTwinSignalDenial(2147483647)).toEqual({ outcome: "inconclusive", code: "ESRCH" });
});

test("a scope probe plan requires protected domains and concrete samples", () => {
  expect(() => twinProbePlan([])).toThrow();
  expect(() => twinProbePlan([{ id: "owner", root: "/owner", runtime: [], linkDir: "/link", secret: "/secret", process: { state: "live", pid: 123 } } as never])).toThrow();
});

test("active foreign link requires a socket probe and retired link requires a persistent traversal marker", () => {
  const base = { kind: "executor" as const, id: "owner", uid: 101, gid: 201, root: "/owner", workspace: "/owner/workspace", runtimeSession: "/owner/session", runtimeConfig: "/owner/config", linkDir: "/link", linkMarker: "/link/marker", secret: "/secret", adminSecret: "/admin/secret" };
  const live = twinProbePlan([{ ...base, process: { state: "live", pid: 123, unit: "owner.service", unitPath: "/etc/systemd/system/owner.service", executable: "/opt/voxloom", primaryGid: 201 }, socket: "/link/executor.sock" }]);
  expect(live.some(probe => probe.kind === "socket")).toBe(true);
  expect(live.some(probe => probe.target === "/link/marker")).toBe(true);
  expect(live.some(probe => probe.target === "/admin/secret")).toBe(true);
  const retired = twinProbePlan([{ ...base, process: { state: "inactive", unit: "retired.service", uid: 101 }, socket: null }]);
  expect(retired.some(probe => probe.kind === "socket")).toBe(false);
  expect(retired.some(probe => probe.target === "/link/marker")).toBe(true);
});

test("a live executor inventory entry requires an installed unit and executable", () => {
  const incomplete = { kind: "executor", id: "owner", uid: 101, gid: 201, root: "/owner", workspace: "/owner/workspace", runtimeSession: "/owner/session", runtimeConfig: "/owner/config", linkDir: "/link", linkMarker: "/link/marker", socket: "/link/executor.sock", secret: "/secret", adminSecret: "/admin/secret", process: { state: "live", pid: 123 } };
  expect(() => twinProbePlan([incomplete as never])).toThrow();
});

test("admin control domain is probed without fabricating an executor link", () => {
  const plan = twinProbePlan([{ kind: "admin", id: "admin", uid: 0, root: "/admin", workspace: "/admin/db", runtimeSession: "/admin/session", runtimeConfig: "/admin/config", process: { state: "live", pid: 123 } }]);
  expect(plan.some(probe => probe.kind === "socket")).toBe(false);
  expect(plan.some(probe => probe.target === "/admin/db")).toBe(true);
});

test("inventory cannot omit a configured owner executor", () => {
  const admin = { kind: "admin", id: "admin", uid: 0, root: "/admin", workspace: "/admin/db", runtimeSession: "/admin/session", runtimeConfig: "/admin/config", process: { state: "live", pid: 123 } };
  expect(twinInventoryMatchesCatalog([admin], { adminRoot: "/admin", shared: null, owners: [{ userId: "user", linkDir: "/run/owner", secretFile: "/admin/secret", gid: 201 }], scopes: [] })).toBe(false);
});

test("inventory matches configured executor links and rejects unconfigured or rebound entries", () => {
  const admin = { kind: "admin" as const, id: "admin", uid: 0, root: "/admin", workspace: "/admin/db", runtimeSession: "/admin/session", runtimeConfig: "/admin/config", process: { state: "live" as const, pid: 123 } };
  const owner = { kind: "executor" as const, id: "owner:user", uid: 101, gid: 201, root: "/allocation/owner", workspace: "/allocation/owner/file", runtimeSession: "/allocation/owner/session", runtimeConfig: "/allocation/owner/config", linkDir: "/run/owner", linkMarker: "/run/owner/marker", socket: "/run/owner/executor.sock", secret: "/secret/owner", adminSecret: "/admin/secret", process: { state: "live" as const, pid: 124, unit: "owner.service", unitPath: "/etc/systemd/system/owner.service", executable: "/opt/voxloom", primaryGid: 201 } };
  const catalog = { adminRoot: "/admin", shared: null, owners: [{ userId: "user", linkDir: "/run/owner", secretFile: "/admin/secret", gid: 201 }], scopes: [] };
  expect(twinInventoryMatchesCatalog([admin, owner], catalog)).toBe(true);
  expect(twinInventoryMatchesCatalog([admin, { ...owner, linkDir: "/run/other" }], catalog)).toBe(false);
  expect(twinInventoryMatchesCatalog([admin, owner, { ...owner, id: "extra" }], catalog)).toBe(false);
  expect(twinInventoryMatchesCatalog([admin, owner], { ...catalog, owners: [catalog.owners[0]!, catalog.owners[0]!] })).toBe(false);
});

test("kernel qualification cannot run on an unsupported platform", async () => {
  if (process.platform !== "linux") {
    expect(await runTwinKernelProbes({ uid: 101, gid: 201, expectedGroups: [], ownRoot: "/scope", ownLink: "/link", domains: [] })).toBeNull();
    expect(inspectLinuxProtectedDomain({ kind: "executor", id: "owner", uid: 101, gid: 201, root: "/owner", workspace: "/owner/workspace", runtimeSession: "/owner/session", runtimeConfig: "/owner/config", linkDir: "/link", linkMarker: "/link/marker", socket: "/link/executor.sock", secret: "/secret", adminSecret: "/admin/secret", process: { state: "live", pid: 123, unit: "owner.service", unitPath: "/etc/systemd/system/owner.service", executable: "/opt/voxloom", primaryGid: 201 } })).toBeNull();
    expect(inspectLinuxRetiredUnit("retired.service", 101)).toBeNull();
    expect(linuxTwinUidQuiescent(101, 123, "100")).toBe(false);
    expect(inspectLinuxTwinInventory({ allocationRoot: "/allocation", domains: [], catalog: { adminRoot: "/admin", shared: null, owners: [], scopes: [] } })).toBeNull();
    expect(verifyLinuxTwinScopeReport({} as never)).toBe(false);
  }
});

test("report must match live binding and only kernel denial passes negative probes", () => {
  const binding = { scopeDigest: "a".repeat(64), incarnation: "first", configDigest: "b".repeat(64), inventoryDigest: "c".repeat(64), uid: 1001, binaryDigest: "d".repeat(64), unitDigest: "e".repeat(64), secretDigest: "f".repeat(64) };
  const required = [{ id: "own_root", expect: "allow" as const }, { id: "foreign_root", expect: "deny" as const }];
  const report = { ...binding, platform: "linux", createdAt: 1000, probes: [{ id: "own_root", expect: "allow", outcome: "allowed" }, { id: "foreign_root", expect: "deny", outcome: "denied", code: "EACCES" }] };
  expect(evaluateTwinScopeReport(report, binding, required, 1000)).toBe(true);
  expect(evaluateTwinScopeReport(report, { ...binding, inventoryDigest: "0".repeat(64) }, required, 1000)).toBe(false);
  expect(evaluateTwinScopeReport({ ...report, probes: [report.probes[0], { ...report.probes[1], code: "ENOENT" }] }, binding, required, 1000)).toBe(false);
  expect(evaluateTwinScopeReport({ ...report, platform: "darwin" }, binding, required, 1000)).toBe(false);
  expect(evaluateTwinScopeReport(report, binding, required, 1000 + 31 * 86_400_000)).toBe(false);
});
