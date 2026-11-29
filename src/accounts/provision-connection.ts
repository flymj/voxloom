import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  readProvisionsStateRoot,
  readSharedProvisionsRoot,
  type ProvisionsState,
  type SharedProviderProvision,
} from "../config/provisions.ts";
import { LLM_PROXY_ENVIRONMENT } from "../config/model-proxy-contract.ts";
import { sealedSecret } from "../config/shell-secrets.ts";

export interface ManagedProviderProvision {
  provision: SharedProviderProvision;
  state: ProvisionsState["providers"][string];
}

export function isPlatformProxyBinding(baseUrl: string, providerId: string): boolean {
  try {
    const url = new URL(baseUrl);
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
    return loopback && url.pathname.replace(/\/+$/u, "") === `/p/${providerId}`;
  } catch {
    return false;
  }
}

/** Identity of previously applied platform aliases, including retired shared provisions.
 * Both the managed marker and the actual catalog/provider route must still agree. */
export function readManagedModelBindings(root: string): Array<{modelId:string;providerId:string;upstreamModel:string}> {
  try {
    const state=readProvisionsStateRoot(root);
    if(state===null)return [];
    const config=JSON.parse(readFileSync(join(root,"runtime/runtime-models.json"),"utf8"));
    const bindings:Array<{modelId:string;providerId:string;upstreamModel:string}>=[];
    for(const [providerId,managed] of Object.entries(state.providers)){
      const runtimeId=managed.runtimeProviderId??providerId;
      const baseUrl=config.providers?.[runtimeId]?.base_url;
      if(typeof baseUrl!=="string"||!isPlatformProxyBinding(baseUrl,providerId))continue;
      const aliases=managed.modelIds??Object.fromEntries(Object.entries(config.catalog??{}).flatMap(([id,raw])=>{
        const row=raw as {provider?:string;model?:string;upstream_model?:string},upstream=row.model??row.upstream_model;
        return row.provider===runtimeId&&upstream&&managed.models.includes(upstream)?[[upstream,id]]:[];
      }));
      for(const [upstreamModel,modelId] of Object.entries(aliases)){
        const row=config.catalog?.[modelId];
        if(row?.provider===runtimeId&&(row.model??row.upstream_model)===upstreamModel)bindings.push({modelId,providerId,upstreamModel});
      }
    }
    return bindings;
  }catch{return [];}
}

/** Only previously applied, still shared providers belong to the platform. */
export function readManagedProviderProvisions(root: string): ManagedProviderProvision[] {
  try {
    const state = readProvisionsStateRoot(root);
    if (state === null) return [];
    const config = JSON.parse(readFileSync(join(root, "runtime", "runtime-models.json"), "utf8")) as { providers?: unknown };
    const runtimeProviders = typeof config.providers === "object" && config.providers !== null
      ? config.providers as Record<string, unknown> : {};
    return readSharedProvisionsRoot(root).providers.flatMap(provision => {
      const known = Object.hasOwn(state.providers, provision.providerId) ? state.providers[provision.providerId] : undefined;
      if (known === undefined || provision.models.length === 0) return [];
      const runtimeId = known.runtimeProviderId ?? provision.providerId;
      const runtimeProvider = Object.hasOwn(runtimeProviders, runtimeId) ? runtimeProviders[runtimeId] : undefined;
      const baseUrl = typeof runtimeProvider === "object" && runtimeProvider !== null
        ? (runtimeProvider as Record<string, unknown>).base_url : undefined;
      return typeof baseUrl === "string" && isPlatformProxyBinding(baseUrl, provision.providerId)
        ? [{ provision, state: known }] : [];
    });
  } catch {
    // Private providers must remain usable when shared metadata is unavailable.
    return [];
  }
}

export function isPrivateProxyBinding(baseUrl: string): string | null {
  try {
    const url = new URL(baseUrl);
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
    const match = /^\/u\/([A-Za-z0-9_-]{1,128})$/u.exec(url.pathname.replace(/\/+$/u, ""));
    return loopback && match ? match[1]! : null;
  } catch {
    return null;
  }
}

export interface ProvisionProxyEndpoint {
  url: string;
  token: string;
}

export function readProvisionProxyEndpoint(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ProvisionProxyEndpoint | null {
  const url = env[LLM_PROXY_ENVIRONMENT.url]?.trim() ?? "";
  const token = sealedSecret(LLM_PROXY_ENVIRONMENT.token, env)?.trim() ?? "";
  return url === "" || token === "" ? null : { url, token };
}

export function provisionModelProviderConnection(root: string) {
  // Capture this parent's connection once. Other parents can rewrite the shared
  // Runtime config, but cannot redirect this Runtime to their listener/token.
  const endpoint = readProvisionProxyEndpoint();
  const url = endpoint?.url.replace(/\/+$/u, "") ?? "";
  return (providerId: string): { baseUrl: string; apiKey: string } | undefined => {
    if (url === "" || endpoint === null) return undefined;
    // Runtime starts before provisions are applied, so membership is resolved
    // late and revoked providers stop receiving the platform connection.
    const managed = readManagedProviderProvisions(root).find(item =>
      (item.state.runtimeProviderId ?? item.provision.providerId) === providerId);
    if (managed !== undefined) {
      return { baseUrl: `${url}/p/${managed.provision.providerId}`, apiKey: endpoint.token };
    }
    // User-owned private models connect through the owner's private proxy route.
    try {
      const config = JSON.parse(readFileSync(join(root, "runtime", "runtime-models.json"), "utf8")) as { providers?: Record<string, unknown> };
      const raw = config.providers?.[providerId];
      const provider = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : undefined;
      const baseUrl = typeof provider?.base_url === "string" ? provider.base_url : "";
      const grantId = isPrivateProxyBinding(baseUrl);
      if (grantId !== null) {
        return { baseUrl: `${url}/u/${grantId}`, apiKey: endpoint.token };
      }
    } catch {
      // Private provider without proxy binding stays unchanged.
    }
    return undefined;
  };
}
