import { PLATFORM_DEFAULT_MODEL_ID } from "../config/managed-model-selection.ts";
import { resolveDefaultModel } from "../config/provisions.ts";

export type AgentModelSource = "explicit" | "platform_default";

export type AgentModelDefaultResult =
  | { ok: true; modelSource: "explicit" }
  | { ok: true; modelSource: "platform_default"; effectiveModelId: string }
  | { ok: false; reason: "catalog_unavailable" | "default_model_unavailable" };

/**
 * Resolves an omitted/blank `modelId` on an Agent create request to "follow the platform's shared default model".
 * The Console route and the inbound MCP `create_agent` tool share this one resolution so the two surfaces can never
 * disagree. The stored value is the stable sentinel, never today's resolved id: the effective model is resolved again
 * on every dispatch, so a later default change applies to new tasks of this Agent. The current resolution is validated
 * first (a deployment without a usable default still fails creation) and returned as `effectiveModelId` for display.
 * An explicit model is kept as-is, including the fixed `a2a:remote` sentinel.
 */
export async function applyAgentModelDefault(
  fields: Record<string, unknown>,
  options: { provisionsRoot: string; loadCatalog: () => Promise<Record<string, unknown>> },
): Promise<AgentModelDefaultResult> {
  const requested = fields.modelId;
  const missing = requested === undefined || (typeof requested === "string" && requested.trim() === "");
  if (!missing) return { ok: true, modelSource: "explicit" };
  if (fields.kind === "a2a") return { ok: true, modelSource: "explicit" };
  let modelConfig: Record<string, unknown>;
  try {
    modelConfig = await options.loadCatalog();
  } catch {
    return { ok: false, reason: "catalog_unavailable" };
  }
  // modelConfig is the whole Runtime config (`{providers, catalog}`); resolveDefaultModel matches catalog entries.
  const catalog = typeof modelConfig.catalog === "object" && modelConfig.catalog !== null && !Array.isArray(modelConfig.catalog)
    ? modelConfig.catalog as Record<string, unknown>
    : modelConfig;
  const resolved = resolveDefaultModel(options.provisionsRoot, catalog);
  if (resolved === null) return { ok: false, reason: "default_model_unavailable" };
  fields.modelId = PLATFORM_DEFAULT_MODEL_ID;
  return { ok: true, modelSource: "platform_default", effectiveModelId: resolved.modelId };
}
