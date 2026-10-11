import { chmodSync, lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { pluginResourceSelectionSchema, type PluginResourceSelection, type PluginPackageRef } from "./model.ts";
import { PluginRegistryStore } from "./registry-store.ts";
const ownerSchema=z.object({kind:z.enum(["run","auth","account_cleanup"]),id:z.string().min(1).max(512)}).strict();
export type PluginRefOwner=z.infer<typeof ownerSchema>;

export class PluginReferences {
  constructor(private readonly store: PluginRegistryStore) {}
  retainPluginRef(owner: PluginRefOwner, ref: PluginPackageRef): void {
    const value=ownerSchema.parse(owner);
    this.store.transaction(()=>{
      const version=this.store.version(ref); this.store.assertAvailable(version);
      this.store.retain(value.kind,value.id,version.pkg.ref);
    });
  }
  /** Package and binding references commit with the caller's run/auth/account state. No launch
   * verification here: cleanup must retain its exact resource even when an external file is missing. */
  retainResourceSelection(owner:PluginRefOwner,selection:PluginResourceSelection):void {
    const value=ownerSchema.parse(owner);const resource=pluginResourceSelectionSchema.parse(selection);
    this.store.transaction(()=>{
      const version=this.store.version(resource.ref);this.store.assertAvailable(version);
      this.store.retain(value.kind,value.id,resource.ref);
      if(resource.dependencyBindingRef!==null) this.store.retainDependencyBinding(value.kind,value.id,resource.ref,resource.dependencyBindingRef);
    });
  }
  releasePluginRefs(owner: PluginRefOwner): void {
    const value=ownerSchema.parse(owner); this.store.transaction(()=>this.store.release(value.kind,value.id));
  }
  async collectUnreferencedPluginPackages(): Promise<PluginPackageRef[]> {
    // No await inside this critical section. Another process cannot retain/activate/register
    // between the last reference check and removal. A crash rolls back DB changes; missing assets fail closed.
    return this.store.collectionTransaction(()=>{
      const collected:PluginPackageRef[]=[];
      for(const version of this.store.versions()) {
        if(version.visible || !version.available || this.store.retained(version.pkg.ref)) continue;
        const container=dirname(version.pkg.root);
        const makeWritable=(path:string):void=>{
          const stat=lstatSync(path);
          if(stat.isSymbolicLink() || realpathSync(path)!==path) throw new Error("Linked plugin collection path");
          if(stat.isDirectory()) { chmodSync(path,0o700); for(const name of readdirSync(path)) makeWritable(join(path,name)); }
        };
        try { makeWritable(container); rmSync(container,{recursive:true,force:true}); }
        catch(error) { if((error as NodeJS.ErrnoException).code!=="ENOENT") throw error; }
        this.store.markCollected(version.pkg.ref); collected.push(version.pkg.ref);
      }
      return collected;
    });
  }
}
