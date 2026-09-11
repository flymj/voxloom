import { expect, test } from "bun:test";

import {
  assertPublicUrl,
  extractPageText,
  fetchPage,
  PageFetchError,
} from "../src/web/page-fetch.ts";

const BLOCKED = [
  "http://127.0.0.1:8080/admin",
  "http://localhost/x",
  "http://[::1]/x",
  "http://0.0.0.0/x",
  "http://10.0.0.1/x",
  "http://172.16.4.4/x",
  "http://192.168.1.1/x",
  "http://169.254.169.254/latest/meta-data/",
  "http://100.64.0.1/x",
  "http://nas.local/x",
  "http://svc.internal/x",
  "http://host.localhost/x",
  "http://metadata.google.internal/x",
  "file:///etc/passwd",
  "ftp://example.com/file",
  "gopher://example.com/",
];

test("assertPublicUrl rejects loopback, private, link-local and non-http targets", () => {
  for (const url of BLOCKED) {
    expect(() => assertPublicUrl(url), url).toThrow(PageFetchError);
  }
  expect(() => assertPublicUrl("not a url")).toThrow(PageFetchError);
  expect(assertPublicUrl("https://example.com/a?b=1#c")).toBeInstanceOf(URL);
  expect(assertPublicUrl("http://example.com/").hostname).toBe("example.com");
});

test("fetchPage follows redirects but re-checks every hop", async () => {
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "https://example.com/start") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://example.com/final" },
      });
    }
    return new Response("<html><body><p>final page</p></body></html>", {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }) as unknown as typeof fetch;
  const page = await fetchPage({ url: "https://example.com/start", fetchImpl });
  expect(page.url).toBe("https://example.com/final");
  expect(page.text).toContain("final page");

  const sneaky = (async (input: string | URL | Request) => {
    if (String(input) === "https://example.com/start") {
      return new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      });
    }
    return new Response("secret", { headers: { "content-type": "text/plain" } });
  }) as unknown as typeof fetch;
  const error = await fetchPage({ url: "https://example.com/start", fetchImpl: sneaky }).catch(
    (cause) => cause,
  );
  expect((error as PageFetchError).code).toBe("blocked_url");
});

test("fetchPage bounds redirects and body size", async () => {
  const loop = (async () =>
    new Response(null, { status: 302, headers: { location: "https://example.com/next" } })) as unknown as typeof fetch;
  const redirectError = await fetchPage({ url: "https://example.com/a", fetchImpl: loop }).catch(
    (cause) => cause,
  );
  expect((redirectError as PageFetchError).code).toBe("too_many_redirects");

  const huge = (async () =>
    new Response("x".repeat(5_000), { headers: { "content-type": "text/plain" } })) as unknown as typeof fetch;
  const sizeError = await fetchPage({
    url: "https://example.com/big",
    fetchImpl: huge,
    maxBytes: 1_000,
  }).catch((cause) => cause);
  expect((sizeError as PageFetchError).code).toBe("too_large");
});

test("fetchPage rejects unsupported content types", async () => {
  const binary = (async () =>
    new Response(new Uint8Array([1, 2, 3]), {
      headers: { "content-type": "application/octet-stream" },
    })) as unknown as typeof fetch;
  const error = await fetchPage({ url: "https://example.com/blob", fetchImpl: binary }).catch(
    (cause) => cause,
  );
  expect((error as PageFetchError).code).toBe("unsupported_type");
});

test("extractPageText drops scripts, styles and tags but keeps readable text", () => {
  const html = [
    "<html><head><title>T</title>",
    "<style>.a{color:red}</style>",
    "<script>var secret = 'x';</script>",
    "</head><body>",
    "<!-- comment --><noscript>no js</noscript>",
    "<h1>Heading</h1>",
    "<p>First   paragraph.</p>",
    "<div><a href=\"/x\">Link</a> tail</div>",
    "<ul><li>one</li><li>two</li></ul>",
    "</body></html>",
  ].join("\n");
  const text = extractPageText(html);
  expect(text).toContain("Heading");
  expect(text).toContain("First paragraph.");
  expect(text).toContain("Link tail");
  expect(text).toContain("one");
  expect(text).not.toContain("secret");
  expect(text).not.toContain("color:red");
  expect(text).not.toContain("no js");
  expect(text).not.toContain("<");
  expect(text).not.toMatch(/\n{3,}/u);
});

test("extractPageText decodes common entities and caps length", () => {
  const text = extractPageText("<p>a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39;</p>");
  expect(text).toContain('a & b <c> "d" \'e\'');
  const capped = extractPageText(`<p>${"word ".repeat(20_000)}</p>`);
  expect(capped.length).toBeLessThanOrEqual(20_000);
});
