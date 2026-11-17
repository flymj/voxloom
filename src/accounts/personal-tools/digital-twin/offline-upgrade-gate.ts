import { Database } from 'bun:sqlite';
import { mkdirSync, rmdirSync, realpathSync, existsSync, openSync, readSync, closeSync, constants, lstatSync, fstatSync, writeFileSync, fsyncSync, readdirSync, readlinkSync, readFileSync, appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {readBootIdentity,type BootIdentity} from '../process-evidence.ts';
import {QUARANTINE_DDL as QUARANTINE_METADATA_SCHEMA,readQuarantineSchema,type TrustedReadContext} from './runtime-quarantine-producer.ts';
import {scheduleQuarantinePolicy} from './runtime-quarantine-schedules.ts';
import {canonicalQuarantineSql} from './runtime-quarantine-sql.ts';
import {SCHEMA26_OBJECTS,SCHEMA26_COLUMNS,SCHEMA26_NON_TABLE_SQL} from './runtime-quarantine-schema26.ts';
import {quarantineDigest} from './runtime-quarantine-validation.ts';
import {readStoredQuarantineReceipt,QuarantinePostFenceFailure,type QuarantineBackup,type OfflineQuarantineMaintenance} from './runtime-quarantine-cli.ts';
import {migrateTwins35To36,migrateTwins36To37,migrateTwins37To38,twin35MigrationPolicy,TWIN_MONITOR_SCHEMA,TWIN_INSTANCE_INSTRUCTION_SCHEMA} from './multi-migration.ts';
import {twin36MigrationPolicy} from './knowledge-migration.ts';
import {acquireLinuxSqliteLease,assertLinuxSqliteLeaseRuntime} from './linux-sqlite-lease.ts';
import {isProvenSeparateLinuxDeployment,linuxOfflineProcessScopePolicy} from './linux-offline-process-scope.ts';
import {retainedCleanupTickets,preserveAdditiveUpgrade,readFinalizedRows,readFinalizedRow} from './additive-upgrade.ts';
import {retainedReleasedHealthIntents,type HealthProcessEvidence} from './released-health-intents.ts';
import {retainedQuarantinedActive} from './quarantined-active-preservation.ts';
type KernelLease=ReturnType<typeof acquireLinuxSqliteLease>;

/** Evidence is sampled both before and after the SQLite write lock is acquired. */
export interface OfflineEvidence {
  supported: boolean;
  servicesDisabledAndStopped: boolean;
  otherDatabaseHolders: number[];
  oldWorkers: number[];
}
type EvidenceReader = () => OfflineEvidence;

function assertEvidence(evidence: OfflineEvidence): void {
  if (!evidence.supported || !evidence.servicesDisabledAndStopped || evidence.otherDatabaseHolders.length || evidence.oldWorkers.length) {
    throw new Error('twin_upgrade_not_quiescent');
  }
}

function assertDurableQuiescence(db: Database,allowedRuntimeTickets:readonly string[]=[],allowedActive:readonly {taskId:string;rowHash:string}[]=[],allowedReleasedHealthNonces:readonly string[]=[]): void {
  const version=readFinalizedRow<{user_version:number}>(db,'PRAGMA user_version')!.user_version;
  if(version!==0 && (version<4 || version>38)) throw new Error('twin_upgrade_invalid_schema');
  const all = version===0;
  const checks = [
    'SELECT 1 FROM personal_provider_claims WHERE released_at IS NULL LIMIT 1',
  ];
  if(allowedReleasedHealthNonces.length){
    const allowed=new Set(allowedReleasedHealthNonces);
    if(allowed.size!==allowedReleasedHealthNonces.length||readFinalizedRows<{nonce:string}>(db,'SELECT nonce FROM personal_process_intents WHERE closed_at IS NULL').some(row=>!allowed.has(row.nonce)))throw Error('twin_upgrade_durable_work_outstanding');
  }else checks.push('SELECT 1 FROM personal_process_intents WHERE closed_at IS NULL LIMIT 1');
  if(all || version>=29) checks.push('SELECT 1 FROM personal_twin_stream_owners LIMIT 1','SELECT 1 FROM personal_twin_stream_subscriptions WHERE stopped_at IS NULL LIMIT 1');
  if(all || version>=30) {
    const active=readFinalizedRows<Record<string,unknown>>(db,'SELECT * FROM twin_active_tasks');
    const allowed=new Map(allowedActive.map(row=>[row.taskId,row.rowHash]));
    if(allowed.size!==allowedActive.length || active.length!==allowed.size || active.some(row=>{
      const taskId=String(row.task_id),expected=allowed.get(taskId);
      if(!expected || quarantineDigest({kind:'twin_active',row})!==expected)return true;
      return !readFinalizedRow(db,'SELECT 1 FROM personal_requests WHERE request_id=? AND revoked_at IS NOT NULL',taskId);
    }))throw Error('twin_upgrade_durable_work_outstanding');
  }
  if(all || version>=31) checks.push("SELECT 1 FROM twin_drafts WHERE status='sending' LIMIT 1");
  if(version>=36) checks.push('SELECT 1 FROM twin_instance_active LIMIT 1');
  if(version>=37 && readFinalizedRow(db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='twin_monitor_evaluations'")) checks.push("SELECT 1 FROM twin_monitor_evaluations WHERE state IN ('pending','matched') OR lease_until IS NOT NULL LIMIT 1");
  const allowed=new Set(allowedRuntimeTickets);
  if(allowed.size?readFinalizedRows<{ticket:string}>(db,'SELECT ticket FROM personal_runtime_claims WHERE closed_at IS NULL').some(row=>!allowed.has(row.ticket)):!!readFinalizedRow(db,'SELECT 1 FROM personal_runtime_claims WHERE closed_at IS NULL LIMIT 1'))throw Error('twin_upgrade_durable_work_outstanding');
  // Query failures are deliberate: a table required by this schema version must exist.
  for (const sql of checks) if (readFinalizedRow(db,sql)) throw new Error('twin_upgrade_durable_work_outstanding');
}

function withLease<T>(leaseDirectory: string, run: () => T): T {
  const lease = join(leaseDirectory, 'twin-offline-upgrade.lease');
  mkdirSync(lease, { mode: 0o700 });
  try { return run(); } finally { rmdirSync(lease); }
}
function runTransaction(db: Database, readEvidence: EvidenceReader, migrate: () => void,checkAfterWrite=false): void {
  if (db.inTransaction || migrate.constructor.name === 'AsyncFunction') throw new Error('twin_upgrade_invalid_transaction');
  db.transaction(() => {
    assertEvidence(readEvidence());
    assertDurableQuiescence(db);
    const result: unknown = migrate();
    if (result && typeof (result as {then?:unknown}).then === 'function') throw new Error('twin_upgrade_async_callback');
    if(checkAfterWrite)assertEvidence(readEvidence());
  }).immediate();
}
function runGate(db: Database, leaseDirectory: string, readEvidence: EvidenceReader, migrate: () => void): void {
  withLease(leaseDirectory, () => {
    assertEvidence(readEvidence());
    runTransaction(db, readEvidence, migrate);
  });
}

/** Test seam; the production entrypoint below always uses the real OS reader. */
export function runOfflineGateForTest(db: Database, leaseDirectory: string, readEvidence: EvidenceReader, migrate: () => void): void {
  runGate(db, leaseDirectory, readEvidence, migrate);
}

function command(program: string, args: string[], allowed: number[] = [0]): string {
  const result = spawnSync(program, args, { encoding: 'utf8', timeout: 10_000 });
  if (result.error || result.status === null || !allowed.includes(result.status)) throw new Error('twin_upgrade_evidence_unavailable');
  return result.stdout;
}

const LABELS = ['com.voxloom.serve', 'com.voxloom.console', 'com.voxloom.local-executor'];
interface DarwinEvidenceOutput {
  disabled: string; serviceResults: Array<{status:number; stderr:string}>; systemExecutor: {status:number; stderr:string};
  holders: string; processes: string; ownPid: number;
}
/** Parse captured command output separately so ambiguous errors can be tested without launchd. */
export function parseDarwinEvidenceForTest(input: DarwinEvidenceOutput): OfflineEvidence {
  const servicesDisabledAndStopped = input.serviceResults.length === LABELS.length && LABELS.every((label, index) => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const disabled = new RegExp(`"${escaped}"\\s*=>\\s*(?:true|1|disabled)(?=\\s|$)`).test(input.disabled);
    const result = input.serviceResults[index]!;
    return disabled && result.status !== 0 && /could not find service/i.test(result.stderr);
  });
  const holders = input.holders.trim();
  const otherDatabaseHolders = holders ? holders.split(/\s+/).map(Number).filter(pid => pid !== input.ownPid) : [];
  if (otherDatabaseHolders.some(pid => !Number.isSafeInteger(pid) || pid <= 0)) throw new Error('twin_upgrade_evidence_unavailable');
  const oldWorkers: number[] = [];
  for (const line of input.processes.split('\n')) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!line.trim()) continue;
    if (!match) throw new Error('twin_upgrade_evidence_unavailable');
    if (Number(match[1]) === input.ownPid) continue;
    if (/--runtime-process-[a-z0-9-]+/i.test(match[2]!) || /\bvoxloom\b.*\b(?:serve|console|agent-executor|local-executor)\b/i.test(match[2]!)) oldWorkers.push(Number(match[1]));
  }
  if (!input.processes.trim()) throw new Error('twin_upgrade_evidence_unavailable');
  return {supported:input.systemExecutor.status !== 0 && /could not find service/i.test(input.systemExecutor.stderr), servicesDisabledAndStopped, otherDatabaseHolders, oldWorkers};
}

