import {installBuiltinFixture,removeBuiltinFixture} from './helpers/plugin-builtins.ts';
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlError, PersonalControlStore, PersonalRecoveryError } from "../src/accounts/personal-tools/control-store.ts";
import { createPersonalCredentialDirs } from "../src/accounts/personal-tools/credential-dirs.ts";
import { renderPersonalRecover, runPersonalRecover } from "../src/accounts/personal-tools/recover.ts";
import { runCli } from "../src/cli.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const NOW = 1_700_000_000_000;
const AFTER_CRASH_BOOT = NOW + 60_000; // a boot that began after the crashed session
const identity = { subjectId: "person", organizationId: "org", displayName: "Alice" };
const capabilities = [{ id: "dws" as const, ready: true, reason: null }];
const stores: PersonalControlStore[] = [];
const roots: string[] = [];
const open = (path: string) => { const s = PersonalControlStore.open(path, { isUserEnabled: () => true }); stores.push(s); return s; };
const admin = () => process.geteuid!();
afterEach(() => {
  for (const s of stores.splice(0)) try { s.close(); } catch { /* closed */ }
  for (const r of roots.splice(0)) removeBuiltinFixture(r);
});

/** Connected generation 1, then a live auth session whose process was started and never closed, then a crash. */
function crashed() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-recover-"))); roots.push(root);
  const dirs = createPersonalCredentialDirs(root);
  const first = open(root);
  installBuiltinFixture(first,A,"dws");  const c = first.claimProvider(A, "dws", "auth", NOW);
  first.beginCandidate(c, "first", NOW);
  first.activateCandidate(c, "first", 1, identity, capabilities, NOW);
  first.releaseClaim(c);
  dirs.ensureGenerationDir(A, "dws", 1);
  const { session, claim } = first.reserveAuthSession(A, "dws", 60_000, NOW + 1);
  const intent = first.armCandidate(claim, session.attemptId, session.generation, NOW + 2);
  dirs.ensureGenerationDir(A, "dws", session.generation);
  first.startClaimedProcess(intent, () => "supervisor-handle-0001", NOW + 3);
  first.close(); stores.pop(); // crash: nothing was acknowledged
  const reopened = open(root); // reopening expires the live session; the claim stays occupied
  return { root, dirs, store: reopened, session, candidate: session.generation };
}
const deps = (boot = AFTER_CRASH_BOOT, uid = admin()) => ({ uid: () => uid, bootTimeMs: () => boot });
const recover = (root: string, dryRun = false, d = deps()) => runPersonalRecover({ root, userId: A, provider: "dws", dryRun }, d);
function claimBusy(store: PersonalControlStore) {
  try { store.claimProvider(A, "dws", "auth", NOW + 10); return false; } catch (e) { return e instanceof PersonalControlError && e.code === "CONFLICT"; }
}

