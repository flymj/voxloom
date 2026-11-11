// Adapted from OpenMausBot src/components/MentionText.tsx @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import { Fragment } from "react";
import { MENTION_CLASS, mentionRanges, type MentionPeer } from "@/lib/mentions";

/** Plain text with the peers' `@name` marked; everything is a React text node. */
export function MentionText({ text, peers }: { text: string; peers: readonly MentionPeer[] }) {
  let end = 0;
  const parts = mentionRanges(text, peers).map((range) => {
    const prefix = text.slice(end, range.start);
    end = range.end;
    return <Fragment key={range.start}>{prefix}<span className={MENTION_CLASS}>{text.slice(range.start, range.end)}</span></Fragment>;
  });
  return <>{parts}{text.slice(end)}</>;
}
