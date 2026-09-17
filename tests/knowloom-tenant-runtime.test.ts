import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { resolveKnowLoomEndpoint, KNOWLOOM_ENDPOINT_SCHEMA } from "../src/knowledge/endpoint.ts";
import { persistAerieKnowloomMcp } from "../src/knowledge/knowloom-runtime.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { authenticatedKnowLoom } from "./fixtures/knowloom-mcp.ts";

test("managed tenant connection exposes and executes Runtime tools, rotates credentials, and removes stale access", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-tenant-runtime-")));
  const paths = resolvePaths(root, {});
  const mcp = authenticatedKnowLoom();
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  mkdirSync(join(root, "knowloom"));
  writeFileSync(join(root, "settings.json"), JSON.stringify({ schemaVersion: 1, knowloomMcpUrl: "" }));
  const endpoint = join(root, "knowloom", "endpoint.json");
  const publish = () => writeFileSync(endpoint, JSON.stringify({ schema: KNOWLOOM_ENDPOINT_SCHEMA, url: mcp.url, token: mcp.token() }));
  publish();
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({ schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } }, catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation", "tool_use"] } } }));
  const requests: llmGateway.ModelRequest[] = [];
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      requests.push(request);
      yield { kind: "model.request.started", payload: { request_id: request.request_id } };
      const tool = request.tool_schemas.find(schema => String((schema.function as Record<string, unknown>)?.name ?? "").includes("knowloom"));
      if (tool && !request.messages.some(message => message.role === "tool")) {
        const name = String((tool.function as Record<string, unknown>).name);
        const args = JSON.stringify({ question: "account evidence", kb_ids: ["kb_alice"] });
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
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway, knowloomConnection: () => resolveKnowLoomEndpoint(paths) });
  const run = (id: string) => host.run({ correlationId: id, sessionScopeId: id, workspaceId: "workspace", instructionRevision: 1, requestedCapabilities: ["read"], instructions: ["Use the knowledge tool."], modelId: "fixture:model", message: "Read my knowledge.", knowloomKbs: ["kb_alice"] });
  try {
    expect((await run("first")).status).toBe("completed");
    expect(mcp.calls.some(call => call.method === "tools/call" && call.name === "query")).toBe(true);
    expect(JSON.stringify(requests)).toContain("private evidence from kb_alice");
    expect(JSON.stringify(requests)).not.toContain(mcp.token());
    const persisted = join(paths.runtimeDataDir, "coding", "mcp-integrations.json");
    expect(statSync(persisted).mode & 0o777).toBe(0o600);
    mcp.rotate(); publish(); mcp.calls.length = 0;
    expect((await run("rotated")).status).toBe("completed");
    expect(mcp.calls.some(call => call.method === "tools/call")).toBe(true);
    expect(mcp.calls.every(call => call.authorization === `Bearer ${mcp.token()}`)).toBe(true);
    rmSync(endpoint); mcp.calls.length = 0; requests.length = 0;
    expect((await run("removed")).status).toBe("completed");
    expect(mcp.calls).toEqual([]);
    expect(requests.flatMap(request => request.tool_schemas).some(schema => JSON.stringify(schema).includes("mcp.knowloom"))).toBe(false);
    expect(readFileSync(persisted, "utf8")).not.toContain(mcp.token());
  } finally { await host.close(); registry.close(); await mcp.close(); rmSync(root, { recursive: true, force: true }); }
});

test("Aerie persisted tenant transport is accepted by current Runtime and refreshes bearer changes", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-tenant-aerie-")));
  const mcp = authenticatedKnowLoom();
  // Consumer contract: the current Runtime must actually accept the produced record.
  const modulePath = join(import.meta.dir, "../node_modules/@aerie/agent-core/src/rpc-server/mcp-integrations.ts");
  const { CodingMcpStore } = await import(modulePath);
  const persist = () => persistAerieKnowloomMcp({ dataDir: root, repositoryId: "repo_a", url: mcp.url, authorization: mcp.token() });
  try {
    expect(await persist()).toBe("connected");
    const path = join(root, "coding", "mcp-integrations.json");
    expect(new CodingMcpStore(path).resolvedServers("repo_a")).toHaveLength(1);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await persist()).toBe("unchanged");
    mcp.rotate();
    expect(await persist()).toBe("connected");
    expect(new CodingMcpStore(path).resolvedServers("repo_a")[0].config.headers.Authorization).toBe(`Bearer ${mcp.token()}`);
    await persistAerieKnowloomMcp({ dataDir: root, repositoryId: "repo_a", url: "" });
    expect(new CodingMcpStore(path).resolvedServers("repo_a")).toEqual([]);
    expect(readFileSync(path, "utf8")).not.toContain(mcp.token());
  } finally { await mcp.close(); rmSync(root, { recursive: true, force: true }); }
});
