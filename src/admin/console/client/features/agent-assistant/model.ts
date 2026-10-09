import type { AgentRequest } from "../agents/model.ts";

export type Tier = "direct" | "confirm";
export interface ChangeItem { key: string; field: string; tier: Tier; before: unknown; after: unknown }
export interface Proposal { patch: Record<string, unknown>; rationale: string; items: ChangeItem[]; skipped: string[] }
export interface Outcome { reply: string; proposal: Proposal | null; revision: number | null }
export type RevisionSource = "console" | "assistant" | "restore" | "self" | "cli" | "unknown";
export interface RevisionRow { revision: number; createdAt: number; changedKeys: string[]; source: RevisionSource }
export interface ChatTurn { role: "user" | "assistant"; text: string }

export const HISTORY_LIMIT = 12, TEXT_LIMIT = 8000;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const invalid = (): Error => new Error("配置助手响应格式异常，请重试。");

// ---------------------------------------------------------------- labels (the wording of the existing editor)
const limitLabels: Record<string, string> = { maxConcurrentTasks: "并发任务数", maxChildAgentsPerTask: "每任务子 Agent 数", maxTaskRuntimeSeconds: "单任务执行上限（秒）", maxChildRuntimeSeconds: "子 Agent 执行上限（秒）", maxToolCallsPerTask: "每任务工具调用次数" };
const fieldLabels: Record<string, string> = {
  displayName: "Agent 名称", serviceProfile: "服务介绍", instructions: "Agent 指令", dreamTime: "经验整理默认时间",
  modelId: "使用的模型", memoryModelId: "经验整理模型", thinkingEffort: "思考强度", limits: "权限与限制",
  skills: "技能", knowloomKbs: "知识库", capabilityPacks: "允许的能力", discloseKnowledgeSources: "展示知识来源",
  discloseCodePaths: "展示代码路径", pzoneAccess: "聊天访问范围", codingExecutionMode: "编程执行方式", a2aPublished: "对外发布（A2A）",
  kind: "类型", qcaAgentId: "远端 Agent 标识", qcaEnvironmentId: "远端环境标识", a2aCardUrl: "Agent Card 地址", a2aAuth: "认证", a2aSkills: "外部技能", enabled: "状态",
};
export const definitionFields = ["displayName", "serviceProfile", "instructions", "dreamTime", "modelId", "memoryModelId", "thinkingEffort", "limits", "skills", "knowloomKbs", "capabilityPacks", "discloseKnowledgeSources", "discloseCodePaths", "pzoneAccess", "codingExecutionMode", "a2aPublished", "kind", "enabled"] as const;
export const fieldLabel = (field: string): string => fieldLabels[field] ?? field;
/** `limits.maxTaskRuntimeSeconds` -> the limit's own label; set keys (`knowloomKbs+:x`) -> the field label. */
export function keyLabel(key: string): string {
  const limit = /^limits\.(.+)$/.exec(key);
  if (limit) return limitLabels[limit[1]!] ?? "限制 " + limit[1]!;
  return fieldLabel(/^([^+~:-]+)/.exec(key)?.[1] ?? key);
}
const setOps: Record<string, string> = { "+": "新增", "-": "移除", "~": "变更" };
/** One short Chinese phrase for a changed key as listed in a revision row. */
export function keySummary(key: string): string {
  const set = /^([A-Za-z]+)([+\-~]):(.*)$/.exec(key);
  return set ? `${setOps[set[2]!]}${fieldLabel(set[1]!)} ${set[3]}` : keyLabel(key);
}
export function summarizeKeys(keys: readonly string[], shown = 4): string {
  if (keys.length === 0) return "—";
  const parts = keys.slice(0, shown).map(keySummary);
  return parts.join("、") + (keys.length > shown ? ` 等 ${keys.length} 项` : "");
}
export const sourceLabel = (source: RevisionSource): string => ({ assistant: "配置助手", restore: "恢复", console: "编辑器", self: "Agent 自身", cli: "CLI", unknown: "未知" } as const)[source];
const accessLabels: Record<string, string> = { off: "仅自己", registered: "已登录用户", public: "匿名访客" };
const modeLabels: Record<string, string> = { background: "后台任务", foreground: "前台执行" };

export function formatValue(value: unknown, field = ""): string {
  if (value === null || value === undefined) return field.startsWith("limits") ? "继承默认" : "（无）";
  if (typeof value === "boolean") return value ? "开启" : "关闭";
  if (typeof value === "string") {
    if (field === "pzoneAccess") return accessLabels[value] ?? value;
    if (field === "codingExecutionMode") return modeLabels[value] ?? value;
    return value === "" ? "（空）" : value;
  }
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.length === 0 ? "（空）" : value.map(entry => formatValue(entry)).join("、");
  if (object(value)) {
    if (typeof value.name === "string") return value.name;
    return JSON.stringify(value);
  }
  return String(value);
}

