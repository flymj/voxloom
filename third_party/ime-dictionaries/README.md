# Built-in IME dictionaries

The Web workbench's built-in input method embeds its dictionaries in the
compiled `voxloom` binary: the v2 smart-pinyin dictionaries and the v1 text indexes. Their canonical copies, generators and pinned
sources live in the sibling Aerie checkout (`aerie/packaging/pinyin` and
`aerie/packaging/wubi`); the notices and licenses are copied here so that
they ship with VoxLoom.

| Index | Upstream | License |
|---|---|---|
| `pinyin-ice/pinyin.dict` (default) | `iDvel/rime-ice` (`pinyin-ice/SOURCE.dict.json`, `dict.manifest.json`) | GNU GPL v3.0 (`pinyin-ice/LICENSE-GPL-3.0.txt`, `NOTICE.md`) |
| `pinyin/pinyin.dict` (selectable) | `rime/rime-pinyin-simp` (`pinyin/SOURCE.dict.json`, `dict.manifest.json`) | Apache License 2.0 (`pinyin/LICENSE-Apache-2.0.txt`) |
| `pinyin-bigram.bin` (sentence model) | `pleisto/wikipedia-cn-20230720-filtered` text, segmented with the rime-ice dictionary (`pinyin-bigram/SOURCE.bigram.json`) | CC BY-SA 4.0 corpus (`pinyin-bigram/NOTICE.md`) |
| `pinyin.index` (v1 fallback) | `rime/rime-pinyin-simp` (`pinyin/SOURCE.json`) | Apache License 2.0 (`pinyin/LICENSE-Apache-2.0.txt`) |
| `wubi86.index` | `rime/rime-wubi` (`wubi/SOURCE.json`) | GNU LGPL v3.0 (`wubi/LICENSE-LGPL-3.0.txt`) |

The sentence language model is a word-bigram table served at
`/api/workbench/v1/ime/bigram` (same authorization and headers as the dictionaries;
advertised as `pinyin_bigram` in `/ime/config`). It is downloaded in the background
after the dictionary, and a person's switch (localStorage key
`aerie.web-ime.pinyin-bigram.v1`, shared with aerie-web, default on) applies
immediately; any failure keeps the dictionary-only ranking.

The smart-pinyin dictionary is served at
`/api/workbench/v1/ime/dictionary/<id>` (`rime-ice` or `rime-pinyin-simp`; same
authorization as the index routes) and `VOXLOOM_WORKBENCH_PINYIN_DICTIONARY`
picks the default (`rime-ice`). A person's own choice is read from the browser's
localStorage key shared with aerie-web and applies at the next launch.
`VOXLOOM_WORKBENCH_PINYIN_FUZZY` (`off` default, `common`, `all`, or a comma list
of rule ids such as `z-zh,n-l`) sets the default fuzzy-syllable rules advertised
as `pinyin_fuzzy_default`; a person's choice (localStorage key
`aerie.web-ime.pinyin-fuzzy.v1`, shared with aerie-web) wins and applies
immediately. The
indexes and dictionaries are data only. Set `VOXLOOM_WORKBENCH_BUILTIN_IME=off` to disable
the built-in input method; the dictionaries are then never served.
