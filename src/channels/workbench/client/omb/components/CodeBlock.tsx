// Adapted from OpenMausBot src/components/CodeBlock.tsx @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import { useEffect, useMemo, useState } from "react";
import { Check, Copy, WrapText, X } from "lucide-react";

import { cn } from "@/lib/cn";
import { useCopyFeedback } from "@/lib/copy-text";
import { countLines, formatLineCount, getLanguageDisplayName } from "@/lib/code-block";
import { grammarFor, HIGHLIGHT_MAX_CHARS, highlightTokens, type HighlightedLines } from "@/lib/highlight";
import { t } from "@/lib/i18n";

const highlightCache = new Map<string, HighlightedLines>();
export const HIGHLIGHT_CACHE_MAX = 200;
/** A block re-highlights this long after its text stopped changing, so a streaming fence is coloured once it settles. */
const HIGHLIGHT_QUIET_MS = 80;

/** A short stable hash for cache keys. */
export const codeHash = (s: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
};

function remember(key: string, lines: HighlightedLines) {
  highlightCache.set(key, lines);
  for (const oldest of highlightCache.keys()) {
    if (highlightCache.size <= HIGHLIGHT_CACHE_MAX) break;
    highlightCache.delete(oldest);
  }
}

type Scheme = "light" | "dark";

function schemeOf(): Scheme {
  try {
    return getComputedStyle(document.documentElement).getPropertyValue("--code-color-scheme").trim() === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

/** The skin's light/dark kind, followed when the skin changes. */
function useCodeScheme(): Scheme {
  const [scheme, setScheme] = useState<Scheme>(schemeOf);
  useEffect(() => {
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => setScheme(schemeOf()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-skin"] });
    setScheme(schemeOf());
    return () => observer.disconnect();
  }, []);
  return scheme;
}

export interface CodeBlockProps {
  code: string;
  lang: string;
  initialWrap?: boolean;
}

const ACTION = "inline-flex min-h-7 items-center gap-1 rounded px-1.5 py-0.5 text-[12px] text-ink-secondary transition-colors hover:bg-raised hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";

/** Plain text first; colours follow once the block's grammar has tokenized it. Colours are `style` props, never markup. */
export function CodeBlock({ code, lang, initialWrap = false }: CodeBlockProps) {
  const highlightable = code.length <= HIGHLIGHT_MAX_CHARS && grammarFor(lang) !== undefined;
  const key = `${lang}:${codeHash(code)}`;
  const [lines, setLines] = useState<HighlightedLines | null>(() => (highlightable ? highlightCache.get(key) ?? null : null));
  const scheme = useCodeScheme();
  const { state: copied, copy } = useCopyFeedback(code);
  const [wrap, setWrap] = useState(initialWrap);
  useEffect(() => setWrap(initialWrap), [initialWrap]);

  useEffect(() => {
    if (!highlightable) {
      setLines(null);
      return;
    }
    const cached = highlightCache.get(key);
    if (cached) {
      setLines(cached);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      highlightTokens(code, lang)
        .then((out) => {
          if (!alive) return;
          remember(key, out);
          setLines(out);
        })
        .catch(() => {});
    }, HIGHLIGHT_QUIET_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [code, lang, key, highlightable]);

  const display = getLanguageDisplayName(lang);
  const lineCount = countLines(code);
  const body = useMemo(() => {
    if (!lines) return code;
    return lines.map((line, row) => (
      <span key={row}>
        {line.map((token, index) => {
          const color = token[scheme];
          return color ? <span key={index} style={{ color }}>{token.content}</span> : token.content;
        })}
        {row < lines.length - 1 ? "\n" : null}
      </span>
    ));
  }, [lines, code, scheme]);
  const label = copied === "copied" ? t("code.copied") : copied === "failed" ? t("common.copyFailed") : t("code.copy");

  return (
    <div data-code-block="" dir="ltr" className="chat-code-block my-2 overflow-hidden rounded-lg border border-hairline/40 bg-inset">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline/30 bg-raised/30 px-3 py-1.5 text-xs">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span title={display} className="min-w-0 truncate rounded border border-hairline/40 bg-raised px-1.5 py-0.5 text-[12px] font-medium tracking-wide text-ink select-none">{display}</span>
          {lineCount > 0 && <span className="shrink-0 whitespace-nowrap text-[12px] text-ink-secondary select-none">{formatLineCount(lineCount)}</span>}
        </div>
        <div className="chat-code-actions flex shrink-0 items-center gap-1 whitespace-nowrap">
          <button
            type="button"
            onClick={() => setWrap((on) => !on)}
            aria-pressed={wrap}
            title={wrap ? t("code.unwrapLong") : t("code.wrapLong")}
            aria-label={wrap ? t("code.unwrapLong") : t("code.wrapLong")}
            className={cn(ACTION, wrap && "bg-accent/15 font-medium text-accent")}
          >
            <WrapText size={12} aria-hidden="true" />
            <span>{wrap ? t("code.unwrap") : t("code.wrap")}</span>
          </button>
          <button type="button" onClick={copy} data-code-copy="" title={t("code.copyTitle")} aria-label={t("code.copyAria")} className={ACTION}>
            {copied === "failed" ? <X size={12} className="text-danger" aria-hidden="true" /> : copied === "copied" ? <Check size={12} className="text-success" aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
            <span role="status" className={cn(copied === "failed" && "font-medium text-danger", copied === "copied" && "font-medium text-success")}>{label}</span>
          </button>
        </div>
      </div>
      <pre className={cn("m-0 p-3 text-[13px] leading-relaxed text-ink", wrap ? "overflow-x-hidden whitespace-pre-wrap break-words" : "overflow-x-auto")}>
        <code>{body}</code>
      </pre>
    </div>
  );
}
