import { McpClient } from "../mcp/client.ts";
import { clampSearchCount, type WebSearchResult } from "./search-contract.ts";

/** Public read-only endpoint also used by agent-reach; no local CLI or API key required. */
export async function searchWebExaPublic(input: {
  query: string;
  count?: number;
  fetchImpl?: typeof fetch;
}): Promise<WebSearchResult[]> {
  const client = new McpClient({
    url: "https://mcp.exa.ai/mcp",
    handshake: "none",
    timeoutMs: 15_000,
    maxResponseBytes: 512_000,
    ...(input.fetchImpl ? { fetchImpl: (url, init) => input.fetchImpl!(url, init) } : {}),
  });
  try {
    const result = await client.callTool("web_search_exa", {
      query: input.query,
      numResults: clampSearchCount(input.count),
      contextMaxCharacters: 4_000,
    });
    const hits: WebSearchResult[] = [];
    for (const match of result.text.matchAll(/^Title:\s*([^\r\n]+)\r?\nURL:\s*(\S+)([\s\S]*?)(?=^Title:|(?![\s\S]))/gm)) {
      let url: URL;
      try { url = new URL(match[2]!); } catch { continue; }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) continue;
      const description = match[3]!.replace(/^(?:Published|Author):[^\r\n]*\r?\n?/gm, "")
        .replace(/^\s*(?:Text|Highlights):\s*/u, "").replace(/\s+/gu, " ").trim().slice(0, 400);
      hits.push({ title: match[1]!.trim(), url: url.toString(), description });
    }
    return hits.slice(0, clampSearchCount(input.count));
  } finally {
    await client.close();
  }
}
