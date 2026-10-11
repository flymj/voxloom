export interface WebSearchResult {
  title: string;
  url: string;
  description: string;
}

export type WebSearchErrorCode =
  | "missing_key"
  | "auth"
  | "rate_limited"
  | "upstream"
  | "timeout"
  | "invalid_input"
  | "network";

export class WebSearchError extends Error {
  readonly code: WebSearchErrorCode;

  constructor(code: WebSearchErrorCode, message: string) {
    super(message);
    this.name = "WebSearchError";
    this.code = code;
  }
}

const SEARCH_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
const MIN_COUNT = 1;
const MAX_COUNT = 10;
const DEFAULT_COUNT = 5;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function clampSearchCount(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_COUNT;
  return Math.min(MAX_COUNT, Math.max(MIN_COUNT, Math.trunc(value)));
}

export async function searchWeb(input: {
  query: string;
  count?: number;
  apiKey: string;
  fetchImpl?: typeof fetch;
}): Promise<WebSearchResult[]> {
  const apiKey = input.apiKey.trim();
  if (apiKey === "") {
    throw new WebSearchError("missing_key", "Brave Search API key is not configured");
  }
  const fetchImpl = input.fetchImpl ?? fetch;
  const query = new URLSearchParams({
    q: input.query,
    count: String(clampSearchCount(input.count)),
  });
  let response: Response;
  try {
    response = await fetchImpl(`${SEARCH_ENDPOINT}?${query}`, {
      headers: {
        "X-Subscription-Token": apiKey,
        Accept: "application/json",
      },
    });
  } catch (error) {
    throw new WebSearchError(
      "network",
      error instanceof Error ? error.message : String(error),
    );
  }
  if (response.status === 401 || response.status === 403) {
    throw new WebSearchError("auth", `Brave Search rejected the API key (${response.status})`);
  }
  if (response.status === 400 || response.status === 422) {
    throw new WebSearchError("invalid_input", `Brave Search rejected the query (${response.status})`);
  }
  if (response.status === 429) {
    throw new WebSearchError("rate_limited", "Brave Search rate limit exceeded");
  }
  if (!response.ok) {
    throw new WebSearchError("upstream", `Brave Search returned HTTP ${response.status}`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw new WebSearchError(
      "upstream",
      `Brave Search returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const web = isRecord(payload) ? payload.web : undefined;
  const results = isRecord(web) ? web.results : undefined;
  if (!Array.isArray(results)) return [];
  return results.filter(isRecord).map((item) => ({
    title: text(item.title),
    url: text(item.url),
    description: text(item.description),
  }));
}
