import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  effectiveDefaultModel, PROVISIONS_FILE, provisionsWritten, readProvisionsRoot, withSharedProvider, writeProvisionsRoot,
  type DefaultModelProvision, type ProviderProvisionInput, type VoxLoomProvisions,
} from "./provisions.ts";

const PROVISIONS_LOCK_WAIT_MS = 5_000;
const PROVISIONS_LOCK_STALE_MS = 10_000;

export interface ProvisionMutationSuccess {
  status: 200;
  payload: VoxLoomProvisions;
}

export interface ProvisionMutationFailure<T> {
  status: number;
  failure: T;
}

export type ProvisionMutation<T> = ProvisionMutationSuccess | ProvisionMutationFailure<T>;

/**
 * Read-modify-write the root provisions file under an exclusive lock so the
 * CLI and the console server cannot clobber each other's revisions.
 */
async function mutateProvisionsRootUncoordinated<T>(
  root: string,
  mutate: (current: VoxLoomProvisions) => ProvisionMutation<T> | Promise<ProvisionMutation<T>>,
): Promise<ProvisionMutation<T>> {
  const lockPath = join(root, `${PROVISIONS_FILE}.lock`);
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const token = `${process.pid}.${randomUUID()}`;
  const deadline = Date.now() + PROVISIONS_LOCK_WAIT_MS;
  for (;;) {
    try {
      writeFileSync(lockPath, `${token}\n`, { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() > deadline) {
        throw new Error("VoxLoom provisions file is locked by another process");
      }
      let stale = false;
      try {
        stale = Date.now() - statSync(lockPath).mtimeMs > PROVISIONS_LOCK_STALE_MS;
      } catch {
        stale = true;
      }
      let taken = false;
      if (stale) {
        // Atomic takeover: rename over the lock, then confirm our token won.
        const temporary = `${lockPath}.${process.pid}.${randomUUID()}.tmp`;
        try {
          writeFileSync(temporary, `${token}\n`, { mode: 0o600 });
          renameSync(temporary, lockPath);
          taken = readFileSync(lockPath, "utf8").trim() === token;
        } catch {
          // Another writer raced us; retry below.
        }
        if (!taken) {
          try { unlinkSync(temporary); } catch { /* already renamed or gone */ }
        }
      }
      if (taken) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  try {
    const result = await mutate(readProvisionsRoot(root));
    if ("payload" in result) writeProvisionsRoot(root, result.payload);
    return result;
  } finally {
    try {
      if (readFileSync(lockPath, "utf8").trim() === token) unlinkSync(lockPath);
    } catch { /* best effort */ }
  }
}

export async function mutateProvisionsRoot<T>(
  root: string,
  mutate: (current: VoxLoomProvisions) => ProvisionMutation<T>,
  references?: import("./platform-model-plan.ts").ModelReference[],
  options?: { locked?: boolean },
): Promise<ProvisionMutation<T | { code: string; references: import("./platform-model-plan.ts").ModelReference[] }>> {
  const sync = await import("./platform-model-sync.ts");
  if (sync.readPlatformModelSyncStatus(root).state === "unmanaged") return mutateProvisionsRootUncoordinated(root, mutate);
  const operation = async () => {
    if (existsSync(join(root,"runtime/platform-model-migration.pending.json"))) throw new Error("platform_models_pending");
    let release:()=>void=()=>{};
    let refs:import("./platform-model-plan.ts").ModelReference[]=[];
    try{
    const result = await mutateProvisionsRootUncoordinated<T | { code: string; references: typeof refs }>(root, async current => {
      release=await sync.acquirePlatformReferenceFence(root);
      refs=[...(references??[]),...sync.readPlatformModelReferences(root)];
      const change=mutate(current);
      if("payload" in change)try{sync.validatePlatformModelMutation(root,change.payload,refs);}
      catch(error){return {status:409,failure:{code:error instanceof Error&&error.message==="platform_default_backup_collision"?"platform_default_backup_collision":"platform_model_in_use",references:sync.affectedPlatformModelReferences(root,change.payload,refs)}};}
      return change;
    });
    if("payload" in result){await sync.syncPlatformModels({root,references:refs,locked:true,fenced:true});provisionsWritten();}
    return result;
    }finally{release();}
  };
  return options?.locked ? operation() : sync.withPlatformModelLock(root, operation);
}

export type AddSharedProviderResult =
  | { ok: true; created: boolean; defaultModelSet: boolean; defaultModel: DefaultModelProvision | null }
  | { ok: false; code: string; message: string };

/**
 * {@link withSharedProvider} under the provisions lock, the way the CLI and Console write: one mutation, then the platform model
 * projection when the data directory is managed. A failure never quotes the input (it can hold a key).
 */
export async function addSharedProviderRoot(root: string, provider: Omit<ProviderProvisionInput, "sharedModels">, options?: { initialOnly: true }): Promise<AddSharedProviderResult> {
  const outcome = { created: false, defaultModelSet: false };
  const result = await mutateProvisionsRoot(root, (current) => {
    if (options?.initialOnly === true && (effectiveDefaultModel(current) !== null || current.providers.some(item => item.providerId === provider.providerId))) {
      return { status: 400 as const, failure: { code: "model_already_configured", message: "A default model or this provider already exists. Refresh the model list." } };
    }
    try {
      const applied = withSharedProvider(current, provider);
      outcome.created = applied.created; outcome.defaultModelSet = applied.defaultModelSet;
      return { status: 200 as const, payload: applied.payload };
    } catch {
      return { status: 400 as const, failure: { code: "invalid_provider", message: "The provider was rejected: check the id, label, base URL and model ids." } };
    }
  });
  if (!("payload" in result)) {
    const failure = result.failure as { code?: unknown; message?: unknown };
    const code = typeof failure.code === "string" && /^[a-z0-9_]{1,64}$/u.test(failure.code) ? failure.code : "invalid_provider";
    return { ok: false, code, message: code === "platform_model_in_use" ? "A model that is still in use would be removed from this provider; nothing was changed."
      : typeof failure.message === "string" && code === "invalid_provider" ? failure.message.slice(0, 300) : "The provider could not be saved; nothing was changed." };
  }
  return { ok: true, ...outcome, defaultModel: readProvisionsRoot(root).defaultModel };
}
