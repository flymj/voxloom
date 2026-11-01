// Read-only model catalog for one signed-in principal. Only public catalog fields leave; endpoints,
// credentials and file paths never do. Shared providers come from the tenant's distributed provisions.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { prepareAccountTenant } from "../../accounts/tenant-layout.ts";
import type { VoxLoomPaths } from "../../config/paths.ts";

const MAX_MODELS = 128;

export function listTenantModels(platformPaths: VoxLoomPaths, userId: string): Array<Record<string, unknown>> {
  try {
    const tenant = prepareAccountTenant(platformPaths, userId).paths;
    const config = JSON.parse(readFileSync(join(tenant.root, "runtime", "runtime-models.json"), "utf8")) as { catalog?: unknown };
    const catalog = typeof config.catalog === "object" && config.catalog !== null && !Array.isArray(config.catalog)
      ? config.catalog as Record<string, unknown>
      : {};
    const shared = new Set<string>();
    try {
      const provisions = JSON.parse(readFileSync(join(tenant.root, "provisions.json"), "utf8")) as { providers?: unknown };
      if (Array.isArray(provisions.providers)) {
        for (const provider of provisions.providers) {
          if (typeof provider === "object" && provider !== null && typeof (provider as { providerId?: unknown }).providerId === "string") {
            shared.add((provider as { providerId: string }).providerId);
          }
        }
      }
    } catch { /* no shared provisions: every model is private */ }
    return Object.entries(catalog).slice(0, MAX_MODELS).flatMap(([modelId, value]) => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
      const row = value as Record<string, unknown>;
      const providerId = typeof row.provider === "string" ? row.provider
        : typeof row.provider_id === "string" ? row.provider_id : "";
      if (providerId === "") return [];
      return [{
        modelId,
        label: typeof row.label === "string" && row.label !== "" ? row.label : modelId,
        providerId,
        upstreamModel: typeof row.model === "string" ? row.model
          : typeof row.upstream_model === "string" ? row.upstream_model : null,
        capabilities: Array.isArray(row.capabilities)
          ? row.capabilities.filter((item): item is string => typeof item === "string").slice(0, 32) : [],
        shared: shared.has(providerId),
      }];
    });
  } catch { return []; }
}
