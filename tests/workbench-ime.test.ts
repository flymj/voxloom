import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { WORKBENCH_HTML, WORKBENCH_IME_JS, WORKBENCH_JS } from "../src/channels/workbench/assets.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import {
  DEFAULT_WORKBENCH_PINYIN_DICTIONARY,
  loadWorkbenchPinyinBigramInfo,
  loadWorkbenchPinyinDictionaryInfo,
  parseWorkbenchBuiltinIme,
  parseWorkbenchPinyinDictionary,
  parseWorkbenchPinyinFuzzy,
  WORKBENCH_PINYIN_FUZZY_RULES,
  workbenchImeConfig,
} from "../src/channels/workbench/ime/builtin-ime.ts";
import { WORKBENCH_IME_INDEX_PATHS, WORKBENCH_PINYIN_BIGRAM_PATH, WORKBENCH_PINYIN_DICTIONARY_PATHS } from "../src/channels/workbench/ime/indexes.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { checkWorkbenchImeBundle } from "../scripts/build-workbench-ime.ts";

// Same digests as aerie packages/cline-bridge/src/builtin-ime.ts.
const PINYIN_SHA256 = "ef6dc7badce4c847fc0a6aab3f669c0d345ea281a8c328b7b392f7696fe4589b";
const WUBI_SHA256 = "8e413135247c59c4d2725856cda4837fd5f148f7e5c7611815fac2ec70533885";

// Same pinned dictionaries as aerie packaging/pinyin-ice and packaging/pinyin.
const DICTIONARIES = {
  "rime-ice": { sha256: "a7742bf4d7b2033c93f5d052dabf09fd069939b042ba7cabb1b97af30a04aef6", bytes: 28_189_384 },
  "rime-pinyin-simp": { sha256: "8f123aad877c25087ab824d861fffdaa5790dadf60037c50b595b91eb18e2022", bytes: 1_452_496 },
} as const;
// The sentence model's pin is the output record of Aerie's packaging/pinyin-bigram; the VoxLoom
// copy under third_party must say the same (tests below compare both).
const BIGRAM_SOURCE = JSON.parse(readFileSync(
  join(import.meta.dir, "../../aerie/packaging/pinyin-bigram/SOURCE.bigram.json"), "utf8")) as { output: { sha256: string; bytes: number } };
