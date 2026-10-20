import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings } from "../src/config/settings.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function call(body: unknown, accountWorker: boolean) {
  delete process.env.VOXLOOM_ACCOUNT_WORKER;
  const base = realpathSync(mkdtempSync(join(tmpdir(), "vox-coding-brief-"))); cleanups.push(() => removeAccountTestRoot(base));
  const paths = resolvePaths(join(base, "data"), {}); mkdirSync(paths.root);
  const host = await startAdminConsole({ paths, hostname: "127.0.0.1", port: 0, token: "cfg-token-0123456789", accountWorker, runtimeConfig: async () => ({}) });
  cleanups.push(host.stop);
  const headers = { authorization: "Bearer cfg-token-0123456789", origin: host.origin, "content-type": "application/json" };
  const response = await fetch(host.origin + "/api/admin/v1/settings", { method: "PATCH", headers, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any, settings: readSettings(paths) };
}

test("an account worker cannot patch coding-brief timing (403 operator_required), alone or mixed", async () => {
  const before = readSettings(resolvePaths(join(tmpdir(), "x"), {})).codingBriefTimeoutMs;
  for (const body of [{ codingBriefTimeoutMs: 5000 }, { codingBriefSettlementMarginMs: 100 }, { codingBriefTimeoutMs: 5000, maxConcurrentInbox: 8 }]) {
    const rejected = await call(body, true);
    expect(rejected.status).toBe(403);
    expect(rejected.body).toMatchObject({ code: "operator_required" });
    expect(rejected.settings.codingBriefTimeoutMs).toBe(before);
    expect(rejected.settings.maxConcurrentInbox).toBe(4);
  }
});

test("the operator root still patches coding-brief timing, and workers still patch other settings", async () => {
  const operator = await call({ codingBriefTimeoutMs: 5000, codingBriefSettlementMarginMs: 100 }, false);
  expect(operator.status).toBe(200);
  expect(operator.settings).toMatchObject({ codingBriefTimeoutMs: 5000, codingBriefSettlementMarginMs: 100 });
  const worker = await call({ maxConcurrentInbox: 6 }, true);
  expect(worker.status).toBe(200);
  expect(worker.settings.maxConcurrentInbox).toBe(6);
});
