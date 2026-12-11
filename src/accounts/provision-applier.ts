import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";

import { AerieExecutionLease } from "../aerie/execution-lease.ts";
import { isPlatformProxyBinding, readProvisionProxyEndpoint, type ProvisionProxyEndpoint } from "./provision-connection.ts";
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
import { runtimeReasoningProfile } from "../config/reasoning-declaration.ts";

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
  const proxy = options.proxy === undefined ? readProvisionProxyEndpoint() : options.proxy;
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
    const known = Object.hasOwn(state.providers, provision.providerId)
      ? state.providers[provision.providerId] : undefined;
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
    const proxyBase = `${proxy.url.replace(/\/+$/u, "")}/p/${provision.providerId}`;
    const runtimeProviderId = chooseRuntimeProviderId(current, provision.providerId, known, proxyBase);
    if (runtimeProviderId === null) {
      if (known !== undefined) providers[provision.providerId] = known;
      errors.push(`provider ${provision.providerId}: no available tenant provider ID`);
      continue;
    }
    const sameBinding = known !== undefined && (known.runtimeProviderId ?? provision.providerId) === runtimeProviderId;
    const existingProvider = Object.hasOwn(current.providers, runtimeProviderId)
      ? current.providers[runtimeProviderId] : undefined;
    const adopted = !sameBinding && existingProvider !== undefined
      ? selfOwnedProvisionModels(provision, current, runtimeProviderId)
      : [];
    const previousModels = sameBinding ? known.models : adopted;
    const previousModelIds = sameBinding ? known.modelIds ?? {} : {};
    try {
      await options.runtimeConfig("runtime.config.upsert_provider", {
        provider_id: runtimeProviderId,
        label: provision.label,
        base_url: proxyBase,
        api_key: proxy.token,
        api_format: provision.apiFormat,
        request_profile: provision.requestProfile ?? "standard",
      });
      const storedProvider = Object.hasOwn(current.providers, runtimeProviderId)
        ? current.providers[runtimeProviderId] : undefined;
      current.providers[runtimeProviderId] = {
        ...(typeof storedProvider === "object" && storedProvider !== null ? storedProvider : {}),
        base_url: proxyBase,
        request_profile: provision.requestProfile ?? "standard",
      };
      // Provider ownership is established even when some catalog rows fail.
      // A pending digest keeps those rows retryable on the next sync/restart.
      providers[provision.providerId] = {
        digest: `pending:${entry}`, models: previousModels,
        runtimeProviderId, modelIds: previousModelIds,
      };
      const synced = await syncProvisionModels(
        options, provision, previousModels, previousModelIds, runtimeProviderId, current,
      );
      providers[provision.providerId] = {
        digest: synced.errors.length > 0 ? `pending:${entry}` : entry,
        models: synced.models,
        runtimeProviderId,
        modelIds: synced.modelIds,
      };
      if (synced.errors.length > 0) {
        errors.push(...synced.errors);
        continue;
      }
      if (known?.digest !== entry || !sameBinding) applied.push(`provider:${provision.providerId}`);
    } catch (error) {
      if (known !== undefined && providers[provision.providerId] === undefined) providers[provision.providerId] = known;
      errors.push(`provider ${provision.providerId}: ${message(error)}`);
    }
  }
  for (const providerId of Object.keys(state.providers)) {
    if (payload.providers.some((item) => item.providerId === providerId)) continue;
    const known = state.providers[providerId]!;
    const runtimeProviderId = known.runtimeProviderId ?? providerId;
    const current = await runtimeSnapshot();
    if (current === null) {
      providers[providerId] = known;
      errors.push(`provider ${providerId} removal: account model config unavailable`);
      continue;
    }
    const existingProvider = Object.hasOwn(current.providers, runtimeProviderId)
      ? current.providers[runtimeProviderId] : undefined;
    if (existingProvider !== undefined && !isPlatformProxyBinding(providerUrl(existingProvider), providerId)) {
      providers[providerId] = known;
      errors.push(`provider ${providerId} removal: tenant provider ID is no longer platform-owned`);
      continue;
    }
    try {
      for (const modelId of known.models) {
        await deleteOwnedModelBestEffort(options, current,
          previousModelId(known.modelIds ?? {}, modelId) ?? sharedModelId(providerId, modelId), runtimeProviderId);
        for (const legacy of legacySharedModelIds(providerId, modelId)) {
          await deleteOwnedModelBestEffort(options, current, legacy, runtimeProviderId);
        }
      }
      if (Object.values(current.catalog).some((model) => modelProviderId(model) === runtimeProviderId)) {
        throw new Error("untracked catalog models remain bound to this provider");
      }
      if (existingProvider !== undefined) {
        await options.runtimeConfig("runtime.config.delete_provider", { provider_id: runtimeProviderId });
      }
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

function providerUrl(value: unknown): string {
  return typeof value === "object" && value !== null
    ? String((value as Record<string, unknown>).base_url ?? "") : "";
}

function modelProviderId(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const id = record.provider ?? record.provider_id;
  return typeof id === "string" ? id : null;
}

function modelUpstreamId(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const id = (value as Record<string, unknown>).model;
  return typeof id === "string" ? id : null;
}

function platformProviderAlias(providerId: string, attempt: number): string {
  const hash = createHash("sha256").update(providerId).digest("hex").slice(0, 24);
  return `voxloom-shared-${hash}${attempt === 0 ? "" : `-${attempt}`}`;
}

function chooseRuntimeProviderId(
  snapshot: RuntimeSnapshot,
  providerId: string,
  known: ProvisionsState["providers"][string] | undefined,
  proxyBase: string,
): string | null {
  const candidates = [known?.runtimeProviderId ?? providerId, ...Array.from({ length: 32 }, (_, index) =>
    platformProviderAlias(providerId, index))];
  for (const candidate of new Set(candidates)) {
    const existing = Object.hasOwn(snapshot.providers, candidate) ? snapshot.providers[candidate] : undefined;
    if (existing === undefined) return candidate;
    const url = providerUrl(existing).replace(/\/+$/u, "");
    if (url === proxyBase || isPlatformProxyBinding(url, providerId)) return candidate;
  }
  return null;
}

function fallbackSharedModelId(providerId: string, modelId: string, attempt: number): string {
  const hash = createHash("sha256").update(`${providerId}\0${modelId}\0${attempt}`).digest("hex").slice(0, 32);
  return `voxloom-shared-model-${hash}`;
}

function chooseRuntimeModelId(
  snapshot: RuntimeSnapshot,
  providerId: string,
  runtimeProviderId: string,
  modelId: string,
  previousId: string | undefined,
): string | null {
  const candidates = [previousId ?? sharedModelId(runtimeProviderId, modelId),
    ...Array.from({ length: 32 }, (_, index) => fallbackSharedModelId(providerId, modelId, index))];
  for (const candidate of new Set(candidates)) {
    const existing = Object.hasOwn(snapshot.catalog, candidate) ? snapshot.catalog[candidate] : undefined;
    if (existing === undefined) return candidate;
    if (modelProviderId(existing) === runtimeProviderId &&
        (modelUpstreamId(existing) === null || modelUpstreamId(existing) === modelId)) return candidate;
  }
  return null;
}

function previousModelId(previousIds: Readonly<Record<string, string>>, modelId: string): string | undefined {
  return Object.hasOwn(previousIds, modelId) ? previousIds[modelId] : undefined;
}

// Pre-rename applies registered `provider/model`; those rows orphaned by the
// rename are best-effort pruned whenever a shared provider is re-synced.
function legacySharedModelIds(providerId: string, modelId: string): string[] {
  const current = sharedModelId(providerId, modelId);
  const candidates = [`${providerId}/${modelId}`, `${providerId}/${sanitizeModelSegment(modelId)}`];
  return [...new Set(candidates.filter((candidate) => candidate !== current && candidate.length <= 128))];
}

async function deleteOwnedModelBestEffort(
  options: { runtimeConfig: ProvisionRuntimeConfig },
  snapshot: RuntimeSnapshot,
  modelId: string,
  runtimeProviderId: string,
): Promise<void> {
  if (modelProviderId(snapshot.catalog[modelId]) !== runtimeProviderId) return;
  try {
    await options.runtimeConfig("runtime.config.delete_model", { model_id: modelId });
    delete snapshot.catalog[modelId];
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
  previousIds: Readonly<Record<string, string>>,
  runtimeProviderId: string,
  snapshot: RuntimeSnapshot,
): Promise<{ errors: string[]; models: string[]; modelIds: Record<string, string> }> {
  const errors: string[] = [];
  const models = new Set<string>();
  const modelIds: Record<string, string> = Object.create(null);
  for (const modelId of previous) {
    if (provision.models.includes(modelId)) continue;
    await deleteOwnedModelBestEffort(options, snapshot,
      previousModelId(previousIds, modelId) ?? sharedModelId(provision.providerId, modelId), runtimeProviderId);
    for (const legacy of legacySharedModelIds(provision.providerId, modelId)) {
      await deleteOwnedModelBestEffort(options, snapshot, legacy, runtimeProviderId);
    }
  }
  for (const modelId of provision.models) {
    const runtimeId = chooseRuntimeModelId(snapshot, provision.providerId, runtimeProviderId,
      modelId, previousModelId(previousIds, modelId));
    if (runtimeId === null) {
      errors.push(`model ${modelId}: no available tenant model ID`);
      continue;
    }
    const catalogEntry = Object.prototype.hasOwnProperty.call(snapshot.catalog, runtimeId)
      ? snapshot.catalog[runtimeId]
      : undefined;
    const selfOwned = catalogEntry !== undefined && modelProviderId(catalogEntry) === runtimeProviderId;
    for (const legacy of legacySharedModelIds(provision.providerId, modelId)) {
      await deleteOwnedModelBestEffort(options, snapshot, legacy, runtimeProviderId);
    }
    // A later retry of the same catalog must not wipe capabilities probed
    // after the row first landed.
    const currentModel = typeof catalogEntry === "object" && catalogEntry !== null
      ? catalogEntry as Record<string, unknown> : {};
    const retainedModel = selfOwned && previous.includes(modelId) &&
      (previousModelId(previousIds, modelId) ?? sharedModelId(runtimeProviderId, modelId)) === runtimeId;
    const declared = provision.reasoning?.[modelId];
    const declaredProfile = declared === undefined ? undefined : runtimeReasoningProfile(declared);
    // A declaration that changed (or was dropped) must reach the Runtime even for a model that is otherwise retained as-is.
    const profileCurrent = declaredProfile === undefined
      ? !userReasoningProfile(currentModel.reasoning_profile)
      : sameReasoningProfile(currentModel.reasoning_profile, declaredProfile);
    const declaredCaps = provision.modelCapabilities?.[modelId];
    const currentVision = typeof currentModel.supports_vision === "boolean" ? currentModel.supports_vision : undefined;
    const currentPdf = typeof currentModel.supports_pdf === "boolean" ? currentModel.supports_pdf : undefined;
    const currentLimits = isRecord(currentModel.limits) ? currentModel.limits : {};
    const currentContextWindow = typeof currentLimits.context === "number" && Number.isSafeInteger(currentLimits.context)
      ? currentLimits.context
      : (typeof currentModel.context_window === "number" && Number.isSafeInteger(currentModel.context_window) ? currentModel.context_window : undefined);
    const capsCurrent = declaredCaps?.imageInput === currentVision
      && declaredCaps?.pdfInput === currentPdf
      && declaredCaps?.contextWindow === currentContextWindow;
    if (retainedModel && currentModel.api_format === provision.apiFormat && profileCurrent && capsCurrent) {
      models.add(modelId);
      modelIds[modelId] = runtimeId;
      continue;
    }
    const baseCapabilities = retainedModel && Array.isArray(currentModel.capabilities)
      ? currentModel.capabilities.filter((item): item is string => typeof item === "string")
      : ["text_generation", "streaming", "tool_use"];
    const resolvedCaps = llmGateway.resolveModelCapabilities({
      name: modelId,
      capabilities: baseCapabilities,
      ...(declaredCaps === undefined ? {} : { declared: declaredCaps }),
    });
    try {
      await options.runtimeConfig("runtime.config.upsert_model", {
        model_id: runtimeId,
        provider_id: runtimeProviderId,
        upstream_model: modelId,
        label: retainedModel && typeof currentModel.label === "string" ? currentModel.label : `${provision.label} ${modelId}`,
        capabilities: resolvedCaps.capabilities,
        ...(declaredCaps?.imageInput !== undefined ? { supports_vision: declaredCaps.imageInput }
          : currentVision !== undefined ? { supports_vision: null } : {}),
        ...(declaredCaps?.pdfInput !== undefined ? { supports_pdf: declaredCaps.pdfInput }
          : currentPdf !== undefined ? { supports_pdf: null } : {}),
        ...(declaredCaps?.contextWindow !== undefined ? { context_window: declaredCaps.contextWindow }
          : currentContextWindow !== undefined ? { context_window: null } : {}),
        ...(retainedModel && Array.isArray(currentModel.purpose) ? { purpose: currentModel.purpose } : {}),
        api_format: provision.apiFormat,
        // `{}` clears a profile this provisioning declared earlier; nothing declared and nothing stored sends nothing.
        ...(declaredProfile !== undefined ? { reasoning_profile: declaredProfile }
          : userReasoningProfile(currentModel.reasoning_profile) ? { reasoning_profile: {} } : {}),
      });
      models.add(modelId);
      modelIds[modelId] = runtimeId;
      const storedModel = snapshot.catalog[runtimeId];
      const updatedSnapshot: Record<string, unknown> = {
        ...(typeof storedModel === "object" && storedModel !== null ? storedModel : {}),
        provider: runtimeProviderId,
        model: modelId,
        api_format: provision.apiFormat,
        capabilities: resolvedCaps.capabilities,
        ...(declaredCaps?.imageInput !== undefined ? { supports_vision: declaredCaps.imageInput } : {}),
        ...(declaredCaps?.pdfInput !== undefined ? { supports_pdf: declaredCaps.pdfInput } : {}),
      };
      if (declaredCaps?.contextWindow !== undefined) {
        updatedSnapshot.limits = { ...(isRecord(updatedSnapshot.limits) ? updatedSnapshot.limits : {}), context: declaredCaps.contextWindow };
      } else if (currentContextWindow !== undefined) {
        delete updatedSnapshot.context_window;
        if (isRecord(updatedSnapshot.limits)) {
          const nextLimits = { ...updatedSnapshot.limits };
          delete nextLimits.context;
          if (Object.keys(nextLimits).length === 0) delete updatedSnapshot.limits;
          else updatedSnapshot.limits = nextLimits;
        }
      }
      snapshot.catalog[runtimeId] = updatedSnapshot;
    } catch (error) {
      errors.push(`model ${runtimeId}: ${message(error)}`);
    }
  }
  return { errors, models: [...models], modelIds };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** True for a stored profile the operator declared (`source: "user"`); discovered ones are left to the Runtime. */
function userReasoningProfile(stored: unknown): boolean {
  return isRecord(stored) && stored.source === "user" && Object.keys(stored).length > 0;
}
function sameReasoningProfile(stored: unknown, declared: Record<string, unknown>): boolean {
  if (!isRecord(stored) || stored.source !== "user") return false;
  const { source: _source, ...rest } = stored;
  return JSON.stringify(Object.entries(rest).sort(([a], [b]) => a.localeCompare(b)))
    === JSON.stringify(Object.entries(declared).sort(([a], [b]) => a.localeCompare(b)));
}

function selfOwnedProvisionModels(
  provision: SharedProviderProvision,
  snapshot: RuntimeSnapshot,
  runtimeProviderId: string,
): string[] {
  return provision.models.filter(modelId => {
    const entry = snapshot.catalog[sharedModelId(runtimeProviderId, modelId)];
    return modelProviderId(entry) === runtimeProviderId;
  });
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
