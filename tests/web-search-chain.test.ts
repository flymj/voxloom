import { expect, test } from "bun:test";

import { describeSearchChain, searchWebWithFallback, webSearchProviderChain } from "../src/web/search-chain.ts";

const BING = '<li class="b_algo"><h2><a href="https://example.com/bing">Bing hit</a></h2><p>bing snippet</p></li>';
const exaOk = { results: [{ title: "Exa hit", url: "https://example.com/exa", text: "exa snippet" }] };
const braveOk = { web: { results: [{ title: "Brave hit", url: "https://example.com/brave", description: "brave snippet" }] } };

type Behavior = Response | "throw" | "hang";
function fetchFor(behaviors: Partial<Record<"exa" | "brave" | "keyless", Behavior>>, seen: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const provider = url.includes("exa.ai") ? "exa" : url.includes("search.brave.com") ? "brave" : "keyless";
    seen.push(provider);
    const behavior = behaviors[provider] ?? (provider === "keyless" ? new Response(BING) : new Response("{}", { status: 500 }));
    if (behavior === "throw") throw new Error("socket hang up");
    if (behavior === "hang") {
      return await new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    }
    return behavior.clone();
  }) as unknown as typeof fetch;
}
const both = { exaApiKey: "exa-key", braveApiKey: "brave-key" };

test("chain order is Exa, Brave, keyless and skips unconfigured providers", () => {
  expect(webSearchProviderChain(both)).toEqual(["exa", "brave", "keyless"]);
  expect(webSearchProviderChain({ exaApiKey: null, braveApiKey: "b" })).toEqual(["brave", "keyless"]);
  expect(webSearchProviderChain({ exaApiKey: null, braveApiKey: null })).toEqual(["keyless"]);
});

test("Exa answers first without fallback", async () => {
  const seen: string[] = [];
  const result = await searchWebWithFallback({ query: "q", config: both, fetchImpl: fetchFor({ exa: Response.json(exaOk) }, seen) });
  expect(result.provider).toBe("exa");
  expect(result.failures).toEqual([]);
  expect(seen).toEqual(["exa"]);
});

for (const [label, behavior, reason] of [
  ["auth", new Response("no", { status: 401 }), "auth"],
  ["rate limit", new Response("slow", { status: 429 }), "rate_limited"],
  ["5xx", new Response("boom", { status: 503 }), "upstream"],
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
    expect(result.failures).toEqual([{ provider: "exa", reason }]);
    expect(logged).toEqual([`exa:${reason}->brave`]);
  });
}

test("timeout falls back", async () => {
  const result = await searchWebWithFallback({
    query: "q", config: both, timeoutMs: 20,
    fetchImpl: fetchFor({ exa: "hang", brave: Response.json(braveOk) }),
  });
  expect(result.provider).toBe("brave");
  expect(result.failures).toEqual([{ provider: "exa", reason: "timeout" }]);
});

test("Exa and Brave failing fall back to keyless", async () => {
  const result = await searchWebWithFallback({
    query: "q", config: both,
    fetchImpl: fetchFor({ exa: new Response("", { status: 401 }), brave: new Response("", { status: 429 }) }),
  });
  expect(result.provider).toBe("keyless");
  expect(result.results[0]?.title).toBe("Bing hit");
  expect(describeSearchChain(result)).toBe("[search provider: keyless; fallbacks: exa: auth, brave: rate_limited]");
  expect(describeSearchChain(result)).not.toContain("key-");
});

test("all providers failing reports none", async () => {
  const result = await searchWebWithFallback({
    query: "q", config: { exaApiKey: null, braveApiKey: null },
    fetchImpl: fetchFor({ keyless: new Response("<html></html>") }),
  });
  expect(result.provider).toBeNull();
  expect(describeSearchChain(result)).toContain("keyless: empty");
});

test("invalid input stops the chain", async () => {
  const seen: string[] = [];
  await expect(searchWebWithFallback({
    query: "q", config: both, fetchImpl: fetchFor({ exa: new Response("bad", { status: 400 }) }, seen),
  })).rejects.toThrow(/rejected the query/u);
  expect(seen).toEqual(["exa"]);
});
