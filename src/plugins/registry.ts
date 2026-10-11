import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { PluginId, PluginPackageRef, StoredPluginPackage } from "./model.ts";
import { stagePluginPackage, verifyPluginPackage } from "./package-store.ts";
import { PluginRegistryStore, type PluginVersion } from "./registry-store.ts";
export interface InstalledPlugin {
  ref: PluginPackageRef; enabled: boolean; revision: number; readiness: {ready:boolean;reason:string|null};
}

/** Global administrator lifecycle. Reading declarations never loads package adapters. */
export class PluginRegistry {
  constructor(readonly store: PluginRegistryStore) {}
  async installDirectory(sourceDir: string): Promise<StoredPluginPackage> {
    const pkg=await stagePluginPackage(sourceDir,this.store.packagesRoot,ref=>this.store.assertIdentity(ref));
    // The DB transaction rechecks availability after staging; concurrent GC can only make this fail closed.
    this.store.save(pkg); return pkg;
  }
  private validateAssets(version: PluginVersion): void {
    this.store.assertAvailable(version);
    if(version.pkg.definition.hostApiVersion!==1) throw new Error("Unsupported plugin host API version");
    for(const dependency of version.pkg.definition.dependencies) {
      if(dependency.source!=="managed") continue;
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
    }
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
      } else if(selected && active?.enabled) {
        if(other.pkg.definition.commands.some(command=>aliases.has(command.alias))) throw new Error("Plugin command alias conflict");
        if(other.pkg.definition.skills.some(skill=>skills.has(`${other.pkg.definition.id}:${skill.name}`))) throw new Error("Plugin qualified Skill conflict");
      }
    }
  }
  private installed(version: PluginVersion): InstalledPlugin {
    const active=this.store.active(version.pkg.ref.pluginId)!;
    let reason:string|null=null;
    try {this.validateAssets(version);this.compatible(version);} catch(error){reason=error instanceof Error?error.message:String(error);}
    return {ref:version.pkg.ref,enabled:!!active.enabled && active.version===version.pkg.ref.version && active.digest===version.pkg.ref.digest,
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
      this.validateAssets(current); this.compatible(current);
      this.store.setActive(current.pkg.ref,active.revision+1,true);
      return this.installed(current);
    });
  }
  disable(pluginId: PluginId, expectedRevision: number): InstalledPlugin {
    return this.store.transaction(()=>{
      const active=this.store.checkRevision(pluginId,expectedRevision);
      const versions=this.store.versions().filter(version=>version.visible && version.pkg.ref.pluginId===pluginId);
      const version=versions.find(version=>version.pkg.ref.version===active.version && version.pkg.ref.digest===active.digest) ?? versions[0];
      if(!version) throw new Error("Unknown installed plugin ID");
      this.store.setActive(version.pkg.ref,active.revision+1,false); return this.installed(version);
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
