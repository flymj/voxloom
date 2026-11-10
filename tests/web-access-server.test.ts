import { expect, test } from "bun:test";

import { McpClient } from "../src/mcp/client.ts";
import { resolveWebAccessConfig, webAccessMcpServerConfig } from "../src/web/access-config.ts";
import { startWebAccessServer } from "../src/web/access-server.ts";

function braveConfig() {
  return resolveWebAccessConfig({
    enabled: true,
    exaApiKey: null,
    braveApiKey: "k",
  });
}

function exaConfig() {
  return resolveWebAccessConfig({
    enabled: true,
    exaApiKey: "x",
    braveApiKey: null,
  });
}

function keylessConfig() {
  return resolveWebAccessConfig({
    enabled: true,
    exaApiKey: null,
    braveApiKey: null,
  });
}

function routedFetch(): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.hostname === "api.search.brave.com") {
      return new Response(
        JSON.stringify({
          web: {
            results: [
              { title: "Stub Hit", url: "https://stub.example/", description: "stub" },
            ],
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    return new Response("<html><body><p>stub page body</p></body></html>", {
      headers: { "content-type": "text/html" },
    });
  }) as unknown as typeof fetch;
}

async function rpc(
  server: { url: string; token: string },
  body: Record<string, unknown>,
  options: { auth?: boolean } = {},
): Promise<Response> {
  return await fetch(server.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(options.auth === false
        ? {}
        : { authorization: `Bearer ${server.token}` }),
    },
    body: JSON.stringify(body),
  });
}

test("web_fetch uses the configured proxy and still blocks private redirects", async () => {
  const requests: string[] = [];
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(request.url);
      if (new URL(request.url).pathname === "/redirect") {
        return Response.redirect("http://127.0.0.1/");
      }
      return new Response("response from proxy", { headers: { "content-type": "text/plain" } });
    },
  });
  const previous = process.env.VOXLOOM_WEB_HTTP_PROXY;
  process.env.VOXLOOM_WEB_HTTP_PROXY = proxy.url.origin;
  const start = startWebAccessServer({ config: keylessConfig(), hostname: "127.0.0.1" });
  if (previous === undefined) delete process.env.VOXLOOM_WEB_HTTP_PROXY;
  else process.env.VOXLOOM_WEB_HTTP_PROXY = previous;
  const server = await start;
  try {
    const call = async (path: string) => (await rpc(server, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "web_fetch", arguments: { url: `http://proxy-test.example.invalid${path}` } },
    })).json();
    expect(await call("/page")).toMatchObject({ result: { content: [{ text: expect.stringContaining("response from proxy") }] } });
    expect(await call("/redirect")).toMatchObject({ result: { isError: true, content: [{ text: expect.stringContaining("blocked_url") }] } });
    expect(requests).toEqual(["http://proxy-test.example.invalid/page", "http://proxy-test.example.invalid/redirect"]);
  } finally {
    await server.close();
    proxy.stop(true);
  }
});

test("web access server rejects unauthenticated JSON-RPC", async () => {
  const server = await startWebAccessServer({ config: braveConfig(), fetchImpl: routedFetch() });
  try {
    const response = await rpc(server, { jsonrpc: "2.0", id: 1, method: "tools/list" }, {
      auth: false,
    });
    expect(response.status).toBe(401);
    const wrong = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer wrong-token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(wrong.status).toBe(401);
  } finally {
    await server.close();
  }
});

test("web access server speaks initialize, tools/list and tools/call", async () => {
  const server = await startWebAccessServer({ config: braveConfig(), fetchImpl: routedFetch() });
  try {
    const initialized = await rpc(server, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "agent-core", version: "0" },
      },
    });
    expect(initialized.status).toBe(200);
    const initBody = (await initialized.json()) as {
      result: { serverInfo: { name: string }; protocolVersion: string };
    };
    expect(initBody.result.serverInfo.name).toBe("voxloom-web");
    expect(initBody.result.protocolVersion).toBe("2024-11-05");

    const notification = await rpc(server, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notification.status).toBe(202);

    const listed = await rpc(server, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const listBody = (await listed.json()) as {
      result: { tools: Array<{ name: string; inputSchema: { type: string }; annotations: { readOnlyHint: boolean } }> };
    };
    const names = listBody.result.tools.map((tool) => tool.name).sort();
    expect(names).toEqual(["web_fetch", "web_search"]);
    for (const tool of listBody.result.tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.annotations.readOnlyHint).toBe(true);
    }

    const searched = await rpc(server, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "web_search", arguments: { query: "stub" } },
    });
    const searchBody = (await searched.json()) as {
      result: { content: Array<{ type: string; text: string }>; isError?: boolean };
    };
    expect(searchBody.result.isError).toBeFalsy();
    expect(searchBody.result.content[0]!.text).toContain("Stub Hit");
    expect(searchBody.result.content[0]!.text).toContain("https://stub.example/");

    const fetched = await rpc(server, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "web_fetch", arguments: { url: "https://public.example/page" } },
    });
    const fetchBody = (await fetched.json()) as {
      result: { content: Array<{ type: string; text: string }>; isError?: boolean };
    };
    expect(fetchBody.result.isError).toBeFalsy();
    expect(fetchBody.result.content[0]!.text).toContain("stub page body");
  } finally {
    await server.close();
  }
});

