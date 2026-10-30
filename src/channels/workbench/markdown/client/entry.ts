import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import makefile from "highlight.js/lib/languages/makefile";
import markdown from "highlight.js/lib/languages/markdown";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import MarkdownIt from "markdown-it";
import type { StateCore, Token } from "markdown-it";

/**
 * Workbench Markdown renderer: markdown-it (html disabled) + a curated
 * highlight.js. Bundled into one browser IIFE by
 * scripts/build-workbench-markdown.ts; also importable as a pure factory.
 * Every byte of output comes from markdown-it's own escaping or from the
 * renderer rules below, so no HTML sanitizer is involved.
 */

export interface WorkbenchMarkdownRenderOptions {
  /** false while the message is still streaming; open fences are not highlighted. */
  final?: boolean;
}

export interface WorkbenchMarkdownRenderer {
  render(text: string, options?: WorkbenchMarkdownRenderOptions): string;
}

interface RenderEnv {
  final: boolean;
}

const MAX_DATA_IMAGE_LENGTH = 512 * 1024;
const HTTP_URL = /^https?:\/\//i;
const DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]*$/i;

const LANGUAGES: Record<string, Parameters<typeof hljs.registerLanguage>[1]> = {
  javascript, typescript, json, bash, shell, python, go, rust, java, kotlin, c, cpp,
  csharp, sql, yaml, xml, css, markdown, diff, dockerfile, ini, makefile, plaintext,
};
for (const [name, definition] of Object.entries(LANGUAGES)) hljs.registerLanguage(name, definition);
// Most aliases (js, ts, sh, zsh, yml, html, toml, py, rs, kt, cs ...) ship with the grammars.
hljs.registerAliases(["jsx", "mjs", "cjs"], { languageName: "javascript" });
hljs.registerAliases(["tsx", "mts", "cts"], { languageName: "typescript" });
hljs.registerAliases(["jsonc", "json5"], { languageName: "json" });

function isAllowedLink(url: string): boolean {
  return HTTP_URL.test(url.trim());
}

function isAllowedImage(url: string): boolean {
  const trimmed = url.trim();
  if (HTTP_URL.test(trimmed)) return true;
  return trimmed.length <= MAX_DATA_IMAGE_LENGTH && DATA_IMAGE.test(trimmed);
}

function attr(token: Token, name: string): string {
  const value = token.attrGet(name);
  return typeof value === "string" ? value : "";
}

/** `- [ ] ` / `- [x] ` list items become <li class="task"><input type="checkbox" disabled[ checked]>. */
function taskListRule(state: StateCore): boolean {
  const tokens = state.tokens;
  for (let i = 2; i < tokens.length; i += 1) {
    const inline = tokens[i]!;
    if (inline.type !== "inline" || tokens[i - 1]!.type !== "paragraph_open" || tokens[i - 2]!.type !== "list_item_open") continue;
    const first = inline.children?.[0];
    if (!first || first.type !== "text") continue;
    const match = /^\[([ xX])\][  ]/.exec(first.content);
    if (!match) continue;
    first.content = first.content.slice(match[0].length);
    inline.content = inline.content.replace(/^\[[ xX]\][  ]/, "");
    const checkbox = new state.Token("task_checkbox", "input", 0);
    checkbox.meta = { checked: match[1] !== " " };
    inline.children!.unshift(checkbox);
    tokens[i - 2]!.attrJoin("class", "task");
  }
  return true;
}

/**
 * validateLink admits http(s) and data:image for both links and images, so
 * re-check each token by kind here: links keep only http(s), images keep
 * http(s) or a small data:image, everything else falls back to plain text.
 */
function linkGuardRule(state: StateCore): boolean {
  for (const block of state.tokens) {
    if (block.type !== "inline" || !block.children) continue;
    const children = block.children;
    let hiddenLink = false;
    for (let i = 0; i < children.length; i += 1) {
      const token = children[i]!;
      if (token.type === "link_open") {
        hiddenLink = !isAllowedLink(attr(token, "href"));
        if (hiddenLink) token.hidden = true;
      } else if (token.type === "link_close") {
        if (hiddenLink) token.hidden = true;
        hiddenLink = false;
      } else if (token.type === "image" && !isAllowedImage(attr(token, "src"))) {
        const text = new state.Token("text", "", 0);
        text.content = token.content;
        children[i] = text;
      }
    }
  }
  return true;
}

/** Table alignment also becomes a class: the page CSP (style-src 'self') ignores inline style. */
function tableAlignRule(state: StateCore): boolean {
  for (const token of state.tokens) {
    if (token.type !== "th_open" && token.type !== "td_open") continue;
    const match = /text-align:(left|right|center)/.exec(attr(token, "style"));
    if (match) token.attrJoin("class", `align-${match[1]}`);
    const index = token.attrIndex("style");
    if (index >= 0) token.attrs?.splice(index, 1);
  }
  return true;
}

