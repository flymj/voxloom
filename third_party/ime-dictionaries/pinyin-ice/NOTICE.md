# Pinyin dictionary notice (rime-ice)

The binary `pinyin.dict` in this directory is generated data derived from the
`cn_dicts` dictionaries (`8105`, `41448`, `base`, `ext`, `others`) in the
upstream `iDvel/rime-ice` repository at the revision pinned in
`dict.manifest.json`. The upstream dictionaries are published under the GNU
General Public License v3.0 (`LICENSE-GPL-3.0.txt`), and this generated data
is distributed under the same license.

`cn_dicts/tencent.dict.yaml` is intentionally excluded: it carries no pinyin
column and only a flat weight, so it cannot feed a syllable-aware dictionary.

The manifest records the SHA-256 of every input, and `SOURCE.dict.json`
records the parsed counts and the output digest. To reproduce, check out the
pinned revision and run the command recorded in `SOURCE.dict.json`
(`scripts/ime/build-pinyin-dict.ts --manifest packaging/pinyin-ice/dict.manifest.json`)
to obtain a byte-identical `pinyin.dict`.
