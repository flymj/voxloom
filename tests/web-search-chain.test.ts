import { expect, test } from "bun:test";

import { describeSearchChain, searchWebWithFallback } from "../src/web/search-chain.ts";

const BING = '<li class="b_algo"><h2><a href="https://example.com/bing">Bing hit</a></h2><p>bing snippet</p></li>';
const exaOk = { results: [{ title: "Exa hit", url: "https://example.com/exa", text: "exa snippet" }] };
const braveOk = { web: { results: [{ title: "Brave hit", url: "https://example.com/brave", description: "brave snippet" }] } };

type Behavior = Response | "throw" | "hang";
function fetchFor(behaviors: Partial<Record<"exa" | "brave" | "public" | "bing", Behavior>>, seen: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const host = new URL(url).hostname;
    const provider = host === "api.exa.ai" ? "exa" : host === "mcp.exa.ai" ? "public" : host === "api.search.brave.com" ? "brave" : "bing";
    seen.push(provider);
    const behavior = behaviors[provider] ?? new Response("{}", { status: 500 });
    if (behavior === "throw") throw new Error("socket hang up");
    if (behavior === "hang") {
      return await new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    }
    return behavior.clone();
  }) as unknown as typeof fetch;
}
const both = { exaApiKey: "exa-key", braveApiKey: "brave-key" };

test("the search chain skips unconfigured paid providers", async () => {
  for (const [config, expected] of [
    [{ exaApiKey: null, braveApiKey: "b" }, ["public", "bing", "brave"]],
    [{ exaApiKey: "e", braveApiKey: null }, ["public", "bing", "exa"]],
    [{ exaApiKey: null, braveApiKey: null }, ["public", "bing"]],
  ] as const) {
    const seen: string[] = [];
    await searchWebWithFallback({ query: "q", config, fetchImpl: fetchFor({}, seen) });
    expect(seen).toEqual([...expected]);
  }
});

test("public Exa succeeds with paid keys configured without calling keyed endpoints", async () => {
  const seen: string[] = [];
  const publicOk = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "Title: Public hit\nURL: https://example.com/public\nText: public snippet" }] } };
  const result = await searchWebWithFallback({ query: "q", config: both, fetchImpl: fetchFor({ public: Response.json(publicOk), exa: Response.json(exaOk), brave: Response.json(braveOk) }, seen) });
  expect(result.provider).toBe("keyless");
  expect(result.results[0]?.url).toBe("https://example.com/public");
  expect(result.failures).toEqual([]);
  expect(seen).toEqual(["public"]);
});

test("Bing keyless success avoids paid providers after public Exa fails", async () => {
  const seen: string[] = [];
  const result = await searchWebWithFallback({ query: "q", config: both, fetchImpl: fetchFor({ bing: new Response(BING), exa: Response.json(exaOk) }, seen) });
  expect(result.provider).toBe("keyless");
  expect(result.results[0]?.title).toBe("Bing hit");
  expect(result.failures).toEqual([]);
  expect(seen).toEqual(["public", "bing"]);
});

for (const [label, behavior, reason] of [
  ["empty", new Response("<html></html>"), "empty"],
  ["error", new Response("unavailable", { status: 503 }), "upstream"],
] as const) {
  test(`keyless ${label} falls back to configured Exa`, async () => {
    const seen: string[] = [];
    const result = await searchWebWithFallback({ query: "q", config: both, fetchImpl: fetchFor({ bing: behavior, exa: Response.json(exaOk) }, seen) });
    expect(result.provider).toBe("exa");
    expect(result.results[0]?.title).toBe("Exa hit");
    expect(result.failures).toEqual([{ provider: "keyless", reason }]);
    expect(seen).toEqual(label === "empty" ? ["public", "bing", "bing", "exa"] : ["public", "bing", "exa"]);
  });
}

for (const [label, behavior, reason] of [
  ["auth", new Response("no", { status: 401 }), "auth"],
  ["rate limit", new Response("slow", { status: 429 }), "rate_limited"],
  ["5xx", new Response("boom", { status: 503 }), "upstream"],
  ["invalid JSON", new Response("<html></html>"), "upstream"],
  ["network", "throw", "network"],
  ["empty results", Response.json({ results: [] }), "empty"],
] as const) {
  test(`Exa ${label} falls back to Brave`, async () => {
    const logged: string[] = [];
    const result = await searchWebWithFallback({
      query: "q", config: both,
      fetchImpl: fetchFor({ exa: behavior as Behavior, brave: Response.json(braveOk) }),
      onFallback: (failure, next) => logged.push(`${failure.provider}:${failure.reason}->${next}`),
    });
    expect(result.provider).toBe("brave");
    expect(result.failures).toEqual([{ provider: "keyless", reason: "upstream" }, { provider: "exa", reason }]);
    expect(logged).toEqual(["keyless:upstream->exa", `exa:${reason}->brave`]);
  });
}

test("timeout falls back", async () => {
  const result = await searchWebWithFallback({
    query: "q", config: both, timeoutMs: 20,
    fetchImpl: fetchFor({ exa: "hang", brave: Response.json(braveOk) }),
  });
  expect(result.provider).toBe("brave");
  expect(result.failures).toEqual([{ provider: "keyless", reason: "upstream" }, { provider: "exa", reason: "timeout" }]);
});

test("all configured providers failing reports ordered failures without secrets", async () => {
  const result = await searchWebWithFallback({
    query: "q", config: both,
    fetchImpl: fetchFor({ exa: new Response("", { status: 401 }), brave: new Response("", { status: 429 }) }),
  });
  expect(result.provider).toBeNull();
  expect(describeSearchChain(result)).toBe("[search provider: none; fallbacks: keyless: upstream, exa: auth, brave: rate_limited]");
  expect(describeSearchChain(result)).not.toContain("exa-key");
  expect(describeSearchChain(result)).not.toContain("brave-key");
});

test("all providers failing reports none", async () => {
  const result = await searchWebWithFallback({
    query: "q", config: { exaApiKey: null, braveApiKey: null },
    fetchImpl: fetchFor({ bing: new Response("<html></html>") }),
  });
  expect(result.provider).toBeNull();
  expect(describeSearchChain(result)).toContain("keyless: empty");
});

test("invalid input stops the chain", async () => {
  const seen: string[] = [];
  await expect(searchWebWithFallback({
    query: "q", config: both, fetchImpl: fetchFor({ exa: new Response("bad", { status: 400 }) }, seen),
  })).rejects.toThrow(/rejected the query/u);
  expect(seen).toEqual(["public", "bing", "exa"]);
});
