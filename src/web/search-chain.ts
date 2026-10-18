import { searchWeb, WebSearchError, type WebSearchErrorCode, type WebSearchResult } from "./brave-search.ts";
import { searchWebExa } from "./exa-search.ts";
import { searchWebKeyless } from "./keyless-search.ts";
import type { WebAccessConfig } from "./access-config.ts";

export type WebSearchProvider = "exa" | "brave" | "keyless";

export interface WebSearchAttemptFailure {
  provider: WebSearchProvider;
  /** Short machine reason (auth, rate_limited, upstream, timeout, network, empty, ...). Never carries keys. */
  reason: WebSearchErrorCode | "empty";
}

export interface WebSearchChainResult {
  provider: WebSearchProvider | null;
  results: WebSearchResult[];
  failures: WebSearchAttemptFailure[];
}

export const DEFAULT_PROVIDER_TIMEOUT_MS = 15_000;

/** Exa, then Brave, each only when its key is configured; keyless public search is last. */
export function webSearchProviderChain(config: Pick<WebAccessConfig, "exaApiKey" | "braveApiKey">): WebSearchProvider[] {
  return [
    ...(config.exaApiKey ? ["exa" as const] : []),
    ...(config.braveApiKey ? ["brave" as const] : []),
    "keyless" as const,
  ];
}

function withTimeout(fetchImpl: typeof fetch, timeoutMs: number): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    fetchImpl(input, { ...init, signal: AbortSignal.timeout(timeoutMs) })) as typeof fetch;
}

function classify(error: unknown): WebSearchErrorCode {
  if (error instanceof WebSearchError) {
    if (error.code === "network" && /timed? ?out|abort/iu.test(error.message)) return "timeout";
    return error.code;
  }
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "timeout";
  return "network";
}

/**
 * Runs the ordered provider chain. Falls back on auth, rate limits, upstream
 * errors, timeouts, network failures and empty results; invalid input stops
 * the chain and is rethrown, since another provider would reject it too.
 */
export async function searchWebWithFallback(input: {
  query: string;
  count?: number;
  config: Pick<WebAccessConfig, "exaApiKey" | "braveApiKey">;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  onFallback?: (failure: WebSearchAttemptFailure, next: WebSearchProvider | null) => void;
}): Promise<WebSearchChainResult> {
  const fetchImpl = withTimeout(input.fetchImpl ?? fetch, input.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS);
  const shared = { query: input.query, fetchImpl, ...(input.count === undefined ? {} : { count: input.count }) };
  const chain = webSearchProviderChain(input.config);
  const failures: WebSearchAttemptFailure[] = [];
  for (const [index, provider] of chain.entries()) {
    let results: WebSearchResult[];
    try {
      results = provider === "exa"
        ? await searchWebExa({ ...shared, apiKey: input.config.exaApiKey ?? "" })
        : provider === "brave"
          ? await searchWeb({ ...shared, apiKey: input.config.braveApiKey ?? "" })
          : await searchWebKeyless(shared);
    } catch (error) {
      const reason = classify(error);
      if (reason === "invalid_input") throw error instanceof WebSearchError ? error : new WebSearchError("invalid_input", String(error));
      const failure = { provider, reason };
      failures.push(failure);
      input.onFallback?.(failure, chain[index + 1] ?? null);
      continue;
    }
    if (results.length === 0) {
      const failure = { provider, reason: "empty" as const };
      failures.push(failure);
      input.onFallback?.(failure, chain[index + 1] ?? null);
      continue;
    }
    return { provider, results, failures };
  }
  return { provider: null, results: [], failures };
}

/** One line for the tool result: who answered and who failed, without secrets. */
export function describeSearchChain(result: WebSearchChainResult): string {
  const failed = result.failures.map((item) => `${item.provider}: ${item.reason}`).join(", ");
  return `[search provider: ${result.provider ?? "none"}${failed === "" ? "" : `; fallbacks: ${failed}`}]`;
}
