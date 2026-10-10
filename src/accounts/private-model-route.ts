/**
 * User-owned (private) models for runs the agent-executor carries out.
 *
 * Two model sources exist for a tenant's Agent:
 * - platform shared models: the tenant's catalog points at the platform LLM proxy (`/p/<provider>`); the executor
 *   reaches them through that proxy, permission and billing belong to the platform provider;
 * - user-owned models: the tenant configured its own provider (upstream URL + credential in the tenant's
 *   runtime/runtime-credentials.json). The executor reaches them only through the owner's private proxy route
 *   (`/u/<grant>` on the console LLM proxy): the credential stays in the owner's tenant and is never copied to the
 *   executor account; permission and billing belong to the owner's provider.
 *
 * This module holds the trusted (admin-side) reads of the owner's tenant for the second source: what the parent
 * tells the executor at dispatch (non-secret), and what the private proxy route resolves on every call (secret).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";

import { isPlatformProxyBinding, readManagedProviderProvisions } from "./provision-connection.ts";

export type PrivateModelApiFormat = "openai" | "openai-responses" | "anthropic";
type ProviderRequestProfile = llmGateway.ProviderRequestProfile;

/** Non-secret description of an owner's model, as the executor needs it to build one catalog row. */
export interface PrivateModelRoute {
  /** The owner's tenant root (admin-side only; never sent to the executor). */
  tenantRoot: string;
  /** The owner's catalog id (the Agent definition's modelId). */
  modelId: string;
  /** Runtime provider id in the owner's catalog. */
  providerId: string;
  /** Upstream model name the owner's provider expects in the request body. */
  model: string;
  /** Effective wire format (model override, else provider default), as the owner's own Runtime resolves it. */
  apiFormat: PrivateModelApiFormat;
  requestProfile: ProviderRequestProfile;
  /** Sanitized copy of the owner's catalog row: capabilities, compatibility, limits, label. Never a URL or secret. */
  entry: Record<string, unknown>;
}

/** What the private proxy route needs to forward one call with the owner's own credential. */
export interface PrivateModelUpstream {
  url: string;
  apiFormat: PrivateModelApiFormat;
  requestProfile: ProviderRequestProfile;
  /** Empty when the owner's provider needs no credential. */
  apiKey: string;
}

const MAX_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_PRIVATE_ENTRY_BYTES = 16_384;
/** Keys never copied out of an owner's catalog row: anything route- or secret-like. */
const UNSAFE_ENTRY_KEY = /key|secret|token|credential|password|auth|url|endpoint|header|provider/iu;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const text = readFileSync(path, "utf8");
    if (text.length > MAX_FILE_BYTES) return null;
    return record(JSON.parse(text));
  } catch { return null; }
}

function format(value: unknown): PrivateModelApiFormat | null {
  const text = typeof value === "string" ? value.toLowerCase() : "";
  return text === "openai" || text === "openai-responses" || text === "anthropic" ? text : null;
}

function own<T>(map: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

interface TenantModels { providers: Record<string, unknown>; catalog: Record<string, unknown> }
function readTenantModels(tenantRoot: string): TenantModels | null {
  const models = readJson(join(tenantRoot, "runtime", "runtime-models.json"));
  if (models === null) return null;
  return { providers: record(models.providers) ?? {}, catalog: record(models.catalog) ?? {} };
}

function providerOf(row: Record<string, unknown>): string {
  const value = typeof row.provider === "string" ? row.provider : typeof row.provider_id === "string" ? row.provider_id : "";
  return value.trim();
}

function upstreamModelOf(row: Record<string, unknown>, modelId: string): string {
  for (const key of ["model", "upstream_model"] as const) {
    const value = row[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return modelId;
}

/** True when the owner's provider is one of the platform's shared providers (served by `/p/`), not the owner's own. */
function isPlatformProvider(tenantRoot: string, providerId: string, provider: Record<string, unknown>): boolean {
  const baseUrl = typeof provider.base_url === "string" ? provider.base_url : "";
  if (isPlatformProxyBinding(baseUrl, providerId)) return true;
  return readManagedProviderProvisions(tenantRoot).some((item) => (item.state.runtimeProviderId ?? item.provision.providerId) === providerId);
}

function httpUrl(value: unknown): URL | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  try {
    const url = new URL(value.trim());
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username !== "" || url.password !== "") return null;
    return url;
  } catch { return null; }
}

function sanitizedEntry(row: Record<string, unknown>): Record<string, unknown> {
  const entry: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (UNSAFE_ENTRY_KEY.test(key) || key === "id" || key === "model" || key === "upstream_model") continue;
    entry[key] = value;
  }
  const serialized = JSON.stringify(entry);
  if (serialized.length > MAX_PRIVATE_ENTRY_BYTES) {
    // Keep what the Runtime needs to drive the model; drop bulky optional metadata.
    const minimal: Record<string, unknown> = {};
    for (const key of ["label", "capabilities", "compatibility", "limits", "api_format", "api_format_source"]) {
      if (Object.hasOwn(entry, key)) minimal[key] = entry[key];
    }
    if (JSON.stringify(minimal).length > MAX_PRIVATE_ENTRY_BYTES) throw new Error("personal_model_unavailable");
    return minimal;
  }
  return entry;
}