// ---------------------------------------------------------------- confirmation wording: generated here, never from model text
const nameOf = (value: unknown): string => object(value) && typeof value.name === "string" ? value.name : formatValue(value);
/** Checkbox text for a confirm-tier item. Built only from the server's field, key and values. */
export function confirmText(item: ChangeItem): string {
  const set = /^([A-Za-z]+)([+~]):/.exec(item.key);
  if (set) {
    const name = nameOf(item.after);
    if (item.field === "knowloomKbs") return `我确认为该 Agent 新增知识库 ${name}`;
    if (item.field === "capabilityPacks") return `我确认为该 Agent 新增能力 ${name}`;
    if (item.field === "skills") return set[2] === "+" ? `我确认为该 Agent 新增技能 ${name}` : `我确认更换技能 ${name} 的版本`;
  }
  const from = formatValue(item.before, item.key), to = formatValue(item.after, item.key);
  switch (item.field) {
    case "modelId": return `我确认将使用的模型由 ${from} 改为 ${to}`;
    case "memoryModelId": return `我确认将经验整理模型由 ${from} 改为 ${to}`;
    case "codingExecutionMode": return `我确认将编程执行方式由 ${from} 改为 ${to}`;
    case "thinkingEffort": return `我确认将思考强度由 ${from} 提高为 ${to}`;
    case "pzoneAccess": return `我确认放宽聊天访问范围：${from} → ${to}`;
    case "a2aPublished": return "我确认对外发布此 Agent（A2A）";
    case "discloseKnowledgeSources": return "我确认向对话方展示知识来源";
    case "discloseCodePaths": return "我确认向对话方展示代码路径";
    case "limits": return `我确认调高「${keyLabel(item.key)}」：${from} → ${to}`;
    default: return `我确认修改「${keyLabel(item.key)}」：${from} → ${to}`;
  }
}

// ---------------------------------------------------------------- diffs
export interface DiffLine { kind: "same" | "add" | "del"; text: string }
/** Line diff by longest common subsequence; very large inputs degrade to remove-all then add-all. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before === "" ? [] : before.split("\n"), b = after === "" ? [] : after.split("\n");
  if (a.length * b.length > 4_000_000) return [...a.map(text => ({ kind: "del" as const, text })), ...b.map(text => ({ kind: "add" as const, text }))];
  const table: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const out: DiffLine[] = []; let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ kind: "same", text: a[i]! }); i++; j++; }
    else if (table[i + 1]![j]! >= table[i]![j + 1]!) out.push({ kind: "del", text: a[i++]! });
    else out.push({ kind: "add", text: b[j++]! });
  }
  while (i < a.length) out.push({ kind: "del", text: a[i++]! });
  while (j < b.length) out.push({ kind: "add", text: b[j++]! });
  return out;
}
export type ItemChange =
  | { kind: "inline"; before: string; after: string }
  | { kind: "lines"; lines: DiffLine[] }
  | { kind: "elements"; added: string[]; removed: string[] }
  | { kind: "keys"; changes: Array<{ key: string; before: string; after: string }> };
const longText = (value: unknown): value is string => typeof value === "string" && (value.includes("\n") || value.length > 60);
/** How a proposal item is shown: short strings inline, long text as a line diff, arrays as added/removed elements, objects as changed keys. */
export function describeChange(item: ChangeItem): ItemChange {
  const { before, after } = item;
  if ((longText(before) || longText(after)) && (before === null || typeof before === "string") && (after === null || typeof after === "string")) {
    return { kind: "lines", lines: lineDiff(before ?? "", after ?? "") };
  }
  if (Array.isArray(before) || Array.isArray(after)) {
    const left = (Array.isArray(before) ? before : []).map(entry => nameOf(entry)), right = (Array.isArray(after) ? after : []).map(entry => nameOf(entry));
    return { kind: "elements", added: right.filter(entry => !left.includes(entry)), removed: left.filter(entry => !right.includes(entry)) };
  }
  if (object(before) && object(after) && typeof before.name !== "string") {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
    return { kind: "keys", changes: keys.map(key => ({ key, before: formatValue(before[key]), after: formatValue(after[key]) })) };
  }
  return { kind: "inline", before: formatValue(before, item.key), after: formatValue(after, item.key) };
}

// ---------------------------------------------------------------- parsing
export function parseItems(value: unknown): ChangeItem[] {
  if (!Array.isArray(value)) throw invalid();
  return value.map(row => {
    if (!object(row) || typeof row.key !== "string" || typeof row.field !== "string" || (row.tier !== "direct" && row.tier !== "confirm")) throw invalid();
    return { key: row.key, field: row.field, tier: row.tier, before: structuredClone(row.before ?? null), after: structuredClone(row.after ?? null) };
  });
}
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
export function parseOutcome(payload: unknown): Outcome {
  if (!object(payload) || typeof payload.reply !== "string") throw invalid();
  let proposal: Proposal | null = null;
  if (object(payload.proposal)) {
    const raw = payload.proposal, items = parseItems(raw.items ?? []);
    if (items.length > 0 || strings(raw.skipped).length > 0) {
      proposal = { patch: object(raw.patch) ? structuredClone(raw.patch) : {}, rationale: typeof raw.rationale === "string" ? raw.rationale : "", items, skipped: strings(raw.skipped) };
    }
  }
  return { reply: payload.reply, proposal, revision: typeof payload.revision === "number" ? payload.revision : null };
}
export function parseRevisions(payload: unknown): RevisionRow[] {
  if (!object(payload) || !Array.isArray(payload.revisions)) throw invalid();
  return payload.revisions.map(row => {
    if (!object(row) || !Number.isSafeInteger(row.revision) || typeof row.createdAt !== "number") throw invalid();
    const source: RevisionSource = row.source === "assistant" || row.source === "restore" || row.source === "console" || row.source === "self" || row.source === "cli" ? row.source : "unknown";
    return { revision: row.revision as number, createdAt: row.createdAt, changedKeys: strings(row.changedKeys), source };
  });
}
export const formatTime = (value: number): string => new Date(value).toLocaleString("zh-CN");

