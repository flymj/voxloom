import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop(); });
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-provider-sync-")); cleanups.push(() => removeAccountTestRoot(root));
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const plan = { provider_id: "p", status: "confirmation_required", sync_token: "a".repeat(64), models: [{ model_id: "p:new", upstream_model: "new", label: "New", imported: true }], missing_models: [{ model_id: "p:old", upstream_model: "old", label: "Old" }], removed_model_ids: [] };
  const host = await startAdminConsole({ paths: resolvePaths(root), port: 0, runtimeConfig: async (method, params) => {
    calls.push({ method, ...(params === undefined ? {} : { params }) });
    return params?.sync_token ? { ...plan, status: "synced", missing_models: [], removed_model_ids: params.delete_model_ids } : plan;
  } }); cleanups.push(host.stop);
  const send = (body: unknown) => fetch(host.origin + "/api/admin/v1/models/providers/p/import", { method: "POST", headers: { origin: host.origin, authorization: "Bearer " + host.token, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { calls, plan, send };
}

test("provider import surfaces a confirmation plan without implicitly authorizing deletions", async () => {
  const f = await fixture(); const response = await f.send({ refresh: false });
  expect(response.status).toBe(200); expect(await response.json()).toEqual(f.plan);
  expect(f.calls.find(call => call.method === "runtime.config.import_provider_models")?.params).toEqual({ provider_id: "p", refresh: false });
});

test("provider sync forwards the exact reviewed digest and explicit deletion set including empty", async () => {
  const f = await fixture(); const response = await f.send({ refresh: false, syncToken: f.plan.sync_token, deleteModelIds: [] });
  expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ status: "synced", removed_model_ids: [] });
  expect(f.calls.find(call => call.method === "runtime.config.import_provider_models")?.params).toEqual({ provider_id: "p", refresh: false, sync_token: f.plan.sync_token, delete_model_ids: [] });
});

test("provider sync rejects incomplete, malformed or duplicate decisions before dispatch", async () => {
  const f = await fixture();
  for (const body of [{ syncToken: f.plan.sync_token }, { deleteModelIds: [] }, { syncToken: "bad", deleteModelIds: [] }, { syncToken: f.plan.sync_token, deleteModelIds: ["p:old", "p:old"] }]) {
    expect((await f.send(body)).status).toBe(400);
  }
  expect(f.calls.filter(call => call.method === "runtime.config.import_provider_models")).toEqual([]);
});
