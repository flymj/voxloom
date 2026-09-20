import type { ChatActor } from "./model.ts";

/** Mentions select speakers; arbitrary names, emails, and quoted code grant no turn. */
export function mentionedAgents(body: string, members: ChatActor[]): ChatActor[] {
  const visible = body
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/gu, " ")
    .replace(/(`+)[\s\S]*?\1/gu, " ");
  const byHandle = new Map(members.filter(actor => actor.kind === "agent").map(actor => [actor.handle, actor]));
  if (byHandle.size === 0) return [];
  const handles = [...byHandle.keys()].sort((a, b) => b.length - a.length)
    .map(handle => handle.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  // Handles are ASCII; adjacent Chinese prose is a delimiter, while identifier
  // continuations such as @a10, @a1_suffix, and owner-qualified IDs are not.
  const pattern = new RegExp(`(?<![A-Za-z0-9_:@\\\\.\\-])@(${handles.join("|")})(?![A-Za-z0-9_:\\-])`, "gu");
  const selected = new Map<string, ChatActor>();
  for (const match of visible.matchAll(pattern)) {
    const actor = byHandle.get(match[1]!)!;
    selected.set(actor.id, actor);
  }
  return [...selected.values()];
}
