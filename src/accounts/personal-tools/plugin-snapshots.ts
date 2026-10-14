import { validatePluginPreparationReceipts } from "../../executor/plugin-resources.ts";
import { pluginPrepareParamsSchema, type PluginResourceTransfer, type PluginPreparationFact } from "../../executor/plugin-contract.ts";
import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { PluginDependencyBindingRef, PluginId, PluginPackageRef, PluginPreparationReceipt, PluginSkillId } from "../../plugins/model.ts";
import { PluginRegistry } from "../../plugins/registry.ts";
import { PluginRegistryStore } from "../../plugins/registry-store.ts";
import { PluginReferences } from "../../plugins/references.ts";
import { PluginInstallationStore } from "./plugin-installations.ts";
import { fail, uuid } from "./control-validation.ts";

export interface RunPluginEntry {
  ref: PluginPackageRef; dependencyBindingRef: PluginDependencyBindingRef | null;
  installationGrantGeneration: number; config: Record<string,string|boolean>; accountGeneration: number|null;
  authentication?: "none" | "account"; skillDescriptions?: Record<string,string>;
  skillIds: PluginSkillId[]; commandBindings: Array<{id:string;alias:string}>; preparation: PluginPreparationReceipt|null;
}
export interface RunPluginSnapshot { runId:string; initiatorUserId:string; entries:RunPluginEntry[] }
export const PLUGIN_SNAPSHOTS_SCHEMA = `
ALTER TABLE personal_requests ADD COLUMN plugin_capture_eligible INTEGER NOT NULL DEFAULT 0 CHECK(plugin_capture_eligible IN (0,1));
CREATE TRIGGER personal_capture_eligibility_immutable BEFORE UPDATE OF plugin_capture_eligible ON personal_requests
BEGIN SELECT RAISE(ABORT,'immutable capture eligibility'); END;
CREATE TABLE personal_plugin_snapshots (
 request_id TEXT PRIMARY KEY REFERENCES personal_requests(request_id), user_id TEXT NOT NULL,
 snapshot_json TEXT NOT NULL, released_at INTEGER
);
CREATE TRIGGER personal_snapshot_immutable BEFORE UPDATE OF request_id,user_id,snapshot_json ON personal_plugin_snapshots
BEGIN SELECT RAISE(ABORT,'immutable plugin snapshot'); END;
CREATE TRIGGER personal_snapshot_release_monotonic BEFORE UPDATE OF released_at ON personal_plugin_snapshots WHEN OLD.released_at IS NOT NULL
BEGIN SELECT RAISE(ABORT,'released plugin snapshot'); END;
ALTER TABLE personal_provider_claims ADD COLUMN consumer_request_id TEXT REFERENCES personal_requests(request_id);
ALTER TABLE personal_provider_claims ADD COLUMN consumer_runtime_ticket TEXT REFERENCES personal_runtime_claims(ticket);
CREATE INDEX personal_claim_consumer ON personal_provider_claims(consumer_request_id) WHERE released_at IS NULL;
CREATE TRIGGER personal_consumer_claim_insert BEFORE INSERT ON personal_provider_claims WHEN
 (NEW.consumer_request_id IS NULL)!=(NEW.consumer_runtime_ticket IS NULL) OR
 (NEW.consumer_request_id IS NOT NULL AND (NEW.purpose!='operation' OR NOT EXISTS(
 SELECT 1 FROM personal_runtime_claims r WHERE r.ticket=NEW.consumer_runtime_ticket AND r.request_id=NEW.consumer_request_id AND r.user_id=NEW.user_id)))
BEGIN SELECT RAISE(ABORT,'invalid consumer claim'); END;
CREATE TRIGGER personal_consumer_claim_bind BEFORE UPDATE OF consumer_request_id,consumer_runtime_ticket ON personal_provider_claims WHEN
 OLD.consumer_request_id IS NOT NULL OR OLD.released_at IS NOT NULL OR NEW.purpose!='operation' OR NEW.consumer_request_id IS NULL OR NEW.consumer_runtime_ticket IS NULL OR NOT EXISTS(
 SELECT 1 FROM personal_runtime_claims r WHERE r.ticket=NEW.consumer_runtime_ticket AND r.request_id=NEW.consumer_request_id AND r.user_id=NEW.user_id)
BEGIN SELECT RAISE(ABORT,'immutable consumer claim'); END;
ALTER TABLE personal_process_intents ADD COLUMN consumer_request_id TEXT REFERENCES personal_requests(request_id);
CREATE INDEX personal_intent_consumer ON personal_process_intents(consumer_request_id) WHERE closed_at IS NULL;
CREATE TRIGGER personal_consumer_intent_immutable BEFORE UPDATE OF consumer_request_id ON personal_process_intents
BEGIN SELECT RAISE(ABORT,'immutable consumer intent'); END;
CREATE TRIGGER personal_consumer_intent_insert BEFORE INSERT ON personal_process_intents WHEN
 NEW.consumer_request_id IS NOT (SELECT consumer_request_id FROM personal_provider_claims WHERE ticket=NEW.ticket)
BEGIN SELECT RAISE(ABORT,'invalid consumer intent'); END;
`;
export const PLUGIN_PREPARATIONS_SCHEMA = `
CREATE TABLE personal_plugin_preparations (
 request_id TEXT NOT NULL REFERENCES personal_plugin_snapshots(request_id), plugin_id TEXT NOT NULL,
 selection_json TEXT NOT NULL, session_id TEXT NOT NULL, preparation_id TEXT NOT NULL, receipt_json TEXT NOT NULL,
 PRIMARY KEY(request_id,plugin_id)
);
`;
interface SnapshotRow {request_id:string;user_id:string;snapshot_json:string;released_at:number|null}
/** Durable facts share the control transaction; reading/recovery never chooses current resources. */
export class PluginSnapshotStore {
  constructor(private readonly db:Database,private readonly registry:PluginRegistryStore,private readonly installations:PluginInstallationStore){}
  private row(runId:string){uuid(runId);return this.db.query<SnapshotRow,[string]>("SELECT * FROM personal_plugin_snapshots WHERE request_id=?").get(runId);}
  get(runId:string):RunPluginSnapshot|null {const row=this.row(runId);return row && row.released_at===null?JSON.parse(row.snapshot_json):null;}
  /** Called only after authenticated link correlation and full receipt validation. */
  recordPreparation(runId:string,expected:readonly PluginResourceTransfer[],fact:PluginPreparationFact):void {
    this.registry.transaction(()=>{
      const snapshot=this.get(runId); if(!snapshot) fail("CONFLICT");
      pluginPrepareParamsSchema.shape.preparationId.parse(fact.preparationId);
      pluginPrepareParamsSchema.shape.preparationId.parse(fact.sessionId);
      const receipts=validatePluginPreparationReceipts(expected,fact.receipts);
      if(snapshot.entries.length!==expected.length || snapshot.entries.some(e=>!expected.some(p=>JSON.stringify(p.ref)===JSON.stringify(e.ref) && JSON.stringify([...p.skillIds].sort())===JSON.stringify([...e.skillIds].sort())))) fail("CONFLICT");
      for(const entry of snapshot.entries) {
        const receipt=receipts.find(r=>r.ref.pluginId===entry.ref.pluginId)!;
        const selection=JSON.stringify({ref:entry.ref,dependencyBindingRef:entry.dependencyBindingRef});
        this.db.query(`INSERT INTO personal_plugin_preparations VALUES(?,?,?,?,?,?)
          ON CONFLICT(request_id,plugin_id) DO UPDATE SET selection_json=excluded.selection_json,session_id=excluded.session_id,preparation_id=excluded.preparation_id,receipt_json=excluded.receipt_json`)
          .run(runId,entry.ref.pluginId,selection,fact.sessionId,fact.preparationId,JSON.stringify(receipt));
      }
    });
  }
  /** A historical receipt is not executor readiness: caller must supply the currently authenticated preparation. */
  prepared(runId:string,sessionId:string,preparationId:string):RunPluginSnapshot|null {
    const snapshot=this.get(runId);if(!snapshot)return null;
    for(const entry of snapshot.entries) {
      const row=this.db.query<{selection_json:string;receipt_json:string},[string,string,string,string]>("SELECT selection_json,receipt_json FROM personal_plugin_preparations WHERE request_id=? AND plugin_id=? AND session_id=? AND preparation_id=?").get(runId,entry.ref.pluginId,sessionId,preparationId);
      if(!row || row.selection_json!==JSON.stringify({ref:entry.ref,dependencyBindingRef:entry.dependencyBindingRef}))return null;
      entry.preparation=JSON.parse(row.receipt_json);
    }
    return snapshot;
  }
  /** `pluginIds` (a delegated run) keeps only those installed plugins. */
  capture(runId:string,initiatorUserId:string,pluginIds?:readonly string[]):RunPluginSnapshot {
    return this.registry.transaction(()=>{
      uuid(initiatorUserId);const old=this.row(runId);
      if(old){if(old.user_id!==initiatorUserId || old.released_at!==null)fail("CONFLICT");return JSON.parse(old.snapshot_json);}
      const request=this.db.query<{user_id:string;plugin_capture_eligible:number;revoked_at:number|null},[string]>("SELECT user_id,plugin_capture_eligible,revoked_at FROM personal_requests WHERE request_id=?").get(runId);
      if(!request || request.user_id!==initiatorUserId || !request.plugin_capture_eligible || request.revoked_at!==null)fail("CONFLICT");
      if(this.db.query("SELECT 1 FROM personal_runtime_slots WHERE request_id=? AND phase!='reserved'").get(runId))fail("CONFLICT");
      const host=new PluginRegistry(this.registry), entries:RunPluginEntry[]=[];
      for(const installation of this.installations.listInstalled(initiatorUserId)){
        if(pluginIds!==undefined && !pluginIds.includes(installation.pluginId))continue;
        const captured=host.capture(installation.pluginId);if(!captured)continue;
        const definition=this.registry.version(captured.selection.ref).pkg.definition;
        const account=this.db.query<{generation:number;state:string},[string,string]>("SELECT generation,state FROM personal_accounts WHERE user_id=? AND provider=?").get(initiatorUserId,installation.pluginId);
        entries.push({...captured.selection,installationGrantGeneration:installation.grantGeneration,config:installation.config,
          authentication:definition.auth===null?'none':'account',skillDescriptions:Object.fromEntries(definition.skills.map(s=>[`${definition.id}:${s.name}`,s.description])),
          accountGeneration:definition.auth!==null&&account?.state==='connected'?account.generation:null,skillIds:definition.skills.map(s=>`${definition.id}:${s.name}`),
          commandBindings:captured.commandsReady?definition.commands.map(c=>({id:randomUUID(),alias:c.alias})):[],preparation:null});
        new PluginReferences(this.registry).retainResourceSelection({kind:"run",id:runId},captured.selection);
      }
      const snapshot={runId,initiatorUserId,entries};
      this.db.query("INSERT INTO personal_plugin_snapshots VALUES(?,?,?,NULL)").run(runId,initiatorUserId,JSON.stringify(snapshot));return snapshot;
    });
  }
  assertGrant(runId:string,pluginId:PluginId):RunPluginEntry {
    return this.registry.transaction(()=>{
      const snapshot=this.get(runId),entry=snapshot?.entries.find(e=>e.ref.pluginId===pluginId);if(!snapshot||!entry)fail("CONFLICT");
      this.installations.assertGrant(snapshot.initiatorUserId,pluginId,entry.installationGrantGeneration);return entry;
    });
  }
  release(runId:string):void {
    this.registry.transaction(()=>{
      const snapshot=this.row(runId);if(!snapshot||snapshot.released_at!==null)return;
      const resource=this.db.query("SELECT 1 FROM personal_requests q JOIN personal_runtime_slots s ON s.request_id=q.request_id AND s.user_id=q.user_id JOIN personal_runtime_claims c ON c.request_id=s.request_id AND c.generation=s.generation AND c.user_id=s.user_id WHERE q.request_id=? AND q.user_id=? AND s.phase='closed' AND c.phase='closed' AND c.closed_at IS NOT NULL").get(runId,snapshot.user_id);
      if(!resource || this.db.query("SELECT 1 FROM personal_process_intents WHERE (consumer_request_id=? OR request_id=?) AND closed_at IS NULL").get(runId,runId)
        || this.db.query("SELECT 1 FROM personal_provider_claims WHERE consumer_request_id=? AND released_at IS NULL").get(runId)
        || this.db.query("SELECT 1 FROM personal_provider_claims WHERE user_id=? AND purpose='operation' AND consumer_request_id IS NULL AND released_at IS NULL").get(snapshot.user_id)
        || this.db.query("SELECT 1 FROM personal_process_intents i JOIN personal_provider_claims c ON c.ticket=i.ticket WHERE c.user_id=? AND i.consumer_request_id IS NULL AND i.request_id IS NULL AND i.closed_at IS NULL AND json_extract(i.snapshot_json,'$.kind')='exec'").get(snapshot.user_id))fail("CONFLICT");
      new PluginReferences(this.registry).releasePluginRefs({kind:"run",id:runId});
      this.db.query("UPDATE personal_plugin_snapshots SET released_at=? WHERE request_id=? AND released_at IS NULL").run(Date.now(),runId);
    });
  }
}
