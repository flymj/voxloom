import type { PluginAccountHost } from '../../plugins/account-host.ts';
import type { PluginId, PluginResourceSelection } from '../../plugins/model.ts';
import type { PluginVersion } from '../../plugins/registry-store.ts';
import { PluginRegistry } from '../../plugins/registry.ts';
import type { PersonalControlStore } from './control-store.ts';
import { fail, provider } from './control-validation.ts';
import type { UserPluginInstallation } from './model.ts';
import { pluginCatalogSchema, pluginCatalogItemSchema, pluginExecutionSupportSchema, type PersonalPluginHttpService, type PluginCatalogItem } from './plugin-http-contract.ts';

/** Composition must select the SAME existing host used by legacy account URLs. */
export type AccountHostFor = (pluginId:PluginId) => Pick<PluginAccountHost,'authorize'|'session'|'submitInput'|'cancel'|'check'|'revoke'>;
/** Actual executor/bridge negotiation; never inferred from liveness or package readiness. */
export type ExecutionSupport = (userId:string,pluginId:PluginId) => Promise<{supported:boolean;reason:string|null}>;
export interface PersonalPluginServiceOptions { accountHostFor:AccountHostFor; executionSupport:ExecutionSupport }
function installation(value:UserPluginInstallation) {
  const {pluginId,installed,revision,installedAt,removedAt,config}=value;
  return {pluginId,installed,revision,installedAt,removedAt,config};
}
function publicValue<T>(parsed:{success:true;data:T}|{success:false}):T { if(!parsed.success)fail('UNAVAILABLE');return parsed.data; }

/** Shared-store projection and lifecycle delegation. Owns no credentials or authentication state. */
export class PersonalPluginService implements PersonalPluginHttpService {
  readonly #registry:PluginRegistry;
  constructor(readonly store:PersonalControlStore,readonly options:PersonalPluginServiceOptions){this.#registry=new PluginRegistry(store.plugins());}
  async catalog(userId:string):Promise<PluginCatalogItem[]> {
    const accounts=this.store.accounts(userId);
    const ids=new Set(this.store.plugins().versions().filter(value=>value.visible).map(value=>value.pkg.ref.pluginId));
    for(const value of this.store.installations().listInstalled(userId))ids.add(value.pluginId);
    for(const value of accounts)if(value.generation>0 && this.store.bindingPluginResources(userId,value.provider,value.generation))ids.add(value.provider);
    // Reject the whole catalog explicitly; never silently drop entries.
    if(ids.size>256)fail('UNAVAILABLE');
    const items:PluginCatalogItem[]=[];
    for(const id of [...ids].sort())items.push(await this.#item(userId,id));
    return publicValue(pluginCatalogSchema.safeParse(items));
  }
  async #item(userId:string,id:PluginId,prior?:UserPluginInstallation):Promise<PluginCatalogItem> {
    provider(id);
    const current=this.store.installations().get(userId,id);
    const binding=this.store.accounts(userId).find(value=>value.provider===id);
    const retained=binding && binding.generation>0 ? this.store.bindingPluginResources(userId,id,binding.generation) : null;
    const account=retained ? binding! : null;
    const versions=this.store.plugins().versions().filter(value=>value.pkg.ref.pluginId===id && value.visible);
    const active=this.store.plugins().active(id);
    if(!versions.length && !current.revision && !retained && !prior)fail('NOT_FOUND');
    let selection:PluginResourceSelection|null=null;
    let version:PluginVersion|undefined;
    if(versions.length){
      if(active?.version && active.digest){
        version=versions.find(value=>value.pkg.ref.version===active.version&&value.pkg.ref.digest===active.digest);
        if(version)selection={ref:version.pkg.ref,dependencyBindingRef:this.store.plugins().selectedDependencyBinding(version.pkg.ref).dependencyBindingRef};
      }
      // Saved-only global packages have no selected version. This is display metadata only.
      version ??= [...versions].sort((a,b)=>a.pkg.ref.version.localeCompare(b.pkg.ref.version))[0];
    }else if(retained){
      selection=retained.selection;
      try{version=this.store.plugins().version(selection.ref);}catch{ /* Keep management available without falling forward. */ }
    }
    let dependencies={ready:false,reason:'plugin_not_selected' as string|null};
    if(selection){try{this.#registry.resolveDependencies(selection);dependencies={ready:true,reason:null};}catch{dependencies={ready:false,reason:'plugin_dependencies_unavailable'};}}
    const execution=publicValue(pluginExecutionSupportSchema.safeParse(await this.options.executionSupport(userId,id)));
    const global=versions.length===0?'removed':active?.enabled?'enabled':active?.documents_admitted?'documents_only':'disabled';
    const definition=version?.pkg.definition;
    return publicValue(pluginCatalogItemSchema.safeParse({id,
      display:definition?.display??{name:id,description:'Plugin metadata unavailable',icon:'package'},
      availability:{global,dependencies,execution},installation:installation(prior??current),account,
      activeAuthSessionId:this.store.liveAuthSession(userId,id)?.sessionId??null,
      authKinds:definition?.auth?.kinds??[],configFields:definition?.configFields??[],
    }));
  }
  async setInstalled(userId:string,id:PluginId,input:Parameters<PersonalPluginHttpService['setInstalled']>[2]):Promise<PluginCatalogItem> {
    provider(id);
    if(!this.store.plugins().versions().some(value=>value.pkg.ref.pluginId===id) && this.store.installations().get(userId,id).revision===0)fail('NOT_FOUND');
    // Store handles CAS and original-result replay BEFORE checking current global admission.
    const result=this.store.installations().setInstalled(userId,id,input);
    return this.#item(userId,id,result);
  }
  async configure(userId:string,id:PluginId,input:Parameters<PersonalPluginHttpService['configure']>[2]):Promise<PluginCatalogItem> {
    const result=this.store.installations().configure(userId,id,input.config,input.expectedRevision);
    return this.#item(userId,id,result);
  }
  async authorize(userId:string,id:PluginId){
    const item=await this.#item(userId,id);
    if(!item.installation.installed)fail('CONFLICT');
    if(item.availability.global!=='enabled'||!item.availability.dependencies.ready||!item.authKinds.length)fail('UNAVAILABLE');
    return this.options.accountHostFor(id).authorize(userId,id);
  }
  async check(userId:string,id:PluginId){return this.options.accountHostFor(provider(id)).check(userId,id);}
  async revoke(userId:string,id:PluginId){return this.options.accountHostFor(provider(id)).revoke(userId,id);}
  #sessionHost(userId:string,id:string){const record=this.store.readAuthSession(userId,id);return this.options.accountHostFor(record.provider);}
  async authSession(userId:string,id:string){return this.#sessionHost(userId,id).session(userId,id);}
  async submitInput(userId:string,id:string,input:Parameters<PersonalPluginHttpService['submitInput']>[2]){return this.#sessionHost(userId,id).submitInput(userId,id,input.stepId,input.expectedRevision,input.value);}
  async cancelAuth(userId:string,id:string){await this.#sessionHost(userId,id).cancel(userId,id);}
}
