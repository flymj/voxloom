import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { WORKBENCH_HTML, WORKBENCH_IME_JS, WORKBENCH_JS } from "../src/channels/workbench/assets.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import {
  parseWorkbenchBuiltinIme,
  workbenchImeConfig,
} from "../src/channels/workbench/ime/builtin-ime.ts";
import { WORKBENCH_IME_INDEX_PATHS } from "../src/channels/workbench/ime/indexes.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { checkWorkbenchImeBundle } from "../scripts/build-workbench-ime.ts";

// Same digests as aerie packages/cline-bridge/src/builtin-ime.ts.
const PINYIN_SHA256 = "ef6dc7badce4c847fc0a6aab3f669c0d345ea281a8c328b7b392f7696fe4589b";
const WUBI_SHA256 = "8e413135247c59c4d2725856cda4837fd5f148f7e5c7611815fac2ec70533885";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listening(builtinIme?: "on" | "off" | "pinyin" | "wubi86") {
  const root = mkdtempSync(join(tmpdir(), "voxloom-workbench-ime-"));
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
    ...(builtinIme === undefined ? {} : { builtinIme }),
  });
  await adapter.connect(connection);
  cleanups.push(async () => {
    await adapter.disconnect(connection.connectionId);
    workspaces.close();
    registry.close();
    rmSync(root, { recursive: true, force: true });
  });
  const openUrl = adapter.openUrl()!;
  const origin = openUrl.slice(0, openUrl.indexOf("/#"));
  const token = decodeURIComponent(new URL(openUrl).hash.replace(/^#token=/, ""));
  return { origin, headers: { authorization: `Bearer ${token}` } };
}

test("IME config and dictionaries are served with matching sha256, caching and auth", async () => {
  const { origin, headers } = await listening("on");
  const base = `${origin}/api/workbench/v1/ime`;
  expect((await fetch(`${base}/config`)).status).toBe(401);
  expect((await fetch(`${base}/index/pinyin`)).status).toBe(401);

  const config = await (await fetch(`${base}/config`, { headers })).json() as any;
  expect(config).toEqual({
    schema_version: "aerie.app-config.v1",
    builtin_ime: {
      mode: "on",
      active: "pinyin",
      schemes: [
        { id: "pinyin", index_sha256: PINYIN_SHA256 },
        { id: "wubi86", index_sha256: WUBI_SHA256 },
      ],
    },
  });
  for (const scheme of config.builtin_ime.schemes) {
    const response = await fetch(`${base}/index/${scheme.id}?sha256=${scheme.index_sha256}`, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(response.headers.get("x-voxloom-ime-sha256")).toBe(scheme.index_sha256);
    expect(response.headers.get("etag")).toBe(`"${scheme.index_sha256}"`);
    const body = await response.text();
    expect(createHash("sha256").update(body).digest("hex")).toBe(scheme.index_sha256);
  }
  expect((await fetch(`${base}/index/unknown`, { headers })).status).toBe(404);
  expect((await fetch(`${base}/index/..%2Fconfig`, { headers })).status).toBe(404);
});

test("IME mode off serves an off config and no dictionary; single modes expose one scheme", async () => {
  const off = await listening("off");
  const offBase = `${off.origin}/api/workbench/v1/ime`;
  expect(await (await fetch(`${offBase}/config`, { headers: off.headers })).json())
    .toEqual({ schema_version: "aerie.app-config.v1", builtin_ime: { mode: "off" } });
  expect((await fetch(`${offBase}/index/pinyin`, { headers: off.headers })).status).toBe(404);

  const wubi = await listening("wubi86");
  const config = await (await fetch(`${wubi.origin}/api/workbench/v1/ime/config`, { headers: wubi.headers })).json() as any;
  expect(config.builtin_ime).toEqual({
    mode: "wubi86",
    index_url: `/api/workbench/v1/ime/index/wubi86?sha256=${WUBI_SHA256}`,
    index_sha256: WUBI_SHA256,
  });
  expect((await fetch(`${wubi.origin}/api/workbench/v1/ime/index/pinyin`, { headers: wubi.headers })).status).toBe(404);

  expect((await workbenchImeConfig("pinyin", "/x")).builtin_ime).toMatchObject({ mode: "on", active: "pinyin" });
});

test("mode parsing follows aerie: default on, off disables, junk is rejected", () => {
  expect(parseWorkbenchBuiltinIme({})).toBe("on");
  expect(parseWorkbenchBuiltinIme({ VOXLOOM_WORKBENCH_BUILTIN_IME: " OFF " })).toBe("off");
  expect(parseWorkbenchBuiltinIme({ VOXLOOM_WORKBENCH_BUILTIN_IME: "wubi86" })).toBe("wubi86");
  expect(() => parseWorkbenchBuiltinIme({ VOXLOOM_WORKBENCH_BUILTIN_IME: "maybe" })).toThrow(/on, off, pinyin, wubi86/);
});

test("embedded dictionaries are the digests aerie pins, and the page loads the bundle", async () => {
  const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  expect(digest(WORKBENCH_IME_INDEX_PATHS.pinyin)).toBe(PINYIN_SHA256);
  expect(digest(WORKBENCH_IME_INDEX_PATHS.wubi86)).toBe(WUBI_SHA256);
  expect(WORKBENCH_HTML).toContain('src="/assets/workbench-ime.js"');
  expect(() => new Function(WORKBENCH_IME_JS)).not.toThrow();
  expect(WORKBENCH_IME_JS).toContain("voxloomWorkbenchIme");
  expect(WORKBENCH_JS).toContain("voxloomWorkbenchIme.start(api)");
  const { origin } = await listening();
  const script = await fetch(`${origin}/assets/workbench-ime.js`);
  expect(script.status).toBe(200);
  expect(script.headers.get("content-type")).toContain("javascript");
});

test("the committed IME bundle matches the sibling Aerie sources", async () => {
  await checkWorkbenchImeBundle(join(import.meta.dir, ".."));
});

// The Enter-to-send block of the page script, executed against a fake document.
function enterHarness() {
  const start = WORKBENCH_JS.indexOf("// Same rule as aerie-web");
  const end = WORKBENCH_JS.indexOf('composer.addEventListener("submit"');
  expect(start).toBeGreaterThan(-1);
  const listeners: Record<string, Array<(event: any) => void>> = {};
  const draftListeners: Record<string, Array<(event: any) => void>> = {};
  const documentStub = {
    addEventListener: (type: string, fn: (event: any) => void) => (listeners[type] ??= []).push(fn),
  };
  const draft = { addEventListener: (type: string, fn: (event: any) => void) => (draftListeners[type] ??= []).push(fn) };
  let sends = 0;
  const composer = { requestSubmit: () => { sends++; } };
  new Function("document", "draft", "composer", WORKBENCH_JS.slice(start, end))(documentStub, draft, composer);
  const fire = (target: any, type: string, event: Record<string, unknown>) => {
    const full = { key: "", shiftKey: false, isComposing: false, keyCode: 0, defaultPrevented: false, target,
      preventDefault() { this.defaultPrevented = true; }, ...event };
    for (const fn of listeners[type] ?? []) fn(full);
    if (target === draft) for (const fn of draftListeners[type] ?? []) fn(full);
    return full;
  };
  return { draft, fire, sends: () => sends };
}

test("Enter does not send while composing (isComposing, keyCode 229, compositionstart..end)", () => {
  const h = enterHarness();
  // A plain Enter sends; Shift+Enter does not.
  expect(h.fire(h.draft, "keydown", { key: "Enter", keyCode: 13 }).defaultPrevented).toBe(true);
  expect(h.sends()).toBe(1);
  h.fire(h.draft, "keydown", { key: "Enter", keyCode: 13, shiftKey: true });
  expect(h.sends()).toBe(1);
  // isComposing
  h.fire(h.draft, "keydown", { key: "Enter", keyCode: 13, isComposing: true });
  expect(h.sends()).toBe(1);
  // legacy IME keyCode
  h.fire(h.draft, "keydown", { key: "Enter", keyCode: 229 });
  expect(h.sends()).toBe(1);
  // compositionstart..compositionend flag, even when the event reports neither
  h.fire(h.draft, "compositionstart", {});
  h.fire(h.draft, "keydown", { key: "Enter", keyCode: 13 });
  expect(h.sends()).toBe(1);
  h.fire(h.draft, "compositionend", {});
  // Safari: the committing Enter lands right after compositionend with isComposing false, keyCode 229.
  h.fire(h.draft, "keydown", { key: "Enter", keyCode: 229 });
  expect(h.sends()).toBe(1);
  // The next real Enter sends again.
  h.fire(h.draft, "keydown", { key: "Enter", keyCode: 13 });
  expect(h.sends()).toBe(2);
});

test("a composing Enter in another input (login) is kept from submitting its form", () => {
  const h = enterHarness();
  const other = {};
  expect(h.fire(other, "keydown", { key: "Enter", keyCode: 229 }).defaultPrevented).toBe(true);
  expect(h.fire(other, "keydown", { key: "Enter", isComposing: true }).defaultPrevented).toBe(true);
  expect(h.fire(other, "keydown", { key: "Enter", keyCode: 13 }).defaultPrevented).toBe(false);
  h.fire(other, "compositionstart", {});
  expect(h.fire(other, "keydown", { key: "Enter", keyCode: 13 }).defaultPrevented).toBe(true);
});
