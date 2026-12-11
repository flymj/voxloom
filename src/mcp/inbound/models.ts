// Read-only model catalog for one signed-in principal. Only public catalog fields leave; endpoints,
// credentials and file paths never do. Shared providers come from the tenant's distributed provisions.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";
import { prepareAccountTenant } from "../../accounts/tenant-layout.ts";
import type { VoxLoomPaths } from "../../config/paths.ts";
import { PROVISIONS_STATE_FILE, readProvisionsStateRoot, readSharedProvisionsRoot, resolveDefaultModel, resolveProvisionedModelId } from "../../config/provisions.ts";
import type { AcpModelPreset } from "../../personal/acp-models.ts";
import { McpToolError } from "./tools.ts";

const MAX_MODELS = 128;

function acpModelRows(acpModels: readonly AcpModelPreset[]) {
  return acpModels.map((preset) => {
    const window = llmGateway.resolveModelContextWindow(null, preset.id);
    return {
      modelId: preset.modelId as string,
      label: preset.label,
      providerId: "acp",
      upstreamModel: preset.id as string | null,
      capabilities: preset.supportsImageInput
        ? ["text_generation", "streaming", "tool_use", "image_input"]
        : ["text_generation", "streaming", "tool_use"],
      supportsVision: preset.supportsImageInput as boolean | undefined,
      supportsPdf: false as boolean | undefined,
      contextWindow: window.tokens,
      contextWindowSource: window.source,
      shared: true,
    };
  });
}

export function listTenantModels(
  platformPaths: VoxLoomPaths,
  userId: string,
  acpModels: readonly AcpModelPreset[] = [],
): Array<Record<string, unknown>> {
  const tenant = prepareAccountTenant(platformPaths, userId).paths;
  const modelsFile = join(tenant.root, "runtime", "runtime-models.json");
  if (!existsSync(modelsFile) && acpModels.length > 0) {
    return acpModelRows(acpModels);
  }
  try {
    const config = JSON.parse(readFileSync(modelsFile, "utf8")) as { catalog?: unknown };
    if (typeof config.catalog !== "object" || config.catalog === null || Array.isArray(config.catalog)) throw new Error("Invalid model catalog");
    const catalog = config.catalog as Record<string, unknown>;
    for (const value of Object.values(catalog)) {
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid model entry");
      const row = value as Record<string, unknown>;
      const provider = typeof row.provider === "string" ? row.provider : row.provider_id;
      if (typeof provider !== "string" || provider === "") throw new Error("Invalid model provider");
    }
    const provisions = readSharedProvisionsRoot(tenant.root);
    const state = readProvisionsStateRoot(tenant.root);
    if (state === null && existsSync(join(tenant.root, PROVISIONS_STATE_FILE))) throw new Error("Invalid provision state");
    const shared = new Set<string>();
    for (const provider of provisions.providers) {
      const managed = state?.providers[provider.providerId];
      // A provider name alone is not evidence of ownership. Only applied, still-shared models qualify.
      if (managed === undefined) continue;
      for (const model of provider.models) {
        const id = resolveProvisionedModelId({ providerId: provider.providerId, model }, catalog, managed);
        if (id !== null) shared.add(id);
      }
    }
    const rows = Object.entries(catalog).slice(0, MAX_MODELS).flatMap(([modelId, value]) => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
      const row = value as Record<string, unknown>;
      const providerId = typeof row.provider === "string" ? row.provider
        : typeof row.provider_id === "string" ? row.provider_id : "";
      if (providerId === "") return [];
      const upstreamModel = typeof row.model === "string" ? row.model
        : typeof row.upstream_model === "string" ? row.upstream_model : null;
      const resolvedWindow = llmGateway.resolveModelContextWindow(row, upstreamModel ?? modelId);
      return [{
        modelId,
        label: typeof row.label === "string" && row.label !== "" ? row.label : modelId,
        providerId,
        upstreamModel,
        capabilities: Array.isArray(row.capabilities)
          ? row.capabilities.filter((item): item is string => typeof item === "string").slice(0, 32) : [],
        supportsVision: typeof row.supports_vision === "boolean" ? row.supports_vision : undefined,
        supportsPdf: typeof row.supports_pdf === "boolean" ? row.supports_pdf : undefined,
        contextWindow: resolvedWindow.tokens,
        contextWindowSource: resolvedWindow.source,
        shared: shared.has(modelId),
      }];
    });
    const seen = new Set(rows.map((row) => String(row.modelId)));
    for (const acpRow of acpModelRows(acpModels)) {
      const id = String(acpRow.modelId);
      if (seen.has(id)) continue;
      seen.add(id);
      rows.push(acpRow);
    }
    return rows;
  } catch { throw new McpToolError("unavailable", "The model catalog is unavailable; retry after the account model configuration is ready."); }
}