export function parseLsofForTest(result: {status:number; stdout:string; stderr:string}): string {
  if (result.stderr || (result.status !== 0 && !(result.status === 1 && !result.stdout))) throw new Error('twin_upgrade_evidence_unavailable');
  return result.stdout;
}
function readHolders(databasePath: string): string {
  const result = spawnSync('/usr/sbin/lsof', ['-t', '--', databasePath], {encoding:'utf8', timeout:10_000, maxBuffer:4 * 1024 * 1024});
  if (result.error || result.status === null) throw new Error('twin_upgrade_evidence_unavailable');
  return parseLsofForTest({status:result.status, stdout:result.stdout, stderr:result.stderr});
}

/** Only managed launchd entrypoints are covered; operators must exclude unmanaged launchers. */
function readDarwinEvidence(databasePath: string): OfflineEvidence {
  if (process.platform !== 'darwin' || !process.getuid) throw new Error('twin_upgrade_platform_unsupported');
  const domain = `gui/${process.getuid()}`;
  const disabled = command('/bin/launchctl', ['print-disabled', domain]);
  const serviceResults = LABELS.map(label => {
    const result = spawnSync('/bin/launchctl', ['print', `${domain}/${label}`], {encoding:'utf8', timeout:10_000});
    if (result.error || result.status === null) throw new Error('twin_upgrade_evidence_unavailable');
    return {status:result.status, stderr:result.stderr};
  });
  const system = spawnSync('/bin/launchctl', ['print', 'system/com.voxloom.agent-executor'], {encoding:'utf8',timeout:10_000});
  if (system.error || system.status === null) throw new Error('twin_upgrade_evidence_unavailable');
  return parseDarwinEvidenceForTest({disabled, serviceResults, systemExecutor:{status:system.status,stderr:system.stderr},
    holders:['','-wal','-shm','-journal'].filter(suffix=>existsSync(databasePath+suffix)).map(suffix=>readHolders(databasePath+suffix)).join('\n'),
    processes:command('/bin/ps', ['-ww', '-axo', 'pid=,command=']), ownPid:process.pid});
}

