/** Positive Linux deployment attribution only. Unknown workers remain blockers;
 * process identity or a different executable alone never establishes scope. */
import {accessSync,constants,lstatSync,readFileSync,realpathSync,statSync} from 'node:fs';
import {basename,dirname,isAbsolute,relative} from 'node:path';

interface ExecutableIdentity {device:string;inode:string}
interface WorkerScope {
 targetRoot:string;maintenanceExe:ExecutableIdentity;exe:ExecutableIdentity;
 argv:readonly string[];environment:readonly string[];
}
const same=(a:ExecutableIdentity,b:ExecutableIdentity)=>a.device===b.device&&a.inode===b.inode;
const contains=(parent:string,path:string)=>{const suffix=relative(parent,path);return suffix===''||!isAbsolute(suffix)&&suffix!=='..'&&!suffix.startsWith('../');};
function canonicalRoot(value:string):string|null {
 try{return isAbsolute(value)&&!/[\x00-\x1f\x7f]/.test(value)&&realpathSync(value)===value&&lstatSync(value).isDirectory()?value:null;}catch{return null;}
}
/** Pure scope policy over captured process facts, with real canonical directory
 * checks. This is not an offline permit or a PID/UID exclusion option. */
export function classifyLinuxWorkerScope(input:WorkerScope):'target'|'separate'|'unknown' {
 const target=canonicalRoot(input.targetRoot);if(!target)return 'unknown';
 // Match parseInvocation's explicit global option. Root-less helpers and
 // interpreter/source entrypoints are not proven separate by environment
 // metadata. PLATFORM_ROOT is not resolvePaths' fallback data directory.
 if(input.argv[1]!=='--data-dir'||!input.argv[2]||!['serve','console','agent-executor','local-executor'].includes(input.argv[3]??''))return 'unknown';
 if(input.argv.slice(3).some(arg=>arg==='--data-dir'||arg.startsWith('--data-dir=')))return 'unknown';
 const data=input.argv[2];
 const environment=input.environment.filter(value=>value.startsWith('VOXLOOM_PLATFORM_ROOT='));
 if(environment.length>1)return 'unknown';
 const platform=environment[0]?.slice('VOXLOOM_PLATFORM_ROOT='.length);
 const roots=[canonicalRoot(data),...(platform===undefined?[]:[canonicalRoot(platform)])];
 if(!roots.length||roots.some(root=>root===null))return 'unknown';
 const resolved=roots as string[];
 if(resolved.some(root=>contains(target,root)||contains(root,target)))return 'target';
 // --data-dir can be an account/executor child of its deployment's platform
 // root, but an unrelated root in the same process is ambiguous.
 if(data!==undefined&&platform!==undefined&&!contains(platform,data))return 'unknown';
 // The maintenance executable may be a new candidate, not the old release.
 // A different inode is supporting evidence only; the data-root proof above
 // remains mandatory and is never inferred from a release name or PID.
 return same(input.maintenanceExe,input.exe)?'unknown':'separate';
}
function executable(path:string):ExecutableIdentity {
 accessSync(path,constants.R_OK);const stat=statSync(path,{bigint:true});if(!stat.isFile())throw Error('process_executable_invalid');
 return {device:String(stat.dev),inode:String(stat.ino)};
}
function nulFile(path:string,maximum:number):string[] {
 const value=readFileSync(path);if(!value.length||value.length>maximum||value.at(-1)!==0)throw Error('process_scope_invalid');
 return new TextDecoder('utf-8',{fatal:true}).decode(value.subarray(0,-1)).split('\0');
}
function startIdentity(pid:number):string {
 const stat=readFileSync(`/proc/${pid}/stat`,'utf8'),end=stat.lastIndexOf(')'),start=stat.slice(end+2).split(' ')[19];
 if(end<0||!start||!/^\d+$/.test(start))throw Error('process_identity_invalid');return `${pid}:${start}`;
}
/** Fail closed on missing /proc evidence, PID reuse, unreadable environments,
 * source entrypoints, deleted binaries, noncanonical roots or root conflicts. */
export function isProvenSeparateLinuxDeployment(databasePath:string,pid:number):boolean {
 if(process.platform!=='linux'||!Number.isSafeInteger(pid)||pid<=0)return false;
 try{
  if(basename(databasePath)!=='personal-tools.sqlite'||basename(dirname(databasePath))!=='control'||realpathSync(databasePath)!==databasePath)return false;
  const targetRoot=dirname(dirname(databasePath)),before=startIdentity(pid),prefix=`/proc/${pid}`;
  const argv=nulFile(prefix+'/cmdline',1024*1024),environment=nulFile(prefix+'/environ',4*1024*1024);
  const exePath=realpathSync(prefix+'/exe'),exe=executable(prefix+'/exe'),maintenanceExe=executable('/proc/self/exe');
  // Match the actual native executable, not a basename or words embedded in a
  // shell command. CLI roots are never parsed from ps's flattened text.
  if(!argv[0]||realpathSync(argv[0])!==exePath)return false;
  const result=classifyLinuxWorkerScope({targetRoot,maintenanceExe,exe,argv,environment});
  if(result!=='separate')return false;
  return before===startIdentity(pid)&&same(exe,executable(prefix+'/exe'))&&exePath===realpathSync(prefix+'/exe')&&
   JSON.stringify(argv)===JSON.stringify(nulFile(prefix+'/cmdline',1024*1024))&&
   JSON.stringify(environment)===JSON.stringify(nulFile(prefix+'/environ',4*1024*1024));
 }catch{return false;}
}

/** Pin deployment attribution as part of the operator-approved migration policy. */
export function linuxOfflineProcessScopePolicy():unknown{return {version:'explicit-native-global-data-dir-v2',classify:classifyLinuxWorkerScope.toString(),reader:isProvenSeparateLinuxDeployment.toString(),canonicalRoot:canonicalRoot.toString(),contains:contains.toString(),sameExecutable:same.toString(),executable:executable.toString(),nulFile:nulFile.toString(),startIdentity:startIdentity.toString()};}