/** Fence tokens remember whether a closing marker was seen (streaming renders open fences unhighlighted). */
function fenceClosedRule(state: StateCore): boolean {
  let lines: string[] | undefined;
  for (const token of state.tokens) {
    if (token.type !== "fence" || !token.map) continue;
    lines ??= state.src.split("\n");
    const [start, end] = token.map;
    const closer = end - 1 > start ? lines[end - 1] ?? "" : "";
    const marker = /^[\s>]*(`{3,}|~{3,})\s*$/.exec(closer)?.[1] ?? "";
    token.meta = { closed: marker.length >= token.markup.length && marker.startsWith(token.markup.charAt(0)) };
  }
  return true;
}

function languageOf(info: string): string {
  const word = info.trim().split(/\s+/)[0] ?? "";
  return /^[A-Za-z0-9_+#.-]{1,32}$/.test(word) ? word : "";
}

export function createWorkbenchMarkdownRenderer(): WorkbenchMarkdownRenderer {
  const md = new MarkdownIt({ html: false, linkify: true, breaks: true, typographer: false });
  // Only explicit http(s) autolinks; bare "README.md" or "a@b.c" stay text.
  md.linkify.set({ fuzzyLink: false, fuzzyEmail: false, fuzzyIP: false });
  md.validateLink = (url) => isAllowedImage(url);
  md.core.ruler.push("workbench_task_list", taskListRule);
  md.core.ruler.push("workbench_link_guard", linkGuardRule);
  md.core.ruler.push("workbench_table_align", tableAlignRule);
  md.core.ruler.push("workbench_fence_closed", fenceClosedRule);

  const escape = md.utils.escapeHtml;

  function codeFigure(source: string, language: string, highlight: boolean): string {
    const supported = highlight && language !== "" && hljs.getLanguage(language) !== undefined;
    const body = supported
      ? hljs.highlight(source, { language, ignoreIllegals: true }).value
      : escape(source);
    const label = escape(language || "text");
    const klass = `hljs language-${escape(language || "text")}`;
    return `<figure class="code"><figcaption><span class="lang">${label}</span>`
      + `<button type="button" class="copy" data-copy>复制</button></figcaption>`
      + `<pre><code class="${klass}">${body}</code></pre></figure>\n`;
  }

  md.renderer.rules.fence = (tokens, idx, _options, rawEnv: unknown) => {
    const env = rawEnv as Partial<RenderEnv> | null;
    const token = tokens[idx]!;
    const closed = (token.meta as { closed?: boolean } | null)?.closed === true;
    const highlight = env?.final !== false || closed;
    return codeFigure(token.content, languageOf(md.utils.unescapeAll(token.info)), highlight);
  };
  md.renderer.rules.code_block = (tokens, idx) => codeFigure(tokens[idx]!.content, "", false);

  md.renderer.rules.link_open = (tokens, idx) => {
    const token = tokens[idx]!;
    if (token.hidden) return "";
    const title = attr(token, "title");
    return `<a href="${escape(attr(token, "href"))}"${title ? ` title="${escape(title)}"` : ""} target="_blank" rel="noopener noreferrer">`;
  };
  md.renderer.rules.link_close = (tokens, idx) => (tokens[idx]!.hidden ? "" : "</a>");

  md.renderer.rules.image = (tokens, idx, options, env, self) => {
    const token = tokens[idx]!;
    const alt = self.renderInlineAsText(token.children ?? [], options, env);
    const title = attr(token, "title");
    return `<img src="${escape(attr(token, "src"))}" alt="${escape(alt)}"${title ? ` title="${escape(title)}"` : ""}`
      + ` loading="lazy" decoding="async" referrerpolicy="no-referrer">`;
  };

  md.renderer.rules.task_checkbox = (tokens, idx) =>
    `<input type="checkbox" disabled${(tokens[idx]!.meta as { checked?: boolean }).checked ? " checked" : ""}> `;

  md.renderer.rules.table_open = () => '<div class="table-wrap"><table>\n';
  md.renderer.rules.table_close = () => "</table></div>\n";

  return {
    render(text, options = {}) {
      const env: RenderEnv = { final: options.final !== false };
      return md.render(String(text ?? ""), env as unknown as Record<string, unknown>);
    },
  };
}

const renderer = createWorkbenchMarkdownRenderer();

(globalThis as unknown as { voxloomWorkbenchMarkdown: WorkbenchMarkdownRenderer }).voxloomWorkbenchMarkdown = {
  render: (text, options) => renderer.render(text, options),
};
