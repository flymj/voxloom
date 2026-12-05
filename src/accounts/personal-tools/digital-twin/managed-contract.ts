import { dwsSlotForIdentity } from "../dws-connections.ts";
import {TwinStartupTimeout} from "./startup-failure.ts";
import { log } from "../../../observability/logger.ts";
import { PluginCommandHost, type PluginCommandRequest } from "../../../plugins/command-host.ts";
import type { PluginResourceSelection } from "../../../plugins/model.ts";
import { PluginRegistry } from "../../../plugins/registry.ts";
import { TwinSendBusyError, type PersonalControlStore } from "../control-store.ts";
import type { TwinIdentity } from "./model.ts";
import { DWS_CONTRACT_PROBES } from "./contract-probes.ts";

/** Why the fixed public contract could not be established. Coarse causes only; no probe output escapes. */
export type TwinProbeFailure = "twin_probe_cancelled" | "twin_probe_not_connected" | "twin_probe_commands_not_ready" | "twin_probe_claim_busy" | "twin_probe_claim_failed" | "twin_probe_execution_failed" | "twin_probe_timeout" | "twin_probe_authority_invalid" | "twin_probe_version_mismatch" | "twin_probe_schema_mismatch";
export type TwinProbeOutcome = {ok:true} | {ok:false;failure:TwinProbeFailure};

function cacheKey(selection: PluginResourceSelection, user: string, generation: number | null, organization: string | null | undefined, subject: string | undefined): string {
  return JSON.stringify([selection, user, generation, organization, subject]);
}

