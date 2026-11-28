import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { z } from "zod";
import { declaredFormatMismatch, declaredReasoningSchema, type DeclaredReasoning } from "./reasoning-declaration.ts";
import {
  declaredModelCapabilitiesSchema,
  normalizeDeclaredModelCapabilities,
  type DeclaredModelCapabilities,
} from "./capability-declaration.ts";
import {
  imagegenProviderProvisionSchema,
  normalizeImagegenProviderInput,
  presentImagegenProvider,
  type DefaultImagegenProvision,
  type ImagegenAdapterKind,
  type ImagegenProviderProvision,
  type ImagegenProviderProvisionDTO,
  type ImagegenProviderProvisionInput,
  type ImagegenProvisionsDTO,
  type ImagegenQuality,
} from "./imagegen-provisions.ts";
import { llmGateway } from "@aerie/agent-core";

export {
  IMAGEGEN_ADAPTERS,
  IMAGEGEN_QUALITIES,
  type DefaultImagegenProvision,
  type ImagegenAdapterKind,
  type ImagegenProviderProvision,
  type ImagegenProviderProvisionDTO,
  type ImagegenProviderProvisionInput,
  type ImagegenProvisionsDTO,
  type ImagegenQuality,
} from "./imagegen-provisions.ts";

import type { VoxLoomPaths } from "./paths.ts";
import {
  decodeKnowledgeProvisionSource,
  knowledgeProvisionSourceSchema,
  type KnowledgeProvisionSource,
} from "../knowledge/knowledge-provision-source.ts";

export const PROVISIONS_FILE = "provisions.json";
export const PROVISIONS_STATE_FILE = "provisions-state.json";

const modelIdSchema = z.string().trim().min(1).max(200);

// Platform-wide fallback for Agent creation: a shared model tenants may use
// when the request does not name one. It carries no endpoint or key.

// Provider IDs become proxy route segments and runtime provider IDs, so the
// charset stays inside what both surfaces accept without escaping.
const providerIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u);

const defaultModelSchema = z
  .object({
    providerId: providerIdSchema,
    model: modelIdSchema,
  })
  .strict();

const runtimeProviderSettingsSchema=z.object({
 chat_endpoint:z.string().min(1).optional(),responses_endpoint:z.string().min(1).optional(),messages_endpoint:z.string().min(1).optional(),
 timeout_seconds:z.number().positive().optional(),stream_timeout_seconds:z.number().positive().optional(),
}).strict();
/** A budget format declared on the wrong provider face is refused (the adapters would ignore it); the effort format keeps its old leniency. */
function refineDeclaredFormats(provider: { apiFormat: string; reasoning?: DeclaredReasoning | undefined }, context: z.RefinementCtx): void {
  for (const [model, profile] of Object.entries(provider.reasoning ?? {})) {
    if (profile.paramFormat === undefined) continue;
    const mismatch = declaredFormatMismatch(model, profile, provider.apiFormat);
    if (mismatch !== null) context.addIssue({ code: "custom", path: ["reasoning", model, "paramFormat"], message: mismatch });
  }
}
const providerProvisionSchema = z
  .object({
    providerId: providerIdSchema,
    label: z.string().trim().min(1).max(200),
    baseUrl: z.string().trim().min(1).max(2_000),
    apiKey: z.string().trim().max(4_096).default(""),
    apiFormat: z.enum(["openai", "openai-responses", "anthropic"]),
    requestProfile: z.enum(["standard", "opencode-zen", "opencode-go"]).optional(),
    runtimeSettings:runtimeProviderSettingsSchema.optional(),
    models: z.array(modelIdSchema).max(128).default([]),
    sharedModels: z.array(modelIdSchema).max(128).default([]),
    /** Operator-declared thinking control per upstream model name (see reasoning-declaration.ts); keys are registered models. */
    reasoning: declaredReasoningSchema.optional(),
    /** Operator-declared multimodal capabilities per upstream model name (see capability-declaration.ts). */
    modelCapabilities: declaredModelCapabilitiesSchema.optional(),
  })
  .strict()
  .superRefine(refineDeclaredFormats);

// Tenant copies never carry upstream endpoints or keys: account workers reach
// shared providers through the platform LLM proxy with a per-account token.
const sharedProviderProvisionSchema = z
  .object({
    providerId: providerIdSchema,
    label: z.string().trim().min(1).max(200),
    apiFormat: z.enum(["openai", "openai-responses", "anthropic"]),
    requestProfile: z.enum(["standard", "opencode-zen", "opencode-go"]).optional(),
    models: z.array(modelIdSchema).max(128).default([]),
    reasoning: declaredReasoningSchema.optional(),
    modelCapabilities: declaredModelCapabilitiesSchema.optional(),
  })
  .strict()
  .superRefine(refineDeclaredFormats);

