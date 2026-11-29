import { expect, test } from "bun:test";
import { searchWeb, searchWebExa } from "../src/web/paid-search.ts";

import {
  WebSearchError,
  type WebSearchErrorCode,
  type WebSearchResult,
} from "../src/web/search-contract.ts";

function stubFetch(payload: unknown, status = 200): {
  calls: Array<{ url: string; headers: Record<string, string> }>;
  fetchImpl: typeof fetch;
} {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    const raw = new Headers(init?.headers ?? {});
    raw.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    calls.push({ url, headers });
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const SAMPLE = {
  web: {
    results: [
      {
        title: "Bun Runtime",
        url: "https://bun.sh/",
        description: "A fast JavaScript runtime.",
      },
      { title: "Second", url: "https://example.com/2" },
    ],
  },
};

test("searchWeb sends the Brave request shape and normalizes results", async () => {
  const { calls, fetchImpl } = stubFetch(SAMPLE);
  const results = await searchWeb({
    query: "bun runtime",
    apiKey: "BSA-key",
    fetchImpl,
  });
  expect(calls).toHaveLength(1);
  const first = calls[0]!;
  const url = new URL(first.url);
  expect(url.origin + url.pathname).toBe(
    "https://api.search.brave.com/res/v1/web/search",
  );
  expect(url.searchParams.get("q")).toBe("bun runtime");
  expect(url.searchParams.get("count")).toBe("5");
  expect(first.headers["x-subscription-token"]).toBe("BSA-key");
  expect(first.headers.accept).toContain("application/json");
  expect(results).toEqual([
    {
      title: "Bun Runtime",
      url: "https://bun.sh/",
      description: "A fast JavaScript runtime.",
    },
    { title: "Second", url: "https://example.com/2", description: "" },
  ] satisfies WebSearchResult[]);
});

test("searchWeb clamps count into the Brave bounds", async () => {
  const low = stubFetch(SAMPLE);
  await searchWeb({ query: "q", count: 0, apiKey: "k", fetchImpl: low.fetchImpl });
  expect(new URL(low.calls[0]!.url).searchParams.get("count")).toBe("1");

  const high = stubFetch(SAMPLE);
  await searchWeb({ query: "q", count: 99, apiKey: "k", fetchImpl: high.fetchImpl });
  expect(new URL(high.calls[0]!.url).searchParams.get("count")).toBe("10");
});

test("searchWeb returns an empty list when Brave has no web results", async () => {
  const { fetchImpl } = stubFetch({ web: {} });
  expect(await searchWeb({ query: "nothing", apiKey: "k", fetchImpl })).toEqual([]);
});

test("searchWeb maps upstream failures to typed codes", async () => {
  const cases: Array<[number, WebSearchErrorCode]> = [
    [401, "auth"],
    [429, "rate_limited"],
    [503, "upstream"],
  ];
  for (const [status, code] of cases) {
    const { fetchImpl } = stubFetch({ error: "nope" }, status);
    const error = await searchWeb({ query: "q", apiKey: "k", fetchImpl }).catch(
      (cause) => cause,
    );
    expect(error).toBeInstanceOf(WebSearchError);
    expect((error as WebSearchError).code).toBe(code);
  }

  const networkFetch = (async () => {
    throw new Error("socket hang up");
  }) as unknown as typeof fetch;
  const network = await searchWeb({ query: "q", apiKey: "k", fetchImpl: networkFetch }).catch(
    (cause) => cause,
  );
  expect((network as WebSearchError).code).toBe("network");
});

test("searchWeb refuses to call upstream without an api key", async () => {
  const { calls, fetchImpl } = stubFetch(SAMPLE);
  const error = await searchWeb({ query: "q", apiKey: "  ", fetchImpl }).catch(
    (cause) => cause,
  );
  expect((error as WebSearchError).code).toBe("missing_key");
  expect(calls).toEqual([]);
});

test("searchWebExa sends the paid request and retains description precedence", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, ...(init === undefined ? {} : { init }) });
    return Response.json({ results: [
      { title: "Summary", url: "https://example.com/1", summary: "summary", highlights: ["ignored"] },
      { title: "Highlights", url: "https://example.com/2", highlights: ["first", 0, "second"], text: "ignored" },
      { title: "Text", url: "https://example.com/3", text: "x".repeat(500) },
    ] });
  }) as unknown as typeof fetch;

  const results = await searchWebExa({ query: "q", count: 99, apiKey: " exa-key ", fetchImpl });
  expect(calls).toHaveLength(1);
  const { url, init } = calls[0]!;
  expect(url).toBe("https://api.exa.ai/search");
  expect(init?.method).toBe("POST");
  expect(new Headers(init?.headers).get("x-api-key")).toBe("exa-key");
  expect(JSON.parse(String(init?.body))).toEqual({
    query: "q",
    numResults: 10,
    contents: { text: { maxCharacters: 800 } },
  });
  expect(results.map(result => result.description)).toEqual(["summary", "first second", "x".repeat(400)]);
});
