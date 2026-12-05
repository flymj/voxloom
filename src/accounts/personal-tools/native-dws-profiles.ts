// The host owns both the executable and its credentials. Nothing supplied by an Agent or HTTP
// caller selects a filesystem location, a profile selector or a discovery command.
import { parseDwsGetSelf } from "../../../plugins/dws/auth/protocol.ts";

export interface NativeDwsProfileFact { corpId: string; userId: string; organizationName?: string; userName?: string }
export interface NativeDwsInventory { verified: readonly NativeDwsProfileFact[]; unverified: readonly Pick<NativeDwsProfileFact,"corpId"|"userId">[] }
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
/** The global current profile marker is irrelevant. Each exact corpId:userId is checked using its own one-shot selector. */
export async function discoverNativeDwsProfiles(run:NativeDwsDiscoveryCommand):Promise<NativeDwsInventory> {
  const signal=AbortSignal.timeout(12_000);
  let list;
  try {
    const raw=await run(["profile","list","--format","json"],signal);
    if(typeof raw!=="string" || Buffer.byteLength(raw)>512*1024)invalid();
    const parsed=JSON.parse(raw);
    if(parsed?.success!==true || !Array.isArray(parsed.profiles) || parsed.profiles.length>256)invalid();
    list=verifiedNativeDwsFacts(parsed.profiles.map((p:Record<string,unknown>)=>({corpId:p.corpId,userId:p.userId,organizationName:p.corpName,userName:p.userName})));
  } catch {return invalid();}
  let index=0;
  const verified:Array<NativeDwsProfileFact|undefined>=new Array(list.length);
  const profiles=list;
  const check=async()=>{
    while(!signal.aborted && index<profiles.length) {
      const at=index++,p=profiles[at]!;
      try {
        const raw=await run(["--profile",p.corpId+":"+p.userId,"contact","user","get-self","--format","json"],signal);
        if(typeof raw!=="string" || Buffer.byteLength(raw)>512*1024)continue;
        const self=parseDwsGetSelf(raw,p);
        if(!self.ok || self.identity.organizationId!==p.corpId || self.identity.subjectId!==p.userId)continue;
        const userName=label(self.identity.displayName,p.corpId,p.userId)??p.userName;
        verified[at]={...p,...(userName?{userName}:{})};
      } catch { /* Only this native profile loses its authority. No fallback. */ }
    }
  };
  await Promise.all(Array.from({length:Math.min(profiles.length,3)},check));
  return {verified:verified.filter((p):p is NativeDwsProfileFact=>!!p),
    unverified:profiles.flatMap(({corpId,userId},i)=>verified[i]?[]:[{corpId,userId}])};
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
