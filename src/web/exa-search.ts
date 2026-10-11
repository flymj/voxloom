import {
  clampSearchCount,
  WebSearchError,
  type WebSearchResult,
} from "./brave-search.ts";

const SEARCH_ENDPOINT = "https://api.exa.ai/search";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function descriptionOf(result: Record<string, unknown>): string {
  const summary = text(result.summary);
  if (summary !== "") return summary;
  const highlights = Array.isArray(result.highlights)
    ? result.highlights.map(text).filter((item) => item !== "").join(" ")
    : "";
  if (highlights !== "") return highlights;
  return text(result.text).slice(0, 400);
}

export async function searchWebExa(input: {
  query: string;
  count?: number;
  apiKey: string;
  fetchImpl?: typeof fetch;
}): Promise<WebSearchResult[]> {
  const apiKey = input.apiKey.trim();
  if (apiKey === "") {
    throw new WebSearchError("missing_key", "Exa API key is not configured");
  }
  const fetchImpl = input.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(SEARCH_ENDPOINT, {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        query: input.query,
        numResults: clampSearchCount(input.count),
        contents: { text: { maxCharacters: 800 } },
      }),
    });
  } catch (error) {
    throw new WebSearchError(
      "network",
      error instanceof Error ? error.message : String(error),
    );
  }
  if (response.status === 401 || response.status === 403) {
    throw new WebSearchError("auth", `Exa rejected the API key (${response.status})`);
  }
  if (response.status === 400 || response.status === 422) {
    throw new WebSearchError("invalid_input", `Exa rejected the query (${response.status})`);
  }
  if (response.status === 429) {
    throw new WebSearchError("rate_limited", "Exa rate limit exceeded");
  }
  if (!response.ok) {
    throw new WebSearchError("upstream", `Exa returned HTTP ${response.status}`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw new WebSearchError(
      "upstream",
      `Exa returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const results = isRecord(payload) ? payload.results : undefined;
  if (!Array.isArray(results)) return [];
  return results.filter(isRecord).map((item) => ({
    title: text(item.title),
    url: text(item.url),
    description: descriptionOf(item),
  }));
}
