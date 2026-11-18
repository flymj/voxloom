import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { personalKnowledgeGrantSchema, prepareExecutorKnowledge, type PersonalKnowledgeGrant } from "../src/executor/knowledge.ts";
import { ExecutorSessionStore } from "../src/executor/session-store.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { WEB_ACCESS_SERVER_NAME } from "../src/web/access-config.ts";
const grant = { serverId: "knowloom-scope-" + "a".repeat(36), url: "http://127.0.0.1:43210/mcp", token: "b".repeat(43), kbIds: ["kb_a"] };
const identity = { executor: "runtime" as const, correlationId: "task-a", sessionScopeId: "session", agentId: "agent", revision: 1 };
const row = (id: string, run_scoped = false) => ({ id, run_scoped, enabled: true, status: "connected", available: true });
test("executor selects its own run grant, excluding foreign private and legacy public knowledge servers", async () => {
  const writes: unknown[] = [];
  const prepared = await prepareExecutorKnowledge(identity, grant, {
    upsert: async (name, config) => { writes.push({name,config}); },
    inventory: async ids => { expect(ids).toEqual([grant.serverId]); return { schema_version: "flyclaw.runtime.mcp-inventory.v1", complete: true, total: 4,
      servers: [row(grant.serverId, true), row("knowloom-scope-" + "c".repeat(36), true), row("public-notes"), row("knowloom")] }; },
  }, false);
  expect(prepared.mcp_scope.server_ids).toEqual([grant.serverId, "public-notes"]);
  expect(prepared.kbIds).toEqual(["kb_a"]);
  expect(writes).toEqual([{name:grant.serverId,config:expect.objectContaining({run_scoped:true,bearerToken:grant.token,headers:{Authorization:`Bearer ${grant.token}`,"x-voxloom-knowledge-token":grant.token}})}]);
});
test("unavailable and mislabelled private inventories fail closed", async () => {
  for (const servers of [[row("public")], [row(grant.serverId, false)], [row(grant.serverId, true), row("knowloom-scope-"+"c".repeat(36), false)]]) {
    await expect(prepareExecutorKnowledge(identity, grant, { upsert: async()=>{}, inventory:async()=>({schema_version:"flyclaw.runtime.mcp-inventory.v1",complete:true,total:servers.length,servers}) }, false)).rejects.toThrow();
  }
});

test.each([
  "https://127.0.0.1:43210/mcp",
  "http://example.com:43210/mcp",
  "http://localhost:43210/mcp",
  "http://[::1]:43210/mcp",
  "http://127.0.0.2:43210/mcp",
  "http://2130706433:43210/mcp",
  "http://127.0.0.1/mcp",
  "http://127.0.0.1:0/mcp",
  "http://127.0.0.1:65536/mcp",
  "http://127.0.0.1:04321/mcp",
  "http://user:secret@127.0.0.1:43210/mcp",
  "http://127.0.0.1:43210/mcp/",
  "http://127.0.0.1:43210/other",
  "http://127.0.0.1:43210/mcp?token=secret",
  "http://127.0.0.1:43210/mcp#fragment",
  " http://127.0.0.1:43210/mcp",
])("grant rejects endpoint %s before configuration or discovery", async url => {
  const calls: string[] = [];
  await expect(prepareExecutorKnowledge(identity, { ...grant, url }, {
    upsert: async () => { calls.push("upsert"); },
    inventory: async () => { calls.push("inventory"); },
  }, false)).rejects.toThrow("Executor knowledge grant is invalid");
  expect(calls).toEqual([]);
});

