import type { FontName } from "./fonts.ts";

const FONT_V = (name: FontName) => `{{font-v:${name}}}`;

/** The page shell; `{{font-v:<file>}}` is replaced by the font's `?v=` digest in `renderWorkbenchHtml`. */
export const WORKBENCH_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>VoxLoom Workbench</title>
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="icon" href="/assets/app.svg" type="image/svg+xml">
  <link rel="apple-touch-icon" href="/assets/app.svg">
  <link rel="preload" as="font" type="font/woff2" crossorigin href="/assets/fonts/inter-latin.var.woff2?v=${FONT_V("inter-latin.var.woff2")}">
  <link rel="preload" as="font" type="font/woff2" crossorigin href="/assets/fonts/jetbrains-mono-latin.var.woff2?v=${FONT_V("jetbrains-mono-latin.var.woff2")}">
  <link rel="preload" as="font" type="font/woff2" crossorigin href="/assets/fonts/noto-sans-sc-400.a.woff2?v=${FONT_V("noto-sans-sc-400.a.woff2")}">
  <link rel="stylesheet" href="/assets/workbench.css">
</head>
<body>
  <div id="root"></div>
  <script src="/assets/workbench-ime.js" defer></script>
  <script src="/assets/workbench.js" defer></script>
</body>
</html>`;

export function renderWorkbenchHtml(versions: Record<FontName, string>): string {
  return WORKBENCH_HTML.replace(/\{\{font-v:([^}]+)\}\}/gu, (_match, name: string) => versions[name as FontName] ?? "");
}