/**
 * Resolves `modelId` in the owner's catalog to a user-owned model the executor can use through the private proxy
 * route. Null when the model is not in the owner's catalog or belongs to a platform shared provider (those go through
 * the platform proxy). Throws `personal_model_unavailable` when the model is the owner's own but cannot be routed
 * (unknown provider, invalid upstream URL, unsupported credential reference).
 */
export function readPrivateModelRoute(tenantRoot: string, modelId: string): PrivateModelRoute | null {
  const models = readTenantModels(tenantRoot);
  if (models === null) return null;
  const row = record(own(models.catalog, modelId));
  if (row === null) return null;
  const providerId = providerOf(row);
  const provider = record(own(models.providers, providerId));
  if (providerId === "" || provider === null) throw new Error("personal_model_unavailable");
  if (isPlatformProvider(tenantRoot, providerId, provider)) return null;
  const route = { tenantRoot, modelId, providerId, model: upstreamModelOf(row, modelId) };
  // Same checks the private proxy route repeats on every call; refusing here fails the task before it starts.
  let upstream: PrivateModelUpstream;
  try { upstream = resolvePrivateModelUpstream(route); } catch { throw new Error("personal_model_unavailable"); }
  return { ...route, apiFormat: upstream.apiFormat, requestProfile: upstream.requestProfile, entry: sanitizedEntry(row) };
}

/**
 * Re-reads the owner's tenant on every proxied call, so a model or provider the owner removed, or a credential the
 * owner rotated, takes effect immediately. Throws a fixed code; never returns a path in an error.
 */
export function resolvePrivateModelUpstream(route: Pick<PrivateModelRoute, "tenantRoot" | "modelId" | "providerId" | "model">): PrivateModelUpstream {
  const { tenantRoot, providerId } = route;
  const models = readTenantModels(tenantRoot);
  if (models === null) throw new Error("private_model_unavailable");
  const provider = record(own(models.providers, providerId));
  if (provider === null || isPlatformProvider(tenantRoot, providerId, provider)) throw new Error("private_model_unavailable");
  // The model must still be the owner's catalog row on this provider, naming the same upstream model.
  const row = record(own(models.catalog, route.modelId));
  if (row === null || providerOf(row) !== providerId || upstreamModelOf(row, route.modelId) !== route.model) throw new Error("private_model_unavailable");
  const base = httpUrl(provider.base_url);
  if (base === null) throw new Error("private_model_unavailable");
  const apiFormat = format(row.api_format ?? row.api_format_override) ?? format(provider.api_format) ?? "openai";
  let requestProfile: ProviderRequestProfile;
  try { requestProfile = llmGateway.resolveProviderRequestProfile(provider); } catch { throw new Error("private_model_unavailable"); }
  const reference = typeof provider.credential_ref === "string" ? provider.credential_ref.trim() : "";
  let apiKey = "";
  if (reference !== "") {
    if (!reference.startsWith("file:") || reference.length <= 5) throw new Error("private_model_credential_unavailable");
    const credentials = readJson(join(tenantRoot, "runtime", "runtime-credentials.json")) ?? {};
    const value = own(credentials, reference.slice(5));
    if (typeof value !== "string" || value === "") throw new Error("private_model_credential_unavailable");
    apiKey = value;
  }
  // Mirrors the Runtime's own route (llm-gateway routes.ts + model-config.ts effectiveEndpoint) so the owner's model
  // is called exactly as the owner's own Runtime would call it.
  let baseUrl = base.toString().replace(/\/+$/u, "");
  if (apiFormat === "anthropic" && !baseUrl.endsWith("/v1")) baseUrl = `${baseUrl}/v1`;
  const custom = apiFormat === "anthropic" ? provider.messages_endpoint : apiFormat === "openai-responses" ? provider.responses_endpoint : provider.chat_endpoint;
  const endpoint = typeof custom === "string" && custom.trim() !== "" ? custom.trim() : PRIVATE_MODEL_ROUTES[apiFormat];
  if (!endpoint.startsWith("/") || endpoint.includes("..")) throw new Error("private_model_unavailable");
  return { url: `${baseUrl}${endpoint}`, apiFormat, requestProfile, apiKey };
}

/** Default completion entrypoint per format: the only route a private proxy call may use. */
export const PRIVATE_MODEL_ROUTES: Record<PrivateModelApiFormat, string> = {
  openai: "/chat/completions",
  "openai-responses": "/responses",
  anthropic: "/messages",
};