test("grant accepts only bounded base64url bearers and canonical unique KB references", () => {
  for (const token of ["b".repeat(31), "b".repeat(129), "b".repeat(42) + "=", "b".repeat(42) + "/", "b".repeat(42) + "+", "b".repeat(42) + "\n"]) {
    expect(personalKnowledgeGrantSchema.safeParse({ ...grant, token }).success).toBe(false);
  }
  for (const kbIds of [[], [""], [" kb_a"], ["kb_a "], ["../kb_a"], ["self:kb_a"], ["p:Source/kb_a"], ["u:source/kb/a"], ["kb_a", "kb_a"], ["p:team/kb_a", "p:team/kb_a"], Array.from({ length: 1001 }, (_, i) => `kb_${i}`)]) {
    expect(personalKnowledgeGrantSchema.safeParse({ ...grant, kbIds }).success).toBe(false);
  }
  for (const token of ["-_".repeat(16), "b".repeat(128)]) {
    expect(personalKnowledgeGrantSchema.safeParse({ ...grant, token, kbIds: ["kb_a", "p:team/kb_a", "u:personal/kb_a"] }).success).toBe(true);
  }
  for (const serverId of ["knowloom", "knowloom-scope-" + "a".repeat(35), "knowloom-scope-" + "A".repeat(36)]) {
    expect(personalKnowledgeGrantSchema.safeParse({ ...grant, serverId }).success).toBe(false);
  }
  expect(personalKnowledgeGrantSchema.safeParse({ ...grant, upstreamToken: "must-not-cross-the-link" }).success).toBe(false);
});

test("public web tools require the captured run opt-in", async () => {
  const servers = [row(grant.serverId, true), row(WEB_ACCESS_SERVER_NAME), row("public-notes")];
  const adapter = { upsert: async () => {}, inventory: async () => ({ schema_version: "flyclaw.runtime.mcp-inventory.v1", complete: true, total: servers.length, servers }) };
  const disabled = await prepareExecutorKnowledge(identity, grant, adapter, false);
  const enabled = await prepareExecutorKnowledge(identity, grant, adapter, true);
  expect(disabled.mcp_scope.server_ids).toEqual([grant.serverId, "public-notes"]);
  expect(enabled.mcp_scope.server_ids).toEqual([grant.serverId, "public-notes", WEB_ACCESS_SERVER_NAME].sort());
});

test("configuration and inventory errors never propagate bearer details", async () => {
  for (const failing of ["upsert", "inventory"]) {
    const failure = new Error(`provider configuration Authorization: Bearer ${grant.token}`);
    await expect(prepareExecutorKnowledge(identity, grant, {
      upsert: async () => { if (failing === "upsert") throw failure; },
      inventory: async () => { throw failure; },
    }, false)).rejects.toThrow(/^Executor knowledge scope is unavailable$/);
  }
});

test("a transiently unavailable scope target is retried instead of rejecting the run", async () => {
  const sleeps: number[] = [];
  let inventoryCalls = 0;
  const prepared = await prepareExecutorKnowledge(identity, grant, {
    upsert: async () => {},
    inventory: async () => {
      inventoryCalls++;
      const servers = inventoryCalls === 1
        ? [{ id: grant.serverId, run_scoped: true, enabled: true, status: "failed", available: false }]
        : [row(grant.serverId, true)];
      return { schema_version: "flyclaw.runtime.mcp-inventory.v1", complete: true, total: servers.length, servers };
    },
  }, false, { sleep: async ms => { sleeps.push(ms); } });
  expect(inventoryCalls).toBe(2);
  expect(sleeps.length).toBe(1);
  expect(sleeps[0]).toBeGreaterThan(0);
  expect(prepared.mcp_scope.server_ids).toEqual([grant.serverId]);
});

test("a transient control error is retried instead of rejecting the run", async () => {
  let upsertCalls = 0;
  const prepared = await prepareExecutorKnowledge(identity, grant, {
    upsert: async () => { upsertCalls++; if (upsertCalls === 1) throw new Error("control busy"); },
    inventory: async () => ({ schema_version: "flyclaw.runtime.mcp-inventory.v1", complete: true, total: 1, servers: [row(grant.serverId, true)] }),
  }, false, { sleep: async () => {} });
  expect(upsertCalls).toBe(2);
  expect(prepared.serverId).toBe(grant.serverId);
});

test("persistent unavailability stays fail-closed after a bounded number of attempts", async () => {
  let inventoryCalls = 0;
  const sleeps: number[] = [];
  await expect(prepareExecutorKnowledge(identity, grant, {
    upsert: async () => {},
    inventory: async () => {
      inventoryCalls++;
      return { schema_version: "flyclaw.runtime.mcp-inventory.v1", complete: true, total: 1,
        servers: [{ id: grant.serverId, run_scoped: true, enabled: true, status: "failed", available: false }] };
    },
  }, false, { sleep: async ms => { sleeps.push(ms); } })).rejects.toThrow(/^Executor knowledge scope is unavailable$/);
  expect(inventoryCalls).toBe(3);
  expect(sleeps.length).toBe(2);
});