const channelProvisionSchema = z
  .object({
    key: z.string().trim().min(1).max(128),
    displayName: z.string().trim().min(1).max(200),
    clientId: z.string().trim().min(1).max(500),
    robotCode: z.string().trim().min(1).max(500),
    clientSecret: z.string().trim().min(1).max(4_096),
  })
  .strict();

const knowledgeIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);
const kbIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u);
const uniqueStrings = (values: readonly string[]) => new Set(values).size === values.length;

// Root-only: the platform registry or a tenant hosts the KBs, and platform
// groups control distribution. Legacy disk sources are upgraded at the boundary.
const knowledgeProvisionFields = {
  knowledgeId: knowledgeIdSchema,
  label: z.string().trim().min(1).max(200),
  kbIds: z.array(kbIdSchema).min(1).max(64).refine(uniqueStrings, "kbIds must be unique"),
  groupIds: z.array(z.string().min(1).max(128)).max(64).refine(uniqueStrings, "groupIds must be unique"),
};
const knowledgeProvisionSchema = z.object({
  ...knowledgeProvisionFields,
  source: knowledgeProvisionSourceSchema,
}).strict();
const compatibleKnowledgeProvisionSchema = z.object({
  ...knowledgeProvisionFields,
  source: z.unknown().transform((value, context) => {
    try {
      return decodeKnowledgeProvisionSource(value);
    } catch {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid knowledge provision source" });
      return z.NEVER;
    }
  }),
}).strict();

// Per-account view: carries the account-scoped KnowLoom token. Never present in
// the root file or in any DTO.
const sharedKnowledgeProvisionSchema = z
  .object({
    knowledgeId: knowledgeIdSchema,
    label: z.string().trim().min(1).max(200),
    url: z.string().min(1).max(2_000),
    token: z.string().min(1).max(4_096),
    kbIds: z.array(kbIdSchema).min(1).max(64),
  })
  .strict();

const provisionsSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    revision: z.number().int().positive().default(1),
    providers: z.array(providerProvisionSchema).max(64).default([]),
    channels: z.array(channelProvisionSchema).max(64).default([]),
    knowledge: z.array(knowledgeProvisionSchema).max(64).default([]),
    defaultModel: defaultModelSchema.nullable().default(null),
    imagegenProviders: z.array(imagegenProviderProvisionSchema).max(32).default([]),
    defaultImagegen: defaultModelSchema.nullable().default(null),
  })
  .strict();

const compatibleProvisionsSchema = provisionsSchema.extend({
  knowledge: z.array(compatibleKnowledgeProvisionSchema).max(64).default([]),
});

const sharedProvisionsSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    revision: z.number().int().positive().default(1),
    providers: z.array(sharedProviderProvisionSchema).max(64).default([]),
    channels: z.array(channelProvisionSchema).max(64).default([]),
    knowledge: z.array(sharedKnowledgeProvisionSchema).max(64).default([]),
    defaultModel: defaultModelSchema.nullable().default(null),
  })
  .strict();

export type ProviderProvision = z.output<typeof providerProvisionSchema>;
export type SharedProviderProvision = z.output<typeof sharedProviderProvisionSchema>;
export type DefaultModelProvision = z.output<typeof defaultModelSchema>;

export interface ProviderProvisionInput {
  providerId: string;
  label: string;
  baseUrl: string;
  apiKey: string;
  apiFormat: "openai" | "openai-responses" | "anthropic";
  requestProfile?: "standard" | "opencode-zen" | "opencode-go" | undefined;
  runtimeSettings?:z.output<typeof runtimeProviderSettingsSchema> | undefined;
  models?: readonly string[];
  sharedModels?: readonly string[];
  /** Replaces the declarations when given (`{}` clears them); omitted keeps the existing ones of models that remain. */
  reasoning?: DeclaredReasoning | undefined;
  /** Replaces operator-declared multimodal capabilities when given (`{}` clears them); omitted keeps existing ones of models that remain. */
  modelCapabilities?: DeclaredModelCapabilities | undefined;
}
export type KnowledgeProvision = z.output<typeof knowledgeProvisionSchema>;
export type KnowledgeProvisionInput = Omit<KnowledgeProvision, "source"> & {
  source: KnowledgeProvisionSource | { accountId: string };
};
export type SharedKnowledgeProvision = z.output<typeof sharedKnowledgeProvisionSchema>;
export type ChannelProvision = z.output<typeof channelProvisionSchema>;
export type VoxLoomProvisions = z.output<typeof provisionsSchema>;
export type SharedVoxLoomProvisions = z.output<typeof sharedProvisionsSchema>;

