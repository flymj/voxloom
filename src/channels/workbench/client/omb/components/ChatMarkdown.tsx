// Adapted from OpenMausBot src/components/ChatMarkdown.tsx @acb1159, Apache-2.0. See omb/UPSTREAM.md.
// Security: model output never reaches the DOM as raw HTML (no rehype-raw), and every URL goes through chatUrlTransform.
import { memo, type ComponentProps, type ReactNode } from "react";
import Markdown, { defaultUrlTransform, type Components, type ExtraProps, type Options as MarkdownOptions } from "react-markdown";
import remarkGfm from "remark-gfm";

import { cn } from "@/lib/cn";
import { parseFenceInfo } from "@/lib/code-block";
import { createMarkdownRenderCache } from "@/lib/markdown-render-cache";
import { remarkMentions } from "@/lib/mentions";
import { repairMarkdownTables } from "@/lib/markdown-tables";
import { CodeBlock } from "./CodeBlock";
import { MarkdownTable } from "./MarkdownTable";

const LINK_CLASS = "break-words text-accent-text underline decoration-accent/40 underline-offset-2 hover:decoration-accent";
const DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]*$/i;
/** The longest inline image a message may carry. */
export const MAX_DATA_IMAGE_CHARS = 512 * 1024;

/** Links and images are http(s) only; an image may also be a small inline raster. Everything else is dropped to "". */
export function chatUrlTransform(value: string, key = "href", node?: { tagName?: string }): string {
  if (key === "src" && node?.tagName === "img" && value.length <= MAX_DATA_IMAGE_CHARS && DATA_IMAGE.test(value)) return value;
  const url = defaultUrlTransform(value);
  return /^https?:\/\//i.test(url) ? url : "";
}

// A spoiler-free reading of "~": only "~~text~~" is strikethrough, a lone "~" in "77~82" is text.
const GFM_OPTIONS = { singleTilde: false };

/** A single line break in a reply is a line break, as chat apps show it, not a space. */
function remarkSoftBreaks() {
  return (tree: { children?: any[] }) => {
    const visit = (node: { children?: any[] }) => {
      if (!node.children) return;
      node.children = node.children.flatMap((child) => {
        if (child?.type !== "text" || !child.value.includes("\n")) {
          visit(child);
          return [child];
        }
        return (child.value as string).split("\n").flatMap((value, index) => [
          ...(index ? [{ type: "break" }] : []),
          ...(value ? [{ type: "text", value }] : []),
        ]);
      });
    };
    visit(tree);
  };
}

// Not dir="auto": that algorithm skips descendants carrying their own dir, so a blockquote or table of per-block
// directions falls back to LTR. JS regexes cannot match Bidi_Class, so these are the blocks Unicode reserves for
// right-to-left letters.
const RTL_LETTER = /[֐-ࣿיִ-﷿ﹰ-﻿\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

export function textDirection(value: string): "rtl" | "ltr" {
  const strong = /\p{Letter}/u.exec(value);
  return strong && RTL_LETTER.test(strong[0]) ? "rtl" : "ltr";
}

interface HastNode {
  type?: string;
  tagName?: string;
  value?: string;
  children?: HastNode[];
}

function blockText(node: HastNode | undefined): string {
  if (!node) return "";
  if (node.type === "text") return node.value ?? "";
  if (node.tagName === "code" || node.tagName === "pre") return "";
  return (node.children ?? []).map(blockText).join("");
}

export function blockDirection(node: unknown): "rtl" | "ltr" {
  return textDirection(blockText(node as HastNode));
}

interface BlockProps {
  node?: unknown;
  children?: ReactNode;
}

function MarkdownCode({ node, children }: BlockProps) {
  const child: any = Array.isArray(children) ? children[0] : children;
  const className: string = child?.props?.className ?? "";
  const { lang, wrap } = parseFenceInfo(/language-([^\s]+)/.exec(className)?.[1] ?? "", (node as { children?: { data?: { meta?: unknown } }[] })?.children?.[0]?.data?.meta);
  const flat = (n: any): string =>
    typeof n === "string" ? n : Array.isArray(n) ? n.map(flat).join("") : (n?.props?.children ? flat(n.props.children) : "");
  const code = flat(child?.props?.children).replace(/\n$/, "");
  return <CodeBlock code={code} lang={lang} initialWrap={wrap} />;
}

function MarkdownImage({ src, alt }: ComponentProps<"img"> & ExtraProps) {
  if (!src) return alt ? <span className="break-words text-ink-secondary">{alt}</span> : null;
  return <img src={src} alt={alt ?? ""} loading="lazy" decoding="async" referrerPolicy="no-referrer" className="my-1 inline-block max-h-96 max-w-full rounded-lg" />;
}

function MarkdownLink({ href, children }: { href?: string | undefined; children?: ReactNode }) {
  if (!href) return <span className="break-words">{children}</span>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" dir="auto" className={LINK_CLASS}>
      {children}
    </a>
  );
}

