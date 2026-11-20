import type { ProviderProvision } from "../config/provisions.ts";

export type ProviderDiscoverResult =
  | { status: "listed"; models: string[] }
  | { status: "auth_required"; message: string }
  | { status: "unreachable"; message: string };

const MAX_RESPONSE_CHARS = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

function extractModelIds(payload: unknown): string[] {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return [];
  const record = payload as Record<string, unknown>;
  const rawList = Array.isArray(record.data) ? record.data : Array.isArray(record.models) ? record.models : null;
  if (rawList === null) return [];
  const models: string[] = [];
  for (const item of rawList) {
    let rawId: unknown;
    if (typeof item === "string") rawId = item;
    else if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      rawId = obj.id ?? obj.name;
    }
    if (typeof rawId !== "string") continue;
    const trimmed = rawId.trim();
    if (trimmed === "" || trimmed.length > 200) continue;
    if (!models.includes(trimmed)) models.push(trimmed);
  }
  return models;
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
      const models = extractModelIds(JSON.parse(text));
      if (models.length === 0) {
        return { status: "unreachable", message: "Endpoint responded, but returned no model IDs." };
      }
      return { status: "listed", models };
    } catch (error) {
      const detail = scrubSecret(error instanceof Error ? error.message : String(error), provider.apiKey);
      lastUnreachable = { status: "unreachable", message: `Could not reach ${endpoint}: ${detail}` };
    }
  }
  return lastUnreachable ?? { status: "unreachable", message: "Could not reach provider endpoint." };
}