// Callers that predate knowledge provisioning may omit the section; it defaults to [].
type WithOptionalKnowledge<T extends { knowledge: unknown }> = Omit<T, "knowledge"> & { knowledge?: T["knowledge"] };

export interface ProvisionsState {
  digest: string;
  appliedAt: string;
  errors: string[];
  providers: Record<string, {
    digest: string;
    models: string[];
    /** Tenant Runtime ID; absent in state written before provider aliasing. */
    runtimeProviderId?: string | undefined;
    /** Upstream model to tenant Runtime catalog ID; absent for old state. */
    modelIds?: Record<string, string> | undefined;
  }>;
  channels: Record<string, { digest: string; connectionId: string; retired: boolean }>;
}

export interface ProviderProvisionDTO {
  providerId: string;
  label: string;
  baseUrl: string;
  apiFormat: string;
  apiKeyConfigured: boolean;
  models: string[];
  sharedModels: string[];
  modelCapabilities?: DeclaredModelCapabilities;
}

export interface ChannelProvisionDTO {
  key: string;
  displayName: string;
  clientId: string;
  robotCode: string;
  clientSecretConfigured: boolean;
}

export interface KnowledgeDistributionDTO {
  authorizedAccounts: number;
  activeAccounts: number;
  pendingIssueAccounts: number;
  pendingRevokeCount: number;
  blockedReason?: string;
}

export interface KnowledgeProvisionDTO {
  knowledgeId: string;
  label: string;
  source: KnowledgeProvisionSource;
  kbIds: string[];
  groupIds: string[];
  distributedAccounts: number;
  /** Present on lifecycle-aware admin responses; omitted by legacy presenters. */
  distribution?: KnowledgeDistributionDTO;
}

export interface ProvisionsDTO {
  revision: number;
  providers: ProviderProvisionDTO[];
  channels: ChannelProvisionDTO[];
  knowledge: KnowledgeProvisionDTO[];
  defaultModel: DefaultModelProvision | null;
}

const stateSchema = z
  .object({
    digest: z.string().min(1),
    appliedAt: z.string().min(1),
    errors: z.array(z.string()).max(256),
    providers: z.record(
      z.string(),
      z.object({
        digest: z.string().min(1),
        models: z.array(z.string().min(1).max(200)).max(128).default([]),
        runtimeProviderId: providerIdSchema.optional(),
        modelIds: z.record(z.string(), z.string().min(1).max(128)).optional(),
      }).strict(),
    ),
    channels: z.record(
      z.string(),
      z.object({ digest: z.string().min(1), connectionId: z.string().min(1), retired: z.boolean().default(false) }).strict(),
    ),
  })
  .strict();

function invalid(): never {
  throw new Error("VoxLoom provisions file is invalid");
}

export function emptyProvisions(): VoxLoomProvisions {
  return provisionsSchema.parse({});
}

export function readProvisionsRoot(root: string): VoxLoomProvisions {
  const path = join(root, PROVISIONS_FILE);
  if (!existsSync(path)) return emptyProvisions();
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return invalid();
  }
  const parsed = compatibleProvisionsSchema.safeParse(payload);
  if (!parsed.success) return invalid();
  return parsed.data;
}

export function readProvisions(paths: VoxLoomPaths): VoxLoomProvisions {
  return readProvisionsRoot(paths.root);
}

export function readSharedProvisionsRoot(root: string): SharedVoxLoomProvisions {
  const path = join(root, PROVISIONS_FILE);
  if (!existsSync(path)) return sharedProvisionsSchema.parse({});
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return invalid();
  }
  const parsed = sharedProvisionsSchema.safeParse(payload);
  if (!parsed.success) return invalid();
  return parsed.data;
}

