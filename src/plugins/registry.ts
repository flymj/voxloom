import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isAsyncFunction, isPromise, isProxy } from "node:util/types";
import { pluginResourceSelectionSchema, type PluginDependencyBindingRef, type PluginId, type PluginPackageRef, type PluginResourceSelection, type StoredPluginPackage } from "./model.ts";
import { stagePluginPackage, verifyPluginPackage } from "./package-store.ts";
import { verifyDeploymentDependencies, type ResolvedPluginDependency } from "./dependencies.ts";
import { PluginRegistryStore, type PluginVersion, type PluginDependencySelection } from "./registry-store.ts";
export interface InstalledPlugin {
  ref: PluginPackageRef; enabled: boolean; documentsAdmitted: boolean; dependencyBindingRef: PluginDependencyBindingRef | null; bindingRevision: number; revision: number; readiness: {ready:boolean;reason:string|null};
}

// Bound async functions retain this prototype even when isAsyncFunction misses them.
const ASYNC_FUNCTION_PROTOTYPE: object = Object.getPrototypeOf(async () => {});

/** Global administrator lifecycle. Reading declarations never loads package adapters. */
export class PluginRegistry {
  constructor(readonly store: PluginRegistryStore) {}
  async installDirectory(sourceDir: string): Promise<StoredPluginPackage> {
    const pkg=await stagePluginPackage(sourceDir,this.store.packagesRoot,ref=>this.store.assertIdentity(ref));
    // The DB transaction rechecks availability after staging; concurrent GC can only make this fail closed.
    this.store.save(pkg); return pkg;
  }
  private validateAssets(version: PluginVersion, selection: PluginResourceSelection): Record<string, ResolvedPluginDependency> {
    this.store.assertAvailable(version);
    if(version.pkg.definition.hostApiVersion!==1) throw new Error("Unsupported plugin host API version");
    const resolved=verifyDeploymentDependencies(version.pkg,selection.dependencyBindingRef===null?null:this.store.dependencyBinding(selection.dependencyBindingRef),this.store.managedRoot);
    for(const command of version.pkg.definition.commands) if(!command.platforms.includes(process.platform)) throw new Error("Incompatible plugin command platform");
    for(const dependency of version.pkg.definition.dependencies) {
      if(dependency.source==="deployment") continue;
      if(dependency.source==="package") {resolved[dependency.id]={source:"package",path:join(version.pkg.root,dependency.path),sha256:dependency.sha256,executable:dependency.executable,platform:process.platform,arch:process.arch};continue;}
      const path=join(this.store.managedRoot,dependency.path);
      try {
        const before=lstatSync(path);
        if(!before.isFile() || before.nlink!==1 || realpathSync(path)!==path || (dependency.executable && !(before.mode&0o111))) throw new Error();
        const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
        try {
          const opened=fstatSync(fd); const bytes=readFileSync(fd); const after=fstatSync(fd); const current=lstatSync(path);
          if(opened.dev!==before.dev || opened.ino!==before.ino || after.mtimeMs!==opened.mtimeMs || after.ctimeMs!==opened.ctimeMs
            || current.ino!==opened.ino || current.dev!==opened.dev || realpathSync(path)!==path
            || createHash("sha256").update(bytes).digest("hex")!==dependency.sha256) throw new Error();
        } finally {closeSync(fd);}
      } catch {throw new Error(`Missing or changed managed dependency: ${dependency.id}`);}
      resolved[dependency.id]={source:"managed",path,sha256:dependency.sha256,executable:dependency.executable,platform:process.platform,arch:process.arch};
    }
    return resolved;
  }
  private compatible(candidate: PluginVersion): void {
    const definition=candidate.pkg.definition;
    const aliases=new Set(definition.commands.map(command=>command.alias));
    const skills=new Set(definition.skills.map(skill=>`${definition.id}:${skill.name}`));
    for(const other of this.store.versions()) {
      const active=this.store.active(other.pkg.ref.pluginId);
      const selected=active?.version===other.pkg.ref.version && active.digest===other.pkg.ref.digest;
      if(other.pkg.ref.pluginId===definition.id) {
        if((selected || this.store.retained(other.pkg.ref)) && other.pkg.definition.credentialFormat!==definition.credentialFormat)
          throw new Error("Incompatible plugin credential format");
      } else if(selected && active?.documents_admitted) {
        if(other.pkg.definition.commands.some(command=>aliases.has(command.alias))) throw new Error("Plugin command alias conflict");
        if(other.pkg.definition.skills.some(skill=>skills.has(`${other.pkg.definition.id}:${skill.name}`))) throw new Error("Plugin qualified Skill conflict");
      }
    }
  }
  private installed(version: PluginVersion): InstalledPlugin {
    const active=this.store.active(version.pkg.ref.pluginId)!;
    const binding=this.store.selectedDependencyBinding(version.pkg.ref);
    let reason:string|null=null;
    try {this.validateAssets(version,this.currentResources(version.pkg.ref));this.compatible(version);} catch(error){reason=error instanceof Error?error.message:String(error);}
    return {ref:version.pkg.ref,enabled:!!active.enabled && active.version===version.pkg.ref.version && active.digest===version.pkg.ref.digest,
      documentsAdmitted:!!active.documents_admitted && active.version===version.pkg.ref.version && active.digest===version.pkg.ref.digest,
      dependencyBindingRef:binding.dependencyBindingRef,bindingRevision:binding.revision,
      revision:active.revision,readiness:{ready:reason===null,reason}};
  }
  list(): InstalledPlugin[] {
    return this.store.transaction(()=>this.store.versions().filter(version=>version.visible).map(version=>this.installed(version))
      .sort((a,b)=>Number(b.enabled)-Number(a.enabled) || a.ref.pluginId.localeCompare(b.ref.pluginId) || a.ref.version.localeCompare(b.ref.version)));
  }
  async activate(ref: PluginPackageRef, expectedRevision: number): Promise<InstalledPlugin> {
    const version=this.store.version(ref);
    await verifyPluginPackage(version.pkg);
    return this.store.transaction(()=>{
      const current=this.store.version(ref); const active=this.store.checkRevision(ref.pluginId,expectedRevision);
      if(!current.visible) throw new Error("Unknown installed plugin package");
      this.validateAssets(current,this.currentResources(ref)); this.compatible(current);
      this.store.setActive(current.pkg.ref,active.revision+1,true);
      return this.installed(current);
    });
  }
  private currentResources(ref:PluginPackageRef):PluginResourceSelection {
    return {ref,dependencyBindingRef:this.store.selectedDependencyBinding(ref).dependencyBindingRef};
  }
  /** Exact frozen resources for auth/run/cleanup hosts. This never reads a selected-binding pointer. */
  resolveDependencies(selection:PluginResourceSelection):Record<string,ResolvedPluginDependency> {
    const value=pluginResourceSelectionSchema.parse(selection);
    return this.validateAssets(this.store.version(value.ref),value);
  }
  /** New captures require document admission; consumers must freeze commandsReady for the run lifetime. */
  capture(id:PluginId):{selection:PluginResourceSelection;commandsReady:boolean;reason:string|null}|null {
    return this.store.transaction(()=>{
      const active=this.store.active(id);
      if(!active?.documents_admitted || !active.version || !active.digest) return null;
      const ref={pluginId:id,version:active.version,digest:active.digest};
      this.store.assertAvailable(this.store.version(ref));
      const selection=active.enabled?this.currentResources(ref):{ref,dependencyBindingRef:null};
      let reason:string|null=active.enabled?null:"Plugin execution is not admitted";
      if(active.enabled) try {this.resolveDependencies(selection);} catch(error){reason=error instanceof Error?error.message:String(error);}
      return {selection,commandsReady:reason===null,reason};
    });
  }
  /** This command's revision belongs to the package's binding pointer, not global activation. */
  bind(ref:PluginPackageRef,input:unknown,expectedRevision:number):PluginDependencySelection {
    return this.store.transaction(()=>{
      const version=this.store.version(ref); if(!version.visible) throw new Error("Unknown installed plugin package");
      const binding=this.store.saveDependencyBinding(ref,input);
      return this.store.selectDependencyBinding(ref,binding.ref,expectedRevision);
    });
  }
  async admitDocuments(ref:PluginPackageRef,expectedRevision:number):Promise<InstalledPlugin> {
    await verifyPluginPackage(this.store.version(ref).pkg);
    return this.store.transaction(()=>{
      const version=this.store.version(ref);const active=this.store.checkRevision(ref.pluginId,expectedRevision);
      if(!version.visible) throw new Error("Unknown installed plugin package");
      this.store.assertAvailable(version);this.compatible(version);
      this.store.setActive(ref,active.revision+1,false,true);return this.installed(version);
    });
  }
  /** Trusted first-introduction seam. Stage packages asynchronously first; all state and backfill
   * below commits with the marker in one shared transaction. Failed staging/commit is retryable.
   * Any administrator history suppresses defaults. Reopening never calls save to resurrect a tombstone.
   * Backfill is trusted synchronous host code: reject detectable async/proxy callbacks before
   * invocation, but this is not a sandbox against ordinary functions that secretly schedule work. */
  bootstrap(pkg:StoredPluginPackage,options:{bindings?:unknown;backfill?:(selection:PluginResourceSelection)=>void}={}):"introduced"|"suppressed" {
    const backfill=options.backfill;
    if(backfill!==undefined && (typeof backfill!=="function" || isProxy(backfill) || isAsyncFunction(backfill)
      || Object.getPrototypeOf(backfill)===ASYNC_FUNCTION_PROTOTYPE)) throw new Error("Plugin bootstrap backfill must be synchronous");
    return this.store.transaction(()=>{
      const previous=this.store.bootstrapState(pkg.ref.pluginId);if(previous) return previous;
      if(this.store.hasLifecycleHistory(pkg.ref.pluginId)) {this.store.markBootstrap(pkg.ref,"suppressed");return "suppressed";}
      this.store.save(pkg);const version=this.store.version(pkg.ref);this.compatible(version);
      if(options.bindings!==undefined) this.bind(pkg.ref,options.bindings,0);
      const selection=this.currentResources(pkg.ref);
      let enabled=true;
      try {this.validateAssets(version,selection);} catch {enabled=false;}
      this.store.setActive(pkg.ref,1,enabled,true);
      const backfillResult=backfill?.(selection) as unknown;
      if(isPromise(backfillResult)) {
        // Observe native promise rejection without assimilating arbitrary thenables. This cannot
        // cancel work already scheduled by an ordinary function that violated the host contract.
        void Promise.prototype.then.call(backfillResult,undefined,()=>{});
        throw new Error("Plugin bootstrap backfill must be synchronous");
      }
      if(backfillResult && (isProxy(backfillResult) || typeof (backfillResult as {then?:unknown}).then==="function")) throw new Error("Plugin bootstrap backfill must be synchronous");
      this.store.markBootstrap(pkg.ref,"introduced");return "introduced";
    });
  }
  disable(pluginId: PluginId, expectedRevision: number): InstalledPlugin {
    return this.store.transaction(()=>{
      const active=this.store.checkRevision(pluginId,expectedRevision);
      const versions=this.store.versions().filter(version=>version.visible && version.pkg.ref.pluginId===pluginId);
      const version=versions.find(version=>version.pkg.ref.version===active.version && version.pkg.ref.digest===active.digest) ?? versions[0];
      if(!version) throw new Error("Unknown installed plugin ID");
      this.store.setDisabled(pluginId,active.revision+1); return this.installed(version);
    });
  }
  remove(pluginId: PluginId, expectedRevision: number): void {
    this.store.transaction(()=>{
      const active=this.store.checkRevision(pluginId,expectedRevision);
      if(!this.store.versions().some(version=>version.visible && version.pkg.ref.pluginId===pluginId)) throw new Error("Unknown installed plugin ID");
      this.store.hide(pluginId,active.revision+1);
    });
  }
  /** Exact historical package lookup: missing/corrupt pins never fall forward to a current version. */
  async resolve(ref: PluginPackageRef): Promise<StoredPluginPackage> {
    const version=this.store.version(ref); this.store.assertAvailable(version); await verifyPluginPackage(version.pkg); return version.pkg;
  }
}