test("an invalid grant is never retried", async () => {
  let calls = 0;
  await expect(prepareExecutorKnowledge(identity, { ...grant, url: "http://example.com/mcp" }, {
    upsert: async () => { calls++; },
    inventory: async () => { calls++; return { schema_version: "flyclaw.runtime.mcp-inventory.v1", complete: true, total: 0, servers: [] }; },
  }, false, { sleep: async () => {} })).rejects.toThrow("Executor knowledge grant is invalid");
  expect(calls).toBe(0);
});

test("Runtime retirement clears the persisted private bearer and preserves another active grant", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "executor-knowledge-cleanup-")));
  const paths = resolvePaths(root);
  let host: RuntimeHost | undefined;
  let db: Database | undefined;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const body = await request.json() as { id?: string | number; method: string };
    if (body.id === undefined) return new Response(null, { status: 202 });
    const result = body.method === "initialize"
      ? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "cleanup-fixture", version: "1" } }
      : body.method === "tools/list" ? { tools: [] } : {};
    return Response.json({ jsonrpc: "2.0", id: body.id, result });
  } });
  try {
    mkdirSync(paths.runtimeDataDir, { recursive: true });
    writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
      schema_version: "flyclaw.runtime.models.v1",
      providers: { fixture: { label: "Fixture", base_url: `${server.url.origin}/v1`, api_key: "fixture", api_format: "openai" } },
      catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", api_format: "openai", capabilities: ["text_generation"] } },
    }));
    host = await RuntimeHost.start({ paths, sessionStore: new ExecutorSessionStore(), modelGateway: new llmGateway.ScriptedCorpusGateway(Array.from({ length: 2 }, () => [
      { kind: "model.request.started", payload: { request_id: "answer" } },
      { kind: "model.content.delta", payload: { delta: "Answer" } },
      { kind: "model.stop", payload: { reason: "stop" } },
    ])) });
    const first = { ...grant, url: `${server.url.origin}/mcp` };
    const second = { ...first, serverId: "knowloom-scope-" + "c".repeat(36), token: "d".repeat(43) };
    const run = (externalKnowledge: PersonalKnowledgeGrant, correlationId: string) => host!.run({
      correlationId, sessionScopeId: correlationId, workspaceId: "shared", instructionRevision: 1,
      agentId: "11111111-1111-4111-8111-111111111111", requestedCapabilities: ["read"], instructions: ["Answer"], modelId: "fixture:model",
      message: "Hello", knowloomKbs: externalKnowledge.kbIds, externalKnowledge,
    });
    expect((await run(first, "first")).status).toBe("completed");
    expect((await run(second, "second")).status).toBe("completed");
    db = new Database(join(paths.runtimeDataDir, "coding", "mcp-integrations.json.private.sqlite3"), { readonly: true });
    const read = (id: string): Record<string, unknown> => {
      const stored = db!.query("SELECT payload FROM mcp_private_servers WHERE id = ?").get(id) as { payload: string } | null;
      expect(stored).not.toBeNull();
      return JSON.parse(stored!.payload) as Record<string, unknown>;
    };
    expect(read(first.serverId).headers).toEqual({ Authorization: `Bearer ${first.token}`, "x-voxloom-knowledge-token": first.token });
    await host.releaseExternalKnowledge(first.serverId);
    expect(read(first.serverId)).toMatchObject({ run_scoped: true, enabled: false, status: "disabled", headers: {} });
    expect(JSON.stringify(read(first.serverId))).not.toContain(first.token);
    expect(read(second.serverId)).toMatchObject({ enabled: true, headers: { Authorization: `Bearer ${second.token}` } });
    await host.releaseExternalKnowledge(first.serverId);
    await host.releaseExternalKnowledge("knowloom-scope-" + "e".repeat(36));
    expect(read(second.serverId).enabled).toBe(true);
    await host.close();
    expect(read(second.serverId)).toMatchObject({ run_scoped: true, enabled: false, status: "disabled", headers: {} });
    expect(JSON.stringify(read(second.serverId))).not.toContain(second.token);
  } finally {
    await host?.close();
    db?.close();
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});
