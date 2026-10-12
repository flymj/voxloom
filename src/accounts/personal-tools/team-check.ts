/**
 * Pre-flight check of one team (design 2026-10-10 §5). Pure: the caller supplies every fact (the initiator's usable Agents,
 * the global limits, the grant facts of /agent-grants, the owner's other teams), so the same function serves the root route
 * and its tests. Blocking items make a run impossible or misleading; warnings never block.
 */
import { publicCapabilitySummary } from "../agent-capability.ts";
import type { AgentTeam } from "../../domain.ts";
import { AGENT_CALL_LIMITS, effectiveCallLimits, type AgentCallLimitValues } from "./agent-call-limits.ts";
import type { PersonalAgentGrants, PersonalAgentView } from "./http-contract.ts";

type Ref = { ownerAccountId: string; agentId: string };
export type TeamCheckTarget = { kind: "team" } | { kind: "member"; ref: Ref } | { kind: "field"; field: string; ref?: Ref | undefined };
export interface TeamCheckItem { code: string; target: TeamCheckTarget; message: string }
export interface TeamCheckResult { revision: number; status: "ready" | "blocked" | "disabled"; blocking: TeamCheckItem[]; warnings: TeamCheckItem[] }

export interface TeamCheckInput {
  /** The initiator; a coordinator must be one of their own local Agents. */
  userId: string;
  team: AgentTeam;
  /** Every team of the initiator (to detect a coordinator that coordinates other enabled teams). */
  teams: readonly AgentTeam[];
  /** The Agents the initiator may use right now. */
  usable: readonly PersonalAgentView[];
  globalLimits: AgentCallLimitValues;
  /** Grant facts for the coordinator and every member (same shape as GET /agent-grants). */
  grants: PersonalAgentGrants;
}

const key = (ref: Ref): string => `${ref.ownerAccountId}/${ref.agentId}`;
const same = (a: Ref, b: Ref): boolean => key(a) === key(b);

export function checkTeam(input: TeamCheckInput): TeamCheckResult {
  const { team, userId, usable, grants } = input;
  const blocking: TeamCheckItem[] = [];
  const warnings: TeamCheckItem[] = [];
  const view = (ref: Ref): PersonalAgentView | undefined => usable.find(item => same(item, ref));
  const nameOf = (ref: Ref): string => view(ref)?.name ?? ref.agentId;

  if (!team.enabled) blocking.push({ code: "team_disabled", target: { kind: "team" }, message: "团队已停用，启用后才能运行。" });

  const coordinator = view(team.coordinator);
  if (coordinator === undefined || coordinator.kind !== "local" || coordinator.ownerAccountId !== userId) {
    blocking.push({ code: "coordinator_invalid", target: { kind: "field", field: "coordinator", ref: team.coordinator },
      message: "协调者不存在、已停用，或不是你自己的本地 Agent，无法运行。" });
  } else if (publicCapabilitySummary(coordinator.serviceProfile) === "") {
    warnings.push({ code: "capability_missing", target: { kind: "field", field: "coordinator", ref: team.coordinator },
      message: `协调者「${coordinator.name}」尚未填写能力说明，成员和用户看不到它能做什么。` });
  }

  if (team.members.length === 0) blocking.push({ code: "no_members", target: { kind: "field", field: "members" }, message: "团队还没有成员，请至少添加一名成员。" });
  const available = new Map<string, PersonalAgentView>();
  for (const member of team.members) {
    const found = view(member.ref);
    if (found === undefined) {
      blocking.push({ code: "member_unavailable", target: { kind: "member", ref: member.ref }, message: `成员「${member.role}」对应的 Agent 不可用（已停用、被取消授权或不存在）。` });
      continue;
    }
    available.set(key(member.ref), found);
    if (publicCapabilitySummary(found.serviceProfile) === "") {
      warnings.push({ code: "capability_missing", target: { kind: "member", ref: member.ref }, message: `成员「${member.role}」（${found.name}）尚未填写能力说明，协调者只能依据本队职责分工。` });
    }
  }

  // Grant gaps: the initiator's groups that may use the coordinator but not a member (only members the initiator can use at all).
  const factOf = (ref: Ref) => grants.grants.find(item => same(item, ref));
  const coordinatorFact = factOf(team.coordinator);
  for (const member of team.members) {
    const fact = factOf(member.ref);
    if (fact === undefined || !fact.visible || fact.ownedByCaller) continue;
    const missing = grants.groups.filter(group => coordinatorFact?.groupIds.includes(group.groupId) === true && !fact.groupIds.includes(group.groupId));
    if (missing.length === 0) continue;
    warnings.push({ code: "grant_gap", target: { kind: "member", ref: member.ref },
      message: `可使用协调者的用户组「${missing.map(group => group.name).join("」「")}」尚未被授权使用成员「${member.role}」（${nameOf(member.ref)}），这些组的成员运行本团队时会缺少该成员。` });
  }

  for (const [field, label] of [["maxChildrenPerTask", "每任务子调用数"], ["maxDepth", "调用深度"]] as const) {
    const value = team.policy[field];
    if (value !== null && value > input.globalLimits[field]) {
      warnings.push({ code: "policy_above_global", target: { kind: "field", field: `policy.${field}` },
        message: `团队设置的${label}（${value}）高于管理员的全局设置（${input.globalLimits[field]}），实际按全局设置生效。` });
    }
  }

  // Budget: a coordinator that waits for members one after another needs more time than its own single-run limit allows.
  if (coordinator !== undefined && coordinator.maxTaskRuntimeSeconds !== null && available.size > 0) {
    const limits = effectiveCallLimits(input.globalLimits, team.policy);
    const shares = team.members.flatMap(member => {
      const found = available.get(key(member.ref));
      return found === undefined ? [] : [{ role: member.role, seconds: member.suggestedWaitSeconds ?? found.maxTaskRuntimeSeconds ?? AGENT_CALL_LIMITS.defaultWaitSeconds }];
    }).sort((a, b) => b.seconds - a.seconds).slice(0, limits.maxChildrenPerTask);
    const total = shares.reduce((sum, share) => sum + share.seconds, 0);
    if (shares.length > 0 && total > coordinator.maxTaskRuntimeSeconds) {
      warnings.push({ code: "budget_tight", target: { kind: "field", field: "coordinator", ref: team.coordinator },
        message: `协调者单次运行上限 ${coordinator.maxTaskRuntimeSeconds} 秒，而依次等待成员最多约需 ${total} 秒（其中「${shares[0]!.role}」约占 ${shares[0]!.seconds} 秒），可能来不及汇总。` });
    }
  }

  const others = input.teams.filter(other => other.teamId !== team.teamId && other.enabled && same(other.coordinator, team.coordinator));
  if (others.length > 0) {
    warnings.push({ code: "multi_team_coordinator", target: { kind: "field", field: "coordinator", ref: team.coordinator },
      message: `该协调者还协调另外 ${others.length} 个已启用的团队：只选 Agent 的旧入口（钉钉、Workbench）运行时需要先选择团队。` });
  }

  return { revision: team.revision, status: !team.enabled ? "disabled" : blocking.length > 0 ? "blocked" : "ready", blocking, warnings };
}
