// @ts-nocheck -- Bun file imports are resolved by the compiler, not TypeScript.
// Same pattern as src/runtime/coding-pack-assets.ts: the dictionaries are read
// from the sibling Aerie checkout (their one canonical copy) and embedded into
// the compiled binary as bunfs files; a source run reads the checkout path.
import bigramPath from "../../../../../aerie/packaging/pinyin-bigram/pinyin-bigram.bin" with { type: "file" };
import pinyinIndexPath from "../../../../../aerie/packaging/pinyin/pinyin.index" with { type: "file" };
import riceDictionaryPath from "../../../../../aerie/packaging/pinyin-ice/pinyin.dict" with { type: "file" };
import simpDictionaryPath from "../../../../../aerie/packaging/pinyin/pinyin.dict" with { type: "file" };
import wubi86IndexPath from "../../../../../aerie/packaging/wubi/wubi86.index" with { type: "file" };

export const WORKBENCH_IME_INDEX_PATHS: Readonly<Record<"pinyin" | "wubi86", string>> = Object.freeze({
  pinyin: pinyinIndexPath,
  wubi86: wubi86IndexPath,
});

/** Smart-pinyin v2 dictionaries (binary); rime-ice is GPL-3.0, rime-pinyin-simp Apache-2.0. */
export const WORKBENCH_PINYIN_DICTIONARY_PATHS: Readonly<Record<"rime-ice" | "rime-pinyin-simp", string>> = Object.freeze({
  "rime-ice": riceDictionaryPath,
  "rime-pinyin-simp": simpDictionaryPath,
});

/** Smart-pinyin sentence language model (word bigram, binary); trained from CC BY-SA 4.0 Wikipedia text. */
export const WORKBENCH_PINYIN_BIGRAM_PATH: string = bigramPath;
