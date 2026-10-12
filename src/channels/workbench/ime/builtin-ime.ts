import { createHash } from "node:crypto";
import { WORKBENCH_IME_INDEX_PATHS, WORKBENCH_PINYIN_BIGRAM_PATH, WORKBENCH_PINYIN_DICTIONARY_PATHS } from "./indexes.ts";

/**
 * Server side of the Workbench built-in IME (pinyin + wubi86). Mirrors Aerie's
 * packages/cline-bridge/src/builtin-ime.ts: the same modes, the same
 * `aerie.app-config.v1` config shape and the same default (`on`). Only the
 * transport differs: the dictionaries are served over authenticated HTTP.
 *
 * Environment: VOXLOOM_WORKBENCH_BUILTIN_IME = on (default) | off | pinyin | wubi86;
 * VOXLOOM_WORKBENCH_PINYIN_DICTIONARY = rime-ice (default) | rime-pinyin-simp;
 * VOXLOOM_WORKBENCH_PINYIN_FUZZY = off (default) | common | all | comma list of rule ids.
 */
export const WORKBENCH_APP_CONFIG_SCHEMA = "aerie.app-config.v1";
export type WorkbenchImeSchemeId = "pinyin" | "wubi86";
export type WorkbenchImeMode = "off" | "on" | "pinyin" | "wubi86";

export const WORKBENCH_IME_ENV = "VOXLOOM_WORKBENCH_BUILTIN_IME";

export function parseWorkbenchBuiltinIme(
  environment: Record<string, string | undefined> = process.env,
): WorkbenchImeMode {
  const value = String(environment[WORKBENCH_IME_ENV] || "on").trim().toLowerCase();
  if (value !== "off" && value !== "on" && value !== "pinyin" && value !== "wubi86") {
    throw new Error(`${WORKBENCH_IME_ENV} must be one of: on, off, pinyin, wubi86.`);
  }
  return value;
}

export type WorkbenchPinyinDictionaryId = "rime-ice" | "rime-pinyin-simp";
export const WORKBENCH_PINYIN_DICTIONARY_IDS: readonly WorkbenchPinyinDictionaryId[] = ["rime-ice", "rime-pinyin-simp"];
export const DEFAULT_WORKBENCH_PINYIN_DICTIONARY: WorkbenchPinyinDictionaryId = "rime-ice";
export const WORKBENCH_PINYIN_DICTIONARY_ENV = "VOXLOOM_WORKBENCH_PINYIN_DICTIONARY";

export function isWorkbenchPinyinDictionary(value: string): value is WorkbenchPinyinDictionaryId {
  return value === "rime-ice" || value === "rime-pinyin-simp";
}

export function parseWorkbenchPinyinDictionary(
  environment: Record<string, string | undefined> = process.env,
): WorkbenchPinyinDictionaryId {
  const value = String(environment[WORKBENCH_PINYIN_DICTIONARY_ENV] || DEFAULT_WORKBENCH_PINYIN_DICTIONARY)
    .trim().toLowerCase();
  if (!isWorkbenchPinyinDictionary(value)) {
    throw new Error(`${WORKBENCH_PINYIN_DICTIONARY_ENV} must be one of: rime-ice, rime-pinyin-simp.`);
  }
  return value;
}

export const WORKBENCH_PINYIN_FUZZY_ENV = "VOXLOOM_WORKBENCH_PINYIN_FUZZY";

/** Same ids and presets as FUZZY_RULE_IDS / FUZZY_PRESETS in Aerie's ime-core (a test keeps them in step). */
export const WORKBENCH_PINYIN_FUZZY_RULES: readonly string[] = ["z-zh", "c-ch", "s-sh", "n-l", "f-h", "r-l", "an-ang", "en-eng", "in-ing"];
const WORKBENCH_PINYIN_FUZZY_PRESETS: Record<string, readonly string[]> = {
  off: [],
  common: ["z-zh", "c-ch", "s-sh", "n-l", "an-ang", "en-eng", "in-ing"],
  all: WORKBENCH_PINYIN_FUZZY_RULES,
};

/** A preset or a comma/space list of rule ids; unknown tokens are dropped; sorted and deduplicated. */
export function parseWorkbenchPinyinFuzzy(
  environment: Record<string, string | undefined> = process.env,
): string[] {
  const found = new Set<string>();
  for (const raw of String(environment[WORKBENCH_PINYIN_FUZZY_ENV] ?? "off").split(/[\s,]+/)) {
    const token = raw.trim().toLowerCase();
    if (Object.hasOwn(WORKBENCH_PINYIN_FUZZY_PRESETS, token)) {
      for (const id of WORKBENCH_PINYIN_FUZZY_PRESETS[token]!) found.add(id);
    } else if (WORKBENCH_PINYIN_FUZZY_RULES.includes(token)) found.add(token);
  }
  return [...found].sort();
}

export function workbenchImeSchemes(mode: WorkbenchImeMode): readonly WorkbenchImeSchemeId[] {
  if (mode === "on") return ["pinyin", "wubi86"];
  if (mode === "pinyin" || mode === "wubi86") return [mode];
  return [];
}

export function isWorkbenchImeScheme(value: string): value is WorkbenchImeSchemeId {
  return value === "pinyin" || value === "wubi86";
}

const cache = new Map<WorkbenchImeSchemeId, Promise<{ text: string; sha256: string }>>();

/** Dictionary text plus the sha256 of its UTF-8 bytes, read once per process. */
export function loadWorkbenchImeIndex(scheme: WorkbenchImeSchemeId): Promise<{ text: string; sha256: string }> {
  let pending = cache.get(scheme);
  if (pending === undefined) {
    pending = Bun.file(WORKBENCH_IME_INDEX_PATHS[scheme]).arrayBuffer().then((bytes) => ({
      text: new TextDecoder().decode(bytes),
      sha256: createHash("sha256").update(new Uint8Array(bytes)).digest("hex"),
    }));
    pending.catch(() => cache.delete(scheme));
    cache.set(scheme, pending);
  }
  return pending;
}

