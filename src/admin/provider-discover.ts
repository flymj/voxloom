import type { ProviderProvision } from "../config/provisions.ts";

export type ProviderDiscoverResult =
  | { status: "listed"; models: string[]; contextWindows?: Record<string, number> }
  | { status: "auth_required"; message: string }
  | { status: "unreachable"; message: string };

const MAX_RESPONSE_CHARS = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_CONTEXT_WINDOW = 4_096;
const MAX_CONTEXT_WINDOW = 10_000_000;

function extractContextWindow(obj: Record<string, unknown>): number | undefined {
  const limits = typeof obj.limits === "object" && obj.limits !== null && !Array.isArray(obj.limits)
    ? (obj.limits as Record<string, unknown>)
    : null;
  for (const raw of [
    obj.context_window,
    obj.context_length,
    obj.contextWindow,
    obj.max_model_len,
    obj.input_token_limit,
    limits?.context,
  ]) {
    const num = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
    if (typeof num === "number" && Number.isSafeInteger(num) && num >= MIN_CONTEXT_WINDOW && num <= MAX_CONTEXT_WINDOW) {
      return num;
    }
  }
  return undefined;
}

function extractDiscoveredModels(payload: unknown): { models: string[]; contextWindows: Record<string, number> } {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return { models: [], contextWindows: {} };
  const record = payload as Record<string, unknown>;
  const rawList = Array.isArray(record.data) ? record.data : Array.isArray(record.models) ? record.models : null;
  if (rawList === null) return { models: [], contextWindows: {} };
  const models: string[] = [];
  const contextWindows: Record<string, number> = {};
  for (const item of rawList) {
    let rawId: unknown;
    let obj: Record<string, unknown> | null = null;
    if (typeof item === "string") rawId = item;
    else if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      obj = item as Record<string, unknown>;
      rawId = obj.id ?? obj.name;
    }
    if (typeof rawId !== "string") continue;
    const trimmed = rawId.trim();
    if (trimmed === "" || trimmed.length > 200) continue;
    if (!models.includes(trimmed)) models.push(trimmed);
    if (obj !== null && contextWindows[trimmed] === undefined) {
      const ctx = extractContextWindow(obj);
      if (ctx !== undefined) contextWindows[trimmed] = ctx;
    }
  }
  return { models, contextWindows };
}

function scrubSecret(text: string, secret: string): string {
  if (secret === "") return text;
  const trimmed = secret.trim();
  let cleaned = text.split(secret).join("[redacted]");
  if (trimmed !== "" && trimmed !== secret) cleaned = cleaned.split(trimmed).join("[redacted]");
  return cleaned;
}

/**
 * Queries a provider's `/models` endpoint server-side using the stored API key.
 * Never leaks the key or throws raw network errors onto the HTTP wire.
 */
export async function discoverProviderModels(
  provider: Pick<ProviderProvision, "baseUrl" | "apiKey" | "apiFormat">,
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<ProviderDiscoverResult> {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const trimmed = provider.baseUrl.trim().replace(/\/+$/u, "");
  const candidates = trimmed.endsWith("/v1")
    ? [`${trimmed}/models`]
    : [`${trimmed}/models`, `${trimmed}/v1/models`];

  const headers: Record<string, string> = { accept: "application/json" };
  if (provider.apiFormat === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
    if (provider.apiKey !== "") headers["x-api-key"] = provider.apiKey;
  } else if (provider.apiKey !== "") {
    headers.authorization = `Bearer ${provider.apiKey}`;
  }

  let lastUnreachable: ProviderDiscoverResult | null = null;
  for (let index = 0; index < candidates.length; index += 1) {
    const endpoint = candidates[index]!;
    try {
      const response = await fetchImpl(endpoint, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 401 || response.status === 403) {
        return {
          status: "auth_required",
          message: provider.apiKey === ""
            ? "This provider requires an API key to list models."
            : "The endpoint rejected the configured API key (HTTP 401/403).",
        };
      }
      if ((response.status === 404 || response.status === 405) && index + 1 < candidates.length) {
        lastUnreachable = { status: "unreachable", message: `Could not reach ${endpoint}: HTTP ${response.status}.` };
        continue;
      }
      if (!response.ok) {
        return { status: "unreachable", message: `Endpoint returned HTTP ${response.status}.` };
      }
      const text = await response.text();
      if (text.length > MAX_RESPONSE_CHARS) {
        return { status: "unreachable", message: "Model list response exceeded size limit." };
      }
      const { models, contextWindows } = extractDiscoveredModels(JSON.parse(text));
      if (models.length === 0) {
        return { status: "unreachable", message: "Endpoint responded, but returned no model IDs." };
      }
      return {
        status: "listed",
        models,
        ...(Object.keys(contextWindows).length > 0 ? { contextWindows } : {}),
      };
    } catch (error) {
      const detail = scrubSecret(error instanceof Error ? error.message : String(error), provider.apiKey);
      lastUnreachable = { status: "unreachable", message: `Could not reach ${endpoint}: ${detail}` };
    }
  }
  return lastUnreachable ?? { status: "unreachable", message: "Could not reach provider endpoint." };
}
