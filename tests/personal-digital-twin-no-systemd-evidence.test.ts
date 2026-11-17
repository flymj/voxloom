import { expect, test } from 'bun:test';
import { readLinuxManagedEvidenceWith, isLinuxWithoutSystemd, takeNoSystemdEvidenceAudit, type LinuxProbe } from '../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts';

const DB = '/data/control/personal-tools.sqlite';
const NOT_BOOTED = {status: 1, stdout: '', stderr: 'System has not been booted with systemd as init system (PID 1). Can\'t operate.\nFailed to connect to bus: Host is down'};
const err = (code: string) => Object.assign(new Error(code), {code});

interface Fake { dirMode?: number; dirUid?: number; dirs?: Record<string, string[]>; procs?: Record<number, {cwd?: string|Error; fds?: Record<string, string>|Error; maps?: string|Error; status?: string|Error; cmdline?: string|Error}>; systemctl?: LinuxProbe['systemctl']; runSystemd?: boolean }
function probe(f: Fake = {}): LinuxProbe {
  const procs = {1: {cwd: '/', fds: {}, maps: ''}, 4242: {cwd: '/home/x', fds: {}, maps: ''}, ...(f.procs ?? {})} as NonNullable<Fake['procs']>;
  return {
    systemctl: f.systemctl ?? (() => NOT_BOOTED),
    ps: () => '1 init\n4242 bash\n',
    exists: p => p === '/run/systemd/system' ? !!f.runSystemd : false,
    readdir: path => {
      if (path === '/proc') return [...Object.keys(procs), 'self', 'cpuinfo'];
      const fd = /^\/proc\/(\d+)\/fd$/.exec(path);
      if (fd) { const v = procs[Number(fd[1])]!.fds!; if (v instanceof Error) throw v; return Object.keys(v); }
      const dir = f.dirs?.[path]; if (!dir) throw err('ENOENT'); return dir;
    },
    readlink: path => {
      const c = /^\/proc\/(\d+)\/cwd$/.exec(path);
      if (c) { const v = procs[Number(c[1])]!.cwd!; if (v instanceof Error) throw v; return v; }
      const m = /^\/proc\/(\d+)\/fd\/(.+)$/.exec(path)!; return (procs[Number(m[1])]!.fds as Record<string, string>)[m[2]!]!;
    },
    readFile: path => {
      const sc = /^\/proc\/(\d+)\/(status|cmdline)$/.exec(path);
      if (sc) { const proc = procs[Number(sc[1])]!; const v = sc[2] === 'status' ? (proc.status ?? 'Name:\tx\nUid:\t0\t0\t0\t0\n') : (proc.cmdline ?? 'sleep\0 1'); if (v instanceof Error) throw v; return v; }
      const v = procs[Number(/^\/proc\/(\d+)\/maps$/.exec(path)![1])]!.maps!; if (v instanceof Error) throw v; return v; },
    homedir: () => '/home/op',
    statDir: () => ({uid: f.dirUid ?? 1000, mode: f.dirMode ?? 0o40700}),
    ownUid: 1000,
    binaryPaths: ['/opt/vox/bin/app'],
    ownPid: 1000 + 0,
  };
}
// own pid must be listed in /proc
const withSelf = (f: Fake = {}): LinuxProbe => probe({...f, procs: {1000: {cwd: '/data', fds: {'3': '/data/control/personal-tools.sqlite'}, maps: ''}, ...(f.procs ?? {})}});
const reason = (fn: () => unknown): string => { try { fn(); } catch (e) { return (e as Error).message; } return 'NO_THROW'; };

test('detection is positive: absent runtime dir plus documented not-booted output or missing systemctl', () => {
  expect(isLinuxWithoutSystemd(withSelf())).toBe(true);
  expect(isLinuxWithoutSystemd(withSelf({systemctl: () => ({status: null, stdout: '', stderr: '', errorCode: 'ENOENT'})}))).toBe(true);
  expect(isLinuxWithoutSystemd(withSelf({systemctl: () => ({status: 1, stdout: '', stderr: 'Failed to connect to bus: No such file or directory'})}))).toBe(true);
  expect(isLinuxWithoutSystemd(withSelf({runSystemd: true}))).toBe(false);
  expect(isLinuxWithoutSystemd(withSelf({systemctl: () => ({status: 1, stdout: 'garbage', stderr: 'weird'})}))).toBe(false);
  expect(isLinuxWithoutSystemd(withSelf({systemctl: () => ({status: null, stdout: '', stderr: '', errorCode: 'EACCES'})}))).toBe(false);
});

test('no systemd, no units, no process on the data root: accepted with an audit line', () => {
  takeNoSystemdEvidenceAudit();
  const evidence = readLinuxManagedEvidenceWith(DB, withSelf({procs: {4242: {cwd: '/data-other', fds: {'0': '/dev/null'}, maps: '7f00-7f01 r-xp 00000000 08:01 12 /usr/lib/libc.so.6\n'}}}));
  expect(evidence).toEqual({supported: true, servicesDisabledAndStopped: true, otherDatabaseHolders: [], oldWorkers: []});
  const audit = takeNoSystemdEvidenceAudit()!;
  expect(audit).toContain('non-systemd evidence path used');
  expect(audit).toContain('processes scanned=2');
  expect(audit).toContain('unit directories checked=11');
  expect(audit).toContain('foreign processes skipped=0 (cmdline unrelated), root not provable');
  expect(takeNoSystemdEvidenceAudit()).toBeNull();
});

