import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway, fetchDirectLoopback } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { KNOWLOOM_ENDPOINT_SCHEMA } from "../src/knowledge/endpoint.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { authenticatedKnowLoom } from "./fixtures/knowloom-mcp.ts";

test("managed tenant connection exposes and executes Runtime tools, rotates credentials, and removes stale access", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-tenant-runtime-")));
  const paths = resolvePaths(root, {});
  const mcp = authenticatedKnowLoom();
  // The scoped proxy validates the canonical catalog before exposing any tool.
  const catalog = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.method === "POST") {
      const rpc = await request.clone().json() as { id?: number; method: string; params?: { name?: string } };
      if (rpc.method === "tools/call" && rpc.params?.name === "list_kbs") {
        if (request.headers.get("authorization") !== `Bearer ${mcp.token()}`) return new Response(null, { status: 401 });
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({
          schema: "knowloom.kb-list.v1", status: "completed", knowledge_bases: [{ kb_id: "kb_alice", name: "Alice", document_count: 1,
            state: "ready", queryable: true, reason_codes: [], active_job_id: null }],
        }) }] } });
      }
    }
    // Forward the original method/headers/body to the authenticated upstream.
    // Loopback-direct: tenant knowledge traffic must not traverse an inherited
    // HTTP(S) proxy, which is exactly what knowloom-transport-proxy asserts.
    // Hop-by-hop headers are dropped: undici rejects transfer-encoding and the
    // upstream recomputes content-length from the buffered body.
    const headers = new Headers();
    for (const [key, value] of request.headers) {
      if (["transfer-encoding", "keep-alive", "upgrade", "connection", "content-length"].includes(key.toLowerCase())) continue;
      headers.append(key, value);
    }
    return fetchDirectLoopback(mcp.url, {
      method: request.method,
      headers,
      ...(request.method === "GET" || request.method === "HEAD"
        ? {}
        : { body: await request.arrayBuffer() }),
    } as RequestInit);
  } });
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  mkdirSync(join(root, "knowloom"));
  writeFileSync(join(root, "settings.json"), JSON.stringify({ schemaVersion: 1, knowloomMcpUrl: "" }));
  const endpoint = join(root, "knowloom", "endpoint.json");
  const publish = () => writeFileSync(endpoint, JSON.stringify({ schema: KNOWLOOM_ENDPOINT_SCHEMA, url: `${catalog.url.origin}/mcp/`, token: mcp.token() }));
  publish();
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({ schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } }, catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation", "tool_use"] } } }));
  const requests: llmGateway.ModelRequest[] = [];
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      requests.push(request);
      yield { kind: "model.request.started", payload: { request_id: request.request_id } };
      const tool = request.tool_schemas.find(schema => String((schema.function as Record<string, unknown>)?.description ?? "").startsWith("Answer from an explicit canonical KB"));
      if (tool && !request.messages.some(message => message.role === "tool")) {
        const name = String((tool.function as Record<string, unknown>).name);
        const args = JSON.stringify({ question: "account evidence", kb: "kb_alice" });
        yield { kind: "model.tool.request.started", payload: { index: 0, call_id: "knowledge-query", name } };
        yield { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: "knowledge-query", delta: args } };
        yield { kind: "model.tool.request.completed", payload: { index: 0, call_id: "knowledge-query", name, arguments: args } };
        yield { kind: "model.stop", payload: { reason: "tool_calls" } };
      } else {
        yield { kind: "model.content.delta", payload: { delta: "Verified answer." } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
      }
    },
  };
  const registry = Registry.open(paths.registryDb);
  const agent = registry.createAgent({ displayName: "Alice", instructions: "Answer", modelId: "fixture:model", capabilityPacks: ["assistant"], knowloomKbs: ["kb_alice"] });
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  const run = (id: string) => host.run({ correlationId: id, sessionScopeId: id, workspaceId: "workspace", agentId: agent.agentId, instructionRevision: agent.revision, requestedCapabilities: ["read"], instructions: ["Use the knowledge tool."], modelId: "fixture:model", message: "Read my knowledge.", knowloomKbs: ["kb_alice"] });
  try {
    expect((await run("first")).status).toBe("completed");
    expect(mcp.calls.some(call => call.method === "tools/call" && call.name === "query")).toBe(true);
    expect(JSON.stringify(requests)).toContain("private evidence from kb_alice");
    expect(JSON.stringify(requests)).not.toContain(mcp.token());
    const persisted = join(paths.runtimeDataDir, "coding", "mcp-integrations.json.private.sqlite3");
    expect(statSync(persisted).mode & 0o777).toBe(0o600);
    expect(readFileSync(persisted).includes(Buffer.from(mcp.token()))).toBe(false);
    mcp.rotate(); publish(); mcp.calls.length = 0;
    expect((await run("rotated")).status).toBe("completed");
    expect(mcp.calls.some(call => call.method === "tools/call")).toBe(true);
    expect(mcp.calls.every(call => call.authorization === `Bearer ${mcp.token()}`)).toBe(true);
    rmSync(endpoint); mcp.calls.length = 0; requests.length = 0;
    await expect(run("removed")).rejects.toThrow("Knowledge scope");
    expect(mcp.calls).toEqual([]);
    expect(requests).toEqual([]);
    expect(readFileSync(persisted).includes(Buffer.from(mcp.token()))).toBe(false);
  } finally { await host.close(); registry.close(); await catalog.stop(true); await mcp.close(); rmSync(root, { recursive: true, force: true }); }
});

test("an admin-only host does not claim the tenant knowledge scope listener", async () => {
  // One account runs an admin console leaf and a serving leaf over the SAME
  // tenant root, and the scope listener persists a single port per root. Starting
  // the coordinator eagerly in the admin leaf made the serving leaf fail with
  // EADDRINUSE, which crash-looped the account worker instead of only limiting
  // knowledge access. The coordinator must therefore start on first knowledge use.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-admin-leaf-")));
  const paths = resolvePaths(root, {});
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const registry = Registry.open(paths.registryDb);
  const host = await RuntimeHost.start({ paths, sessionStore: registry });
  try {
    expect(existsSync(join(root, "knowledge-scope-grants.sqlite3"))).toBe(false);
    expect(existsSync(join(root, "run-knowledge-scopes.sqlite3"))).toBe(false);
  } finally {
    await host.close(); registry.close(); rmSync(root, { recursive: true, force: true });
  }
});