const LINUX_UNITS = ['voxloom.service', 'voxloom-console.service', 'voxloom-local-executor.service', 'voxloom-agent-executor.service'];
interface LinuxEvidenceOutput { units: string[]; holders: string; processes: string; ownPid: number }
/** systemctl show is machine-readable; missing or ambiguous fields fail closed. */
export function parseLinuxEvidenceForTest(input: LinuxEvidenceOutput): OfflineEvidence {
  const servicesDisabledAndStopped = input.units.length === LINUX_UNITS.length * 2 && input.units.every(output => {
    const fields = new Map(output.trim().split('\n').map(line => line.split('=') as [string, string]));
    return fields.get('ActiveState') === 'inactive' && fields.get('SubState') === 'dead' &&
      ((fields.get('LoadState') === 'not-found' && fields.get('UnitFileState') === '') ||
       (['loaded', 'masked'].includes(fields.get('LoadState') ?? '') && ['disabled', 'masked', 'masked-runtime'].includes(fields.get('UnitFileState') ?? '')));
  });
  // Reuse the strict PID/worker parser, independently of launchd service facts.
  const parsed = parseDarwinEvidenceForTest({disabled:'',serviceResults:[],systemExecutor:{status:1,stderr:'Could not find service'},holders:input.holders,processes:input.processes,ownPid:input.ownPid});
  return {...parsed, supported:true, servicesDisabledAndStopped};
}

// ---- Linux host without systemd -------------------------------------------
// A positively identified systemd-less Linux host may be accepted without
// systemctl facts, but only on stronger direct evidence (see readNoSystemdEvidence).
// There is no caller-supplied input: the probe below is a test seam only.
export interface LinuxProbe {
  systemctl(args: string[]): {status: number|null; stdout: string; stderr: string; errorCode?: string|undefined};
  ps(): string;
  exists(path: string): boolean;
  readdir(path: string): string[];
  readlink(path: string): string;
  readFile(path: string): string;
  homedir(): string;
  statDir(path: string): {uid: number; mode: number};
  ownUid: number;
  binaryPaths: string[];
  ownPid: number;
}
const realLinuxProbe = (): LinuxProbe => ({
  systemctl: args => {
    const r = spawnSync('/usr/bin/systemctl', args, {encoding:'utf8', timeout:10_000});
    return {status:r.status, stdout:r.stdout ?? '', stderr:r.stderr ?? '', errorCode:(r.error as NodeJS.ErrnoException|undefined)?.code ?? (r.error ? 'ERR' : undefined)};
  },
  ps: () => command('/bin/ps', ['-ww','-axo','pid=,command=']),
  exists: path => existsSync(path),
  readdir: path => readdirSync(path),
  readlink: path => readlinkSync(path),
  readFile: path => readFileSync(path, 'utf8'),
  homedir: () => homedir(),
  statDir: path => { const st = lstatSync(path); return {uid: st.uid, mode: st.mode}; },
  ownUid: process.getuid?.() ?? -1,
  binaryPaths: [process.execPath, process.argv[1] ?? ''].filter(Boolean),
  ownPid: process.pid,
});
const NO_SYSTEMD_BOOT = /System has not been booted with systemd|Failed to connect to (?:bus|system bus)/i;
/** Positive detection only: no systemd runtime directory AND systemctl is absent or reports the documented not-booted outcome. */
export function isLinuxWithoutSystemd(probe: LinuxProbe): boolean {
  if (probe.exists('/run/systemd/system')) return false;
  const r = probe.systemctl(['show', LINUX_UNITS[0]!, '--property=LoadState']);
  if (r.errorCode === 'ENOENT') return true;
  if (r.errorCode !== undefined || r.status === null) return false;
  return r.status !== 0 && NO_SYSTEMD_BOOT.test(r.stderr);
}
export const NO_SYSTEMD_UNIT_DIRECTORIES = (home: string): string[] => [
  '/etc/systemd/system', '/lib/systemd/system', '/usr/lib/systemd/system', '/usr/local/lib/systemd/system', '/run/systemd/system',
  '/etc/systemd/user', '/lib/systemd/user', '/usr/lib/systemd/user', '/usr/local/lib/systemd/user',
  join(home, '.config/systemd/user'), '/root/.config/systemd/user',
];
const refuse = (reason: string): never => { throw new Error(`twin_upgrade_not_quiescent:no_systemd_unproven:${reason}`); };
const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException)?.code ?? 'EUNKNOWN';
/**
 * A user-unit directory inside ANOTHER account's home (e.g. /root/... when running as an unprivileged user) is unreadable by
 * design. Without systemd there is no user manager to run units from it, so it is skipped and counted, never silently: the audit
 * line names it. Every other unreadable directory still refuses.
 */