/** Existing internal fixtures may use the old source; persisted output is always canonical. */
export type ProvisionsWriteInput = Omit<VoxLoomProvisions, "knowledge" | "defaultModel" | "imagegenProviders" | "defaultImagegen"> & {
  knowledge?: KnowledgeProvisionInput[];
  defaultModel?: DefaultModelProvision | null;
  imagegenProviders?: ImagegenProviderProvision[];
  defaultImagegen?: DefaultImagegenProvision | null;
};
export type SharedProvisionsWriteInput = Omit<WithOptionalKnowledge<SharedVoxLoomProvisions>, "defaultModel"> & {
  defaultModel?: DefaultModelProvision | null;
};

const provisionsWriteListeners = new Set<() => void>();
/**
 * Tells `listener` after a provisions write of this process, and after the platform model projection that follows a coordinated
 * mutation. A hint only (the account event stream re-reads what `GET /models` answers): it runs after the write, never throws into it.
 */
export function onProvisionsWritten(listener: () => void): () => void {
  provisionsWriteListeners.add(listener);
  return () => { provisionsWriteListeners.delete(listener); };
}
function provisionsWritten(): void {
  for (const listener of [...provisionsWriteListeners]) { try { listener(); } catch { /* never reaches the writer */ } }
}

export function writeProvisionsRoot(root: string, payload: ProvisionsWriteInput): VoxLoomProvisions {
  const validated = compatibleProvisionsSchema.parse(payload);
  const path = join(root, PROVISIONS_FILE);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID().replaceAll("-", "")}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
  provisionsWritten();
  return validated;
}

export function writeSharedProvisionsRoot(
  root: string,
  payload: SharedProvisionsWriteInput,
): SharedVoxLoomProvisions {
  const validated = sharedProvisionsSchema.parse(payload);
  const path = join(root, PROVISIONS_FILE);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID().replaceAll("-", "")}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
  provisionsWritten();
  return validated;
}

export function writeProvisions(paths: VoxLoomPaths, payload: VoxLoomProvisions): VoxLoomProvisions {
  return writeProvisionsRoot(paths.root, payload);
}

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

export function isSharedProvider(provider: ProviderProvision | SharedProviderProvision): boolean {
  return "sharedModels" in provider
    ? provider.sharedModels.length > 0
    : provider.models.length > 0;
}

export function sharedProviderView(
  provider: ProviderProvision | SharedProviderProvision,
): SharedProviderProvision {
  const shared = "sharedModels" in provider ? provider.sharedModels : null;
  const visibleModels = shared === null
    ? [...provider.models]
    : provider.models.filter((model) => shared.includes(model));
  return {
    providerId: provider.providerId,
    label: provider.label,
    apiFormat: provider.apiFormat,
    requestProfile: "baseUrl" in provider
      ? llmGateway.resolveProviderRequestProfile({ base_url: provider.baseUrl, request_profile: provider.requestProfile })
      : llmGateway.resolveProviderRequestProfile({ request_profile: provider.requestProfile }),
    models: visibleModels,
    ...sharedReasoning(provider.reasoning, visibleModels),
    ...sharedCapabilities(provider.modelCapabilities, visibleModels),
  };
}

function sharedReasoning(reasoning: DeclaredReasoning | undefined, models: readonly string[]): { reasoning?: DeclaredReasoning } {
  const kept = Object.fromEntries(Object.entries(reasoning ?? {}).filter(([model]) => models.includes(model)));
  return Object.keys(kept).length === 0 ? {} : { reasoning: kept };
}

function sharedCapabilities(
  capabilities: DeclaredModelCapabilities | undefined,
  models: readonly string[],
): { modelCapabilities?: DeclaredModelCapabilities } {
  const kept = normalizeDeclaredModelCapabilities(capabilities, models);
  return Object.keys(kept).length === 0 ? {} : { modelCapabilities: kept };
}

export interface DistributeProvisionsOptions {
  accountId?: string;
  /** Per-account knowledge entitlements; absent means the account gets none. */
  knowledge?: (accountId: string) => SharedKnowledgeProvision[];
}

export function distributeProvisions(
  sourceRoot: string,
  targetRoot: string,
  options: DistributeProvisionsOptions = {},
): SharedVoxLoomProvisions {
  const source = readProvisionsRoot(sourceRoot);
  const knowledge = options.knowledge !== undefined && options.accountId !== undefined
    ? options.knowledge(options.accountId).map((entry) => ({ ...entry, kbIds: [...entry.kbIds] }))
    : [];
  return writeSharedProvisionsRoot(targetRoot, {
    schemaVersion: 1,
    revision: source.revision,
    providers: sharedProviderEntries(source),
    channels: source.channels.map((channel) => ({ ...channel })),
    knowledge,
    defaultModel: configuredDefaultModel(source),
  });
}

