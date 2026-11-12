import { ApiError } from "../../core/errors.ts";
import type { ApiOptions } from "../../core/api.ts";
import type { AgentRecord } from "../agents/model.ts";
import { CAPABILITY_MISSING_TEXT, publicCapabilitySummary } from "../agents/capability.ts";

export { autoRoleName, publicCapabilitySummary, CAPABILITY_MISSING_TEXT } from "../agents/capability.ts";
const limitsPath = "/api/auth/v1/teams/limits", personalTasksPath = "/api/auth/v1/personal-tasks";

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
/** A NEW team starts unrestricted (the server's create default); stored teams always keep what they saved. */
export function emptyTeamDraft(): TeamDraft {
  return { name: "", description: "", enabled: true, coordinator: null, members: [], policy: { restrictCalls: false, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: true }, instructionsAddendum: "" };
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


// ------------------------------------------------------------------ server-provided limits
/** Read from GET /api/auth/v1/teams/limits; never hardcoded because the administrator can change the global settings. */
export interface TeamLimits { maxChildrenPerTask: number; maxDepth: number; maxMembers: number; ceilings: { maxChildrenPerTask: number; maxDepth: number } }
export function parseLimits(value: unknown): TeamLimits {
  if (!object(value) || !object(value.ceilings)) throw invalid();
  const pick = (source: Record<string, unknown>, key: string): number => { const n = source[key]; if (!Number.isSafeInteger(n) || (n as number) < 1) throw invalid(); return n as number; };
  return { maxChildrenPerTask: pick(value, "maxChildrenPerTask"), maxDepth: pick(value, "maxDepth"), maxMembers: pick(value, "maxMembers"),
    ceilings: { maxChildrenPerTask: pick(value.ceilings, "maxChildrenPerTask"), maxDepth: pick(value.ceilings, "maxDepth") } };
}
export async function loadLimits(request: TeamRequest): Promise<TeamLimits> { return parseLimits(await request(limitsPath)); }
/** 1..max(setting, current value): a stored value above the setting stays selectable so the draft shows what is saved. */
export function optionRange(setting: number, current: number | null): number[] {
  const top = Math.max(setting, current ?? 0);
  return Array.from({ length: top }, (_unused, index) => index + 1);
}

// ------------------------------------------------------------------ check, preview, runs
export type CheckTarget = { kind: "team" } | { kind: "member"; ref: TeamRef } | { kind: "field"; field: string; ref?: TeamRef };
export interface CheckItem { code: string; target: CheckTarget; message: string }
export interface TeamCheck { revision: number; status: "ready" | "blocked" | "disabled"; blocking: CheckItem[]; warnings: CheckItem[] }
function parseCheckItem(value: unknown): CheckItem {
  if (!object(value) || typeof value.code !== "string" || typeof value.message !== "string" || !object(value.target)) throw invalid();
  const target = value.target;
  if (target.kind === "team") return { code: value.code, message: value.message, target: { kind: "team" } };
  if (target.kind === "member") return { code: value.code, message: value.message, target: { kind: "member", ref: parseRef(target.ref) } };
  if (target.kind === "field" && typeof target.field === "string") return { code: value.code, message: value.message, target: target.ref === undefined ? { kind: "field", field: target.field } : { kind: "field", field: target.field, ref: parseRef(target.ref) } };
  throw invalid();
}
export function parseCheck(value: unknown): TeamCheck {
  if (!object(value) || !Number.isSafeInteger(value.revision) || !Array.isArray(value.blocking) || !Array.isArray(value.warnings)
    || (value.status !== "ready" && value.status !== "blocked" && value.status !== "disabled")) throw invalid();
  return { revision: value.revision as number, status: value.status, blocking: value.blocking.map(parseCheckItem), warnings: value.warnings.map(parseCheckItem) };
}
export async function loadCheck(request: TeamRequest, teamId: string): Promise<TeamCheck> { return parseCheck(await request("/api/auth/v1/teams/" + encodeURIComponent(teamId) + "/check")); }
export const checkKey = (check: TeamCheck | { revision: number }, teamId: string): string => teamId + "@" + check.revision;
export const sameItemRef = (a: TeamRef | undefined, b: TeamRef): boolean => a !== undefined && refKey(a) === refKey(b);

export interface TeamPreview { revision: number; coordinator: { ref: TeamRef; text: string }; members: Array<{ ref: TeamRef; role: string; text: string }> }
export async function loadPreview(request: TeamRequest, teamId: string, revision: number): Promise<TeamPreview> {
  const payload = await request("/api/auth/v1/teams/" + encodeURIComponent(teamId) + "/preview?revision=" + revision);
  if (!object(payload) || !Number.isSafeInteger(payload.revision) || !object(payload.coordinator) || typeof payload.coordinator.text !== "string" || !Array.isArray(payload.members)) throw invalid();
  return {
    revision: payload.revision as number, coordinator: { ref: parseRef(payload.coordinator.ref), text: payload.coordinator.text },
    members: payload.members.map(item => { if (!object(item) || typeof item.role !== "string" || typeof item.text !== "string") throw invalid(); return { ref: parseRef(item.ref), role: item.role, text: item.text }; }),
  };
}

export interface TeamRun { taskId: string; state: string; attention: string | null; createdAt: number; teamRevision: number | null }
export async function loadRuns(request: TeamRequest, teamId: string): Promise<TeamRun[]> {
  const payload = await request(personalTasksPath + "?teamId=" + encodeURIComponent(teamId) + "&limit=10");
  if (!Array.isArray(payload)) throw invalid();
  return payload.slice(0, 10).map(item => {
    if (!object(item) || !object(item.request) || typeof item.request.requestId !== "string" || typeof item.status !== "string" || !Number.isFinite(item.request.createdAt)) throw invalid();
    const team = item.request.team;
    return { taskId: item.request.requestId, state: item.status, attention: typeof item.attention === "string" ? item.attention : null, createdAt: item.request.createdAt as number,
      teamRevision: object(team) && Number.isSafeInteger(team.revision) ? team.revision as number : null };
  });
}
const stateLabels: Record<string, string> = {
  waiting_for_account: "待授权", waiting_for_approval: "待确认", waiting_for_input: "待回复", queued: "进行中", running: "进行中",
  completed: "运行已结束", failed: "已停止", cancelled: "已停止", unknown: "未知", unavailable: "未知",
};
export const runIsUnknown = (run: TeamRun): boolean => run.state === "unknown" || run.state === "unavailable";
/** "未知" for states the host cannot vouch for, so a run is never presented as finished or failed on a guess. */
export function runLabel(run: TeamRun): string {
  if (runIsUnknown(run)) return "未知";
  const attention = run.attention === "reply" ? "待回复" : run.attention === "confirm" ? "待确认" : run.attention === "account" ? "待授权" : undefined;
  return attention ?? stateLabels[run.state] ?? "未知";
}

/** Start a run of the SAVED revision; the host refuses a stale revision instead of running an older team. */
export async function runTeam(request: TeamRequest, team: TeamRecord, coordinatorRevision: number, input: string, idempotencyKey: string): Promise<string> {
  const value = await request(personalTasksPath, { method: "POST", body: {
    agent: { ownerAccountId: team.coordinator.ownerAccountId, agentId: team.coordinator.agentId, revision: coordinatorRevision },
    input, idempotencyKey, team: { teamId: team.teamId, revision: team.revision },
  } });
  const id = (value as { request?: { requestId?: unknown } } | null)?.request?.requestId;
  if (typeof id !== "string" || !id) throw new ApiError(502, "invalid_response", "任务创建结果格式异常，请到“我的任务”核对。");
  return id;
}

// ------------------------------------------------------------------ summaries
export interface MemberAgentInfo { name: string; capability: string; local: boolean }
/** What the member row says about the duty: the team-specific brief, else the inherited capability. */
export function dutySummary(member: Pick<TeamMember, "brief">, capability: string): string {
  const brief = member.brief.trim();
  if (brief) return brief;
  return "继承：" + (capability || CAPABILITY_MISSING_TEXT);
}
export const dutySource = (member: Pick<TeamMember, "brief">): "team" | "inherited" => member.brief.trim() ? "team" : "inherited";
/** The list row's purpose line: the team description, else the coordinator's capability. */
export function teamPurpose(team: Pick<TeamDraft, "description">, coordinatorProfile: Parameters<typeof publicCapabilitySummary>[0]): string {
  return team.description.trim() || publicCapabilitySummary(coordinatorProfile) || CAPABILITY_MISSING_TEXT;
}
/** Collapsed summary of the advanced fold: the rules that currently apply. */
export function rulesSummary(policy: TeamPolicy, limits: TeamLimits | null): string {
  const onOff = (value: boolean) => (value ? "开" : "关");
  const children = policy.maxChildrenPerTask ?? limits?.maxChildrenPerTask, depth = policy.maxDepth ?? limits?.maxDepth;
  const custom = policy.maxChildrenPerTask !== null || policy.maxDepth !== null;
  const calls = children === undefined || depth === undefined ? "子调用 默认 / 深度 默认" : `子调用 ${children} / 深度 ${depth}${custom ? "" : "（默认）"}`;
  return `限定调用 ${onOff(policy.restrictCalls)} · 成员互调 ${onOff(policy.allowMemberToMember)} · ${calls}`;
}

export function validateTeamDraft(draft: TeamDraft, agents: readonly AgentRecord[], ownerId: string, limits: TeamLimits | null = null): string | null {
  const name = draft.name.trim();
  if (name.length < 1 || name.length > 120) return "请填写团队名称（最多 120 个字符）。";
  if (draft.description.length > 2000) return "说明最多 2000 个字符。";
  if (draft.instructionsAddendum.length > 8000) return "协作流程最多 8000 个字符。";
  if (!draft.coordinator) return "请选择协调者。";
  const coordinator = draft.coordinator, maxMembers = limits?.maxMembers ?? 12;
  const agent = coordinator.ownerAccountId === ownerId ? agents.find(item => item.agentId === coordinator.agentId) : undefined;
  if (!agent || agent.kind !== "local" || !agent.enabled) return "协调者必须是本帐号已启用的本地 Agent。";
  if (draft.members.length < 1 || draft.members.length > maxMembers) return `团队需要 1 到 ${maxMembers} 个角色成员。`;
  const refs = new Set<string>(), roles = new Set<string>();
  for (const member of draft.members) {
    const key = refKey(member.ref), role = member.role.trim();
    if (key === refKey(coordinator)) return "协调者不能同时是成员。";
    if (refs.has(key)) return "同一个 Agent 不能重复加入团队。";
    refs.add(key);
    if (role.length < 1 || role.length > 60) return "每个成员都需要角色名（最多 60 个字符）。";
    if (roles.has(role.toLowerCase())) return "角色名不能重复：" + role + "。";
    roles.add(role.toLowerCase());
    for (const text of [member.brief, member.whenToCall, member.expectedOutputs]) if (text.length > 1000) return "角色“" + role + "”的本队职责、调用时机或期望产出超过 1000 个字符。";
    if (member.suggestedWaitSeconds !== null && (!Number.isSafeInteger(member.suggestedWaitSeconds) || member.suggestedWaitSeconds < 1 || member.suggestedWaitSeconds > 600)) return "角色“" + role + "”的建议等待须为 1–600 秒。";
    if (member.ref.ownerAccountId === ownerId) {
      const found = agents.find(item => item.agentId === member.ref.agentId);
      if (!found || found.kind === "qca") return "角色“" + role + "”的 Agent 不存在或不能作为成员。";
    }
  }
  const { maxChildrenPerTask, maxDepth } = draft.policy, ceilings = limits?.ceilings;
  if (maxChildrenPerTask !== null && (!Number.isSafeInteger(maxChildrenPerTask) || maxChildrenPerTask < 1 || (ceilings && maxChildrenPerTask > ceilings.maxChildrenPerTask))) return `每任务子调用数须在 1–${ceilings?.maxChildrenPerTask ?? "上限"} 之间，或使用默认。`;
  if (maxDepth !== null && (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || (ceilings && maxDepth > ceilings.maxDepth))) return `调用深度须在 1–${ceilings?.maxDepth ?? "上限"} 之间，或使用默认。`;
  return null;
}

// ------------------------------------------------------------------ save / delete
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
/** A change the server wants confirmed before it widens who may call whom; `key` is what `acknowledged` must carry. */
export interface ConfirmationItem { key: string; field: string; tier: string; before: unknown; after: unknown }
export class ConfirmationRequired extends Error {
  constructor(readonly items: ConfirmationItem[]) { super("confirmation_required"); this.name = "ConfirmationRequired"; }
}
export function confirmationItems(value: unknown): ConfirmationItem[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => object(item) && typeof item.key === "string" && item.tier === "confirm" ? [{ key: item.key, field: typeof item.field === "string" ? item.field : item.key, tier: "confirm", before: item.before, after: item.after }] : []);
}
const ruleText: Record<string, (item: ConfirmationItem) => string> = {
  "policy~:restrictCalls": item => item.after === false ? "取消“限定调用”：协调者将可以调用团队成员以外的 Agent。" : "开启“限定调用”。",
  "policy~:allowMemberToMember": item => item.after === true ? "开启“成员互调”：成员之间可以互相调用，不再必须经过协调者。" : "关闭“成员互调”。",
};
export const confirmationText = (item: ConfirmationItem): string => ruleText[item.key]?.(item) ?? `${item.field} 将变更，需要你确认。`;

