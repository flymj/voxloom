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
  const root = mkdtempSync(join(tmpdir(), "voxloom-workbench-routes-"));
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

test("GET / serves the app document with the page's security headers and no inline code", async () => {
  const base = await listening();
  const response = await fetch(`${base}/`);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(response.headers.get("content-security-policy")).toContain("script-src 'self'; style-src 'self'");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  const html = await response.text();
  expect(html).toContain("<title>VoxLoom Workbench</title>");
  expect(html).toContain('<div id="root"></div>');
  expect(html).toContain('<link rel="stylesheet" href="/assets/workbench.css">');
  expect(html).toContain('<script src="/assets/workbench.js" defer></script>');
  // Deferred scripts run in document order: the IME bundle defines window.voxloomWorkbenchIme before the app signs in.
  expect(html).toContain('<script src="/assets/workbench-ime.js" defer></script>');
  expect(html.indexOf('src="/assets/workbench-ime.js"')).toBeLessThan(html.indexOf('src="/assets/workbench.js"'));
  expect(html).not.toMatch(/\son\w+=|\sstyle=|<style[\s>]|<script(?![^>]*\bsrc=)/i);
  expect(html).not.toMatch(/(?:src|href)="https?:\/\//i);
  expect(html).not.toContain("{{font-v:");
  const versions = await workbenchFontVersions();
  expect(html).toContain(`/assets/fonts/inter-latin.var.woff2?v=${versions["inter-latin.var.woff2"]}`);
  expect(html.match(/rel="preload" as="font"/g)).toHaveLength(3);
});

test("the asset routes serve the bundle with the font faces ahead of the stylesheet", async () => {
  const base = await listening();
  const css = await fetch(`${base}/assets/workbench.css`);
  expect(css.status).toBe(200);
  expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
  expect(css.headers.get("content-security-policy")).toContain("default-src 'self'");
  const cssText = await css.text();
  expect(cssText.startsWith("@font-face")).toBe(true);
  expect(cssText.match(/@font-face/g)).toHaveLength(6);
  expect(cssText).toContain("--color-app");
  const js = await fetch(`${base}/assets/workbench.js`);
  expect(js.status).toBe(200);
  expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  expect(js.headers.get("content-security-policy")).toContain("script-src 'self'");
  expect((await js.text()).length).toBeGreaterThan(10_000);
});

test("the retired document and asset paths answer like any unknown path", async () => {
  const base = await listening();
  const unknown = await fetch(`${base}/assets/never-existed.js`);
  expect(unknown.status).toBe(404);
  const unknownBody = await unknown.text();
  for (const path of ["/next", "/assets/workbench-app.css", "/assets/workbench-app.js", "/assets/workbench-markdown.js"]) {
    const response = await fetch(`${base}${path}`);
    expect([path, response.status, await response.text()]).toEqual([path, 404, unknownBody]);
  }
});
