import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { pluginIdSchema, pluginPackageRefSchema, storedPluginPackageSchema, pluginDependencyBindingRefSchema, type PluginDependencyBindingRef, type PluginPackageRef, type StoredPluginPackage } from "./model.ts";

import { assertBindingPackage, createDependencyBinding, verifyDeploymentDependencies, type PluginDependencyBinding } from "./dependencies.ts";
import { verifyPluginPackageSync } from "./package-store.ts";

export const PLUGIN_REGISTRY_SCHEMA = `
CREATE TABLE plugin_versions (
  plugin_id TEXT NOT NULL, version TEXT NOT NULL, digest TEXT NOT NULL,
  definition_json TEXT NOT NULL, visible INTEGER NOT NULL CHECK(visible IN (0,1)),
  available INTEGER NOT NULL CHECK(available IN (0,1)),
  PRIMARY KEY(plugin_id,version), UNIQUE(plugin_id,version,digest)
);
CREATE TABLE plugin_active (
  plugin_id TEXT PRIMARY KEY NOT NULL, version TEXT, digest TEXT,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), revision INTEGER NOT NULL CHECK(revision BETWEEN 0 AND 9007199254740991),
  CHECK((version IS NULL) = (digest IS NULL)), CHECK(enabled=0 OR version IS NOT NULL),
  FOREIGN KEY(plugin_id,version,digest) REFERENCES plugin_versions(plugin_id,version,digest)
);
CREATE TABLE plugin_references (
  owner_kind TEXT NOT NULL CHECK(owner_kind IN ('run','auth','account_cleanup')), owner_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL, version TEXT NOT NULL, digest TEXT NOT NULL,
  PRIMARY KEY(owner_kind,owner_id,plugin_id,version,digest),
  FOREIGN KEY(plugin_id,version,digest) REFERENCES plugin_versions(plugin_id,version,digest)
);
CREATE INDEX plugin_references_package ON plugin_references(plugin_id,version,digest);
`;
/** Additive v19 -> v20; legacy saved packages represent real administrator history. */
export const PLUGIN_DEPENDENCIES_SCHEMA = `
ALTER TABLE plugin_active ADD COLUMN documents_admitted INTEGER NOT NULL DEFAULT 0 CHECK(documents_admitted IN (0,1));
UPDATE plugin_active SET documents_admitted=enabled;
CREATE TABLE plugin_dependency_bindings (
  binding_ref TEXT PRIMARY KEY NOT NULL, plugin_id TEXT NOT NULL, version TEXT NOT NULL, digest TEXT NOT NULL, bindings_json TEXT NOT NULL,
  UNIQUE(binding_ref,plugin_id,version,digest),
  FOREIGN KEY(plugin_id,version,digest) REFERENCES plugin_versions(plugin_id,version,digest)
);
CREATE TABLE plugin_dependency_selections (
  plugin_id TEXT NOT NULL, version TEXT NOT NULL, digest TEXT NOT NULL, binding_ref TEXT,
  revision INTEGER NOT NULL CHECK(revision BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY(plugin_id,version,digest),
  FOREIGN KEY(plugin_id,version,digest) REFERENCES plugin_versions(plugin_id,version,digest),
  FOREIGN KEY(binding_ref,plugin_id,version,digest) REFERENCES plugin_dependency_bindings(binding_ref,plugin_id,version,digest)
);
CREATE TABLE plugin_dependency_references (
  owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, plugin_id TEXT NOT NULL, version TEXT NOT NULL, digest TEXT NOT NULL, binding_ref TEXT NOT NULL,
  PRIMARY KEY(owner_kind,owner_id,plugin_id,version,digest,binding_ref),
  FOREIGN KEY(owner_kind,owner_id,plugin_id,version,digest) REFERENCES plugin_references(owner_kind,owner_id,plugin_id,version,digest) ON DELETE CASCADE,
  FOREIGN KEY(binding_ref,plugin_id,version,digest) REFERENCES plugin_dependency_bindings(binding_ref,plugin_id,version,digest)
);
CREATE INDEX plugin_dependency_references_binding ON plugin_dependency_references(binding_ref);
CREATE TABLE plugin_lifecycle_history (plugin_id TEXT PRIMARY KEY NOT NULL);
INSERT INTO plugin_lifecycle_history SELECT DISTINCT plugin_id FROM plugin_versions;
CREATE TABLE plugin_bootstrap (plugin_id TEXT PRIMARY KEY NOT NULL, version TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('introduced','suppressed')));
`;
export interface PluginDependencySelection { dependencyBindingRef: PluginDependencyBindingRef | null; revision: number }
export interface PluginVersion { pkg: StoredPluginPackage; visible: boolean; available: boolean }
export interface PluginActive { plugin_id: string; version: string | null; digest: string | null; enabled: number; revision: number; documents_admitted: number }
interface VersionRow { plugin_id: string; version: string; digest: string; definition_json: string; visible: number; available: number }

