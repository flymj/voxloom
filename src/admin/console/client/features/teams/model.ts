import { ApiError } from "../../core/errors.ts";
import type { ApiOptions } from "../../core/api.ts";
import { parseCatalog } from "../extensions/model.ts";
import { parseApply, selectionIssues, selectionValue, type AgentSkillApplyResult, type SkillSelectionDraft } from "../extensions/picker-model.ts";
import type { AgentRecord } from "../agents/model.ts";

/** Mirrors AGENT_CALL_LIMITS: a team can only tighten the global call graph. */
export const teamLimits = { maxChildrenPerTask: 3, maxDepth: 2, maxMembers: 12 } as const;
export const defaultTrialInput = "请用本团队完成一次演练：说明你将如何分工，并向每个成员发起一次最小调用。";

export type TeamRequest = (path: string, options?: ApiOptions) => Promise<unknown>;
export interface TeamRef { ownerAccountId: string; agentId: string }
export interface TeamMember { ref: TeamRef; role: string; brief: string; whenToCall: string; expectedOutputs: string; suggestedWaitSeconds: number | null }
export interface TeamPolicy { restrictCalls: boolean; maxChildrenPerTask: number | null; maxDepth: number | null; allowMemberToMember: boolean }
export interface TeamDraft {
  name: string; description: string; enabled: boolean; coordinator: TeamRef | null;
  members: TeamMember[]; policy: TeamPolicy; instructionsAddendum: string;
}
export interface TeamRecord extends TeamDraft { teamId: string; coordinator: TeamRef; revision: number }

/** Duck-typed so an error that crossed a bundle boundary (or a test double) is still recognised. */
export function apiErrorOf(error: unknown): { status: number; code: string; message: string; details?: ApiError["details"] } | null {
  return error !== null && typeof error === "object" && typeof (error as ApiError).code === "string" && typeof (error as ApiError).status === "number" ? error as ApiError : null;
}
export const refKey = (ref: TeamRef): string => ref.ownerAccountId + "\u0000" + ref.agentId;
export function emptyTeamDraft(): TeamDraft {
  return { name: "", description: "", enabled: true, coordinator: null, members: [], policy: { restrictCalls: true, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: false }, instructionsAddendum: "" };
}
export function emptyMember(ref: TeamRef): TeamMember { return { ref: { ...ref }, role: "", brief: "", whenToCall: "", expectedOutputs: "", suggestedWaitSeconds: null }; }

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
const invalid = () => new ApiError(502, "invalid_response", "团队数据格式异常，请重新读取。");
const str = (value: unknown, max: number): string => { if (typeof value !== "string" || value.length > max) throw invalid(); return value; };
const intOrNull = (value: unknown): number | null => { if (value === null) return null; if (!Number.isSafeInteger(value)) throw invalid(); return value as number; };
function parseRef(value: unknown): TeamRef {
  if (!object(value)) throw invalid();
  return { ownerAccountId: str(value.ownerAccountId, 200), agentId: str(value.agentId, 200) };
}
/** Strict like parseAgent: a malformed row fails the whole read instead of rendering a half-trusted team. */
export function parseTeam(payload: unknown): TeamRecord {
  if (!object(payload) || typeof payload.teamId !== "string" || !payload.teamId || !Number.isSafeInteger(payload.revision) || (payload.revision as number) < 1
    || typeof payload.enabled !== "boolean" || !Array.isArray(payload.members) || !object(payload.policy)) throw invalid();
  const policy = payload.policy;
  if (typeof policy.restrictCalls !== "boolean" || typeof policy.allowMemberToMember !== "boolean") throw invalid();
  return {
    teamId: payload.teamId, revision: payload.revision as number, name: str(payload.name, 120), description: str(payload.description ?? "", 2000), enabled: payload.enabled,
    coordinator: parseRef(payload.coordinator), instructionsAddendum: str(payload.instructionsAddendum ?? "", 8000),
    policy: { restrictCalls: policy.restrictCalls, allowMemberToMember: policy.allowMemberToMember, maxChildrenPerTask: intOrNull(policy.maxChildrenPerTask ?? null), maxDepth: intOrNull(policy.maxDepth ?? null) },
    members: payload.members.map(item => {
      if (!object(item)) throw invalid();
      return { ref: parseRef(item.ref), role: str(item.role, 60), brief: str(item.brief ?? "", 1000), whenToCall: str(item.whenToCall ?? "", 1000), expectedOutputs: str(item.expectedOutputs ?? "", 1000), suggestedWaitSeconds: intOrNull(item.suggestedWaitSeconds ?? null) };
    }),
  };
}
export async function loadTeams(request: TeamRequest): Promise<TeamRecord[]> {
  const payload = await request("/teams");
  if (!Array.isArray(payload)) throw invalid();
  return payload.map(parseTeam);
}
export function teamDraft(team: TeamRecord | TeamDraft): TeamDraft { return structuredClone({ name: team.name, description: team.description, enabled: team.enabled, coordinator: team.coordinator, members: team.members, policy: team.policy, instructionsAddendum: team.instructionsAddendum }); }

