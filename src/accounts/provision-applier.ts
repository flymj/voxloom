import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";

import { AerieExecutionLease } from "../aerie/execution-lease.ts";
import {
  entryDigest,
  provisionsDigest,
  readProvisionsStateRoot,
  readSharedProvisionsRoot,
  writeProvisionsStateRoot,
  type ProvisionsState,
  type SharedProviderProvision,
} from "../config/provisions.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import type { Registry } from "../storage/registry.ts";

export interface ProvisionProxyEndpoint {
  url: string;
  token: string;
}

export type ProvisionRuntimeConfig = (
  method: string,
  params?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export interface ProvisionApplyReport {
  digest: string;
  applied: string[];
  errors: string[];
}

type Connection = ReturnType<Registry["listConnections"]>[number];

interface RuntimeSnapshot {
  providers: Record<string, unknown>;
  catalog: Record<string, unknown>;
}

function emptyState(digest: string): ProvisionsState {
  return { digest, appliedAt: "", errors: [], providers: {}, channels: {} };
}

interface ProvisionApplyOptions {
  root: string;
  registry: Registry;
  credentials: CredentialStore;
  runtimeConfig: ProvisionRuntimeConfig;
  proxy?: ProvisionProxyEndpoint | null;
}

export async function applyTenantProvisions(options: ProvisionApplyOptions): Promise<ProvisionApplyReport> {
  // Console and serve workers have separate processes but share the tenant
  // registry and state file. Hold this dedicated SQLite lease through the
  // state read, Runtime updates, and final state write.
  const lease = new AerieExecutionLease({
    lockFile: join(options.root, "provisions-apply.lock.sqlite"),
    acquireTimeoutMs: 10_000,
  });
  return lease.run(options.root, () => applyTenantProvisionsLocked(options));
}

async function applyTenantProvisionsLocked(options: ProvisionApplyOptions): Promise<ProvisionApplyReport> {
  let payload;
  try {
    payload = readSharedProvisionsRoot(options.root);
  } catch (error) {
    return { digest: "", applied: [], errors: [message(error)] };
  }
  const proxy = options.proxy === undefined ? proxyFromEnvironment() : options.proxy;
  const digest = provisionsDigest(payload);
  const state = readProvisionsStateRoot(options.root) ?? emptyState("");
  const applied: string[] = [];
  const errors: string[] = [];
  const providers: ProvisionsState["providers"] = {};
  const channels: ProvisionsState["channels"] = {};
  let snapshot: RuntimeSnapshot | null | undefined;
  const runtimeSnapshot = async (): Promise<RuntimeSnapshot | null> => {
    if (snapshot !== undefined) return snapshot;
    snapshot = await readRuntimeSnapshot(options.runtimeConfig);
    return snapshot;
  };

  for (const provision of payload.providers) {
    const entry = entryDigest(provision);
    const known = state.providers[provision.providerId];
    const pendingEntry = `pending:${entry}`;
    // Same catalog as last time, including a partial apply. Refresh this
    // parent's proxy without rewriting models that already landed.
    if (known?.digest === entry || known?.digest === pendingEntry) {
      providers[provision.providerId] = known;
      if (proxy === null) {
        errors.push(`provider ${provision.providerId}: platform LLM proxy endpoint missing`);
        continue;
      }
      try {
        await options.runtimeConfig("runtime.config.upsert_provider", {
          provider_id: provision.providerId,
          label: provision.label,
          base_url: `${proxy.url.replace(/\/+$/u, "")}/p/${provision.providerId}`,
          api_key: proxy.token,
          api_format: provision.apiFormat,
        });
      } catch (error) {
        errors.push(`provider ${provision.providerId}: ${message(error)}`);
        continue;
      }
      if (known.digest === entry) {
        for (const modelId of known.models) {
          for (const legacy of legacySharedModelIds(provision.providerId, modelId)) {
            await deleteModelBestEffort(options, legacy);
          }
        }
        continue;
      }
      const current = await runtimeSnapshot();
      if (current === null) {
        errors.push(`provider ${provision.providerId}: account model config unavailable; skipped to avoid clobbering account-owned entries`);
        continue;
      }
      const synced = await syncProvisionModels(options, provision, known.models, true, current, true);
      providers[provision.providerId] = {
        digest: synced.errors.length > 0 ? pendingEntry : entry,
        models: synced.models,
      };
      if (synced.errors.length > 0) {
        errors.push(...synced.errors);
        continue;
      }
      applied.push(`provider:${provision.providerId}`);
      continue;
    }
    if (proxy === null) {
      if (known !== undefined) providers[provision.providerId] = known;
      errors.push(`provider ${provision.providerId}: platform LLM proxy endpoint missing`);
      continue;
    }
    const current = await runtimeSnapshot();
    if (current === null) {
      if (known !== undefined) providers[provision.providerId] = known;
      errors.push(`provider ${provision.providerId}: account model config unavailable; skipped to avoid clobbering account-owned entries`);
      continue;
    }
    const managed = known !== undefined;
    const proxyBase = `${proxy.url.replace(/\/+$/u, "")}/p/${provision.providerId}`;
    const existingProvider = Object.prototype.hasOwnProperty.call(current.providers, provision.providerId)
      ? current.providers[provision.providerId]
      : undefined;
    const storedUrl = typeof existingProvider === "object" && existingProvider !== null
      ? String((existingProvider as Record<string, unknown>).base_url ?? "")
      : "";
    // A previous parent listener is still the platform binding. Only a
    // different host or path is an account-owned endpoint.
    const previousPlatformBinding = storedUrl.replace(/\/+$/u, "") !== proxyBase
      && platformProxyBinding(storedUrl, provision.providerId);
    const proxyOwned = storedUrl.replace(/\/+$/u, "") === proxyBase || previousPlatformBinding;
    if (!managed && existingProvider !== undefined && !proxyOwned) {
      errors.push(`provider ${provision.providerId}: collides with an account-owned provider; skipped`);
      continue;
    }
    try {
      await options.runtimeConfig("runtime.config.upsert_provider", {
        provider_id: provision.providerId,
        label: provision.label,
        base_url: proxyBase,
        api_key: proxy.token,
        api_format: provision.apiFormat,
      });
      // Provider ownership is established even when some catalog rows fail.
      // A pending digest keeps those rows retryable on the next sync/restart.
      const adopted = previousPlatformBinding ? selfOwnedProvisionModels(provision, current) : [];
      providers[provision.providerId] = { digest: `pending:${entry}`, models: known?.models ?? adopted };
      const synced = await syncProvisionModels(
        options,
        provision,
        known?.models ?? adopted,
        managed || previousPlatformBinding,
        current,
        previousPlatformBinding && known === undefined,
      );
      providers[provision.providerId] = {
        digest: synced.errors.length > 0 ? `pending:${entry}` : entry,
        models: synced.models,
      };
      if (synced.errors.length > 0) {
        errors.push(...synced.errors);
        continue;
      }
      applied.push(`provider:${provision.providerId}`);
    } catch (error) {
      if (known !== undefined && providers[provision.providerId] === undefined) providers[provision.providerId] = known;
      errors.push(`provider ${provision.providerId}: ${message(error)}`);
    }
  }
  for (const providerId of Object.keys(state.providers)) {
    if (payload.providers.some((item) => item.providerId === providerId)) continue;
    try {
      for (const modelId of state.providers[providerId]?.models ?? []) {
        await deleteModelBestEffort(options, sharedModelId(providerId, modelId));
        for (const legacy of legacySharedModelIds(providerId, modelId)) {
          await deleteModelBestEffort(options, legacy);
        }
      }
      await options.runtimeConfig("runtime.config.delete_provider", {
        provider_id: providerId,
      });
      applied.push(`provider:${providerId} removed`);
    } catch (error) {
      providers[providerId] = state.providers[providerId]!;
      errors.push(`provider ${providerId} removal: ${message(error)}`);
    }
  }

  const connections = options.registry.listConnections();
  for (const provision of payload.channels) {
    const entry = entryDigest(provision);
    const known = state.channels[provision.key];
    const current = connections.find((connection) => connection.connectionId === known?.connectionId) ?? null;
    if (current !== null && known?.digest === entry && !known.retired) {
      channels[provision.key] = { digest: entry, connectionId: current.connectionId, retired: false };
      continue;
    }
    if (current !== null && provision.clientId !== current.clientId) {
      const clash = connections.find((connection) =>
        connection.connectionId !== current.connectionId &&
        connection.provider === "dingtalk" &&
        connection.clientId === provision.clientId) ?? null;
      if (clash !== null) {
        if (known !== undefined) channels[provision.key] = known;
        errors.push(`channel ${provision.key}: client ID ${provision.clientId} is already used by connection ${clash.connectionId}; skipped`);
        continue;
      }
    }
    let target = current;
    if (target === null) {
      const clash = connections.find((connection) =>
        connection.provider === "dingtalk" && connection.clientId === provision.clientId) ?? null;
      if (clash !== null && !clash.enabled) {
        target = clash;
      } else if (clash !== null) {
        if (known !== undefined) channels[provision.key] = known;
        errors.push(`channel ${provision.key}: client ID ${provision.clientId} is already used by account connection ${clash.connectionId}; skipped`);
        continue;
      }
    }
    try {
      let connection = target === null
        ? createProvisionedConnection(options, provision)
        : updateProvisionedConnection(options, target, provision);
      if (!connection.enabled) {
        connection = options.registry.setConnectionEnabled(connection.connectionId, true, connection.revision);
      }
      if (known !== undefined && known.connectionId !== connection.connectionId) {
        try { options.credentials.deleteDingTalkSecret(`dingtalk/${known.connectionId}`); } catch { /* best effort */ }
      }
      channels[provision.key] = { digest: entry, connectionId: connection.connectionId, retired: false };
      applied.push(`channel:${provision.key}`);
    } catch (error) {
      errors.push(`channel ${provision.key}: ${message(error)}`);
      if (target !== null && known !== undefined) {
        channels[provision.key] = known;
      }
    }
  }
  for (const [key, known] of Object.entries(state.channels)) {
    if (payload.channels.some((item) => item.key === key)) continue;
    const connection = connections.find((item) => item.connectionId === known.connectionId);
    if (connection === undefined) {
      try {
        options.credentials.deleteDingTalkSecret(`dingtalk/${known.connectionId}`);
      } catch {
        // Orphan secret pruning must not fail the sync.
      }
      applied.push(`channel:${key} removed`);
      continue;
    }
    if (!connection.enabled && known.retired) {
      channels[key] = known;
      continue;
    }
    try {
      if (connection.enabled) {
        options.registry.setConnectionEnabled(connection.connectionId, false, connection.revision);
      }
      try {
        options.credentials.deleteDingTalkSecret(`dingtalk/${known.connectionId}`);
      } catch {
        // Retired secrets are re-minted on re-add; pruning must not fail sync.
      }
      channels[key] = { digest: known.digest, connectionId: known.connectionId, retired: true };
      applied.push(`channel:${key} disabled`);
    } catch (error) {
      channels[key] = known;
      errors.push(`channel ${key} removal: ${message(error)}`);
    }
  }

  writeProvisionsStateRoot(options.root, {
    digest,
    appliedAt: new Date().toISOString(),
    errors: errors.slice(0, 256),
    providers,
    channels,
  });
  return { digest, applied, errors };
}

const RUNTIME_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;

function sanitizeModelSegment(modelId: string): string {
  return modelId
    .replace(/[^a-zA-Z0-9_.:-]+/gu, "-")
    .replace(/^[^a-zA-Z0-9]+/u, "");
}

function sharedModelId(providerId: string, modelId: string): string {
  const sanitized = sanitizeModelSegment(modelId);
  const direct = `${providerId}.${sanitized}`;
  if (sanitized !== "" && direct.length <= 128 && RUNTIME_ID_RE.test(direct)) return direct;
  const digest = createHash("sha256").update(modelId).digest("hex").slice(0, 32);
  const safeProvider = sanitizeModelSegment(providerId) || "provider";
  return `${safeProvider.slice(0, 95)}.${digest}`.slice(0, 128);
}

// Pre-rename applies registered `provider/model`; those rows orphaned by the
// rename are best-effort pruned whenever a shared provider is re-synced.
function legacySharedModelIds(providerId: string, modelId: string): string[] {
  const current = sharedModelId(providerId, modelId);
  const candidates = [`${providerId}/${modelId}`, `${providerId}/${sanitizeModelSegment(modelId)}`];
  return [...new Set(candidates.filter((candidate) => candidate !== current && candidate.length <= 128))];
}

async function deleteModelBestEffort(
  options: { runtimeConfig: ProvisionRuntimeConfig },
  modelId: string,
): Promise<void> {
  try {
    await options.runtimeConfig("runtime.config.delete_model", { model_id: modelId });
  } catch {
    // Legacy rows may already be gone; pruning must not fail the sync.
  }
}

async function readRuntimeSnapshot(
  runtimeConfig: ProvisionRuntimeConfig,
): Promise<RuntimeSnapshot | null> {
  try {
    const result = await runtimeConfig("runtime.config.get");
    const config = (result as { config?: unknown }).config;
    if (typeof config !== "object" || config === null) return null;
    const record = config as { providers?: unknown; catalog?: unknown };
    const asRecord = (value: unknown): Record<string, unknown> =>
      typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
    return { providers: asRecord(record.providers), catalog: asRecord(record.catalog) };
  } catch {
    return null;
  }
}

async function syncProvisionModels(
  options: { runtimeConfig: ProvisionRuntimeConfig },
  provision: SharedProviderProvision,
  previous: readonly string[],
  managed: boolean,
  snapshot: RuntimeSnapshot,
  preserveOwnedModels = false,
): Promise<{ errors: string[]; models: string[] }> {
  const errors: string[] = [];
  const models = new Set<string>();
  for (const modelId of previous) {
    if (provision.models.includes(modelId)) continue;
    await deleteModelBestEffort(options, sharedModelId(provision.providerId, modelId));
    for (const legacy of legacySharedModelIds(provision.providerId, modelId)) {
      await deleteModelBestEffort(options, legacy);
    }
  }
  for (const modelId of provision.models) {
    const runtimeId = sharedModelId(provision.providerId, modelId);
    const catalogEntry = Object.prototype.hasOwnProperty.call(snapshot.catalog, runtimeId)
      ? snapshot.catalog[runtimeId]
      : undefined;
    const selfOwned = typeof catalogEntry === "object" && catalogEntry !== null &&
      (catalogEntry as Record<string, unknown>).provider === provision.providerId;
    // Owning a provider never grants ownership of a colliding catalog row.
    if (catalogEntry !== undefined && !selfOwned) {
      errors.push(`model ${runtimeId}: collides with an account-owned model; skipped`);
      continue;
    }
    if (selfOwned && previous.includes(modelId)) models.add(modelId);
    if (managed) {
      for (const legacy of legacySharedModelIds(provision.providerId, modelId)) {
        await deleteModelBestEffort(options, legacy);
      }
    }
    // A later retry of the same catalog must not wipe capabilities probed
    // after the row first landed.
    if (preserveOwnedModels && selfOwned && previous.includes(modelId)) continue;
    try {
      await options.runtimeConfig("runtime.config.upsert_model", {
        model_id: runtimeId,
        provider_id: provision.providerId,
        upstream_model: modelId,
        label: `${provision.label} ${modelId}`,
        capabilities: ["text_generation"],
      });
      models.add(modelId);
    } catch (error) {
      errors.push(`model ${runtimeId}: ${message(error)}`);
    }
  }
  return { errors, models: [...models] };
}

function platformProxyBinding(baseUrl: string, providerId: string): boolean {
  try {
    const url = new URL(baseUrl);
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
    return loopback && url.pathname.replace(/\/+$/u, "") === `/p/${providerId}`;
  } catch {
    return false;
  }
}

function selfOwnedProvisionModels(provision: SharedProviderProvision, snapshot: RuntimeSnapshot): string[] {
  return provision.models.filter(modelId => {
    const entry = snapshot.catalog[sharedModelId(provision.providerId, modelId)];
    return typeof entry === "object" && entry !== null
      && (entry as Record<string, unknown>).provider === provision.providerId;
  });
}

function proxyFromEnvironment(): ProvisionProxyEndpoint | null {
  const url = process.env.VOXLOOM_LLM_PROXY_URL?.trim() ?? "";
  const token = process.env.VOXLOOM_LLM_PROXY_TOKEN?.trim() ?? "";
  if (url === "" || token === "") return null;
  return { url, token };
}

function createProvisionedConnection(
  options: { registry: Registry; credentials: CredentialStore },
  provision: { key: string; displayName: string; clientId: string; robotCode: string; clientSecret: string },
): Connection {
  const connectionId = randomUUID();
  const secretRef = `dingtalk/${connectionId}`;
  const secretGeneration = options.credentials.putDingTalkSecret(
    secretRef,
    provision.clientSecret,
  );
  try {
    return options.registry.createConnection({
      connectionId,
      provider: "dingtalk",
      displayName: provision.displayName,
      clientId: provision.clientId,
      robotCode: provision.robotCode,
      secretRef,
      secretGeneration,
    });
  } catch (error) {
    try { options.credentials.deleteDingTalkSecret(secretRef); } catch { /* best effort */ }
    throw error;
  }
}

function updateProvisionedConnection(
  options: { registry: Registry; credentials: CredentialStore },
  current: Connection,
  provision: { key: string; displayName: string; clientId: string; robotCode: string; clientSecret: string },
): Connection {
  const previous = (() => {
    try {
      return options.credentials.getDingTalkSecret(current.secretRef);
    } catch {
      return null;
    }
  })();
  const secretGeneration = options.credentials.putDingTalkSecret(
    current.secretRef,
    provision.clientSecret,
  );
  try {
    return options.registry.configureConnection(current.connectionId, {
      defaultAgentId: current.defaultAgentId,
      displayName: provision.displayName,
      clientId: provision.clientId,
      robotCode: provision.robotCode,
      secretGeneration,
      streamingCardTemplateId: current.streamingCardTemplateId,
      codingCardTemplateId: current.codingCardTemplateId,
      streamingCardContentKey: current.streamingCardContentKey,
      reactionEmoji: current.reactionEmoji,
    }, current.revision);
  } catch (error) {
    if (previous !== null) {
      try { options.credentials.putDingTalkSecret(current.secretRef, previous.value); } catch { /* best effort */ }
    }
    throw error;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
