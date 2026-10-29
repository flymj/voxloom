#!/usr/bin/env bash
# Regenerate the embedded Workbench font subsets in assets/fonts/.
# Needs: bash, curl, unzip, sha256sum, python3, pyftsubset (fonttools) + brotli.
# Re-runnable offline: downloads are skipped when the cached file already
# matches the pinned sha256. See docs/runbooks/workbench-fonts.md.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUT="$REPO/assets/fonts"
WORK="${VOXLOOM_FONT_WORKDIR:-${TMPDIR:-/tmp}/voxloom-workbench-fonts}"
mkdir -p "$OUT" "$WORK"

# ---- pinned sources ---------------------------------------------------
INTER_VERSION="4.1"
INTER_URL="https://github.com/rsms/inter/releases/download/v4.1/Inter-4.1.zip"
INTER_SHA="9883fdd4a49d4fb66bd8177ba6625ef9a64aa45899767dde3d36aa425756b11e"
INTER_MEMBER="InterVariable.ttf"
INTER_MEMBER_SHA="4989b125924991b90d05b2d16e0e388c48f7d5bb8b30539bbf9c755278d0ccaf"
INTER_LICENSE_MEMBER="LICENSE.txt"

JBM_VERSION="2.304"
JBM_URL="https://github.com/JetBrains/JetBrainsMono/releases/download/v2.304/JetBrainsMono-2.304.zip"
JBM_SHA="6f6376c6ed2960ea8a963cd7387ec9d76e3f629125bc33d1fdcd7eb7012f7bbf"
JBM_MEMBER="fonts/variable/JetBrainsMono[wght].ttf"
JBM_MEMBER_SHA="662a196d58f1183bf2d77428b6d5283fe3f45161ab021bea4036bc98e5cac016"
JBM_LICENSE_MEMBER="OFL.txt"

NOTO_VERSION="Sans2.004"
NOTO_BASE="https://github.com/notofonts/noto-cjk/raw/Sans2.004/Sans/SubsetOTF/SC"
NOTO_REGULAR_URL="$NOTO_BASE/NotoSansSC-Regular.otf"
NOTO_REGULAR_SHA="faa6c9df652116dde789d351359f3d7e5d2285a2b2a1f04a2d7244df706d5ea9"
NOTO_MEDIUM_URL="$NOTO_BASE/NotoSansSC-Medium.otf"
NOTO_MEDIUM_SHA="7633f5a016d4dd95e685a69633d818aabc4644c4b08e26bd35b1b30c45ed5dda"
NOTO_LICENSE_URL="https://github.com/notofonts/noto-cjk/raw/Sans2.004/LICENSE"
NOTO_LICENSE_SHA="6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2"

# ---- helpers ----------------------------------------------------------
sha_of() { sha256sum "$1" | cut -d' ' -f1; }

fetch() { # url dest expected-sha
  local url="$1" dest="$2" want="$3"
  if [[ -f "$dest" && "$(sha_of "$dest")" == "$want" ]]; then
    echo "cached  $(basename "$dest")"
    return
  fi
  echo "fetch   $url"
  curl -fsSL --retry 3 -o "$dest.part" "$url"
  local got; got="$(sha_of "$dest.part")"
  if [[ "$got" != "$want" ]]; then
    rm -f "$dest.part"
    echo "sha256 mismatch for $url: expected $want got $got" >&2
    exit 1
  fi
  mv "$dest.part" "$dest"
}

need() { command -v "$1" >/dev/null || { echo "missing tool: $1" >&2; exit 1; }; }
need curl; need unzip; need sha256sum; need python3; need pyftsubset
python3 -c 'import brotli' 2>/dev/null || { echo "python module brotli is required for woff2" >&2; exit 1; }

# ---- download ---------------------------------------------------------
fetch "$INTER_URL" "$WORK/Inter-$INTER_VERSION.zip" "$INTER_SHA"
fetch "$JBM_URL" "$WORK/JetBrainsMono-$JBM_VERSION.zip" "$JBM_SHA"
fetch "$NOTO_REGULAR_URL" "$WORK/NotoSansSC-Regular.otf" "$NOTO_REGULAR_SHA"
fetch "$NOTO_MEDIUM_URL" "$WORK/NotoSansSC-Medium.otf" "$NOTO_MEDIUM_SHA"
fetch "$NOTO_LICENSE_URL" "$WORK/NotoSansSC-LICENSE" "$NOTO_LICENSE_SHA"

# unzip treats '[' in member names as a glob; escape it so the literal name matches
extract() { # zip member dest
  local zip="$1" member="$2" dest="$3"
  [[ -f "$dest" ]] && return
  unzip -p "$zip" "$(printf '%s' "$member" | sed 's/\[/[[]/g')" >"$dest.part"
  mv "$dest.part" "$dest"
}
extract "$WORK/Inter-$INTER_VERSION.zip" "$INTER_MEMBER" "$WORK/InterVariable.ttf"
extract "$WORK/JetBrainsMono-$JBM_VERSION.zip" "$JBM_MEMBER" "$WORK/JetBrainsMono-wght.ttf"
extract "$WORK/Inter-$INTER_VERSION.zip" "$INTER_LICENSE_MEMBER" "$WORK/Inter-LICENSE.txt"
extract "$WORK/JetBrainsMono-$JBM_VERSION.zip" "$JBM_LICENSE_MEMBER" "$WORK/JetBrainsMono-OFL.txt"

