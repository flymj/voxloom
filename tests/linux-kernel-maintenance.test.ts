import {afterEach, expect, test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {createHash, randomUUID} from 'node:crypto';
import {chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SCHEMA_V35} from '../src/accounts/personal-tools/control-store.ts';
import {withOfflineTwinKernelMaintenanceForTest, type OfflineEvidence} from '../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts';
import {executeQuarantineMaintenance, QuarantinePostFenceFailure, type OfflineQuarantineMaintenance} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-cli.ts';
import type {ExactClaimKey} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-producer.ts';

const linux = test.skipIf(process.platform !== 'linux');
const roots: string[] = [];
const safe = (): OfflineEvidence => ({supported: true, servicesDisabledAndStopped: true, otherDatabaseHolders: [], oldWorkers: []});
const boot = () => ({bootId: 'kernel-maintenance-fixture', bootTimeMs: 1000});
const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

afterEach(async () => {
  // Conflict tests intentionally queue SIGIO during synchronous SQLite work.
  // Drain that notification before another fixture acquires its own lease.
  await Bun.sleep(20);
  for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true});
});

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'linux-maintenance-')));
  roots.push(root);
  const file = join(root, 'personal-tools.sqlite');
  const db = new Database(file);
  db.exec(SCHEMA_V35);
  const selected: ExactClaimKey[] = [];
  for (let index = 0; index < 3; index++) {
    const key = {ticket: randomUUID(), ownerNonce: randomUUID(), requestId: randomUUID(), userId: randomUUID(), generation: 1};
    selected.push(key);
    db.query(`INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(key.requestId, key.userId, key.requestId, key.requestId, '{}', '{}', '{}', 'private fixture input', 'digest', '{}', 1, 1);
    db.query('INSERT INTO personal_runtime_slots VALUES(?,?,?,?,?)').run(key.requestId, key.userId, 1, 2, 'cleanup_pending');
    db.query('INSERT INTO personal_runtime_claims VALUES(?,?,?,?,?,?,?,?,?,?)').run(key.ticket, key.ownerNonce, key.requestId, key.userId, 1, 'cleanup_pending', null, null, 1, null);
  }
  const claims = db.query('SELECT * FROM personal_runtime_claims ORDER BY ticket').all();
  const slots = db.query('SELECT * FROM personal_runtime_slots ORDER BY request_id').all();
  db.close();
  chmodSync(file, 0o600);
  const run = <T>(fn: (session: OfflineQuarantineMaintenance) => T, evidence = safe): T =>
    withOfflineTwinKernelMaintenanceForTest(file, evidence, boot, fn);
  const manifestPath = join(root, 'manifest.json');
  const prepare = () => {
    const result = run(session => executeQuarantineMaintenance(session, {action: 'prepare', selected, manifestPath}));
    if (result.action !== 'prepared') throw Error('fixture_prepare_expected');
    return result;
  };
  return {root, file, selected, claims, slots, run, manifestPath, prepare};
}

/** A separate process cannot inherit the SQLite descriptor or cooperate with its lease. */
function conflict(file: string) {
  const result = Bun.spawnSync(['/usr/bin/python3', '-c',
    "import os,sys,json\ntry:\n fd=os.open(sys.argv[1],os.O_RDWR|os.O_NONBLOCK);os.close(fd);print(json.dumps({'opened':True}));sys.exit(2)\nexcept OSError as e: print(json.dumps({'opened':False,'errno':e.errno}));sys.exit(0 if e.errno==11 else 3)", file], {timeout: 10000});
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual({opened: false, errno: 11});
}

function snapshot(file: string) {
  const db = new Database(file, {readonly: true});
  try {
    return {
      version: db.query('PRAGMA user_version').get(),
      revoked: db.query('SELECT count(*) AS n FROM personal_requests WHERE revoked_at IS NOT NULL').get(),
      claims: db.query('SELECT * FROM personal_runtime_claims ORDER BY ticket').all(),
      slots: db.query('SELECT * FROM personal_runtime_slots ORDER BY request_id').all(),
      hasLedger: db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='personal_runtime_quarantine_ledger'").get() !== null,
      ledger: db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='personal_runtime_quarantine_ledger'").get()
        ? db.query('SELECT nonce,receipt_json FROM personal_runtime_quarantine_ledger').all() as Array<{nonce: string; receipt_json: string}>
        : [],
    };
  } finally { db.close(); }
}

linux('real kernel maintenance performs readonly prepare then exact three revocations, post-fence backup and schema36 migration', () => {
  const f = fixture();
  expect(statSync(f.root).mode & 0o777).toBe(0o700);
  expect(statSync(f.file).uid).toBe(process.getuid!());
  expect(statSync(f.file).mode & 0o777).toBe(0o600);
  const before = hash(f.file), prepared = f.prepare();
  expect(hash(f.file)).toBe(before);
  const plan = JSON.parse(readFileSync(f.manifestPath, 'utf8'));
  expect(plan.entries).toHaveLength(3);
  expect(plan.operatorUid).toBe(process.getuid!());
  const result = f.run(session => executeQuarantineMaintenance(session, {action: 'apply', manifestPath: f.manifestPath, confirmedDigest: prepared.digest}));
  expect(result.action).toBe('migrated');
  if (result.action !== 'migrated') throw Error('fixture_migrated_expected');
  expect(hash(result.backup.path)).toBe(result.backup.sha256);
  expect(statSync(result.backup.path).mode & 0o777).toBe(0o600);
  for (const [file, version] of [[result.backup.path, 35], [f.file, 36]] as const) {
    const state = snapshot(file);
    expect(state.version).toEqual({user_version: version});
    expect(state.revoked).toEqual({n: 3});
    expect(state.claims).toEqual(f.claims);
    expect(state.slots).toEqual(f.slots);
    expect(state.ledger).toHaveLength(1);
  }
  expect(existsSync(join(f.root, 'twin-offline-upgrade.lease'))).toBe(false);
});

linux('an already-open foreign main DB FD refuses real kernel maintenance before any handler or writes', async () => {
  const f = fixture(), before = hash(f.file);
  const child = Bun.spawn(['/usr/bin/python3', '-c',
    "import os,sys\nfd=os.open(sys.argv[1],os.O_RDONLY)\nprint('ready',flush=True)\nsys.stdin.read(1)\nos.close(fd)", f.file], {stdin: 'pipe', stdout: 'pipe', stderr: 'pipe'});
  try {
    const reader = child.stdout.getReader(), ready = await reader.read();
    reader.releaseLock();
    expect(new TextDecoder().decode(ready.value).trim()).toBe('ready');
    let entered = false;
    expect(() => f.run(() => { entered = true; })).toThrow();
    expect(entered).toBe(false);
    expect(hash(f.file)).toBe(before);
  } finally {
    child.stdin.write('q'); child.stdin.end();
    await child.exited;
  }
  expect(snapshot(f.file).revoked).toEqual({n: 0});
  expect(snapshot(f.file).hasLedger).toBe(false);
});

linux('sidecars are refused by the real factory without recovery, prepare or byte changes', () => {
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const f = fixture(), sidecar = f.file + suffix;
    writeFileSync(sidecar, `retained${suffix}`);
    const before = hash(f.file), sidecarBefore = hash(sidecar);
    let entered = false;
    expect(() => f.run(() => { entered = true; })).toThrow('twin_upgrade_database_needs_recovery');
    expect(entered).toBe(false);
    expect(hash(f.file)).toBe(before);
    expect(hash(sidecar)).toBe(sidecarBefore);
  }
});

linux('WAL main-header mode is refused without opening recovery even after its sidecars were checkpointed away', () => {
  const f = fixture(), db = new Database(f.file);
  db.exec('PRAGMA journal_mode=WAL'); db.close();
  expect(readFileSync(f.file).subarray(18, 20)).toEqual(Buffer.from([2, 2]));
  expect(existsSync(f.file + '-wal')).toBe(false);
  const before = hash(f.file);
  let entered = false;
  expect(() => f.run(() => { entered = true; })).toThrow('twin_upgrade_database_needs_recovery');
  expect(entered).toBe(false);
  expect(hash(f.file)).toBe(before);
});

linux('a real lease conflict inside the write callback rolls back revocations and ledger before COMMIT', () => {
  const f = fixture(), prepared = f.prepare();
  let failure: unknown, backups = 0, migrations = 0;
  try {
    f.run(session => executeQuarantineMaintenance({
      ...session,
      immediate: fn => session.immediate(db => { const value = fn(db); expect(db.inTransaction).toBe(true); conflict(f.file); return value; }),
      backupAfterFence: () => { backups++; return session.backupAfterFence(); },
      migrateVerified: nonce => { migrations++; return session.migrateVerified(nonce); },
    }, {action: 'apply', manifestPath: f.manifestPath, confirmedDigest: prepared.digest}));
  } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(QuarantinePostFenceFailure);
  expect(backups).toBe(0); expect(migrations).toBe(0);
  const state = snapshot(f.file);
  expect(state.version).toEqual({user_version: 35});
  expect(state.revoked).toEqual({n: 0});
  expect(state.hasLedger).toBe(false);
  expect(state.claims).toEqual(f.claims); expect(state.slots).toEqual(f.slots);
});

linux('a real post-COMMIT lease conflict preserves permanent revocations and receipt, reports post-fence failure and never migrates', () => {
  const f = fixture(), prepared = f.prepare();
  let observed: Database | undefined, wrote = false, conflicted = false, backups = 0, migrations = 0, failure: unknown;
  const evidence = () => {
    if (wrote && observed && !observed.inTransaction && !conflicted) { conflicted = true; conflict(f.file); }
    return safe();
  };
  try {
    f.run(session => executeQuarantineMaintenance({
      ...session,
      immediate: fn => session.immediate(db => { observed = db; const result = fn(db); wrote = true; return result; }),
      backupAfterFence: () => { backups++; return session.backupAfterFence(); },
      migrateVerified: nonce => { migrations++; return session.migrateVerified(nonce); },
    }, {action: 'apply', manifestPath: f.manifestPath, confirmedDigest: prepared.digest}), evidence);
  } catch (error) { failure = error; }
  expect(conflicted).toBe(true);
  expect(failure).toBeInstanceOf(QuarantinePostFenceFailure);
  if (!(failure instanceof QuarantinePostFenceFailure)) throw Error('post_fence_failure_expected');
  expect(failure.backup).toBeNull();
  expect(backups).toBe(0); expect(migrations).toBe(0);
  const state = snapshot(f.file);
  expect(state.version).toEqual({user_version: 35});
  expect(state.revoked).toEqual({n: 3});
  expect(state.ledger).toHaveLength(1);
  expect(state.ledger[0]!.nonce).toBe(failure.receiptNonce);
  expect(JSON.parse(state.ledger[0]!.receipt_json)).toMatchObject({authority: 'revoked', physicalCleanup: 'unknown', confirmedDigest: prepared.digest});
  expect(state.claims).toEqual(f.claims); expect(state.slots).toEqual(f.slots);
});
