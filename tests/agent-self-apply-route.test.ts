import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
// POST /api/admin/v1/agents/:id/self-apply: the owner worker's classified, audited write for self changes (source "self").
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";

const roots: string[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const root of roots.splice(0)) removeAccountTestRoot(root);
});

async function setup(runtimeConfig?: (method: string) => Promise<Record<string, unknown>>) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-self-apply-"));
  roots.push(root);
  const paths = resolvePaths(root);
  const server = await startAdminConsole({ paths, hostname: "127.0.0.1", port: 0, token: "test-console-token", ...(runtimeConfig === undefined ? {} : { runtimeConfig }) });
  stops.push(server.stop);
  const headers = { authorization: "Bearer test-console-token", origin: server.origin, "content-type": "application/json" };
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${server.origin}/api/admin/v1/agents${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  const created = await call("POST", "", { displayName: "Self", modelId: "fixture:a", instructions: "v1", thinkingEffort: "low" });
  expect(created.status).toBe(201);
  const audit = () => {
    const db = new Database(paths.registryDb, { readonly: true });
    try {
      return (db.query("SELECT action,detail_json FROM audit WHERE entity_type='agent' ORDER BY created_at,rowid").all() as any[]).map(row => ({ action: row.action, detail: JSON.parse(row.detail_json) }));
    } finally { db.close(); }
  };
  return { call, agent: created.body as { agentId: string; revision: number }, audit, paths };
}
const ACTOR = "11111111-1111-4111-8111-111111111111";

test("a direct-only change writes and is audited as source self with the actor", async () => {
  const { call, agent, audit } = await setup();
  const result = await call("POST", `/${agent.agentId}/self-apply`, { expectedRevision: agent.revision, patch: { instructions: "v2", thinkingEffort: null }, actor: ACTOR });
  expect(result.status).toBe(200);
  expect(result.body.revision).toBe(agent.revision + 1);
  expect(audit()).toEqual([expect.objectContaining({ action: "agent.update", detail: expect.objectContaining({ actor: ACTOR, source: "self", changedKeys: ["instructions", "thinkingEffort"] }) })]);
});

test("model change and effort increase are refused without acknowledgement and write nothing", async () => {
  const { call, agent, audit } = await setup();
  for (const patch of [{ modelId: "fixture:b" }, { thinkingEffort: "high" }]) {
    const blocked = await call("POST", `/${agent.agentId}/self-apply`, { expectedRevision: agent.revision, patch, actor: ACTOR });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe("confirmation_required");
    expect(blocked.body.items.some((item: any) => item.tier === "confirm")).toBe(true);
  }
  expect(audit()).toEqual([]);
  expect((await call("GET", `/${agent.agentId}/revisions`)).body.revisions).toHaveLength(1);
});

test("dryRun classifies without writing; the frozen keys then write, and a partial acknowledgement stays blocked", async () => {
  const { call, agent, audit } = await setup();
  const patch = { modelId: "fixture:b", thinkingEffort: "high", displayName: "Renamed" };
  const preview = await call("POST", `/${agent.agentId}/self-apply`, { expectedRevision: agent.revision, patch, actor: ACTOR, dryRun: true });
  expect(preview.status).toBe(200);
  expect(preview.body.items.map((item: any) => [item.key, item.tier])).toEqual([["displayName", "direct"], ["modelId", "confirm"], ["thinkingEffort", "confirm"]]);
  expect(audit()).toEqual([]);
  expect((await call("POST", `/${agent.agentId}/self-apply`, { expectedRevision: agent.revision, patch, acknowledged: ["modelId"], actor: ACTOR })).status).toBe(409);
  const ok = await call("POST", `/${agent.agentId}/self-apply`, { expectedRevision: agent.revision, patch, acknowledged: ["modelId", "thinkingEffort"], actor: ACTOR });
  expect(ok.status).toBe(200);
  expect(audit()).toEqual([expect.objectContaining({ detail: expect.objectContaining({ actor: ACTOR, source: "self" }) })]);
});

test("a moved revision fails closed even with the frozen acknowledgement; fields outside the self set are refused", async () => {
  const { call, agent } = await setup();
  const moved = await call("PATCH", `/${agent.agentId}`, { expectedRevision: agent.revision, instructions: "edited meanwhile" });
  expect(moved.status).toBe(200);
  const stale = await call("POST", `/${agent.agentId}/self-apply`, { expectedRevision: agent.revision, patch: { modelId: "fixture:b" }, acknowledged: ["modelId"], actor: ACTOR });
  expect(stale.status).toBe(409);
  expect(stale.body).toMatchObject({ code: "revision_conflict", currentRevision: agent.revision + 1 });
  const forbidden = await call("POST", `/${agent.agentId}/self-apply`, { expectedRevision: agent.revision + 1, patch: { pzoneAccess: "off", limits: { maxConcurrentTasks: 99 } }, acknowledged: ["pzoneAccess"], actor: ACTOR });
  expect(forbidden.status).toBe(400);
  expect(forbidden.body.code).toBe("assistant_field_not_allowed");
  expect((await call("GET", `/${forbidden.status === 400 ? agent.agentId : ""}/revisions`)).body.revisions).toHaveLength(2);
});

