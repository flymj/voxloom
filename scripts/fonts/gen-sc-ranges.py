#!/usr/bin/env python3
"""Generate the Noto Sans SC subset code point lists (slice a / slice b).

slice a: GB2312 level-1 (rows 16-55, 3755 chars) + CJK/full-width punctuation
         + dashes/quotes/ellipsis + circled numbers.
slice b: GB2312 level-2 (rows 56-87) + kana + the frequent traditional
         ideographs (Big5 level 1) not in slice a + CJK compatibility ideographs.
The two slices are disjoint. Rarer ideographs (the other ~15k of U+4E00-9FFF
and CJK Ext-A) are deliberately NOT embedded: including them makes each slice-b
file ~3.9 MB. They fall back to the system CJK font via the CSS font stack. Output: one `U+XXXX` / `U+XXXX-YYYY` per line.

Usage: gen-sc-ranges.py <out-dir>   (writes sc-a.txt and sc-b.txt)
"""
import sys
from pathlib import Path


def gb2312_rows(first: int, last: int) -> set[int]:
    out: set[int] = set()
    for row in range(first, last + 1):
        for col in range(1, 95):
            try:
                ch = bytes([row + 0xA0, col + 0xA0]).decode("gb2312")
            except UnicodeDecodeError:
                continue
            out.add(ord(ch))
    return out


def cjk_unified(cps: set[int]) -> set[int]:
    return {c for c in cps if 0x4E00 <= c <= 0x9FFF}


def big5_level1() -> set[int]:
    """Traditional frequently-used ideographs (Big5 lead bytes A4-C5)."""
    out: set[int] = set()
    for lead in range(0xA4, 0xC6):
        for trail in list(range(0x40, 0x7F)) + list(range(0xA1, 0xFF)):
            try:
                out.add(ord(bytes([lead, trail]).decode("big5")))
            except UnicodeDecodeError:
                continue
    return cjk_unified(out)


def rng(lo: int, hi: int) -> set[int]:
    return set(range(lo, hi + 1))


def to_ranges(cps: set[int]) -> list[tuple[int, int]]:
    out: list[tuple[int, int]] = []
    for cp in sorted(cps):
        if out and cp == out[-1][1] + 1:
            out[-1] = (out[-1][0], cp)
        else:
            out.append((cp, cp))
    return out


def fmt(ranges: list[tuple[int, int]]) -> list[str]:
    return [
        f"U+{lo:04X}" if lo == hi else f"U+{lo:04X}-{hi:04X}" for lo, hi in ranges
    ]


def build() -> tuple[set[int], set[int]]:
    l1 = gb2312_rows(16, 55)
    l2 = gb2312_rows(56, 87)
    assert len(l1) == 3755, len(l1)
    assert len(l2) == 3008, len(l2)
    a = (
        l1
        | rng(0x3000, 0x303F)
        | rng(0xFF00, 0xFFEF)
        | rng(0x2010, 0x2027)
        | rng(0x2030, 0x203B)
        | {0x00B7}
        | rng(0x2460, 0x24FF)
    )
    b = (
        l2
        | rng(0x3040, 0x30FF)
        | big5_level1()
        | rng(0xF900, 0xFAFF)
    ) - a
    return a, b


def main() -> None:
    out = Path(sys.argv[1] if len(sys.argv) > 1 else ".")
    out.mkdir(parents=True, exist_ok=True)
    a, b = build()
    assert not (a & b)
    for name, cps in (("sc-a.txt", a), ("sc-b.txt", b)):
        (out / name).write_text("\n".join(fmt(to_ranges(cps))) + "\n", encoding="ascii")
        print(f"{name}: {len(cps)} code points, {len(to_ranges(cps))} ranges")


if __name__ == "__main__":
    main()
