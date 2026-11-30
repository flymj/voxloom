import type { ChatActor } from "./model.ts";

/** The text without fenced and inline code, which never mentions anyone. */
const visibleText = (body: string): string => body
  .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/gu, " ")
  .replace(/(`+)[\s\S]*?\1/gu, " ");
const PRECEDES_AT = /[A-Za-z0-9_:@\\.%+\-]/u;
const AFTER_MENTION = /[\s.,!?;:，。！？；：、()[\]{}“”‘’（）【】《》「」『』"'…—]/u;

/** Mentions use exact participant names. Only Agents receive automatic turns. */
export function mentionedAgents(body: string, members: ChatActor[]): ChatActor[] {
  const visible = visibleText(body);
  const byHandle = new Map<string, ChatActor | null>();
  for (const actor of members) {
    const previous = byHandle.get(actor.handle);
    // Malformed/ambiguous membership must not choose an arbitrary recipient.
    byHandle.set(actor.handle, previous !== undefined && previous?.id !== actor.id ? null : actor);
  }
  const handles = [...byHandle.keys()].filter(Boolean).sort((a, b) => b.length - a.length);
  const selected = new Map<string, ChatActor>();
  for (let at = visible.indexOf("@"); at !== -1; at = visible.indexOf("@", at + 1)) {
    if (at > 0 && /[A-Za-z0-9_:@\\.%+\-]/u.test(visible[at - 1]!)) continue;
    const handle = handles.find(value => visible.startsWith(value, at + 1));
    if (handle === undefined) continue;
    const end = at + 1 + handle.length;
    const next = String.fromCodePoint(visible.codePointAt(end) ?? 0);
    // Choose the longest known name once. A longer invalid token may not fall
    // back to "Code" after failing to match "Code Reviewer" completely.
    const delimiter = end === visible.length || /[\s.,!?;:，。！？；：、()[\]{}“”‘’（）【】《》「」『』"'…—]/u.test(next);
    const legacyChineseSuffix = /^a\d+$/u.test(handle) && /\p{Script=Han}/u.test(next);
    if (!delimiter && !legacyChineseSuffix) { at = end - 1; continue; }
    const actor = byHandle.get(handle);
    if (actor?.kind === "agent") selected.set(actor.id, actor);
    at = end - 1;
  }
  return [...selected.values()];
}

/**
 * The words that address every Agent of a group (`@all`): ASCII ones match without regard to case. Only a person's message uses them (the caller decides);
 * the UI offers the same words.
 */
export const EVERYONE_TOKENS = ["all", "everyone", "所有人", "全体成员"] as const;
const tokenKey = (word: string): string => word.toLowerCase();
/** Whether `handle` is one of {@link EVERYONE_TOKENS} (case-insensitively): such a handle may not be given to a new member. */
export const isEveryoneToken = (handle: string): boolean => EVERYONE_TOKENS.some(token => tokenKey(token) === tokenKey(handle));

/**
 * Whether the text addresses everyone with `@all`, `@everyone`, `@所有人` or `@全体成员`: the same boundaries as a handle in {@link mentionedAgents} (no word
 * character before the `@`, a delimiter or the end after the word; code spans ignored). When a member's handle is one of the words (a group that had it
 * before the words were reserved) the word means that member only and addresses no one else in that group.
 */
export function mentionsEveryone(body: string, members: readonly ChatActor[]): boolean {
  // A member whose handle is the word keeps it: that word then means only that member, here.
  const words = EVERYONE_TOKENS.filter(word => !members.some(member => tokenKey(member.handle) === tokenKey(word)));
  if (words.length === 0) return false;
  const visible = visibleText(body);
  for (let at = visible.indexOf("@"); at !== -1; at = visible.indexOf("@", at + 1)) {
    if (at > 0 && PRECEDES_AT.test(visible[at - 1]!)) continue;
    const token = words.find(word => visible.slice(at + 1, at + 1 + word.length).toLowerCase() === tokenKey(word));
    if (token === undefined) continue;
    const end = at + 1 + token.length;
    if (end === visible.length || AFTER_MENTION.test(String.fromCodePoint(visible.codePointAt(end) ?? 0))) return true;
  }
  return false;
}
