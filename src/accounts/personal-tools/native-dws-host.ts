import { execFile, spawn } from "node:child_process";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { delimiter, isAbsolute } from "node:path";
import type { PluginCommandRequest, PluginIsolationPolicy } from "../../plugins/command-host.ts";
import type { PersonalControlStore } from "./control-store.ts";
import { verifyFixedFile } from "./dws-binary.ts";
import { isDwsTwinContractProbe } from "./digital-twin/contract-probes.ts";
import type { PreparedPersonalIsolation } from "./isolation.ts";
import { discoverNativeDwsProfiles, type NativeDwsInventory } from "./native-dws-profiles.ts";
import { parseDwsAuthorizationOutput, type DwsAuthorizationChallenge } from "./auth-protocol.ts";
import { dwsCliContract } from "./dws-cli-contract.ts";

const denied = ():never => {throw Error("native_dws_command_unavailable");};
const part = /^[a-z0-9][a-z0-9_.@-]{0,127}$/i;
const same = (a:readonly string[], b:readonly string[]) => a.length===b.length && a.every((v,i)=>v===b[i]);
function selector(corp:string, user:string) {
  if(typeof corp!=="string" || !part.test(corp) || typeof user!=="string" || !part.test(user)) return denied();
  return `${corp}:${user}`;
}
function discoveryAllowed(argv:readonly string[],orgOnly:boolean):boolean {
  if (same(argv,["profile","list","--format","json"])) return true;
  if (argv.length!==6 || !same(argv.slice(0,3),["auth","status","--profile"]) || !same(argv.slice(4),["--format","json"])) return false;
  const parts=argv[3]?.split(":");
  return !!parts && parts.length===(orgOnly?1:2) && parts.every(v=>part.test(v));
}

/** Private assembly. Only the two exact catalog/attestation calls can return output to the catalog parser. */
export interface NativeDwsHost {
  runDiscovery(argv:readonly string[],signal?:AbortSignal):Promise<string>;
  listProfiles(signal?:AbortSignal):Promise<NativeDwsInventory>;
  diagnose():Promise<{path:string;version:string|null;canLogin:boolean;state:"ready"|"binary_changed"|"version_unavailable"}>;
  login(corpId:string|null,signal:AbortSignal):Promise<{challenge:DwsAuthorizationChallenge;completed:Promise<boolean>}>;
}
interface Capability {
  readonly sha256:string;
  plan(argv:readonly string[]):PreparedPersonalIsolation;
  verifyPin():void;
  readVersion():Promise<string|null>;
}
const internals=new WeakMap<NativeDwsHost,Capability>();
const hosts=new WeakMap<PersonalControlStore,Capability & {cli:NativeDwsHost}>();

const NATIVE_DWS_SHIM_SEGMENTS = new Set(["native-cli-bin", "plugin-command-bins", "dws-gate-bin", "dws-gate-bins"]);
function safeNativeDwsPath(pathEnv?: string): string {
  if (!pathEnv) return "/usr/bin:/bin";
  const uid = process.getuid?.();
  const seen = new Set<string>();
  const dirs: string[] = [];
  const add = (dir: string) => {
    if (!dir || seen.has(dir) || !isAbsolute(dir) || /[\u0000-\u001f\u007f-\u009f]/.test(dir)) return;
    if (dir.split("/").some(seg => NATIVE_DWS_SHIM_SEGMENTS.has(seg))) return;
    try {
      const stat = statSync(dir);
      if (!stat.isDirectory()) return;
      if (uid !== undefined && stat.uid !== uid && stat.uid !== 0) return;
      // Reject world-writable directories (such as /tmp) while allowing Homebrew/local tool dirs owned by uid/root.
      if ((stat.mode & 0o002) !== 0) return;
      seen.add(dir);
      dirs.push(dir);
    } catch { /* missing or unreadable directory */ }
  };
  for (const dir of pathEnv.split(delimiter)) add(dir);
  add("/usr/bin");
  add("/bin");
  return dirs.length > 0 ? dirs.join(delimiter) : "/usr/bin:/bin";
}

