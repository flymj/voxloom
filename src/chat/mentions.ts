import type { ChatActor } from "./model.ts";

/** Mentions use exact participant names. Only Agents receive automatic turns. */
export function mentionedAgents(body: string, members: ChatActor[]): ChatActor[] {
  const visible = body
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/gu, " ")
    .replace(/(`+)[\s\S]*?\1/gu, " ");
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
