import {expect,test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,realpathSync,rmSync,writeFileSync,readFileSync,readSync,readdirSync,fstatSync,lstatSync,renameSync,openSync,closeSync,constants} from 'node:fs';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {acquireLinuxSqliteLease,assertLinuxSqliteLeaseRuntime} from '../src/accounts/personal-tools/digital-twin/linux-sqlite-lease.ts';

// Descriptor behavior is meaningful only on the exact ABI accepted by the lease implementation.
const linux=process.platform==='linux'&&Bun.version==='1.3.14'?test:test.skip;
function fixture(){const root=realpathSync(mkdtempSync(join(tmpdir(),'voxloom-kernel-lease-'))),path=join(root,'control.sqlite');const seed=new Database(path);seed.exec('PRAGMA journal_mode=DELETE;CREATE TABLE proof(value);INSERT INTO proof VALUES(1)');seed.close();return{root,path,close:()=>rmSync(root,{recursive:true,force:true})};}
function childOpen(path:string,flags:string){const result=Bun.spawnSync(['/usr/bin/python3','-c',`import os,sys\ntry:\n fd=os.open(sys.argv[1],${flags}|os.O_NONBLOCK);os.close(fd);sys.exit(9)\nexcept OSError as e: sys.exit(0 if e.errno==11 else 8)`,path]);expect(result.exitCode).toBe(0);}

