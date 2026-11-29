import { clampSearchCount, WebSearchError, type WebSearchResult } from "./search-contract.ts";
import { searchWebExaPublic } from "./exa-public-search.ts";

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
        code.slice(code[1]?.toLowerCase() === "x" ? 2 : 1),
        code.startsWith("#x") || code.startsWith("#X") ? 16 : 10,
      );
      return Number.isInteger(point) && point >= 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
        ? String.fromCodePoint(point) : match;
    }
    return NAMED_ENTITIES[code] ?? match;
  });
}

function cleanText(value: string): string {
  return decodeEntities(value.replace(/<[^>]*>/gu, " "))
    .replace(/\s+/gu, " ")
    .trim();
}

function querySiteResults(query: string, results: WebSearchResult[]): WebSearchResult[] {
  const sites = [...query.matchAll(/(?:^|\s)site:(?:\*\.)?([a-z\d.-]+\.[a-z]{2,})(?=\s|\/|$)/giu)]
    .map(match => match[1]!.toLowerCase());
  if (sites.length === 0) return results;
  return results.filter(result => {
    try {
      const host = new URL(result.url).hostname.toLowerCase();
      return sites.some(site => host === site || host.endsWith(`.${site}`));
    } catch { return false; }
  });
}

export function parseBingResults(html: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  for (const block of html.split('<li class="b_algo"').slice(1)) {
    const anchor =
      /<h2[^>]*>\s*<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/u.exec(block) ??
      /<a\b[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/u.exec(block);
    if (anchor === null) continue;
    let url = decodeEntities(anchor[1] ?? "");
    try {
      const redirect = new URL(url);
      if (/(^|\.)bing\.com$/iu.test(redirect.hostname) && redirect.pathname === "/ck/a") {
        const encoded = redirect.searchParams.get("u");
        if (!encoded?.startsWith("a1")) continue;
        url = Buffer.from(encoded.slice(2), "base64url").toString("utf8");
      }
      const source = new URL(url);
      if (!["http:", "https:"].includes(source.protocol) || source.username || source.password) continue;
      url = source.toString();
    } catch { continue; }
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
  // Prefer a search API over scraping HTML that can silently serve unrelated
  // cached results or a challenge page. Bing remains the bounded fallback.
  try {
    const results = querySiteResults(input.query, await searchWebExaPublic(input));
    if (results.length > 0) return results;
  } catch {
    // Public endpoint availability/rate limits must not remove the fallback.
  }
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
    return querySiteResults(input.query, parseBingResults(await response.text())).slice(0, count);
  };
  const primary = await fetchPage(KEYLESS_SEARCH_ENDPOINT);
  if (primary.length > 0) return primary;
  return await fetchPage(KEYLESS_SEARCH_FALLBACK_ENDPOINT);
}
