import { z } from "zod";
import { presentProvisions, readProvisionsRoot, withProviderProvision, withoutProviderProvision } from "../config/provisions.ts";
import { mutateProvisionsRoot } from "../config/provision-mutations.ts";
import { readPlatformModelSyncStatus, withPlatformModelLock, acquirePlatformReferenceFence, validatePlatformDefaultBackupSelection } from "../config/platform-model-sync.ts";
import { randomBytes } from "node:crypto";
import { modelFields, providerReferenceSnapshot, providerUsages, replaceProviderAgentModels, type ModelPatch } from "./provider-model-replacements.ts";
import { withDefaultModel } from "../config/provisions.ts";

const reviews = new Map<string, {root:string;providerId:string;digest:string;models:string[];discover?:()=>Promise<unknown>;deleting:boolean;expires:number}>();

const discoverySchema = z.object({
  provider_id: z.string(),
  models: z.array(z.object({ upstream_model: z.string().trim().min(1).max(200) }).passthrough()).max(4096),
});
const syncSchema = z.object({
  revision: z.number().int().nonnegative(),
  models: z.array(z.string().trim().min(1).max(200)).max(128)
    .refine(items => new Set(items).size === items.length, "Duplicate models"),
  syncToken: z.string().optional(),
  replacements: z.array(z.object({fromModelId:z.string(),toModelId:z.string(),agentId:z.string().optional()}).strict()).max(4096).optional(),
}).strict();

/** Discovery never mutates the Runtime catalog or the provision source. */
export async function previewPlatformProviderModels(root: string, providerId: string, discover: () => Promise<unknown>) {
  const before = readProvisionsRoot(root);
  const provider = before.providers.find(p => p.providerId === providerId);
  if (!provider) return { status: 404, body: { code: "not_found" } };
  let result: z.output<typeof discoverySchema>;
  try { result = discoverySchema.parse(await discover()); }
  catch { return { status: 502, body: { code: "provider_discovery_failed", message: "无法读取上游模型列表，请检查地址、凭据及服务是否支持模型列表接口；现有模型未改变。" } }; }
  if (result.provider_id !== providerId) {
    return { status: 502, body: { code: "provider_discovery_empty", message: "上游未返回可识别的模型，现有模型未改变；可手动添加模型。" } };
  }
  if (readProvisionsRoot(root).revision !== before.revision) return { status: 409, body: { code: "revision_conflict" } };
  const models = [...new Set(result.models.map(m => m.upstream_model))];
  const snapshot=providerReferenceSnapshot(root), syncToken=randomBytes(32).toString("hex");
  for (const [key,review] of reviews) if (review.expires < Date.now()) reviews.delete(key);
  reviews.set(syncToken,{root,providerId,digest:snapshot.digest,models,discover,deleting:false,expires:Date.now()+5*60_000});
  const blockers=snapshot.references.filter(ref=>ref.kind!=="agent" && ref.kind!=="session" && snapshot.catalog[ref.modelId]?.provider===providerId).map(ref=>({...ref,upstreamModel:snapshot.catalog[ref.modelId]!.model??snapshot.catalog[ref.modelId]!.upstream_model}));
  return { status: 200, body: { providerId, revision: before.revision, models, missingModels: provider.models.filter(m => !models.includes(m)), syncToken, usages:providerUsages(snapshot,providerId),blockers } };
}

/** Deletion reviews are local snapshots and do not depend on upstream availability. */
export async function previewPlatformProviderDeletion(root: string, providerId: string) {
  const snapshot = providerReferenceSnapshot(root, true);
  const provider = snapshot.provisions.providers.find(p => p.providerId === providerId);
  if (!provider) return { status: 404, body: { code: "not_found" } };
  const syncToken = randomBytes(32).toString("hex");
  for (const [key, review] of reviews) if (review.expires < Date.now()) reviews.delete(key);
  reviews.set(syncToken, { root, providerId, digest: snapshot.digest, models: [], deleting: true, expires: Date.now() + 5*60_000 });
  const blockers = snapshot.references.filter(ref => ref.kind !== "agent" && snapshot.catalog[ref.modelId]?.provider === providerId)
    .map(ref => ({ ...ref, upstreamModel: snapshot.catalog[ref.modelId]!.model ?? snapshot.catalog[ref.modelId]!.upstream_model }));
  return { status: 200, body: { providerId, revision: snapshot.provisions.revision, models: [], missingModels: provider.models, syncToken, usages: providerUsages(snapshot, providerId), blockers } };
}

