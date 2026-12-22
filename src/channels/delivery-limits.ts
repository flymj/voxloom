/**
 * Length on a channel is transport, never policy: an answer that does not fit one
 * message continues in the next ones, complete and in order. The limits here are
 * what the channel renders, not a judgement about how long an answer should be.
 */

/**
 * The card client renders a bounded body: real answers were cut around 11K
 * characters and larger full-body updates were rejected with 500 system.busy.
 * Keep headroom so the card always ends at a readable point.
 */
export const CARD_BODY_MAX_CHARS = 10_000;
/**
 * Robot markdown messages are bounded (msgParam ≤ 15000 bytes, markdown often
 * recommended ≤ 5000 chars). Stay well below and split on line boundaries.
 */
export const ANSWER_MESSAGE_CHARS = 3_000;
/** Stays under the robot webhook's payload bound with room for its title and signature line. */
const ANNOUNCEMENT_MAX_BYTES = 12_000;

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/u;

interface Boundary {
  /** Index of the newline that would end the part. */
  at: number;
  paragraph: boolean;
  /** Text that closes the part, when the cut falls inside a fenced block. */
  close: string;
  /** Text that reopens the block or table at the start of the next part. */
  reopen: string;
}

/** Every line break a part may end on, with what each side needs to stay valid Markdown. */
function lineBoundaries(text: string, limit: number): { boundaries: Boundary[]; fenceAt: (index: number) => { close: string; reopen: string } } {
  const lines = text.split("\n");
  const boundaries: Boundary[] = [];
  const spans: { start: number; close: string; reopen: string }[] = [];
  let fence: { marker: string; opener: string } | null = null;
  let table: string | null = null;
  let offset = 0;
  for (let index = 0; index < lines.length && offset <= limit; index += 1) {
    const line = lines[index]!;
    const match = FENCE.exec(line);
    let openedHere = false;
    if (fence === null) {
      if (match !== null) {
        fence = { marker: match[1]!, opener: line };
        openedHere = true;
        table = null;
      } else if (table === null && line.includes("|") && lines[index + 1]?.includes("|") === true && TABLE_SEPARATOR.test(lines[index + 1]!)) {
        table = `${line}\n${lines[index + 1]!}\n`;
      } else if (table !== null && !line.includes("|")) {
        table = null;
      }
    } else if (match !== null && match[1]!.startsWith(fence.marker) && match[2]!.trim() === "") {
      fence = null;
    }
    const end = offset + line.length;
    const state = fence === null
      ? { close: "", reopen: "" }
      : { close: `\n${fence.marker}`, reopen: `${fence.opener}\n` };
    spans.push({ start: offset, ...state });
    if (index < lines.length - 1) {
      const next = lines[index + 1]!;
      // Never leave a part holding only a table header, a separator, or a fence opener.
      const headerOnly = table !== null && (line === table.split("\n")[0] || TABLE_SEPARATOR.test(line));
      if (!headerOnly && !openedHere) {
        const insideTable = fence === null && table !== null && next.includes("|");
        boundaries.push({
          at: end,
          paragraph: fence === null && (line.trim() === "" || next.trim() === ""),
          close: state.close,
          reopen: insideTable ? table! : state.reopen,
        });
      }
    }
    offset = end + 1;
  }
  return {
    boundaries,
    fenceAt: index => spans.findLast(span => span.start <= index) ?? { close: "", reopen: "" },
  };
}

/** One part of at most `limit` characters, and everything that did not fit. */
export function splitFirstPart(text: string, limit: number): { head: string; tail: string } {
  if (text.length <= limit) return { head: text, tail: "" };
  const { boundaries, fenceAt } = lineBoundaries(text, limit);
  const fits = boundaries.filter(b => b.at > 0 && b.at + b.close.length <= limit);
  const minimum = Math.floor(limit * 0.6);
  const chosen = fits.findLast(b => b.paragraph && b.at >= minimum)
    ?? fits.findLast(b => b.at >= minimum)
    ?? fits.at(-1);
  // A reopened block or repeated header must leave room for new content.
  const usable = (reopen: string): string => reopen.length <= limit / 2 ? reopen : "";
  if (chosen !== undefined && chosen.at >= Math.min(limit / 4, minimum)) {
    const reopen = usable(chosen.reopen);
    const rest = text.slice(chosen.at + 1);
    return {
      head: `${text.slice(0, chosen.at).replace(/\n+$/u, "")}${chosen.close}`,
      tail: `${reopen}${chosen.close === "" ? rest.replace(/^(?:[ \t]*\n)+/u, "") : rest}`,
    };
  }
  // One line longer than the limit: cut inside it.
  const span = fenceAt(limit);
  const row = span.close === "" && /^\s*\|/u.test(text.slice(text.lastIndexOf("\n", limit - 1) + 1, limit));
  const close = row ? " |" : span.close;
  let cut = Math.max(1, limit - close.length);
  if (/[\uD800-\uDBFF]/u.test(text[cut - 1]!)) cut = Math.max(1, cut - 1);
  const reopen = usable(row ? "| " : span.reopen);
  return { head: `${text.slice(0, cut)}${close}`, tail: `${reopen.length < cut ? reopen : ""}${text.slice(cut)}` };
}

/** Split Markdown into parts that each render on their own. Nothing is dropped. */
export function splitMarkdown(text: string, limit = ANSWER_MESSAGE_CHARS): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const { head, tail } = splitFirstPart(rest, limit);
    parts.push(head);
    rest = tail;
  }
  if (rest !== "") parts.push(rest);
  return parts;
}

/** One announcement is one message: ids of the messages a long one becomes, `<id>`, `<id>~002`, … The store sends them in order. */
export function announcementParts(id: string, text: string): { id: string; body: string }[] {
  const single = text.length <= CARD_BODY_MAX_CHARS && Buffer.byteLength(text, "utf8") <= ANNOUNCEMENT_MAX_BYTES;
  const parts = single ? [text] : splitMarkdown(text, ANSWER_MESSAGE_CHARS);
  return parts.map((part, index) => index === 0
    ? { id, body: part }
    : { id: `${id}~${String(index + 1).padStart(3, "0")}`, body: continuationText(part, index, parts.length - 1) });
}

/** Label a follow-up message. Only a multi-part continuation carries a quiet counter. */
export function continuationText(part: string, index: number, total: number): string {
  return total === 1 ? part : `（${index}/${total}）\n\n${part}`;
}
