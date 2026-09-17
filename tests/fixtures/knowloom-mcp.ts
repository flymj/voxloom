export function authenticatedKnowLoom(kb = "kb_alice") {
  let token = "a".repeat(43);
  const calls: Array<{ method: string; name?: string; authorization: string | null }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.method === "DELETE") return new Response(null, { status: 204 });
      if (request.headers.get("authorization") !== `Bearer ${token}`) {
        return new Response(null, { status: 401 });
      }
      const rpc = await request.json() as { id?: number; method: string; params?: { name?: string } };
      calls.push({ method: rpc.method, ...(rpc.params?.name ? { name: rpc.params.name } : {}), authorization: request.headers.get("authorization") });
      if (rpc.id === undefined) return new Response(null, { status: 202 });
      let result: unknown;
      switch (rpc.method) {
        case "initialize": result = { protocolVersion: "2025-06-18", serverInfo: { name: "knowloom-fixture", version: "1" }, capabilities: { tools: {} }, instructions: "Read only the bound knowledge base." }; break;
        case "tools/list": result = { tools: [{ name: "query", description: "Read the account knowledge base", inputSchema: { type: "object", properties: { question: { type: "string" }, kb_ids: { type: "array", items: { type: "string" } } }, required: ["question"] }, annotations: { readOnlyHint: true, idempotentHint: true } }] }; break;
        case "tools/call": result = { content: [{ type: "text", text: `private evidence from ${kb}` }], isError: false }; break;
        case "resources/list": result = { resources: [] }; break;
        case "resources/templates/list": result = { resourceTemplates: [] }; break;
        default: return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Unsupported method" } });
      }
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/mcp/`, calls, token: () => token, rotate: () => { token = "b".repeat(43); }, close: () => server.stop(true) };
}