function sharedProviderEntries(
  payload: VoxLoomProvisions | SharedVoxLoomProvisions,
): SharedProviderProvision[] {
  return payload.providers
    .filter((provider) => isSharedProvider(provider))
    .map((provider) => sharedProviderView(provider));
}

/**
 * The default model an Agent creation may use right now: only the platform's explicitly
 * configured default, and only while its provider still shares that model. Provider
 * insertion order is never a selection algorithm, and a revoked share never resolves.
 */
export function effectiveDefaultModel(
  payload: VoxLoomProvisions | SharedVoxLoomProvisions,
): DefaultModelProvision | null {
  const configured = payload.defaultModel;
  if (configured === null) return null;
  return sharedProviderEntries(payload).some((provider) =>
    provider.providerId === configured.providerId && provider.models.includes(configured.model))
    ? { ...configured }
    : null;
}

/** The configured default only; an implicit newest-provider fallback is not persisted. */
function configuredDefaultModel(
  payload: VoxLoomProvisions | SharedVoxLoomProvisions,
): DefaultModelProvision | null {
  return effectiveDefaultModel(payload);
}

/** Root provisions on the platform; a tenant sees the distributed shared view. */
function readProvisionView(root: string): VoxLoomProvisions | SharedVoxLoomProvisions {
  try {
    return readProvisionsRoot(root);
  } catch (error) {
    try {
      return readSharedProvisionsRoot(root);
    } catch {
      throw error;
    }
  }
}

/** Resolve only the managed mapping; a same-named private provider or model is never a fallback. */
export function resolveProvisionedModelId(
  choice: DefaultModelProvision,
  catalog: Readonly<Record<string, unknown>>,
  managed?: ProvisionsState["providers"][string],
): string | null {
  if (managed !== undefined && !managed.models.includes(choice.model)) return null;
  const providerId = managed?.runtimeProviderId ?? choice.providerId;
  const pinned = managed?.modelIds?.[choice.model];
  if (managed?.modelIds !== undefined && pinned === undefined) return null;
  const candidates = Object.entries(catalog).filter(([id, raw]) => {
    if (pinned !== undefined && id !== pinned) return false;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
    const entry = raw as Record<string, unknown>;
    const provider = typeof entry.provider === "string" ? entry.provider : entry.provider_id;
    const upstream = typeof entry.model === "string" ? entry.model : entry.upstream_model;
    return provider === providerId && upstream === choice.model;
  });
  return candidates.length === 1 ? candidates[0]![0] : null;
}

/**
 * Resolves the effective default model to the Runtime catalog ID an Agent's
 * `modelId` must carry. Returns null instead of guessing when the shared
 * model is absent from the catalog (for example after a share was revoked and
 * the tenant has not re-synced).
 */
export function resolveDefaultModel(
  root: string,
  catalog: Readonly<Record<string, unknown>>,
): (DefaultModelProvision & { modelId: string }) | null {
  let choice: DefaultModelProvision | null;
  let requiresManaged = false;
  try {
    const view = readProvisionView(root);
    choice = effectiveDefaultModel(view);
    requiresManaged = view.providers.some(provider => provider.providerId === choice?.providerId && !("baseUrl" in provider));
  } catch {
    return null;
  }
  if (choice === null) return null;
  try {
    const state = readProvisionsStateRoot(root);
    if (state === null && (requiresManaged || existsSync(join(root, PROVISIONS_STATE_FILE)))) return null;
    const managed = state?.providers[choice.providerId];
    if (state !== null && managed === undefined) return null;
    const modelId = resolveProvisionedModelId(choice, catalog, managed);
    return modelId === null ? null : { ...choice, modelId };
  } catch { return null; }
}

