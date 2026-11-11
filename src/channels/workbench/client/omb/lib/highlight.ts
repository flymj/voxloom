// Adapted from OpenMausBot src/components/CodeBlock.tsx (highlighter setup) @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import { createHighlighterCore, type HighlighterCore, type ThemedToken, type ThemedTokenWithVariants } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import darkTheme from "shiki/themes/github-dark-default.mjs";
import lightTheme from "shiki/themes/github-light-default.mjs";
import bash from "shiki/langs/bash.mjs";
import c from "shiki/langs/c.mjs";
import css from "shiki/langs/css.mjs";
import diff from "shiki/langs/diff.mjs";
import go from "shiki/langs/go.mjs";
import html from "shiki/langs/html.mjs";
import java from "shiki/langs/java.mjs";
import javascript from "shiki/langs/javascript.mjs";
import json from "shiki/langs/json.mjs";
import markdown from "shiki/langs/markdown.mjs";
import python from "shiki/langs/python.mjs";
import rust from "shiki/langs/rust.mjs";
import sql from "shiki/langs/sql.mjs";
import typescript from "shiki/langs/typescript.mjs";
import xml from "shiki/langs/xml.mjs";
import yaml from "shiki/langs/yaml.mjs";

type Grammar = Parameters<HighlighterCore["loadLanguage"]>[0];

const GRAMMARS: Readonly<Record<string, Grammar>> = {
  bash, c, css, diff, go, html, java, javascript, json, markdown, python, rust, sql, typescript, xml, yaml,
};

const ALIASES: Readonly<Record<string, keyof typeof GRAMMARS>> = {
  js: "javascript", node: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
  ts: "typescript", tsx: "typescript",
  sh: "bash", zsh: "bash", shell: "bash", shellscript: "bash",
  py: "python",
  htm: "html",
  yml: "yaml",
  md: "markdown",
  svg: "xml",
  rs: "rust",
  golang: "go",
  jsonc: "json",
};

/** The grammar bundled for a fence language, or undefined when the block stays plain text. */
export function grammarFor(lang: string): string | undefined {
  const requested = lang.trim().toLowerCase();
  const name = ALIASES[requested] ?? requested;
  return Object.hasOwn(GRAMMARS, name) ? name : undefined;
}

/** Shiki tokenizes on the main thread: 100 KB of TypeScript took about a second. Longer blocks stay plain. */
export const HIGHLIGHT_MAX_CHARS = 100_000;

export interface HighlightedToken {
  content: string;
  light: string | undefined;
  dark: string | undefined;
}
export type HighlightedLines = HighlightedToken[][];

let highlighter: Promise<HighlighterCore> | undefined;
const loading = new Map<string, Promise<void>>();

function getHighlighter(): Promise<HighlighterCore> {
  highlighter ??= createHighlighterCore({
    themes: [lightTheme, darkTheme],
    langs: [],
    engine: createJavaScriptRegexEngine(),
  }).catch((error: unknown) => {
    highlighter = undefined;
    throw error;
  });
  return highlighter;
}

function load(core: HighlighterCore, name: string): Promise<void> {
  let pending = loading.get(name);
  if (!pending) {
    pending = core.loadLanguage(GRAMMARS[name]!).catch((error: unknown) => {
      loading.delete(name);
      throw error;
    });
    loading.set(name, pending);
  }
  return pending;
}

function colourOf(token: ThemedToken | ThemedTokenWithVariants["variants"][string]): string | undefined {
  return token.color;
}

/** Per-line tokens with a colour for the light and the dark theme; the view picks one by the skin's scheme. */
export async function highlightTokens(code: string, lang: string): Promise<HighlightedLines> {
  const name = grammarFor(lang);
  if (name === undefined) throw new Error(`No bundled grammar for ${lang}`);
  const core = await getHighlighter();
  await load(core, name);
  const lines = core.codeToTokensWithThemes(code, { lang: name, themes: { light: "github-light-default", dark: "github-dark-default" } });
  return lines.map((line) => line.map((token) => ({
    content: token.content,
    light: colourOf(token.variants["light"]!),
    dark: colourOf(token.variants["dark"]!),
  })));
}
