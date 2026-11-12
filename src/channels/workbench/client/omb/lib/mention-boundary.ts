// Adapted from OpenMausBot shared/mention-boundary.ts @acb1159, Apache-2.0. See omb/UPSTREAM.md.
// Only opening punctuation/Markdown markers may precede an at-sign: `/@bot` stays a URL path, while `(@bot)`, `【@bot】`
// and `**@bot**` are tags.
const OPENING_MENTION_BOUNDARY = /[(*_~[{<'"‘“〈《「『【（]/u;

/** Whether an at-sign starts a standalone mention at this offset. */
export function isMentionBoundary(text: string, at: number): boolean {
  if (at === 0) return true;
  const before = text[at - 1]!;
  return /\s/u.test(before) || OPENING_MENTION_BOUNDARY.test(before);
}

/** A matched name must not be the prefix of a longer Unicode word. */
export function isMentionNameContinuation(value: string | undefined): boolean {
  return value !== undefined && /^[\p{L}\p{N}\p{M}_]/u.test(value);
}
