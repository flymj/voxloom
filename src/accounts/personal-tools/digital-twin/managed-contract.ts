import {detectTwinReplyDialect, type TwinReplyDialect} from "./reply-dialect.ts";
import { nativeDwsTwinFingerprint } from "../native-dws-host.ts";
import { dwsSlotForIdentity } from "../dws-connections.ts";
import {TwinStartupTimeout} from "./startup-failure.ts";
import { log } from "../../../observability/logger.ts";
import { PluginCommandHost, type PluginCommandRequest } from "../../../plugins/command-host.ts";
import type { PluginResourceSelection } from "../../../plugins/model.ts";
import { PluginRegistry } from "../../../plugins/registry.ts";
import { TwinSendBusyError, type PersonalControlStore } from "../control-store.ts";
import type { TwinIdentity } from "./model.ts";
import { DWS_CONTRACT_PROBES, DWS_GROUP_SEARCH_PROBE, DWS_GROUP_PAGE_PROBE } from "./contract-probes.ts";

/** Why the fixed public contract could not be established. Coarse causes only; no probe output escapes. */
export type TwinProbeFailure = "twin_probe_cancelled" | "twin_probe_not_connected" | "twin_probe_commands_not_ready" | "twin_probe_claim_busy" | "twin_probe_claim_failed" | "twin_probe_execution_failed" | "twin_probe_timeout" | "twin_probe_authority_invalid" | "twin_probe_schema_mismatch";
export type TwinProbeOutcome = {ok:true} | {ok:false;failure:TwinProbeFailure};


export type GroupSearchCommand = "+chat-search" | "search";
class TwinDwsGrantUnavailable extends Error { constructor(){ super("twin_contract_unavailable"); } }
function acceptsGroupSearch(output: string, command:GroupSearchCommand="+chat-search"): boolean {
  try {
    const search = JSON.parse(output);
    if(search?.availability!=="available" || search.effect!=="read" || search.parameters?.query?.type!=="string") return false;
    if(command==="search") return search.cli_path==="chat search" && search.canonical_path==="chat.search_groups"
      && search.confirmation==="not_required" && search.parameters?.limit?.type==="integer" && search.parameters?.cursor?.type==="string";
    return search.cli_path === "chat +chat-search"
      && (search.canonical_path === undefined || search.canonical_path === "chat.shortcut_chat_search")
      && (search.confirmation === undefined || search.confirmation === "not_required")
      && search.parameters?.["page-all"]?.type === "boolean"
      && search.parameters?.["page-limit"]?.type === "integer";
  } catch { return false; }
}

type CheckedContract = { dialect:TwinReplyDialect } | { failure:"twin_probe_commands_not_ready"|"twin_probe_schema_mismatch" };
/** Read the advertised operations of the pinned executable. Only this complete proof can
 * authorize a listener, write or targeted stop. Search-only proofs never enter this cache. */
function checkFullContract(outputs: readonly string[]): CheckedContract {
  const invalid={failure:"twin_probe_schema_mismatch"} as const;
  if(outputs.length!==DWS_CONTRACT_PROBES.length)return invalid;
  const [consume,stop,group,at,search,reply,self]=outputs;
  try {
    if (!["event consume", "--flatten", "--group"].every(x => consume!.includes(x)) || !["event stop", "subscribe_id", "--yes"].every(x => stop!.includes(x))) return {failure:"twin_probe_commands_not_ready"};
    for (const [output,key,rule,required] of [[group,"user_im_message_receive_group","group",["group"]],[at,"user_im_message_receive_at","at",[]]] as const) {
      const data=JSON.parse(output!); const fields=data?.schema?.properties;
      if (data?.event_key!==key || data?.rule_type!==rule || JSON.stringify(data?.required_params)!==JSON.stringify(required) || data?.schema?.type!=="object") return invalid;
      for(const [name,format] of [["conversation_id","open_conversation_id"],["message_id","open_message_id"],["sender_open_dingtalk_id","open_dingtalk_id"]] as const)
        if(fields?.[name]?.type!=="string" || fields[name].format!==format) return invalid;
      if(fields?.type?.type!=="string" || fields?.content?.type!=="string") return invalid;
    }
    if(!acceptsGroupSearch(search!))return invalid;
    const dialect=detectTwinReplyDialect(reply!);if(!dialect)return invalid;
    const contact=JSON.parse(self!);
    return contact?.cli_path==="contact user search" && contact?.canonical_path==="contact.search_contact_by_key_word" && contact?.availability==="available" && contact?.effect==="read" && contact?.parameters?.query?.type==="string" ? {dialect} : invalid;
  } catch {return invalid;}
}

