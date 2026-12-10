// The host owns both the executable and its credentials. Nothing supplied by an Agent or HTTP
// caller selects a filesystem location, a profile selector or a discovery command.

export interface NativeDwsProfileFact { corpId: string; userId: string; organizationName?: string; userName?: string }
export type { DwsDirectoryIssue as NativeDwsUnavailableReason } from "./native-dws-directory-issues.ts";
import type { DwsDirectoryIssue as NativeDwsUnavailableReason } from "./native-dws-directory-issues.ts";
import { dwsCliContract } from "./dws-cli-contract.ts";
export interface NativeDwsUnavailableProfile extends Pick<NativeDwsProfileFact,"corpId"|"userId"|"organizationName"> { reason?:NativeDwsUnavailableReason }
export interface NativeDwsInventory { verified: readonly NativeDwsProfileFact[]; unverified: readonly NativeDwsUnavailableProfile[] }
export interface NativeDwsProfileHost { readonly ownerAccountId: string; listProfiles(): Promise<NativeDwsInventory | readonly NativeDwsProfileFact[]> }
export type NativeDwsDiscoveryCommand = (argv:readonly string[], signal?:AbortSignal) => Promise<string>;
const part = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/;
function invalid():never { throw new Error("twin_native_dws_profiles_unavailable"); }
function label(value:unknown,corpId:string,userId:string):string|undefined {
  if(typeof value!=="string" || !value.isWellFormed())return undefined;
  const result=value.replace(/[\u0000-\u001f\u007f-\u009f\p{Cf}]/gu,"").trim();
  return result && result!==corpId && result!==userId && result.length<=256 ? result : undefined;
}
export function verifiedNativeDwsFacts(input:readonly NativeDwsProfileFact[]):NativeDwsProfileFact[] {
  if(!Array.isArray(input) || input.length>256)invalid();
  const seen=new Set<string>();
  return input.map(row=>{
    if(!row || typeof row.corpId!=="string" || typeof row.userId!=="string" || !part.test(row.corpId) || !part.test(row.userId))invalid();
    const {corpId,userId}=row, key=corpId+":"+userId;
    if(seen.has(key))invalid();seen.add(key);
    const organizationName=label(row.organizationName,corpId,userId),userName=label(row.userName,corpId,userId);
    return {corpId,userId,...(organizationName?{organizationName}:{}),...(userName?{userName}:{})};
  });
}
function object(value:unknown):value is Record<string,unknown> {return typeof value==="object" && value!==null && !Array.isArray(value);}
function output(raw:string):Record<string,unknown> {
  if(typeof raw!=="string" || Buffer.byteLength(raw)>512*1024)invalid();
  const parsed:unknown=JSON.parse(raw);
  if(!object(parsed))invalid();
  return parsed;
}
// DWS emits RFC3339 / RFC3339Nano. A missing/invalid timestamp is never proof of validity.
function expiry(value:unknown):number|null {
  if(typeof value!=="string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value))return null;
  const t=Date.parse(value);return Number.isFinite(t)?t:null;
}
function future(value:unknown,now:number):boolean {const end=expiry(value);return end!==null && end>now;}
function errorKind(e:unknown,signal:AbortSignal):NativeDwsUnavailableReason {
  if(signal.aborted || e instanceof Error && e.message==="native_dws_discovery_timeout")return "timeout";
  if(e instanceof Error && e.message==="native_dws_discovery_network")return "network";
  return "unknown";
}
function statusReason(status:Record<string,unknown>,p:NativeDwsProfileFact,now:number): NativeDwsUnavailableReason|null {
  if(status.success!==true || typeof status.authenticated!=="boolean"){
    const issue=status.error;
    return object(issue) && (issue.category==="network" || issue.category==="transport") ? "network" : "unexpected_response";
  }
  if(!status.authenticated)return "session_expired";
  if(typeof status.corp_id!=="string" || typeof status.user_id!=="string")return "unexpected_response";
  if(status.corp_id!==p.corpId || status.user_id!==p.userId)return "identity_mismatch";
  const access=status.token_valid,refresh=status.refresh_token_valid;
  if(access!==undefined && typeof access!=="boolean" || refresh!==undefined && typeof refresh!=="boolean")return "unexpected_response";
  // An affirmative local authentication response must name the exact selector. Explicit
  // time or token-validity evidence may narrow that response, never widen it.
  const live=(flag:unknown,end:unknown)=>flag!==false && (end===undefined ? flag===true : future(end,now));
  if(live(access,status.expires_at) || live(refresh,status.refresh_expires_at))return null;
  if(access===undefined && refresh===undefined && status.expires_at===undefined && status.refresh_expires_at===undefined)return null;
  return "session_expired";
}
/** Profile list reads the local token slots. It does not make a contact/directory request.
 * DWS can refresh only the selected session during the optional auth-status call.
 * Neither result attests permission to search, listen or write; the operation itself still checks its grant and exact selector. */
export async function discoverNativeDwsProfiles(run:NativeDwsDiscoveryCommand,version?:string|null,abort?:AbortSignal):Promise<NativeDwsInventory> {
  const timeout=AbortSignal.timeout(12_000);
  const signal=abort?AbortSignal.any([timeout,abort]):timeout;
  let rows:Record<string,unknown>[],profiles:NativeDwsProfileFact[];
  try {
    const doc=output(await run(["profile","list","--format","json"],signal));
    if(doc.success!==true || !Array.isArray(doc.profiles) || doc.profiles.length>256 || !doc.profiles.every(object))invalid();
    rows=doc.profiles;
    profiles=verifiedNativeDwsFacts(rows.map(p=>({corpId:p.corpId as string,userId:p.userId as string,
      organizationName:p.corpName as string,userName:p.userName as string})));
  }catch{return invalid();}
  const reasons:Array<NativeDwsUnavailableReason|null>=profiles.map(()=>"timeout");
  const now=Date.now(),pending:number[]=[];
  const orgOnly=dwsCliContract(version)==="organization";
  const counts=new Map<string,number>();
  for(const {corpId} of profiles)counts.set(corpId,(counts.get(corpId)??0)+1);
  for(const [i,p] of profiles.entries()){
    const row=rows[i]!,selector=p.corpId+":"+p.userId;
    // An organization-only selector cannot attest a user if multiple accounts share it.
    if(orgOnly && counts.get(p.corpId)!==1){reasons[i]="identity_mismatch";continue;}
    if(row.profile!==undefined && row.profile!==selector && !(orgOnly && row.profile===p.corpId)){reasons[i]="identity_mismatch";continue;}
    if(row.status==="revoked"){reasons[i]="session_expired";continue;}
    // No remote round trip for a canonical, active locally signed-in row. An expired
    // access token still permits using the exact profile when its refresh token is usable.
    if(!orgOnly && row.profile===selector) {
      const access=expiry(row.expiresAt),refresh=future(row.refreshExpAt,now);
      const active=row.status==="active" && ((access!==null && access>now) || refresh);
      // 0.58 reports expired for an expired access token even when this exact
      // row still has a usable refresh token. A contradictory or absent date
      // needs the selector-bound status check below.
      const renewable=row.status==="expired" && access!==null && access<=now && refresh;
      if(active || renewable){reasons[i]=null;continue;}
    }
    pending.push(i);
  }
  let next=0;
  const check=async()=>{
    while(!signal.aborted && next<pending.length) {
      const i=pending[next++]!,p=profiles[i]!;
      let raw;
      try {raw=await run(["auth","status","--profile",orgOnly?p.corpId:p.corpId+":"+p.userId,"--format","json"],signal);}
      catch(error){reasons[i]=errorKind(error,signal);continue;}
      try {reasons[i]=statusReason(output(raw),p,Date.now());}catch{reasons[i]="unexpected_response";}
    }
  };
  await Promise.all(Array.from({length:Math.min(pending.length,3)},check));
  return {verified:profiles.filter((_,i)=>reasons[i]===null),
    unverified:profiles.flatMap(({corpId,userId,organizationName},i)=>reasons[i]===null?[]:[{corpId,userId,...(organizationName?{organizationName}:{}),reason:reasons[i]!}])};
}
export const NATIVE_DWS_SCHEMA=`CREATE TABLE IF NOT EXISTS personal_native_dws_profiles(
  user_id TEXT NOT NULL, provider TEXT NOT NULL UNIQUE, corp_id TEXT NOT NULL, subject_id TEXT NOT NULL,
  was_present INTEGER NOT NULL CHECK(was_present IN (0,1)),
  PRIMARY KEY(user_id,corp_id,subject_id), FOREIGN KEY(user_id,provider) REFERENCES personal_accounts(user_id,provider)
) STRICT;
CREATE TABLE IF NOT EXISTS personal_native_dws_twin_routes(
  user_id TEXT NOT NULL, provider TEXT NOT NULL, generation INTEGER NOT NULL,
  corp_id TEXT NOT NULL,subject_id TEXT NOT NULL,available INTEGER NOT NULL CHECK(available IN (0,1)),
  PRIMARY KEY(user_id,provider,generation), FOREIGN KEY(user_id,provider) REFERENCES personal_accounts(user_id,provider)
) STRICT`;