describe("operator recovery of an occupied provider claim", () => {
  test("starting point: crash leaves the session expired and the claim occupied", () => {
    const { store, session } = crashed();
    expect(store.readAuthSession(A, session.sessionId, NOW + 4).status).toBe("expired");
    expect(claimBusy(store)).toBe(true);
  });

  test("recovers: releases the claim, marks the session, removes ONLY the candidate dir, keeps the binding", () => {
    const { root, dirs, store, session, candidate } = crashed();
    store.close(); stores.pop();
    const result = recover(root);
    expect(result).toMatchObject({ ok: true, code: "recovered", intentsClosed: 1, generationsRemoved: 1, cleanupFailed: false });
    expect(existsSync(join(dirs.root, A, "dws", `generation-${candidate}`))).toBe(false);
    expect(existsSync(join(dirs.root, A, "dws", "generation-1"))).toBe(true);
    const after = open(root);
    expect(after.readAuthSession(A, session.sessionId)).toMatchObject({ errorCode: "operator_recovered", status: "expired" });
    expect(after.accounts(A).find((a) => a.provider === "dws")).toMatchObject({ state: "connected", generation: 1, identity });
    expect(after.reserveAuthSession(A, "dws", 60_000, Date.now()).session.status).toBe("active");
    const text = renderPersonalRecover(result);
    expect(text).toContain(A); expect(text).not.toContain(root);
  });

  test("a session still active in the store becomes failed/operator_recovered", () => {
    const { root, store, session } = crashed();
    const db = new Database(join(root, "control/personal-tools.sqlite"));
    db.exec("UPDATE personal_auth_sessions SET status='active',error_code=NULL"); db.close();
    const plan = store.inspectProviderClaim(A, "dws")!;
    store.recoverProviderClaim(A, "dws", { ticket: plan.ticket, bootTimeMs: AFTER_CRASH_BOOT,
      processes: plan.intents.map((i) => ({ nonce: i.nonce, supervisorHandle: i.supervisorHandle })) }, { now: NOW + 5 });
    expect(store.readAuthSession(A, session.sessionId, NOW + 5)).toMatchObject({ status: "failed", errorCode: "operator_recovered" });
  });

  test("a process not provably older than this boot is refused and nothing changes", () => {
    const { root, dirs, store, candidate } = crashed();
    store.close(); stores.pop();
    const result = recover(root, false, deps(NOW - 1_000));
    expect(result).toMatchObject({ ok: false, code: "process_not_verified_gone" });
    expect(existsSync(join(dirs.root, A, "dws", `generation-${candidate}`))).toBe(true);
    expect(claimBusy(open(root))).toBe(true);
  });

  test("evidence that does not match the recorded refs is refused by the store", () => {
    const { store } = crashed();
    const plan = store.inspectProviderClaim(A, "dws")!;
    expect(plan.intents).toHaveLength(1);
    const reason = (e: Parameters<typeof store.recoverProviderClaim>[2]) => {
      try { store.recoverProviderClaim(A, "dws", e); } catch (error) { return (error as PersonalRecoveryError).reason; }
      return "none";
    };
    const good = { ticket: plan.ticket, bootTimeMs: AFTER_CRASH_BOOT, processes: plan.intents.map((i) => ({ nonce: i.nonce, supervisorHandle: i.supervisorHandle })) };
    expect(reason({ ...good, processes: [{ nonce: plan.intents[0]!.nonce, supervisorHandle: "supervisor-handle-9999" }] })).toBe("EVIDENCE_MISMATCH");
    expect(reason({ ...good, processes: [] })).toBe("EVIDENCE_MISMATCH");
    expect(reason({ ...good, ticket: "other" })).toBe("EVIDENCE_MISMATCH");
    expect(reason({ ...good, bootTimeMs: NOW })).toBe("PROCESS_NOT_VERIFIED_GONE");
    expect(claimBusy(store)).toBe(true);
    expect(reason(good)).toBe("none");
    expect(claimBusy(store)).toBe(false);
  });

  test("--dry-run reports and changes nothing", () => {
    const { root, dirs, store, candidate } = crashed();
    store.close(); stores.pop();
    const result = recover(root, true);
    expect(result).toMatchObject({ ok: true, code: "would_recover", dryRun: true, intentsClosed: 1, generationsRemoved: 1 });
    expect(existsSync(join(dirs.root, A, "dws", `generation-${candidate}`))).toBe(true);
    const after = open(root);
    expect(claimBusy(after)).toBe(true);
    expect(after.inspectProviderClaim(A, "dws")!.intents).toHaveLength(1);
  });

  test("refuses a non-owner uid and a busy store", () => {
    const { root, store } = crashed();
    store.close(); stores.pop();
    expect(recover(root, false, deps(AFTER_CRASH_BOOT, admin() + 1))).toMatchObject({ ok: false, code: "not_admin" });
    const db = new Database(join(root, "control/personal-tools.sqlite"));
    db.exec("BEGIN EXCLUSIVE");
    try { expect(recover(root).code).toBe("console_running"); } finally { db.exec("ROLLBACK"); db.close(); }
    expect(recover(root).code).toBe("recovered");
  });

  test("unknown user, unsupported provider and nothing to recover are clean messages", () => {
    const { root, store } = crashed();
    store.close(); stores.pop();
    expect(runPersonalRecover({ root, userId: B, provider: "dws", dryRun: false }, deps())).toMatchObject({ ok: false, code: "nothing_to_recover" });
    expect(runPersonalRecover({ root, userId: A, provider: "a1", dryRun: false }, deps()).code).toBe("nothing_to_recover");
    expect(runPersonalRecover({ root, userId: "not-a-uuid", provider: "dws", dryRun: false }, deps()).code).toBe("invalid_input");
    expect(recover(root).code).toBe("recovered");
    expect(recover(root).code).toBe("nothing_to_recover");
    const empty = realpathSync(mkdtempSync(join(tmpdir(), "personal-recover-empty-"))); roots.push(empty);
    expect(recover(empty).code).toBe("nothing_to_recover");
    expect(existsSync(join(empty, "control"))).toBe(false);
  });

  test("the CLI parses its arguments", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-recover-cli-"))); roots.push(root);
    const ok = await runCli(["--data-dir", root, "personal", "recover", "--user", A, "--provider", "dws", "--dry-run", "--json"]);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ code: "nothing_to_recover", userId: A, provider: "dws", dryRun: true });
    expect((await runCli(["--data-dir", root, "personal", "recover", "--provider", "dws"])).code).toBe(2);
    expect((await runCli(["--data-dir", root, "personal", "recover", "--user", A, "--provider", "dws", "--bogus"])).code).toBe(2);
    expect((await runCli(["--data-dir", root, "personal", "nope"])).code).toBe(2);
    expect((await runCli(["--data-dir", root, "personal", "recover", "--user", A, "--provider", "a1"])).code).toBe(0);
  });
});

