# Workbench embedded fonts

The Workbench ships its own fonts so the page looks the same on every machine and works fully offline. Design rationale: `docs/design/2026-10-30-workbench-chat-ui.md` section 7.

## What is embedded

All files live in `assets/fonts/` and are WOFF2 subsets:

| File | Family | Weights | Role |
|---|---|---|---|
| `inter-latin.var.woff2` | Inter 4.1 (opsz pinned at 14) | 100-900 variable | Latin, digits, punctuation |
| `jetbrains-mono-latin.var.woff2` | JetBrains Mono 2.304 | 100-800 variable | code |
| `noto-sans-sc-400.{a,b}.woff2` | Noto Sans CJK SC (Sans2.004) | 400 | Chinese; `a` = GB2312 level 1 + CJK punctuation (first screen), `b` = the rest |
| `noto-sans-sc-500.{a,b}.woff2` | same | 500 | Chinese headings and bold |

Licences (SIL OFL 1.1) sit beside them: `LICENSE-Inter.txt`, `LICENSE-NotoSansSC.txt`, `LICENSE-JetBrainsMono.txt`. `MANIFEST.json` records, per file, family, weight range, CSS `unicode-range`, source URL/version/sha256, the exact subset command, and the output sha256 and size.

## How they are served

- `src/channels/workbench/fonts.ts` imports each file with `with { type: "file" }` (embedded into the compiled binary as bunfs files; a source run reads the repository path) and imports `MANIFEST.json` as JSON (bundled inline).
- `GET`/`HEAD /assets/fonts/<name>` (public, like the other `/assets/*` routes) serves one of exactly six whitelisted names, `content-type: font/woff2`, `cache-control: private, max-age=31536000, immutable`, `etag: "<sha256>"`, and 304 on a matching `if-none-match`. Any other name (unknown, `/`, `..`, `%`) is 404.
- `GET /assets/workbench.css` returns the generated `@font-face` block followed by the app stylesheet (`WORKBENCH_APP_CSS` from `src/channels/workbench/client/generated.ts`). The app stylesheet declares no `@font-face` of its own; the `--font-sans` and `--font-mono` tokens name the embedded families. Each `src: url(...)` ends in `?v=<first 12 hex of the file sha256>`.
- The page (`GET /`) is rendered by `renderWorkbenchHtml` (`src/channels/workbench/app-html.ts`), which fills the same `?v=` into the three `<link rel="preload" as="font">` tags (Inter, JetBrains Mono, Noto 400 a). Both come from `workbenchFontVersions()`, so CSS and HTML cannot disagree. Changing a font file changes its digest, hence its URL, hence the browser refetches.
- CSP is unchanged: `font-src 'self'` already covers it.

## Offline guarantee

Every font is same-origin and comes from the VoxLoom binary; nothing is fetched from a CDN at build or run time. `scripts/smoke-compiled.ts` starts the compiled binary with `serve --workbench-port` and checks the font route (200, `font/woff2`, `immutable`, WOFF2 magic bytes), that the CSS declares `@font-face` with `Noto Sans SC`, that `/` serves the app document and `/assets/workbench.js` the app bundle, and that the retired `/next` is 404.

## Regenerating

Only needed to change the font set, versions or subset. Needs `bash curl unzip sha256sum python3 pyftsubset` (fonttools) and the Python `brotli` module.

```bash
scripts/fonts/subset-workbench-fonts.sh
```

The script pins every upstream archive and member by sha256 (downloads are skipped when a cached copy matches; set `VOXLOOM_FONT_WORKDIR` to reuse a cache), instantiates Inter at `opsz=14`, subsets with `pyftsubset --flavor=woff2`, builds the Noto `a`/`b` ranges from `scripts/fonts/sc-a.txt` and `sc-b.txt` (`gen-sc-ranges.py`), and rewrites `MANIFEST.json` (`write-manifest.py`). Commit the new binaries and manifest together, then run `bun test tests/workbench-fonts.test.ts` and `bun run verify`.
