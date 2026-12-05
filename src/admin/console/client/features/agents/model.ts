import { ApiError } from "../../core/errors.ts";
import { featureOn } from "../../core/features.ts";
import type { ApiOptions } from "../../core/api.ts";
import { providerLabel } from "../../ui/provider-label.ts";
import { parseCatalog, sameRefs } from "../extensions/model.ts";
import { parseApply, selectionIssues, selectionValue, type SkillSelectionDraft } from "../extensions/picker-model.ts";

export const effortValues = ["auto", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type Effort = typeof effortValues[number];
export const limitKeys = ["maxConcurrentTasks", "maxChildAgentsPerTask", "maxTaskRuntimeSeconds", "maxChildRuntimeSeconds", "maxToolCallsPerTask"] as const;
export type AgentLimits = Record<typeof limitKeys[number], number | null>;
export interface AgentServiceProfile {
  portrait: "engineering" | "project" | "research" | "panda" | "fox" | "cat" | "robot";
  specialty: string; tagline: string; intro: string; example: string;
  /** Collaboration card fields; absent when never filled in (the server stores them only when present). */
  strengths?: string[]; whenToCall?: string; notFor?: string; examples?: string[]; cardFacts?: "full" | "profile";
}
export const serviceProfileLimits = { specialty: 60, tagline: 100, intro: 600, example: 250 } as const;
export const serviceProfileCardLimits = { strengths: 8, strengthChars: 40, whenToCall: 300, notFor: 300, examples: 3, exampleChars: 250 } as const;
/** One entry per line or separated by commas (full- or half-width) or 、; blanks dropped. */
export function parseListText(text: string): string[] { return text.split(/[\n,，、]/u).map(item => item.trim()).filter(item => item !== ""); }
export const serviceProfileCardKeys = ["strengths", "whenToCall", "notFor", "examples", "cardFacts"] as const;
export function emptyServiceProfile(): AgentServiceProfile {
  return { portrait: "engineering", specialty: "", tagline: "", intro: "", example: "" };
}
export interface WorkspaceDirectory { kind: "home" | "path"; path: string; access: "read_write" | "read_only"; isDefault: boolean }
export interface WorkspaceStatus {
  sandbox: "active" | "available" | "unavailable" | "off"; writeAllowed: boolean; override: boolean; shellSecretsSealed: boolean; reason: string;
  directories: Array<{ id: string; kind: "home" | "path"; label: string; path: string; configuredAccess: "read_write" | "read_only"; effectiveAccess: "read_write" | "read_only"; isDefault: boolean; exists: boolean }>;
}
export const sandboxLabel = (state: string) => ({ active: "已启用", available: "可用未启用", unavailable: "不可用", off: "未启用" } as Record<string, string>)[state] ?? "未知";
export function defaultWorkspaceDirectories(): WorkspaceDirectory[] { return [{ kind: "home", path: "", access: "read_write", isDefault: true }]; }
/** Same rules as the server: absolute, no `..`, no control characters. */
export function validWorkspacePath(path: string): boolean {
  return path.length > 0 && path.length <= 1024 && path.startsWith("/") && !/[\u0000-\u001f\u007f\\]/u.test(path) && !path.split("/").includes("..");
}
export function validateWorkspaceDirectories(list: unknown): string | null {
  if (!Array.isArray(list) || list.length < 1 || list.length > 16) return "工作目录最多 16 个，且至少保留默认工作目录。";
  const seen = new Set<string>(); let defaults = 0, homes = 0;
  for (const entry of list) {
    if (!object(entry) || (entry.kind !== "home" && entry.kind !== "path") || typeof entry.path !== "string" || (entry.access !== "read_write" && entry.access !== "read_only") || typeof entry.isDefault !== "boolean") return "工作目录格式无效。";
    if (entry.isDefault) defaults++;
    if (entry.kind === "home") { homes++; continue; }
    if (!validWorkspacePath(entry.path)) return "工作目录必须是不含 .. 的绝对路径。";
    const key = entry.path.replace(/\/+$/u, "");
    if (seen.has(key)) return "工作目录路径重复。";
    seen.add(key);
  }
  if (homes > 1) return "默认工作目录只能有一个。";
  if (defaults !== 1) return "必须且只能有一个默认工作目录。";
  return null;
}
export interface KnowledgeConfirmation {
  /** A complete visible DTO was refreshed after the current draft addition was made. */
  confirmed: boolean;
  /** Every added ref must occur here; failed-source history is excluded. */
  freshRefs: string[];
}
export interface AgentDraft {
  /** Optional for pre-profile fixtures/drafts; parsed records always normalize it. */
  serviceProfile?: AgentServiceProfile;

  continuousTask?: { enabled: boolean };
  displayName: string; instructions: string; modelId: string; thinkingEffort: Effort | null;
  backupModelId?: string | null;
  limits: AgentLimits; knowloomKbs: string[]; mcpServers: string[]; discloseKnowledgeSources: boolean; discloseCodePaths: boolean;
  dreamTime: string | null; kind: "local" | "qca" | "a2a"; qcaAgentId: string; qcaEnvironmentId: string;
  a2aCardUrl: string; a2aAuth: "none" | "bearer"; a2aSkills: string[];
  /** Inbound A2A: only a local Agent may be published behind the A2A server. */
  a2aPublished: boolean;
  pzoneAccess: "off" | "registered" | "public"; skills: Array<{ name: string; digest: string }>;
  workspaceDirectories: WorkspaceDirectory[];
  /** R13: a read-only (Q&A) Agent: no tasks, no writes, no plugin actions; every working directory must be read_only. */
  readOnly: boolean;
  /** Editor-only provenance. Never part of an Agent create/PATCH payload. */
  pendingSkills?: SkillSelectionDraft | undefined;
  /** Editor-only visible-catalog proof for save-and-leave as well as the save button. */
  knowledgeConfirmation?: KnowledgeConfirmation | undefined;
}
export interface AgentRecord extends AgentDraft { agentId: string; enabled: boolean; revision: number; serviceProfile: AgentServiceProfile; a2aTokenConfigured: boolean; workspaceStatus?: WorkspaceStatus }
export function validA2aCardUrl(raw: string): boolean {
  try { const url = new URL(raw.trim()); return url.protocol === "https:" || (url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost")); } catch { return false; }
}
export interface QcaCatalog {
  kind: "qca"; status: "ready" | "unused" | "failed"; endpointConfigured: boolean; tokenConfigured: boolean;
  agents: Array<{ id: string; name: string; version: number }>; environments: Array<{ id: string; name: string }>; issues: string[];
}
export interface ModelChoices {
  options: Array<{ id: string; label: string }>; efforts: Record<string, Effort[]>;
  qca?: QcaCatalog | null; qcaMessage?: string; modelMessage?: string;
}
export function qcaReady(catalog: ModelChoices): boolean {
  return catalog.qca?.status === "ready" && catalog.qca.agents.length > 0 && catalog.qca.environments.length > 0;
}
export type AgentRequest = (path: string, options?: ApiOptions) => Promise<unknown>;

export function validateKnowledgeSelection(draft: AgentDraft, original: AgentDraft | null, requireConfirmation = false): string | null {
  const saved = original?.knowloomKbs ?? [], added = draft.knowloomKbs.filter(ref => !saved.includes(ref));
  if (!added.length) return null;
  const proof = draft.knowledgeConfirmation;
  if (!proof && !requireConfirmation) return null;
  const unconfirmed = "知识库目录为历史快照（stale），新增绑定的当前可用性与授权未确认；请成功刷新知识库后再保存。取消绑定和修改其他字段仍可保存。";
  if (!proof || proof.confirmed !== true || !Array.isArray(proof.freshRefs)) return unconfirmed;
  return added.every(ref => proof.freshRefs.includes(ref)) ? null : unconfirmed;
}
// Also used by controller validation, including save-and-leave. Only persisted
// remote IDs are grandfathered; a vanished unsaved choice is not an archive.
export function validateAgentSelection(draft: AgentDraft, catalog: ModelChoices, original: AgentDraft | null, requireKnowledgeConfirmation = false): string | null {
  const knowledgeError = validateKnowledgeSelection(draft, original, requireKnowledgeConfirmation);
  if (knowledgeError) return knowledgeError;
  if (draft.backupModelId != null) {
    if (draft.kind !== "local" || draft.backupModelId === draft.modelId) return "备用模型必须是与主模型不同的本地模型。";
    if (!catalog.options.some(model => model.id === draft.backupModelId)) return "备用模型已不可用，请重新选择或关闭备用模型。";
  }
  if (draft.kind === "a2a") {
    if (original?.kind !== "a2a" && draft.modelId !== "a2a:remote") return "转换为外部 A2A Agent 必须明确使用远端模型 a2a:remote。";
    return draft.pzoneAccess !== "off" ? "外部 A2A Agent 不能接待会话，请明确将 PZone 可见范围设为不开放。" : null;
  }
  if (draft.kind !== "qca") return null;
  if (original?.kind !== "qca" && draft.modelId !== "qca:remote") return "转换为 QCA 必须明确使用远端模型 qca:remote。";
  for (const key of ["qcaAgentId", "qcaEnvironmentId"] as const) {
    if (original?.kind === "qca" && draft[key] && original[key] === draft[key]) continue;
    const values = key === "qcaAgentId" ? catalog.qca?.agents : catalog.qca?.environments;
    if (!qcaReady(catalog) || !values?.some(item => item.id === draft[key])) return "请选择就绪 QCA 目录中的远端 Agent 与环境；已有归档绑定可原样保留。";
  }
  if (draft.pzoneAccess !== "off") return "QCA 不能接待会话，请明确将 PZone 可见范围设为不开放。";
  return null;
}

export function emptyAgentDraft(): AgentDraft {
  return { continuousTask: { enabled: false }, serviceProfile: emptyServiceProfile(), displayName: "", instructions: "", modelId: "", backupModelId: null, thinkingEffort: null,
    limits: { maxConcurrentTasks: null, maxChildAgentsPerTask: null, maxTaskRuntimeSeconds: null, maxChildRuntimeSeconds: null, maxToolCallsPerTask: null },
    knowloomKbs: [], mcpServers: [], discloseKnowledgeSources: false, discloseCodePaths: false, dreamTime: null,
    kind: "local", qcaAgentId: "", qcaEnvironmentId: "", a2aCardUrl: "", a2aAuth: "none", a2aSkills: [], a2aPublished: false, pzoneAccess: "off", skills: [], workspaceDirectories: defaultWorkspaceDirectories(), readOnly: false };
}

/** Preset 「知识库问答」: the instruction template (kept equal to the server's KB_QA_INSTRUCTIONS). */
export const KB_QA_INSTRUCTIONS = "只根据已绑定的知识库回答；知识库里没有的内容请直接说明没有，不要猜测，也不要使用外部信息。";
export type AgentPreset = "general" | "kb";
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function invalidResponse(): ApiError { return new ApiError(502, "invalid_response", "Agent 数据格式异常，请重新加载。"); }
const bounded = (value: unknown, min: number, max: number): value is string => typeof value === "string" && value.trim().length >= min && value.trim().length <= max;

const plainProfileText = (text: string, paragraphs: boolean): boolean =>
  !(paragraphs ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u : /[\u0000-\u001f\u007f-\u009f]/u).test(text)
  && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text)
  && !/<(?:\/?[a-z]|!|\?)[^>]*>/iu.test(text);
const profileList = (value: unknown, items: number, chars: number): boolean => Array.isArray(value) && value.length <= items
  && value.every(item => typeof item === "string" && item.trim().length >= 1 && item.length <= chars && plainProfileText(item, false));
export function validServiceProfile(value: unknown): value is AgentServiceProfile {
  const known = ["portrait", ...Object.keys(serviceProfileLimits), ...serviceProfileCardKeys];
  if (!object(value) || typeof value.portrait !== "string" || !["engineering", "project", "research", "panda", "fox", "cat", "robot"].includes(value.portrait)
    || Object.keys(value).some(key => !known.includes(key)) || Object.keys(serviceProfileLimits).some(key => !Object.hasOwn(value, key))) return false;
  const present = (key: string) => Object.hasOwn(value, key);
  if ((present("strengths") && !profileList(value.strengths, serviceProfileCardLimits.strengths, serviceProfileCardLimits.strengthChars))
    || (present("examples") && !profileList(value.examples, serviceProfileCardLimits.examples, serviceProfileCardLimits.exampleChars))
    || (present("whenToCall") && !(typeof value.whenToCall === "string" && value.whenToCall.length <= serviceProfileCardLimits.whenToCall && plainProfileText(value.whenToCall, true)))
    || (present("notFor") && !(typeof value.notFor === "string" && value.notFor.length <= serviceProfileCardLimits.notFor && plainProfileText(value.notFor, true)))
    || (present("cardFacts") && value.cardFacts !== "full" && value.cardFacts !== "profile")) return false;
  return Object.entries(serviceProfileLimits).every(([key, max]) => {
    const text = value[key];
    return typeof text === "string" && text.length <= max && plainProfileText(text, key === "intro");
  });
}

export function validateAgentSkills(value: AgentDraft, isNew: boolean): string | null {
  if (!value.pendingSkills) return null;
  if (isNew) return "请先创建 Agent，再选择技能。";
  if (value.kind !== "local") return "仍有本地技能草稿；请切回本地保存或取消选择后，再转换为 QCA。";
  return selectionIssues(value.pendingSkills)[0] ?? (!sameRefs(value.skills, selectionValue(value.pendingSkills).skills) ? "技能预览与选择草稿不一致，请重新检查。" : null);
}
export function validateAgentDraft(value: AgentDraft, isNew: boolean): string | null {
  if (value.continuousTask !== undefined && (!object(value.continuousTask) || Object.keys(value.continuousTask).length !== 1 || typeof value.continuousTask.enabled !== "boolean")) return "持续任务选项无效。";
  if (value.continuousTask?.enabled && value.kind !== "local") return "持续任务能力仅支持本地 Agent。";
  if (value.serviceProfile !== undefined && !validServiceProfile(value.serviceProfile)) return "服务介绍格式无效：请选择预设头像，使用限长纯文本，不含 HTML 或控制字符。";
  const skillError = validateAgentSkills(value, isNew);
  if (skillError) return skillError;
  if (!bounded(value.displayName, 1, 120)) return "请填写名称（最多 120 个字符）。";
  if (!bounded(value.modelId, 1, 200)) return "请选择模型。";
  if (value.backupModelId != null && (!bounded(value.backupModelId, 1, 200) || value.backupModelId === value.modelId || value.kind !== "local")) return "备用模型必须是与主模型不同的本地模型。";
  if (!bounded(value.instructions, isNew ? 0 : 1, 64_000)) return "请检查指令内容（最多 64000 个字符）。";
  if (!["local", "qca", "a2a"].includes(value.kind) || !["off", "registered", "public"].includes(value.pzoneAccess)) return "Agent 类型或可见范围无效。";
  if (value.thinkingEffort !== null && !effortValues.includes(value.thinkingEffort)) return "思考强度无效。";
  if (!object(value.limits) || limitKeys.some(key => value.limits[key] !== null && (!Number.isSafeInteger(value.limits[key]) || value.limits[key]! <= 0))) return "限制必须为空或正整数。";
  if (!Array.isArray(value.knowloomKbs) || value.knowloomKbs.length > 16 || value.knowloomKbs.some(id => !bounded(id, 1, 512)) || new Set(value.knowloomKbs).size !== value.knowloomKbs.length) return "知识库标识无效或重复（最多 16 个）。";
  if (value.mcpServers !== undefined && (!Array.isArray(value.mcpServers) || value.mcpServers.length > 32 || value.mcpServers.some(id => !bounded(id, 1, 64)) || new Set(value.mcpServers).size !== value.mcpServers.length)) return "MCP 服务标识无效或重复。";
  if (typeof value.discloseKnowledgeSources !== "boolean" || typeof value.discloseCodePaths !== "boolean") return "披露选项无效。";
  if (value.dreamTime !== null && (typeof value.dreamTime !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value.dreamTime))) return "自省时间必须为 HH:mm。";
  if (!Array.isArray(value.skills) || value.skills.length > 64 || value.skills.some(skill => !object(skill) || typeof skill.name !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name) || skill.name.length > 128 || typeof skill.digest !== "string" || !/^[a-f0-9]{64}$/.test(skill.digest))) return "技能绑定格式无效。";
  if (isNew && value.skills.length > 0) return "请先创建 Agent，再安装或选择技能。";
  if (value.readOnly !== undefined && typeof value.readOnly !== "boolean") return "只读选项无效。";
  if (value.workspaceDirectories !== undefined) { const workspaceError = validateWorkspaceDirectories(value.workspaceDirectories); if (workspaceError) return workspaceError; }
  value = { ...value, a2aCardUrl: value.a2aCardUrl ?? "", a2aAuth: value.a2aAuth ?? "none", a2aSkills: value.a2aSkills ?? [] };
  if (!["none", "bearer"].includes(value.a2aAuth) || !Array.isArray(value.a2aSkills) || value.a2aSkills.length > 64 || value.a2aSkills.some(id => !bounded(id, 1, 200))) return "A2A 认证方式或技能标识无效。";
  if (value.a2aPublished === true && value.kind !== "local") return "只有本地 Agent 可以对外发布（A2A）。";
  if (value.a2aPublished !== undefined && typeof value.a2aPublished !== "boolean") return "对外发布选项无效。";
  if (value.kind === "a2a") {
    if (!validA2aCardUrl(value.a2aCardUrl) || value.a2aCardUrl.trim().length > 2048) return "请填写有效的 Agent Card 地址（https，或本机回环 http）。";
    if (value.qcaAgentId !== "" || value.qcaEnvironmentId !== "") return "外部 A2A Agent 不能带 QCA 标识。";
    if (value.thinkingEffort !== null || value.skills.length > 0) return "外部 A2A Agent 不支持本地思考强度或技能绑定。";
    if (isNew && value.modelId !== "a2a:remote") return "新建外部 A2A Agent 使用远端模型 a2a:remote。";
    return null;
  }
  if (value.a2aCardUrl !== "" || value.a2aSkills.length > 0 || value.a2aAuth !== "none") return "本地与 QCA Agent 不能带 A2A 设置。";
  if (value.kind === "qca") {
    if (!/^agent_[A-Za-z0-9_-]{1,120}$/.test(value.qcaAgentId) || !/^env_[A-Za-z0-9_-]{1,120}$/.test(value.qcaEnvironmentId)) return "请填写远端 Agent 与环境标识。";
    if (value.thinkingEffort !== null || value.skills.length > 0) return "远端 Agent 不支持本地思考强度或技能绑定。";
    if (isNew && value.modelId !== "qca:remote") return "新建 QCA Agent 使用远端模型 qca:remote。";
  } else if (value.qcaAgentId !== "" || value.qcaEnvironmentId !== "") return "本地 Agent 不能带远端标识。";
  return null;
}

