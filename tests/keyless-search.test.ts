import { expect, test } from "bun:test";

import { parseBingResults, searchWebKeyless } from "../src/web/keyless-search.ts";

const SAMPLE = [
  '<ol id="b_results">',
  '<li class="b_algo" data-id iid=SERP.1>',
  '<div class="b_tpcn"><a class="tilk" href="https://www.runoob.com/">runoob.com</a></div>',
  '<h2 class=""><a target="_blank" href="https://www.runoob.com/typescript/ts-tutorial.html">TypeScript &amp; Tutorial</a></h2>',
  '<div class="b_caption"><p class="b_lineclamp2">TypeScript is a <b>typed</b> superset of JavaScript.</p></div>',
  "</li>",
  '<li class="b_algo"><h2><a href="https://www.typescriptlang.org/docs/">Handbook</a></h2><p>Official docs.</p></li>',
  "</ol>",
].join("");

test("parseBingResults extracts titles, urls and snippets from b_algo blocks", () => {
  expect(parseBingResults(SAMPLE)).toEqual([
    {
      title: "TypeScript & Tutorial",
      url: "https://www.runoob.com/typescript/ts-tutorial.html",
      description: "TypeScript is a typed superset of JavaScript.",
    },
    {
      title: "Handbook",
      url: "https://www.typescriptlang.org/docs/",
      description: "Official docs.",
    },
  ]);
});

test("parseBingResults skips blocks without a usable result anchor", () => {
  const html = '<li class="b_algo"><div class="b_tpcn">no result link</div></li>';
  expect(parseBingResults(html)).toEqual([]);
});

test("parseBingResults decodes numeric and named entities", () => {
  const html =
    '<li class="b_algo"><h2><a href="https://e.example/">A &amp; B</a></h2>' +
    "<p>2 &#0183; en&ensp;space &amp; more</p></li>";
  const [result] = parseBingResults(html);
  expect(result?.title).toBe("A & B");
  expect(result?.description).toBe("2 · en space & more");
});

test("searchWebKeyless queries cn.bing and parses the response", async () => {
  let seen = "";
  const fetchImpl = (async (input: string | URL | Request) => {
    seen = String(input);
    return new Response(SAMPLE, { headers: { "content-type": "text/html" } });
  }) as unknown as typeof fetch;
  const results = await searchWebKeyless({ query: "typescript", count: 1, fetchImpl });
  expect(seen).toContain("https://cn.bing.com/search?q=typescript");
  expect(results).toEqual([
    {
      title: "TypeScript & Tutorial",
      url: "https://www.runoob.com/typescript/ts-tutorial.html",
      description: "TypeScript is a typed superset of JavaScript.",
    },
  ]);
});

test("searchWebKeyless reports upstream and network failures", async () => {
  const upstream = (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch;
  await expect(searchWebKeyless({ query: "x", fetchImpl: upstream })).rejects.toThrow(
    /HTTP 503/u,
  );
  const network = (async () => {
    throw new Error("socket hang up");
  }) as unknown as typeof fetch;
  await expect(searchWebKeyless({ query: "x", fetchImpl: network })).rejects.toThrow(
    /socket hang up/u,
  );
});

test("searchWebKeyless falls back to www.bing.com when cn.bing returns no results", async () => {
  const seen: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    const body = url.startsWith("https://cn.bing.com/") ? "<html>home page</html>" : SAMPLE;
    return new Response(body, { headers: { "content-type": "text/html" } });
  }) as unknown as typeof fetch;
  const results = await searchWebKeyless({ query: "typescript", count: 1, fetchImpl });
  expect(seen.map((url) => url.split("?")[0])).toEqual([
    "https://cn.bing.com/search",
    "https://www.bing.com/search",
  ]);
  expect(results).toHaveLength(1);
});