/** Teams where an Agent coordinates or serves as a member. /teams only lists this account's teams, so the coordinator's owner is "own". */
export function teamsOfAgent(teams: readonly TeamRecord[], agentId: string): Array<{ team: TeamRecord; role: string }> {
  const out: Array<{ team: TeamRecord; role: string }> = [];
  for (const team of teams) {
    if (team.coordinator.agentId === agentId) out.push({ team, role: "协调者" });
    else { const member = team.members.find(item => item.ref.agentId === agentId && item.ref.ownerAccountId === team.coordinator.ownerAccountId); if (member) out.push({ team, role: member.role }); }
  }
  return out;
}

/** Whole seconds budget: the coordinator must outlive the children it waits on. */
export function runtimeWarning(coordinator: AgentRecord | undefined, members: readonly TeamMember[], agents: readonly AgentRecord[], ownerId: string): string {
  if (!coordinator) return "";
  const limit = coordinator.limits.maxTaskRuntimeSeconds;
  if (limit === null) return "";
  const sum = members.reduce((total, member) => {
    const agent = member.ref.ownerAccountId === ownerId ? agents.find(item => item.agentId === member.ref.agentId) : undefined;
    return total + (agent?.limits.maxTaskRuntimeSeconds ?? 0);
  }, 0);
  if (sum > 0 && limit < sum) return `协调者单任务上限 ${limit} 秒低于成员上限之和 ${sum} 秒，多级调用可能先于子任务超时`;
  if (limit < 600) return `协调者单任务上限 ${limit} 秒低于 600 秒，多级调用可能先于子任务超时`;
  return "";
}

export function validateTeamDraft(draft: TeamDraft, agents: readonly AgentRecord[], ownerId: string): string | null {
  const name = draft.name.trim();
  if (name.length < 1 || name.length > 120) return "请填写团队名称（最多 120 个字符）。";
  if (draft.description.length > 2000) return "说明最多 2000 个字符。";
  if (draft.instructionsAddendum.length > 8000) return "附加说明最多 8000 个字符。";
  if (!draft.coordinator) return "请选择协调者。";
  const coordinator = draft.coordinator;
  const agent = coordinator.ownerAccountId === ownerId ? agents.find(item => item.agentId === coordinator.agentId) : undefined;
  if (!agent || agent.kind !== "local" || !agent.enabled) return "协调者必须是本帐号已启用的本地 Agent。";
  if (draft.members.length < 1 || draft.members.length > teamLimits.maxMembers) return "团队需要 1 到 12 个角色成员。";
  const refs = new Set<string>(), roles = new Set<string>();
  for (const member of draft.members) {
    const key = refKey(member.ref), role = member.role.trim();
    if (key === refKey(coordinator)) return "协调者不能同时是成员。";
    if (refs.has(key)) return "同一个 Agent 不能重复加入团队。";
    refs.add(key);
    if (role.length < 1 || role.length > 60) return "每个成员都需要角色名（最多 60 个字符）。";
    if (roles.has(role.toLowerCase())) return "角色名不能重复：" + role + "。";
    roles.add(role.toLowerCase());
    for (const text of [member.brief, member.whenToCall, member.expectedOutputs]) if (text.length > 1000) return "角色“" + role + "”的职责、调用时机或期望产出超过 1000 个字符。";
    if (member.suggestedWaitSeconds !== null && (!Number.isSafeInteger(member.suggestedWaitSeconds) || member.suggestedWaitSeconds < 1 || member.suggestedWaitSeconds > 600)) return "角色“" + role + "”的建议等待须为 1–600 秒。";
    if (member.ref.ownerAccountId === ownerId) {
      const found = agents.find(item => item.agentId === member.ref.agentId);
      if (!found || found.kind === "qca") return "角色“" + role + "”的 Agent 不存在或不能作为成员。";
    }
  }
  const { maxChildrenPerTask, maxDepth } = draft.policy;
  if (maxChildrenPerTask !== null && (!Number.isSafeInteger(maxChildrenPerTask) || maxChildrenPerTask < 1 || maxChildrenPerTask > teamLimits.maxChildrenPerTask)) return "每任务子调用数须为 1–3 或使用默认。";
  if (maxDepth !== null && (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > teamLimits.maxDepth)) return "调用深度须为 1–2 或使用默认。";
  return null;
}

