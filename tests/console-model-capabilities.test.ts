import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(failWrite = false) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-model-capabilities-"));
  cleanups.push(() => removeAccountTestRoot(root));
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const host = await startAdminConsole({ paths: resolvePaths(root), port: 0, runtimeConfig: async (method, params) => {
    calls.push({ method, ...(params === undefined ? {} : { params }) });
    if (method === "runtime.config.get") return { config: { providers: { p: { label: "P" } }, catalog: { "p:m": { provider: "p", model: "m", capabilities: [] } } } };
    if (failWrite && method === "runtime.config.upsert_model") throw new Error("private runtime exception");
    return { ok: true };
  } });
  cleanups.push(host.stop);
  const write = (extra: Record<string, unknown>) => fetch(host.origin + "/api/admin/v1/models/p:m", { method: "PUT", headers: { origin: host.origin, authorization: "Bearer " + host.token, "content-type": "application/json" }, body: JSON.stringify({ providerId: "p", upstreamModel: "m", label: "Renamed", ...extra }) });
  return { calls, write };
}

test("model updates preserve an explicit empty capability set instead of granting defaults", async () => {
  const f = await fixture(); const response = await f.write({ capabilities: [] });
  expect(response.status).toBe(200);
  expect(f.calls.find(call => call.method === "runtime.config.upsert_model")?.params).toMatchObject({ model_id: "p:m", capabilities: [] });
});

test("an exception during model dispatch reports an unconfirmed result without exposing internal errors", async () => {
  const f = await fixture(true);
  const response = await f.write({});
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ code: "model_save_unconfirmed" });
});

test("omitted capabilities retain the existing default while invalid capability items are rejected", async () => {
  const f = await fixture(); expect((await f.write({})).status).toBe(200);
  expect(f.calls.find(call => call.method === "runtime.config.upsert_model")?.params).toMatchObject({ capabilities: ["text_generation", "streaming", "tool_use"] });
  const count = f.calls.filter(call => call.method === "runtime.config.upsert_model").length;
  for (const capabilities of [[" "], Array.from({ length: 33 }, (_, i) => "cap" + i)]) {
    const rejected = await f.write({ capabilities });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ code: "model_capabilities_invalid" });
  }
  const missing = await f.write({ providerId: "removed-provider" });
  expect(missing.status).toBe(404);
  expect(await missing.json()).toEqual({ code: "model_provider_missing" });
  expect(f.calls.filter(call => call.method === "runtime.config.upsert_model")).toHaveLength(count);
});