[[ "$(sha_of "$WORK/InterVariable.ttf")" == "$INTER_MEMBER_SHA" ]] || { echo "InterVariable.ttf sha mismatch" >&2; exit 1; }
[[ "$(sha_of "$WORK/JetBrainsMono-wght.ttf")" == "$JBM_MEMBER_SHA" ]] || { echo "JetBrainsMono[wght].ttf sha mismatch" >&2; exit 1; }

cp "$WORK/Inter-LICENSE.txt" "$OUT/LICENSE-Inter.txt"
cp "$WORK/JetBrainsMono-OFL.txt" "$OUT/LICENSE-JetBrainsMono.txt"
cp "$WORK/NotoSansSC-LICENSE" "$OUT/LICENSE-NotoSansSC.txt"

# ---- code point sets ---------------------------------------------------
python3 "$REPO/scripts/fonts/gen-sc-ranges.py" "$REPO/scripts/fonts"

LATIN_RANGES="U+0020-007E,U+00A0-024F,U+2000-206F,U+20A0-20CF,U+2100-214F,U+2190-21FF,U+2200-22FF,U+2300-23FF,U+25A0-25FF,U+2700-27BF"
MONO_RANGES="$LATIN_RANGES,U+2500-257F,U+2580-259F"
css_ranges() { echo "$1" | sed 's/,/, /g'; }

COMMON_FLAGS=(--layout-features='*' --flavor=woff2 --no-hinting --desubroutinize)
COMMON_STR="--layout-features='*' --flavor=woff2 --no-hinting --desubroutinize"
INFO="$WORK/build-info.tsv"; : >"$INFO"

record() { # name family weight url version sha member msha cmd kind
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$@" >>"$INFO"
}

# ---- subset ------------------------------------------------------------
echo "subset  inter-latin.var.woff2"
# Inter 4 ships opsz (14-32) + wght axes. The UI only needs text optical size,
# so pin opsz at its default 14 and keep the wght axis (saves ~60 KB).
INTER_PINNED="$WORK/InterVariable-opsz14.ttf"
if [[ ! -f "$INTER_PINNED" || "$INTER_PINNED" -ot "$WORK/InterVariable.ttf" ]]; then
  fonttools varLib.instancer "$WORK/InterVariable.ttf" opsz=14 -o "$INTER_PINNED" >/dev/null
fi
pyftsubset "$INTER_PINNED" --unicodes="$LATIN_RANGES" "${COMMON_FLAGS[@]}" \
  --output-file="$OUT/inter-latin.var.woff2"
record inter-latin.var.woff2 "Inter" auto "$INTER_URL" "$INTER_VERSION" "$INTER_SHA" "$INTER_MEMBER" "$INTER_MEMBER_SHA" \
  "fonttools varLib.instancer $INTER_MEMBER opsz=14 -o InterVariable-opsz14.ttf && pyftsubset InterVariable-opsz14.ttf --unicodes=$LATIN_RANGES $COMMON_STR --output-file=inter-latin.var.woff2" \
  "declared:$(css_ranges "$LATIN_RANGES")"

echo "subset  jetbrains-mono-latin.var.woff2"
pyftsubset "$WORK/JetBrainsMono-wght.ttf" --unicodes="$MONO_RANGES" "${COMMON_FLAGS[@]}" \
  --output-file="$OUT/jetbrains-mono-latin.var.woff2"
record jetbrains-mono-latin.var.woff2 "JetBrains Mono" auto "$JBM_URL" "$JBM_VERSION" "$JBM_SHA" "$JBM_MEMBER" "$JBM_MEMBER_SHA" \
  "pyftsubset JetBrainsMono[wght].ttf --unicodes=$MONO_RANGES $COMMON_STR --output-file=jetbrains-mono-latin.var.woff2" \
  "declared:$(css_ranges "$MONO_RANGES")"

noto_slices() { # weight style url sha
  local weight="$1" style="$2" url="$3" sha="$4"
  local src="$WORK/NotoSansSC-$style.otf" slice name
  for slice in a b; do
    name="noto-sans-sc-$weight.$slice.woff2"
    echo "subset  $name"
    pyftsubset "$src" --unicodes-file="$REPO/scripts/fonts/sc-$slice.txt" "${COMMON_FLAGS[@]}" \
      --output-file="$OUT/$name"
    record "$name" "Noto Sans SC" "$weight" "$url" "$NOTO_VERSION" "$sha" "" "$sha" \
      "pyftsubset NotoSansSC-$style.otf --unicodes-file=scripts/fonts/sc-$slice.txt $COMMON_STR --output-file=$name" \
      cmap
  done
}
noto_slices 400 Regular "$NOTO_REGULAR_URL" "$NOTO_REGULAR_SHA"
noto_slices 500 Medium "$NOTO_MEDIUM_URL" "$NOTO_MEDIUM_SHA"

python3 "$REPO/scripts/fonts/write-manifest.py" "$OUT" "$INFO"
ls -l "$OUT"
