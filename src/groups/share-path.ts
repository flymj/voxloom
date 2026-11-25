/**
 * Group chat G4, an Agent sharing a file of its own into a room: which files it may name. The Agent's own working directories only (its home and the
 * directories its definition lists), resolved through symbolic links: a path that leaves them by `..` or by a link is refused, and so is anything that is not a
 * plain file. A relative path is read from the Agent's default working directory. Pure file-system reads; nothing is created.
 */
import { lstatSync, realpathSync, statSync } from "node:fs";
import type { AgentRef, Attachment } from "./model.ts";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export type ShareSourceRefusal = "not_found" | "denied" | "not_a_file" | "too_large" | "empty";
export type ShareSource = { ok: true; path: string; size: number } | { ok: false; reason: ShareSourceRefusal };

const within = (root: string, path: string): boolean => {
  const suffix = relative(root, path);
  return suffix === "" || (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
};
const real = (path: string): string | null => { try { return realpathSync(path); } catch { return null; } };

/**
 * `roots` are the Agent's working directories (absolute); `base` is the default one (relative paths are read from it). `maxBytes` is the group's per-file limit,
 * so a file that could never be stored is refused before the owner is asked.
 */
export function resolveShareSource(roots: readonly string[], base: string, requested: string, maxBytes: number): ShareSource {
  if (typeof requested !== "string" || requested === "" || requested.includes("\u0000") || requested.length > 4096) return { ok: false, reason: "denied" };
  const realRoots = roots.map(real).filter((root): root is string => root !== null);
  const candidate = isAbsolute(requested) ? resolve(requested) : resolve(join(base, requested));
  const resolved = real(candidate);
  if (resolved === null) {
    // A name that does not exist inside a root is `not_found`; one that points outside every root is `denied` whether or not it exists.
    return roots.some(root => within(resolve(root), candidate)) ? { ok: false, reason: "not_found" } : { ok: false, reason: "denied" };
  }
  if (!realRoots.some(root => within(root, resolved))) return { ok: false, reason: "denied" };
  try {
    if (lstatSync(candidate).isSymbolicLink() && !realRoots.some(root => within(root, resolved))) return { ok: false, reason: "denied" };
    const stat = statSync(resolved);
    if (!stat.isFile()) return { ok: false, reason: "not_a_file" };
    if (stat.size === 0) return { ok: false, reason: "empty" };
    if (stat.size > maxBytes) return { ok: false, reason: "too_large" };
    return { ok: true, path: resolved, size: stat.size };
  } catch { return { ok: false, reason: "not_found" }; }
}

/** What the engine's group chat offers an Agent that shares a file (`agent_self.group_share`); the group service implements it. */
export interface GroupSharePort {
  /** The group's per-file limit and name for an Agent that is a member and runs here; null otherwise. */
  limits(groupId: string, agent: AgentRef): { maxFileBytes: number; groupName: string } | null;
  /** Holds the bytes aside in the group's blob store (size and quota limits apply: a GroupError `payload_too_large`). Nothing is shown to the room. */
  stage(groupId: string, agent: AgentRef, input: { name: string; bytes: Uint8Array }): Promise<Attachment>;
  /** The owner approved: the attachment rides with the Agent's reply of this grant; false when the turn is no longer open. */
  attach(groupId: string, grantSeq: number, agent: AgentRef, attachment: Attachment): boolean;
  /** The owner declined or never decided. */
  discard(groupId: string, sha256: string): void;
}
