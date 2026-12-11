import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { rpcServer } from "@aerie/agent-core";
import { canonicalDigest } from "../coding/canonical-digest.ts";
import {
  planPlatformModels,
  type ModelReference,
} from "./platform-model-plan.ts";
import { isSharedProvider, readProvisionsRoot, type VoxLoomProvisions } from "./provisions.ts";
import { tenantRegistryFile } from "../chat/directory.ts";
import { resolvePaths } from "./paths.ts";
import { readManagedModelBindings } from "../accounts/provision-connection.ts";
import { Registry } from "../storage/registry.ts";

function tenantRegistryPaths(root:string, initialize=false):string[]{
  const path=join(root,"registry.sqlite");
  if(!existsSync(path))return [];
  const db=new Database(path,{readonly:true});
  try{
    if(!db.query("SELECT name FROM sqlite_master WHERE name='app_users'").get())return [];
    return (db.query("SELECT user_id FROM app_users").all() as {user_id:string}[]).flatMap(row=>{
      if(tenantRegistryFile(resolvePaths(root),row.user_id)===path)return [];
      if(initialize && /^[a-f0-9-]{36}$/u.test(row.user_id)){
        const users=join(root,"users"),tenant=join(users,row.user_id),candidate=join(tenant,"registry.sqlite");
        if(!existsSync(candidate)){
          for(const directory of [users,tenant])if(existsSync(directory)&&lstatSync(directory).isSymbolicLink())throw Error("platform_model_tenant_path_unsafe");
          Registry.open(candidate).close();
        }
      }
      const file=tenantRegistryFile(resolvePaths(root),row.user_id);
      return file && file!==path ? [file] : [];
    });
  }finally{db.close();}
}
export type RuntimeConfigDispatch = (
  method: string,
  params?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;
export interface PlatformModelSyncStatus {
  state: "unmanaged" | "applied" | "pending" | "failed";
  desiredRevision: string;
  appliedRevision: string | null;
  code?: string;
  processAdoption?: { state: "verified" | "unverified"; roles: string[] };
}
interface State {
  enabled: true;
  seed: Record<string, unknown>;
  status: PlatformModelSyncStatus;
}
const statePath = (root: string) =>
  join(root, "runtime/platform-model-projection.json");
function readState(root: string): State | null {
  if (!existsSync(statePath(root))) return null;
  try {
    const s = JSON.parse(readFileSync(statePath(root), "utf8"));
    if (s.enabled !== true || !s.seed || !s.status) throw Error();
    return s;
  } catch {
    throw Error("platform_model_state_invalid");
  }
}
function save(root: string, state: State) {
  mkdirSync(join(root, "runtime"), { recursive: true, mode: 0o700 });
  const tmp = `${statePath(root)}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, statePath(root));
}
export function enablePlatformModelProjection(
  root: string,
  seed: Record<string, unknown>,
) {
  if (process.env.VOXLOOM_ACCOUNT_WORKER === "1")
    throw Error("platform_root_required");
  if (readState(root)) return;
  save(root, {
    enabled: true,
    seed,
    status: { state: "pending", desiredRevision: "", appliedRevision: null },
  });
}
export function recordPlatformModelAdoption(
  root: string,
  role: "serve" | "console",
  revision: string,
): void {
  const path = join(root, `runtime/platform-model-adoption-${role}.json`),
    tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(
    tmp,
    JSON.stringify({
      role,
      revision,
      pid: process.pid,
      observedAt: Date.now(),
    }),
    { mode: 0o600 },
  );
  renameSync(tmp, path);
}
export function readPlatformModelSyncStatus(
  root: string,
): PlatformModelSyncStatus {
  const status = readState(root)?.status ?? {
    state: "unmanaged",
    desiredRevision: "",
    appliedRevision: null,
  };
  const roles: string[] = [],
    pids = new Set<number>();
  if (status.state === "applied")
    for (const role of ["serve", "console"]) {
      try {
        const ack = JSON.parse(
          readFileSync(
            join(root, `runtime/platform-model-adoption-${role}.json`),
            "utf8",
          ),
        );
        if (
          ack.role !== role ||
          ack.revision !== status.appliedRevision ||
          Date.now() - ack.observedAt > 15000 ||
          Date.now() < ack.observedAt ||
          !Number.isSafeInteger(ack.pid) ||
          ack.pid <= 0 ||
          pids.has(ack.pid)
        )
          continue;
        process.kill(ack.pid, 0);
        pids.add(ack.pid);
        roles.push(role);
      } catch {}
    }
  return {
    ...status,
    processAdoption: {
      state: roles.length === 2 ? "verified" : "unverified",
      roles,
    },
  };
}
async function acquireSqliteLease(path: string): Promise<() => void> {
  const db = new Database(path, { create: true });
  chmodSync(path, 0o600);
  db.exec("PRAGMA busy_timeout=0");
  const deadline = Date.now() + 10000;
  try {
    for (;;) {
      try {
        db.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if (
          (error as { code?: string }).code !== "SQLITE_BUSY" ||
          Date.now() > deadline
        )
          throw Error("platform_model_lock_busy");
        await Bun.sleep(10);
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return () => {
    try {
      db.exec("ROLLBACK");
    } finally {
      db.close();
    }
  };
}
export async function withPlatformModelLock<T>(
  root: string,
  operation: () => Promise<T>,
): Promise<T> {
  mkdirSync(join(root, "runtime"), { recursive: true, mode: 0o700 });
  const release = await acquireSqliteLease(
    join(root, "runtime/platform-model-projection.lock.sqlite"),
  );
  try {
    return await operation();
  } finally {
    release();
  }
}
export async function acquirePlatformReferenceFence(
  root: string,
): Promise<() => void> {
  const releases: Array<() => void> = [];
  try {
  const registryPath=join(root,"registry.sqlite");
  if(existsSync(registryPath))releases.push(await acquireSqliteLease(registryPath));
  const paths = [
    join(root, "runtime/coding/coding.sqlite3"),
  ];
  for(const registry of tenantRegistryPaths(root,true)){
    paths.push(registry);
    const tenantRoot=join(registry,"..");
    paths.push(join(tenantRoot,"runtime/coding/coding.sqlite3"));
    const workspaces=join(tenantRoot,"workspaces");
    if(existsSync(workspaces))for(const entry of readdirSync(workspaces,{withFileTypes:true}))if(entry.isDirectory())paths.push(join(workspaces,entry.name,"workspace.sqlite"));
  }
  const workspaces = join(root, "workspaces");
  if (existsSync(workspaces))
    for (const entry of readdirSync(workspaces, { withFileTypes: true }))
      if (entry.isDirectory())
        paths.push(join(workspaces, entry.name, "workspace.sqlite"));
    for (const path of paths.filter(existsSync).sort())
      releases.push(await acquireSqliteLease(path));
  } catch (error) {
    for (const release of releases.reverse()) release();
    throw error;
  }
  return () => {
    for (const release of releases.reverse()) release();
  };
}
/** References invalidated by this mutation, rather than every configured model. */
export function affectedPlatformModelReferences(root: string, payload: VoxLoomProvisions, references: ModelReference[]) {
  const catalog = JSON.parse(readFileSync(join(root, "runtime/runtime-models.json"), "utf8")).catalog ?? {};
  return references.filter(ref => {
    const entry = catalog[ref.modelId];
    return !entry || !payload.providers.some(p => p.providerId === entry.provider && p.models.includes(entry.model ?? entry.upstream_model));
  });
}
export function readPlatformModelReferences(root: string): ModelReference[] {
  const refs: ModelReference[] = [];
  const path = join(root, "registry.sqlite");
  if (existsSync(path)) {
    const db = new Database(path, { readonly: true });
    try {
      const table = (n: string) =>
        !!db
          .query("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
          .get(n);
      if (table("agents")) {
        const cols = db.query("PRAGMA table_info(agents)").all() as {
          name: string;
        }[];
        const memory = cols.some((c) => c.name === "memory_model_id");
        const backup = cols.some((c) => c.name === "backup_model_id");
        const kind = cols.some((c) => c.name === "kind");
        for (const r of db
          .query(
            `SELECT agent_id,model_id,enabled${kind ? ",kind" : ""}${memory ? ",memory_model_id" : ""}${backup ? ",backup_model_id" : ""} FROM agents`,
          )
          .all() as Record<string, string>[]) {
          for (const modelId of [
            (!kind || r.kind === "local") && r.model_id !== "platform:default" ? r.model_id : null,
            r.memory_model_id,
            r.backup_model_id,
          ])
            if (modelId) refs.push({ modelId, kind: "agent", id: r.agent_id! });
          if(r.model_id==="platform:default" && r.backup_model_id)refs.push({modelId:r.backup_model_id,kind:"agent",id:r.agent_id!,defaultFollowerBackup:true});
        }
      }
      if(table("installations") && table("agent_revisions")) {
        const cols = db.query("PRAGMA table_info(installations)").all() as {name:string}[];
        if(cols.some(c=>c.name==="pinned_agent_revision")) {
          const revisions=db.query("SELECT i.installation_id,r.* FROM installations i JOIN agent_revisions r ON r.agent_id=i.agent_id AND r.revision=i.pinned_agent_revision WHERE i.agent_revision_policy='pinned'").all() as Record<string,unknown>[];
          for(const revision of revisions)for(const field of ["model_id","memory_model_id","backup_model_id"]){
            if(field==="model_id" && revision.kind!==undefined && revision.kind!=="local")continue;
            const modelId=revision[field];
            if(typeof modelId==="string" && modelId!=="platform:default")refs.push({modelId,kind:"pinned_agent_revision",id:String(revision.installation_id)});
            if(field==="backup_model_id" && typeof modelId==="string" && revision.model_id==="platform:default")refs.push({modelId,kind:"pinned_agent_revision",id:String(revision.installation_id),defaultFollowerBackup:true});
          }
        }
      }
    } finally {
      db.close();
    }
  }
  const workspaces = join(root, "workspaces");
  if (existsSync(workspaces))
    for (const dir of readdirSync(workspaces, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const path = join(workspaces, dir.name, "workspace.sqlite");
      if (!existsSync(path)) continue;
      const db = new Database(path, { readonly: true });
      try {
        const table = (n: string) =>
          !!db.query("SELECT name FROM sqlite_master WHERE name=?").get(n);
        if (table("coding_tasks"))
          for (const r of db
            .query(
              "SELECT task_id,agent_snapshot_json FROM coding_tasks WHERE status NOT IN ('completed','failed','cancelled')",
            )
            .all() as { task_id: string; agent_snapshot_json: string }[]) {
            const snapshot = JSON.parse(r.agent_snapshot_json);
            if (typeof snapshot.backupModelId === "string") refs.push({ modelId: snapshot.backupModelId, kind: "queued_attempt", id: r.task_id });
            if (typeof snapshot.memoryModelId === "string") refs.push({ modelId: snapshot.memoryModelId, kind: "queued_attempt", id: r.task_id });
            if (!snapshot.modelId)
              throw Error("platform_model_reference_missing");
            refs.push({
              modelId: snapshot.modelId,
              kind: "queued_attempt",
              id: r.task_id,
            });
          }
        if (table("coding_task_attempts")) {
          const active = db
            .query(
              "SELECT attempt_id FROM coding_task_attempts WHERE status NOT IN ('completed','failed','cancelled')",
            )
            .all() as { attempt_id: string }[];
          if (active.length) {
            const config = JSON.parse(
              readFileSync(join(root, "runtime/runtime-models.json"), "utf8"),
            );
            for (const attempt of active)
              for (const modelId of Object.keys(config.catalog ?? {}))
                refs.push({
                  modelId,
                  kind: "queued_attempt",
                  id: attempt.attempt_id,
                });
          }
        }
      } finally {
        db.close();
      }
    }
  const runtime = join(root, "runtime/coding/coding.sqlite3");
  if (existsSync(runtime)) {
    const db = new Database(runtime, { readonly: true });
    try {
      // Session defaults are historical hints. VoxLoom supplies the Agent's
      // current model on each new Run; only unfinished Runs/Loops pin a model.
      if (
        db
          .query("SELECT name FROM sqlite_master WHERE name='coding_runs'")
          .get()
      ) {
        for (const row of db
          .query("SELECT run_id,payload FROM coding_runs")
          .all() as { run_id: string; payload: string }[]) {
          const run = JSON.parse(row.payload);
          if (
            ![
              "completed",
              "partial",
              "failed",
              "cancelled",
              "interrupted",
            ].includes(run.status) &&
            run.model_id
          ) {
            refs.push({
              modelId: run.model_id,
              kind: "queued_attempt",
              id: row.run_id,
            });
            if (typeof run.backup_model_id === "string") refs.push({ modelId: run.backup_model_id, kind: "queued_attempt", id: row.run_id });
          }
        }
      }
      if(db.query("SELECT name FROM sqlite_master WHERE name='journal_projections'").get()){
        for(const row of db.query("SELECT kind,entity_id,payload FROM journal_projections WHERE kind IN ('session_loop','session_loop_v2')").all() as {kind:string;entity_id:string;payload:string}[]){
          const loop=JSON.parse(row.payload), status=loop.status??loop.state?.status;
          if(!["active","paused"].includes(status) && !(row.kind==="session_loop_v2"&&status==="failed"))continue;
          const template=loop.run_template;
          const ids=[template?.request?.model_id,template?.request?.backup_model_id,template?.model_id];
          // V2 retains host execution selections only in memory. Its owning host must stop
          // or rebuild the Loop before a catalog removal can safely change its defaults.
          if(row.kind==="session_loop_v2"){
            const config=JSON.parse(readFileSync(join(root,"runtime/runtime-models.json"),"utf8"));
            ids.push(...Object.keys(config.catalog??{}));
          }
          for(const modelId of new Set(ids))if(typeof modelId==="string"&&modelId)refs.push({modelId,kind:"queued_attempt",id:row.entity_id});
        }
      }
    } finally {
      db.close();
    }
  }
  const tenantPaths=tenantRegistryPaths(root);
  if(tenantPaths.length && existsSync(join(root,"runtime/runtime-models.json"))){
    const source=readProvisionsRoot(root);
    const config=JSON.parse(readFileSync(join(root,"runtime/runtime-models.json"),"utf8"));
    const catalog=config.catalog??{};
    for(const path of tenantPaths){
      const tenantRoot=join(path,".."),managed=readManagedModelBindings(tenantRoot);
      const aliases=new Map<string,string>();
      for(const entry of managed){
        const binding=Object.keys(catalog).find(key=>catalog[key].provider===entry.providerId&&(catalog[key].model??catalog[key].upstream_model)===entry.upstreamModel);
        if(binding)aliases.set(entry.modelId,binding);
      }
      for(const ref of readPlatformModelReferences(tenantRoot)){
        const mapped=aliases.get(ref.modelId);
        if(!mapped)continue;
        const entry=catalog[mapped];
        if(entry && source.providers.some(p=>p.providerId===entry.provider&&p.models.includes(entry.model??entry.upstream_model)))refs.push({modelId:mapped,kind:"tenant_agent",id:`${tenantRoot.split("/").pop()}/${ref.kind}/${ref.id}`,...(ref.defaultFollowerBackup?{defaultFollowerBackup:true}:{})});
      }
      // A platform:default follower has no fixed model binding. The reviewed
      // global-default selection moves it without editing its owner definition.
    }
  }
  return refs;
}
function build(
  root: string,
  payload: VoxLoomProvisions,
  references: ModelReference[],
) {
  const state = readState(root);
  if (!state) throw Error("platform_models_unmanaged");
  const plan = planPlatformModels({
    snapshot: state.seed,
    provisions: payload,
    references,
  });
  if (plan.registerProviders.length) throw Error("platform_model_in_use");
  const baseCatalog = Object.fromEntries(
    plan.bindings.map((b) => [b.modelId, b.entry]),
  );
  const catalog = structuredClone(baseCatalog);
  try {
    const path = join(root, "runtime/runtime-models.json"),
      live = existsSync(path)
        ? JSON.parse(readFileSync(path, "utf8"))
        : { catalog: {} };
    for (const [id, row] of Object.entries(catalog)) {
      const current = live.catalog?.[id];
      if (
        !current ||
        current.provider !== row.provider ||
        (current.model ?? current.upstream_model) !==
          (row.model ?? row.upstream_model)
      )
        continue;
      const providerProvision = payload.providers.find((p) => p.providerId === row.provider);
      const upstream = String(row.model ?? row.upstream_model ?? "");
      const declaredCaps = providerProvision?.modelCapabilities?.[upstream];
      for (const key of [
        "api_format",
        "api_format_source",
        "capabilities",
        "capability_checks",
        "coding_ready",
        "supports_vision",
        "supports_pdf",
        "compatibility",
        "compatibility_sources",
        "provider_limits",
        "default_limits",
        "limits",
        "context_window",
        "context_window_source",
      ]) {
        if (key === "supports_vision" && declaredCaps?.imageInput !== undefined) continue;
        if (key === "supports_pdf" && declaredCaps?.pdfInput !== undefined) continue;
        if (key === "capabilities" && declaredCaps !== undefined) continue;
        if (key === "limits" && current.context_window_source === "explicit" && declaredCaps?.contextWindow === undefined) {
          if (current.limits && typeof current.limits === "object" && !Array.isArray(current.limits)) {
            const { context: _dropped, ...rest } = current.limits as Record<string, unknown>;
            if (Object.keys(rest).length > 0) row.limits = structuredClone(rest);
          }
          continue;
        }
        if (
          (key === "limits" || key === "context_window" || key === "context_window_source")
          && (declaredCaps?.contextWindow !== undefined || current.context_window_source === "explicit")
        ) {
          continue;
        }
        if (Object.hasOwn(current, key))
          row[key] = structuredClone(current[key]);
      }
      if (declaredCaps !== undefined) {
        const currentCaps = Array.isArray(current.capabilities)
          ? current.capabilities.filter((item: unknown): item is string => typeof item === "string")
          : (Array.isArray(row.capabilities) ? row.capabilities.filter((item: unknown): item is string => typeof item === "string") : ["text_generation", "streaming", "tool_use"]);
        const nextCaps = currentCaps.filter((cap: string) => {
          if (declaredCaps.imageInput === false && (cap === "image_input" || cap === "vision")) return false;
          if (declaredCaps.pdfInput === false && (cap === "pdf_input" || cap === "pdf")) return false;
          return true;
        });
        if (declaredCaps.imageInput === true && !nextCaps.includes("image_input")) nextCaps.push("image_input");
        if (declaredCaps.pdfInput === true && !nextCaps.includes("pdf_input")) nextCaps.push("pdf_input");
        row.capabilities = nextCaps;
        if (declaredCaps.imageInput !== undefined) row.supports_vision = declaredCaps.imageInput;
        if (declaredCaps.pdfInput !== undefined) row.supports_pdf = declaredCaps.pdfInput;
        if (declaredCaps.contextWindow !== undefined) {
          const existingLimits = row.limits && typeof row.limits === "object" && !Array.isArray(row.limits)
            ? structuredClone(row.limits as Record<string, unknown>)
            : (current.limits && typeof current.limits === "object" && !Array.isArray(current.limits)
              ? structuredClone(current.limits as Record<string, unknown>)
              : {});
          row.limits = { ...existingLimits, context: declaredCaps.contextWindow };
          row.context_window = declaredCaps.contextWindow;
          row.context_window_source = "explicit";
        }
      }
    }
  } catch {
    throw Error("platform_model_source_invalid");
  }
  const providers = Object.fromEntries(
    payload.providers.map((p) => [
      p.providerId,
      {
        ...(p.runtimeSettings ?? {}),
        label: p.label,
        base_url: p.baseUrl,
        api_key: p.apiKey,
        api_format: p.apiFormat,
        ...(p.requestProfile ? { request_profile: p.requestProfile } : {}),
      },
    ]),
  );
  return {
    providers,
    catalog,
    revision: canonicalDigest({ providers, catalog: baseCatalog }),
    seed: {
      providers: Object.fromEntries(
        Object.keys(providers).map((id) => [id, {}]),
      ),
      catalog: baseCatalog,
    },
  };
}
export function validatePlatformModelMutation(
  root: string,
  payload: VoxLoomProvisions,
  references: ModelReference[],
) {
  validatePlatformDefaultBackupSelection(root,payload,references);
  if (readState(root)) build(root, payload, references);
}
export function validatePlatformDefaultBackupSelection(root:string,payload:VoxLoomProvisions,references:ModelReference[]){
  if(payload.defaultModel===null)return;
  const catalog=JSON.parse(readFileSync(join(root,"runtime/runtime-models.json"),"utf8")).catalog??{};
  const selection=payload.defaultModel;
  if(references.some(ref=>ref.defaultFollowerBackup&&catalog[ref.modelId]?.provider===selection.providerId&&(catalog[ref.modelId]?.model??catalog[ref.modelId]?.upstream_model)===selection.model))throw Error("platform_default_backup_collision");
}
export const localPlatformRuntimeConfig =
  (root: string): RuntimeConfigDispatch =>
  async (method, params = {}) => {
    if (method === "runtime.config.platform_projection_status")
      return rpcServer.platformModelProjectionStatus(join(root, "runtime"));
    if (method === "runtime.config.apply_platform_projection")
      return rpcServer.applyPlatformModelProjection(
        join(root, "runtime"),
        params,
      );
    throw Error("platform_model_invalid_method");
  };
export async function syncPlatformModels(input: {
  root: string;
  runtimeConfig?: RuntimeConfigDispatch;
  references: ModelReference[];
  locked?: boolean;
  allowMigration?: boolean;
  fenced?: boolean;
}): Promise<PlatformModelSyncStatus> {
  const operation = async () => {
    const state = readState(input.root);
    if (!state) return readPlatformModelSyncStatus(input.root);
    if (process.env.VOXLOOM_ACCOUNT_WORKER === "1")
      throw Error("platform_root_required");
    if (
      existsSync(
        join(input.root, "runtime/platform-model-migration.pending.json"),
      ) &&
      !input.allowMigration
    ) {
      state.status = {
        ...state.status,
        state: "pending",
        code: "platform_models_pending",
      };
      save(input.root, state);
      return state.status;
    }
    const release = input.fenced
      ? () => {}
      : await acquirePlatformReferenceFence(input.root);
    let desiredRevision = "";
    let appliedRevision: string | null = null;
    try {
      const projection = build(input.root, readProvisionsRoot(input.root), [
        ...input.references,
        ...readPlatformModelReferences(input.root),
      ]);
      desiredRevision = projection.revision;
      // Persist desired bindings before publication; a lost ACK must not make
      // a newly visible model impossible to recover.
      state.seed = projection.seed;
      state.status = { state: "pending", desiredRevision, appliedRevision };
      save(input.root, state);
      const dispatch =
        input.runtimeConfig ?? localPlatformRuntimeConfig(input.root);
      const current = await dispatch(
        "runtime.config.platform_projection_status",
      );
      appliedRevision =
        typeof current.revision === "string" ? current.revision : null;
      const ack =
        appliedRevision === desiredRevision
          ? current
          : await dispatch("runtime.config.apply_platform_projection", {
              providers: projection.providers,
              catalog: projection.catalog,
              revision: projection.revision,
              expected_revision: appliedRevision,
            });
      if (ack.revision !== desiredRevision)
        throw Error("platform_model_ack_mismatch");
      state.seed = projection.seed;
      state.status = {
        state: "applied",
        desiredRevision,
        appliedRevision: desiredRevision,
      };
    } catch (error) {
      const safeCode =
        error instanceof Error &&
        /^(platform_[a-z_]+|invalid_platform_projection)$/.test(error.message)
          ? error.message
          : "platform_models_pending";
      state.status = {
        state: "pending",
        desiredRevision,
        appliedRevision,
        code: safeCode,
      };
    }
    try {
      save(input.root, state);
      return readPlatformModelSyncStatus(input.root);
    } finally {
      release();
    }
  };
  return input.locked
    ? operation()
    : withPlatformModelLock(input.root, operation);
}
export async function assertPlatformModelsReady(
  root: string,
  runtimeConfig?: RuntimeConfigDispatch,
) {
  const state = readState(root);
  if (!state) return;
  if (
    !runtimeConfig &&
    state.status.state === "applied" &&
    !existsSync(join(root, "runtime/platform-model-migration.pending.json"))
  ) {
    const desired = build(root, readProvisionsRoot(root), []).revision;
    if (
      desired === state.status.appliedRevision &&
      rpcServer.platformModelProjectionStatus(join(root, "runtime"))
        .revision === desired
    )
      return;
  }
  const status = await syncPlatformModels({
    root,
    references: readPlatformModelReferences(root),
    ...(runtimeConfig ? { runtimeConfig } : {}),
  });
  if (status.state !== "applied") throw Error("platform_models_pending");
}

/**
 * A root whose models were never put under platform projection (every fresh `voxloom up`) has no one writing `runtime/runtime-models.json` for the console's
 * in-process Runtime, so a completion made on the console side (the Dream's judge, memory extraction, summaries) could not name any model the owner added through
 * `add_model_provider`; only the supervised executor got the catalog (over its link, from `buildExecutorModelConfig`). This puts the same models, with the real
 * provider address and key (the in-process Runtime calls the provider itself), into the Runtime's data directory, and again after every provisions write.
 * Managed roots are left to {@link syncPlatformModels}. Nothing is written when there is no shared model, so a hand-made catalog is never replaced by an empty one.
 */
export async function syncUnmanagedRuntimeModels(root: string): Promise<"applied" | "unchanged" | "skipped"> {
  if (process.env.VOXLOOM_ACCOUNT_WORKER === "1" || readState(root)) return "skipped";
  const provisions = readProvisionsRoot(root);
  const shared = new Set(provisions.providers.filter(provider => isSharedProvider(provider)).map(provider => provider.providerId));
  if (shared.size === 0) return "skipped";
  const { buildExecutorModelConfig } = await import("../executor/link-server.ts");
  const catalog = structuredClone(buildExecutorModelConfig(root).runtimeModels.catalog) as Record<string, Record<string, unknown>>;
  const providers = Object.fromEntries(provisions.providers.filter(provider => shared.has(provider.providerId)).map(provider => [provider.providerId, {
    ...(provider.runtimeSettings ?? {}), label: provider.label, base_url: provider.baseUrl, api_key: provider.apiKey, api_format: provider.apiFormat,
    ...(provider.requestProfile ? { request_profile: provider.requestProfile } : {}),
  }]));
  const dir = join(root, "runtime");
  const status = rpcServer.platformModelProjectionStatus(dir);
  const current = typeof status.revision === "string" ? status.revision : null;
  const revision = canonicalDigest({ providers, catalog });
  if (current === revision) return "unchanged";
  const ack = await rpcServer.applyPlatformModelProjection(dir, { providers, catalog, revision, expected_revision: current });
  if (ack.revision !== revision) throw Error("platform_model_ack_mismatch");
  return "applied";
}
