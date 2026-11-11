import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { renderWorkbenchHtml, WORKBENCH_HTML } from "../src/channels/workbench/app-html.ts";
import { WORKBENCH_APP_CSS } from "../src/channels/workbench/client/generated.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import {
  isWorkbenchFontName,
  loadWorkbenchFontInfo,
  WORKBENCH_FONT_FILES,
  workbenchFontFaceCss,
  workbenchFontVersions,
  type FontName,
} from "../src/channels/workbench/fonts.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const NAMES = Object.keys(WORKBENCH_FONT_FILES) as FontName[];
const MANIFEST = JSON.parse(readFileSync(join(import.meta.dir, "../assets/fonts/MANIFEST.json"), "utf8")) as {
  files: Array<{ name: string; family: string; weightRange: string; unicodeRange: string; sha256: string; bytes: number }>;
};
const sha = (name: string) => createHash("sha256").update(readFileSync(join(import.meta.dir, "../assets/fonts", name))).digest("hex");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listening() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-workbench-fonts-"));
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

test("font whitelist accepts exactly the six embedded names", () => {
  expect(NAMES).toHaveLength(6);
  for (const name of NAMES) expect(isWorkbenchFontName(name)).toBe(true);
  for (const bad of ["../x", "..", "", "inter-latin.var.woff2/", "%2e%2e", "inter-latin.var.woff", "nope.woff2", "a/inter-latin.var.woff2", "constructor", "__proto__"]) {
    expect(isWorkbenchFontName(bad)).toBe(false);
  }
});

test("font info matches the files and MANIFEST.json", async () => {
  for (const entry of MANIFEST.files) {
    const info = await loadWorkbenchFontInfo(entry.name as FontName);
    expect(info.sha256).toBe(entry.sha256);
    expect(info.sha256).toBe(sha(entry.name));
    expect(info.bytes).toBe(entry.bytes);
  }
});

test("@font-face block declares every face with swap, unicode-range and a digest-versioned URL", async () => {
  const css = await workbenchFontFaceCss();
  expect(css.match(/@font-face/gu)).toHaveLength(6);
  for (const family of ["Inter", "JetBrains Mono", "Noto Sans SC"]) expect(css).toContain(`font-family: "${family}"`);
  expect(css.match(/font-display: swap/gu)).toHaveLength(6);
  expect(css.match(/font-style: normal/gu)).toHaveLength(6);
  for (const entry of MANIFEST.files) {
    expect(css).toContain(`font-weight: ${entry.weightRange};`);
    expect(css).toContain(`unicode-range: ${entry.unicodeRange};`);
    expect(css).toContain(`src: url("/assets/fonts/${entry.name}?v=${sha(entry.name).slice(0, 12)}") format("woff2")`);
  }
  expect(await workbenchFontVersions()).toEqual(Object.fromEntries(NAMES.map((n) => [n, sha(n).slice(0, 12)])) as Record<FontName, string>);
});

test("rendered HTML preloads three fonts with the same ?v= as the CSS", async () => {
  expect(WORKBENCH_HTML).toContain("{{font-v:");
  const html = renderWorkbenchHtml(await workbenchFontVersions());
  expect(html).not.toContain("{{font-v:");
  const preloads = [...html.matchAll(/<link rel="preload" as="font" type="font\/woff2" crossorigin href="([^"]+)">/gu)].map((m) => m[1]);
  expect(preloads).toEqual([
    "inter-latin.var.woff2", "jetbrains-mono-latin.var.woff2", "noto-sans-sc-400.a.woff2",
  ].map((n) => `/assets/fonts/${n}?v=${sha(n).slice(0, 12)}`));
  const css = await workbenchFontFaceCss();
  for (const href of preloads) expect(css).toContain(`url("${href}")`);
  expect(html.match(/rel="preload"/gu)).toHaveLength(3);
  // The same rule as the page's CSP: no inline script or style, no handlers, nothing from another origin.
  expect(html).not.toMatch(/\son\w+=|\sstyle=|<style[\s>]|<script(?![^>]*\bsrc=)/iu);
  expect(html).not.toMatch(/(?:src|href)="https?:\/\//iu);
  expect(html.indexOf('src="/assets/workbench-ime.js"')).toBeGreaterThan(-1);
  expect(html.indexOf('src="/assets/workbench-ime.js"')).toBeLessThan(html.indexOf('src="/assets/workbench.js"'));
});

test("adapter serves the fonts: headers, etag/304, HEAD, 404", async () => {
  const origin = await listening();
  const name = "inter-latin.var.woff2";
  const bytes = readFileSync(join(import.meta.dir, "../assets/fonts", name));
  const etag = `"${sha(name)}"`;

  const res = await fetch(`${origin}/assets/fonts/${name}?v=${sha(name).slice(0, 12)}`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("font/woff2");
  expect(res.headers.get("cache-control")).toContain("immutable");
  expect(res.headers.get("etag")).toBe(etag);
  expect(res.headers.get("x-voxloom-ime-sha256")).toBeNull();
  expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array(bytes));

  for (const other of NAMES) expect((await fetch(`${origin}/assets/fonts/${other}`)).status).toBe(200);

  const cached = await fetch(`${origin}/assets/fonts/${name}`, { headers: { "if-none-match": etag } });
  expect(cached.status).toBe(304);
  expect(await cached.text()).toBe("");

  const head = await fetch(`${origin}/assets/fonts/${name}`, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(head.headers.get("content-type")).toBe("font/woff2");
  expect(head.headers.get("content-length")).toBe(String(bytes.byteLength));
  expect(await head.text()).toBe("");

  for (const bad of ["unknown.woff2", "..%2Fregistry.sqlite", "%2e%2e/x", "sub/inter-latin.var.woff2", ""]) {
    expect((await fetch(`${origin}/assets/fonts/${bad}`)).status).toBe(404);
  }
  expect((await fetch(`${origin}/assets/fonts/${name}`, { method: "POST" })).status).toBe(405);
});

test("the CSS route prepends the font faces and the page carries matching preload URLs", async () => {
  const origin = await listening();
  const css = await (await fetch(`${origin}/assets/workbench.css`)).text();
  expect(css.startsWith("@font-face")).toBe(true);
  expect(css.endsWith(WORKBENCH_APP_CSS)).toBe(true);
  expect(css).toContain("Noto Sans SC");
  const page = await fetch(`${origin}/`);
  expect(page.headers.get("content-security-policy")).toContain("font-src 'self'");
  const html = await page.text();
  const href = `/assets/fonts/inter-latin.var.woff2?v=${sha("inter-latin.var.woff2").slice(0, 12)}`;
  expect(html).toContain(`href="${href}"`);
  expect(css).toContain(href);
});
