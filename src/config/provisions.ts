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

import type { VoxLoomPaths } from "./paths.ts";

export const PROVISIONS_FILE = "provisions.json";
export const PROVISIONS_STATE_FILE = "provisions-state.json";

const modelIdSchema = z.string().trim().min(1).max(200);

// Provider IDs become proxy route segments and runtime provider IDs, so the
// charset stays inside what both surfaces accept without escaping.
const providerIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u);

const providerProvisionSchema = z
  .object({
    providerId: providerIdSchema,
    label: z.string().trim().min(1).max(200),
    baseUrl: z.string().trim().min(1).max(2_000),
    apiKey: z.string().trim().max(4_096).default(""),
    apiFormat: z.enum(["openai", "openai-responses", "anthropic"]),
    models: z.array(modelIdSchema).max(128).default([]),
    sharedModels: z.array(modelIdSchema).max(128).default([]),
  })
  .strict();

// Tenant copies never carry upstream endpoints or keys: account workers reach
// shared providers through the platform LLM proxy with a per-account token.
const sharedProviderProvisionSchema = z
  .object({
    providerId: providerIdSchema,
    label: z.string().trim().min(1).max(200),
    apiFormat: z.enum(["openai", "openai-responses", "anthropic"]),
    models: z.array(modelIdSchema).max(128).default([]),
  })
  .strict();

const channelProvisionSchema = z
  .object({
    key: z.string().trim().min(1).max(128),
    displayName: z.string().trim().min(1).max(200),
    clientId: z.string().trim().min(1).max(500),
    robotCode: z.string().trim().min(1).max(500),
    clientSecret: z.string().trim().min(1).max(4_096),
  })
  .strict();

const provisionsSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    revision: z.number().int().positive().default(1),
    providers: z.array(providerProvisionSchema).max(64).default([]),
    channels: z.array(channelProvisionSchema).max(64).default([]),
  })
  .strict();

const sharedProvisionsSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    revision: z.number().int().positive().default(1),
    providers: z.array(sharedProviderProvisionSchema).max(64).default([]),
    channels: z.array(channelProvisionSchema).max(64).default([]),
  })
  .strict();

export type ProviderProvision = z.output<typeof providerProvisionSchema>;
export type SharedProviderProvision = z.output<typeof sharedProviderProvisionSchema>;

export interface ProviderProvisionInput {
  providerId: string;
  label: string;
  baseUrl: string;
  apiKey: string;
  apiFormat: "openai" | "openai-responses" | "anthropic";
  models?: readonly string[];
  sharedModels?: readonly string[];
}
export type ChannelProvision = z.output<typeof channelProvisionSchema>;
export type VoxLoomProvisions = z.output<typeof provisionsSchema>;
export type SharedVoxLoomProvisions = z.output<typeof sharedProvisionsSchema>;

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
}

export interface ChannelProvisionDTO {
  key: string;
  displayName: string;
  clientId: string;
  robotCode: string;
  clientSecretConfigured: boolean;
}

export interface ProvisionsDTO {
  revision: number;
  providers: ProviderProvisionDTO[];
  channels: ChannelProvisionDTO[];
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
  const parsed = provisionsSchema.safeParse(payload);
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

export function writeProvisionsRoot(root: string, payload: VoxLoomProvisions): VoxLoomProvisions {
  const validated = provisionsSchema.parse(payload);
  const path = join(root, PROVISIONS_FILE);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID().replaceAll("-", "")}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
  return validated;
}

export function writeSharedProvisionsRoot(
  root: string,
  payload: SharedVoxLoomProvisions,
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
export async function mutateProvisionsRoot<T>(
  root: string,
  mutate: (current: VoxLoomProvisions) => ProvisionMutation<T>,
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
    const result = mutate(readProvisionsRoot(root));
    if ("payload" in result) writeProvisionsRoot(root, result.payload);
    return result;
  } finally {
    try {
      if (readFileSync(lockPath, "utf8").trim() === token) unlinkSync(lockPath);
    } catch { /* best effort */ }
  }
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
  return {
    providerId: provider.providerId,
    label: provider.label,
    apiFormat: provider.apiFormat,
    models: shared === null
      ? [...provider.models]
      : provider.models.filter((model) => shared.includes(model)),
  };
}

export function distributeProvisions(sourceRoot: string, targetRoot: string): SharedVoxLoomProvisions {
  const source = readProvisionsRoot(sourceRoot);
  return writeSharedProvisionsRoot(targetRoot, {
    schemaVersion: 1,
    revision: source.revision,
    providers: sharedProviderEntries(source),
    channels: source.channels.map((channel) => ({ ...channel })),
  });
}

function sharedProviderEntries(
  payload: VoxLoomProvisions | SharedVoxLoomProvisions,
): SharedProviderProvision[] {
  return payload.providers
    .filter((provider) => isSharedProvider(provider))
    .map((provider) => sharedProviderView(provider));
}

export function entryDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function provisionsDigest(payload: VoxLoomProvisions | SharedVoxLoomProvisions): string {
  const canonical = {
    providers: [...sharedProviderEntries(payload)]
      .sort((left, right) => left.providerId.localeCompare(right.providerId)),
    channels: [...payload.channels].sort((left, right) => left.key.localeCompare(right.key)),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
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

export function presentProvisions(payload: VoxLoomProvisions): ProvisionsDTO {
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
    })),
    channels: payload.channels.map((channel) => ({
      key: channel.key,
      displayName: channel.displayName,
      clientId: channel.clientId,
      robotCode: channel.robotCode,
      clientSecretConfigured: channel.clientSecret !== "",
    })),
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
  const validated = providerProvisionSchema.parse({
    ...provider,
    models,
    sharedModels,
  });
  const providers = payload.providers.filter((item) => item.providerId !== validated.providerId);
  return provisionsSchema.parse({
    ...payload,
    revision: bumped(payload),
    providers: [...providers, validated],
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