test('no systemd but a voxloom unit file or drop-in exists: refused', () => {
  for (const dirs of [{'/etc/systemd/system': ['voxloom.service']}, {'/home/op/.config/systemd/user': ['voxloom-console.service']}, {'/lib/systemd/system': ['multi-user.target.wants'], '/lib/systemd/system/multi-user.target.wants': ['voxloom-agent-executor.service']}]) {
    expect(reason(() => readLinuxManagedEvidenceWith(DB, withSelf({dirs})))).toMatch(/^twin_upgrade_not_quiescent:no_systemd_unproven:unit_files_present:/);
  }
  expect(reason(() => readLinuxManagedEvidenceWith(DB, withSelf({dirs: {'/etc/systemd/system': ['sshd.service']}})))).toBe('NO_THROW');
});

test('unit directory that cannot be read is unproven', () => {
  const p = withSelf(); const readdir = p.readdir;
  p.readdir = path => { if (path === '/etc/systemd/system') throw err('EACCES'); return readdir(path); };
  expect(reason(() => readLinuxManagedEvidenceWith(DB, p))).toBe('twin_upgrade_not_quiescent:no_systemd_unproven:unit_directory_unreadable:/etc/systemd/system');
});

test('a live process with the data root as cwd, open fd or mapping is refused; the current process is exempt', () => {
  expect(reason(() => readLinuxManagedEvidenceWith(DB, withSelf({procs: {4242: {cwd: '/data/control', fds: {}, maps: ''}}})))).toBe('twin_upgrade_not_quiescent:no_systemd_unproven:data_root_cwd:4242');
  expect(reason(() => readLinuxManagedEvidenceWith(DB, withSelf({procs: {4242: {cwd: '/', fds: {'5': '/data/control/personal-tools.sqlite-wal'}, maps: ''}}})))).toBe('twin_upgrade_not_quiescent:no_systemd_unproven:data_root_open_file:4242');
  expect(reason(() => readLinuxManagedEvidenceWith(DB, withSelf({procs: {4242: {cwd: '/', fds: {}, maps: '7f00-7f01 r--s 00000000 08:01 9 /data/files/x.bin (deleted)\n'}}})))).toBe('twin_upgrade_not_quiescent:no_systemd_unproven:data_root_mapped_file:4242');
  expect(reason(() => readLinuxManagedEvidenceWith(DB, withSelf({procs: {4242: {cwd: '/', fds: {'1': '/data'}, maps: ''}}})))).toContain('data_root_open_file:4242');
  // a sibling directory sharing the prefix is not under the root
  expect(reason(() => readLinuxManagedEvidenceWith(DB, withSelf({procs: {4242: {cwd: '/database', fds: {}, maps: ''}}})))).toBe('NO_THROW');
});

test('unreadable process: unrelated foreign uid (incl. root) is skipped and counted; anything plausibly able to write refuses', () => {
  takeNoSystemdEvidenceAudit();
  const denied = {cwd: err('EACCES'), fds: {}, maps: ''};
  readLinuxManagedEvidenceWith(DB, withSelf({procs: {4242: {...denied, status: 'Uid:\t0\t0\t0\t0\n', cmdline: 'sshd\0-D'}, 4243: {...denied, status: 'Uid:\t33\t33\t33\t33\n', cmdline: 'nginx'}}}));
  expect(takeNoSystemdEvidenceAudit()).toContain('foreign processes skipped=2 (cmdline unrelated), root not provable');
  const r = (proc: object) => reason(() => readLinuxManagedEvidenceWith(DB, withSelf({procs: {4242: {...denied, ...proc}}})));
  for (const what of ['cwd', 'fds', 'maps'] as const) expect(reason(() => readLinuxManagedEvidenceWith(DB, withSelf({procs: {4242: {cwd: '/', fds: {}, maps: '', [what]: err('EACCES')}}})))).toBe('NO_THROW');
  // same uid (real or effective) as the data root owner
  expect(r({status: 'Uid:\t1000\t0\t0\t0\n'})).toBe('twin_upgrade_not_quiescent:no_systemd_unproven:unreadable_same_uid_process:4242');
  expect(r({status: 'Uid:\t0\t1000\t0\t0\n'})).toContain('unreadable_same_uid_process:4242');
  // cmdline mentions voxloom / agent-executor / bun / data root / build binary
  for (const cmdline of ['/opt/x/voxloom\0serve', 'agent-executor', '/usr/bin/bun\0run', 'tool\0--dir\0/data/files', '/opt/vox/bin/app\0x'])
    expect(r({cmdline})).toBe('twin_upgrade_not_quiescent:no_systemd_unproven:unreadable_voxloom_like_process:4242');
  // status or cmdline also unreadable
  expect(r({status: err('EACCES')})).toBe('twin_upgrade_not_quiescent:no_systemd_unproven:unreadable_process:4242:status_or_cmdline');
  expect(r({cmdline: err('EACCES')})).toContain('unreadable_process:4242:status_or_cmdline');
  expect(r({status: 'garbage'})).toContain('uid_unparsed');
  expect(reason(() => readLinuxManagedEvidenceWith(DB, withSelf({procs: {4242: {cwd: err('EIO'), fds: {}, maps: ''}}})))).toContain('process_scan_failed:4242');
  // a process that exits mid-scan is not a blocker
  expect(reason(() => readLinuxManagedEvidenceWith(DB, withSelf({procs: {4242: {cwd: err('ENOENT')}}})))).toBe('NO_THROW');
});