const saveMessages: Record<string, string> = {
  revision_conflict: "团队已被其他人修改，请重新读取最新版本后再保存（当前草稿不会被覆盖）。",
  team_coordinator_invalid: "协调者必须是本帐号已启用的本地 Agent。",
  team_member_invalid: "有成员 Agent 不存在或不能作为成员（QCA 不可用）。",
};
export function teamBody(draft: TeamDraft): Record<string, unknown> {
  return {
    name: draft.name.trim(), description: draft.description, enabled: draft.enabled, coordinator: { ...draft.coordinator! },
    members: draft.members.map(member => ({ ref: { ...member.ref }, role: member.role.trim(), brief: member.brief, whenToCall: member.whenToCall, expectedOutputs: member.expectedOutputs, suggestedWaitSeconds: member.suggestedWaitSeconds })),
    policy: { ...draft.policy }, instructionsAddendum: draft.instructionsAddendum,
  };
}
export async function saveTeam(request: TeamRequest, original: TeamRecord | null, draft: TeamDraft, agents: readonly AgentRecord[], ownerId: string): Promise<TeamRecord> {
  const error = validateTeamDraft(draft, agents, ownerId);
  if (error) throw new ApiError(0, "invalid_request", error);
  try {
    const body = teamBody(draft);
    const payload = original === null ? await request("/teams", { method: "POST", body })
      : await request("/teams/" + encodeURIComponent(original.teamId), { method: "PATCH", body: { expectedRevision: original.revision, ...body } });
    return parseTeam(payload);
  } catch (cause) {
    const known = apiErrorOf(cause);
    if (known && saveMessages[known.code]) throw new ApiError(known.status, known.code, saveMessages[known.code]!, known.details);
    throw cause;
  }
}
export async function deleteTeam(request: TeamRequest, team: TeamRecord): Promise<void> { await request("/teams/" + encodeURIComponent(team.teamId), { method: "DELETE", body: { expectedRevision: team.revision } }); }

export interface TeamPreview { coordinator: string; members: Record<string, string> }
export async function loadPreview(request: TeamRequest, teamId: string): Promise<TeamPreview> {
  const payload = await request("/teams/" + encodeURIComponent(teamId) + "/preview");
  if (!object(payload) || typeof payload.coordinator !== "string" || !object(payload.members)) throw invalid();
  const members: Record<string, string> = {};
  for (const [key, value] of Object.entries(payload.members)) { if (typeof value !== "string") throw invalid(); members[key] = value; }
  return { coordinator: payload.coordinator, members };
}

/** Skill names currently selected on an own Agent, for the member table summary. */
export async function loadSkillNames(request: TeamRequest, agentId: string): Promise<string[]> {
  return parseCatalog(await request("/agents/" + encodeURIComponent(agentId) + "/skills")).selected.map(skill => skill.name);
}

/**
 * Apply a picker draft to ONE Agent through the same endpoint the Agent editor uses. Installed packages are read first so a
 * same-name/different-digest replacement is confirmed explicitly, never silently overwritten.
 */
export async function applySkillsToAgent(request: TeamRequest, agent: { agentId: string; revision: number }, draft: SkillSelectionDraft, confirmReplace: (names: string[]) => Promise<boolean>): Promise<AgentSkillApplyResult> {
  const issue = selectionIssues(draft)[0];
  if (issue) throw new ApiError(0, "invalid_request", issue);
  const base = "/agents/" + encodeURIComponent(agent.agentId), value = selectionValue(draft);
  let replaceNames: string[] = [];
  if (value.sources.length) {
    const installed = parseCatalog(await request(base + "/skills")).skills;
    replaceNames = [...new Set(draft.sources.filter(source => installed.some(skill => skill.name === source.name && skill.digest !== source.digest)).map(source => source.name))];
    if (replaceNames.length && !await confirmReplace([...replaceNames])) throw new ApiError(0, "cancelled", "未确认替换已安装技能，已取消。");
  }
  const result = parseApply(await request(base + "/skills/apply", { method: "POST", body: { expectedRevision: agent.revision, sources: value.sources, retained: value.retained, ...(replaceNames.length ? { replaceNames } : {}) } }));
  if (result.agentId !== agent.agentId || result.revision <= agent.revision) throw new ApiError(502, "invalid_response", "技能应用结果格式异常，请重新读取。");
  return result;
}

