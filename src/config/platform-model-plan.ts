import { createHash } from "node:crypto";
import { llmGateway } from "@aerie/agent-core";
import { canonicalDigest } from "../coding/canonical-digest.ts";
import type { VoxLoomProvisions } from "./provisions.ts";
import { runtimeReasoningProfile, type DeclaredReasoning } from "./reasoning-declaration.ts";
import type { DeclaredModelCapabilities } from "./capability-declaration.ts";

export interface ModelReference {
  modelId: string;
  kind: "agent" | "queued_attempt" | "session" | "pinned_agent_revision" | "tenant_agent";
  id: string;
  defaultFollowerBackup?: boolean;
}
export interface PlatformModelBinding {
  modelId: string;
  providerId: string;
  upstreamModel: string;
  entry: Record<string, unknown>;
}
export interface PlatformModelPlan {
  sourceDigest: string;
  providerIds: string[];
  registerProviders: Array<{
    providerId: string;
    label: string;
    models: string[];
    sharedModels: string[];
  }>;
  bindings: PlatformModelBinding[];
  removeProviderIds: string[];
  removeModelIds: string[];
  sharedModels: Record<string, string[]>;
  references: ModelReference[];
}
const metadataKeys = new Set([
  "id",
  "provider",
  "model",
  "upstream_model",
  "label",
  "api_format",
  "api_format_source",
  "capabilities",
  "capability_source",
  "capability_checks",
  "purpose",
  "compatibility",
  "compatibility_source",
  "compatibility_sources",
  "reasoning_profile",
  "reasoning_profile_source",
  "limits",
  "provider_limits",
  "default_limits",
  "context_window",
  "context_window_source",
  "max_output_tokens",
  "default_temperature",
  "default_max_tokens",
  "data_policy",
  "tool_policy",
  "vision",
  "supports_vision",
  "supports_pdf",
  "coding_ready",
]);
const record = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
const text = (v: unknown) => (typeof v === "string" ? v : "");
const own = (v: Record<string, unknown>, k: string) =>
  Object.hasOwn(v, k) ? v[k] : undefined;
function safeMetadata(raw: Record<string, unknown>): Record<string, unknown> {
  // Refuse unknown metadata rather than silently dropping an existing capability.
  if (Object.keys(raw).some((key) => !metadataKeys.has(key)))
    throw new Error("platform_model_metadata_unsupported");
  // Secret fields are never part of a public migration preview.
  const clean = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(clean)
      : v !== null && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v)
              .filter(
                ([k]) =>
                  !/^(api.?key|token|access_token|refresh_token|secret|password|authorization|credential(_ref)?|base.?url)$/i.test(
                    k,
                  ),
              )
              .map(([k, x]) => [k, clean(x)]),
          )
        : v;
  return Object.fromEntries(
    Object.entries(raw)
      .filter(([k]) => metadataKeys.has(k))
      .map(([k, v]) => [k, clean(v)]),
  );
}
function newModelId(provider: string, model: string): string {
  const candidate = `${provider}:${model}`;
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(candidate)
    ? candidate
    : `platform-model-${createHash("sha256")
        .update(JSON.stringify([provider, model]))
        .digest("hex")}`;
}
/** An operator-declared reasoning profile (provisions `reasoning`), as the catalog row the Runtime reads: always `source: "user"`. */
function declaredProfile(
  entries: ReadonlyArray<{ providerId: string; reasoning?: DeclaredReasoning | undefined }>,
  providerId: string,
  upstreamModel: string,
  carried?: Record<string, unknown>,
): { reasoning_profile?: Record<string, unknown> | null } {
  const declared = entries.find((p) => p.providerId === providerId)?.reasoning?.[upstreamModel];
  if (declared !== undefined) return { reasoning_profile: { ...runtimeReasoningProfile(declared), source: "user" } };
  // A declaration that was dropped must not live on in the carried-over row: the Runtime stamps declared profiles `source: "user"`,
  // so a user-owned profile with no declaration behind it is cleared (null). Discovered profiles and rows without a source stay.
  return record(carried?.reasoning_profile).source === "user" ? { reasoning_profile: null } : {};
}
function declaredCapabilitiesPatch(
  entries: ReadonlyArray<{ providerId: string; modelCapabilities?: DeclaredModelCapabilities | undefined }>,
  providerId: string,
  upstreamModel: string,
  carried?: Record<string, unknown>,
): Record<string, unknown> {
  const declared = entries.find((p) => p.providerId === providerId)?.modelCapabilities?.[upstreamModel];
  const baseCaps = Array.isArray(carried?.capabilities)
    ? carried.capabilities.filter((item): item is string => typeof item === "string")
    : ["text_generation", "streaming", "tool_use"];
  const resolved = llmGateway.resolveModelCapabilities({
    name: upstreamModel,
    capabilities: baseCaps,
    ...(typeof carried?.supports_vision === "boolean" && declared?.imageInput === undefined
      ? { supportsVision: carried.supports_vision }
      : {}),
    ...(typeof carried?.supports_pdf === "boolean" && declared?.pdfInput === undefined
      ? { supportsPdf: carried.supports_pdf }
      : {}),
    ...(declared === undefined ? {} : { declared }),
  });
  const patch: Record<string, unknown> = { capabilities: resolved.capabilities };
  if (declared?.imageInput !== undefined) patch.supports_vision = declared.imageInput;
  if (declared?.pdfInput !== undefined) patch.supports_pdf = declared.pdfInput;
  if (declared?.contextWindow !== undefined) {
    patch.context_window = declared.contextWindow;
    patch.context_window_source = "explicit";
    patch.limits = { ...record(carried?.limits), context: declared.contextWindow };
  }
  return patch;
}