const HEADING = {
  h1: "md-heading mt-3 text-[20px] font-semibold leading-[26px] tracking-[-0.01em]",
  h2: "md-heading mt-2 text-[17px] font-semibold leading-6 tracking-[-0.005em]",
  h3: "mt-1.5 font-semibold",
  h4: "mt-1.5 font-semibold",
  h5: "mt-1.5 text-[14px] font-semibold",
  h6: "mt-1.5 text-[14px] font-semibold text-ink-secondary",
} as const;

const heading = (tag: keyof typeof HEADING) =>
  function Heading({ node, children }: BlockProps) {
    const Tag = tag;
    return <Tag dir={blockDirection(node)} className={HEADING[tag]}>{children}</Tag>;
  };

const MARKDOWN_COMPONENTS: Components = {
  pre: MarkdownCode,
  img: MarkdownImage,
  code({ children }: { children?: ReactNode }) {
    return <code dir="ltr" className="ui-code-chip break-words [unicode-bidi:isolate]">{children}</code>;
  },
  a: MarkdownLink,
  table({ node, children }: BlockProps) {
    return <MarkdownTable direction={blockDirection(node)}>{children}</MarkdownTable>;
  },
  th({ children }: { children?: ReactNode }) {
    return <th className="border-b border-hairline/40 px-2 py-1.5 text-start font-semibold">{children}</th>;
  },
  td({ children }: { children?: ReactNode }) {
    return <td className="border-b border-hairline/20 px-2 py-1.5 align-top">{children}</td>;
  },
  p({ node, children }: BlockProps) {
    return <p dir={blockDirection(node)}>{children}</p>;
  },
  ul({ node, children, className }: BlockProps & { className?: string | undefined }) {
    return <ul dir={blockDirection(node)} className={cn("space-y-1 ps-5", className?.includes("contains-task-list") ? "list-none ps-1" : "list-disc")}>{children}</ul>;
  },
  ol({ node, children }: BlockProps) {
    return <ol dir={blockDirection(node)} className="list-decimal space-y-1 ps-5">{children}</ol>;
  },
  li({ children, className }: { children?: ReactNode; className?: string | undefined }) {
    return <li className={cn(className?.includes("task-list-item") && "task flex items-baseline gap-2 [&>input]:translate-y-px")}>{children}</li>;
  },
  h1: heading("h1"),
  h2: heading("h2"),
  h3: heading("h3"),
  h4: heading("h4"),
  h5: heading("h5"),
  h6: heading("h6"),
  blockquote({ node, children }: BlockProps) {
    return <blockquote dir={blockDirection(node)} className="border-s-2 border-hairline ps-3 text-ink-secondary">{children}</blockquote>;
  },
  del({ children }: { children?: ReactNode }) {
    return <del className="text-ink-secondary">{children}</del>;
  },
  hr() {
    return <hr className="border-hairline/40" />;
  },
};

const REMARK_PLUGINS: NonNullable<MarkdownOptions["remarkPlugins"]> = [[remarkGfm, GFM_OPTIONS], remarkSoftBreaks];

const NO_MENTIONS: readonly string[] = [];
const pluginsByMentions = new Map<string, NonNullable<MarkdownOptions["remarkPlugins"]>>();

/** The plugins for a set of mentionable names; the same set shares one list. */
function pluginsFor(mentions: readonly string[], variant: string): NonNullable<MarkdownOptions["remarkPlugins"]> {
  if (mentions.length === 0) return REMARK_PLUGINS;
  let plugins = pluginsByMentions.get(variant);
  if (plugins === undefined) {
    if (pluginsByMentions.size >= 64) pluginsByMentions.clear();
    plugins = [[remarkGfm, GFM_OPTIONS], [remarkMentions, { peers: mentions.map((name) => ({ name })) }], remarkSoftBreaks];
    pluginsByMentions.set(variant, plugins);
  }
  return plugins;
}

const markdownCache = createMarkdownRenderCache();

/** Test seam: drops every cached message. */
export function clearChatMarkdownCache(): void {
  markdownCache.clear();
}

function ChatMarkdownComponent({ text, mentions = NO_MENTIONS }: { text: string; mentions?: readonly string[] }) {
  // Markdown is a plain function of its options (no hooks), so its elements can be kept and drawn again.
  const variant = mentions.join("\u0000");
  const markdown = markdownCache.render(text, variant, () =>
    Markdown({ children: repairMarkdownTables(text), remarkPlugins: pluginsFor(mentions, variant), urlTransform: chatUrlTransform, components: MARKDOWN_COMPONENTS }),
  );
  return <div className="chat-md min-w-0 [&>*+*]:mt-2">{markdown}</div>;
}

export const ChatMarkdown = memo(ChatMarkdownComponent, (previous, next) => previous.text === next.text && previous.mentions === next.mentions);
