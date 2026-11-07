/**
 * The card client renders a bounded body: real answers were cut around 11K
 * characters and larger full-body updates were rejected with 500 system.busy.
 * Keep headroom so the card always ends at a readable point.
 */
export const GROUP_CARD_BODY_MAX_CHARS = 10_000;
/** Key answer shown in the card when a detailed report is linked (about one screen). */
export const GROUP_CARD_KEY_ANSWER_CHARS = 1_000;
/**
 * Robot markdown messages are bounded (msgParam ≤ 15000 bytes, markdown often
 * recommended ≤ 5000 chars). Stay well below and split on line boundaries.
 */
export const ANSWER_MESSAGE_CHARS = 3_000;

/** Split the card body and its tail at the last readable boundary before the cap. */
export function splitCardBody(text: string, maxChars = GROUP_CARD_BODY_MAX_CHARS): { head: string; tail: string } {
  if (text.length <= maxChars) return { head: text, tail: "" };
  const minimum = Math.floor(maxChars * 0.6);
  const candidates = [text.lastIndexOf("\n\n", maxChars), text.lastIndexOf("\n", maxChars)];
  let cut = candidates.find(index => index >= minimum) ?? maxChars;
  if (cut > 0 && /[\uD800-\uDBFF]/u.test(text[cut - 1]!)) cut -= 1;
  return { head: text.slice(0, cut).trimEnd(), tail: text.slice(cut).trimStart() };
}

/**
 * Split a long answer into plain message chunks. Fences are closed at the end
 * of a chunk and reopened in the next one so each message renders on its own.
 */
export function splitAnswerMessages(text: string, maxChars = ANSWER_MESSAGE_CHARS): string[] {
  const messages: string[] = [];
  let rest = text.trim();
  while (rest.length > maxChars) {
    const minimum = Math.floor(maxChars * 0.6);
    const newline = Math.max(rest.lastIndexOf("\n\n", maxChars), rest.lastIndexOf("\n", maxChars));
    let cut = newline >= minimum ? newline : maxChars;
    if (cut > 0 && /[\uD800-\uDBFF]/u.test(rest[cut - 1]!)) cut -= 1;
    const chunk = rest.slice(0, cut).trimEnd();
    const fences = (chunk.match(/^```/gmu) ?? []).length;
    const closing = fences % 2 === 1 ? "\n```" : "";
    messages.push(chunk + closing);
    const reopened = fences % 2 === 1 ? "```\n" : "";
    rest = (reopened + rest.slice(cut).trimStart()).trimStart();
  }
  if (rest !== "") messages.push(rest);
  return messages;
}