// ---------------------------------------------------------------- requests
const base = (agentId: string) => "/agents/" + encodeURIComponent(agentId);
export async function loadRevisions(request: AgentRequest, agentId: string, limit = 50): Promise<RevisionRow[]> {
  return parseRevisions(await request(`${base(agentId)}/revisions?limit=${limit}`));
}
export async function loadRevision(request: AgentRequest, agentId: string, revision: number): Promise<Record<string, unknown>> {
  const payload = await request(`${base(agentId)}/revisions/${revision}`);
  if (!object(payload)) throw invalid();
  return payload;
}
export async function sendMessage(request: AgentRequest, agentId: string, input: { expectedRevision: number; history: readonly ChatTurn[]; message: string }): Promise<Outcome> {
  const messages = input.history.slice(-HISTORY_LIMIT).map(turn => ({ role: turn.role, text: turn.text.slice(0, TEXT_LIMIT) }));
  return parseOutcome(await request(`${base(agentId)}/assistant/message`, { method: "POST", body: { expectedRevision: input.expectedRevision, messages, message: input.message } }));
}
export interface WriteResult { agent: unknown; items: ChangeItem[]; skipped: string[] }
function parseWrite(payload: unknown): WriteResult {
  if (!object(payload) || !object(payload.agent)) throw invalid();
  return { agent: payload.agent, items: parseItems(payload.items ?? []), skipped: strings(payload.skipped) };
}
export async function applyPatch(request: AgentRequest, agentId: string, input: { expectedRevision: number; patch: Record<string, unknown>; acknowledged: string[] }): Promise<WriteResult> {
  return parseWrite(await request(`${base(agentId)}/assistant/apply`, { method: "POST", body: { expectedRevision: input.expectedRevision, patch: input.patch, acknowledged: input.acknowledged, source: "assistant" } }));
}
export async function restoreRevision(request: AgentRequest, agentId: string, input: { revision: number; expectedRevision: number; acknowledged: string[] }): Promise<WriteResult> {
  return parseWrite(await request(`${base(agentId)}/restore`, { method: "POST", body: { revision: input.revision, expectedRevision: input.expectedRevision, acknowledged: input.acknowledged } }));
}

// ---------------------------------------------------------------- errors
export interface Failure { code: string; text: string; items: ChangeItem[] | null; conflict: boolean }
const messages: Record<string, string> = {
  assistant_unavailable: "配置助手在当前环境不可用（宿主未接入模型能力），请改用 Agent 编辑器修改。",
  assistant_model_unavailable: "该 Agent 使用的模型不在可用模型目录中（或是远程 Agent），配置助手不会改用其他模型。请在 Agent 编辑器中修改。",
  assistant_failed: "配置助手调用模型失败，请稍后重试。",
  revision_conflict: "Agent 已被修改，当前页面基于旧版本。请点击「重新读取」获取最新版本；已有的提议会保留，但需要您重新核对。",
};
/** Duck-typed on purpose: errors may cross a bundle boundary. */
export function failureOf(error: unknown): Failure {
  const known = error !== null && typeof error === "object" && typeof (error as { code?: unknown }).code === "string" ? error as { code: string; message?: string; extra?: Record<string, unknown> } : null;
  if (!known) return { code: "unknown", text: "操作未完成，请检查网络后重试。", items: null, conflict: false };
  if (known.code === "confirmation_required") {
    let items: ChangeItem[] | null = null;
    try { items = parseItems(known.extra?.items); } catch { items = null; }
    return { code: known.code, text: "服务端判定这次修改需要确认的项目有变化，请重新核对并逐项勾选。", items, conflict: false };
  }
  if (known.code === "assistant_field_not_allowed") {
    const fields = strings(known.extra?.fields).map(fieldLabel);
    return { code: known.code, text: `修改包含配置助手不能改动的字段${fields.length ? "：" + fields.join("、") : ""}。这些字段需在 Agent 编辑器中修改。`, items: null, conflict: false };
  }
  if (messages[known.code]) return { code: known.code, text: messages[known.code]!, items: null, conflict: known.code === "revision_conflict" };
  return { code: known.code, text: known.message ? known.message : "操作未完成，请稍后重试。", items: null, conflict: false };
}
