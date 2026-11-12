// Adapted from OpenMausBot src/lib/code-block.ts @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import { t } from "./i18n";

const KNOWN_LANGUAGES: Record<string, string> = {
  js: "JavaScript",
  javascript: "JavaScript",
  jsx: "JavaScript (JSX)",
  ts: "TypeScript",
  typescript: "TypeScript",
  tsx: "TypeScript (TSX)",
  html: "HTML",
  htm: "HTML",
  css: "CSS",
  json: "JSON",
  jsonc: "JSON",
  xml: "XML",
  svg: "SVG",
  md: "Markdown",
  markdown: "Markdown",
  yaml: "YAML",
  yml: "YAML",
  sh: "Bash",
  bash: "Bash",
  zsh: "Bash",
  shell: "Shell",
  c: "C",
  cpp: "C++",
  "c++": "C++",
  go: "Go",
  golang: "Go",
  rs: "Rust",
  rust: "Rust",
  py: "Python",
  python: "Python",
  java: "Java",
  sql: "SQL",
  diff: "Diff",
};

export function getLanguageDisplayName(lang?: string | null): string {
  if (!lang || !lang.trim()) {
    return "Code";
  }

  const normalized = lang.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(KNOWN_LANGUAGES, normalized)) {
    return KNOWN_LANGUAGES[normalized] ?? normalized;
  }

  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

export function countLines(code?: string | null): number {
  if (!code) {
    return 0;
  }

  return code.split(/\r\n|\r|\n/).length;
}

export function formatLineCount(count: number): string {
  return count === 1 ? t("code.lineOne") : t("code.lines", { count });
}

/** The fence info arrives split: the first word rides on the code element's language class and the
 * rest on its data.meta, so only both halves together name the language and find the wrap directive. */
export function parseFenceInfo(lang: string, meta: unknown): { lang: string; wrap: boolean } {
  const words = [...(lang ? [lang] : []), ...(typeof meta === "string" ? meta.split(/\s+/) : [])].filter(Boolean);
  const isWrap = (word: string) => word.toLowerCase() === "wrap";
  return { wrap: words.some(isWrap), lang: words.find((word) => !isWrap(word)) ?? "" };
}
