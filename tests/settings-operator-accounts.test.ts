import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";

const roots: string[] = [];
const accountRoots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); for (const r of accountRoots.splice(0)) removeAccountTestRoot(r); });
const paths = () => { const r = mkdtempSync(join(tmpdir(), "settings-operators-")); roots.push(r); return resolvePaths(r); };

test("operatorAccounts defaults to empty, is replaced as a whole, survives unrelated patches and rejects duplicates", () => {
  const p = paths();
  expect(readSettings(p).operatorAccounts).toEqual([]);
  expect(writeSettings(p, { operatorAccounts: ["a", "b"] }).operatorAccounts).toEqual(["a", "b"]);
  expect(writeSettings(p, { webAccessEnabled: false }).operatorAccounts).toEqual(["a", "b"]);
  expect(readSettings(p).operatorAccounts).toEqual(["a", "b"]);
  expect(() => writeSettings(p, { operatorAccounts: ["a", "a"] })).toThrow();
  expect(writeSettings(p, { operatorAccounts: [] }).operatorAccounts).toEqual([]);
});

test("the Console PATCH sets operatorAccounts for the root and an account worker is refused with 403", async () => {
  const { mkdirSync, realpathSync } = await import("node:fs");
  const { startAdminConsole } = await import("../src/admin/console-server.ts");
  const base = realpathSync(mkdtempSync(join(tmpdir(), "settings-operators-http-"))); accountRoots.push(base);
  const root = resolvePaths(join(base, "data"), {}); mkdirSync(root.root);
  for (const accountWorker of [false, true]) {
    const host = await startAdminConsole({ paths: root, hostname: "127.0.0.1", port: 0, token: "cfg-token-0123456789", accountWorker, runtimeConfig: async () => ({}) });
    try {
      const headers = { authorization: "Bearer cfg-token-0123456789", origin: host.origin, "content-type": "application/json" };
      const response = await fetch(host.origin + "/api/admin/v1/settings", { method: "PATCH", headers, body: JSON.stringify({ operatorAccounts: ["acct-1"] }) });
      if (accountWorker) {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: "operator_required" });
        expect(readSettings(root).operatorAccounts).toEqual(["acct-1"]);
      } else {
        expect(response.status).toBe(200);
        expect((await response.json() as { operatorAccounts: string[] }).operatorAccounts).toEqual(["acct-1"]);
      }
    } finally { await host.stop(); }
  }
});