export function createNativeDwsHost(options:{path:string;sha256:string;home?:string;pathEnv?:string}):NativeDwsHost {
  const {path,sha256}=options, home=options.home??userInfo().homedir;
  const verifyPin=()=>{
    const dws=verifyFixedFile({path,executable:true,canonical:true});
    if (!dws.ok || dws.sha256!==sha256) denied();
  };
  verifyPin();
  if (!isAbsolute(home) || home==="/" || realpathSync(home)!==home) denied();
  const info=lstatSync(home);
  if (!info.isDirectory() || info.uid!==process.getuid?.() || (info.mode & 0o022)!==0) denied();
  const safePath=safeNativeDwsPath(options.pathEnv);
  // The native CLI alone uses its own default login/keychain on this host. Never inherit
  // environment overrides, runtime/plugin configuration, a shell, or the caller's directory.
  const plan=(argv:readonly string[]):PreparedPersonalIsolation=>({
    command:[path,...argv],cwd:"/",environment:{HOME:home,PATH:safePath,LANG:"en_US.UTF-8"},
  });
  let versionFact:Promise<string|null>|undefined;
  let loginHelp:Promise<boolean>|undefined;
  const readVersion=async()=>{
    verifyPin();
    const {cwd,environment:env}=plan([]);
    const version=await (versionFact??=new Promise<string|null>(resolve=>{
      execFile(path,["--version"],{cwd,env,timeout:5_000,maxBuffer:4096,killSignal:"SIGKILL"},(error,out)=>{
        resolve(error?null:(/^dws version v?(\d+(?:\.\d+){2,3}(?:-[0-9A-Za-z.-]{1,64})?(?:\+[0-9A-Za-z.-]{1,64})?)(?:\s|$)/.exec(out)?.[1]
          ?? /^Version:[ \t]+v?(\d+(?:\.\d+){2,3}(?:-[0-9A-Za-z.-]{1,64})?(?:\+[0-9A-Za-z.-]{1,64})?)[ \t]*\r?$/m.exec(out)?.[1] ?? null));
      });
    }));
    if(!version)versionFact=undefined;
    return version;
  };
  const host:NativeDwsHost=Object.freeze({
   async diagnose() {
    let version:string|null;
    try {version=await readVersion();verifyPin();} catch {return {path,version:null,canLogin:false,state:"binary_changed" as const};}
    const {cwd,environment:env}=plan([]);
    const canLogin=!!dwsCliContract(version) && await (loginHelp??=new Promise<boolean>(resolve=>{
      execFile(path,["auth","login","--help"],{cwd,env,timeout:5_000,maxBuffer:16_384,killSignal:"SIGKILL"},(error,out)=>{
        if(error)loginHelp=undefined;
        const flags=new Set(Array.from(out.matchAll(/^[ \t]*(?:-\w, )?(--[a-z-]+)(?=\s|$)/gm),m=>m[1]));
        resolve(!error && ["--device","--no-browser","--profile","--format"].every(flag=>flags.has(flag)));
      });
    }));
    try {verifyPin();} catch {return {path,version:null,canLogin:false,state:"binary_changed" as const};}
    return {path,version,canLogin,state:version?"ready" as const:"version_unavailable" as const};
   },
   async listProfiles(signal?:AbortSignal) {
    return discoverNativeDwsProfiles(host.runDiscovery,await readVersion(),signal);
   },
   async login(corpId:string|null,signal:AbortSignal) {
    if((corpId!==null && !part.test(corpId)) || signal.aborted)return denied();
    const {version,canLogin}=await host.diagnose();
    if(!version || !canLogin || signal.aborted)return denied();
    verifyPin();
    const {command,cwd,environment:env}=plan(["auth","login","--device","--no-browser","--format","json",...(corpId===null?[]:["--profile",corpId])]);
    return await new Promise<{challenge:DwsAuthorizationChallenge;completed:Promise<boolean>}>((resolve,reject)=>{
      const child=spawn(path,command.slice(1),{cwd,env,stdio:["ignore","pipe","pipe"]});
      const stop=()=>{child.kill("SIGKILL");};
      let challenge:DwsAuthorizationChallenge|undefined, output="", finish!:(ok:boolean)=>void;
      const completed=new Promise<boolean>(r=>{finish=r;});
      let timer=setTimeout(stop,20_000);
      timer.unref();
      child.stdout.resume();
      child.stderr.setEncoding("utf8");
      child.stderr.on("data",(chunk:string)=>{
        if(challenge)return;
        output+=chunk;
        if(Buffer.byteLength(output)>16_384){stop();return;}
        const end=/^  \(polling every \d+ seconds\)\n/m.exec(output);
        if(!end)return;
        try {challenge=parseDwsAuthorizationOutput(version,output.slice(0,end.index+end[0].length));}
        catch {stop();return;}
        output="";
        clearTimeout(timer);
        timer=setTimeout(stop,Math.min(challenge.expiresInSeconds,900)*1000);
        timer.unref();
        resolve({challenge,completed});
      });
      child.once("error",()=>reject(Error("native_dws_login_unavailable")));
      child.once("close",code=>{
        clearTimeout(timer);signal.removeEventListener("abort",stop);
        finish(code===0 && !signal.aborted);
        if(!challenge)reject(Error("native_dws_login_unavailable"));
      });
      if(signal.aborted)stop();else signal.addEventListener("abort",stop,{once:true});
    });
   },
   async runDiscovery(input:readonly string[],signal?:AbortSignal) {
    const argv=[...input];
    const orgOnly=discoveryAllowed(argv,true) && !discoveryAllowed(argv,false) && dwsCliContract(await readVersion())==="organization";
    if(signal?.aborted || !discoveryAllowed(argv,orgOnly)) return denied();
    verifyPin();
    const {cwd,environment:env}=plan(argv);
    return await new Promise<string>((resolve,reject)=>{
      const child=execFile(path,argv,{env,cwd,timeout:8_000,maxBuffer:262144,killSignal:"SIGKILL",encoding:"utf8"},(error,stdout,stderr)=>{
        signal?.removeEventListener("abort",cancel);
        if (signal?.aborted || error?.killed) reject(Error("native_dws_discovery_timeout"));
        else if(error){
          // Provider output can contain identifiers and paths. Only classify named transport failures.
          let code="native_dws_discovery_unavailable";
          for(const stream of [stdout,stderr])try {
            const body=JSON.parse(stream);
            if(body?.error?.category==="network" || body?.error?.category==="transport"){code="native_dws_discovery_network";break;}
          }catch { /* Not structured CLI output. Never retain raw text. */ }
          reject(Error(code));
        } else resolve(stdout);
      });
      const cancel=()=>{child.kill("SIGKILL");};
      if(signal?.aborted) cancel(); else signal?.addEventListener("abort",cancel,{once:true});
      child.stdin?.end();
    });
  }});
  internals.set(host,{plan,verifyPin,readVersion,sha256});return host;
}