function foreignHomeUnitDir(probe: LinuxProbe, dir: string): boolean {
  if (!/\/\.config\/systemd\/user$/.test(dir)) return false;
  const home = dir.slice(0, -'/.config/systemd/user'.length);
  if (home === '' || home === probe.homedir()) return false;
  try { return probe.statDir(home).uid !== probe.ownUid; } catch { return false; }
}
function listOptional(probe: LinuxProbe, dir: string, skipped?: string[]): string[] | null {
  try { return probe.readdir(dir); }
  catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    if ((code === 'EACCES' || code === 'EPERM') && skipped !== undefined && foreignHomeUnitDir(probe, dir)) { skipped.push(dir); return null; }
    return refuse(`unit_directory_unreadable:${dir}`);
  }
}
/** Entries named voxloom* (units, drop-in directories, wants/requires links), one level below a .wants/.requires/.d directory. */
function voxloomUnitFiles(probe: LinuxProbe, dirs: string[], skipped: string[] = []): string[] {
  const found: string[] = [];
  for (const dir of dirs) {
    const entries = listOptional(probe, dir, skipped);
    if (!entries) continue;
    for (const name of entries) {
      if (/^voxloom/i.test(name)) found.push(join(dir, name));
      if (/\.(?:wants|requires|d)$/.test(name)) for (const inner of listOptional(probe, join(dir, name)) ?? []) if (/^voxloom/i.test(inner)) found.push(join(dir, name, inner));
    }
  }
  return found;
}
const underRoot = (root: string, path: string): boolean => {
  const clean = path.replace(/ \(deleted\)$/, '');
  return clean === root || clean.startsWith(root.endsWith('/') ? root : root + '/');
};
class Unreadable extends Error {}
const isCode = (error: unknown, ...codes: string[]): boolean => codes.includes(errorCode(error));
/** Data root and control/ must be ours and not group/world writable, so a foreign non-root uid cannot write them. */
function assertDirectoriesPrivate(probe: LinuxProbe, directories: string[]): void {
  for (const directory of directories) {
    let st: {uid: number; mode: number};
    try { st = probe.statDir(directory); } catch { return refuse(`data_root_stat_failed:${directory}`); }
    if (st.uid !== probe.ownUid || (st.mode & 0o022) !== 0) refuse(`data_root_permissions:${directory}`);
  }
}
/** A process whose cwd/fd/maps are unreadable: only a clearly unrelated foreign-uid process may be skipped. */
function classifyUnreadable(probe: LinuxProbe, pid: number, root: string, rootUid: number): void {
  let status: string, cmdline: string;
  try { status = probe.readFile(`/proc/${pid}/status`); cmdline = probe.readFile(`/proc/${pid}/cmdline`); }
  catch (error) { if (isCode(error, 'ENOENT', 'ESRCH')) return; return refuse(`unreadable_process:${pid}:status_or_cmdline`); }
  const uid = /^Uid:\s+(\d+)\s+(\d+)/m.exec(status);
  if (!uid) return refuse(`unreadable_process:${pid}:uid_unparsed`);
  if (Number(uid[1]) === rootUid || Number(uid[2]) === rootUid) return refuse(`unreadable_same_uid_process:${pid}`);
  const text = cmdline.replace(/\0/g, ' ');
  if (/voxloom|agent-executor|\bbun\b/i.test(text) || text.includes(root) || probe.binaryPaths.some(path => text.includes(path))) return refuse(`unreadable_voxloom_like_process:${pid}`);
}
/** Scan every other process's cwd, open files and mappings for the data root. Returns counts; unprovable processes refuse. */
function scanProcesses(probe: LinuxProbe, root: string, rootUid: number): {scanned: number; skippedForeign: number} {
  let entries: string[];
  try { entries = probe.readdir('/proc'); } catch { return refuse('proc_unreadable'); }
  const pids = entries.filter(name => /^\d+$/.test(name)).map(Number).filter(pid => pid !== probe.ownPid);
  if (!entries.includes(String(probe.ownPid))) refuse('proc_missing_self');
  let scanned = 0, skippedForeign = 0;
  for (const pid of pids) {
    const prefix = `/proc/${pid}`;
    const guarded = <T>(read: () => T, what: string): T | undefined => {
      try { return read(); } catch (error) {
        const code = errorCode(error);
        if (code === 'ENOENT' || code === 'ESRCH') return undefined; // exited while scanning
        if (code === 'EACCES' || code === 'EPERM') throw new Unreadable(what);
        return refuse(`process_scan_failed:${pid}:${what}`);
      }
    };
    try {
      const cwd = guarded(() => probe.readlink(`${prefix}/cwd`), 'cwd');
      if (cwd === undefined) continue;
      if (underRoot(root, cwd)) refuse(`data_root_cwd:${pid}`);
      const fds = guarded(() => probe.readdir(`${prefix}/fd`), 'fd');
      if (fds === undefined) continue;
      for (const fd of fds) {
        const target = guarded(() => probe.readlink(`${prefix}/fd/${fd}`), 'fd');
        if (target !== undefined && underRoot(root, target)) refuse(`data_root_open_file:${pid}`);
      }
      const maps = guarded(() => probe.readFile(`${prefix}/maps`), 'maps');
      if (maps === undefined) continue;
      for (const line of maps.split('\n')) {
        const match = /^\S+\s+\S+\s+\S+\s+\S+\s+\d+\s+(\/.*)$/.exec(line);
        if (match && underRoot(root, match[1]!)) refuse(`data_root_mapped_file:${pid}`);
      }
      scanned++;
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      classifyUnreadable(probe, pid, root, rootUid);
      skippedForeign++;
    }
  }
  return {scanned, skippedForeign};
}
let lastNoSystemdAudit: string | null = null;
/** Audit line for the most recent accepted non-systemd evidence, consumed once by the CLI. */
export function takeNoSystemdEvidenceAudit(): string | null { const value = lastNoSystemdAudit; lastNoSystemdAudit = null; return value; }
function dataRootOf(databasePath: string): string {
  const directory = dirname(databasePath);
  return basename(directory) === 'control' ? dirname(directory) : directory;
}
export function readNoSystemdEvidence(databasePath: string, probe: LinuxProbe): OfflineEvidence {
  const root = dataRootOf(databasePath);
  const dirs = NO_SYSTEMD_UNIT_DIRECTORIES(probe.homedir());
  const unreadableForeign: string[] = [];
  const units = voxloomUnitFiles(probe, dirs, unreadableForeign);
  if (units.length) refuse(`unit_files_present:${units.join(',')}`);
  const controlDirectory = dirname(databasePath);
  assertDirectoriesPrivate(probe, root === controlDirectory ? [root] : [root, controlDirectory]);
  const {scanned, skippedForeign} = scanProcesses(probe, root, probe.ownUid);
  lastNoSystemdAudit = `${new Date().toISOString()} twin-upgrade non-systemd evidence path used: no systemd detected; unit directories checked=${dirs.length - unreadableForeign.length} (no voxloom units)${unreadableForeign.length ? `, skipped unreadable foreign-home user unit dirs=${unreadableForeign.join(',')}` : ''}; processes scanned=${scanned} (cwd, fd, maps vs ${root}); foreign processes skipped=${skippedForeign} (cmdline unrelated), root not provable; data root and control/ owned by uid ${probe.ownUid} and not group/world writable; kernel lease required`;
  return {supported:true, servicesDisabledAndStopped:true, otherDatabaseHolders:[], oldWorkers:[]};
}
/** Append the audit line to the data root's evidence log; never replaces the refusal/success outcome. */
function recordNoSystemdAudit(databasePath: string, outcome: string): void {
  const line = lastNoSystemdAudit;
  if (!line) return;
  try { appendFileSync(join(dirname(databasePath), 'twin-upgrade-evidence.log'), `${line}; outcome=${outcome}\n`, {mode:0o600}); } catch { /* audit file is best-effort; the CLI also prints the line */ }
}