export function parseWorkspaceStatus(value: unknown): WorkspaceStatus | null {
  if (!object(value) || typeof value.reason !== "string" || typeof value.sandbox !== "string" || typeof value.writeAllowed !== "boolean" || !Array.isArray(value.directories)) return null;
  const directories = value.directories.filter(object).map(item => ({
    id: String(item.id ?? ""), kind: item.kind === "home" ? "home" as const : "path" as const, label: String(item.label ?? ""), path: String(item.path ?? ""),
    configuredAccess: item.configuredAccess === "read_only" ? "read_only" as const : "read_write" as const,
    effectiveAccess: item.effectiveAccess === "read_write" ? "read_write" as const : "read_only" as const,
    isDefault: item.isDefault === true, exists: item.exists === true,
  }));
  return { sandbox: value.sandbox as WorkspaceStatus["sandbox"], writeAllowed: value.writeAllowed, override: value.override === true, shellSecretsSealed: value.shellSecretsSealed === true, reason: value.reason, directories };
}
export function parseAgent(payload: unknown): AgentRecord {
  if (!object(payload) || !bounded(payload.agentId, 1, 200) || !Number.isSafeInteger(payload.revision) || (payload.revision as number) < 1 || typeof payload.enabled !== "boolean") throw invalidResponse();
  const draft = emptyAgentDraft();
  for (const key of Object.keys(draft) as Array<keyof AgentDraft>) {
    if (key === "serviceProfile" && !Object.hasOwn(payload, key)) continue;
    if (!Object.hasOwn(payload, key)) throw invalidResponse();
    (draft as unknown as Record<string, unknown>)[key] = structuredClone(payload[key]);
  }
  if (!validServiceProfile(draft.serviceProfile) || validateAgentDraft(draft, false)) throw invalidResponse();
  return { ...draft, serviceProfile: draft.serviceProfile!, agentId: payload.agentId, revision: payload.revision as number, enabled: payload.enabled, a2aTokenConfigured: payload.a2aTokenConfigured === true, ...(parseWorkspaceStatus(payload.workspaceStatus) ? { workspaceStatus: parseWorkspaceStatus(payload.workspaceStatus)! } : {}) };
}
export function agentDraft(agent: AgentRecord | AgentDraft): AgentDraft {
  // A persisted-field allowlist also excludes editor state from untyped callers.
  const draft = emptyAgentDraft();
  for (const key of Object.keys(draft) as Array<keyof AgentDraft>) {
    if (agent[key] === undefined && (key.startsWith("a2a") || key === "backupModelId")) continue;
    (draft as unknown as Record<string, unknown>)[key] = structuredClone(key === "continuousTask" && agent[key] === undefined ? { enabled: false } : key === "serviceProfile" && agent[key] === undefined ? emptyServiceProfile() : key === "mcpServers" && agent[key] === undefined ? [] : key === "workspaceDirectories" && agent[key] === undefined ? defaultWorkspaceDirectories() : agent[key]);
  }
  return draft;
}
export async function loadAgents(request: AgentRequest): Promise<AgentRecord[]> {
  const payload = await request("/agents");
  if (!Array.isArray(payload)) throw invalidResponse();
  const agents = payload.map(parseAgent);
  if (new Set(agents.map(agent => agent.agentId)).size !== agents.length) throw invalidResponse();
  return agents;
}
export interface AgentSaveOptions {
  guard?(): void;
  /** Personal editors must prove every added KB ref against a fresh visible catalog. */
  requireKnowledgeConfirmation?: boolean;
  confirmReplacement?(names: string[]): Promise<boolean>;
  /** Asked when the server demands acknowledgement for newly added MCP services; resolve true to retry with `acknowledged`. */
  confirmMcp?(serverIds: string[]): Promise<boolean>;
}
/** Runs a save; when the server demands acknowledgement for newly added MCP services, asks once and retries with `acknowledged`. */
async function withMcpAck(run: (acknowledged?: string[]) => Promise<unknown>, options: AgentSaveOptions): Promise<unknown> {
  try { return await run(); }
  catch (error) {
    const added = error instanceof ApiError && error.status === 409 && error.code === "confirmation_required" && Array.isArray(error.extra?.changes)
      ? (error.extra.changes as unknown[]).filter((c): c is string => typeof c === "string" && c.startsWith("mcpServers+:")) : [];
    if (!added.length) throw error;
    options.guard?.();
    if (!(await options.confirmMcp?.(added.map(c => c.slice("mcpServers+:".length))))) throw new ApiError(0, "cancelled", "未确认添加 MCP 服务，草稿已保留。");
    options.guard?.();
    return run(added);
  }
}
export async function saveAgent(request: AgentRequest, original: AgentRecord | null, draft: AgentDraft, options: AgentSaveOptions = {}): Promise<AgentRecord> {
  const error = validateAgentDraft(draft, original === null) ?? validateKnowledgeSelection(draft, original, options.requireKnowledgeConfirmation === true);
  if (error) throw new ApiError(0, "invalid_request", error);
  const normalized = agentDraft(draft);
  normalized.displayName = normalized.displayName.trim(); normalized.modelId = normalized.modelId.trim(); normalized.instructions = normalized.instructions.trim();
  const body: Record<string, unknown> = original === null ? { ...normalized } : { expectedRevision: original.revision };
  if (original === null && normalized.instructions === "") delete body.instructions;
  if (original === null && normalized.mcpServers.length === 0) delete body.mcpServers;
  if (original !== null) for (const key of Object.keys(normalized) as Array<keyof AgentDraft>) {
    if (JSON.stringify(normalized[key]) !== JSON.stringify(original[key])) body[key] = normalized[key];
  }
  if (original && draft.pendingSkills) {
    const base = "/agents/" + encodeURIComponent(original.agentId), selection = selectionValue(draft.pendingSkills);
    const { expectedRevision: _revision, skills: _skills, ...agentPatch } = body;
    try {
      options.guard?.();
      let replaceNames: string[] = [];
      if (selection.sources.length) {
        // Read installed packages, not selected frozen snapshots. The server
        // still authoritatively checks revision, sources and overwrite races.
        const installed = parseCatalog(await request(base + "/skills")).skills;
        options.guard?.();
        replaceNames = [...new Set(draft.pendingSkills.sources.filter(source => installed.some(skill => skill.name === source.name && skill.digest !== source.digest)).map(source => source.name))];
        if (replaceNames.length) {
          const confirmed = await options.confirmReplacement?.([...replaceNames]);
          options.guard?.();
          if (!confirmed) throw new ApiError(0, "cancelled", "未确认替换已安装技能，草稿已保留。");
        }
      }
      options.guard?.();
      const payload = await withMcpAck(acknowledged => request(base + "/skills/apply", { method: "POST", body: { expectedRevision: original.revision, sources: selection.sources, retained: selection.retained, agentPatch, ...(replaceNames.length ? { replaceNames } : {}), ...(acknowledged ? { acknowledged } : {}) } }), options);
      options.guard?.();
      if (!object(payload)) throw invalidResponse();
      let applied: ReturnType<typeof parseApply>;
      try { applied = parseApply(payload); } catch { throw invalidResponse(); }
      const saved = parseAgent(payload.agent);
      if (saved.agentId !== original.agentId || applied.agentId !== saved.agentId || applied.revision !== saved.revision || saved.revision <= original.revision || !sameRefs(applied.skills, saved.skills)) throw invalidResponse();
      // skills/apply returns the stored definition; the workspace status is a separate read.
      const status = parseWorkspaceStatus(await request(base + "/workspace-status").catch(() => null));
      return status === null ? saved : { ...saved, workspaceStatus: status };
    } catch (error) {
      if (error instanceof ApiError) {
        // Transport details contain only bounded, validated refs. Keep this
        // evidence even when a later status read is unavailable; Editor renders
        // the message as text and does not expose structured error details.
        const installed = error.details?.installedUnselected ?? [];
        const summary = installed.length ? " 已安装但未选中：" + installed.slice(0, 64).map(ref => ref.name + " · " + ref.digest.slice(0, 12)).join("；") + "。安装不代表技能选择已保存。" : "";
        throw new ApiError(error.status, error.code, "Agent 已存在；" + (error.code === "invalid_response" ? "技能应用尚未确认，请重新读取。" : "技能选择尚未应用，元数据与选择草稿已保留。") + error.message + summary, error.details);
      }
      throw new ApiError(0, "request_failed", "Agent 已存在；技能应用尚未确认，元数据与选择草稿已保留。请检查后重试。");
    }
  }
  const target = original === null ? "/agents" : "/agents/" + encodeURIComponent(original.agentId), method = original === null ? "POST" : "PATCH";
  const payload = await withMcpAck(acknowledged => request(target, { method, body: acknowledged ? { ...body, acknowledged } : body }), options);
  const saved = parseAgent(payload);
  if (original !== null && (saved.agentId !== original.agentId || saved.revision <= original.revision)) throw invalidResponse();
  return saved;
}
export async function toggleAgent(request: AgentRequest, agent: AgentRecord, enabled: boolean): Promise<AgentRecord> {
  const saved = parseAgent(await request("/agents/" + encodeURIComponent(agent.agentId) + (enabled ? "/enable" : "/disable"), { method: "POST", body: { expectedRevision: agent.revision } }));
  if (saved.agentId !== agent.agentId || saved.enabled !== enabled || saved.revision <= agent.revision) throw invalidResponse();
  return saved;
}
async function loadLocalModels(request: AgentRequest): Promise<ModelChoices> {
  const payload = await request("/models");
  if (!object(payload) || !object(payload.catalog)) throw new ApiError(502, "invalid_response", "模型目录格式异常，请重新加载。");
  const options: ModelChoices["options"] = [];
  const efforts: Record<string, Effort[]> = Object.create(null);
  for (const [id, value] of Object.entries(payload.catalog)) {
    if (!object(value)) continue;
    const providerId = typeof value.provider === "string" ? value.provider : "";
    const provider = object(payload.providers) && object(payload.providers[providerId]) ? payload.providers[providerId] : {};
    const name = typeof value.label === "string" && value.label ? value.label : id;
    const shared = value.shared === true || provider.shared === true;
    options.push({ id, label: `${providerLabel(providerId, typeof provider.label === "string" ? provider.label : undefined)} · ${name}${shared ? " · 平台共享" : ""}` });
    const profile = object(payload.reasoningProfiles) ? payload.reasoningProfiles[id] : null;
    if (object(profile) && ["openai_reasoning_effort", "moonshot_reasoning_effort", "moonshot_thinking_toggle", "anthropic_thinking", "bailian_thinking"].includes(String(profile.param_format)) && Array.isArray(profile.levels)) efforts[id] = [...new Set(profile.levels.filter((level): level is Effort => typeof level === "string" && effortValues.includes(level as Effort)))];
  }
  options.sort((a, b) => a.id.localeCompare(b.id));
  return { options, efforts };
}

