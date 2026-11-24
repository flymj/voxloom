import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { VoxLoomPaths } from "../config/paths.ts";
import { idSchema } from "../domain.ts";
import { agentHomePath } from "../workspaces/agent-workspaces.ts";

const realOrSelf = (path: string): string => {
  try { return realpathSync(path); } catch { return path; }
};

const within = (root: string, path: string): boolean => {
  const suffix = relative(root, path);
  return suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
};

/** The Agent's own working directory, resolved (it may not exist yet). */
export function ownAgentHome(paths: VoxLoomPaths, agentId: string): string {
  return realOrSelf(agentHomePath(paths, agentId));
}

/**
 * The only local folders an Agent may install a Skill from, in every deployment (not only inside an account worker, where
 * `assertAccountResourcePath` already confines paths): its own home (default working directory), its `skill-sources` store and
 * the account's `projects` directory. Other Agents' homes, VoxLoom state and anything outside the data root are refused.
 * Takes the canonical (realpath) folder and returns it.
 */
export function assertAgentSkillSourcePath(paths: VoxLoomPaths, subjectId: string, canonical: string): string {
  const subject = idSchema.parse(subjectId).toLowerCase();
  const data = realOrSelf(paths.root);
  const allowed = [join(data, "agents", subject, "skill-sources"), ownAgentHome(paths, subject), join(data, "projects")];
  if (!allowed.some(root => within(root, canonical))) {
    if (within(data, canonical)) throw new Error("Skill source cannot read private service state or other Agents");
    throw new Error("Skill source must be inside this Agent's own home, its skill sources or the account projects directory");
  }
  return canonical;
}
