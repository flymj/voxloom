# Built-in IME dictionaries

The Web workbench's built-in input method embeds two dictionary indexes in the
compiled `voxloom` binary. Their canonical copies, generators and pinned
sources live in the sibling Aerie checkout (`aerie/packaging/pinyin` and
`aerie/packaging/wubi`); the notices and licenses are copied here so that
they ship with VoxLoom.

| Index | Upstream | License |
|---|---|---|
| `pinyin.index` | `rime/rime-pinyin-simp` (`pinyin/SOURCE.json`) | Apache License 2.0 (`pinyin/LICENSE-Apache-2.0.txt`) |
| `wubi86.index` | `rime/rime-wubi` (`wubi/SOURCE.json`) | GNU LGPL v3.0 (`wubi/LICENSE-LGPL-3.0.txt`) |

The indexes are data only. Set `VOXLOOM_WORKBENCH_BUILTIN_IME=off` to disable
the built-in input method; the dictionaries are then never served.