test('native SQLite lease fails closed on unsupported platforms before SQLite construction',()=>{if(process.platform!=='linux'){expect(()=>assertLinuxSqliteLeaseRuntime()).toThrow('linux_sqlite_lease_unsupported');expect(()=>acquireLinuxSqliteLease('/unopened')).toThrow('linux_sqlite_lease_unsupported');}else if(Bun.version==='1.3.14')expect(()=>assertLinuxSqliteLeaseRuntime()).not.toThrow();else{expect(()=>assertLinuxSqliteLeaseRuntime()).toThrow('linux_sqlite_lease_runtime_unverified');expect(()=>acquireLinuxSqliteLease('/unopened')).toThrow('linux_sqlite_lease_runtime_unverified');}});
linux('existing SQLite descriptor protects query, transaction, serialization and clone until close',()=>{
 const f=fixture(),db=new Database(f.path,{create:false,strict:true});let lease:ReturnType<typeof acquireLinuxSqliteLease>|undefined;
 try{lease=acquireLinuxSqliteLease(f.path);lease.assert(false);expect(db.query('SELECT value FROM proof').get()).toEqual({value:1});db.exec('BEGIN IMMEDIATE;UPDATE proof SET value=2');lease.assert(true);db.exec('COMMIT');lease.assert(false);const clone=Database.deserialize(db.serialize());try{expect(clone.query('SELECT value FROM proof').get()).toEqual({value:2});}finally{clone.close();}lease.assert(false);expect(()=>lease!.afterDatabaseClose()).toThrow();}
 finally{db.close();lease?.afterDatabaseClose();f.close();}
});
for(const flags of ['os.O_RDONLY','os.O_RDWR','os.O_WRONLY|os.O_TRUNC'])linux(`foreign ${flags} open breaks authority permanently without touching data`,async()=>{
 const f=fixture(),before=readFileSync(f.path),db=new Database(f.path,{create:false,strict:true});let lease:ReturnType<typeof acquireLinuxSqliteLease>|undefined;
 try{lease=acquireLinuxSqliteLease(f.path);const signalled=once(process,'SIGIO');childOpen(f.path,flags);expect(()=>lease!.assert(false)).toThrow();await signalled;expect(()=>lease!.assert(false)).toThrow();const after=Buffer.alloc(before.length);expect(readSync(lease.fd,after,0,after.length,0)).toBe(before.length);expect(after).toEqual(before);}
 finally{db.close();lease?.afterDatabaseClose();f.close();}
});
linux('already-open foreign descriptor prevents acquisition',async()=>{
 const f=fixture();const child=Bun.spawn(['/usr/bin/python3','-c',"import os,sys\nf=os.open(sys.argv[1],os.O_RDONLY)\nprint('ready',flush=True)\nsys.stdin.read(1)",f.path],{stdin:'pipe',stdout:'pipe',stderr:'pipe'});
 const reader=child.stdout.getReader();expect(new TextDecoder().decode((await reader.read()).value).trim()).toBe('ready');reader.releaseLock();const db=new Database(f.path,{create:false,strict:true});
 try{expect(()=>acquireLinuxSqliteLease(f.path)).toThrow();}finally{db.close();child.stdin.end();await child.exited;f.close();}
});
linux('inode replacement and journal contention fail closed',async()=>{
 const f=fixture(),db=new Database(f.path,{create:false,strict:true});let lease:ReturnType<typeof acquireLinuxSqliteLease>|undefined;
 try{lease=acquireLinuxSqliteLease(f.path);db.exec('BEGIN IMMEDIATE;UPDATE proof SET value=3');lease.assert(true);const signalled=once(process,'SIGIO');childOpen(f.path+'-journal','os.O_RDONLY');expect(()=>lease!.assert(true)).toThrow();await signalled;db.exec('ROLLBACK');}
 finally{db.close();lease?.afterDatabaseClose();f.close();}
 const g=fixture(),other=new Database(g.path,{create:false,strict:true});let guard:ReturnType<typeof acquireLinuxSqliteLease>|undefined;
 try{guard=acquireLinuxSqliteLease(g.path);renameSync(g.path,g.path+'.old');writeFileSync(g.path,'replacement');expect(()=>guard!.assert(false)).toThrow();}finally{other.close();guard?.afterDatabaseClose();g.close();}
});
for(const suffix of ['-wal','-shm','-journal'])linux(`initial ${suffix} is rejected without SQL or file mutation`,()=>{
 const f=fixture(),bytes=readFileSync(f.path),sidecar=Buffer.from('do not recover');writeFileSync(f.path+suffix,sidecar);const db=new Database(f.path,{create:false,strict:true});
 try{expect(()=>acquireLinuxSqliteLease(f.path)).toThrow();expect(readFileSync(f.path)).toEqual(bytes);expect(readFileSync(f.path+suffix)).toEqual(sidecar);}finally{db.close();f.close();}
});
linux('an additional local main descriptor is never mistaken for the SQLite-owned descriptor',()=>{const f=fixture(),db=new Database(f.path,{create:false,strict:true}),extra=openSync(f.path,constants.O_RDWR);try{expect(()=>acquireLinuxSqliteLease(f.path)).toThrow();}finally{closeSync(extra);db.close();f.close();}});

linux('an existing foreign journal reader prevents its first lease acquisition',async()=>{
 const f=fixture(),db=new Database(f.path,{create:false,strict:true});let lease:ReturnType<typeof acquireLinuxSqliteLease>|undefined,child:ReturnType<typeof Bun.spawn>|undefined;
 try{
  lease=acquireLinuxSqliteLease(f.path);db.exec('BEGIN IMMEDIATE;UPDATE proof SET value=4');
  const reader=Bun.spawn(['/usr/bin/python3','-c',"import os,sys\nf=os.open(sys.argv[1],os.O_RDONLY)\nprint('ready',flush=True)\nsys.stdin.read(1)",f.path+'-journal'],{stdin:'pipe',stdout:'pipe',stderr:'pipe'});child=reader;
  const stream=reader.stdout.getReader();expect(new TextDecoder().decode((await stream.read()).value).trim()).toBe('ready');stream.releaseLock();expect(()=>lease!.assert(true)).toThrow('linux_sqlite_lease_journal_busy');reader.stdin.end();await reader.exited;child=undefined;
 }finally{if(child){child.kill();await child.exited;}db.close();lease?.afterDatabaseClose();f.close();}
});