/** Managed DWS resolver: only exact subject rows and one distinct open ID. */
export function parseSelfOpenId(stdout:string,subject:string):string|null {
  try {
    if(Buffer.byteLength(stdout)>1_048_576 || !subject) return null;
    const data=JSON.parse(stdout); if(!Array.isArray(data?.result) || data.result.length>5000) return null;
    const ids=new Set<string>();
    for(const row of data.result) {
      if(!row || typeof row!=="object" || Array.isArray(row)) return null;
      const users=[row.userId,row.userID].filter((v):v is string=>typeof v==="string" && v.length>0);
      if(!users.includes(subject)) continue;
      if(users.some(v=>v!==subject)) return null;
      for(const id of [row.openDingTalkId,row.openDingtalkId]) if(typeof id==="string" && id.trim() && id.length<=512) ids.add(id.trim());
    }
    return ids.size===1 ? [...ids][0]! : null;
  } catch {return null;}
}

/** Trusted assembly. Only fixed public probes use health authority; business operations use their own claims. */
export function createManagedDwsContractHost(store: PersonalControlStore) {
  const verified=new Map<string,TwinReplyDialect>(), verifiedGroupSearch=new Map<string,GroupSearchCommand>();
  const selfCache=new Map<string,string>();
  const cacheKey=(selection:PluginResourceSelection,user:string,generation:number,org:string|null|undefined,subject:string|undefined,slot:string)=>
    JSON.stringify([selection,user,slot,generation,org,subject,nativeDwsTwinFingerprint(store,user,slot,generation)]);
  const identityKey=(selection:PluginResourceSelection,i:TwinIdentity)=>{
    const slot=dwsSlotForIdentity(store,i),grant=store.installations().get(i.ownerAccountId,"dws");
    if(!grant.installed && (grant.revision!==0 || grant.grantGeneration!==0 || !store.nativeDwsProfile(i.ownerAccountId,slot,i.generation,true))) throw new TwinDwsGrantUnavailable();
    return cacheKey(selection,i.ownerAccountId,i.generation,i.organizationId,i.subjectId,slot);
  };
  const host=new PluginCommandHost(store,{verifyTwinContract:(selection,request:PluginCommandRequest)=>{
    if(request.generation===null)return false;
    const key=cacheKey(selection,request.userId,request.generation,request.identity?.organizationId,request.identity?.subjectId,store.providerOfClaim(request.claim));
    // The store independently checks the complete argv and current twin configuration against the claim.
    // Self/contact and card writes use separate claims, even though their store launch validator is shared.
    if (request.purpose==="twin_search") return request.argv[0]==="chat" &&
      ((verified.has(key) && request.argv[1]==="+chat-search") || (verifiedGroupSearch.has(key) && verifiedGroupSearch.get(key)===request.argv[1]));
    if(request.purpose==="twin_send"){
      const dialect=verified.get(key);
      return dialect!==undefined && request.argv[2]===(dialect==="classic58"?"--conversation-id":"--group");
    }
    return verified.has(key);
  }});
  async function probeDetailed(identity:TwinIdentity, signal:AbortSignal, options:{reportBusy?:boolean;scope?:"groupSearch"}={}):Promise<TwinProbeOutcome> {
    const searchOnly = options.scope==="groupSearch";
    const alreadyVerified = (key:string) => verified.has(key) || (searchOnly && verifiedGroupSearch.has(key));
    let probeIndex:number|null=null;
    const failed=(failure:TwinProbeFailure,diagnostic:Record<string,string|number|boolean|null>={}):TwinProbeOutcome=>{log("warn","digital-twin","contract_probe_failed",{reason:failure,scope:searchOnly?"groupSearch":"full",probeIndex,...diagnostic});return {ok:false,failure};};
    if(signal.aborted) return failed("twin_probe_cancelled");
    let claim: ReturnType<PersonalControlStore["claimProvider"]> | undefined;
    let claimBusy:TwinSendBusyError|undefined;
    try {
      let slot:string, account:ReturnType<PersonalControlStore["currentBinding"]>;
      try {slot=dwsSlotForIdentity(store,identity);account=store.currentBinding(identity.ownerAccountId,slot,identity.generation);}
      catch {return failed("twin_probe_not_connected");}
      if(!account.identity || account.identity.organizationId!==identity.organizationId || account.identity.subjectId!==identity.subjectId) return failed("twin_probe_not_connected");
      const registry=new PluginRegistry(store.plugins()),current=registry.capture("dws");
      if(!current?.commandsReady) return failed("twin_probe_commands_not_ready");
      registry.resolveDependencies(current.selection);
      const currentKey=identityKey(current.selection,identity);
      if(alreadyVerified(currentKey)) return {ok:true};
      try {claim=options.reportBusy ? store.claimTwinSendProbe(identity.ownerAccountId,identity.generation) : store.claimTwinProbe(identity.ownerAccountId,slot,identity.generation);}
      catch(error) {if(options.reportBusy && error instanceof TwinSendBusyError) claimBusy=error;throw error;}
      const capture=store.claimPluginResources(claim); if(!capture?.commandsReady) return failed("twin_probe_commands_not_ready");
      new PluginRegistry(store.plugins()).resolveDependencies(capture.selection);
      const key=identityKey(capture.selection,identity);
      if(alreadyVerified(key)) return {ok:true};
      const outputs:string[]=[];
      for(const [index,argv] of (searchOnly ? [DWS_GROUP_SEARCH_PROBE, DWS_GROUP_PAGE_PROBE] : DWS_CONTRACT_PROBES).entries()) {
        probeIndex=index;
        if(identityKey(capture.selection,identity)!==key) return failed("twin_probe_authority_invalid");
        // Local CLI startup and credential preparation share this read-only probe budget.
        const startedAt=Date.now(), deadline=startedAt+15_000;
        const launch=await host.prepare({userId:identity.ownerAccountId,pluginId:"dws",generation:identity.generation,claim,selection:capture.selection,config:{...capture.config},identity:account.identity,purpose:"twin_probe",signal,deadline,argv});
        const preparedAt=Date.now();
        const result=await host.runPrepared(launch,()=>store.armHealth(claim!,identity.generation),undefined,128*1024);
        if(identityKey(capture.selection,identity)!==key) return failed("twin_probe_authority_invalid");
        // Earlier builds publish the atomic operation only. Try its own schema after a cleanly
        // rejected shortcut lookup. A timeout or invalid authority is never a fallback signal.
        if(searchOnly && index===0 && result.cleanup==="confirmed" && result.authority==="valid" && !result.truncated
          && result.returncode!==null && result.returncode!==0 && ["failed","completed"].includes(result.processStatus)) continue;
        if(result.cleanup==="confirmed"&&result.authority==="valid"&&result.processStatus==="timeout")return failed("twin_probe_timeout",{cleanup:result.cleanup,processStatus:result.processStatus,returncode:result.returncode,authority:result.authority,prepareMs:preparedAt-startedAt,elapsedMs:Date.now()-startedAt});
        if(result.cleanup!=="confirmed" || result.processStatus!=="completed" || result.returncode!==0 || result.truncated) return failed("twin_probe_execution_failed",{cleanup:result.cleanup,processStatus:result.processStatus,returncode:result.returncode,truncated:result.truncated,authority:result.authority,prepareMs:preparedAt-startedAt,elapsedMs:Date.now()-startedAt});
        if(result.authority!=="valid") return failed("twin_probe_authority_invalid");
        if(searchOnly){
          const command=index===0?"+chat-search":"search";
          if(!acceptsGroupSearch(result.stdout,command)) return failed("twin_probe_schema_mismatch");
          verifiedGroupSearch.set(key,command);
          return {ok:true};
        }
        outputs.push(result.stdout);
      }
      const checked=checkFullContract(outputs);
      if("failure" in checked)return failed(checked.failure);
      verified.set(key,checked.dialect); return {ok:true};
    } catch (error) {
      if(error instanceof TwinDwsGrantUnavailable)return failed("twin_probe_commands_not_ready");
      if(error===claimBusy && claimBusy) throw claimBusy;
      if(error instanceof TwinSendBusyError) return failed("twin_probe_claim_busy");
      return failed("twin_probe_claim_failed");
    }
    finally {if(claim) try {store.releaseClaim(claim);} catch {throw Error("cleanup_pending");}}
  }
  function captureGroupSearch(identity:TwinIdentity) {
    const current=new PluginRegistry(store.plugins()).capture("dws");
    if(current?.commandsReady) {
      const key=identityKey(current.selection,identity);
      const command=verifiedGroupSearch.get(key) ?? (verified.has(key)?"+chat-search":undefined);
      if(command)return {command,assertCurrent:()=>{
        const selected=new PluginRegistry(store.plugins()).capture("dws");
        if(!selected?.commandsReady || identityKey(selected.selection,identity)!==key)throw Error("twin_contract_unavailable");
      }};
    }
    throw Error("twin_contract_unavailable");
  }
  function replyDialect(identity:TwinIdentity,selection?:PluginResourceSelection):TwinReplyDialect|null {
    try {
      const captured=selection ?? new PluginRegistry(store.plugins()).capture("dws")?.selection;
      return captured ? verified.get(identityKey(captured,identity)) ?? null : null;
    } catch {return null;}
  }
  async function probe(identity:TwinIdentity, signal:AbortSignal, options:{reportBusy?:boolean}={}):Promise<boolean> {
    return (await probeDetailed(identity,signal,options)).ok;
  }
  async function resolveSelf(identity:TwinIdentity,signal:AbortSignal,onUnavailable?:(reason:TwinProbeFailure)=>void):Promise<string|null> {
    const outcome=await probeDetailed(identity,signal);if(!outcome.ok){onUnavailable?.(outcome.failure);if(outcome.failure==="twin_probe_timeout")throw new TwinStartupTimeout();return null;}
    let claim:ReturnType<PersonalControlStore["claimProvider"]>|undefined;
    try {
      const slot=dwsSlotForIdentity(store,identity);
      const account=store.currentBinding(identity.ownerAccountId,slot,identity.generation);
      if(!account.identity || account.identity.organizationId!==identity.organizationId || account.identity.subjectId!==identity.subjectId) return null;
      // Check the selection-scoped self cache before acquiring an exclusive DWS operation claim so
      // steady-state catch-up ticks never contend with concurrent card updates or sends.
      const currentCapture = new PluginRegistry(store.plugins()).capture("dws");
      if (currentCapture?.commandsReady) {
        const cachedFast = selfCache.get(identityKey(currentCapture.selection, identity));
        if (cachedFast) return cachedFast;
      }
      claim=store.claimTwinSelf(identity.ownerAccountId,identity.generation);
      const capture=store.claimPluginResources(claim); if(!capture?.commandsReady) return null;
      new PluginRegistry(store.plugins()).resolveDependencies(capture.selection);
      const key=identityKey(capture.selection,identity);
      const cached=selfCache.get(key); if(cached) return cached;
      const argv=["contact","user","search","--query",identity.subjectId,"--format","json"];
      const launch=await host.prepare({userId:identity.ownerAccountId,pluginId:"dws",generation:identity.generation,claim,selection:capture.selection,config:{...capture.config},identity:account.identity,purpose:"twin_self",signal,deadline:Date.now()+10_000,argv});
      const result=await host.runPrepared(launch,()=>store.armTwinSearch(claim!,identity.generation),undefined,1_048_576);
      if(result.cleanup==="confirmed"&&result.authority==="valid"&&result.processStatus==="timeout")throw new TwinStartupTimeout();
      if(result.cleanup!=="confirmed" || result.authority!=="valid" || result.truncated || result.processStatus!=="completed" || result.returncode!==0){log("warn","digital-twin","self_probe_failed",{cleanup:result.cleanup,authority:result.authority,processStatus:result.processStatus,returncode:result.returncode,truncated:result.truncated});return null;}
      const openId=parseSelfOpenId(result.stdout,identity.subjectId);
      if(identityKey(capture.selection,identity)!==key)return null;
      if(openId) selfCache.set(key,openId);
      return openId;
    } catch(error) {if(error instanceof TwinStartupTimeout)throw error;log("warn","digital-twin","self_probe_failed",{reason:"self_claim_or_prepare_unavailable"});return null;}
    finally {if(claim) try {store.releaseClaim(claim);} catch {throw Error("cleanup_pending");}}
  }
  function selfMatchesSelection(identity:TwinIdentity,selection:PluginResourceSelection,openId:string):boolean {
    try{return selfCache.get(identityKey(selection,identity))===openId;}catch{return false;}
  }
  async function recoverOwner(userId:string,signal:AbortSignal,slot="dws"):Promise<{state:"recovered"|"cleanup_pending"}> {
    try {
      const restored=store.restoreTwinCleanup(userId,slot);
      if(signal.aborted) return {state:"cleanup_pending"};
      if(restored.claims.length) {
        const first=restored.claims[0]!,capture=store.claimPluginResources(first.claim);if(!capture?.commandsReady)return {state:"cleanup_pending"};
        const outputs:string[]=[];
        const source=()=>cacheKey(capture.selection,userId,restored.generation,restored.identity.organizationId,restored.identity.subjectId,slot);
        const key=source();
        for(const argv of DWS_CONTRACT_PROBES) {
          if(source()!==key)return {state:"cleanup_pending"};
          const launch=await host.prepare({userId,pluginId:"dws",generation:restored.generation,claim:first.claim,selection:capture.selection,config:{...capture.config},identity:restored.identity,purpose:"twin_cleanup_probe",signal,deadline:Date.now()+5000,argv});
          const result=await host.runPrepared(launch,()=>store.armTwinCleanupProbe(first.claim,restored.generation,restored.identity,argv),undefined,128*1024);
          if(source()!==key || result.cleanup!=="confirmed" || result.authority!=="valid" || result.processStatus!=="completed" || result.returncode!==0 || result.truncated)return {state:"cleanup_pending"};
          outputs.push(result.stdout);
        }
        const checked=checkFullContract(outputs);if("failure" in checked)return {state:"cleanup_pending"};
        verified.set(key,checked.dialect);
        for(const item of restored.claims) {
          const captured=store.claimPluginResources(item.claim);
          if(!captured || JSON.stringify(captured.selection)!==JSON.stringify(capture.selection))return {state:"cleanup_pending"};
          const launch=await host.prepare({userId,pluginId:"dws",generation:restored.generation,claim:item.claim,selection:captured.selection,config:{...captured.config},identity:restored.identity,purpose:"twin_stop",signal,deadline:Date.now()+5000,argv:["event","stop",item.subscriptionId]});
          const result=await host.runPrepared(launch,()=>store.armTwinStop(item.claim,restored.generation));
          if(result.cleanup!=="confirmed")return {state:"cleanup_pending"};
        }
      }
      store.releaseTwinStream(restored.pair);return {state:"recovered"};
    } catch {return {state:"cleanup_pending"};}
  }
  return {host,probe,probeDetailed,replyDialect,captureGroupSearch,resolveSelf,selfMatchesSelection,recoverOwner};
}