function parseQcaCatalog(value: unknown): QcaCatalog {
  if (!object(value) || value.kind !== "qca" || !["ready", "unused", "failed"].includes(String(value.status))
    || typeof value.endpointConfigured !== "boolean" || typeof value.tokenConfigured !== "boolean"
    || !Array.isArray(value.agents) || !Array.isArray(value.environments) || !Array.isArray(value.issues)
    || value.issues.some(issue => typeof issue !== "string")
    || value.agents.some(agent => !object(agent) || typeof agent.id !== "string" || !/^agent_[A-Za-z0-9_-]{1,120}$/.test(agent.id) || typeof agent.name !== "string" || !Number.isSafeInteger(agent.version) || Number(agent.version) < 1)
    || value.environments.some(env => !object(env) || typeof env.id !== "string" || !/^env_[A-Za-z0-9_-]{1,120}$/.test(env.id) || typeof env.name !== "string")
    || new Set(value.agents.map(agent => agent.id)).size !== value.agents.length
    || new Set(value.environments.map(env => env.id)).size !== value.environments.length) {
    throw new ApiError(502, "invalid_response", "QCA 目录格式异常，请重新读取。");
  }
  return { kind: "qca", status: value.status as QcaCatalog["status"], endpointConfigured: value.endpointConfigured, tokenConfigured: value.tokenConfigured,
    agents: value.agents.map(({ id, name, version }) => ({ id, name, version })), environments: value.environments.map(({ id, name }) => ({ id, name })), issues: [...value.issues] };
}

