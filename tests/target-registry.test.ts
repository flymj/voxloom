import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  deriveAttestationStatus,
  enforcementAttestationSchema,
  executionTargetConfigDigest,
  executionTargetConfigSchema,
  publicExecutionTarget,
  type EnforcementAttestation,
  type ExecutionTarget,
  type ExecutionTargetConfigInput,
} from "../src/ops/target-model.ts";
import { TargetRegistry, TargetRevisionConflictError } from "../src/ops/target-registry.ts";
import { EXECUTION_TARGET_TABLES_DDL } from "../src/ops/target-schema.ts";

const DAY = 86_400_000;
const NOW = 20 * DAY;
const fingerprint = `SHA256:${Buffer.alloc(32, 7).toString("base64").replace(/=+$/u, "")}`;
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function profile(patch: Partial<ExecutionTargetConfigInput> = {}): ExecutionTargetConfigInput {
  return {
    targetId: "lab-01", displayName: "Lab machine", transport: "ssh", host: "lab.example.test",
    user: "ops_reader", port: 22, credentialRef: "credential:lab-key", hostKeyPolicy: "strict",
    knownHostsRef: "known-hosts:lab", hostKeyFingerprints: [fingerprint], defaultCwd: "/srv/app",
    enforcement: "restricted_ro", pathScopes: ["/srv/app", "/var/log"],
    limits: { timeoutMs: 30_000, maxOutputBytes: 1_048_576, maxConcurrency: 2 }, enabled: true,
    ...patch,
  };
}