/**
 * The Agent API's `GET /models` rows: the same catalog as {@link listTenantModels}, reduced to what an app may show (id, label) and
 * marked with the default an Agent created without `model` follows now. The default is resolved exactly as `create_agent` resolves it,
 * from the account's own provisions and catalog; when it cannot be resolved no row is marked.
 */
export interface ModelCapabilitiesView {
  imageInput: boolean;
  pdfInput: boolean;
  source: "user" | "probed" | "inferred";
}

export type ModelContextWindowSource = llmGateway.ContextWindowSource;

export function listTenantModelChoices(
  platformPaths: VoxLoomPaths,
  userId: string,
  acpModels: readonly AcpModelPreset[] = [],
): Array<{
  modelId: string;
  label: string;
  default: boolean;
  capabilities: ModelCapabilitiesView;
  contextWindow: number;
  contextWindowSource: ModelContextWindowSource;
}> {
  // No catalog yet means no model was added yet (a fresh install): an empty list (unless host ACP CLIs are detected).
  // A catalog that exists but cannot be read is still `unavailable`.
  const modelsFile = join(prepareAccountTenant(platformPaths, userId).paths.root, "runtime", "runtime-models.json");
  if (!existsSync(modelsFile)) {
    if (acpModels.length === 0) return [];
    return acpModels.map((preset) => {
      const window = llmGateway.resolveModelContextWindow(null, preset.id);
      return {
        modelId: preset.modelId,
        label: preset.label,
        default: false,
        capabilities: {
          imageInput: preset.supportsImageInput,
          pdfInput: false,
          source: "inferred" as const,
        },
        contextWindow: window.tokens,
        contextWindowSource: window.source,
      };
    });
  }
  const rows = listTenantModels(platformPaths, userId, acpModels);
  let defaultModelId: string | null = null;
  try {
    const tenant = prepareAccountTenant(platformPaths, userId).paths;
    const config = JSON.parse(readFileSync(join(tenant.root, "runtime", "runtime-models.json"), "utf8")) as { catalog?: unknown };
    if (typeof config.catalog === "object" && config.catalog !== null && !Array.isArray(config.catalog)) defaultModelId = resolveDefaultModel(tenant.root, config.catalog as Record<string, unknown>)?.modelId ?? null;
  } catch { defaultModelId = null; }
  return rows.map(row => {
    const resolved = llmGateway.resolveModelCapabilities({
      name: typeof row.upstreamModel === "string" ? row.upstreamModel : String(row.modelId),
      capabilities: Array.isArray(row.capabilities) ? (row.capabilities as string[]) : [],
      ...(typeof row.supportsVision === "boolean" ? { supportsVision: row.supportsVision } : {}),
      ...(typeof row.supportsPdf === "boolean" ? { supportsPdf: row.supportsPdf } : {}),
    });
    return {
      modelId: String(row.modelId),
      label: String(row.label),
      default: row.modelId === defaultModelId,
      capabilities: {
        imageInput: resolved.imageInput,
        pdfInput: resolved.pdfInput,
        source: resolved.source,
      },
      contextWindow: typeof row.contextWindow === "number" ? row.contextWindow : llmGateway.DEFAULT_FALLBACK_CONTEXT_WINDOW_TOKENS,
      contextWindowSource: (typeof row.contextWindowSource === "string" ? row.contextWindowSource : "fallback") as ModelContextWindowSource,
    };
  });
}

/** The effort control an app may offer for one model: its levels, the model's own default, and whether "off" is allowed at all. */
export interface ModelReasoningInfo { levels: string[]; default?: string; offAllowed?: boolean }

/**
 * Marks `GET /models` rows with the Runtime's reasoning profiles (levels an Agent's thinkingEffort can drive: effort levels, or none + one on level for a thinking switch). `offAllowed: false` is explicit whenever off is not possible. A model without a
 * profile gets no `reasoning`: an app then offers no effort choice for it. Profiles never change which models are listed.
 */
export function withReasoningProfiles<T extends { modelId: string }>(
  rows: readonly T[], profiles: Record<string, { levels: string[]; default?: string; off_allowed?: boolean }>,
): Array<T & { reasoning?: ModelReasoningInfo }> {
  return rows.map(row => {
    const profile = profiles[row.modelId];
    if (profile === undefined || profile.levels.length === 0) return { ...row };
    return { ...row, reasoning: {
      levels: [...profile.levels],
      ...(profile.default === undefined ? {} : { default: profile.default }),
      ...(profile.off_allowed === false ? { offAllowed: false } : {}),
    } };
  });
}