export async function deletePlatformProvider(root: string, providerId: string, raw: unknown, replaceAgents = replaceProviderAgentModels) {
  const body = syncSchema.omit({models:true}).partial({revision:true}).parse(raw);
  return withPlatformModelLock(root, () => applyPlatformProviderModelsLocked(root, providerId, {
    ...body, revision: body.revision ?? readProvisionsRoot(root).revision, models: [],
  }, replaceAgents, true));
}

export async function syncPlatformProviderModels(root: string, providerId: string, raw: unknown, replaceAgents=replaceProviderAgentModels) {
  return withPlatformModelLock(root,()=>applyPlatformProviderModelsLocked(root,providerId,raw,replaceAgents));
}

async function applyPlatformProviderModelsLocked(root: string, providerId: string, raw: unknown, replaceAgents:typeof replaceProviderAgentModels, deleting = false) {
  const body = syncSchema.parse(raw);
  const failure=(code:string, extra:Record<string,unknown>={})=>({status:409,body:{code,...extra}});
  let replacementsApplied=false;
  let nextDefault: {providerId:string;model:string}|undefined;
  if(body.syncToken!==undefined){
    const review=reviews.get(body.syncToken);
    if(!review || review.root!==root || review.providerId!==providerId || review.deleting!==deleting || review.expires<Date.now()) return failure("provider_sync_stale");
    if(review.discover){
      let discovery:z.output<typeof discoverySchema>;
      try{discovery=discoverySchema.parse(await review.discover());}catch{return {status:502,body:{code:"provider_discovery_failed"}};}
      if(discovery.provider_id!==providerId || JSON.stringify([...new Set(discovery.models.map(m=>m.upstream_model))].sort())!==JSON.stringify([...review.models].sort())) return failure("provider_sync_stale");
    }
    const snapshot=providerReferenceSnapshot(root, deleting);
    if(snapshot.digest!==review.digest || snapshot.provisions.revision!==body.revision) return failure("provider_sync_stale");
    if(body.models.some(model=>!review.models.includes(model))) return failure("provider_sync_invalid_replacement");
    const removed=new Set(Object.keys(snapshot.catalog).filter(id=>snapshot.catalog[id]!.provider===providerId && !body.models.includes(snapshot.catalog[id]!.model??snapshot.catalog[id]!.upstream_model!)));
    const usages=providerUsages(snapshot,providerId).filter(usage=>removed.has(usage.modelId));
    const needed=new Set(usages.map(usage=>usage.modelId)), choices=new Map<string,string>();
    const scoped=new Map<string,Map<string,string>>();
    for(const choice of body.replacements??[]){
      const usage=usages.find(u=>u.modelId===choice.fromModelId);
      if(!needed.has(choice.fromModelId) || choice.agentId!==undefined && !usage?.agents.some(a=>a.agentId===choice.agentId&&a.fields.some(f=>f!=="defaultModel")))return failure("provider_sync_invalid_replacement");
      const selections=choice.agentId===undefined ? choices : scoped.get(choice.agentId)??new Map<string,string>();
      if(selections.has(choice.fromModelId))return failure("provider_sync_invalid_replacement");
      const target=snapshot.catalog[choice.toModelId];
      if(!target || removed.has(choice.toModelId) || !snapshot.provisions.providers.some(p=>p.providerId===target.provider && p.models.includes(target.model??target.upstream_model!))) return failure("provider_sync_invalid_replacement");
      if(choice.agentId===undefined && usage?.globalDefault && !snapshot.provisions.providers.some(p=>p.providerId===target.provider && p.sharedModels.includes(target.model??target.upstream_model!))) return failure("provider_sync_invalid_replacement");
      selections.set(choice.fromModelId,choice.toModelId);
      if(choice.agentId!==undefined)scoped.set(choice.agentId,selections);
    }
    if(usages.some(u=>u.needsDefaultReplacement&&!choices.has(u.modelId)||u.agents.some(a=>a.fields.some(f=>f!=="defaultModel")&&!choices.has(u.modelId)&&!scoped.get(a.agentId)?.has(u.modelId)))) return failure("provider_sync_replacement_required");
    const blockers=snapshot.references.filter(ref=>removed.has(ref.modelId)&&ref.kind!=="agent"&&ref.kind!=="session");
    if(blockers.length) return failure("platform_model_in_use",{references:blockers});
    const changes:ModelPatch[]=[];
    for(const agent of snapshot.agents){
      const patch:ModelPatch["patch"]={};
      for(const field of modelFields){const current=agent[field],selection=current ? scoped.get(agent.agentId)?.get(current)??choices.get(current) : undefined;if(selection && (field!=="modelId"||agent.kind==="local"))patch[field]=selection;}
      const primary=patch.modelId??agent.modelId, backup=patch.backupModelId??agent.backupModelId;
      const resolvedPrimary=primary==="platform:default" ? choices.get(snapshot.defaultId??"")??snapshot.defaultId : primary;
      const main=snapshot.catalog[resolvedPrimary??""], spare=snapshot.catalog[backup??""];
      if(backup && (backup===resolvedPrimary || main && spare && main.provider===spare.provider && (main.model??main.upstream_model)===(spare.model??spare.upstream_model))) return failure("provider_sync_invalid_replacement");
      const currentPrimary=agent.modelId==="platform:default" ? snapshot.defaultId : agent.modelId;
      if(agent.kind==="local" && currentPrimary!==resolvedPrimary && agent.thinkingEffort!==null && agent.thinkingEffort!=="auto")patch.thinkingEffort=null;
      if(Object.keys(patch).length)changes.push({agentId:agent.agentId,revision:agent.revision,patch});
    }
    if(snapshot.defaultId && choices.has(snapshot.defaultId)){const target=snapshot.catalog[choices.get(snapshot.defaultId)!]!;nextDefault={providerId:target.provider,model:target.model??target.upstream_model!};}
    if(nextDefault){
      const release=await acquirePlatformReferenceFence(root);
      try{
        const current=providerReferenceSnapshot(root);
        if(current.digest!==review.digest)return failure("provider_sync_stale");
        try{validatePlatformDefaultBackupSelection(root,{...current.provisions,defaultModel:nextDefault},current.references);}
        catch{return failure("platform_default_backup_collision");}
      }finally{release();}
    }
    try{
      replaceAgents(root,changes);replacementsApplied=changes.length>0;
    }catch{return failure(replacementsApplied?"provider_sync_partial":"provider_sync_invalid_replacement",{reloadRequired:true});}
    reviews.delete(body.syncToken);
  }else if(body.replacements?.length)return failure("provider_sync_invalid_replacement");
  const result = await mutateProvisionsRoot(root, current => {
    if (current.revision !== body.revision) return { status: 409, failure: { code: "revision_conflict" } };
    const provider = current.providers.find(p => p.providerId === providerId);
    if (!provider) return { status: 404, failure: { code: "not_found" } };
    let payload=deleting ? withoutProviderProvision(current, providerId) : withProviderProvision(current, {
      ...provider, models: body.models, sharedModels: provider.sharedModels.filter(m => body.models.includes(m)),
    });
    if(nextDefault)payload=withDefaultModel(payload,nextDefault);
    return { status: 200, payload };
  },undefined,{locked:true}).catch(()=>null);
  if(result===null)return failure("provider_sync_partial",{reloadRequired:true});
  if (!("payload" in result)) return replacementsApplied ? failure("provider_sync_partial",{reloadRequired:true,cause:result.failure}) : { status: result.status, body: result.failure };
  const modelSync=readPlatformModelSyncStatus(root);
  if(body.syncToken!==undefined && modelSync.state!=="applied" && !(deleting && modelSync.state==="unmanaged"))return failure("provider_sync_partial",{reloadRequired:true,modelSync});
  return { status: 200, body: { ...presentProvisions(result.payload), modelSync } };
}