test("mcpServers: an addition is refused without the frozen key and an unknown id before any confirmation; a removal writes directly", async () => {
  const { call, agent, audit, paths } = await setup();
  writeSettings(paths, { mcpServers: [{ serverId: "quotes", label: "Quotes", url: "https://mcp.example.test/mcp", transport: "streamable-http", auth: { kind: "none" }, readOnly: true, createdAt: new Date().toISOString() }] });
  const url = `/${agent.agentId}/self-apply`;
  const unknown = await call("POST", url, { expectedRevision: agent.revision, patch: { mcpServers: ["ghost"] }, acknowledged: ["mcpServers+:ghost"], actor: ACTOR });
  expect(unknown.status).toBe(400);
  expect(unknown.body.code).toBe("mcp_server_unknown");
  const blocked = await call("POST", url, { expectedRevision: agent.revision, patch: { mcpServers: ["quotes"] }, actor: ACTOR });
  expect(blocked.status).toBe(409);
  expect(blocked.body.code).toBe("confirmation_required");
  expect(blocked.body.items).toEqual([expect.objectContaining({ key: "mcpServers+:quotes", tier: "confirm" })]);
  expect(audit()).toEqual([]);
  const applied = await call("POST", url, { expectedRevision: agent.revision, patch: { mcpServers: ["quotes"] }, acknowledged: ["mcpServers+:quotes"], actor: ACTOR });
  expect(applied.status).toBe(200);
  const removed = await call("POST", url, { expectedRevision: applied.body.revision, patch: { mcpServers: [] }, actor: ACTOR });
  expect(removed.status).toBe(200);
  expect(removed.body.items).toEqual([expect.objectContaining({ key: "mcpServers-:quotes", tier: "direct" })]);
  expect(audit().map(row => row.detail.source)).toEqual(["self", "self"]);
  // Since 4bc97eac the self-workspace ban is lifted: working directories are a patch field like the others (a narrowing needs no key).
  const fs = await call("POST", url, { expectedRevision: removed.body.revision, patch: { workspaceDirectories: [] }, actor: ACTOR });
  expect(fs.status).toBe(200);
});

test("an effort the Agent's model does not offer is refused with its offered levels, before anything is written", async () => {
  const profile = { param_format: "moonshot_thinking_toggle", levels: ["enabled", "disabled"] };
  const { call, agent, audit } = await setup(async method => method === "runtime.config.get"
    ? { config: { providers: { fixture: {} }, catalog: { "fixture:a": { provider: "fixture", model: "a" }, "fixture:b": { provider: "fixture", model: "b" } } } }
    : method === "runtime.config.coding_models"
      ? { models: [{ model_id: "fixture:a", reasoning_profile: profile }, { model_id: "fixture:b", reasoning_profile: { param_format: "openai_reasoning_effort", levels: ["low", "high"] } }] }
      : { ok: true });
  const url = `/${agent.agentId}/self-apply`;
  // The Agent was created with "low", which a switch does not offer: any change that keeps it on a switch model is refused too.
  const refused = await call("POST", url, { expectedRevision: agent.revision, patch: { thinkingEffort: "high" }, actor: ACTOR });
  expect(refused.status).toBe(400);
  expect(refused.body).toMatchObject({ code: "thinking_effort_unsupported" });
  expect(refused.body.message).toContain("none, medium");
  const dry = await call("POST", url, { expectedRevision: agent.revision, patch: { thinkingEffort: "high" }, actor: ACTOR, dryRun: true });
  expect(dry.status).toBe(400);
  const model = await call("POST", url, { expectedRevision: agent.revision, patch: { instructions: "v2" }, actor: ACTOR });
  expect(model.status).toBe(200); // the stored effort is only re-checked when the model or the effort is in the patch
  // A model change is a confirm-tier item: the owner's acknowledgement (here its key, as the worker lists it) is what lets it through.
  const blocked = await call("POST", url, { expectedRevision: model.body.revision, patch: { modelId: "fixture:b" }, actor: ACTOR });
  expect(blocked.status).toBe(409);
  const ack = (blocked.body.items as Array<{ key: string; tier: string }>).filter(item => item.tier === "confirm").map(item => item.key);
  const moved = await call("POST", url, { expectedRevision: model.body.revision, patch: { modelId: "fixture:b" }, acknowledged: ack, actor: ACTOR });
  expect(moved.status).toBe(200); // "low" is one of fixture:b's levels
  const explicitBad = await call("POST", url, { expectedRevision: moved.body.revision, patch: { modelId: "fixture:a", thinkingEffort: "low" }, acknowledged: ack, actor: ACTOR });
  expect(explicitBad.status).toBe(400); // explicitly requesting an unsupported effort on the target model is still refused
  expect(explicitBad.body.code).toBe("thinking_effort_unsupported");
  const fallback = await call("POST", url, { expectedRevision: moved.body.revision, patch: { modelId: "fixture:a" }, acknowledged: ack, actor: ACTOR });
  expect(fallback.status).toBe(200); // switching model alone falls back unsupported stored "low" to "auto"
  expect(fallback.body.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ field: "modelId", after: "fixture:a" }),
    expect.objectContaining({ field: "thinkingEffort", after: "auto" }),
  ]));
  const reset = await call("POST", url, { expectedRevision: fallback.body.revision, patch: { thinkingEffort: null }, acknowledged: ack, actor: ACTOR });
  expect(reset.status).toBe(200);
  expect(audit().map(row => row.detail.source)).toEqual(["self", "self", "self", "self"]);
});
