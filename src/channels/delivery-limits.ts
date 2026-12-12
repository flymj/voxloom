/**
 * The card client renders a bounded body: real answers were cut around 11K
 * characters and larger full-body updates were rejected with 500 system.busy.
 * Keep headroom so the card always ends at a readable point.
 */
export const GROUP_CARD_BODY_MAX_CHARS = 10_000;
/** Floor used when a standalone report artifact (e.g. .md) is already attached alongside the answer. */
export const GROUP_CARD_KEY_ANSWER_CHARS = 1_000;
/** Default long-reply folding threshold for group cards (configurable via settings.json or env). */
export const DEFAULT_GROUP_LONG_REPLY_CHARS = 2_500;
/** Default long-reply folding threshold for direct-chat cards (configurable via settings.json or env). */
export const DEFAULT_DIRECT_LONG_REPLY_CHARS = 4_000;
export const MIN_LONG_REPLY_CHARS = 500;

function parseBoundedChars(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) return undefined;
  return Math.min(GROUP_CARD_BODY_MAX_CHARS, Math.max(MIN_LONG_REPLY_CHARS, value));
}

/**
 * Resolves the character threshold above which a conversation card collapses into an unslop digest +
 * signed report link. Precedence: conversation-specific env > shared env > settings > default.
 */
export function resolveLongReplyThreshold(
  conversationKind: "direct" | "group",
  options: {
    groupChars?: number | undefined;
    directChars?: number | undefined;
    env?: Readonly<Record<string, string | undefined>>;
  } = {},
): number {
  const env = options.env ?? process.env;
  const envSpecific = parseBoundedChars(
    conversationKind === "group" ? env.VOXLOOM_LONG_REPLY_GROUP_CHARS : env.VOXLOOM_LONG_REPLY_DIRECT_CHARS,
  );
  if (envSpecific !== undefined) return envSpecific;
  const envShared = parseBoundedChars(env.VOXLOOM_LONG_REPLY_CHARS);
  if (envShared !== undefined) return envShared;
  const configured = conversationKind === "group" ? options.groupChars : options.directChars;
  if (configured !== undefined && Number.isSafeInteger(configured)) {
    return Math.min(GROUP_CARD_BODY_MAX_CHARS, Math.max(MIN_LONG_REPLY_CHARS, configured));
  }
  return conversationKind === "group" ? DEFAULT_GROUP_LONG_REPLY_CHARS : DEFAULT_DIRECT_LONG_REPLY_CHARS;
}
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
