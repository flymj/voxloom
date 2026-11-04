// Pure KB reference grammar, shared by the domain schema, scope grants and the proxy.
// `self` KBs are bare ids; other sources are `p:<knowledgeId>/<kbId>`, `u:<sourceId>/<kbId>` or `s:<shareId>/<kbId>` (a KnowledgeShare).


const BARE_KB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/;
const SOURCE_REF = /^([pus]):([a-z0-9][a-z0-9-]{0,63})\/([A-Za-z0-9][A-Za-z0-9_-]{0,255})$/;

/** A bare catalog identity: what an upstream KnowLoom reports as kb_id. */
export function isBareKbId(value: unknown): value is string {
  return typeof value === "string" && BARE_KB_ID.test(value);
}

/** Grammar: `kbId` (source "self") | `p:<knowledgeId>/<kbId>` | `u:<sourceId>/<kbId>` | `s:<shareId>/<kbId>`.
 * The returned sourceId is `self` or the prefixed `p:`/`u:`/`s:` key used by the sources resolver. */
export function parseKbRef(ref: unknown): { sourceId: string; kbId: string } | null {
  if (typeof ref !== "string") return null;
  if (BARE_KB_ID.test(ref)) return { sourceId: "self", kbId: ref };
  const match = SOURCE_REF.exec(ref);
  return match === null ? null : { sourceId: `${match[1]}:${match[2]}`, kbId: match[3]! };
}
