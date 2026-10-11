import { clampSearchCount, WebSearchError, type WebSearchResult } from "./brave-search.ts";

export const KEYLESS_SEARCH_ENDPOINT = "https://cn.bing.com/search";
// cn.bing.com redirects some egress networks to the Bing home page (no
// results); the global endpoint is tried once when the first page is empty.
export const KEYLESS_SEARCH_FALLBACK_ENDPOINT = "https://www.bing.com/search";

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const NAMED_ENTITIES: Record<string, string> = {
  lt: "<",
  gt: ">",
  quot: '"',
  amp: "&",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  middot: "·",
};

function decodeEntities(value: string): string {
  return value.replace(/&(#[0-9]+|#x[0-9a-fA-F]+|[a-zA-Z]+);/gu, (match, code: string) => {
    if (code.startsWith("#")) {
      const point = Number.parseInt(
        code.slice(2),
        code.startsWith("#x") || code.startsWith("#X") ? 16 : 10,
      );
      return Number.isFinite(point) ? String.fromCodePoint(point) : match;
    }
    return NAMED_ENTITIES[code] ?? match;
  });
}

function cleanText(value: string): string {
  return decodeEntities(value.replace(/<[^>]*>/gu, " "))
    .replace(/\s+/gu, " ")
    .trim();
}

export function parseBingResults(html: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  for (const block of html.split('<li class="b_algo"').slice(1)) {
    const anchor =
      /<h2[^>]*>\s*<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/u.exec(block) ??
      /<a\b[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/u.exec(block);
    if (anchor === null) continue;
    const url = anchor[1] ?? "";
    const title = cleanText(anchor[2] ?? "");
    if (!url.startsWith("http") || title === "") continue;
    const snippet = /<p\b[^>]*>([\s\S]*?)<\/p>/u.exec(block);
    results.push({
      title,
      url,
      description: snippet === null ? "" : cleanText(snippet[1] ?? ""),
    });
  }
  return results;
}

export async function searchWebKeyless(input: {
  query: string;
  count?: number;
  fetchImpl?: typeof fetch;
}): Promise<WebSearchResult[]> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const count = clampSearchCount(input.count);
  const query = new URLSearchParams({ q: input.query, count: String(count) });
  const fetchPage = async (endpoint: string): Promise<WebSearchResult[]> => {
    let response: Response;
    try {
      response = await fetchImpl(`${endpoint}?${query}`, {
        redirect: "follow",
        headers: {
          Accept: "text/html,application/xhtml+xml",
          "User-Agent": USER_AGENT,
        },
      });
    } catch (error) {
      throw new WebSearchError(
        "network",
        error instanceof Error ? error.message : String(error),
      );
    }
    if (!response.ok) {
      throw new WebSearchError("upstream", `Keyless search returned HTTP ${response.status}`);
    }
    return parseBingResults(await response.text()).slice(0, count);
  };
  const primary = await fetchPage(KEYLESS_SEARCH_ENDPOINT);
  if (primary.length > 0) return primary;
  return await fetchPage(KEYLESS_SEARCH_FALLBACK_ENDPOINT);
}
