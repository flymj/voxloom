import { expect, test } from "bun:test";
import { openTwinDomainRegistry, parseTwinScopeConfig, twinEntryDigest, twinScopeDigest } from "../src/executor/twin-scope-pool.ts";
import { chmodSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("execution scope changes for each authority component", () => {
  const scope = { owner: "owner", organization: "org", subject: "subject", generation: 1, conversation: "group", shareFingerprint: "a".repeat(64), agentOwner: "owner", agentId: "agent", agentRevision: 1 };
  const baseline = twinScopeDigest(scope);
  for (const key of Object.keys(scope) as Array<keyof typeof scope>) {
    const value = scope[key];
    const changed = { ...scope, [key]: typeof value === "number" ? value + 1 : value === "a".repeat(64) ? "b".repeat(64) : `${value}-changed` };
    expect(twinScopeDigest(changed)).not.toBe(baseline);
  }
});

test("scope configuration cannot be admitted without exact bound scope and executable unit", () => {
  expect(() => parseTwinScopeConfig({ version: 1, executors: [{ incarnation: "first", scopeDigest: "a".repeat(64) }] })).toThrow();
});

test("operator-provided config digest cannot hide changed executable or unit", () => {
  const scope = { owner: "owner", organization: "org", subject: "subject", generation: 1, conversation: "group", shareFingerprint: "a".repeat(64), agentOwner: "owner", agentId: "agent", agentRevision: 1 };
  const entry = { scope, incarnation: "first", scopeDigest: twinScopeDigest(scope), configDigest: "d".repeat(64), uid: 31001, gid: 32001, root: "/srv/twin/one", link: "/run/twin/one", adminSecret: "/srv/admin/one", executorSecret: "/srv/twin/one-secret", secretDigest: "b".repeat(64), executable: "/opt/voxloom", unit: "twin.service", unitPath: "/etc/systemd/system/twin.service" };
  expect(() => parseTwinScopeConfig({ version: 1, executors: [entry] })).toThrow();
  const bound = { ...entry, configDigest: twinEntryDigest(entry) };
  expect(parseTwinScopeConfig({ version: 1, executors: [bound] }).executors).toHaveLength(1);
  expect(() => parseTwinScopeConfig({ version: 1, executors: [{ ...bound, unitPath: "/etc/systemd/system/other.service" }] })).toThrow();
});

test("domain registry requires an immutable full-configuration digest", () => {
  const root = mkdtempSync(join(tmpdir(), "twin-domain-"));
  try {
    const registry = openTwinDomainRegistry(join(root, "ledger.sqlite"), { initialize: true });
    const domain = { incarnation: "first", scopeDigest: "a".repeat(64), uid: 31001, gid: 32001, root: "/srv/twin/one", link: "/run/twin/one", adminSecret: "/srv/admin/one", executorSecret: "/srv/twin/one-secret", secretDigest: "b".repeat(64) };
    expect(() => registry.reconcile([domain as never])).toThrow();
    registry.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("retired domains survive reopen and cannot be reused", () => {
  const root = mkdtempSync(join(tmpdir(), "twin-domain-"));
  try {
    const registry = openTwinDomainRegistry(join(root, "ledger.sqlite"), { initialize: true });
    const entry = { incarnation: "first", scopeDigest: "a".repeat(64), configDigest: "d".repeat(64), uid: 31001, gid: 32001, root: "/srv/twin/one", link: "/run/twin/one", adminSecret: "/srv/admin/one", executorSecret: "/srv/twin/one-secret", secretDigest: "b".repeat(64) };
    registry.reconcile([entry]);
    registry.reconcile([]);
    registry.close();
    const reopened = openTwinDomainRegistry(join(root, "ledger.sqlite"));
    expect(reopened.domains()).toHaveLength(1);
    expect(reopened.domains()[0]!.retired).toBe(true);
    expect(() => reopened.reconcile([{ ...entry, incarnation: "second", scopeDigest: "c".repeat(64), root: "/srv/twin/two" }])).toThrow();
    reopened.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a new domain may serve the same scope only with entirely fresh identities", () => {
  const root = mkdtempSync(join(tmpdir(), "twin-domain-"));
  try {
    const registry = openTwinDomainRegistry(join(root, "ledger.sqlite"), { initialize: true });
    const first = { incarnation: "first", scopeDigest: "a".repeat(64), configDigest: "d".repeat(64), uid: 31001, gid: 32001, root: "/srv/twin/one", link: "/run/twin/one", adminSecret: "/srv/admin/one", executorSecret: "/srv/twin/one-secret", secretDigest: "b".repeat(64) };
    registry.reconcile([first]);
    registry.reconcile([]);
    expect(() => registry.reconcile([{ ...first, incarnation: "second", uid: 31002, gid: 32002, root: "/srv/twin/two", link: "/run/twin/two", adminSecret: "/srv/admin/two", executorSecret: "/srv/twin/two-secret", secretDigest: "c".repeat(64) }])).not.toThrow();
    registry.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("missing registry is not silently initialized", () => {
  const root = mkdtempSync(join(tmpdir(), "twin-domain-"));
  try { expect(() => openTwinDomainRegistry(join(root, "missing.sqlite"))).toThrow(); }
  finally { rmSync(root, { recursive: true, force: true }); }
});

test("invalid configuration cannot retire an active allocation", () => {
  const root = mkdtempSync(join(tmpdir(), "twin-domain-"));
  try {
    const registry = openTwinDomainRegistry(join(root, "ledger.sqlite"), { initialize: true });
    const first = { incarnation: "first", scopeDigest: "a".repeat(64), configDigest: "d".repeat(64), uid: 31001, gid: 32001, root: "/srv/twin/one", link: "/run/twin/one", adminSecret: "/srv/admin/one", executorSecret: "/srv/twin/one-secret", secretDigest: "b".repeat(64) };
    registry.reconcile([first]);
    expect(() => registry.reconcile([{ ...first, uid: -1 }])).toThrow();
    expect(registry.domains()[0]!.retired).toBe(false);
    registry.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("registry refuses a directory writable by other users", () => {
  const root = mkdtempSync(join(tmpdir(), "twin-domain-"));
  try {
    chmodSync(root, 0o777);
    expect(() => openTwinDomainRegistry(join(root, "ledger.sqlite"), { initialize: true })).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a lost ledger cannot be reinitialized while its deployment marker exists", () => {
  const root = mkdtempSync(join(tmpdir(), "twin-domain-"));
  const file = join(root, "ledger.sqlite");
  try {
    const registry = openTwinDomainRegistry(file, { initialize: true });
    registry.close();
    unlinkSync(file);
    expect(() => openTwinDomainRegistry(file)).toThrow();
    expect(() => openTwinDomainRegistry(file, { initialize: true })).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
