import { createHash } from "node:crypto";
import { WORKBENCH_IME_INDEX_PATHS } from "./indexes.ts";

/**
 * Server side of the Workbench built-in IME (pinyin + wubi86). Mirrors Aerie's
 * packages/cline-bridge/src/builtin-ime.ts: the same modes, the same
 * `aerie.app-config.v1` config shape and the same default (`on`). Only the
 * transport differs: the dictionaries are served over authenticated HTTP.
 *
 * Environment: VOXLOOM_WORKBENCH_BUILTIN_IME = on (default) | off | pinyin | wubi86.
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

export type WorkbenchImeConfig = {
  schema_version: string;
  builtin_ime:
    | { mode: "off" }
    | { mode: "wubi86"; index_url: string; index_sha256: string }
    | {
      mode: "on";
      active: WorkbenchImeSchemeId;
      schemes: readonly { id: WorkbenchImeSchemeId; index_sha256: string }[];
    };
};

/** `base` is the Workbench API prefix the client resolves index URLs against. */
export function workbenchIndexUrl(base: string, scheme: WorkbenchImeSchemeId, sha256: string): string {
  return `${base}/ime/index/${scheme}?sha256=${sha256}`;
}

/** Same shapes as Aerie's webAppConfig: wubi86 alone is not started active. */
export async function workbenchImeConfig(mode: WorkbenchImeMode, base: string): Promise<WorkbenchImeConfig> {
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
    builtin_ime: { mode: "on", active: entries[0]!.id, schemes: entries },
  };
}
