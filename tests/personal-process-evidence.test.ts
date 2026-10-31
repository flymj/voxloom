import {removeMultiTwinFixtureSchema} from './helpers/offline-control-migration.ts';
import {runOfflineGateForTest} from '../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts';
import { installAccountTestPlugin, removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { agentRun } from "@aerie/agent-core";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore, PersonalRecoveryError, migratePersonalControlToCurrent, type PersonalProcessEvidence } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalProcessHost } from "../src/accounts/personal-tools/process-host.ts";
import { probeProcessGroup, readBootId, readProcessIdentity, runtimeProcessGroupId } from "../src/accounts/personal-tools/process-evidence.ts";
import { buildDwsLaunch } from "../src/accounts/personal-tools/provider-runner.ts";
import { createDwsProviderRuntime } from "../src/accounts/personal-tools/provider-runtime.ts";
import { runPersonalRecover } from "../src/accounts/personal-tools/recover.ts";

const A = "11111111-1111-4111-8111-111111111111";
const NOW = 1_700_000_000_000;
const SAME_BOOT = NOW - 60_000; // this boot began before the crashed process
const LATER_BOOT = NOW + 60_000;
const BOOT_A = "boot-a-00000001";
const roots: string[] = [];
const stores: PersonalControlStore[] = [];
const runtimes: Array<{ shutdown(): Promise<void> }> = [];
const killers: Array<() => void> = [];
const tmp = () => { const r = realpathSync(mkdtempSync(join(tmpdir(), "personal-evidence-"))); roots.push(r); return r; };
const open = (root: string) => { const s = PersonalControlStore.open(root, { isUserEnabled: () => true }); stores.push(s); return s; };
const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const dbFile = (root: string) => join(root, "control/personal-tools.sqlite");
const admin = () => process.geteuid!();
afterEach(async () => {
  for (const k of killers.splice(0)) try { k(); } catch { /* gone */ }
  for (const rt of runtimes.splice(0)) await rt.shutdown();
  for (const s of stores.splice(0)) try { s.close(); } catch { /* closed */ }
  for (const r of roots.splice(0)) removeAccountTestRoot(r);
});
const rows = <T>(root: string, sql: string) => { const db = new Database(dbFile(root)); try { return db.query(sql).all() as T[]; } finally { db.close(); } };
type Row = { os_pgid: number | null; os_start_fingerprint: string | null; os_boot_id: string | null; os_boot_time_ms: number | null; phase: string; supervisor_handle: string | null };
const evidenceRow = (root: string) => rows<Row>(root, "SELECT * FROM personal_process_intents")[0]!;

/** Occupied claim with a spawned intent that recorded the given (synthetic) evidence, then a crash (store closed unacknowledged). */
function crashed(evidence: PersonalProcessEvidence | null) {
  const root = tmp(); const store = open(root);
  installAccountTestPlugin(store, A, "dws");
  const claim = store.claimProvider(A, "dws", "auth", NOW);
  const { generation } = store.beginCandidate(claim, "attempt-1", NOW);
  const intent = store.armCandidate(claim, "attempt-1", generation, NOW);
  store.startClaimedProcess(intent, () => "supervisor-handle-0001", NOW, evidence ? () => evidence : undefined);
  store.close(); stores.pop();
  return { root };
}
const synthetic = (over: Partial<PersonalProcessEvidence> = {}): PersonalProcessEvidence =>
  ({ pgid: 4_242_424, startFingerprint: "linux:1000", bootId: BOOT_A, bootTimeMs: SAME_BOOT, ...over });
const deps = (over: Record<string, unknown> = {}) => ({ uid: () => admin(), bootTimeMs: () => SAME_BOOT, bootId: () => BOOT_A,
  probeGroup: () => "gone" as const, readIdentity: () => null, ...over });
const recover = (root: string, d = deps(), dryRun = false) => runPersonalRecover({ root, userId: A, provider: "dws", dryRun }, d);
const busy = (root: string) => { const s = open(root); try { s.claimProvider(A, "dws", "auth", NOW + 10); return false; } catch { return true; } finally { s.close(); stores.pop(); } };