const BIGRAM = { sha256: BIGRAM_SOURCE.output.sha256, bytes: BIGRAM_SOURCE.output.bytes };
const bigramEntry = (base: string) => ({ ...BIGRAM, url: `${base}/ime/bigram?sha256=${BIGRAM.sha256}` });
const dictionaryEntries = (base: string) => (["rime-ice", "rime-pinyin-simp"] as const).map((id) => ({
  id, ...DICTIONARIES[id], url: `${base}/ime/dictionary/${id}?sha256=${DICTIONARIES[id].sha256}`,
}));

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listening(
  builtinIme?: "on" | "off" | "pinyin" | "wubi86",
  pinyinDictionary?: "rime-ice" | "rime-pinyin-simp",
  pinyinFuzzy?: readonly string[],
) {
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
    ...(pinyinDictionary === undefined ? {} : { pinyinDictionary }),
    ...(pinyinFuzzy === undefined ? {} : { pinyinFuzzy }),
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
      pinyin_bigram: bigramEntry("/api/workbench/v1"),
      pinyin_dictionaries: dictionaryEntries("/api/workbench/v1"),
      pinyin_dictionary_default: "rime-ice",
      pinyin_fuzzy_default: [],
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

test("pinyin dictionaries need auth, 404 when unknown or disabled, and carry digest, caching, HEAD and 304", async () => {
  const { origin, headers } = await listening("on");
  const base = `${origin}/api/workbench/v1/ime/dictionary`;
  const simp = DICTIONARIES["rime-pinyin-simp"];
  expect((await fetch(`${base}/rime-pinyin-simp`)).status).toBe(401);
  expect((await fetch(`${base}/rime-pinyin-simp`, { method: "HEAD" })).status).toBe(401);
  expect((await fetch(`${base}/unknown`, { headers })).status).toBe(404);
  expect((await fetch(`${base}/..%2Fconfig`, { headers })).status).toBe(404);
  expect((await fetch(`${base}/rime-pinyin-simp`, { method: "POST", headers })).status).toBe(405);

  const response = await fetch(`${base}/rime-pinyin-simp?sha256=${simp.sha256}`, { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/octet-stream");
  expect(response.headers.get("content-length")).toBe(String(simp.bytes));
  expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  expect(response.headers.get("x-voxloom-ime-sha256")).toBe(simp.sha256);
  expect(response.headers.get("etag")).toBe(`"${simp.sha256}"`);
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  const body = new Uint8Array(await response.arrayBuffer());
  expect(body.byteLength).toBe(simp.bytes);
  expect(createHash("sha256").update(body).digest("hex")).toBe(simp.sha256);

  const head = await fetch(`${base}/rime-pinyin-simp`, { method: "HEAD", headers });
  expect(head.status).toBe(200);
  expect(head.headers.get("x-voxloom-ime-sha256")).toBe(simp.sha256);
  expect((await head.arrayBuffer()).byteLength).toBe(0);

  const cached = await fetch(`${base}/rime-pinyin-simp`, { headers: { ...headers, "if-none-match": `"${simp.sha256}"` } });
  expect(cached.status).toBe(304);
  expect(cached.headers.get("etag")).toBe(`"${simp.sha256}"`);
  expect((await fetch(`${base}/rime-pinyin-simp`, { headers: { ...headers, "if-none-match": '"other"' } })).status).toBe(200);

  const wubi = await listening("wubi86");
  expect((await fetch(`${wubi.origin}/api/workbench/v1/ime/dictionary/rime-ice`, { headers: wubi.headers })).status).toBe(404);
  const off = await listening("off");
  expect((await fetch(`${off.origin}/api/workbench/v1/ime/dictionary/rime-ice`, { headers: off.headers })).status).toBe(404);
});

test("the sentence model needs auth, 404s when pinyin is disabled, and carries digest, caching, HEAD and 304", async () => {
  const { origin, headers } = await listening("on");
  const url = `${origin}/api/workbench/v1/ime/bigram`;
  expect((await fetch(url)).status).toBe(401);
  expect((await fetch(url, { method: "HEAD" })).status).toBe(401);
  expect((await fetch(url, { method: "POST", headers })).status).toBe(405);
  expect((await fetch(`${url}/extra`, { headers })).status).toBe(404);

  const response = await fetch(`${url}?sha256=${BIGRAM.sha256}`, { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/octet-stream");
  expect(response.headers.get("content-length")).toBe(String(BIGRAM.bytes));
  expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  expect(response.headers.get("x-voxloom-ime-sha256")).toBe(BIGRAM.sha256);
  expect(response.headers.get("etag")).toBe(`"${BIGRAM.sha256}"`);
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  const body = new Uint8Array(await response.arrayBuffer());
  expect(body.byteLength).toBe(BIGRAM.bytes);
  expect(createHash("sha256").update(body).digest("hex")).toBe(BIGRAM.sha256);

  const head = await fetch(url, { method: "HEAD", headers });
  expect(head.status).toBe(200);
  expect(head.headers.get("x-voxloom-ime-sha256")).toBe(BIGRAM.sha256);
  expect((await head.arrayBuffer()).byteLength).toBe(0);
  const cached = await fetch(url, { headers: { ...headers, "if-none-match": `"${BIGRAM.sha256}"` } });
  expect(cached.status).toBe(304);
  expect((await fetch(url, { headers: { ...headers, "if-none-match": '"other"' } })).status).toBe(200);

  const pinyin = await listening("pinyin");
  expect((await fetch(`${pinyin.origin}/api/workbench/v1/ime/bigram`, { headers: pinyin.headers })).status).toBe(200);
  const wubi = await listening("wubi86");
  expect((await fetch(`${wubi.origin}/api/workbench/v1/ime/bigram`, { headers: wubi.headers })).status).toBe(404);
  const off = await listening("off");
  expect((await fetch(`${off.origin}/api/workbench/v1/ime/bigram`, { headers: off.headers })).status).toBe(404);
});

test("every pinyin config shape advertises the sentence model; wubi and off do not", async () => {
  expect((await workbenchImeConfig("pinyin", "/x")).builtin_ime).toMatchObject({ pinyin_bigram: bigramEntry("/x") });
  expect((await workbenchImeConfig("on", "/x")).builtin_ime).toMatchObject({ pinyin_bigram: bigramEntry("/x") });
  expect(await workbenchImeConfig("wubi86", "/x")).not.toHaveProperty("builtin_ime.pinyin_bigram");
  expect(await workbenchImeConfig("off", "/x")).not.toHaveProperty("builtin_ime.pinyin_bigram");
});

test("the embedded sentence model is the digest and size Aerie pins, and the third_party record matches", async () => {
  expect(await loadWorkbenchPinyinBigramInfo()).toEqual(BIGRAM);
  const bytes = readFileSync(WORKBENCH_PINYIN_BIGRAM_PATH);
  expect(bytes.byteLength).toBe(BIGRAM.bytes);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(BIGRAM.sha256);
  const copy = readFileSync(join(import.meta.dir, "../third_party/ime-dictionaries/pinyin-bigram/SOURCE.bigram.json"), "utf8");
  const origin = readFileSync(join(import.meta.dir, "../../aerie/packaging/pinyin-bigram/SOURCE.bigram.json"), "utf8");
  expect(copy).toBe(origin);
});

test("the configured default dictionary is advertised and every pinyin shape carries the list", async () => {
  const simp = await listening("on", "rime-pinyin-simp");
  const config = await (await fetch(`${simp.origin}/api/workbench/v1/ime/config`, { headers: simp.headers })).json() as any;
  expect(config.builtin_ime.pinyin_dictionary_default).toBe("rime-pinyin-simp");
  expect(config.builtin_ime.pinyin_dictionaries).toEqual(dictionaryEntries("/api/workbench/v1"));
  expect((await workbenchImeConfig("pinyin", "/x")).builtin_ime).toMatchObject({
    pinyin_dictionaries: dictionaryEntries("/x"), pinyin_dictionary_default: "rime-ice",
  });
  expect(await workbenchImeConfig("wubi86", "/x")).not.toHaveProperty("builtin_ime.pinyin_dictionaries");
});

test("the fuzzy default is advertised on pinyin shapes only", async () => {
  const fuzzy = await listening("on", undefined, ["z-zh", "n-l"]);
  const config = await (await fetch(`${fuzzy.origin}/api/workbench/v1/ime/config`, { headers: fuzzy.headers })).json() as any;
  expect(config.builtin_ime.pinyin_fuzzy_default).toEqual(["z-zh", "n-l"]);
  expect((await workbenchImeConfig("pinyin", "/x", "rime-ice", ["an-ang"])).builtin_ime)
    .toMatchObject({ pinyin_fuzzy_default: ["an-ang"] });
  expect(await workbenchImeConfig("wubi86", "/x", "rime-ice", ["an-ang"])).not.toHaveProperty("builtin_ime.pinyin_fuzzy_default");
  expect(await workbenchImeConfig("off", "/x", "rime-ice", ["an-ang"])).toEqual({
    schema_version: "aerie.app-config.v1", builtin_ime: { mode: "off" },
  });
});

test("fuzzy parsing: default off, presets, lists, junk dropped, ids and presets match Aerie's ime-core", async () => {
  expect(parseWorkbenchPinyinFuzzy({})).toEqual([]);
  expect(parseWorkbenchPinyinFuzzy({ VOXLOOM_WORKBENCH_PINYIN_FUZZY: "off" })).toEqual([]);
  expect(parseWorkbenchPinyinFuzzy({ VOXLOOM_WORKBENCH_PINYIN_FUZZY: " Common " }))
    .toEqual(["an-ang", "c-ch", "en-eng", "in-ing", "n-l", "s-sh", "z-zh"]);
  expect(parseWorkbenchPinyinFuzzy({ VOXLOOM_WORKBENCH_PINYIN_FUZZY: "all" })).toHaveLength(9);
  expect(parseWorkbenchPinyinFuzzy({ VOXLOOM_WORKBENCH_PINYIN_FUZZY: "z-zh, nope,n-l,z-zh" })).toEqual(["n-l", "z-zh"]);
  const core = await import("../../aerie/packages/ime-core/src/pinyin-fuzzy.ts");
  expect([...WORKBENCH_PINYIN_FUZZY_RULES]).toEqual([...core.FUZZY_RULE_IDS]);
  for (const preset of ["off", "common", "all"] as const) {
    expect(parseWorkbenchPinyinFuzzy({ VOXLOOM_WORKBENCH_PINYIN_FUZZY: preset }))
      .toEqual(core.parseFuzzyRules(preset));
  }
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

test("dictionary parsing: default rime-ice, known ids accepted, junk is rejected", () => {
  expect(DEFAULT_WORKBENCH_PINYIN_DICTIONARY).toBe("rime-ice");
  expect(parseWorkbenchPinyinDictionary({})).toBe("rime-ice");
  expect(parseWorkbenchPinyinDictionary({ VOXLOOM_WORKBENCH_PINYIN_DICTIONARY: " RIME-PINYIN-SIMP " })).toBe("rime-pinyin-simp");
  expect(() => parseWorkbenchPinyinDictionary({ VOXLOOM_WORKBENCH_PINYIN_DICTIONARY: "other" }))
    .toThrow(/rime-ice, rime-pinyin-simp/);
});

test("embedded v2 dictionaries are the pinned digests and sizes", async () => {
  for (const id of ["rime-ice", "rime-pinyin-simp"] as const) {
    expect(await loadWorkbenchPinyinDictionaryInfo(id)).toEqual(DICTIONARIES[id]);
    const bytes = readFileSync(WORKBENCH_PINYIN_DICTIONARY_PATHS[id]);
    expect(bytes.byteLength).toBe(DICTIONARIES[id].bytes);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(DICTIONARIES[id].sha256);
  }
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