function fixture(filename = ":memory:") {
  const db = new Database(filename);
  cleanup.push(() => db.close());
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS agents(agent_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1);
    INSERT OR IGNORE INTO agents(agent_id) VALUES('agent-a'),('agent-b');
    CREATE TABLE IF NOT EXISTS audit(
      audit_id TEXT PRIMARY KEY, action TEXT NOT NULL, entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL, detail_json TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS schema_meta(singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL);
    INSERT OR IGNORE INTO schema_meta VALUES(1,53);
  `);
  db.exec(EXECUTION_TARGET_TABLES_DDL);
  let now = NOW;
  return { db, store: new TargetRegistry(db, { now: () => now }), setNow: (value: number) => { now = value; } };
}

function attestation(target: ExecutionTarget, patch: Partial<EnforcementAttestation> = {}): EnforcementAttestation {
  return {
    targetId: target.targetId, configVersion: target.configVersion, probedAt: NOW,
    probes: target.pathScopes.map((path) => ({ path, result: "write_denied" as const })),
    configDigest: executionTargetConfigDigest(target), verifier: "runtime:ssh-probe-v1", ...patch,
  };
}

describe("execution target profiles", () => {
  test("normalizes scopes and supplies secure defaults", () => {
    const parsed = executionTargetConfigSchema.parse(profile({
      host: "LAB.EXAMPLE.TEST", pathScopes: ["/var/log/", "/srv//app/./", "/srv/app"], defaultCwd: "/srv//app/",
      port: undefined, hostKeyPolicy: undefined, attestationIntervalDays: undefined, enabled: undefined,
    }));
    expect(parsed).toMatchObject({ host: "lab.example.test", port: 22, hostKeyPolicy: "strict", defaultCwd: "/srv/app", attestationIntervalDays: 7, enabled: true });
    expect(parsed.pathScopes).toEqual(["/srv/app", "/var/log"]);
  });

  test.each(["192.0.2.10", "2001:db8::1", "::1", "localhost", "node-1.example.test."])("accepts valid SSH host %s", (host) => {
    expect(executionTargetConfigSchema.safeParse(profile({ host })).success).toBe(true);
  });

  test("rejects unsafe identities, host/user injection and malformed addresses", () => {
    for (const targetId of ["../lab", "lab/x", "-option", "a b", "a\n", "", "x".repeat(129)]) {
      expect(executionTargetConfigSchema.safeParse(profile({ targetId })).success).toBe(false);
    }
    for (const host of ["user@host", "-oProxyCommand=x", "host name", "host\n", "host\u0000", "host;id", "$(id)", "a..b", "999.0.0.1", "1.2.3", "2001:::1", "[::1]", "fe80::1%en0", "https://host", "host:22"]) {
      expect(executionTargetConfigSchema.safeParse(profile({ host })).success).toBe(false);
    }
    for (const user of ["root@host", "-root", "root name", "root\n", "root;id", "root/other", ""]) {
      expect(executionTargetConfigSchema.safeParse(profile({ user })).success).toBe(false);
    }
  });

  test("strict policy needs valid host-key material; accept-new is explicit", () => {
    expect(executionTargetConfigSchema.safeParse(profile({ knownHostsRef: undefined, hostKeyFingerprints: [] })).success).toBe(false);
    expect(executionTargetConfigSchema.safeParse(profile({ knownHostsRef: undefined })).success).toBe(true);
    expect(executionTargetConfigSchema.safeParse(profile({ hostKeyFingerprints: [] })).success).toBe(true);
    expect(executionTargetConfigSchema.safeParse(profile({ knownHostsRef: undefined, hostKeyFingerprints: [], hostKeyPolicy: "accept-new" })).success).toBe(true);
    for (const value of ["SHA256:abc", "MD5:aa", "SHA256:" + "!".repeat(43)]) {
      expect(executionTargetConfigSchema.safeParse(profile({ hostKeyFingerprints: [value] })).success).toBe(false);
    }
  });

  test("rejects plaintext secret fields and accepts only opaque reference syntax", () => {
    const { db, store } = fixture();
    for (const key of ["privateKey", "token", "password"]) {
      const input = { ...profile(), [key]: "DO_NOT_PERSIST" };
      expect(executionTargetConfigSchema.safeParse(input).success).toBe(false);
      expect(() => store.createTarget(input)).toThrow();
      expect(executionTargetConfigSchema.safeParse({ ...profile(), limits: { ...profile().limits, [key]: "DO_NOT_PERSIST" } }).success).toBe(false);
    }
    for (const credentialRef of ["-----BEGIN OPENSSH PRIVATE KEY-----\nsecret", "password=secret", "token secret", "{\"token\":\"secret\"}", ""]) {
      expect(executionTargetConfigSchema.safeParse(profile({ credentialRef })).success).toBe(false);
    }
    expect(db.query("SELECT COUNT(*) AS n FROM execution_targets").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM audit").get()).toEqual({ n: 0 });
  });

  test("requires restricted scopes and absolute POSIX paths without traversal", () => {
    expect(executionTargetConfigSchema.safeParse(profile({ pathScopes: [] })).success).toBe(false);
    expect(executionTargetConfigSchema.safeParse(profile({ pathScopes: undefined })).success).toBe(false);
    expect(executionTargetConfigSchema.parse(profile({ enforcement: "supervised", pathScopes: undefined })).pathScopes).toEqual([]);
    for (const path of ["relative", "~/app", "/srv/../etc", "/srv\n/app", "C:\\app", "/srv\\app", ""]) {
      expect(executionTargetConfigSchema.safeParse(profile({ pathScopes: [path] })).success).toBe(false);
      expect(executionTargetConfigSchema.safeParse(profile({ defaultCwd: path })).success).toBe(false);
    }
  });

  test("bounds finite integer limits, port and attestation interval", () => {
    for (const value of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER]) {
      for (const key of ["timeoutMs", "maxOutputBytes", "maxConcurrency"]) {
        expect(executionTargetConfigSchema.safeParse(profile({ limits: { ...profile().limits!, [key]: value } })).success).toBe(false);
      }
      expect(executionTargetConfigSchema.safeParse(profile({ port: value })).success).toBe(false);
      expect(executionTargetConfigSchema.safeParse(profile({ attestationIntervalDays: value })).success).toBe(false);
    }
    expect(executionTargetConfigSchema.safeParse({ ...profile(), limits: { ...profile().limits, commands: ["ls"] } }).success).toBe(false);
  });
});

describe("target registry CAS and audit", () => {
  test("creates and lists profiles without mutating the registry schema version", () => {
    const { db, store } = fixture();
    const target = store.createTarget(profile());
    expect(target).toMatchObject({ configVersion: 1, createdAt: NOW, updatedAt: NOW, retiredAt: null, enforcementAttestation: null });
    expect(store.getTarget(target.targetId)).toEqual(target);
    expect(store.listTargets()).toEqual([target]);
    db.exec(EXECUTION_TARGET_TABLES_DDL);
    expect(db.query("SELECT version FROM schema_meta").get()).toEqual({ version: 53 });
    expect(() => store.createTarget(profile())).toThrow(TargetRevisionConflictError);
    expect(db.query("SELECT action,created_at FROM audit").all()).toEqual([{ action: "execution_target.created", created_at: NOW }]);
  });

  test("rejects stale CAS and immutable target identity; no-op updates keep the version", () => {
    const { store, setNow } = fixture();
    const target = store.createTarget(profile());
    setNow(NOW + 10);
    const moved = store.updateTarget(target.targetId, 1, { host: "other.example.test", user: "other_user", defaultCwd: "/srv/other" });
    expect(moved).toMatchObject({ configVersion: 2, host: "other.example.test", user: "other_user", defaultCwd: "/srv/other", updatedAt: NOW + 10 });
    expect(() => store.updateTarget(target.targetId, 1, { enabled: false })).toThrow(TargetRevisionConflictError);
    expect(() => store.retireTarget(target.targetId, 1)).toThrow(TargetRevisionConflictError);
    expect(() => store.updateTarget(target.targetId, 2, { targetId: "hijack" } as never)).toThrow();
    expect(() => store.updateTarget(target.targetId, 2, { password: "secret" } as never)).toThrow();
    expect(store.updateTarget(target.targetId, 2, {})).toEqual(moved);
    expect(store.updateTarget(target.targetId, 2, { pathScopes: ["/var/log/", "/srv/app"] }).configVersion).toBe(2);
  });

  test("undefined patch fields do not reset defaults or re-enable a disabled target", () => {
    const { store } = fixture();
    const target = store.createTarget(profile({ enabled: false, port: 2222 }));
    expect(store.updateTarget(target.targetId, 1, { enabled: undefined, port: undefined, limits: undefined })).toEqual(target);
    expect(store.updateTarget(target.targetId, 1, { knownHostsRef: undefined })).toEqual(target);
  });

  test("explicit null clears the optional host-key reference without bypassing strict material checks", () => {
    const { store } = fixture();
    const target = store.createTarget(profile());
    const updated = store.updateTarget(target.targetId, 1, { knownHostsRef: null });
    expect(updated.knownHostsRef).toBeUndefined();
    expect(updated.configVersion).toBe(2);
    expect(store.getTarget(target.targetId)?.knownHostsRef).toBeUndefined();
    expect(() => store.updateTarget(target.targetId, 2, { hostKeyFingerprints: [] })).toThrow();
    expect(store.getTarget(target.targetId)?.configVersion).toBe(2);
  });

  test("failed audit insertion rolls back the target and binding transitions together", () => {
    const { db, store } = fixture();
    const target = store.createTarget(profile());
    const binding = store.bind({ agentId: "agent-a", targetId: target.targetId });
    db.exec(`CREATE TRIGGER reject_target_retirement BEFORE INSERT ON audit
      WHEN NEW.action='execution_target.retired' BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END;`);
    expect(() => store.retireTarget(target.targetId, 1)).toThrow(/audit failure/u);
    expect(store.getTarget(target.targetId)).toEqual(target);
    expect(store.getBinding(binding.bindingId)).toEqual(binding);
    expect(db.query("SELECT COUNT(*) AS n FROM audit").get()).toEqual({ n: 2 });
  });

  test("all configuration changes bump the version and invalidate prior attestation", () => {
    const { store } = fixture();
    let target = store.createTarget(profile());
    const patches = [
      { displayName: "renamed" }, { credentialRef: "credential:rotated" }, { knownHostsRef: "known-hosts:rotated" },
      { port: 2222 }, { hostKeyPolicy: "accept-new" as const }, { hostKeyFingerprints: [] },
      { pathScopes: ["/srv/app"] }, { limits: { timeoutMs: 50_000, maxOutputBytes: 2048, maxConcurrency: 1 } },
      { attestationIntervalDays: 1 }, { enabled: false }, { enforcement: "supervised" as const },
    ];
    for (const patch of patches) {
      if (target.enforcement === "restricted_ro") store.recordAttestation(attestation(target));
      const next = store.updateTarget(target.targetId, target.configVersion, patch);
      expect(next.configVersion).toBe(target.configVersion + 1);
      expect(deriveAttestationStatus(next, NOW)).toBe(next.enforcement === "supervised" ? "n/a" : "stale");
      target = next;
    }
  });

  test("retirement and recreation preserve a monotonic tombstone version and unbind old assignments", () => {
    const { store, setNow } = fixture();
    const target = store.createTarget(profile());
    const binding = store.bind({ agentId: "agent-a", targetId: target.targetId });
    store.recordAttestation(attestation(target));
    setNow(NOW + 1);
    const retired = store.retireTarget(target.targetId, 1);
    expect(retired).toMatchObject({ configVersion: 2, retiredAt: NOW + 1, enabled: false });
    expect(store.getTarget(target.targetId)).toBeNull();
    expect(store.listTargets()).toEqual([]);
    expect(store.getTarget(target.targetId, { includeRetired: true })).toEqual(retired);
    expect(store.listTargets({ includeRetired: true })).toEqual([retired]);
    expect(store.getBinding(binding.bindingId)).toBeNull();
    expect(store.getBinding(binding.bindingId, { includeUnbound: true })).toMatchObject({ revision: 2, unboundAt: NOW + 1 });
    expect(() => store.createTarget(profile())).toThrow(TargetRevisionConflictError);
    const recreated = store.createTarget(profile({ host: "new.example.test" }), retired.configVersion);
    expect(recreated.configVersion).toBe(3);
    expect(deriveAttestationStatus(recreated, NOW + 1)).toBe("missing");
    expect(store.listBindings()).toEqual([]);
    expect(() => store.updateTarget(target.targetId, target.configVersion, { enabled: false })).toThrow(TargetRevisionConflictError);
    expect(() => store.recordAttestation(attestation(target))).toThrow(TargetRevisionConflictError);
  });

  test("audit stores change metadata, not private references or probe payloads", () => {
    const { db, store } = fixture();
    const target = store.createTarget(profile());
    store.recordAttestation(attestation(target));
    store.updateTarget(target.targetId, 1, { credentialRef: "credential:rotated-private" });
    const audit = JSON.stringify(db.query("SELECT * FROM audit").all());
    expect(audit).not.toContain("credential:lab-key");
    expect(audit).not.toContain("known-hosts:lab");
    expect(audit).not.toContain("credential:rotated-private");
    expect(audit).toContain("execution_target.attested");
  });
});

describe("many-to-many Agent target bindings", () => {
  test("shares targets and binds multiple targets to one existing Agent", () => {
    const { store } = fixture();
    store.createTarget(profile());
    store.createTarget(profile({ targetId: "lab-02" }));
    const a = store.bind({ agentId: "agent-a", targetId: "lab-01" });
    const b = store.bind({ agentId: "agent-b", targetId: "lab-01" });
    store.bind({ agentId: "agent-a", targetId: "lab-02" });
    expect(a.bindingId).not.toBe(b.bindingId);
    expect(store.listBindings({ targetId: "lab-01" })).toHaveLength(2);
    expect(store.listBindings({ agentId: "agent-a" })).toHaveLength(2);
    expect(store.bindingFor("agent-a", "lab-01")).toEqual(a);
    expect(() => store.bind({ agentId: "missing", targetId: "lab-01" })).toThrow(/agent not found/i);
    expect(() => store.bind({ agentId: "agent-a", targetId: "missing" })).toThrow(/target not found/i);
    expect(() => store.bind({ agentId: "agent-a", targetId: "lab-01" })).toThrow(TargetRevisionConflictError);
  });

  test("binding updates preserve identity and reject execution profile overrides", () => {
    const { store } = fixture();
    store.createTarget(profile());
    const bound = store.bind({ agentId: "agent-a", targetId: "lab-01" });
    for (const patch of [{ targetId: "lab-02" }, { agentId: "agent-b" }, { user: "root" }, { credentialRef: "credential:root" }, { defaultCwd: "/" }]) {
      expect(() => store.updateBinding(bound.bindingId, 1, patch as never)).toThrow();
    }
    for (const patch of [{ user: "root" }, { credentialRef: "credential:root" }, { defaultCwd: "/" }]) {
      expect(() => store.bind({ agentId: "agent-b", targetId: "lab-01", ...patch } as never)).toThrow();
    }
    expect(store.getBinding(bound.bindingId)).toEqual(bound);
    const disabled = store.updateBinding(bound.bindingId, 1, { enabled: false });
    expect(disabled).toMatchObject({ ...bound, enabled: false, revision: 2 });
    expect(() => store.updateBinding(bound.bindingId, 1, { enabled: true })).toThrow(TargetRevisionConflictError);
    expect(() => store.unbind(bound.bindingId, 1)).toThrow(TargetRevisionConflictError);
    expect(store.updateBinding(bound.bindingId, 2, { enabled: true }).revision).toBe(3);
  });

  test("unbind/rebind advances the stable pair revision and cannot revive stale CAS", () => {
    const { store, setNow } = fixture();
    store.createTarget(profile());
    const bound = store.bind({ agentId: "agent-a", targetId: "lab-01" });
    setNow(NOW + 5);
    const unbound = store.unbind(bound.bindingId, 1);
    expect(unbound).toMatchObject({ revision: 2, enabled: false, unboundAt: NOW + 5 });
    expect(store.bindingFor("agent-a", "lab-01")).toBeNull();
    expect(store.listBindings()).toEqual([]);
    expect(store.listBindings({ includeUnbound: true })).toEqual([unbound]);
    expect(() => store.bind({ agentId: "agent-a", targetId: "lab-01" }, 1)).toThrow(TargetRevisionConflictError);
    expect(() => store.bind({ agentId: "agent-a", targetId: "lab-01" })).toThrow(TargetRevisionConflictError);
    const rebound = store.bind({ agentId: "agent-a", targetId: "lab-01" }, 2);
    expect(rebound).toMatchObject({ bindingId: bound.bindingId, revision: 3, enabled: true, unboundAt: null });
    expect(() => store.updateBinding(bound.bindingId, 1, { enabled: false })).toThrow(TargetRevisionConflictError);
    expect(() => store.unbind(bound.bindingId, 2)).toThrow(TargetRevisionConflictError);
  });

  test("returns configuration eligibility, never an execution grant or read-only claim", () => {
    const { db, store, setNow } = fixture();
    const target = store.createTarget(profile());
    const binding = store.bind({ agentId: "agent-a", targetId: target.targetId });
    expect(store.eligibilityForAgent("agent-a")[0]).toMatchObject({ eligible: false, reason: "attestation_missing" });
    store.recordAttestation(attestation(target));
    expect(store.eligibilityForAgent("agent-a")[0]).toMatchObject({ eligible: true, reason: "eligible" });
    setNow(NOW + 7 * DAY);
    expect(store.eligibilityForAgent("agent-a")[0]).toMatchObject({ eligible: false, reason: "attestation_stale" });
    store.updateTarget(target.targetId, 1, { enforcement: "supervised", pathScopes: [] });
    const eligibility = store.eligibilityForAgent("agent-a")[0]!;
    expect(eligibility).toMatchObject({ eligible: true, target: { enforcement: "supervised", attestationStatus: "n/a" } });
    expect(JSON.stringify(eligibility)).not.toMatch(/credentialRef|knownHostsRef|readOnly|grantId/u);
    store.updateBinding(binding.bindingId, 1, { enabled: false });
    expect(store.eligibilityForAgent("agent-a")[0]?.reason).toBe("binding_disabled");
    store.updateBinding(binding.bindingId, 2, { enabled: true });
    store.updateTarget(target.targetId, 2, { enabled: false });
    expect(store.eligibilityForAgent("agent-a")[0]?.reason).toBe("target_disabled");
    db.query("UPDATE agents SET enabled=0 WHERE agent_id=?").run("agent-a");
    expect(store.eligibilityForAgent("agent-a")[0]?.reason).toBe("agent_disabled");
  });
});

describe("trusted Runtime attestation and public projection", () => {
  test("current complete probes are fresh until the exact default seven-day boundary", () => {
    const { store, setNow } = fixture();
    const target = store.createTarget(profile());
    expect(deriveAttestationStatus(target, NOW)).toBe("missing");
    const recorded = store.recordAttestation(attestation(target));
    expect(recorded.configVersion).toBe(1);
    expect(recorded.host).toBe(target.host);
    expect(deriveAttestationStatus(recorded, NOW)).toBe("fresh");
    expect(deriveAttestationStatus(recorded, NOW + 7 * DAY - 1)).toBe("fresh");
    expect(deriveAttestationStatus(recorded, NOW + 7 * DAY)).toBe("stale");
    setNow(NOW + 7 * DAY);
    expect(store.getPublicTarget(target.targetId)?.attestationStatus).toBe("stale");
  });

  test("delayed ingestion preserves persisted configuration timestamps and probe-time freshness", () => {
    const { store, setNow } = fixture();
    const target = store.createTarget(profile());
    setNow(NOW + 2 * DAY);
    const recorded = store.recordAttestation(attestation(target, { probedAt: NOW + DAY }));
    const persisted = store.getTarget(target.targetId)!;
    expect(recorded).toEqual(persisted);
    expect(persisted.configVersion).toBe(target.configVersion);
    expect(persisted.createdAt).toBe(target.createdAt);
    expect(persisted.updatedAt).toBe(target.updatedAt);
    expect(persisted.enforcementAttestation?.probedAt).toBe(NOW + DAY);
    expect(deriveAttestationStatus(persisted, NOW + 2 * DAY)).toBe("fresh");
    expect(store.getPublicTarget(target.targetId)?.attestationStatus).toBe("fresh");
    expect(deriveAttestationStatus(persisted, NOW + 8 * DAY - 1)).toBe("fresh");
    expect(deriveAttestationStatus(persisted, NOW + 8 * DAY)).toBe("stale");
  });

  test("custom interval expires and supervised is always n/a", () => {
    const { store } = fixture();
    const target = store.createTarget(profile({ attestationIntervalDays: 1 }));
    const recorded = store.recordAttestation(attestation(target));
    expect(deriveAttestationStatus(recorded, NOW + DAY)).toBe("stale");
    expect(deriveAttestationStatus({ ...recorded, enforcement: "supervised" }, NOW)).toBe("n/a");
    expect(deriveAttestationStatus({ ...target, enforcement: "supervised" }, NOW)).toBe("n/a");
  });

  test("rejects empty probes and strict unknown fields without changing target identity", () => {
    const { store } = fixture();
    const target = store.createTarget(profile());
    const good = attestation(target);
    for (const invalid of [{ ...good, probes: [] }, { ...good, probes: [{ path: "", result: "write_denied" }] }, { ...good, probes: [{ path: "/srv/app", result: "write_denied", token: "secret" }] }, { ...good, host: "hijack" }, { ...good, verifier: "" }, { ...good, password: "secret" }]) {
      expect(enforcementAttestationSchema.safeParse(invalid).success).toBe(false);
      expect(() => store.recordAttestation(invalid as never)).toThrow();
    }
    expect(store.getTarget(target.targetId)).toEqual(target);
    expect(deriveAttestationStatus({ ...target, enforcementAttestation: { ...good, probes: [] } }, NOW)).toBe("failed");
  });

  test("failed, missing-root, mismatched, and future probes never become fresh", () => {
    const { store } = fixture();
    const target = store.createTarget(profile());
    const good = attestation(target);
    for (const probes of [[{ path: "/srv/app", result: "write_succeeded" as const }], [{ path: "/srv/app", result: "error" as const }], [{ path: "/srv/app/subdir", result: "write_denied" as const }, { path: "/var/log", result: "write_denied" as const }]]) {
      expect(deriveAttestationStatus({ ...target, enforcementAttestation: { ...good, probes } }, NOW)).toBe("failed");
    }
    for (const patch of [{ targetId: "other" }, { configVersion: 999 }, { configDigest: "0".repeat(64) }, { probedAt: NOW + 1 }]) {
      expect(deriveAttestationStatus({ ...target, enforcementAttestation: { ...good, ...patch } }, NOW)).toBe("stale");
      expect(() => store.recordAttestation({ ...good, ...patch })).toThrow();
    }
    const failed = store.recordAttestation({ ...good, probes: good.probes.map((probe) => ({ ...probe, result: "write_succeeded" })) });
    expect(deriveAttestationStatus(failed, NOW)).toBe("failed");
  });

  test("a complete-root matrix containing one probe error fails attestation and denies eligibility", () => {
    const { store } = fixture();
    const target = store.createTarget(profile());
    store.bind({ agentId: "agent-a", targetId: target.targetId });
    const good = attestation(target);
    store.recordAttestation({
      ...good,
      probes: good.probes.map((probe, index) => ({ ...probe, result: index === 0 ? "error" : "write_denied" })),
    });
    const persisted = store.getTarget(target.targetId)!;
    expect(persisted.enforcementAttestation?.probes.map((probe) => probe.path)).toEqual(target.pathScopes);
    expect(deriveAttestationStatus(persisted, NOW)).toBe("failed");
    expect(store.eligibilityForAgent("agent-a")[0]).toMatchObject({
      eligible: false, reason: "attestation_failed", target: { attestationStatus: "failed" },
    });
  });

  test("does not reuse an old configuration result or overwrite a newer probe with a delayed one", () => {
    const { store, setNow } = fixture();
    const target = store.createTarget(profile());
    const first = attestation(target);
    store.recordAttestation(first);
    setNow(NOW + 20);
    store.recordAttestation({ ...first, probedAt: NOW + 10 });
    expect(() => store.recordAttestation(first)).toThrow(TargetRevisionConflictError);
    const changed = store.updateTarget(target.targetId, 1, { host: "repointed.example.test" });
    expect(deriveAttestationStatus(changed, NOW + 20)).toBe("stale");
    expect(() => store.recordAttestation(first)).toThrow(TargetRevisionConflictError);
    expect(() => store.recordAttestation({ ...first, configVersion: 2 })).toThrow();
    expect(() => store.recordAttestation(attestation(changed))).toThrow();
    const current = store.recordAttestation(attestation(changed, { probedAt: NOW + 20 }));
    expect(deriveAttestationStatus(current, NOW + 20)).toBe("fresh");
  });

  test("same-time attestation replay is idempotent but conflicting results cannot overwrite", () => {
    const { db, store } = fixture();
    const target = store.createTarget(profile());
    const result = attestation(target);
    store.recordAttestation(result);
    const count = db.query("SELECT COUNT(*) AS n FROM audit").get();
    store.recordAttestation(result);
    expect(db.query("SELECT COUNT(*) AS n FROM audit").get()).toEqual(count);
    expect(() => store.recordAttestation({ ...result, verifier: "runtime:different" })).toThrow(TargetRevisionConflictError);
  });

  test("public projection allowlists owner-visible metadata without references or private values", () => {
    const { store } = fixture();
    const target = store.createTarget(profile());
    const recorded = store.recordAttestation(attestation(target));
    const projected = publicExecutionTarget({ ...recorded, privateKey: "hidden-key", token: "hidden-token" } as ExecutionTarget, NOW);
    expect(projected).toMatchObject({ host: target.host, user: target.user, defaultCwd: target.defaultCwd, hostKeyFingerprints: [fingerprint], attestationStatus: "fresh" });
    expect(JSON.stringify(projected)).not.toMatch(/credentialRef|knownHostsRef|hidden-key|hidden-token|privateKey/u);
    expect(store.getPublicTarget(target.targetId)).toEqual(projected);
    expect(store.listPublicTargets()).toEqual([projected]);
    expect(store.getPublicTarget("missing")).toBeNull();
  });

  test("profiles, attestations, tombstones and binding epochs persist on database reopen", () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-targets-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const filename = join(root, "registry.sqlite");
    const first = fixture(filename);
    const target = first.store.createTarget(profile());
    first.store.recordAttestation(attestation(target));
    const bound = first.store.bind({ agentId: "agent-a", targetId: target.targetId });
    const secondTarget = first.store.createTarget(profile({ targetId: "retired" }));
    first.store.retireTarget(secondTarget.targetId, 1);
    first.store.unbind(bound.bindingId, 1);
    first.db.close();
    const second = fixture(filename);
    expect(second.store.getPublicTarget(target.targetId)?.attestationStatus).toBe("fresh");
    expect(second.store.createTarget(profile({ targetId: "retired" }), 2).configVersion).toBe(3);
    expect(second.store.bind({ agentId: "agent-a", targetId: target.targetId }, 2)).toMatchObject({ bindingId: bound.bindingId, revision: 3 });
    const otherConnection = fixture(filename);
    otherConnection.store.updateTarget(target.targetId, 1, { host: "concurrent.example.test" });
    expect(() => second.store.updateTarget(target.targetId, 1, { host: "lost-update.example.test" })).toThrow(TargetRevisionConflictError);
    expect(() => second.store.recordAttestation(attestation(target))).toThrow(TargetRevisionConflictError);
    otherConnection.store.updateBinding(bound.bindingId, 3, { enabled: false });
    expect(() => second.store.unbind(bound.bindingId, 3)).toThrow(TargetRevisionConflictError);
    expect(second.store.getTarget(target.targetId)?.host).toBe("concurrent.example.test");
    otherConnection.db.query("DELETE FROM agents WHERE agent_id=?").run("agent-a");
    expect(second.store.eligibilityForAgent("agent-a")[0]?.reason).toBe("agent_missing");
  });
});
