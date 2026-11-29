import { clampSearchCount, WebSearchError, type WebSearchResult } from "./search-contract.ts";

interface PaidSearchInput {
  query: string;
  count?: number;
  apiKey: string;
  fetchImpl?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

async function requestSearchJson(
  provider: "Brave Search" | "Exa",
  rawApiKey: string,
  send: (apiKey: string) => Promise<Response>,
): Promise<unknown> {
  const apiKey = rawApiKey.trim();
  if (apiKey === "") {
    throw new WebSearchError("missing_key", `${provider} API key is not configured`);
  }

  let response: Response;
  try {
    response = await send(apiKey);
  } catch (error) {
    throw new WebSearchError("network", error instanceof Error ? error.message : String(error));
  }
  if (response.status === 401 || response.status === 403) {
    throw new WebSearchError("auth", `${provider} rejected the API key (${response.status})`);
  }
  if (response.status === 400 || response.status === 422) {
    throw new WebSearchError("invalid_input", `${provider} rejected the query (${response.status})`);
  }
  if (response.status === 429) {
    throw new WebSearchError("rate_limited", `${provider} rate limit exceeded`);
  }
  if (!response.ok) {
    throw new WebSearchError("upstream", `${provider} returned HTTP ${response.status}`);
  }
  try {
    return await response.json();
  } catch (error) {
    throw new WebSearchError(
      "upstream",
      `${provider} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function searchWeb(input: PaidSearchInput): Promise<WebSearchResult[]> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const payload = await requestSearchJson("Brave Search", input.apiKey, apiKey => {
    const query = new URLSearchParams({
      q: input.query,
      count: String(clampSearchCount(input.count)),
    });
    return fetchImpl(`https://api.search.brave.com/res/v1/web/search?${query}`, {
      headers: {
        "X-Subscription-Token": apiKey,
        Accept: "application/json",
      },
    });
  });
  const web = isRecord(payload) ? payload.web : undefined;
  const results = isRecord(web) ? web.results : undefined;
  if (!Array.isArray(results)) return [];
  return results.filter(isRecord).map((item) => ({
    title: text(item.title),
    url: text(item.url),
    description: text(item.description),
  }));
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

export async function searchWebExa(input: PaidSearchInput): Promise<WebSearchResult[]> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const payload = await requestSearchJson("Exa", input.apiKey, apiKey =>
    fetchImpl("https://api.exa.ai/search", {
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
    }));
  const results = isRecord(payload) ? payload.results : undefined;
  if (!Array.isArray(results)) return [];
  return results.filter(isRecord).map((item) => ({
    title: text(item.title),
    url: text(item.url),
    description: descriptionOf(item),
  }));
}
