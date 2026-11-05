import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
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
import { readProvisionsRoot, type VoxLoomProvisions } from "./provisions.ts";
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
  const paths = [
    join(root, "registry.sqlite"),
    join(root, "runtime/coding/coding.sqlite3"),
  ];
  const workspaces = join(root, "workspaces");
  if (existsSync(workspaces))
    for (const entry of readdirSync(workspaces, { withFileTypes: true }))
      if (entry.isDirectory())
        paths.push(join(workspaces, entry.name, "workspace.sqlite"));
  const releases: Array<() => void> = [];
  try {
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
            Number(r.enabled) === 1 && (!kind || r.kind === "local") ? r.model_id : null,
            Number(r.enabled) === 1 ? r.memory_model_id : null,
            r.backup_model_id,
          ])
            if (modelId) refs.push({ modelId, kind: "agent", id: r.agent_id! });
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
      if (
        db
          .query("SELECT name FROM sqlite_master WHERE name='coding_sessions'")
          .get()
      )
        for (const r of db
          .query("SELECT session_id,payload FROM coding_sessions")
          .all() as { session_id: string; payload: string }[]) {
          const s = JSON.parse(r.payload);
          if (s.default_model_id)
            refs.push({
              modelId: s.default_model_id,
              kind: "session",
              id: r.session_id,
            });
        }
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
    } finally {
      db.close();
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
      for (const key of [
        "api_format",
        "api_format_source",
        "capabilities",
        "capability_checks",
        "coding_ready",
        "supports_vision",
        "compatibility",
        "compatibility_sources",
      ]) {
        if (Object.hasOwn(current, key))
          row[key] = structuredClone(current[key]);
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
  if (readState(root)) build(root, payload, references);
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