// Service/process facts are preliminary. Only an acquired kernel lease on the
// SQLite FD can complete Linux evidence; no unreadable process is ignored.
export function readLinuxManagedEvidenceWith(databasePath:string, probe: LinuxProbe): OfflineEvidence {
  if (isLinuxWithoutSystemd(probe)) return readNoSystemdEvidence(databasePath, probe);
  const run = (args: string[]): string => {
    const r = probe.systemctl(args);
    if (r.errorCode !== undefined || r.status === null || ![0,1,4].includes(r.status)) throw new Error('twin_upgrade_evidence_unavailable');
    return r.stdout;
  };
  const units = [true,false].flatMap(user => LINUX_UNITS.map(unit => run([...(user ? ['--user'] : []), 'show', unit, '--property=LoadState,ActiveState,SubState,UnitFileState'])));
  const evidence=parseLinuxEvidenceForTest({units,holders:'',processes:probe.ps(),ownPid:probe.ownPid});
  return {...evidence,oldWorkers:evidence.oldWorkers.filter(pid=>!isProvenSeparateLinuxDeployment(databasePath,pid))};
}
function readLinuxManagedEvidence(databasePath:string): OfflineEvidence { return readLinuxManagedEvidenceWith(databasePath, realLinuxProbe()); }
function readOfflineEvidence(databasePath: string,lease?:KernelLease,inTransaction=false): OfflineEvidence {
  if (process.platform === 'linux') {
    if(!lease)throw Error('twin_upgrade_kernel_lease_required');
    lease.assert(inTransaction);
    const evidence=readLinuxManagedEvidence(databasePath);
    lease.assert(inTransaction);
    return evidence;
  }
  return readDarwinEvidence(databasePath);
}

export function assertRollbackHeaderForTest(header: Uint8Array): void {
  if (header.length < 100 || header[18] !== 1 || header[19] !== 1) throw new Error('twin_upgrade_database_needs_recovery');
}
function assertRollbackHeader(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const header = Buffer.alloc(100);
    if (readSync(fd, header, 0, 100, 0) !== 100) throw new Error('twin_upgrade_database_needs_recovery');
    assertRollbackHeaderForTest(header);
  } finally { closeSync(fd); }
}

/** Bun 1.3.14 caches only 20 query statements. Overflow statements otherwise
 * await GC, and close_v2 may retain a zombie connection and its leased FD.
 * Every statement in this host-owned session therefore has explicit ownership. */
function ownStatements(db:Database):()=>void {
  const statements=new Set<{finalize():void}>(),prepare=db.prepare.bind(db);
  db.prepare=((...args:Parameters<Database['prepare']>)=>{
    const statement=prepare(...args);statements.add(statement);return statement;
  }) as Database['prepare'];
  return()=>{
    let failure:unknown;
    for(const statement of statements)try{statement.finalize();}catch(error){failure??=error;}
    statements.clear();
    try{db.close(true);}catch(error){failure??=error;}
    if(failure)throw failure;
  };
}

/** Host-only offline entrypoint. It supplies its own evidence; callers cannot mint a permit. */
export function runOfflineTwinUpgrade(databasePath: string, migrate: (db: Database) => void): void {
  if (migrate.constructor.name === 'AsyncFunction') throw new Error('twin_upgrade_async_callback');
  runOfflineUpgradeSession(databasePath,(db,evidence)=>runTransaction(db,evidence,()=>migrate(db),true));
}