// The caller scopes each update to the current account/load epoch. Neither
// provider request gates the other; partial results never contain credentials.
export async function loadModels(request: AgentRequest, onUpdate?: (value: ModelChoices) => void): Promise<ModelChoices> {
  let choices: ModelChoices = { options: [], efforts: {}, qca: null, modelMessage: "正在读取模型目录…", qcaMessage: "正在读取 QCA 平台…" };
  const publish = () => onUpdate?.(structuredClone(choices));
  await Promise.all([
    (async () => {
      try { const local = await loadLocalModels(request); choices = { ...choices, ...local, modelMessage: "" }; }
      catch (error) { choices = { ...choices, modelMessage: error instanceof ApiError ? error.message : "模型目录不可用。可手动填写模型标识，或到设置检查模型配置。" }; }
      publish();
    })(),
    (async () => {
      if (!featureOn("qca")) return;
      try { const qca = parseQcaCatalog(await request("/qca/catalog")); choices = { ...choices, qca, qcaMessage: "" }; }
      catch (error) { choices = { ...choices, qca: null, qcaMessage: error instanceof ApiError ? error.message : "QCA 目录不可用，请到设置检查集成凭据后重新读取。" }; }
      publish();
    })(),
  ]);
  return choices;
}

// --- editor / list display helpers (spec §6.1, §6.2) ---------------------------------------------------------------------
/** Logical name of a working directory: never the absolute path (spec §3 隐私). */
export function workspaceLabel(entry: Pick<WorkspaceDirectory, "kind" | "path">): string {
  if (entry.kind === "home") return "工作目录（自动创建）";
  const parts = entry.path.split("/").filter(Boolean);
  return parts.slice(-2).join("/") || "工作目录";
}
/** One sentence on whether working directories are writable, built from the structured status (the server text carries a CLI command). */
export function sandboxHint(status: Pick<WorkspaceStatus, "sandbox" | "writeAllowed" | "override">): string {
  if (status.sandbox === "active") return "沙箱已启用：工作目录按所设访问权限生效";
  if (status.override) return "已确认无沙箱写入：Agent 命令以当前系统账号权限运行";
  return "未启用沙箱：工作目录按只读生效，可在设置中开启无沙箱写入";
}
/** How many 「高级」 settings differ from their defaults (limits unset, private chat, no dream time). */
export function advancedChangedCount(draft: Pick<AgentDraft, "limits" | "pzoneAccess" | "dreamTime">): number {
  return limitKeys.filter(key => draft.limits[key] !== null).length
    + (draft.pzoneAccess !== "off" ? 1 : 0) + (draft.dreamTime !== null ? 1 : 0);
}
export const kindName = (kind: AgentDraft["kind"]): string => kind === "local" ? "本地" : kind === "a2a" ? "外部 A2A" : "QCA";
/** Field labels where `draft` differs from the saved `original`, for the conflict bar's 「查看差异」. */
export function changedFieldLabels(draft: AgentDraft, original: AgentDraft | null): string[] {
  return changedAgentFields(draft, original).map(field => field.label);
}
export interface AgentFieldChange { key: string; label: string; section: string; controlId: string }
/** Keyed differences from the saved Agent. `section` is the studio panel that owns the field;
 * `controlId` is empty for composite editors (Skill, MCP, workspaces…) that have no single input. */
