import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import { workbenchFontVersions } from "../src/channels/workbench/fonts.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listening(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "voxloom-workbench-app-route-"));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const connection = ensureWorkbenchConnection(registry, credentials);
  const adapter = new WorkbenchAdapter({
    credentials,
    acceptInbound: async () => ({ inboxId: "unused", duplicate: false }),
    listen: { hostname: "127.0.0.1", port: 0 },
    registry,
    workspaces,
  });
  await adapter.connect(connection);
  cleanups.push(async () => {
    await adapter.disconnect(connection.connectionId);
    workspaces.close();
    registry.close();
    rmSync(root, { recursive: true, force: true });
  });
  const openUrl = adapter.openUrl()!;
  return openUrl.slice(0, openUrl.indexOf("/#"));
}

test("GET /next serves the app document with the page's security headers and no inline code", async () => {
  const base = await listening();
  const response = await fetch(`${base}/next`);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(response.headers.get("content-security-policy")).toContain("script-src 'self'; style-src 'self'");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  const html = await response.text();
  expect(html).toContain("<title>VoxLoom Workbench</title>");
  expect(html).toContain('<div id="root"></div>');
  expect(html).toContain('<link rel="stylesheet" href="/assets/workbench-app.css">');
  expect(html).toContain('<script src="/assets/workbench-app.js" defer></script>');
  // Deferred scripts run in document order: the IME bundle defines window.voxloomWorkbenchIme before the app signs in.
  expect(html.indexOf('src="/assets/workbench-ime.js"')).toBeGreaterThan(-1);
  expect(html.indexOf('src="/assets/workbench-ime.js"')).toBeLessThan(html.indexOf('src="/assets/workbench-app.js"'));
  expect(html).toContain('<script src="/assets/workbench-ime.js" defer></script>');
  expect(html).not.toMatch(/\son\w+=|\sstyle=|<style[\s>]|<script(?![^>]*\bsrc=)/i);
  expect(html).not.toMatch(/(?:src|href)="https?:\/\//i);
  expect(html).not.toContain("{{font-v:");
  const versions = await workbenchFontVersions();
  expect(html).toContain(`/assets/fonts/inter-latin.var.woff2?v=${versions["inter-latin.var.woff2"]}`);
  expect(html.match(/rel="preload" as="font"/g)).toHaveLength(3);
});

test("the app asset routes serve the bundle with the font faces ahead of the stylesheet", async () => {
  const base = await listening();
  const css = await fetch(`${base}/assets/workbench-app.css`);
  expect(css.status).toBe(200);
  expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
  expect(css.headers.get("content-security-policy")).toContain("default-src 'self'");
  const cssText = await css.text();
  expect(cssText.match(/@font-face/g)).toHaveLength(6);
  expect(cssText).toContain("--color-app");
  const js = await fetch(`${base}/assets/workbench-app.js`);
  expect(js.status).toBe(200);
  expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  expect((await js.text()).length).toBeGreaterThan(10_000);
});

test("the existing page and its assets are unchanged by the app routes", async () => {
  const base = await listening();
  expect((await fetch(`${base}/`)).status).toBe(200);
  const old = await fetch(`${base}/assets/workbench.js`);
  expect(old.status).toBe(200);
  expect(await old.text()).not.toContain("workbench-app");
});