function runOfflineUpgradeSession(databasePath:string,transaction:(db:Database,evidence:EvidenceReader)=>void):void {
  const canonicalPath = realpathSync(databasePath);
  lastNoSystemdAudit = null;
  withLease(dirname(canonicalPath), () => {
   let outcome = 'refused_or_failed';
   try {
    assertEvidence(process.platform==='linux'?readLinuxManagedEvidence(canonicalPath):readOfflineEvidence(canonicalPath));
    // SQLite must not recover a hot journal or WAL as an effect of a refused gate.
    if (['-wal', '-shm', '-journal'].some(suffix => existsSync(canonicalPath + suffix))) throw new Error('twin_upgrade_database_needs_recovery');
    assertRollbackHeader(canonicalPath);
    if(process.platform==='linux')assertLinuxSqliteLeaseRuntime();
    const db = new Database(canonicalPath, { create: false, readwrite:true, strict: true });
    const closeDatabase=ownStatements(db);
    let kernel:KernelLease|undefined;
    try {
      if(process.platform==='linux')kernel=acquireLinuxSqliteLease(canonicalPath);
      const evidence=()=>readOfflineEvidence(canonicalPath,kernel,db.inTransaction);
      assertEvidence(evidence());
      db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF');
      transaction(db,evidence);
      try{assertEvidence(evidence());}catch(cause){throw Error('twin_upgrade_commit_evidence_lost',{cause});}
    } finally { try{closeDatabase();}finally{kernel?.afterDatabaseClose();} }
    outcome = 'committed';
   } finally { recordNoSystemdAudit(canonicalPath, outcome); }
  });
}

/** Schema 37 existed with either monitor or knowledge before the two lines were
 * combined. Add each missing additive projection, then leave the version at 37
 * so the established 37→38 instructions migration remains the only 38 writer. */
export const TWIN_KNOWLEDGE_SELECTION_SCHEMA=`ALTER TABLE twin_instances ADD COLUMN knowledge_json TEXT NOT NULL DEFAULT '{"mode":"inherit"}' CHECK(json_valid(knowledge_json));`;
function hasTwinColumn(db:Database,table:string,column:string):boolean {
 return readFinalizedRows<{name:string}>(db,`PRAGMA table_info(${table})`).some(row=>row.name===column);
}
export function migrateTwins36To37WithKnowledge(db:Database):void {
 const version=readFinalizedRow<{user_version:number}>(db,'PRAGMA user_version')!.user_version;
 if(version===36)migrateTwins36To37(db);
 else if(version!==37||!db.inTransaction)throw Error('twin_upgrade_invalid_schema');
 // A feature-line 37 has knowledge but no monitor objects. A master-line 37
 // has the inverse projection; both are valid sources for the combined 38.
 if(!hasTwinColumn(db,'twin_groups','monitor_enabled'))db.exec(TWIN_MONITOR_SCHEMA);
 if(!hasTwinColumn(db,'twin_instances','knowledge_json'))db.exec(TWIN_KNOWLEDGE_SELECTION_SCHEMA);
}


function runAdditiveTransaction(db:Database,readEvidence:EvidenceReader,afterMigrationForTest?:(db:Database)=>void,healthEvidenceForTest?:HealthProcessEvidence):void {
  if(db.inTransaction||afterMigrationForTest?.constructor.name==='AsyncFunction')throw Error('twin_upgrade_invalid_transaction');
  db.transaction(()=>{
    assertEvidence(readEvidence());
    const tickets=retainedCleanupTickets(db);
    const healthIntents=retainedReleasedHealthIntents(db,healthEvidenceForTest);
    const active=retainedQuarantinedActive(db,tickets);
    assertDurableQuiescence(db,tickets,active,healthIntents.map(row=>row.nonce));
    const sourceVersion=readFinalizedRow<{user_version:number}>(db,'PRAGMA user_version')!.user_version;
    if(sourceVersion===36||sourceVersion===37)migrateTwins36To37WithKnowledge(db);
    preserveAdditiveUpgrade(db,afterMigrationForTest);
    const afterTickets=retainedCleanupTickets(db);
    if(JSON.stringify(afterTickets)!==JSON.stringify(tickets))throw Error('twin_upgrade_additive_preservation_failed');
    const afterHealthIntents=retainedReleasedHealthIntents(db,healthEvidenceForTest);
    if(JSON.stringify(afterHealthIntents)!==JSON.stringify(healthIntents))throw Error('twin_upgrade_additive_preservation_failed');
    const afterActive=retainedQuarantinedActive(db,afterTickets);
    if(JSON.stringify(afterActive)!==JSON.stringify(active))throw Error('twin_upgrade_additive_preservation_failed');
    assertDurableQuiescence(db,afterTickets,afterActive,afterHealthIntents.map(row=>row.nonce));
    assertEvidence(readEvidence());
  }).immediate();
}
/** Explicit host-only additive upgrade; retains all Runtime fences and receipts.
 * No caller-supplied migration, OS evidence or authority exception is accepted. */
export function runOfflineTwinAdditiveUpgrade(databasePath:string):void {
  runOfflineUpgradeSession(databasePath,(db,evidence)=>runAdditiveTransaction(db,evidence));
}
/** Fixture-only fault injection; no production entrypoint accepts these inputs. */
export function runOfflineAdditiveGateForTest(db:Database,leaseDirectory:string,readEvidence:EvidenceReader,afterMigration?:(db:Database)=>void,healthEvidence?:HealthProcessEvidence):void {
  withLease(leaseDirectory,()=>{
    assertEvidence(readEvidence());
    runAdditiveTransaction(db,readEvidence,afterMigration,healthEvidence);
  });
}


