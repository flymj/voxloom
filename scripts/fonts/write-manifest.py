#!/usr/bin/env python3
"""Write assets/fonts/MANIFEST.json from the subset outputs.

Usage: write-manifest.py <fonts-dir> <build-info.tsv> <css-ranges.json>

build-info.tsv columns (tab separated):
  name, family, weightRange|"auto", source_url, source_version,
  source_sha256, source_member, source_member_sha256, subset_command, kind
kind = "cmap" (unicodeRange is computed from the produced file's cmap)
     | "declared:<css range string>" (variable Latin fonts: the requested
       ranges are used verbatim; they are a superset of the real cmap)
"""
import datetime
import hashlib
import json
import sys
from pathlib import Path

import fontTools
from fontTools.ttLib import TTFont


def cmap_to_css(cps) -> str:
    runs: list[list[int]] = []
    for cp in sorted(cps):
        if runs and cp == runs[-1][1] + 1:
            runs[-1][1] = cp
        else:
            runs.append([cp, cp])
    return ", ".join(
        f"U+{lo:X}" if lo == hi else f"U+{lo:X}-{hi:X}" for lo, hi in runs
    )


def main() -> None:
    fonts_dir = Path(sys.argv[1])
    tsv = Path(sys.argv[2]).read_text(encoding="utf-8").splitlines()
    files = []
    for line in tsv:
        if not line.strip():
            continue
        (name, family, weight, url, version, sha, member, msha, cmd, kind) = line.split("\t")
        path = fonts_dir / name
        data = path.read_bytes()
        font = TTFont(path)
        cmap = font.getBestCmap()
        if "fvar" in font:
            wght = [a for a in font["fvar"].axes if a.axisTag == "wght"][0]
            weight_range = f"{int(wght.minValue)} {int(wght.maxValue)}"
        else:
            weight_range = weight
        if kind.startswith("declared:"):
            unicode_range = kind[len("declared:"):]
        else:
            unicode_range = cmap_to_css(cmap.keys())
        entry = {
            "name": name,
            "family": family,
            "weightRange": weight_range,
            "unicodeRange": unicode_range,
            "glyphCount": len(cmap),
            "source": {
                "url": url,
                "version": version,
                "sha256": sha,
                "member": member or None,
                "memberSha256": msha,
            },
            "subsetCommand": cmd,
            "sha256": hashlib.sha256(data).hexdigest(),
            "bytes": len(data),
        }
        files.append(entry)
    manifest = {
        "generatedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "tool": f"fonttools {fontTools.version}",
        "files": files,
    }
    (fonts_dir / "MANIFEST.json").write_text(
        json.dumps(manifest, ensure_ascii=True, indent=2) + "\n", encoding="utf-8"
    )
    total = sum(f["bytes"] for f in files)
    print(f"MANIFEST.json: {len(files)} files, {total} bytes")


if __name__ == "__main__":
    main()