type ContractIssue = "version" | "commands" | "schema";
const supportedDwsBuilds = [
  ["v1.0.62", "70323e1486e64b1ca823fa2bd9c48b9b07f88519"],
  ["v1.0.67", "63a7c4906c7dee10750011ea309b9eb78abb7eb0"],
] as const;
/** Classify the pinned public contract. Version and schema are separate causes so callers can tell a stale binary from a changed surface. */
function contractIssue(outputs: string[]): ContractIssue | null {
  try {
    const version=/^Version:\s*(v\d+\.\d+\.\d+)\s*$/m.exec(outputs[0]!)?.[1];
    const commit=/^Commit:\s*([0-9a-f]{7,40})\s*$/m.exec(outputs[0]!)?.[1];
    if (!commit || !supportedDwsBuilds.some(([tag, revision]) => version === tag && revision.startsWith(commit))) return "version";
    if (!["event consume", "--flatten", "--group"].every(x => outputs[1]!.includes(x)) || !["event stop", "subscribe_id", "--yes"].every(x => outputs[2]!.includes(x))) return "commands";
    for (const [index,key,rule,required] of [[3,"user_im_message_receive_group","group",["group"]],[4,"user_im_message_receive_at","at",[]]] as const) {
      const data=JSON.parse(outputs[index]!); const fields=data?.schema?.properties;
      if (data?.event_key!==key || data?.rule_type!==rule || JSON.stringify(data?.required_params)!==JSON.stringify(required) || data?.schema?.type!=="object") return "schema";
      for(const [name,format] of [["conversation_id","open_conversation_id"],["message_id","open_message_id"],["sender_open_dingtalk_id","open_dingtalk_id"]] as const)
        if(fields?.[name]?.type!=="string" || fields[name].format!==format) return "schema";
      if(fields?.type?.type!=="string" || fields?.content?.type!=="string") return "schema";
    }
    const search=JSON.parse(outputs[5]!), reply=JSON.parse(outputs[6]!);
    if(search?.cli_path!=="chat +chat-search" || search?.availability!=="available" || search?.effect!=="read"
      || search?.parameters?.query?.type!=="string" || search?.parameters?.["page-all"]?.type!=="boolean" || search?.parameters?.["page-limit"]?.type!=="integer") return "schema";
    if(reply?.cli_path!=="chat +messages-reply" || reply?.availability!=="available" || reply?.effect!=="write" || reply?.confirmation!=="user_required") return "schema";
    if(!["group","message-id","content","idempotency-key"].every(p=>reply?.parameters?.[p]?.type==="string")) return "schema";
    const contact=JSON.parse(outputs[7]!);
    return contact?.cli_path==="contact user search" && contact?.canonical_path==="contact.search_contact_by_key_word" && contact?.availability==="available" && contact?.effect==="read" && contact?.parameters?.query?.type==="string" ? null : "schema";
  } catch { return "schema"; }
}
function accepts(outputs: string[]): boolean { return contractIssue(outputs) === null; }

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
  const verified=new Set<string>();
  const selfCache=new Map<string,string>();
  const host=new PluginCommandHost(store,{verifyTwinContract:(selection,request:PluginCommandRequest)=>verified.has(cacheKey(selection,request.userId,request.generation,request.identity?.organizationId,request.identity?.subjectId))});
  async function probeDetailed(identity:TwinIdentity, signal:AbortSignal, options:{reportBusy?:boolean}={}):Promise<TwinProbeOutcome> {
    let probeIndex:number|null=null;
    const failed=(failure:TwinProbeFailure,diagnostic:Record<string,string|number|boolean|null>={}):TwinProbeOutcome=>{log("warn","digital-twin","contract_probe_failed",{reason:failure,probeIndex,...diagnostic});return {ok:false,failure};};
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
      const currentKey=cacheKey(current.selection,identity.ownerAccountId,identity.generation,identity.organizationId,identity.subjectId);
      if(verified.has(currentKey)) return {ok:true};
      try {claim=options.reportBusy ? store.claimTwinSendProbe(identity.ownerAccountId,identity.generation) : store.claimProvider(identity.ownerAccountId,slot,"health");}
      catch(error) {if(options.reportBusy && error instanceof TwinSendBusyError) claimBusy=error;throw error;}
      const capture=store.claimPluginResources(claim); if(!capture?.commandsReady) return failed("twin_probe_commands_not_ready");
      new PluginRegistry(store.plugins()).resolveDependencies(capture.selection);
      const key=cacheKey(capture.selection,identity.ownerAccountId,identity.generation,identity.organizationId,identity.subjectId);
      if(verified.has(key)) return {ok:true};
      const outputs:string[]=[];
      for(const [index,argv] of DWS_CONTRACT_PROBES.entries()) {
        probeIndex=index;
        // Local CLI startup and credential preparation share this read-only probe budget.
        const startedAt=Date.now(), deadline=startedAt+15_000;
        const launch=await host.prepare({userId:identity.ownerAccountId,pluginId:"dws",generation:identity.generation,claim,selection:capture.selection,config:{...capture.config},identity:account.identity,purpose:"health",signal,deadline,argv});
        const preparedAt=Date.now();
        const result=await host.runPrepared(launch,()=>store.armHealth(claim!,identity.generation),undefined,128*1024);
        if(result.cleanup==="confirmed"&&result.authority==="valid"&&result.processStatus==="timeout")return failed("twin_probe_timeout",{cleanup:result.cleanup,processStatus:result.processStatus,returncode:result.returncode,authority:result.authority,prepareMs:preparedAt-startedAt,elapsedMs:Date.now()-startedAt});
        if(result.cleanup!=="confirmed" || result.processStatus!=="completed" || result.returncode!==0 || result.truncated) return failed("twin_probe_execution_failed",{cleanup:result.cleanup,processStatus:result.processStatus,returncode:result.returncode,truncated:result.truncated,authority:result.authority,prepareMs:preparedAt-startedAt,elapsedMs:Date.now()-startedAt});
        if(result.authority!=="valid") return failed("twin_probe_authority_invalid");
        outputs.push(result.stdout);
      }
      const issue=contractIssue(outputs);
      if(issue==="version") return failed("twin_probe_version_mismatch");
      if(issue==="commands") return failed("twin_probe_commands_not_ready");
      if(issue==="schema") return failed("twin_probe_schema_mismatch");
      verified.add(key); return {ok:true};
    } catch (error) {
      if(error===claimBusy && claimBusy) throw claimBusy;
      if(error instanceof TwinSendBusyError) return failed("twin_probe_claim_busy");
      return failed("twin_probe_claim_failed");
    }
    finally {if(claim) try {store.releaseClaim(claim);} catch {throw Error("cleanup_pending");}}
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
      claim=store.claimTwinSelf(identity.ownerAccountId,identity.generation);
      const capture=store.claimPluginResources(claim); if(!capture?.commandsReady) return null;
      new PluginRegistry(store.plugins()).resolveDependencies(capture.selection);
      const key=cacheKey(capture.selection,identity.ownerAccountId,identity.generation,identity.organizationId,identity.subjectId);
      const cached=selfCache.get(key); if(cached) return cached;
      const argv=["contact","user","search","--query",identity.subjectId,"--format","json"];
      const launch=await host.prepare({userId:identity.ownerAccountId,pluginId:"dws",generation:identity.generation,claim,selection:capture.selection,config:{...capture.config},identity:account.identity,purpose:"twin_self",signal,deadline:Date.now()+10_000,argv});
      const result=await host.runPrepared(launch,()=>store.armTwinSearch(claim!,identity.generation),undefined,1_048_576);
      if(result.cleanup==="confirmed"&&result.authority==="valid"&&result.processStatus==="timeout")throw new TwinStartupTimeout();
      if(result.cleanup!=="confirmed" || result.authority!=="valid" || result.truncated || result.processStatus!=="completed" || result.returncode!==0){log("warn","digital-twin","self_probe_failed",{cleanup:result.cleanup,authority:result.authority,processStatus:result.processStatus,returncode:result.returncode,truncated:result.truncated});return null;}
      const openId=parseSelfOpenId(result.stdout,identity.subjectId);
      if(openId) selfCache.set(key,openId);
      return openId;
    } catch(error) {if(error instanceof TwinStartupTimeout)throw error;log("warn","digital-twin","self_probe_failed",{reason:"self_claim_or_prepare_unavailable"});return null;}
    finally {if(claim) try {store.releaseClaim(claim);} catch {throw Error("cleanup_pending");}}
  }
  function selfMatchesSelection(identity:TwinIdentity,selection:PluginResourceSelection,openId:string):boolean {
    return selfCache.get(cacheKey(selection,identity.ownerAccountId,identity.generation,identity.organizationId,identity.subjectId))===openId;
  }
  async function recoverOwner(userId:string,signal:AbortSignal,slot="dws"):Promise<{state:"recovered"|"cleanup_pending"}> {
    try {
      const restored=store.restoreTwinCleanup(userId,slot);
      if(signal.aborted) return {state:"cleanup_pending"};
      if(restored.claims.length) {
        const first=restored.claims[0]!,capture=store.claimPluginResources(first.claim);if(!capture?.commandsReady)return {state:"cleanup_pending"};
        const outputs:string[]=[];
        for(const argv of DWS_CONTRACT_PROBES) {
          const launch=await host.prepare({userId,pluginId:"dws",generation:restored.generation,claim:first.claim,selection:capture.selection,config:{...capture.config},identity:restored.identity,purpose:"twin_cleanup_probe",signal,deadline:Date.now()+5000,argv});
          const result=await host.runPrepared(launch,()=>store.armTwinCleanupProbe(first.claim,restored.generation,restored.identity,argv),undefined,128*1024);
          if(result.cleanup!=="confirmed" || result.authority!=="valid" || result.processStatus!=="completed" || result.returncode!==0 || result.truncated)return {state:"cleanup_pending"};
          outputs.push(result.stdout);
        }
        if(!accepts(outputs))return {state:"cleanup_pending"};
        const key=cacheKey(capture.selection,userId,restored.generation,restored.identity.organizationId,restored.identity.subjectId);
        verified.add(key);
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
  return {host,probe,probeDetailed,resolveSelf,selfMatchesSelection,recoverOwner};
}