describe("schema v9", () => {
  test("fresh database is v36 with nullable evidence columns", () => {
    const root = tmp(); open(root).accounts(A);
    const db = new Database(dbFile(root));
    try {
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 36 });
      const columns = (db.query("PRAGMA table_info(personal_process_intents)").all() as Array<{ name: string; notnull: number }>);
      for (const name of ["os_pgid", "os_start_fingerprint", "os_boot_id", "os_boot_time_ms"]) expect(columns.find((c) => c.name === name)?.notnull).toBe(0);
    } finally { db.close(); }
  });

  test("migrates an actual v6 database keeping rows, evidence NULL for old intents", () => {
    const { root } = crashed(synthetic());
    const db = new Database(dbFile(root));
    removeMultiTwinFixtureSchema(db);
    db.exec("DROP TRIGGER personal_capture_eligibility_immutable; DROP TRIGGER personal_consumer_claim_insert; DROP TRIGGER personal_consumer_claim_bind; DROP TRIGGER personal_consumer_intent_immutable; DROP TRIGGER personal_consumer_intent_insert; DROP INDEX personal_claim_consumer; DROP INDEX personal_intent_consumer; ALTER TABLE personal_requests DROP COLUMN plugin_capture_eligible; ALTER TABLE personal_provider_claims DROP COLUMN consumer_request_id; ALTER TABLE personal_provider_claims DROP COLUMN consumer_runtime_ticket; ALTER TABLE personal_process_intents DROP COLUMN consumer_request_id; DROP TABLE personal_plugin_preparations; DROP TABLE personal_plugin_snapshots; DROP TABLE personal_plugin_claim_resources; DROP TABLE personal_plugin_binding_resources; DROP TABLE personal_plugin_commands; DROP TABLE personal_plugin_installations; DROP TABLE plugin_dependency_references; DROP TABLE plugin_dependency_selections; DROP TABLE plugin_dependency_bindings; DROP TABLE plugin_bootstrap; DROP TABLE plugin_lifecycle_history; DROP TABLE plugin_references; DROP TABLE plugin_active; DROP TABLE plugin_versions; DROP TABLE a2a_artifact_links; DROP TABLE a2a_inbound_tasks; DROP TABLE agent_artifact_grants; DROP TABLE agent_artifacts; DROP TABLE agent_waiters; DROP TABLE agent_messages; DROP TABLE agent_calls; DROP TABLE personal_schedule_runs; DROP TABLE personal_schedules; ALTER TABLE personal_process_intents DROP COLUMN os_pgid; ALTER TABLE personal_process_intents DROP COLUMN os_start_fingerprint;"
      + "ALTER TABLE personal_process_intents DROP COLUMN os_boot_id; ALTER TABLE personal_process_intents DROP COLUMN os_boot_time_ms; ALTER TABLE personal_requests DROP COLUMN team_context_json; DROP TABLE twin_resource_notices; DROP TABLE twin_drafts; DROP TABLE twin_owner_replies; DROP TABLE twin_result_facts; DROP TABLE twin_trigger_history; DROP TABLE twin_active_tasks; DROP TABLE twin_mcp_audit; DROP TABLE twin_triggers; DROP TABLE twin_context; DROP TABLE twin_events; DROP TABLE twin_candidates; DROP TABLE twin_groups; DROP TABLE IF EXISTS twin_self_catchup; DROP TABLE twin_configs; DROP TABLE personal_twin_stream_subscriptions; DROP TABLE personal_twin_stream_owners; DROP TABLE personal_twin_stream_fences; DROP INDEX personal_twin_stream_occupation; DROP TRIGGER personal_claim_kind_immutable; DROP INDEX personal_provider_occupation; ALTER TABLE personal_provider_claims DROP COLUMN stream_slot; ALTER TABLE personal_provider_claims DROP COLUMN claim_kind; CREATE UNIQUE INDEX personal_provider_occupation ON personal_provider_claims(user_id,provider) WHERE released_at IS NULL; PRAGMA user_version=6;");
    const before=db.serialize();
    expect(()=>runOfflineGateForTest(db,root,()=>({supported:true,servicesDisabledAndStopped:true,otherDatabaseHolders:[],oldWorkers:[]}),()=>migratePersonalControlToCurrent(db))).toThrow('twin_upgrade_durable_work_outstanding');
    expect(db.serialize()).toEqual(before);
    // Exercise SQL row preservation independently; the production gate must refuse this occupied fixture.
    db.transaction(()=>migratePersonalControlToCurrent(db)).immediate();
    db.close();
    const migrated = open(root);
    expect(rows<{ user_version: number }>(root, "PRAGMA user_version")).toEqual([{ user_version: 36 }]);
    expect(evidenceRow(root)).toMatchObject({ phase: "spawned", supervisor_handle: "supervisor-handle-0001", os_pgid: null, os_start_fingerprint: null, os_boot_id: null, os_boot_time_ms: null });
    expect(rows(root, "PRAGMA foreign_key_check")).toEqual([]);
    migrated.close(); stores.pop();
    // Idempotent reopen; the old intent falls back to the boot-time rule.
    open(root).close(); stores.pop();
    expect(recover(root, deps({ bootTimeMs: () => SAME_BOOT })).code).toBe("process_not_verified_gone");
    expect(recover(root, deps({ bootTimeMs: () => LATER_BOOT })).code).toBe("recovered");
  });

  test.each([37, 38, 99])("refuses schema version %s without clobbering the database", async (version) => {
    const { root } = crashed(null);
    const db = new Database(dbFile(root)); db.exec(`PRAGMA user_version=${version}`); db.close();
    const before = await Bun.file(dbFile(root)).bytes();
    expect(() => PersonalControlStore.open(root, { isUserEnabled: () => true })).toThrow();
    expect(await Bun.file(dbFile(root)).bytes()).toEqual(before);
  });

  test("malformed evidence is dropped, never a start failure", () => {
    for (const bad of [synthetic({ pgid: 1 }), synthetic({ pgid: 1.5 }), synthetic({ startFingerprint: "" }), synthetic({ bootId: "x y" })]) {
      const { root } = crashed(bad);
      expect(evidenceRow(root)).toMatchObject({ phase: "spawned", os_pgid: null, os_start_fingerprint: null });
    }
  });
});