/** Called once by a trusted local-only startup. Changing a binary requires new proofs in a new host. */
export function attachNativeDwsHost(store:PersonalControlStore, host:NativeDwsHost):void {
  const capability=internals.get(host);
  if(!capability || hosts.has(store)) denied();
  hosts.set(store,{...capability!,cli:host});
}

export function ownerNativeDwsHost(store:PersonalControlStore,owner:string):NativeDwsHost|undefined {
  return store.nativeDwsOwner()===owner?hosts.get(store)?.cli:undefined;
}

/** Private cache provenance. The registry selection remains part of the managed proof key.
 * Native credentials may become available for a previously managed identity in the same generation. */
export function nativeDwsTwinFingerprint(store:PersonalControlStore,owner:string,slot:string,generation:number):string {
  if(!store.nativeDwsProfile(owner,slot,generation,true)) return "managed";
  const host=hosts.get(store);
  if(!host) return denied();
  return "native:"+host.sha256;
}

const VALUE=Symbol("host-bound value");
type Template=readonly(string|typeof VALUE)[];
function matches(argv:readonly string[],expected:Template):boolean {
  return argv.length===expected.length && expected.every((item,i)=>item===VALUE
    ? typeof argv[i]==="string" && !argv[i]!.startsWith("-") && !argv[i]!.startsWith("@")
    : argv[i]===item);
}
/** All variable fields here also have to match an independently armed store claim verbatim.
 * `health` has no argv-bound business authority: it may only inspect these fixed public schemas. */
