import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { pluginIdSchema, pluginPackageRefSchema, storedPluginPackageSchema, type PluginPackageRef, type StoredPluginPackage } from "./model.ts";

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
export interface PluginVersion { pkg: StoredPluginPackage; visible: boolean; available: boolean }
export interface PluginActive { plugin_id: string; version: string | null; digest: string | null; enabled: number; revision: number }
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
      this.assertAvailable({pkg:value,available:true,visible:true});
      this.assertIdentity(value.ref);
      this.#db.query("INSERT INTO plugin_versions VALUES (?,?,?,?,1,1) ON CONFLICT(plugin_id,version) DO UPDATE SET visible=1,available=1")
        .run(value.ref.pluginId,value.ref.version,value.ref.digest,JSON.stringify(value.definition));
      this.#db.query("INSERT INTO plugin_active VALUES (?,NULL,NULL,0,0) ON CONFLICT DO NOTHING").run(value.ref.pluginId);
    });
  }
  setActive(ref: PluginPackageRef, revision: number, enabled: boolean): void {
    this.#db.query("UPDATE plugin_active SET version=?,digest=?,enabled=?,revision=? WHERE plugin_id=?").run(ref.version,ref.digest,enabled?1:0,revision,ref.pluginId);
  }
  setDisabled(id: string, revision: number): void {
    // Keep the selected package (including NULL for saved-only plugins) unchanged.
    this.#db.query("UPDATE plugin_active SET enabled=0,revision=? WHERE plugin_id=?").run(revision,id);
  }
  hide(id: string, revision: number): void {
    this.#db.query("UPDATE plugin_active SET version=NULL,digest=NULL,enabled=0,revision=? WHERE plugin_id=?").run(revision,id);
    this.#db.query("UPDATE plugin_versions SET visible=0 WHERE plugin_id=?").run(id);
  }
  retain(kind: string, id: string, ref: PluginPackageRef): void {
    this.#db.query("INSERT INTO plugin_references VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING").run(kind,id,ref.pluginId,ref.version,ref.digest);
  }
  release(kind: string, id: string): void { this.#db.query("DELETE FROM plugin_references WHERE owner_kind=? AND owner_id=?").run(kind,id); }
  retained(ref: PluginPackageRef): boolean {
    return !!this.#db.query("SELECT 1 FROM plugin_references WHERE plugin_id=? AND version=? AND digest=? LIMIT 1").get(ref.pluginId,ref.version,ref.digest);
  }
  markCollected(ref: PluginPackageRef): void {
    // Identity/digest tombstones survive collection: reinstall cannot rewrite a version or reset its revision.
    this.#db.query("UPDATE plugin_versions SET available=0 WHERE plugin_id=? AND version=? AND digest=?").run(ref.pluginId,ref.version,ref.digest);
  }
}
