import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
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
export function readPlatformModelSyncStatus(
  root: string,
): PlatformModelSyncStatus {
  return (
    readState(root)?.status ?? {
      state: "unmanaged",
      desiredRevision: "",
      appliedRevision: null,
    }
  );
}
export async function withPlatformModelLock<T>(
  root: string,
  operation: () => Promise<T>,
): Promise<T> {
  mkdirSync(join(root, "runtime"), { recursive: true, mode: 0o700 });
  const lock = join(root, "runtime/platform-model-projection.lock"),
    token = randomUUID(),
    deadline = Date.now() + 10000;
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      writeFileSync(
        join(lock, "owner"),
        JSON.stringify({ pid: process.pid, token }),
        { mode: 0o600 },
      );
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        const owner = JSON.parse(readFileSync(join(lock, "owner"), "utf8"));
        try {
          process.kill(owner.pid, 0);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ESRCH") {
            const displaced = `${lock}.${token}`;
            renameSync(lock, displaced);
            rmSync(displaced, { recursive: true, force: true });
            continue;
          }
        }
      } catch {}
      if (Date.now() > deadline) throw Error("platform_model_lock_busy");
      await Bun.sleep(10);
    }
  }
  try {
    return await operation();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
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
        for (const r of db
          .query(
            `SELECT agent_id,model_id${memory ? ",memory_model_id" : ""} FROM agents WHERE enabled=1`,
          )
          .all() as Record<string, string>[]) {
          for (const modelId of [r.model_id, r.memory_model_id])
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
  const runtime = join(root, "runtime/coding.sqlite3");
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
  const s = readState(root);
  if (!s) throw Error("platform_models_unmanaged");
  const plan = planPlatformModels({
    snapshot: s.seed,
    provisions: payload,
    references,
  });
  if (plan.registerProviders.length) throw Error("platform_model_in_use");
  const catalog = Object.fromEntries(
    plan.bindings.map((b) => [b.modelId, b.entry]),
  );
  const providers = Object.fromEntries(
    payload.providers.map((p) => [
      p.providerId,
      {
        label: p.label,
        base_url: p.baseUrl,
        api_key: p.apiKey,
        api_format: p.apiFormat,
        ...(p.requestProfile ? { request_profile: p.requestProfile } : {}),
      },
    ]),
  );
  return {
    catalog,
    providers,
    revision: canonicalDigest({ catalog, providers }),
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
    let desiredRevision = "";
    let appliedRevision: string | null = null;
    try {
      const projection = build(
        input.root,
        readProvisionsRoot(input.root),
        input.references,
      );
      desiredRevision = projection.revision;
      const dispatch =
        input.runtimeConfig ?? localPlatformRuntimeConfig(input.root);
      const current = await dispatch(
        "runtime.config.platform_projection_status",
      );
      appliedRevision =
        typeof current.revision === "string" ? current.revision : null;
      const ack = await dispatch("runtime.config.apply_platform_projection", {
        ...projection,
        expected_revision: appliedRevision,
      });
      if (ack.revision !== desiredRevision)
        throw Error("platform_model_ack_mismatch");
      state.seed = {
        providers: Object.fromEntries(
          Object.keys(projection.providers).map((id) => [id, {}]),
        ),
        catalog: projection.catalog,
      };
      state.status = {
        state: "applied",
        desiredRevision,
        appliedRevision: desiredRevision,
      };
    } catch {
      state.status = {
        state: "pending",
        desiredRevision,
        appliedRevision,
        code: "platform_models_pending",
      };
    }
    save(input.root, state);
    return state.status;
  };
  return input.locked
    ? operation()
    : withPlatformModelLock(input.root, operation);
}
export async function assertPlatformModelsReady(
  root: string,
  runtimeConfig?: RuntimeConfigDispatch,
) {
  if (!readState(root)) return;
  const status = await syncPlatformModels({
    root,
    references: readPlatformModelReferences(root),
    ...(runtimeConfig ? { runtimeConfig } : {}),
  });
  if (status.state !== "applied") throw Error("platform_models_pending");
}