function stripDroppedExplicitContextWindow(
  entry: Record<string, unknown>,
  entries: ReadonlyArray<{ providerId: string; modelCapabilities?: DeclaredModelCapabilities | undefined }>,
  providerId: string,
  upstreamModel: string,
): Record<string, unknown> {
  const declared = entries.find((p) => p.providerId === providerId)?.modelCapabilities?.[upstreamModel];
  if (declared?.contextWindow !== undefined || entry.context_window_source !== "explicit") return entry;
  const next = { ...entry };
  delete next.context_window;
  delete next.context_window_source;
  const existingLimits = record(next.limits);
  if ("context" in existingLimits) {
    const rest = { ...existingLimits };
    delete rest.context;
    if (Object.keys(rest).length === 0) delete next.limits;
    else next.limits = rest;
  }
  return next;
}
export function planPlatformModels(input: {
  snapshot: Record<string, unknown>;
  provisions: VoxLoomProvisions;
  references: ModelReference[];
}): PlatformModelPlan {
  const providers = record(input.snapshot.providers),
    catalog = record(input.snapshot.catalog);
  const references = structuredClone(input.references).sort((a, b) =>
    JSON.stringify(a).localeCompare(JSON.stringify(b)),
  );
  const registered = new Map(
    input.provisions.providers.map((p) => [p.providerId, p]),
  );
  const neededProviders = new Set<string>();
  for (const ref of references) {
    const raw = own(catalog, ref.modelId);
    if (raw === undefined) throw new Error("platform_model_reference_missing");
    const provider = text(record(raw).provider);
    if (
      !provider ||
      (own(providers, provider) === undefined && !registered.has(provider))
    )
      throw new Error("platform_model_provider_missing");
    neededProviders.add(provider);
  }
  const registerProviders: PlatformModelPlan["registerProviders"] = [];
  for (const id of [...neededProviders].sort()) {
    if (registered.has(id)) continue;
    const models = [
      ...new Set(
        Object.values(catalog).flatMap((raw) => {
          const m = record(raw);
          const upstream = text(m.model) || text(m.upstream_model);
          return m.provider === id && upstream ? [upstream] : [];
        }),
      ),
    ].sort();
    registerProviders.push({
      providerId: id,
      label: text(record(own(providers, id)).label) || id,
      models,
      sharedModels: [],
    });
  }
  const entries = [...input.provisions.providers, ...registerProviders];
  const providerIds = entries.map((p) => p.providerId).sort();
  const bindings: PlatformModelBinding[] = [];
  for (const [modelId, raw] of Object.entries(catalog)) {
    const m = record(raw),
      providerId = text(m.provider),
      upstreamModel = text(m.model) || text(m.upstream_model);
    if (
      !entries.some(
        (p) => p.providerId === providerId && p.models.includes(upstreamModel),
      )
    )
      continue;
    if (own(providers, providerId) === undefined && !registered.has(providerId))
      throw new Error("platform_model_provider_missing");
    bindings.push({
      modelId,
      providerId,
      upstreamModel,
      entry: stripDroppedExplicitContextWindow({
        ...safeMetadata(m),
        ...(!text(m.model) ? { model: upstreamModel } : {}),
        ...declaredCapabilitiesPatch(entries, providerId, upstreamModel, m),
        ...declaredProfile(entries, providerId, upstreamModel, m),
      }, entries, providerId, upstreamModel),
    });
  }
  for (const p of entries)
    for (const upstreamModel of p.models) {
      if (
        bindings.some(
          (b) =>
            b.providerId === p.providerId && b.upstreamModel === upstreamModel,
        )
      )
        continue;
      const modelId = newModelId(p.providerId, upstreamModel);
      if (
        own(catalog, modelId) !== undefined ||
        bindings.some((b) => b.modelId === modelId)
      )
        throw new Error("platform_model_id_conflict");
      bindings.push({
        modelId,
        providerId: p.providerId,
        upstreamModel,
        entry: {
          provider: p.providerId,
          model: upstreamModel,
          label: upstreamModel,
          capabilities: ["text_generation", "streaming", "tool_use"],
          capability_source: "configured",
          ...declaredCapabilitiesPatch(entries, p.providerId, upstreamModel),
          ...declaredProfile(entries, p.providerId, upstreamModel),
        },
      });
    }
  for (const ref of references)
    if (!bindings.some((b) => b.modelId === ref.modelId))
      throw new Error("platform_model_in_use");
  return {
    sourceDigest: canonicalDigest({
      snapshot: input.snapshot,
      provisions: input.provisions,
      references,
    }),
    providerIds,
    registerProviders,
    bindings: bindings.sort((a, b) => a.modelId.localeCompare(b.modelId)),
    removeProviderIds: Object.keys(providers)
      .filter((id) => !providerIds.includes(id))
      .sort(),
    removeModelIds: Object.keys(catalog)
      .filter((id) => !bindings.some((b) => b.modelId === id))
      .sort(),
    sharedModels: Object.fromEntries(
      entries.map((p) => [p.providerId, [...p.sharedModels]]),
    ),
    references,
  };
}
export function assertPlatformModelPlanCurrent(
  plan: PlatformModelPlan,
  current: PlatformModelPlan,
): void {
  if (plan.sourceDigest !== current.sourceDigest)
    throw new Error("platform_model_plan_stale");
}
