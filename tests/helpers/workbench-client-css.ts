export interface CssRule {
  /** Full selector list with nesting resolved (`&` replaced, otherwise a descendant of the parent). */
  selectors: string[];
  /** The declarations written directly in this rule. */
  declarations: Array<{ property: string; value: string }>;
}

function splitTop(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let last = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth -= 1;
    else if (ch === separator && depth === 0) { parts.push(text.slice(last, i)); last = i + 1; }
  }
  parts.push(text.slice(last));
  return parts.map((part) => part.trim()).filter(Boolean);
}

function parseBlock(text: string, parents: string[], out: CssRule[]): void {
  let i = 0;
  let declarations = "";
  const own: Array<{ property: string; value: string }> = [];
  const flush = () => {
    for (const piece of splitTop(declarations, ";")) {
      const at = piece.indexOf(":");
      if (at > 0) own.push({ property: piece.slice(0, at).trim().toLowerCase(), value: piece.slice(at + 1).trim() });
    }
    declarations = "";
  };
  while (i < text.length) {
    const open = text.indexOf("{", i);
    const semi = text.indexOf(";", i);
    if (open === -1 || (semi !== -1 && semi < open)) {
      const end = semi === -1 ? text.length : semi + 1;
      declarations += text.slice(i, end);
      i = end;
      continue;
    }
    const prelude = text.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < text.length && depth > 0) {
      if (text[j] === "{") depth += 1;
      else if (text[j] === "}") depth -= 1;
      j += 1;
    }
    const inner = text.slice(open + 1, j - 1);
    i = j;
    if (/^@(keyframes|font-face|property|-webkit-keyframes)/i.test(prelude)) continue;
    if (prelude.startsWith("@")) {
      parseBlock(inner, parents, out);
      continue;
    }
    const selectors = splitTop(prelude, ",").flatMap((selector) =>
      parents.length === 0
        ? [selector]
        : parents.map((parent) => (selector.includes("&") ? selector.replaceAll("&", parent) : `${parent} ${selector}`)));
    parseBlock(inner, selectors, out);
  }
  flush();
  if (own.length > 0 && parents.length > 0) out.push({ selectors: parents, declarations: own });
}

export function parseCss(css: string): CssRule[] {
  const out: CssRule[] = [];
  parseBlock(css.replace(/\/\*[\s\S]*?\*\//g, ""), [], out);
  return out;
}

const CREATES_CONTAINING_BLOCK = new Set(["transform", "translate", "rotate", "scale", "filter", "backdrop-filter", "will-change", "perspective"]);

/** Declarations that make an element the containing block of fixed descendants or change their coordinate space. */
export function forbiddenOnAncestor(declaration: { property: string; value: string }): boolean {
  const { property, value } = declaration;
  if (CREATES_CONTAINING_BLOCK.has(property)) return !/^(none|initial|unset|auto)$/i.test(value);
  return property === "contain" && /paint|strict|content/.test(value);
}