function businessAllowed(r:PluginCommandRequest):boolean {
  const a=r.argv;
  switch(r.purpose) {
    case "twin_probe": case "twin_cleanup_probe":
      return isDwsTwinContractProbe(a);
    case "twin_search":
      return matches(a,["chat","+chat-search","--query",VALUE,"--page-all","--page-limit","10","-f","json"])
        || matches(a,["chat","search","--query",VALUE,"--limit","20","--cursor",VALUE,"-f","json"]);
    case "twin_stream":
      return same(a,["event","consume","user_im_message_receive_at","--flatten"])
        || matches(a,["event","consume","user_im_message_receive_group","--group",VALUE,"--flatten"]);
    case "twin_stop": return matches(a,["event","stop",VALUE]);
    case "twin_self": return !!r.identity && same(a,["contact","user","search","--query",r.identity.subjectId,"--format","json"]);
    case "twin_history":
      return same(a,["schema","--cli-path","chat +chat-messages","--compact"])
        || matches(a,["chat","+chat-messages","--group",VALUE,"--start",VALUE,"--end",VALUE,"--order","asc","--page-all","--page-limit","3","--max-items","300","--format","json"]);
    case "twin_send": return matches(a,["chat","+messages-reply","--group",VALUE,"--message-id",VALUE,"--content",VALUE,"--idempotency-key",VALUE])
      || matches(a,["chat","+messages-reply","--conversation-id",VALUE,"--message-id",VALUE,"--text",VALUE,"--idempotency-key",VALUE]);
    case "twin_card": return matches(a,["chat","+messages-send-card","--group",VALUE,"--content",VALUE,"--flow-status",VALUE,"-f","json"])
        || matches(a,["chat","+messages-update-card","--biz-id",VALUE,"--content",VALUE,"--flow-status",VALUE,"-f","json"]);
    default: return false;
  }
}

/** PluginCommandHost calls this only behind its existing store/contract/argv checks.
 * A native binding NEVER falls back to a managed credential directory, including on refresh failure. */
export async function prepareBoundNativeDwsLaunch(store:PersonalControlStore, request:PluginCommandRequest, slot:string, policy:PluginIsolationPolicy) {
  if(request.pluginId!=="dws" || request.generation===null) return null;
  const generation=request.generation;
  const current=()=>store.nativeDwsProfile(request.userId,slot,generation,request.purpose.startsWith("twin_"));
  const binding=current();if(!binding)return null;
  const principal=request.identity, host=hosts.get(store);
  if(!host || policy!=="unsandboxed" || request.alias!==undefined || request.stdinBase64!==undefined
    || !principal || binding.generation!==generation || principal.organizationId!==binding.corpId || principal.subjectId!==binding.userId || !businessAllowed(request)) return denied();
  const exact=selector(binding.corpId,binding.userId);
  const legacy=dwsCliContract(await host.readVersion())==="organization";
  const schemaProbe=request.purpose==="twin_probe" || request.purpose==="twin_cleanup_probe";
  // Do not broaden the selector for streams, history or writes.
  const orgOnly=legacy && (schemaProbe || request.purpose==="twin_search");
  const profile=orgOnly?binding.corpId:exact;
  const confirm=["twin_stop","twin_send","twin_card"].includes(request.purpose);
  return {
    prepared:host.plan(["--profile",profile,...request.argv,...(confirm?["--yes"]:[])]),
    async verifyCurrent() {
      if(orgOnly && !schemaProbe){
        const signal=AbortSignal.any([request.signal,AbortSignal.timeout(Math.max(0,request.deadline-Date.now()))]);
        const inventory=await host.cli.listProfiles(signal).catch(denied);
        if(signal.aborted || !inventory.verified.some(p=>p.corpId===binding.corpId && p.userId===binding.userId))return denied();
      }
      const again=current();
      if (!again || again.generation!==generation || again.corpId!==binding.corpId || again.userId!==binding.userId) denied();
      host.verifyPin();
    }
  };
}
