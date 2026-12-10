import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { readManagedModelBindings } from "../accounts/provision-connection.ts";
import { isAcpModelId } from "../personal/acp-models.ts";

/**
 * Stored in an Agent's `modelId` when the creator did not name a model: the Agent follows
 * the platform's shared default and resolves it afresh at dispatch time. It is never a
 * Runtime catalog id, so a default change takes effect on the next run.
 */
export const PLATFORM_DEFAULT_MODEL_ID = "platform:default";

/** Called inside the same SQLite write transaction fenced by root removal. */
export function assertManagedModelSelection(
  root: string,
  selection: {
    kind?: string;
    modelId?: string | null;
    memoryModelId?: string | null;
    backupModelId?: string | null;
  },
) {
  // Tenant projections may lag behind the root. Only verified platform proxy
  // bindings are checked here; a private provider with matching names stays private.
  if(basename(dirname(root))==="users" && /^[a-f0-9-]{36}$/u.test(basename(root))){
    const platformRoot=dirname(dirname(root)),registry=join(platformRoot,"registry.sqlite");
    const ids=[!selection.kind||selection.kind==="local"?selection.modelId:null,selection.memoryModelId,selection.backupModelId];
    const bindings=readManagedModelBindings(root).filter(binding=>ids.includes(binding.modelId));
    // Private selections need no platform authority; account worker sandboxes
    // intentionally cannot open the platform registry or its credentials.
    if(bindings.length>0 && existsSync(registry)){
      const db=new Database(registry,{readonly:true});
      let registered=false;
      try{registered=!!db.query("SELECT name FROM sqlite_master WHERE name='app_users'").get()&&!!db.query("SELECT user_id FROM app_users WHERE user_id=?").get(basename(root));}finally{db.close();}
      if(registered){
        for(const binding of bindings){
          try{
            const source=JSON.parse(readFileSync(join(platformRoot,"provisions.json"),"utf8"));
            if(!source.providers.some((provider:{providerId:string;sharedModels:string[]})=>provider.providerId===binding.providerId&&provider.sharedModels.includes(binding.upstreamModel)))throw Error();
            if(selection.modelId===PLATFORM_DEFAULT_MODEL_ID&&selection.backupModelId===binding.modelId&&source.defaultModel?.providerId===binding.providerId&&source.defaultModel?.model===binding.upstreamModel)throw Error("platform_default_backup_collision");
          }catch(error){if(error instanceof Error&&error.message==="platform_default_backup_collision")throw error;throw Error("platform_model_unavailable");}
        }
      }
    }
  }
  if (selection.memoryModelId && isAcpModelId(selection.memoryModelId)) {
    throw Error("platform_model_unavailable");
  }
  if (!existsSync(join(root, "runtime/platform-model-projection.json"))) return;
  if (existsSync(join(root, "runtime/platform-model-migration.pending.json")))
    throw Error("platform_models_pending");
  try {
    const config = JSON.parse(
      readFileSync(join(root, "runtime/runtime-models.json"), "utf8"),
    );
    const provisions = JSON.parse(
      readFileSync(join(root, "provisions.json"), "utf8"),
    );
    for (const id of [
      // A local Agent that follows the platform default stores a sentinel, not a catalog id.
      // Local ACP runtime models (`acp:<preset>`) are resolved at dispatch time in host-env mode.
      !selection.kind || selection.kind === "local"
        ? selection.modelId === PLATFORM_DEFAULT_MODEL_ID || (selection.modelId && isAcpModelId(selection.modelId))
          ? null
          : selection.modelId
        : null,
      selection.memoryModelId,
      selection.backupModelId && isAcpModelId(selection.backupModelId) ? null : selection.backupModelId,
    ]) {
      if (!id) continue;
      const model = config.catalog?.[id];
      if (
        !model ||
        !provisions.providers.some(
          (p: { providerId: string; models: string[] }) =>
            p.providerId === model.provider &&
            p.models.includes(model.model ?? model.upstream_model),
        )
      )
        throw Error();
    }
  } catch {
    throw Error("platform_model_unavailable");
  }
}
