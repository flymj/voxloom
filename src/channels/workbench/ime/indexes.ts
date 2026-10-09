// @ts-nocheck -- Bun file imports are resolved by the compiler, not TypeScript.
// Same pattern as src/runtime/coding-pack-assets.ts: the dictionaries are read
// from the sibling Aerie checkout (their one canonical copy) and embedded into
// the compiled binary as bunfs files; a source run reads the checkout path.
import pinyinIndexPath from "../../../../../aerie/packaging/pinyin/pinyin.index" with { type: "file" };
import wubi86IndexPath from "../../../../../aerie/packaging/wubi/wubi86.index" with { type: "file" };

export const WORKBENCH_IME_INDEX_PATHS: Readonly<Record<"pinyin" | "wubi86", string>> = Object.freeze({
  pinyin: pinyinIndexPath,
  wubi86: wubi86IndexPath,
});
