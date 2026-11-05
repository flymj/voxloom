import { z } from "zod";
import { mutateProvisionsRoot, presentProvisions, readProvisionsRoot, withProviderProvision } from "../config/provisions.ts";
import { readPlatformModelSyncStatus } from "../config/platform-model-sync.ts";

const discoverySchema = z.object({
  provider_id: z.string(),
  models: z.array(z.object({ upstream_model: z.string().trim().min(1).max(200) }).passthrough()).max(4096),
});
const syncSchema = z.object({
  revision: z.number().int().nonnegative(),
  models: z.array(z.string().trim().min(1).max(200)).max(128)
    .refine(items => new Set(items).size === items.length, "Duplicate models"),
}).strict();

/** Discovery never mutates the Runtime catalog or the provision source. */
export async function previewPlatformProviderModels(root: string, providerId: string, discover: () => Promise<unknown>) {
  const before = readProvisionsRoot(root);
  const provider = before.providers.find(p => p.providerId === providerId);
  if (!provider) return { status: 404, body: { code: "not_found" } };
  let result: z.output<typeof discoverySchema>;
  try { result = discoverySchema.parse(await discover()); }
  catch { return { status: 502, body: { code: "provider_discovery_failed", message: "无法读取上游模型列表，请检查地址、凭据及服务是否支持模型列表接口；现有模型未改变。" } }; }
  if (result.provider_id !== providerId || result.models.length === 0) {
    return { status: 502, body: { code: "provider_discovery_empty", message: "上游未返回可识别的模型，现有模型未改变；可手动添加模型。" } };
  }
  if (readProvisionsRoot(root).revision !== before.revision) return { status: 409, body: { code: "revision_conflict" } };
  const models = [...new Set(result.models.map(m => m.upstream_model))];
  return { status: 200, body: { providerId, revision: before.revision, models, missingModels: provider.models.filter(m => !models.includes(m)) } };
}

export async function syncPlatformProviderModels(root: string, providerId: string, raw: unknown) {
  const body = syncSchema.parse(raw);
  const result = await mutateProvisionsRoot(root, current => {
    if (current.revision !== body.revision) return { status: 409, failure: { code: "revision_conflict" } };
    const provider = current.providers.find(p => p.providerId === providerId);
    if (!provider) return { status: 404, failure: { code: "not_found" } };
    return { status: 200, payload: withProviderProvision(current, {
      ...provider, models: body.models, sharedModels: provider.sharedModels.filter(m => body.models.includes(m)),
    }) };
  });
  if (!("payload" in result)) return { status: result.status, body: result.failure };
  return { status: 200, body: { ...presentProvisions(result.payload), modelSync: readPlatformModelSyncStatus(root) } };
}