/** Trusted host seam on the shared control DB. No account/process authority or raw DB escapes. */
export class PluginRegistryStore {
  readonly packagesRoot: string;
  readonly managedRoot: string;
  readonly #db: Database;
  constructor(readonly platformRoot: string, db: Database) {
    this.#db = db;
    this.packagesRoot = join(platformRoot, "plugins", "packages");
    this.managedRoot = join(platformRoot, "plugins", "managed");
  }
  /** Synchronous only: nests as a SQLite savepoint inside run/auth/account state transactions. */
  transaction<T>(fn: () => T): T {
    return this.#db.transaction(() => {
      const result = fn();
      if (result && typeof (result as { then?: unknown }).then === "function") throw new Error("Plugin transactions must be synchronous");
      return result;
    }).immediate();
  }
  /** Destructive filesystem collection must not run in a savepoint whose caller can restore old references. */
  collectionTransaction<T>(fn: () => T): T {
    if (this.#db.inTransaction) throw new Error("Plugin collection requires its own transaction");
    return this.transaction(fn);
  }
  private decode(row: VersionRow): PluginVersion {
    const ref = pluginPackageRefSchema.parse({pluginId:row.plugin_id,version:row.version,digest:row.digest});
    return {pkg:storedPluginPackageSchema.parse({ref,definition:JSON.parse(row.definition_json),root:join(this.packagesRoot,ref.pluginId,ref.version,ref.digest)}),visible:row.visible===1,available:row.available===1};
  }
  versions(): PluginVersion[] {
    return this.#db.query<VersionRow,[]>("SELECT * FROM plugin_versions ORDER BY plugin_id,version").all().map(row=>this.decode(row));
  }
  version(ref: PluginPackageRef): PluginVersion {
    const parsed = pluginPackageRefSchema.parse(ref);
    const row = this.#db.query<VersionRow,[string,string,string]>("SELECT * FROM plugin_versions WHERE plugin_id=? AND version=? AND digest=?").get(parsed.pluginId,parsed.version,parsed.digest);
    if (!row) throw new Error("Unknown plugin package");
    return this.decode(row);
  }
  active(id: string): PluginActive | null {
    return this.#db.query<PluginActive,[string]>("SELECT * FROM plugin_active WHERE plugin_id=?").get(pluginIdSchema.parse(id));
  }
  checkRevision(id: string, expected: number): PluginActive {
    if (!Number.isSafeInteger(expected) || expected<0 || expected>=Number.MAX_SAFE_INTEGER) throw new Error("Invalid expected revision");
    const active=this.active(id);
    if (!active) throw new Error("Unknown plugin ID");
    if (active.revision!==expected) throw new Error("Plugin revision conflict");
    return active;
  }
  assertAvailable(version: PluginVersion): void {
    if (!version.available) throw new Error("Plugin package is missing or collected");
    try { verifyPluginPackageSync(version.pkg); }
    catch { throw new Error("Plugin package is missing or corrupt"); }
  }

  assertIdentity(ref: PluginPackageRef): void {
    const value=pluginPackageRefSchema.parse(ref);
    const old=this.#db.query<{digest:string},[string,string]>("SELECT digest FROM plugin_versions WHERE plugin_id=? AND version=?").get(value.pluginId,value.version);
    if(old && old.digest!==value.digest) throw new Error("Plugin version already has a different digest");
  }
  save(pkg: StoredPluginPackage): void {
    const value=storedPluginPackageSchema.parse(pkg);
    if(value.root!==join(this.packagesRoot,value.ref.pluginId,value.ref.version,value.ref.digest)) throw new Error("Unexpected plugin package root");
    this.transaction(()=>{
      this.recordLifecycle(value.ref.pluginId);
      this.assertAvailable({pkg:value,available:true,visible:true});
      this.assertIdentity(value.ref);
      this.#db.query("INSERT INTO plugin_versions VALUES (?,?,?,?,1,1) ON CONFLICT(plugin_id,version) DO UPDATE SET visible=1,available=1")
        .run(value.ref.pluginId,value.ref.version,value.ref.digest,JSON.stringify(value.definition));
      this.#db.query("INSERT INTO plugin_active (plugin_id,version,digest,enabled,revision) VALUES (?,NULL,NULL,0,0) ON CONFLICT DO NOTHING").run(value.ref.pluginId);
    });
  }
  /** Trusted cleanup registration after staging. New versions stay hidden; restoration changes
   * availability only. This is not administrator installation or admission. Wrap with marker and
   * owner retention in the caller's shared transaction before allowing collection. */
  saveForRetention(pkg:StoredPluginPackage):void {
    const value=storedPluginPackageSchema.parse(pkg);
    if(value.root!==join(this.packagesRoot,value.ref.pluginId,value.ref.version,value.ref.digest)) throw new Error("Unexpected plugin package root");
    this.transaction(()=>{
      this.assertAvailable({pkg:value,available:true,visible:false});this.assertIdentity(value.ref);
      this.#db.query("INSERT INTO plugin_versions VALUES (?,?,?,?,0,1) ON CONFLICT(plugin_id,version) DO UPDATE SET available=1")
        .run(value.ref.pluginId,value.ref.version,value.ref.digest,JSON.stringify(value.definition));
    });
  }
  setActive(ref: PluginPackageRef, revision: number, enabled: boolean, documentsAdmitted = enabled): void {
    this.recordLifecycle(ref.pluginId);
    this.#db.query("UPDATE plugin_active SET version=?,digest=?,enabled=?,revision=?,documents_admitted=? WHERE plugin_id=?").run(ref.version,ref.digest,enabled?1:0,revision,documentsAdmitted?1:0,ref.pluginId);
  }
  setDisabled(id: string, revision: number): void {
    this.recordLifecycle(id);
    // Keep the selected package (including NULL for saved-only plugins) unchanged.
    this.#db.query("UPDATE plugin_active SET enabled=0,documents_admitted=0,revision=? WHERE plugin_id=?").run(revision,id);
  }
  hide(id: string, revision: number): void {
    this.recordLifecycle(id);
    this.#db.query("UPDATE plugin_active SET version=NULL,digest=NULL,enabled=0,documents_admitted=0,revision=? WHERE plugin_id=?").run(revision,id);
    this.#db.query("UPDATE plugin_versions SET visible=0 WHERE plugin_id=?").run(id);
  }
  retain(kind: string, id: string, ref: PluginPackageRef): void {
    this.#db.query("INSERT INTO plugin_references VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING").run(kind,id,ref.pluginId,ref.version,ref.digest);
  }
  release(kind: string, id: string): void { this.#db.query("DELETE FROM plugin_references WHERE owner_kind=? AND owner_id=?").run(kind,id); }
  retained(ref: PluginPackageRef): boolean {
    return !!this.#db.query("SELECT 1 FROM plugin_references WHERE plugin_id=? AND version=? AND digest=? LIMIT 1").get(ref.pluginId,ref.version,ref.digest);
  }
  /** Candidate persistence validates identity and declared slots, never grants execution. */
  saveDependencyBinding(ref: PluginPackageRef, input: unknown): PluginDependencyBinding {
    return this.transaction(()=>{
      const version=this.version(ref); this.assertAvailable(version);
      const binding=createDependencyBinding(version.pkg,input);
      this.#db.query("INSERT INTO plugin_dependency_bindings VALUES (?,?,?,?,?) ON CONFLICT(binding_ref) DO NOTHING")
        .run(binding.ref,ref.pluginId,ref.version,ref.digest,JSON.stringify(binding.bindings));
      return this.dependencyBinding(binding.ref);
    });
  }
  dependencyBinding(ref: PluginDependencyBindingRef): PluginDependencyBinding {
    const row=this.#db.query<{plugin_id:string;version:string;digest:string;bindings_json:string},[string]>("SELECT * FROM plugin_dependency_bindings WHERE binding_ref=?").get(pluginDependencyBindingRefSchema.parse(ref));
    if(!row) throw new Error("Unknown dependency binding");
    const version=this.version({pluginId:row.plugin_id,version:row.version,digest:row.digest});
    const binding=createDependencyBinding(version.pkg,JSON.parse(row.bindings_json));
    if(binding.ref!==ref) throw new Error("Invalid dependency binding identity");
    return binding;
  }
  selectedDependencyBinding(ref: PluginPackageRef): PluginDependencySelection {
    this.version(ref);
    const row=this.#db.query<{binding_ref:string|null;revision:number},[string,string,string]>("SELECT binding_ref,revision FROM plugin_dependency_selections WHERE plugin_id=? AND version=? AND digest=?").get(ref.pluginId,ref.version,ref.digest);
    return {dependencyBindingRef:row?.binding_ref??null,revision:row?.revision??0};
  }
  selectDependencyBinding(ref: PluginPackageRef, bindingRef: PluginDependencyBindingRef, expectedRevision: number): PluginDependencySelection {
    return this.transaction(()=>{
      const version=this.version(ref); this.assertAvailable(version);
      const selected=this.selectedDependencyBinding(ref);
      if(!Number.isSafeInteger(expectedRevision) || expectedRevision<0 || expectedRevision>=Number.MAX_SAFE_INTEGER) throw new Error("Invalid dependency binding revision");
      if(selected.revision!==expectedRevision) throw new Error("Dependency binding revision conflict");
      const binding=this.dependencyBinding(bindingRef);
      verifyDeploymentDependencies(version.pkg,binding,this.managedRoot);
      this.#db.query("INSERT INTO plugin_dependency_selections VALUES (?,?,?,?,?) ON CONFLICT(plugin_id,version,digest) DO UPDATE SET binding_ref=excluded.binding_ref,revision=excluded.revision")
        .run(ref.pluginId,ref.version,ref.digest,bindingRef,expectedRevision+1);
      this.recordLifecycle(ref.pluginId);
      return {dependencyBindingRef:bindingRef,revision:expectedRevision+1};
    });
  }
  retainDependencyBinding(kind:string,id:string,ref:PluginPackageRef,bindingRef:PluginDependencyBindingRef):void {
    const version=this.version(ref); assertBindingPackage(version.pkg,this.dependencyBinding(bindingRef));
    this.#db.query("INSERT INTO plugin_dependency_references VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING").run(kind,id,ref.pluginId,ref.version,ref.digest,bindingRef);
  }
  retainedResources():Array<{kind:"run"|"auth"|"account_cleanup";id:string;selection:import("./model.ts").PluginResourceSelection}> {
    const rows=this.#db.query<{owner_kind:"run"|"auth"|"account_cleanup";owner_id:string;plugin_id:string;version:string;digest:string;binding_ref:string|null},[]>(`SELECT p.*,d.binding_ref FROM plugin_references p LEFT JOIN plugin_dependency_references d ON d.owner_kind=p.owner_kind AND d.owner_id=p.owner_id AND d.plugin_id=p.plugin_id AND d.version=p.version AND d.digest=p.digest`).all();
    return rows.map(r=>({kind:r.owner_kind,id:r.owner_id,selection:{ref:{pluginId:r.plugin_id,version:r.version,digest:r.digest},dependencyBindingRef:r.binding_ref}}));
  }
  bindingRetained(ref:PluginDependencyBindingRef):boolean {
    return !!this.#db.query("SELECT 1 FROM plugin_dependency_references WHERE binding_ref=? LIMIT 1").get(pluginDependencyBindingRefSchema.parse(ref));
  }
  recordLifecycle(id:string):void {this.#db.query("INSERT INTO plugin_lifecycle_history VALUES (?) ON CONFLICT DO NOTHING").run(pluginIdSchema.parse(id));}
  hasLifecycleHistory(id:string):boolean {return !!this.#db.query("SELECT 1 FROM plugin_lifecycle_history WHERE plugin_id=?").get(pluginIdSchema.parse(id));}
  bootstrapState(id:string):"introduced"|"suppressed"|null {
    return this.#db.query<{state:"introduced"|"suppressed"},[string]>("SELECT state FROM plugin_bootstrap WHERE plugin_id=?").get(pluginIdSchema.parse(id))?.state??null;
  }
  markBootstrap(ref:PluginPackageRef,state:"introduced"|"suppressed"):void {
    const value=pluginPackageRefSchema.parse(ref);
    this.#db.query("INSERT INTO plugin_bootstrap VALUES (?,?,?,?)").run(value.pluginId,value.version,value.digest,state);
  }
  markCollected(ref: PluginPackageRef): void {
    // Identity/digest tombstones survive collection: reinstall cannot rewrite a version or reset its revision.
    this.#db.query("UPDATE plugin_versions SET available=0 WHERE plugin_id=? AND version=? AND digest=?").run(ref.pluginId,ref.version,ref.digest);
  }
}
