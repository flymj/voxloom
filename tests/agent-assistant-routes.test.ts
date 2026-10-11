import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";

const roots: string[] = [];
const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const root of roots.splice(0)) removeAccountTestRoot(root);
});

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-agent-assistant-"));
  roots.push(root);
  const paths = resolvePaths(root);
  const server = await startAdminConsole({ paths, hostname: "127.0.0.1", port: 0, token: "test-console-token" });
  stops.push(server.stop);
  const headers = { authorization: "Bearer test-console-token", origin: server.origin, "content-type": "application/json" };
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${server.origin}/api/admin/v1/agents${path}`, {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const created = await call("POST", "", {
    displayName: "Assist", modelId: "fixture:a", instructions: "v1", capabilityPacks: ["assistant"],
    thinkingEffort: "medium", limits: { maxConcurrentTasks: 4 },
  });
  expect(created.status).toBe(201);
  const auditRows = () => {
    const db = new Database(paths.registryDb, { readonly: true });
    try {
      return (db.query("SELECT action,entity_type,entity_id,detail_json FROM audit WHERE entity_type='agent' ORDER BY created_at,rowid").all() as any[])
        .map(row => ({ ...row, detail: JSON.parse(row.detail_json) }));
    } finally { db.close(); }
  };
  return { call, agent: created.body as { agentId: string; revision: number }, auditRows };
}

test("apply: direct change needs no acknowledgement and writes audit", async () => {
  const { call, agent, auditRows } = await setup();
  const id = agent.agentId;
  const result = await call("POST", `/${id}/assistant/apply`, {
    expectedRevision: agent.revision, patch: { instructions: "v2", thinkingEffort: "low" }, source: "assistant",
  });
  expect(result.status).toBe(200);
  expect(result.body.agent).toMatchObject({ instructions: "v2", thinkingEffort: "low", revision: agent.revision + 1 });
  expect(result.body.items.map((item: any) => [item.key, item.tier])).toEqual([["instructions", "direct"], ["thinkingEffort", "direct"]]);
  expect(auditRows()).toEqual([expect.objectContaining({
    action: "agent.update", entity_id: id,
    detail: { actor: "platform", source: "assistant", changedKeys: ["instructions", "thinkingEffort"], revision: agent.revision + 1 },
  })]);
});

test("apply: a partial limits object changes only the named limits", async () => {
  const { call, agent } = await setup();
  const id = agent.agentId;
  const raised = await call("POST", `/${id}/assistant/apply`, {
    expectedRevision: agent.revision, patch: { limits: { maxTaskRuntimeSeconds: 300 } },
    acknowledged: ["limits.maxTaskRuntimeSeconds"], source: "assistant",
  });
  expect(raised.status).toBe(200);
  const lowered = await call("POST", `/${id}/assistant/apply`, {
    expectedRevision: raised.body.agent.revision, patch: { limits: { maxConcurrentTasks: 2 } }, source: "assistant",
  });
  expect(lowered.status).toBe(200);
  expect(lowered.body.items.map((item: any) => [item.key, item.tier])).toEqual([["limits.maxConcurrentTasks", "direct"]]);
  expect(lowered.body.agent.limits).toMatchObject({ maxConcurrentTasks: 2, maxTaskRuntimeSeconds: 300 });
});

test("apply: missing confirmation is 409 with items, acknowledged passes, partial ack still blocked", async () => {
  const { call, agent } = await setup();
  const id = agent.agentId;
  const patch = { thinkingEffort: "high", limits: { maxConcurrentTasks: 9 }, instructions: "x" };
  const blocked = await call("POST", `/${id}/assistant/apply`, { expectedRevision: agent.revision, patch, source: "assistant" });
  expect(blocked.status).toBe(409);
  expect(blocked.body.code).toBe("confirmation_required");
  expect(blocked.body.items.map((item: any) => [item.key, item.tier])).toEqual(
    [["instructions", "direct"], ["thinkingEffort", "confirm"], ["limits.maxConcurrentTasks", "confirm"]],
  );
  const partial = await call("POST", `/${id}/assistant/apply`, { expectedRevision: agent.revision, patch, acknowledged: ["thinkingEffort"], source: "assistant" });
  expect(partial.status).toBe(409);
  expect((await call("GET", `/${id}/revisions`)).body.revisions).toHaveLength(1);
  const ok = await call("POST", `/${id}/assistant/apply`, {
    expectedRevision: agent.revision, patch, acknowledged: ["thinkingEffort", "limits.maxConcurrentTasks"], source: "assistant",
  });
  expect(ok.status).toBe(200);
  expect(ok.body.agent).toMatchObject({ thinkingEffort: "high", limits: { maxConcurrentTasks: 9 } });
});

test("apply: stale revision is 409 revision_conflict; unknown agent is 404; disallowed fields are 400", async () => {
  const { call, agent } = await setup();
  const id = agent.agentId;
  const stale = await call("POST", `/${id}/assistant/apply`, { expectedRevision: agent.revision + 5, patch: { instructions: "z" }, source: "assistant" });
  expect(stale.status).toBe(409);
  expect(stale.body).toMatchObject({ code: "revision_conflict", currentRevision: agent.revision });
  const forbidden = await call("POST", `/${id}/assistant/apply`, { expectedRevision: agent.revision, patch: { instructions: "z", kind: "a2a", enabled: false }, source: "assistant" });
  expect(forbidden.status).toBe(400);
  expect(forbidden.body).toMatchObject({ code: "assistant_field_not_allowed", fields: ["kind", "enabled"] });
  expect((await call("POST", `/${id}/assistant/apply`, { expectedRevision: agent.revision, patch: {}, source: "assistant" })).status).toBe(400);
  expect((await call("POST", `/${id}/assistant/apply`, { expectedRevision: agent.revision, patch: { instructions: "" }, source: "assistant" })).status).toBe(400);
  expect((await call("POST", `/nope/assistant/apply`, { expectedRevision: 1, patch: { instructions: "z" }, source: "assistant" })).status).toBe(404);
  expect((await call("GET", `/${id}/revisions`)).body.revisions).toHaveLength(1);
});

test("revisions: list is newest first with changedKeys and audit source; detail returns the definition", async () => {
  const { call, agent } = await setup();
  const id = agent.agentId;
  const r2 = await call("PATCH", `/${id}`, { expectedRevision: agent.revision, displayName: "Renamed" });
  expect(r2.status).toBe(200);
  const r3 = await call("POST", `/${id}/assistant/apply`, { expectedRevision: r2.body.revision, patch: { instructions: "v3" }, source: "assistant" });
  expect(r3.status).toBe(200);
  const r4 = await call("POST", `/${id}/disable`, { expectedRevision: r3.body.agent.revision });
  expect(r4.status).toBe(200);

  const list = await call("GET", `/${id}/revisions`);
  expect(list.status).toBe(200);
  expect(list.body.revisions.map((item: any) => [item.revision, item.changedKeys, item.source])).toEqual([
    [4, ["enabled"], "unknown"],
    [3, ["instructions"], "assistant"],
    [2, ["displayName"], "unknown"],
    [1, [], "unknown"],
  ]);
  expect(list.body.revisions.every((item: any) => typeof item.createdAt === "number" && item.createdAt > 0)).toBe(true);
  const limited = await call("GET", `/${id}/revisions?limit=2`);
  expect(limited.body.revisions.map((item: any) => [item.revision, item.changedKeys])).toEqual([[4, ["enabled"]], [3, ["instructions"]]]);
  expect((await call("GET", `/${id}/revisions?limit=0`)).status).toBe(400);

  const detail = await call("GET", `/${id}/revisions/1`);
  expect(detail.status).toBe(200);
  expect(detail.body).toMatchObject({ agentId: id, revision: 1, displayName: "Assist", instructions: "v1" });
  expect((await call("GET", `/${id}/revisions/99`)).status).toBe(404);
  expect((await call("GET", `/nope/revisions`)).status).toBe(404);
});

test("restore: creates a new revision with old allowed values, skips forbidden fields, audits agent.restore", async () => {
  const { call, agent, auditRows } = await setup();
  const id = agent.agentId;
  const r2 = await call("PATCH", `/${id}`, { expectedRevision: agent.revision, instructions: "v2", thinkingEffort: "low" });
  const r3 = await call("POST", `/${id}/disable`, { expectedRevision: r2.body.revision });
  const restored = await call("POST", `/${id}/restore`, { revision: 1, expectedRevision: r3.body.revision, acknowledged: ["thinkingEffort"] });
  expect(restored.status).toBe(200);
  expect(restored.body.skipped).toEqual(["enabled"]);
  expect(restored.body.agent).toMatchObject({ instructions: "v1", thinkingEffort: "medium", enabled: false, revision: r3.body.revision + 1 });
  const rows = auditRows();
  expect(rows.at(-1)).toMatchObject({
    action: "agent.restore",
    detail: { actor: "platform", source: "restore", restoredFrom: 1, changedKeys: ["instructions", "thinkingEffort"], revision: r3.body.revision + 1 },
  });
  const list = await call("GET", `/${id}/revisions`);
  expect(list.body.revisions[0]).toMatchObject({ revision: r3.body.revision + 1, source: "restore", changedKeys: ["instructions", "thinkingEffort"] });
  const again = await call("POST", `/${id}/restore`, { revision: 1, expectedRevision: restored.body.agent.revision, acknowledged: [] });
  expect(again.status).toBe(200);
  expect(again.body.items).toEqual([]);
  expect(again.body.agent.revision).toBe(restored.body.agent.revision);
});

test("restore: widening needs acknowledgement; stale revision and unknown revision are rejected", async () => {
  const { call, agent } = await setup();
  const id = agent.agentId;
  const r2 = await call("PATCH", `/${id}`, { expectedRevision: agent.revision, thinkingEffort: "low" });
  const r3 = await call("PATCH", `/${id}`, { expectedRevision: r2.body.revision, instructions: "later" });
  const blocked = await call("POST", `/${id}/restore`, { revision: 1, expectedRevision: r3.body.revision, acknowledged: [] });
  expect(blocked.status).toBe(409);
  expect(blocked.body.code).toBe("confirmation_required");
  expect(blocked.body.items.filter((item: any) => item.tier === "confirm").map((item: any) => item.key)).toEqual(["thinkingEffort"]);
  expect((await call("POST", `/${id}/restore`, { revision: 1, expectedRevision: 1, acknowledged: [] })).status).toBe(409);
  expect((await call("POST", `/${id}/restore`, { revision: 42, expectedRevision: r3.body.revision, acknowledged: [] })).status).toBe(404);
  const ok = await call("POST", `/${id}/restore`, { revision: 1, expectedRevision: r3.body.revision, acknowledged: ["thinkingEffort"] });
  expect(ok.status).toBe(200);
  expect(ok.body.agent).toMatchObject({ thinkingEffort: "medium", instructions: "v1" });
});
