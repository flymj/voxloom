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

test("keyless search prefers the public Exa tool and returns usable source URLs", async () => {
  const seen: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push(String(input));
    const rpc = JSON.parse(String(init?.body));
    expect(rpc.params.arguments.query).toBe("site:arm.com Neoverse");
    expect(rpc.params.arguments.numResults).toBe(2);
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text:
      "Title: Arm Neoverse\nURL: https://www.arm.com/neoverse\nPublished: 2026-01-01\nText: Infrastructure CPU cores.\n\nTitle: Other result\nURL: javascript:alert(1)\nText: invalid" }] } });
  }) as typeof fetch;
  expect(await searchWebKeyless({ query: "site:arm.com Neoverse", count: 2, fetchImpl })).toEqual([
    { title: "Arm Neoverse", url: "https://www.arm.com/neoverse", description: "Infrastructure CPU cores." },
  ]);
  expect(seen).toEqual(["https://mcp.exa.ai/mcp"]);
});

test("public Exa SSE responses preserve result boundaries and reject credential URLs", async () => {
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const rpc = JSON.parse(String(init?.body));
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    const result = { content: [{ type: "text", text: "Title: Safe\nURL: https://www.arm.com/neoverse\nText: Safe description.\n\nTitle: Private\nURL: https://secret:password@example.com/\nText: Skip." }] };
    return new Response(`data: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result })}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  }) as typeof fetch;
  expect(await searchWebKeyless({ query: "Neoverse", fetchImpl })).toEqual([
    { title: "Safe", url: "https://www.arm.com/neoverse", description: "Safe description." },
  ]);
});

for (const body of ["malformed response", "x".repeat(512_001)]) {
  test(`public search ${body.length > 100 ? "oversize" : "malformed"} response falls back to Bing`, async () => {
    const seen: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      seen.push(String(input));
      return String(input).includes("mcp.exa.ai") ? new Response(body, { headers: { "content-type": "application/json" } }) : new Response(SAMPLE);
    }) as typeof fetch;
    expect((await searchWebKeyless({ query: "typescript", count: 1, fetchImpl }))[0]?.title).toBe("TypeScript & Tutorial");
    expect(seen).toHaveLength(2);
  });
}

test("Bing tracking URLs are decoded into public source URLs", () => {
  const source = "https://www.arm.com/neoverse?a=1&b=2";
  const encoded = Buffer.from(source).toString("base64url");
  const html = `<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?!&amp;u=a1${encoded}&amp;ntb=1">Arm</a></h2></li>`;
  expect(parseBingResults(html)[0]?.url).toBe(source);
});

test("URL entity decoding handles decimal characters and malformed numeric entities", () => {
  expect(parseBingResults('<li class="b_algo"><h2><a href="https://e.example/?q=&#65;">Hit</a></h2></li>')[0]?.url).toBe("https://e.example/?q=A");
  expect(() => parseBingResults('<li class="b_algo"><h2><a href="https://e.example/?q=&#99999999;">Hit</a></h2></li>')).not.toThrow();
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
    "https://mcp.exa.ai/mcp",
    "https://cn.bing.com/search",
    "https://www.bing.com/search",
  ]);
  expect(results).toHaveLength(1);
});

test("site-constrained searches do not pass unrelated cached Bing hits as success", async () => {
  const fetchImpl = (async (input: string | URL | Request) => {
    if (String(input).includes("mcp.exa.ai")) return new Response("unavailable", { status: 503 });
    return new Response('<li class="b_algo"><h2><a href="https://quotes.example/">Unrelated quotes</a></h2></li>');
  }) as typeof fetch;
  expect(await searchWebKeyless({ query: "site:arm.com Neoverse", fetchImpl })).toEqual([]);
});