function syncResult<T>(value:T):T {if(value&&typeof(value as {then?:unknown}).then==='function')throw Error('twin_upgrade_async_callback');return value;}
export interface TrustedTwinMigration {migrate:(db:Database)=>void;policy:unknown}
function migrateTwinsTo38(db:Database):void {migrateTwins35To36(db);if(readFinalizedRow<{user_version:number}>(db,'PRAGMA user_version')!.user_version!==38)migrateTwins36To37WithKnowledge(db);migrateTwins37To38(db);}
const defaultTwinMigration:TrustedTwinMigration={migrate:migrateTwinsTo38,policy:{sourceVersions:[35,36,37,38],targetVersion:38,versionMatrix:[[35,36,twin35MigrationPolicy()],[36,37,{migration:migrateTwins36To37WithKnowledge.toString(),schema:TWIN_MONITOR_SCHEMA,knowledge:twin36MigrationPolicy(),knowledgeSchema:TWIN_KNOWLEDGE_SELECTION_SCHEMA}],[37,38,{migration:migrateTwins37To38.toString(),schema:TWIN_INSTANCE_INSTRUCTION_SCHEMA}]],dispatcher:migrateTwinsTo38.toString()}};
function maintenance<T>(databasePath:string,readEvidence:(path:string)=>OfflineEvidence,boot:()=>BootIdentity,handler:(session:OfflineQuarantineMaintenance)=>T,migration:TrustedTwinMigration,kernelForTest=false):T {
 const canonical=realpathSync(databasePath);
 return withLease(dirname(canonical),()=>{
  const productionReader=readEvidence===readOfflineEvidence;
  lastNoSystemdAudit=null;
  const nativeLinux=process.platform==='linux'&&(productionReader||kernelForTest);
  assertEvidence(nativeLinux&&productionReader?readLinuxManagedEvidence(canonical):readEvidence(canonical));
  if(['-wal','-shm','-journal'].some(s=>existsSync(canonical+s)))throw Error('twin_upgrade_database_needs_recovery');
  assertRollbackHeader(canonical);
  const original=lstatSync(canonical,{bigint:true});if(!original.isFile()||!process.getuid||original.uid!==BigInt(process.getuid()))throw Error('twin_upgrade_file_identity_invalid');
  const unchanged=()=>{const current=lstatSync(canonical,{bigint:true});if(!current.isFile()||current.dev!==original.dev||current.ino!==original.ino||current.uid!==original.uid)throw Error('twin_upgrade_file_identity_changed');};
  let kernel:KernelLease|undefined,committedNonce:string|null=null,postFenceBackup:QuarantineBackup|null=null;
  if(nativeLinux)assertLinuxSqliteLeaseRuntime();
  const db=new Database(canonical,{create:false,readwrite:true,strict:true});
  const closeDatabase=ownStatements(db);
  const boundary=()=>{unchanged();kernel?.assert(db.inTransaction);assertEvidence(nativeLinux&&productionReader?readOfflineEvidence(canonical,kernel,db.inTransaction):readEvidence(canonical));kernel?.assert(db.inTransaction);};
  try{
   if(nativeLinux)kernel=acquireLinuxSqliteLease(canonical);
   boundary();
   unchanged();db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF');
   const clone=Database.deserialize(db.serialize()),closeClone=ownStatements(clone);let targetSchema:TrustedReadContext['session']['targetSchema'];
   try{const v=readQuarantineSchema(clone).version;if(v===26||v===35||v===36||v===37)clone.transaction(()=>{if(!clone.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='personal_runtime_quarantine_metadata'").get())clone.exec(QUARANTINE_METADATA_SCHEMA);syncResult(migration.migrate(clone));}).immediate();else if(v!==38)throw Error('runtime_quarantine_unsupported_schema');targetSchema=readQuarantineSchema(clone);if(targetSchema.version!==38)throw Error('runtime_quarantine_migration_target_changed');}finally{closeClone();}
   const migrationDigest=quarantineDigest({policy:'voxloom-exact-runtime-quarantine-v4',osEvidence:nativeLinux?{version:'linux-existing-sqlite-fd-write-lease-v2',processScope:linuxOfflineProcessScopePolicy()}:'process-evidence-v1',migration:migration.migrate.toString(),versionMatrix:migration.policy,sourceProjection:{objects:SCHEMA26_OBJECTS,columns:SCHEMA26_COLUMNS,nonTableSql:SCHEMA26_NON_TABLE_SQL,sqlPolicy:canonicalQuarantineSql.toString()},scheduleQuarantine:scheduleQuarantinePolicy(),metadata:QUARANTINE_METADATA_SCHEMA,targetSchema});
   const context=():TrustedReadContext=>{unchanged();const identity=boot(),now=Date.now();if(!Number.isSafeInteger(identity.bootTimeMs)||identity.bootTimeMs<=0)throw Error('twin_upgrade_boot_unavailable');return{file:{canonicalPath:canonical,device:String(original.dev),inode:String(original.ino),ownerUid:Number(original.uid)},session:{bootId:identity.bootId??`darwin-boot:${identity.bootTimeMs}`,observedAt:now,operatorUid:process.getuid!(),migrationDigest,targetSchema},now};};
   const immediate=<R>(fn:(db:Database)=>R):R=>{
    boundary();if(db.inTransaction)throw Error('twin_upgrade_invalid_transaction');
    let pendingNonce:string|null=null;
    const value=db.transaction(()=>{
     boundary();const result=syncResult(fn(db));boundary();
     if(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='personal_runtime_quarantine_ledger'").get()){
      const rows=db.query<{nonce:string},[]>('SELECT nonce FROM personal_runtime_quarantine_ledger').all();
      if(rows.length>1)throw Error('runtime_quarantine_receipt_ambiguous');
      if(rows[0])pendingNonce=readStoredQuarantineReceipt(db,context(),rows[0].nonce).plan.nonce;
     }
     kernel?.assert(true);return result;
    }).immediate();
    if(pendingNonce)committedNonce=pendingNonce;
    // A successful COMMIT cannot be rolled back by a subsequent evidence
    // failure. Retain its validated receipt and require offline recovery.
    try{boundary();}catch(cause){if(committedNonce)throw new QuarantinePostFenceFailure(committedNonce,postFenceBackup,cause);throw Error('twin_upgrade_commit_evidence_lost',{cause});}
    return value;
   };
   const session:OfflineQuarantineMaintenance={context,
    read:<R>(fn:(db:Database)=>R):R=>{boundary();if(db.inTransaction)throw Error('twin_upgrade_invalid_transaction');const value=db.transaction(()=>{boundary();const result=syncResult(fn(db));boundary();return result;}).deferred();boundary();return value;},immediate,
    backupAfterFence:()=>{
     boundary();if(db.inTransaction)throw Error('runtime_quarantine_backup_transaction');
     const nonces=db.query<{nonce:string},[]>('SELECT nonce FROM personal_runtime_quarantine_ledger').all();if(nonces.length!==1)throw Error('runtime_quarantine_receipt_ambiguous');
     readStoredQuarantineReceipt(db,context(),nonces[0]!.nonce);
     const directory=join(dirname(canonical),'twin-upgrade-backups');if(!existsSync(directory))mkdirSync(directory,{mode:0o700});const info=lstatSync(directory);if(!info.isDirectory()||info.isSymbolicLink()||info.uid!==process.getuid!()||(info.mode&0o077)!==0)throw Error('runtime_quarantine_backup_directory');
     const path=join(directory,`post-revocation-${nonces[0]!.nonce}-${randomUUID()}.sqlite`),bytes=db.serialize();const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{writeFileSync(fd,bytes);fsyncSync(fd);}finally{closeSync(fd);}
     const sha256=createHash('sha256').update(bytes).digest('hex'),check=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{if(fstatSync(check).size!==bytes.length)throw Error('runtime_quarantine_backup_invalid');const actual=createHash('sha256'),part=Buffer.alloc(1024*1024);for(;;){const n=readSync(check,part,0,part.length,null);if(!n)break;actual.update(part.subarray(0,n));}if(actual.digest('hex')!==sha256)throw Error('runtime_quarantine_backup_invalid');}finally{closeSync(check);}boundary();postFenceBackup={path,sha256};return postFenceBackup;
    },
    migrateVerified:nonce=>immediate(database=>{const current=context(),receipt=readStoredQuarantineReceipt(database,current,nonce);if(receipt.plan.migrationDigest!==current.session.migrationDigest||receipt.plan.targetSchema.version!==current.session.targetSchema.version||receipt.plan.targetSchema.digest!==current.session.targetSchema.digest)throw Error('runtime_quarantine_migration_policy_changed');assertDurableQuiescence(database,receipt.plan.entries.map(e=>e.claim.ticket),receipt.plan.effects.quarantinedActive??[]);const before=readQuarantineSchema(database);if(before.version===26||before.version===35||before.version===36||before.version===37)syncResult(migration.migrate(database));const after=readQuarantineSchema(database);if(after.version!==receipt.plan.targetSchema.version||after.digest!==receipt.plan.targetSchema.digest)throw Error('runtime_quarantine_migration_target_changed');return{schemaVersion:after.version};}),
   };
   return syncResult(handler(session));
  }finally{
   let cleanupFailure:unknown;
   recordNoSystemdAudit(canonical,'maintenance_session_ended');
   try{kernel?.assert(db.inTransaction);}catch(error){cleanupFailure=error;}
   try{closeDatabase();}catch(error){cleanupFailure??=error;}
   try{kernel?.afterDatabaseClose();}catch(error){cleanupFailure??=error;}
   if(cleanupFailure){if(committedNonce)throw new QuarantinePostFenceFailure(committedNonce,postFenceBackup,cleanupFailure);throw cleanupFailure;}
  }
 });
}
/** Production maintenance always owns the real lease, OS evidence and file facts. */
export function withOfflineTwinMaintenance<T>(databasePath:string,handler:(session:OfflineQuarantineMaintenance)=>T,migration:TrustedTwinMigration=defaultTwinMigration):T {return maintenance(databasePath,readOfflineEvidence,readBootIdentity,handler,migration);}
/** Controlled fixtures only; no production CLI path accepts these readers. */
export function withOfflineTwinMaintenanceForTest<T>(databasePath:string,evidence:()=>OfflineEvidence,boot:()=>BootIdentity,handler:(session:OfflineQuarantineMaintenance)=>T,migration:TrustedTwinMigration=defaultTwinMigration):T {return maintenance(databasePath,()=>evidence(),boot,handler,migration);}
/** Controlled Linux integration fixtures replace service facts, never the real
 * kernel FD lease. This entry is not selectable from any production CLI. */
export function withOfflineTwinKernelMaintenanceForTest<T>(databasePath:string,evidence:()=>OfflineEvidence,boot:()=>BootIdentity,handler:(session:OfflineQuarantineMaintenance)=>T,migration:TrustedTwinMigration=defaultTwinMigration):T {
 if(process.platform!=='linux')throw Error('linux_sqlite_lease_unsupported');
 return maintenance(databasePath,()=>evidence(),boot,handler,migration,true);
}