test('data root and control/ must be owned by the current uid and not group/world writable', () => {
  for (const mode of [0o40770, 0o40707, 0o40777, 0o40720])
    expect(reason(() => readLinuxManagedEvidenceWith(DB, withSelf({dirMode: mode})))).toBe('twin_upgrade_not_quiescent:no_systemd_unproven:data_root_permissions:/data');
  expect(reason(() => readLinuxManagedEvidenceWith(DB, withSelf({dirUid: 0})))).toContain('data_root_permissions:/data');
  expect(reason(() => readLinuxManagedEvidenceWith(DB, withSelf({dirMode: 0o40755})))).toBe('NO_THROW');
});

test('unreadable /proc or missing own entry is refused', () => {
  const p = withSelf(); const readdir = p.readdir;
  p.readdir = path => { if (path === '/proc') throw err('EACCES'); return readdir(path); };
  expect(reason(() => readLinuxManagedEvidenceWith(DB, p))).toBe('twin_upgrade_not_quiescent:no_systemd_unproven:proc_unreadable');
  expect(reason(() => readLinuxManagedEvidenceWith(DB, probe()))).toBe('twin_upgrade_not_quiescent:no_systemd_unproven:proc_missing_self');
});

test('systemd host keeps the systemctl path: unparseable output stays not quiescent, good output passes', () => {
  const unit = 'LoadState=loaded\nActiveState=inactive\nSubState=dead\nUnitFileState=disabled\n';
  const systemd = (stdout: string) => withSelf({runSystemd: true, systemctl: () => ({status: 0, stdout, stderr: ''})});
  expect(readLinuxManagedEvidenceWith(DB, systemd(unit))).toEqual({supported: true, servicesDisabledAndStopped: true, otherDatabaseHolders: [], oldWorkers: []});
  expect(readLinuxManagedEvidenceWith(DB, systemd('Access denied')).servicesDisabledAndStopped).toBe(false);
  // not-booted output is only trusted when /run/systemd/system is also absent
  expect(readLinuxManagedEvidenceWith(DB, withSelf({runSystemd: true, systemctl: () => NOT_BOOTED})).servicesDisabledAndStopped).toBe(false);
  // unparseable output without the documented markers does not select the non-systemd path
  expect(readLinuxManagedEvidenceWith(DB, withSelf({systemctl: () => ({status: 0, stdout: '???', stderr: ''})})).servicesDisabledAndStopped).toBe(false);
});

test('an unreadable user-unit directory in another account\'s home is skipped and named; in our own home or a system dir it still refuses', () => {
  takeNoSystemdEvidenceAudit();
  const foreign = withSelf(); const readdir = foreign.readdir;
  foreign.readdir = path => { if (path === '/root/.config/systemd/user') throw err('EACCES'); return readdir(path); };
  foreign.statDir = path => path === '/root' ? {uid: 0, mode: 0o40700} : {uid: 1000, mode: 0o40700};
  expect(reason(() => readLinuxManagedEvidenceWith(DB, foreign))).toBe('NO_THROW');
  const audit = takeNoSystemdEvidenceAudit()!;
  expect(audit).toContain('unit directories checked=10');
  expect(audit).toContain('skipped unreadable foreign-home user unit dirs=/root/.config/systemd/user');

  const own = withSelf(); const ownReaddir = own.readdir;
  own.readdir = path => { if (path === '/home/op/.config/systemd/user') throw err('EACCES'); return ownReaddir(path); };
  expect(reason(() => readLinuxManagedEvidenceWith(DB, own))).toBe('twin_upgrade_not_quiescent:no_systemd_unproven:unit_directory_unreadable:/home/op/.config/systemd/user');

  const sameOwner = withSelf(); const sameReaddir = sameOwner.readdir;
  sameOwner.readdir = path => { if (path === '/root/.config/systemd/user') throw err('EACCES'); return sameReaddir(path); };
  sameOwner.statDir = () => ({uid: 1000, mode: 0o40700});
  expect(reason(() => readLinuxManagedEvidenceWith(DB, sameOwner))).toBe('twin_upgrade_not_quiescent:no_systemd_unproven:unit_directory_unreadable:/root/.config/systemd/user');
});
