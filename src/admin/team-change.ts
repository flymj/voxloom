/**
 * Classifies a team create/update the way agent-change.ts classifies an Agent edit (design 2026-10-10 §2): changes that
 * widen who may call whom need an explicit acknowledgement by key, everything else is direct.
 */
import type { AgentTeam, AgentTeamCreate } from "../domain.ts";
import type { AgentChangeItem } from "./agent-change.ts";

/** What a brand-new team is compared against: the create-time default policy (unrestricted, see agentTeamCreatePolicySchema). */
const DEFAULT_POLICY = { restrictCalls: false, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: true } as const;

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * `before` null means a create. Keys: `policy~:restrictCalls` (confirm when true to false) and `policy~:allowMemberToMember`
 * (confirm when false to true); the narrowing direction of the same fields and every other field are direct.
 */
export function classifyTeamChange(before: AgentTeam | null, after: AgentTeamCreate): AgentChangeItem[] {
  const items: AgentChangeItem[] = [];
  const push = (key: string, field: string, tier: AgentChangeItem["tier"], from: unknown, to: unknown) => {
    items.push({ key, field, tier, before: from, after: to });
  };
  const policyBefore = before === null ? DEFAULT_POLICY : before.policy;
  if (before !== null) {
    if (before.name !== after.name) push("name", "name", "direct", before.name, after.name);
    if (before.description !== after.description) push("description", "description", "direct", before.description, after.description);
    if (before.enabled !== after.enabled) push("enabled", "enabled", "direct", before.enabled, after.enabled);
    if (!same(before.coordinator, after.coordinator)) push("coordinator", "coordinator", "direct", before.coordinator, after.coordinator);
    if (!same(before.members, after.members)) push("members", "members", "direct", before.members.length, after.members.length);
    if (before.instructionsAddendum !== after.instructionsAddendum) push("instructionsAddendum", "instructionsAddendum", "direct", before.instructionsAddendum, after.instructionsAddendum);
  } else {
    push("name", "name", "direct", null, after.name);
    push("coordinator", "coordinator", "direct", null, after.coordinator);
    push("members", "members", "direct", 0, after.members.length);
  }
  if (policyBefore.restrictCalls !== after.policy.restrictCalls) {
    push("policy~:restrictCalls", "policy", after.policy.restrictCalls ? "direct" : "confirm", policyBefore.restrictCalls, after.policy.restrictCalls);
  }
  if (policyBefore.allowMemberToMember !== after.policy.allowMemberToMember) {
    push("policy~:allowMemberToMember", "policy", after.policy.allowMemberToMember ? "confirm" : "direct", policyBefore.allowMemberToMember, after.policy.allowMemberToMember);
  }
  if (policyBefore.maxChildrenPerTask !== after.policy.maxChildrenPerTask || policyBefore.maxDepth !== after.policy.maxDepth) {
    push("limits", "policy", "direct",
      { maxChildrenPerTask: policyBefore.maxChildrenPerTask, maxDepth: policyBefore.maxDepth },
      { maxChildrenPerTask: after.policy.maxChildrenPerTask, maxDepth: after.policy.maxDepth });
  }
  return items;
}
