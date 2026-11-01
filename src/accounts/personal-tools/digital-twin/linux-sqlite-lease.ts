/** Kernel exclusion for an already-open SQLite database. Owns only duplicates
 * of journal descriptors, never an original SQLite FD, and
 * grants no permission to migrate, recover, release a claim or retry a send. */
import {dlopen,FFIType} from 'bun:ffi';
import {closeSync,fstatSync,lstatSync,readFileSync,readdirSync,readSync,realpathSync} from 'node:fs';
import {isAbsolute} from 'node:path';

const SETLEASE=1024,GETLEASE=1025,DUPFD_CLOEXEC=1030,WRLCK=1;
type Identity={dev:bigint;ino:bigint;uid:bigint};
const active=new Set<()=>void>();
let listening=false;
let native:ReturnType<typeof openNative>|undefined;
function openNative(){return dlopen('libc.so.6',{fcntl:{args:[FFIType.i32,FFIType.i32,FFIType.i32],returns:FFIType.i32}});}
function call(fd:number,operation:number,value=0){return (native??=openNative()).symbols.fcntl(fd,operation,value);}
function fail(reason:string):never{throw Error('linux_sqlite_lease_'+reason);}
function identity(path:string):Identity{const s=lstatSync(path,{bigint:true});if(!s.isFile()||s.isSymbolicLink()||!process.getuid||s.uid!==BigInt(process.getuid()))fail('file_identity');return s;}
function same(a:Identity,b:Identity){return a.dev===b.dev&&a.ino===b.ino&&a.uid===b.uid;}
function fdIdentity(fd:number):Identity{const s=fstatSync(fd,{bigint:true});if(!s.isFile()||!process.getuid||s.uid!==BigInt(process.getuid()))fail('descriptor_identity');return s;}
function absent(path:string){try{lstatSync(path);return false;}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return true;throw error;}}
function closed(fd:number){try{fstatSync(fd);return false;}catch(error){if((error as NodeJS.ErrnoException).code==='EBADF')return true;throw error;}}
function soleDescriptor(wanted:Identity):number{
 const found:number[]=[];
 for(const name of readdirSync('/proc/self/fd')){
  if(!/^\d+$/.test(name))continue;
  const fd=Number(name);let stat;
  try{stat=fstatSync(fd,{bigint:true});}catch(error){if(['EBADF','ENOENT'].includes((error as NodeJS.ErrnoException).code??''))continue;throw error;}
  if(stat.dev===wanted.dev&&stat.ino===wanted.ino)found.push(fd);
 }
 if(found.length!==1)fail('descriptor_not_unique');
 const fd=found[0]!,flags=/^flags:\s*([0-7]+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`,'utf8'))?.[1];
 if(!flags||(BigInt('0o'+flags)&3n)!==2n||!same(fdIdentity(fd),wanted))fail('descriptor_not_read_write');
 return fd;
}
function rollbackHeader(fd:number){const header=Buffer.alloc(100);if(readSync(fd,header,0,100,0)!==100||header.subarray(0,16).toString('binary')!=='SQLite format 3\0'||header[18]!==1||header[19]!==1)fail('rollback_header');}

/** Must also run before SQLite construction: only this audited runtime is known
 * to open the existing database without SQL, recovery or sidecar mutation. */
export function assertLinuxSqliteLeaseRuntime():void {
 if(process.platform!=='linux')fail('unsupported');
 if(Bun.version!=='1.3.14')fail('runtime_unverified');
}

export function acquireLinuxSqliteLease(path:string):{fd:number;assert(inTransaction:boolean):void;afterDatabaseClose():void}{
 assertLinuxSqliteLeaseRuntime();
 if(!isAbsolute(path)||realpathSync(path)!==path)fail('canonical_path');
 const original=identity(path),fd=soleDescriptor(original);
 for(const suffix of ['-wal','-shm','-journal'])if(!absent(path+suffix))fail('initial_sidecar');
 if(!listening){process.on('SIGIO',()=>{for(const invalidate of active)invalidate();});listening=true;}
 let broken=false,finished=false,journal:{fd:number;ownedFd:number;identity:Identity}|undefined;
 const invalidate=()=>{broken=true;};active.add(invalidate);
 const refuse=(reason:string):never=>{broken=true;return fail(reason);};
 try{if(call(fd,SETLEASE,WRLCK)!==0)refuse('busy_or_unsupported');rollbackHeader(fd);}catch(error){active.delete(invalidate);throw error;}
 const checkLease=(descriptor:number)=>{if(call(descriptor,GETLEASE)!==WRLCK)refuse('broken');};
 const assert=(inTransaction:boolean)=>{
  try{
   if(finished||broken)refuse('broken');
   checkLease(fd);
   if(realpathSync(path)!==path||!same(identity(path),original)||!same(fdIdentity(fd),original))refuse('file_changed');
   for(const suffix of ['-wal','-shm'])if(!absent(path+suffix))refuse('sidecar');
   const journalPath=path+'-journal',missing=absent(journalPath);
   if(journal){
    // The duplicate retains the leased OFD even after SQLite closes/unlinks
    // its original during COMMIT. Never lose a pre-SIGIO historical break.
    checkLease(journal.ownedFd);
    if(!same(fdIdentity(journal.ownedFd),journal.identity))refuse('journal_changed');
    if(closed(journal.fd)){if(!missing)refuse('journal_changed');closeSync(journal.ownedFd);journal=undefined;}
    else {if(missing||!same(fdIdentity(journal.fd),journal.identity)||!same(identity(journalPath),journal.identity))refuse('journal_changed');}
   }
   if(!missing){
    if(!inTransaction)refuse('journal_outside_transaction');
    if(!journal){
     const captured=identity(journalPath),journalFd=soleDescriptor(captured);
     if(call(journalFd,SETLEASE,WRLCK)!==0)refuse('journal_busy');
     // dup shares the original open-file description; it is not another open
     // that would conflict with or bypass the lease.
     const ownedFd=call(journalFd,DUPFD_CLOEXEC,0);if(ownedFd<0)refuse('journal_duplicate');
     journal={fd:journalFd,ownedFd,identity:captured};
     if(!same(fdIdentity(ownedFd),captured))refuse('journal_changed');checkLease(ownedFd);
    }
   }
   checkLease(fd);if(broken)refuse('broken');
  }catch(error){broken=true;throw error;}
 };
 try{assert(false);}catch(error){active.delete(invalidate);throw error;}
 return {fd,assert,afterDatabaseClose(){
  if(finished)return;
  // Never unlock/close an FD owned by SQLite. Only its actual close releases
  // kernel authority. Keep the signal guard installed if closure is uncertain.
  if(!closed(fd)||journal&&!closed(journal.fd))refuse('database_still_open');
  // Broken authority still owns cleanup responsibility for this duplicate.
  if(journal){if(!same(fdIdentity(journal.ownedFd),journal.identity))refuse('journal_changed');closeSync(journal.ownedFd);journal=undefined;}
  finished=true;active.delete(invalidate);
 }};
}