export function changedAgentFields(draft: AgentDraft, original: AgentDraft | null): AgentFieldChange[] {
  if (!original) return [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const checks: Array<[key: string, label: string, section: string, controlId: string, changed: boolean]> = [
    ["displayName", "名称", "basic", "field-displayName", draft.displayName !== original.displayName],
    ["kind", "执行位置", "platform", "field-kind", draft.kind !== original.kind],
    ["modelId", "模型", "model", "field-modelId", draft.modelId !== original.modelId],
    ["thinkingEffort", "思考强度", "model", "field-thinkingEffort", draft.thinkingEffort !== original.thinkingEffort],
    ["backupModelId", "备用模型", "model", "field-backupModelId", (draft.backupModelId ?? null) !== (original.backupModelId ?? null)],
    ["instructions", "指令", "instructions", "field-instructions", draft.instructions !== original.instructions],
    ["skills", "Skill", "capabilities", "", !same(draft.skills, original.skills)],
    ["continuousTask", "持续任务", "basic", "field-continuousTask", !same(draft.continuousTask ?? { enabled: false }, original.continuousTask ?? { enabled: false })],
    ["mcpServers", "MCP", "capabilities", "", !same(draft.mcpServers ?? [], original.mcpServers ?? [])],
    ["knowloomKbs", "知识库", "capabilities", "", !same(draft.knowloomKbs, original.knowloomKbs)],
    ["workspaceDirectories", "工作目录", "workspaces", "", !same(draft.workspaceDirectories, original.workspaceDirectories)],
    ["serviceProfile", "介绍", "intro", "", !same(draft.serviceProfile, original.serviceProfile)],
    ["advanced", "高级", "limits", "", !same(draft.limits, original.limits) || draft.pzoneAccess !== original.pzoneAccess || draft.dreamTime !== original.dreamTime],
    ["a2aPublished", "对外发布", "platform", "field-a2aPublished", draft.a2aPublished !== original.a2aPublished],
    ["disclose", "披露选项", "capabilities", "field-discloseKnowledgeSources", draft.discloseKnowledgeSources !== original.discloseKnowledgeSources || draft.discloseCodePaths !== original.discloseCodePaths],
  ];
  return checks.filter(([, , , , changed]) => changed).map(([key, label, section, controlId]) => ({ key, label, section, controlId }));
}
/** Active session bindings per Agent from GET /installations (participant side). Throws on a malformed payload. */
export async function loadSessionCounts(request: AgentRequest): Promise<Map<string, number>> {
  const payload = await request("/installations");
  if (!Array.isArray(payload)) throw invalidResponse();
  const counts = new Map<string, number>();
  for (const row of payload) {
    if (!object(row) || typeof row.agentId !== "string" || row.provider === "chat" || row.state === "unbound_retained") continue;
    counts.set(row.agentId, (counts.get(row.agentId) ?? 0) + 1);
  }
  return counts;
}