linux('WAL header without sidecars is refused before any SQL or recovery',()=>{
 const f=fixture();let db:Database|undefined;
 try{const bytes=readFileSync(f.path);bytes[18]=2;bytes[19]=2;writeFileSync(f.path,bytes);db=new Database(f.path,{create:false,strict:true});expect(()=>acquireLinuxSqliteLease(f.path)).toThrow('linux_sqlite_lease_rollback_header');db.close();db=undefined;expect(readFileSync(f.path)).toEqual(bytes);}finally{db?.close();f.close();}
});

for(const mode of ['hot-journal','wal'])linux(`SQLite constructor and refused guard leave actual ${mode} crash evidence untouched`,()=>{
 const f=fixture();let db:Database|undefined;
 try{
  const script=mode==='wal'
   ? "import sqlite3,os,sys\nc=sqlite3.connect(sys.argv[1]);c.execute('PRAGMA journal_mode=WAL');c.execute('INSERT INTO proof VALUES(7)');c.commit();os._exit(0)"
   : "import sqlite3,os,sys\nc=sqlite3.connect(sys.argv[1]);c.execute('PRAGMA cache_size=1');c.execute('BEGIN IMMEDIATE');c.execute('UPDATE proof SET value=randomblob(200000)');os._exit(0)";
  expect(Bun.spawnSync(['/usr/bin/python3','-c',script,f.path]).exitCode).toBe(0);
  const suffixes=mode==='wal'?['','-wal','-shm']:['','-journal'],before=suffixes.map(suffix=>readFileSync(f.path+suffix));
  if(mode==='hot-journal')expect(before[1]!.subarray(0,8).equals(Buffer.alloc(8))).toBe(false);
  db=new Database(f.path,{create:false,strict:true});expect(()=>acquireLinuxSqliteLease(f.path)).toThrow();db.close();db=undefined;
  expect(suffixes.map(suffix=>readFileSync(f.path+suffix))).toEqual(before);
 }finally{db?.close();f.close();}
});

linux('journal break remains observable after synchronous COMMIT before any SIGIO callback',async()=>{
 const f=fixture(),db=new Database(f.path,{create:false,strict:true});let lease:ReturnType<typeof acquireLinuxSqliteLease>|undefined,signalled:Promise<unknown>|undefined;
 try{lease=acquireLinuxSqliteLease(f.path);db.exec('BEGIN IMMEDIATE;UPDATE proof SET value=8');lease.assert(true);signalled=once(process,'SIGIO');childOpen(f.path+'-journal','os.O_RDONLY');db.exec('COMMIT');expect(()=>lease!.assert(false)).toThrow('linux_sqlite_lease_broken');expect(()=>lease!.assert(false)).toThrow();}
 finally{if(signalled)await signalled;db.close();lease?.afterDatabaseClose();f.close();}
});

linux('clean COMMIT releases only the guard journal duplicate without descriptor leaks',()=>{
 const f=fixture(),db=new Database(f.path,{create:false,strict:true});let lease:ReturnType<typeof acquireLinuxSqliteLease>|undefined;
 try{
  lease=acquireLinuxSqliteLease(f.path);db.exec('BEGIN IMMEDIATE;UPDATE proof SET value=9');const inode=lstatSync(f.path+'-journal',{bigint:true});
  const journalFds=()=>readdirSync('/proc/self/fd').filter(name=>{try{const s=fstatSync(Number(name),{bigint:true});return s.dev===inode.dev&&s.ino===inode.ino;}catch{return false;}}).length;
  expect(journalFds()).toBe(1);lease.assert(true);expect(journalFds()).toBe(2);db.exec('COMMIT');expect(journalFds()).toBe(1);lease.assert(false);expect(journalFds()).toBe(0);expect(db.query('SELECT value FROM proof').get()).toEqual({value:9});lease.assert(false);
 }finally{db.close();lease?.afterDatabaseClose();f.close();}
});