describe("recovery rule with recorded process evidence", () => {
  test("records the evidence atomically with the handle", () => {
    const { root } = crashed(synthetic());
    expect(evidenceRow(root)).toMatchObject({ phase: "spawned", supervisor_handle: "supervisor-handle-0001", os_pgid: 4_242_424,
      os_start_fingerprint: "linux:1000", os_boot_id: BOOT_A, os_boot_time_ms: SAME_BOOT });
  });

  test("same boot: group gone and the pid reused by another process qualifies", () => {
    const { root } = crashed(synthetic());
    const d = deps({ readIdentity: () => ({ pgid: 77, fingerprint: "linux:99999" }) });
    expect(recover(root, d, true).code).toBe("would_recover");
    expect(busy(root)).toBe(true);
    expect(recover(root, d)).toMatchObject({ ok: true, code: "recovered", intentsClosed: 1 });
    expect(busy(root)).toBe(false);
  });

  test("same boot: group gone and no process holds the pid qualifies", () => {
    const { root } = crashed(synthetic());
    expect(recover(root).code).toBe("recovered");
  });

  test("same boot: a live process with the SAME start fingerprint is refused", () => {
    const { root } = crashed(synthetic());
    expect(recover(root, deps({ readIdentity: () => ({ pgid: 4_242_424, fingerprint: "linux:1000" }) })).code).toBe("process_not_verified_gone");
    expect(busy(root)).toBe(true);
  });

  test("same boot: a present group (live or EPERM) is refused even if the leader fingerprint differs", () => {
    const { root } = crashed(synthetic());
    expect(recover(root, deps({ probeGroup: () => "present", readIdentity: () => null })).code).toBe("process_not_verified_gone");
    expect(recover(root, deps({ probeGroup: () => { throw new Error("EPERM-ish"); } })).code).toBe("process_not_verified_gone");
    expect(recover(root, deps({ readIdentity: () => { throw new Error("ps failed"); } })).code).toBe("process_not_verified_gone");
    expect(busy(root)).toBe(true);
  });

  test("boot id change qualifies without consulting the group", () => {
    const { root } = crashed(synthetic());
    const d = deps({ bootId: () => "boot-b-00000002", probeGroup: () => "present", readIdentity: () => ({ pgid: 1, fingerprint: "linux:1000" }) });
    expect(recover(root, d).code).toBe("recovered");
  });

  test("an unreadable current boot id does not count as a boot change", () => {
    const { root } = crashed(synthetic());
    expect(recover(root, deps({ bootId: () => null, probeGroup: () => "present" })).code).toBe("process_not_verified_gone");
  });

  test("same boot id with a shifted btime (clock step) and a live process is refused", () => {
    const { root } = crashed(synthetic());
    const d = deps({ bootTimeMs: () => LATER_BOOT, bootId: () => BOOT_A, probeGroup: () => "present" });
    expect(recover(root, d).code).toBe("process_not_verified_gone");
    expect(busy(root)).toBe(true);
    // The same shift without a boot id on the current side still falls back to the time rule.
    expect(recover(root, deps({ bootTimeMs: () => LATER_BOOT, bootId: () => null, probeGroup: () => "present" })).code).toBe("recovered");
  });

  test("intents without evidence keep the boot-time rule", () => {
    const { root } = crashed(null);
    expect(evidenceRow(root).os_pgid).toBeNull();
    // Even a provably gone group cannot help: nothing recorded to probe.
    expect(recover(root, deps({ probeGroup: () => "gone" })).code).toBe("process_not_verified_gone");
    expect(recover(root, deps({ bootTimeMs: () => LATER_BOOT })).code).toBe("recovered");
  });

  test("the store re-checks the recorded evidence and requires a real observation", () => {
    const { root } = crashed(synthetic());
    const store = open(root);
    const plan = store.inspectProviderClaim(A, "dws")!;
    const i = plan.intents[0]!;
    expect(i).toMatchObject({ osPgid: 4_242_424, osStartFingerprint: "linux:1000", osBootId: BOOT_A });
    const base = { nonce: i.nonce, supervisorHandle: i.supervisorHandle, osPgid: i.osPgid, osStartFingerprint: i.osStartFingerprint };
    const reason = (p: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
      try { store.recoverProviderClaim(A, "dws", { ticket: plan.ticket, bootTimeMs: SAME_BOOT, bootId: BOOT_A, processes: [{ ...base, ...p }], ...extra } as never); } catch (e) { return (e as PersonalRecoveryError).reason; }
      return "none";
    };
    expect(reason({ osPgid: 4_242_425, group: "gone", leaderFingerprint: null })).toBe("EVIDENCE_MISMATCH");
    expect(reason({ osPgid: null, group: "gone", leaderFingerprint: null })).toBe("EVIDENCE_MISMATCH");
    expect(reason({ osStartFingerprint: "linux:1001", group: "gone", leaderFingerprint: null })).toBe("EVIDENCE_MISMATCH");
    expect(reason({})).toBe("PROCESS_NOT_VERIFIED_GONE");
    expect(reason({ group: "gone" })).toBe("PROCESS_NOT_VERIFIED_GONE");
    expect(reason({ group: "present", leaderFingerprint: null })).toBe("PROCESS_NOT_VERIFIED_GONE");
    expect(reason({ group: "gone", leaderFingerprint: "linux:1000" })).toBe("PROCESS_NOT_VERIFIED_GONE");
    expect(reason({ group: "gone", leaderFingerprint: "linux:1000" }, { bootId: null })).toBe("PROCESS_NOT_VERIFIED_GONE");
    expect(reason({ group: "gone", leaderFingerprint: "linux:1001" })).toBe("none");
  });
});

