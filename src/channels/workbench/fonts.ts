// @ts-nocheck -- Bun file imports are resolved by the compiler, not TypeScript.
// Same pattern as ./ime/indexes.ts: the subset fonts live in assets/fonts/, are
// embedded into the compiled binary as bunfs files, and a source run reads the
// repository path. MANIFEST.json (JSON import, bundled inline) carries the
// family, weight range and unicode-range of every file.
import { createHash } from "node:crypto";

import interPath from "../../../assets/fonts/inter-latin.var.woff2" with { type: "file" };
import jetbrainsMonoPath from "../../../assets/fonts/jetbrains-mono-latin.var.woff2" with { type: "file" };
import noto400aPath from "../../../assets/fonts/noto-sans-sc-400.a.woff2" with { type: "file" };
import noto400bPath from "../../../assets/fonts/noto-sans-sc-400.b.woff2" with { type: "file" };
import noto500aPath from "../../../assets/fonts/noto-sans-sc-500.a.woff2" with { type: "file" };
import noto500bPath from "../../../assets/fonts/noto-sans-sc-500.b.woff2" with { type: "file" };
import manifest from "../../../assets/fonts/MANIFEST.json" with { type: "json" };

export type FontName =
  | "inter-latin.var.woff2"
  | "jetbrains-mono-latin.var.woff2"
  | "noto-sans-sc-400.a.woff2"
  | "noto-sans-sc-400.b.woff2"
  | "noto-sans-sc-500.a.woff2"
  | "noto-sans-sc-500.b.woff2";

export const WORKBENCH_FONT_FILES: Readonly<Record<FontName, string>> = Object.freeze({
  "inter-latin.var.woff2": interPath,
  "jetbrains-mono-latin.var.woff2": jetbrainsMonoPath,
  "noto-sans-sc-400.a.woff2": noto400aPath,
  "noto-sans-sc-400.b.woff2": noto400bPath,
  "noto-sans-sc-500.a.woff2": noto500aPath,
  "noto-sans-sc-500.b.woff2": noto500bPath,
});

const FONT_NAMES: ReadonlySet<string> = new Set(Object.keys(WORKBENCH_FONT_FILES));

/** Strict whitelist: only the six embedded file names; anything else (including traversal) is false. */
export function isWorkbenchFontName(name: string): name is FontName {
  return FONT_NAMES.has(name);
}

export const WORKBENCH_FONT_NAMES: readonly FontName[] = Object.freeze(Object.keys(WORKBENCH_FONT_FILES) as FontName[]);

const infoCache = new Map<FontName, Promise<{ sha256: string; bytes: number }>>();

/** sha256 and size of an embedded font, hashed once per process. */
export function loadWorkbenchFontInfo(name: FontName): Promise<{ sha256: string; bytes: number }> {
  let pending = infoCache.get(name);
  if (pending === undefined) {
    pending = Bun.file(WORKBENCH_FONT_FILES[name]).arrayBuffer().then((bytes) => ({
      sha256: createHash("sha256").update(new Uint8Array(bytes)).digest("hex"),
      bytes: bytes.byteLength,
    }));
    pending.catch(() => infoCache.delete(name));
    infoCache.set(name, pending);
  }
  return pending;
}

/** `?v=` value for each font: the first 12 hex chars of its sha256. */
export async function workbenchFontVersions(): Promise<Record<FontName, string>> {
  const entries = await Promise.all(WORKBENCH_FONT_NAMES.map(async (name) =>
    [name, (await loadWorkbenchFontInfo(name)).sha256.slice(0, 12)] as const));
  return Object.fromEntries(entries) as Record<FontName, string>;
}

type ManifestEntry = { name: string; family: string; weightRange: string; unicodeRange: string };

/** The `@font-face` block (served ahead of WORKBENCH_CSS); URLs carry `?v=<sha256[0..12]>`. */
export async function workbenchFontFaceCss(): Promise<string> {
  const versions = await workbenchFontVersions();
  const entries = new Map<string, ManifestEntry>((manifest.files as ManifestEntry[]).map((file) => [file.name, file]));
  return WORKBENCH_FONT_NAMES.map((name) => {
    const entry = entries.get(name);
    if (entry === undefined) throw new Error(`font ${name} missing from MANIFEST.json`);
    return `@font-face {
  font-family: "${entry.family}";
  font-style: normal;
  font-weight: ${entry.weightRange};
  font-display: swap;
  src: url("/assets/fonts/${name}?v=${versions[name]}") format("woff2");
  unicode-range: ${entry.unicodeRange};
}
`;
  }).join("");
}