test("web access server reports tool failures as isError and unknown tools as errors", async () => {
  const server = await startWebAccessServer({ config: braveConfig(), fetchImpl: routedFetch() });
  try {
    const blocked = await rpc(server, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "web_fetch", arguments: { url: "http://127.0.0.1:9/secret" } },
    });
    const blockedBody = (await blocked.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    expect(blockedBody.result.isError).toBe(true);
    expect(blockedBody.result.content[0]!.text).toContain("blocked");

    const unknown = await rpc(server, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "nope", arguments: {} },
    });
    const unknownBody = (await unknown.json()) as {
      error?: { code: number };
    };
    expect(unknownBody.error?.code).toBe(-32602);

    const unsupported = await rpc(server, { jsonrpc: "2.0", id: 7, method: "resources/list" });
    const unsupportedBody = (await unsupported.json()) as { error?: { code: number } };
    expect(unsupportedBody.error?.code).toBe(-32601);

    const method = await fetch(server.url, { method: "GET" });
    expect(method.status).toBe(405);
  } finally {
    await server.close();
  }
});

test("web access server stops accepting requests after close", async () => {
  const server = await startWebAccessServer({ config: braveConfig(), fetchImpl: routedFetch() });
  const url = server.url;
  await server.close();
  const error = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }).catch((cause) => cause);
  expect(error).toBeInstanceOf(Error);
});

test("web access server searches keyless when no API key is configured", async () => {
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.hostname === "cn.bing.com") {
      return new Response(
        '<li class="b_algo"><h2><a href="https://keyless.example/">Keyless Hit</a></h2><p>keyless snippet</p></li>',
        { headers: { "content-type": "text/html" } },
      );
    }
    return new Response("<html><body><p>stub page body</p></body></html>", {
      headers: { "content-type": "text/html" },
    });
  }) as unknown as typeof fetch;
  const server = await startWebAccessServer({ config: keylessConfig(), fetchImpl });
  try {
    const searched = await rpc(server, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "web_search", arguments: { query: "stub" } },
    });
    const body = (await searched.json()) as {
      result: { content: Array<{ type: string; text: string }>; isError?: boolean };
    };
    expect(body.result.isError).toBeFalsy();
    expect(body.result.content[0]!.text).toContain("Keyless Hit");
    expect(body.result.content[0]!.text).toContain("keyless snippet");
  } finally {
    await server.close();
  }
});

test("web access server falls back to configured Exa after keyless returns no results", async () => {
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input));
    if (url.hostname === "api.exa.ai") {
      const headers = init?.headers as Record<string, string>;
      expect(headers["x-api-key"]).toBe("x");
      return new Response(
        JSON.stringify({
          results: [
            { title: "Exa Hit", url: "https://exa.example/", text: "exa snippet" },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    return new Response("<html><body><p>stub page body</p></body></html>", {
      headers: { "content-type": "text/html" },
    });
  }) as unknown as typeof fetch;
  const server = await startWebAccessServer({ config: exaConfig(), fetchImpl });
  try {
    const searched = await rpc(server, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "web_search", arguments: { query: "stub" } },
    });
    const body = (await searched.json()) as {
      result: { content: Array<{ type: string; text: string }>; isError?: boolean };
    };
    expect(body.result.isError).toBeFalsy();
    expect(body.result.content[0]!.text).toContain("Exa Hit");
    expect(body.result.content[0]!.text).toContain("exa snippet");
  } finally {
    await server.close();
  }
});


test("slow public search keeps the MCP connection alive until paid fallback answers", async () => {
  const seen: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const host = new URL(String(input)).hostname;
    seen.push(host);
    if (host === "mcp.exa.ai") {
      await Bun.sleep(11_000);
      return new Response("unavailable", { status: 503 });
    }
    if (host.endsWith("bing.com")) {
      await Bun.sleep(11_000);
      return new Response("<html></html>");
    }
    if (host === "api.exa.ai") return Response.json({ results: [
      { title: "Paid fallback", url: "https://example.com/fallback", text: "Fallback evidence" },
    ] });
    throw new Error(`Unexpected search host: ${host}`);
  }) as typeof fetch;
  const server = await startWebAccessServer({ config: exaConfig(), fetchImpl });
  const config = webAccessMcpServerConfig(server.url, server.token);
  const client = new McpClient({
    url: server.url,
    tokenProvider: { header: async () => `Bearer ${server.token}` },
    timeoutMs: Number(config.timeout) * 1000,
  });
  try {
    const result = await client.callTool("web_search", { query: "slow public search" });
    expect(result.text).toContain("Paid fallback");
    expect(result.text).toContain("search provider: exa; fallbacks: keyless: empty");
    expect(seen).toEqual(["mcp.exa.ai", "cn.bing.com", "www.bing.com", "api.exa.ai"]);
  } finally {
    await client.close();
    await server.close();
  }
}, 45_000);