describe("real processes", () => {
  const canRead = process.platform === "linux" || process.platform === "darwin";
  test.skipIf(!canRead)("process identity reader sees this process and a missing pid", () => {
    const me = readProcessIdentity(process.pid)!;
    expect(me.fingerprint).toMatch(/^(linux:\d+|ps:.+)$/);
    expect(readProcessIdentity(process.pid)).toEqual(me);
    expect(readProcessIdentity(2_147_483_000)).toBeNull();
    expect(probeProcessGroup(2_147_483_000)).toBe("gone");
  });

  test.skipIf(!canRead)("D2 unsandboxed runtime path records the real pgid, fingerprint and boot identity", async () => {
    const root = tmp();
    const body = "#!/bin/sh\necho \"pid=$$\"\n";
    const path = join(root, "dws"); writeFileSync(path, body); chmodSync(path, 0o755);
    const store = open(root);
    const rt = createDwsProviderRuntime({ platformRoot: root, store, env: { VOXLOOM_DWS_BINARY: path, VOXLOOM_DWS_SHA256: sha(body) }, platform: "linux" });
    runtimes.push(rt);
    installAccountTestPlugin(store, A, "dws");
  const claim = store.claimProvider(A, "dws", "auth");
    const { generation } = store.beginCandidate(claim, "fake-run");
    const intent = store.armCandidate(claim, "fake-run", generation);
    const dir = rt.dirs.ensureGenerationDir(A, "dws", generation);
    const binary = rt.verifyBinary(); if (!binary.ok) throw new Error("fixture");
    const launch = buildDwsLaunch({ mode: "unsandboxed", binary, dir: dir.dir, argv: [], deadline: Date.now() + 15_000 });
    const outcome = await rt.host.run({ intent, runId: "fake-run", prepared: launch.prepared, deadlineAt: launch.deadlineAt, signal: new AbortController().signal });
    expect(outcome).toMatchObject({ cleanup: "confirmed", returncode: 0 });
    const pid = Number(/pid=(\d+)/.exec(outcome.stdout)![1]);
    const row = evidenceRow(root);
    expect(row.os_pgid).toBe(pid);
    expect(row.os_start_fingerprint).toMatch(/^(linux:\d+|ps:.+)$/);
    expect(row.os_boot_id).toBe(readBootId());
    expect(row.os_boot_time_ms).toBeGreaterThan(0);
  });

  test("the default Runtime (sandboxed) supervisor path records no OS evidence", () => {
    expect(runtimeProcessGroupId({}, "proc_x")).toBeNull();
    expect(runtimeProcessGroupId(new agentRun.ProcessControlService(), "proc_missing")).toBeNull();
  });

  test.skipIf(!canRead)("crash without reboot: refused while the group runs, recovered once it is gone", async () => {
    const root = tmp();
    const service = new agentRun.ProcessControlService();
    // Hang wait() so the host never acknowledges closure, as after a console crash.
    const supervisor = { start: (o: Parameters<typeof service.start>[0]) => service.start(o), wait: () => new Promise<never>(() => {}),
      terminate: () => undefined, processGroupId: (id: string) => runtimeProcessGroupId(service, id) };
    const store = open(root);
    installAccountTestPlugin(store, A, "dws");
  const claim = store.claimProvider(A, "dws", "auth");
    const { generation } = store.beginCandidate(claim, "crash-run");
    const intent = store.armCandidate(claim, "crash-run", generation);
    const host = new PersonalProcessHost({ store, supervisor, assertReady: () => {} });
    void host.run({ intent, runId: "crash-run", deadlineAt: Date.now() + 30_000, signal: new AbortController().signal,
      prepared: { command: ["/bin/sh", "-c", "sleep 60"], cwd: root, environment: { PATH: "/usr/bin:/bin" } } }).catch(() => {});
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && evidenceRow(root).os_pgid === null) await Bun.sleep(20);
    const row = evidenceRow(root);
    expect(row.os_pgid).toBeGreaterThan(1);
    const pgid = row.os_pgid!;
    killers.push(() => process.kill(-pgid, "SIGKILL"));
    expect(readProcessIdentity(pgid)?.fingerprint).toBe(row.os_start_fingerprint!);
    store.close(); stores.pop();
    // Same boot, real probes: the group is alive, so recovery refuses and kills nothing.
    expect(runPersonalRecover({ root, userId: A, provider: "dws", dryRun: false })).toMatchObject({ ok: false, code: "process_not_verified_gone" });
    expect(probeProcessGroup(pgid)).toBe("present");
    expect(busy(root)).toBe(true);
    // The group is killed externally (the crashed console's child dies / is killed by the operator).
    process.kill(-pgid, "SIGKILL");
    const reaped = Date.now() + 5_000;
    while (Date.now() < reaped && probeProcessGroup(pgid) !== "gone") await Bun.sleep(20);
    expect(probeProcessGroup(pgid)).toBe("gone");
    expect(runPersonalRecover({ root, userId: A, provider: "dws", dryRun: false })).toMatchObject({ ok: true, code: "recovered", intentsClosed: 1 });
    expect(busy(root)).toBe(false);
    await service.shutdown();
  });
});