const dictionaryCache = new Map<WorkbenchPinyinDictionaryId, Promise<{ sha256: string; bytes: number }>>();

/** sha256 and size of an embedded v2 dictionary, hashed once per process (the 28 MB body is not kept). */
export function loadWorkbenchPinyinDictionaryInfo(
  id: WorkbenchPinyinDictionaryId,
): Promise<{ sha256: string; bytes: number }> {
  let pending = dictionaryCache.get(id);
  if (pending === undefined) {
    pending = Bun.file(WORKBENCH_PINYIN_DICTIONARY_PATHS[id]).arrayBuffer().then((bytes) => ({
      sha256: createHash("sha256").update(new Uint8Array(bytes)).digest("hex"),
      bytes: bytes.byteLength,
    }));
    pending.catch(() => dictionaryCache.delete(id));
    dictionaryCache.set(id, pending);
  }
  return pending;
}

let bigramInfo: Promise<{ sha256: string; bytes: number }> | undefined;

/** sha256 and size of the embedded sentence language model, hashed once per process (the body is not kept). */
export function loadWorkbenchPinyinBigramInfo(): Promise<{ sha256: string; bytes: number }> {
  if (bigramInfo === undefined) {
    const pending = Bun.file(WORKBENCH_PINYIN_BIGRAM_PATH).arrayBuffer().then((bytes) => ({
      sha256: createHash("sha256").update(new Uint8Array(bytes)).digest("hex"),
      bytes: bytes.byteLength,
    }));
    pending.catch(() => { if (bigramInfo === pending) bigramInfo = undefined; });
    bigramInfo = pending;
  }
  return bigramInfo;
}

export function workbenchBigramUrl(base: string, sha256: string): string {
  return `${base}/ime/bigram?sha256=${sha256}`;
}

export type WorkbenchPinyinDictionaryConfig = {
  pinyin_bigram: { sha256: string; bytes: number; url: string };
  pinyin_dictionaries: readonly { id: WorkbenchPinyinDictionaryId; sha256: string; bytes: number; url: string }[];
  pinyin_dictionary_default: WorkbenchPinyinDictionaryId;
  pinyin_fuzzy_default: readonly string[];
};

export type WorkbenchImeConfig = {
  schema_version: string;
  builtin_ime:
    | { mode: "off" }
    | { mode: "wubi86"; index_url: string; index_sha256: string }
    | {
      mode: "on";
      active: WorkbenchImeSchemeId;
      schemes: readonly { id: WorkbenchImeSchemeId; index_sha256: string }[];
    } & WorkbenchPinyinDictionaryConfig;
};

/** `base` is the Workbench API prefix the client resolves index URLs against. */
export function workbenchIndexUrl(base: string, scheme: WorkbenchImeSchemeId, sha256: string): string {
  return `${base}/ime/index/${scheme}?sha256=${sha256}`;
}

export function workbenchDictionaryUrl(base: string, id: WorkbenchPinyinDictionaryId, sha256: string): string {
  return `${base}/ime/dictionary/${id}?sha256=${sha256}`;
}

async function pinyinDictionaryConfig(
  base: string,
  defaultDictionary: WorkbenchPinyinDictionaryId,
  defaultFuzzy: readonly string[],
): Promise<WorkbenchPinyinDictionaryConfig> {
  const pinyin_dictionaries = await Promise.all(WORKBENCH_PINYIN_DICTIONARY_IDS.map(async (id) => {
    const info = await loadWorkbenchPinyinDictionaryInfo(id);
    return { id, sha256: info.sha256, bytes: info.bytes, url: workbenchDictionaryUrl(base, id, info.sha256) };
  }));
  const model = await loadWorkbenchPinyinBigramInfo();
  const pinyin_bigram = { sha256: model.sha256, bytes: model.bytes, url: workbenchBigramUrl(base, model.sha256) };
  return { pinyin_bigram, pinyin_dictionaries, pinyin_dictionary_default: defaultDictionary, pinyin_fuzzy_default: [...defaultFuzzy] };
}

/** Same shapes as Aerie's webAppConfig: wubi86 alone is not started active. */
export async function workbenchImeConfig(
  mode: WorkbenchImeMode,
  base: string,
  defaultDictionary: WorkbenchPinyinDictionaryId = DEFAULT_WORKBENCH_PINYIN_DICTIONARY,
  defaultFuzzy: readonly string[] = [],
): Promise<WorkbenchImeConfig> {
  const schemes = workbenchImeSchemes(mode);
  if (schemes.length === 0) {
    return { schema_version: WORKBENCH_APP_CONFIG_SCHEMA, builtin_ime: { mode: "off" } };
  }
  const entries = await Promise.all(schemes.map(async (id) => ({
    id,
    index_sha256: (await loadWorkbenchImeIndex(id)).sha256,
  })));
  if (mode === "wubi86") {
    const entry = entries[0]!;
    return {
      schema_version: WORKBENCH_APP_CONFIG_SCHEMA,
      builtin_ime: {
        mode,
        index_url: workbenchIndexUrl(base, entry.id, entry.index_sha256),
        index_sha256: entry.index_sha256,
      },
    };
  }
  return {
    schema_version: WORKBENCH_APP_CONFIG_SCHEMA,
    builtin_ime: {
      mode: "on",
      active: entries[0]!.id,
      schemes: entries,
      ...await pinyinDictionaryConfig(base, defaultDictionary, defaultFuzzy),
    },
  };
}