export function entryDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function provisionsDigest(payload: VoxLoomProvisions | SharedVoxLoomProvisions): string {
  const canonical = {
    providers: [...sharedProviderEntries(payload)]
      .sort((left, right) => left.providerId.localeCompare(right.providerId)),
    channels: [...payload.channels].sort((left, right) => left.key.localeCompare(right.key)),
    defaultModel: configuredDefaultModel(payload),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * Digest of one account's knowledge entitlements. Kept separate from
 * `provisionsDigest` (providers and channels only) because root entries and
 * per-account entries have different shapes; `accountProvisionsDigest` joins
 * them so both sides of a comparison are the same kind of input.
 */
export function knowledgeDigest(entries: readonly SharedKnowledgeProvision[]): string {
  return entryDigest([...entries]
    .sort((left, right) => left.knowledgeId.localeCompare(right.knowledgeId)));
}

/** Digest of what an account worker consumes: shared providers/channels plus its own knowledge. */
export function accountProvisionsDigest(
  payload: VoxLoomProvisions | SharedVoxLoomProvisions,
  knowledge: readonly SharedKnowledgeProvision[] | null,
): string {
  const base = provisionsDigest(payload);
  if (knowledge === null) return base;
  return entryDigest({ base, knowledge: knowledgeDigest(knowledge) });
}

export function readProvisionsStateRoot(root: string): ProvisionsState | null {
  const path = join(root, PROVISIONS_STATE_FILE);
  if (!existsSync(path)) return null;
  try {
    const parsed = stateSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function writeProvisionsStateRoot(root: string, state: ProvisionsState): void {
  const validated = stateSchema.parse(state);
  const path = join(root, PROVISIONS_STATE_FILE);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID().replaceAll("-", "")}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
}

export function presentProvisions(
  payload: VoxLoomProvisions,
  distributionFor: (knowledgeId: string) => number | KnowledgeDistributionDTO = () => 0,
): ProvisionsDTO {
  return {
    revision: payload.revision,
    providers: payload.providers.map((provider) => ({
      providerId: provider.providerId,
      label: provider.label,
      baseUrl: provider.baseUrl,
      apiFormat: provider.apiFormat,
      apiKeyConfigured: provider.apiKey !== "",
      models: [...provider.models],
      sharedModels: [...provider.sharedModels],
      ...(provider.modelCapabilities && Object.keys(provider.modelCapabilities).length > 0
        ? { modelCapabilities: structuredClone(provider.modelCapabilities) }
        : {}),
    })),
    channels: payload.channels.map((channel) => ({
      key: channel.key,
      displayName: channel.displayName,
      clientId: channel.clientId,
      robotCode: channel.robotCode,
      clientSecretConfigured: channel.clientSecret !== "",
    })),
    knowledge: payload.knowledge.map((entry) => {
      const distribution = distributionFor(entry.knowledgeId);
      return {
        knowledgeId: entry.knowledgeId,
        label: entry.label,
        source: entry.source.kind === "platform"
          ? { kind: "platform" }
          : { kind: "account", accountId: entry.source.accountId },
        kbIds: [...entry.kbIds],
        groupIds: [...entry.groupIds],
        distributedAccounts: typeof distribution === "number" ? distribution : distribution.activeAccounts,
        ...(typeof distribution === "number" ? {} : { distribution: {
          authorizedAccounts: distribution.authorizedAccounts,
          activeAccounts: distribution.activeAccounts,
          pendingIssueAccounts: distribution.pendingIssueAccounts,
          pendingRevokeCount: distribution.pendingRevokeCount,
          ...(distribution.blockedReason === undefined ? {} : { blockedReason: distribution.blockedReason }),
        } }),
      };
    }),
    defaultModel: payload.defaultModel === null ? null : { ...payload.defaultModel },
  };
}

function bumped(payload: VoxLoomProvisions): number {
  return payload.revision + 1;
}

export function withProviderProvision(
  payload: VoxLoomProvisions,
  provider: ProviderProvisionInput,
): VoxLoomProvisions {
  const models = [...new Set(provider.models ?? [])];
  const sharedModels = [...new Set(provider.sharedModels ?? [])];
  for (const model of sharedModels) {
    if (!models.includes(model)) {
      throw new Error(`Shared model ${model} is not registered on provider ${provider.providerId}`);
    }
  }
  const existingProvider = payload.providers.find(p => p.providerId === provider.providerId);
  const retainedProfile = existingProvider?.requestProfile;
  const reasoning = provider.reasoning ?? existingProvider?.reasoning;
  const declared = Object.fromEntries(Object.entries(reasoning ?? {}).filter(([model]) => models.includes(model)));
  if (provider.reasoning !== undefined && Object.keys(provider.reasoning).some(model => !models.includes(model))) {
    throw new Error(`Reasoning is declared for a model not registered on provider ${provider.providerId}`);
  }
  const rawCapabilities = provider.modelCapabilities ?? existingProvider?.modelCapabilities;
  if (provider.modelCapabilities !== undefined && Object.keys(provider.modelCapabilities).some(model => !models.includes(model))) {
    throw new Error(`Capabilities are declared for a model not registered on provider ${provider.providerId}`);
  }
  const declaredCaps = normalizeDeclaredModelCapabilities(rawCapabilities, models);
  const validated = providerProvisionSchema.parse({
    ...(existingProvider?.runtimeSettings ? { runtimeSettings: existingProvider.runtimeSettings } : {}),
    ...(retainedProfile ? { requestProfile: retainedProfile } : {}),
    ...provider,
    models,
    sharedModels,
  });
  if (Object.keys(declared).length === 0) delete (validated as { reasoning?: unknown }).reasoning; else validated.reasoning = declared;
  if (Object.keys(declaredCaps).length === 0) delete (validated as { modelCapabilities?: unknown }).modelCapabilities; else validated.modelCapabilities = declaredCaps;
  const providers = payload.providers.filter((item) => item.providerId !== validated.providerId);
  const defaultModel = payload.defaultModel !== null && payload.defaultModel.providerId === validated.providerId
    && !validated.sharedModels.includes(payload.defaultModel.model)
    ? null
    : payload.defaultModel;
  return provisionsSchema.parse({
    ...payload,
    revision: bumped(payload),
    providers: [...providers, validated],
    defaultModel,
  });
}

/**
 * One provider with all its models shared (what `add_model_provider` and a first-time operator setup mean), and the first model made the
 * platform default when no default is effective. The same `withProviderProvision` / `withDefaultModel` the CLI and Console use.
 */
export function withSharedProvider(
  payload: VoxLoomProvisions,
  provider: Omit<ProviderProvisionInput, "sharedModels">,
): { payload: VoxLoomProvisions; created: boolean; defaultModelSet: boolean } {
  const created = !payload.providers.some(item => item.providerId === provider.providerId);
  let next = withProviderProvision(payload, { ...provider, sharedModels: provider.models ?? [] });
  const first = provider.models?.[0];
  const defaultModelSet = effectiveDefaultModel(next) === null && first !== undefined;
  if (defaultModelSet) next = withDefaultModel(next, { providerId: provider.providerId, model: first! });
  return { payload: next, created, defaultModelSet };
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

/** Sets or clears the platform default model; the provider must currently share that model. */
export function withDefaultModel(
  payload: VoxLoomProvisions,
  selection: DefaultModelProvision | null,
): VoxLoomProvisions {
  if (selection !== null) {
    const provider = payload.providers.find((item) => item.providerId === selection.providerId);
    if (provider === undefined) throw new Error(`Provider provision ${selection.providerId} not found`);
    if (!provider.sharedModels.includes(selection.model)) {
      throw new Error(`Model ${selection.model} is not shared by provider ${selection.providerId}`);
    }
  }
  return provisionsSchema.parse({
    ...payload,
    revision: bumped(payload),
    defaultModel: selection === null ? null : { ...selection },
  });
}

export function withoutProviderProvision(
  payload: VoxLoomProvisions,
  providerId: string,
): VoxLoomProvisions {
  const id = providerId.trim();
  if (!payload.providers.some((item) => item.providerId === id)) {
    throw new Error(`Provider provision ${id} not found`);
  }
  return provisionsSchema.parse({
    ...payload,
    revision: bumped(payload),
    providers: payload.providers.filter((item) => item.providerId !== id),
    defaultModel: payload.defaultModel?.providerId === id ? null : payload.defaultModel,
  });
}

export function withChannelProvision(
  payload: VoxLoomProvisions,
  channel: ChannelProvision,
): VoxLoomProvisions {
  const validated = channelProvisionSchema.parse(channel);
  if (payload.channels.some((item) => item.key !== validated.key && item.clientId === validated.clientId)) {
    throw new Error(`Channel provision with client ID ${validated.clientId} already exists under another key`);
  }
  const channels = payload.channels.filter((item) => item.key !== validated.key);
  return provisionsSchema.parse({
    ...payload,
    revision: bumped(payload),
    channels: [...channels, validated],
  });
}

export function withoutChannelProvision(
  payload: VoxLoomProvisions,
  key: string,
): VoxLoomProvisions {
  const trimmed = key.trim();
  if (!payload.channels.some((item) => item.key === trimmed)) {
    throw new Error(`Channel provision ${trimmed} not found`);
  }
  return provisionsSchema.parse({
    ...payload,
    revision: bumped(payload),
    channels: payload.channels.filter((item) => item.key !== trimmed),
  });
}

export function withKnowledgeProvision(
  payload: VoxLoomProvisions,
  entry: KnowledgeProvisionInput,
): VoxLoomProvisions {
  const validated = compatibleKnowledgeProvisionSchema.parse(entry);
  const knowledge = payload.knowledge.filter((item) => item.knowledgeId !== validated.knowledgeId);
  return provisionsSchema.parse({
    ...payload,
    revision: bumped(payload),
    knowledge: [...knowledge, validated],
  });
}

export function withoutKnowledgeProvision(
  payload: VoxLoomProvisions,
  knowledgeId: string,
): VoxLoomProvisions {
  const id = knowledgeId.trim();
  if (!payload.knowledge.some((item) => item.knowledgeId === id)) {
    throw new Error(`Knowledge provision ${id} not found`);
  }
  return provisionsSchema.parse({
    ...payload,
    revision: bumped(payload),
    knowledge: payload.knowledge.filter((item) => item.knowledgeId !== id),
  });
}

export function presentImagegenProvisions(
  payload: VoxLoomProvisions,
  options: { includeBaseUrl?: boolean } = {},
): ImagegenProvisionsDTO {
  return {
    revision: payload.revision,
    defaultImagegen: payload.defaultImagegen === null ? null : { ...payload.defaultImagegen },
    providers: payload.imagegenProviders.map((provider) => presentImagegenProvider(provider, options)),
  };
}

export function withImagegenProviderProvision(
  payload: VoxLoomProvisions,
  input: ImagegenProviderProvisionInput,
  options: { setDefault?: boolean } = {},
): { payload: VoxLoomProvisions; created: boolean; defaultImagegenSet: boolean } {
  const existing = payload.imagegenProviders.find((item) => item.providerId === input.providerId.trim());
  const validated = normalizeImagegenProviderInput(input, existing);
  const others = payload.imagegenProviders.filter((item) => item.providerId !== validated.providerId);
  let nextDefault = payload.defaultImagegen;
  if (nextDefault !== null && nextDefault.providerId === validated.providerId && !validated.models.includes(nextDefault.model)) {
    nextDefault = { providerId: validated.providerId, model: validated.defaultModel };
  }
  let defaultImagegenSet = false;
  if (options.setDefault === true || nextDefault === null) {
    nextDefault = { providerId: validated.providerId, model: validated.defaultModel };
    defaultImagegenSet = true;
  }
  const next = provisionsSchema.parse({
    ...payload,
    revision: bumped(payload),
    imagegenProviders: [...others, validated],
    defaultImagegen: nextDefault,
  });
  return { payload: next, created: existing === undefined, defaultImagegenSet };
}

export function withoutImagegenProviderProvision(
  payload: VoxLoomProvisions,
  providerId: string,
): { payload: VoxLoomProvisions; removed: ImagegenProviderProvision; defaultImagegenChanged: boolean } {
  const id = providerId.trim();
  const removed = payload.imagegenProviders.find((item) => item.providerId === id);
  if (removed === undefined) {
    throw new Error(`Imagegen provider provision ${id} not found`);
  }
  const remaining = payload.imagegenProviders.filter((item) => item.providerId !== id);
  let nextDefault = payload.defaultImagegen;
  let defaultImagegenChanged = false;
  if (nextDefault?.providerId === id) {
    nextDefault = remaining.length > 0 ? { providerId: remaining[0]!.providerId, model: remaining[0]!.defaultModel } : null;
    defaultImagegenChanged = true;
  }
  const next = provisionsSchema.parse({
    ...payload,
    revision: bumped(payload),
    imagegenProviders: remaining,
    defaultImagegen: nextDefault,
  });
  return { payload: next, removed, defaultImagegenChanged };
}

export function withDefaultImagegen(
  payload: VoxLoomProvisions,
  selection: DefaultImagegenProvision | null,
): VoxLoomProvisions {
  let resolved: DefaultImagegenProvision | null = null;
  if (selection !== null) {
    const provider = payload.imagegenProviders.find((item) => item.providerId === selection.providerId);
    if (provider === undefined) throw new Error(`Imagegen provider ${selection.providerId} not found`);
    const model = selection.model.trim() || provider.defaultModel;
    if (!provider.models.includes(model)) {
      throw new Error(`Model ${model} is not registered on imagegen provider ${selection.providerId}`);
    }
    resolved = { providerId: provider.providerId, model };
  }
  return provisionsSchema.parse({
    ...payload,
    revision: bumped(payload),
    defaultImagegen: resolved,
  });
}