export interface GrantGap { groupId: string; groupName: string; member: string; memberKey: string }
export interface GrantFacts {
  groups: Array<{ groupId: string; name: string }>;
  grants: Array<{ ownerAccountId: string; agentId: string; visible: boolean; ownedByCaller: boolean; groupIds: string[] }>;
}
/** Strict read of GET /api/auth/v1/agent-grants; anything off-shape is rejected rather than half-trusted. */
export function parseGrantFacts(value: unknown): GrantFacts {
  const bad = () => new ApiError(502, "invalid_response", "授权检查结果格式异常，请重试。");
  if (!object(value) || !Array.isArray(value.groups) || !Array.isArray(value.grants)) throw bad();
  const groups = value.groups.map(item => { if (!object(item) || typeof item.groupId !== "string" || typeof item.name !== "string") throw bad(); return { groupId: item.groupId, name: item.name }; });
  const grants = value.grants.map(item => {
    if (!object(item) || typeof item.ownerAccountId !== "string" || typeof item.agentId !== "string" || typeof item.visible !== "boolean" || typeof item.ownedByCaller !== "boolean"
      || !Array.isArray(item.groupIds) || item.groupIds.some(id => typeof id !== "string")) throw bad();
    return { ownerAccountId: item.ownerAccountId, agentId: item.agentId, visible: item.visible, ownedByCaller: item.ownedByCaller, groupIds: item.groupIds as string[] };
  });
  return { groups, grants };
}
export function grantsPath(refs: readonly TeamRef[]): string {
  // Slash escaped, comma kept raw: the server splits on commas first.
  return "/api/auth/v1/agent-grants?agents=" + refs.map(ref => encodeURIComponent(ref.ownerAccountId + "/" + ref.agentId)).join(",");
}
/**
 * The caller's groups that may use the coordinator must also reach every member they do not own. Only the caller's own groups are
 * considered: for a foreign Agent the server reports nothing about other groups, so a wider scope would invent gaps.
 * Members the caller cannot use at all are reported separately (no group can be judged for them).
 */
export function grantGaps(team: Pick<TeamDraft, "coordinator" | "members">, facts: GrantFacts, names: (ref: TeamRef) => string): { gaps: GrantGap[]; unusable: string[] } {
  if (!team.coordinator) return { gaps: [], unusable: [] };
  const find = (ref: TeamRef) => facts.grants.find(item => item.ownerAccountId === ref.ownerAccountId && item.agentId === ref.agentId);
  const coordinator = find(team.coordinator), gaps: GrantGap[] = [], unusable: string[] = [];
  const members = team.members.map(member => ({ ref: member.ref, fact: find(member.ref) }));
  for (const { ref, fact } of members) if (!fact?.visible) unusable.push(names(ref));
  for (const group of facts.groups) {
    if (!coordinator?.groupIds.includes(group.groupId)) continue;
    for (const { ref, fact } of members) {
      if (!fact?.visible || fact.ownedByCaller || fact.groupIds.includes(group.groupId)) continue;
      gaps.push({ groupId: group.groupId, groupName: group.name, member: names(ref), memberKey: refKey(ref) });
    }
  }
  return { gaps, unusable };
}

const trialKey = (ownerId: string) => "voxloom.console.team-trials." + ownerId;
export interface TrialRecord { taskId: string; at: number }
// Typed structurally: the server tsconfig has no DOM lib, and only these two members are used.
type KeyValueStore = { getItem(key: string): string | null; setItem(key: string, value: string): void };
// `window` is the bundle's free identifier (the test harness passes its own as a parameter, the browser has the global); declared
// here because tests import this module under the server tsconfig, which has no DOM lib.
declare const window: { localStorage?: KeyValueStore } | undefined;
function storage(): KeyValueStore | null { try { return typeof window !== "undefined" && window.localStorage ? window.localStorage : null; } catch { return null; } }
export function readTrials(ownerId: string): Record<string, TrialRecord> {
  try {
    const raw = storage()?.getItem(trialKey(ownerId)); if (!raw) return {};
    const parsed: unknown = JSON.parse(raw), out: Record<string, TrialRecord> = {};
    if (object(parsed)) for (const [id, value] of Object.entries(parsed)) if (object(value) && typeof value.taskId === "string" && typeof value.at === "number") out[id] = { taskId: value.taskId, at: value.at };
    return out;
  } catch { return {}; }
}
export function rememberTrial(ownerId: string, teamId: string, record: TrialRecord): void {
  try { const all = readTrials(ownerId); all[teamId] = record; storage()?.setItem(trialKey(ownerId), JSON.stringify(all)); } catch { /* A per-viewer convenience; never blocks the trial. */ }
}
