// Adapted from OpenMausBot src/lib/mentions.ts @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import { isMentionBoundary, isMentionNameContinuation } from "./mention-boundary";

/** A name the @ list offers. */
export type MentionPeer = { name: string };
export type MentionRange = { start: number; end: number };

/** The `@query` the caret sits in, when one is being typed. */
export function mentionQueryAt(text: string, caret: number): { start: number; query: string } | null {
  const upto = text.slice(0, caret);
  const at = upto.lastIndexOf("@");
  if (at === -1 || !isMentionBoundary(upto, at)) return null;
  const query = upto.slice(at + 1);
  if (query.length > 24 || query.includes("@") || query.includes("\n")) return null;
  return { start: at, query };
}

export function mentionChoicesForQuery<T extends { name: string; match?: string }>(pool: readonly T[], query: string): T[] {
  const normalized = query.trim().toLowerCase();
  if (query.endsWith(" ") && pool.some((choice) => choice.name.toLowerCase() === normalized)) return [];
  return pool.filter((choice) => !normalized || choice.name.toLowerCase().includes(normalized) || (choice.match ?? "").includes(normalized));
}

/** Where `@name` of a peer appears in the text; the longest name wins. */
export function mentionRanges(text: string, peers: readonly MentionPeer[]): MentionRange[] {
  const candidates = peers.filter((peer) => peer.name.trim()).sort((a, b) => b.name.length - a.name.length);
  const ranges: MentionRange[] = [];
  let at = -1;
  while ((at = text.indexOf("@", at + 1)) !== -1) {
    if (!isMentionBoundary(text, at)) continue;
    const rest = text.slice(at + 1);
    const peer = candidates.find(({ name }) => rest.slice(0, name.length).toLowerCase() === name.toLowerCase()
      && !isMentionNameContinuation(rest.slice(name.length)));
    if (peer === undefined) continue;
    ranges.push({ start: at, end: at + peer.name.length + 1 });
    at += peer.name.length;
  }
  return ranges;
}

export const MENTION_CLASS = "mention-highlight";

interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  data?: { hName: string; hProperties: { className: string } };
}

/** A remark plugin wrapping `@name` of a peer in a `span.mention-highlight`, outside links and code. */
export function remarkMentions({ peers }: { peers: readonly MentionPeer[] }) {
  return (tree: MarkdownNode) => {
    const visit = (node: MarkdownNode) => {
      if (!node.children || ["link", "linkReference", "code", "inlineCode"].includes(node.type)) return;
      node.children = node.children.flatMap((child) => {
        if (child.type !== "text" || !child.value) {
          visit(child);
          return [child];
        }
        const text = child.value;
        const ranges = mentionRanges(text, peers);
        if (!ranges.length) return [child];
        const result: MarkdownNode[] = [];
        let end = 0;
        for (const range of ranges) {
          if (range.start > end) result.push({ type: "text", value: text.slice(end, range.start) });
          result.push({
            type: "mention",
            data: { hName: "span", hProperties: { className: MENTION_CLASS } },
            children: [{ type: "text", value: text.slice(range.start, range.end) }],
          });
          end = range.end;
        }
        if (end < text.length) result.push({ type: "text", value: text.slice(end) });
        return result;
      });
    };
    visit(tree);
  };
}
