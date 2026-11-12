/**
 * Readable plain text for a one-line preview of a Markdown message. Pure string work: nothing is parsed into markup or interpreted
 * as HTML, and the input is cut to a bounded prefix first.
 */
const INPUT_MAX = 4_000;
const FENCE = /^\s*(```|~~~)/u;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/u;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/u;

function inline(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/<((?:https?|mailto):[^>\s]+)>/gu, "$1")
    .replace(/`+([^`]+)`+/gu, "$1")
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/gu, "$2")
    .replace(/(^|[^*\w])\*(?=\S)([^*]+?)(?<=\S)\*(?![*\w])/gu, "$1$2")
    .replace(/(^|[^_\w])_(?=\S)([^_]+?)(?<=\S)_(?![_\w])/gu, "$1$2")
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/gu, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!|>~])/gu, "$1");
}

export function markdownToPlain(markdown: string, max = 200): string {
  const pieces: string[] = [];
  let fence: string | null = null, firstCodeLine: string | null = null;
  const closeFence = (): void => { pieces.push(firstCodeLine ?? "[代码]"); fence = null; firstCodeLine = null; };
  for (const raw of markdown.slice(0, INPUT_MAX).split(/\r?\n/u)) {
    const marker = FENCE.exec(raw);
    if (fence !== null) {
      if (marker !== null && marker[1] === fence) closeFence();
      else if (firstCodeLine === null && raw.trim() !== "") firstCodeLine = raw.trim();
      continue;
    }
    if (marker !== null) { fence = marker[1]!; continue; }
    if (raw.trim() === "" || RULE.test(raw) || TABLE_RULE.test(raw)) continue;
    let line = raw.replace(/^\s*>+\s?/u, "").replace(/^\s*#{1,6}\s+/u, "").replace(/^\s*(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?/u, "");
    if (/^\s*\|.*\|\s*$/u.test(line)) line = line.trim().slice(1, -1).split("|").map(cell => cell.trim()).filter(cell => cell !== "").join(" ");
    const text = inline(line).trim();
    if (text !== "") pieces.push(text);
  }
  if (fence !== null) closeFence();
  // A message that is nothing but markup (a rule, an empty fence) still previews as what it is.
  const flat = pieces.join(" ").replace(/\s+/gu, " ").trim() || markdown.slice(0, INPUT_MAX).replace(/\s+/gu, " ").trim(), points = Array.from(flat);
  return points.length <= max ? flat : `${points.slice(0, max - 1).join("")}…`;
}