describe("--dry-run is strictly read-only", () => {
  const dbFile = (root: string) => join(root, "control/personal-tools.sqlite");
  const digest = (path: string) => (existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null);
  const snapshot = (root: string) => ({
    files: readdirSync(join(root, "control")).sort(),
    db: digest(dbFile(root)), wal: digest(dbFile(root) + "-wal"), shm: digest(dbFile(root) + "-shm"), journal: digest(dbFile(root) + "-journal"),
  });
  /** The crashed store, with its session put back to live: what a reopen by the real run would expire. */
  function crashedWithLiveSession() {
    const c = crashed(); c.store.close(); stores.pop();
    const raw = new Database(dbFile(c.root)); raw.exec("UPDATE personal_auth_sessions SET status='active',error_code=NULL"); raw.close();
    return c;
  }
  const sessionRow = (root: string) => {
    const raw = new Database(dbFile(root), { readonly: true, create: false });
    try { return raw.query<{ status: string; error_code: string | null; revision: number }, []>("SELECT status,error_code,revision FROM personal_auth_sessions").get()!; }
    finally { raw.close(); }
  };

  test("leaves db bytes, files and the live session untouched, and predicts the real run", () => {
    const { root } = crashedWithLiveSession();
    const before = snapshot(root); const row = sessionRow(root);
    expect(row.status).toBe("active");
    const dry = recover(root, true);
    expect(dry).toMatchObject({ ok: true, code: "would_recover", dryRun: true, intentsClosed: 1, generationsRemoved: 1, sessionsExpiredOnOpen: 1 });
    expect(snapshot(root)).toEqual(before); // case: no -wal/-shm/-journal is ever created in rollback-journal mode
    expect(sessionRow(root)).toEqual(row);
    expect(renderPersonalRecover(dry)).toContain("would expire on open");
    const real = recover(root, false);
    expect(real.code).toBe("recovered");
    expect(real).toMatchObject({ intentsClosed: dry.intentsClosed, generationsRemoved: dry.generationsRemoved });
    expect(sessionRow(root)).toMatchObject({ status: "expired", error_code: "operator_recovered" });
  });

  test.each([6, 32])("older schema v%i reports store_needs_migration and is not migrated", (version) => {
    const { root } = crashedWithLiveSession();
    const raw = new Database(dbFile(root)); raw.exec(`PRAGMA user_version=${version}`); raw.close();
    const before = snapshot(root);
    const dry = recover(root, true);
    expect(dry).toMatchObject({ ok: false, code: "store_needs_migration", dryRun: true });
    expect(dry.message).toContain("without --dry-run");
    expect(snapshot(root)).toEqual(before);
    expect(sessionRow(root).status).toBe("active");
  });

  test("a WAL-mode leftover is refused without opening it: db, -wal and -shm bytes are identical", () => {
    const { root } = crashedWithLiveSession();
    const writer = new Database(dbFile(root));
    try {
      writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE personal_auth_sessions SET revision=revision+1");
      const before = snapshot(root);
      expect(before.wal).not.toBeNull();
      expect(recover(root, true)).toMatchObject({ ok: false, code: "store_needs_migration" });
      expect(snapshot(root)).toEqual(before);
    } finally { writer.close(); }
  });

  test("a store held by a writer reports console_running without waiting or writing", () => {
    const { root } = crashedWithLiveSession();
    const before = snapshot(root);
    const raw = new Database(dbFile(root)); raw.exec("BEGIN EXCLUSIVE");
    try { expect(recover(root, true).code).toBe("console_running"); } finally { raw.exec("ROLLBACK"); raw.close(); }
    expect(snapshot(root)).toEqual(before);
  });
  test("a lone -journal sidecar (a writer mid-transaction) reports console_running, not a migration, and changes nothing", () => {
    const { root } = crashedWithLiveSession();
    writeFileSync(dbFile(root) + "-journal", "hot journal of a live writer", { mode: 0o600 });
    const before = snapshot(root);
    expect(recover(root, true)).toMatchObject({ ok: false, code: "console_running", dryRun: true });
    expect(snapshot(root)).toEqual(before); // db bytes and the journal itself are untouched
  });

  test("a -journal next to -wal/-shm or a WAL header keeps the migration message", () => {
    const { root } = crashedWithLiveSession();
    const writer = new Database(dbFile(root));
    try {
      writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE personal_auth_sessions SET revision=revision+1");
      writeFileSync(dbFile(root) + "-journal", "x", { mode: 0o600 });
      expect(recover(root, true)).toMatchObject({ ok: false, code: "store_needs_migration" });
    } finally { writer.close(); }
  });

  test("--dry-run on a missing data directory does not create it", async () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), "personal-recover-missing-"))); roots.push(parent);
    const missing = join(parent, "not-there");
    const dry = await runCli(["--data-dir", missing, "personal", "recover", "--user", A, "--provider", "dws", "--dry-run", "--json"]);
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.stdout)).toMatchObject({ code: "nothing_to_recover", dryRun: true });
    expect(existsSync(missing)).toBe(false);
  });
});