export async function saveTeam(request: TeamRequest, original: TeamRecord | null, draft: TeamDraft, agents: readonly AgentRecord[], ownerId: string, limits: TeamLimits | null = null, acknowledged: readonly string[] = []): Promise<TeamRecord> {
  const error = validateTeamDraft(draft, agents, ownerId, limits);
  if (error) throw new ApiError(0, "invalid_request", error);
  try {
    const body = { ...teamBody(draft), ...(acknowledged.length ? { acknowledged: [...acknowledged] } : {}) };
    const payload = original === null ? await request("/teams", { method: "POST", body })
      : await request("/teams/" + encodeURIComponent(original.teamId), { method: "PATCH", body: { expectedRevision: original.revision, ...body } });
    return parseTeam(payload);
  } catch (cause) {
    const known = apiErrorOf(cause) as (ReturnType<typeof apiErrorOf> & { extra?: Record<string, unknown> }) | null;
    if (known?.code === "confirmation_required") throw new ConfirmationRequired(confirmationItems(known.extra?.items));
    if (known && saveMessages[known.code]) throw new ApiError(known.status, known.code, saveMessages[known.code]!, known.details);
    throw cause;
  }
}
export async function deleteTeam(request: TeamRequest, team: TeamRecord): Promise<void> { await request("/teams/" + encodeURIComponent(team.teamId), { method: "DELETE", body: { expectedRevision: team.revision } }); }
