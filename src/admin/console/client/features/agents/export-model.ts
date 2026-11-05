/** Agent export to the operator (E1): tolerant parsers of the owner / operator API and the Chinese wording of its error codes. */
export type ExportState = "submitted" | "imported" | "withdrawn" | "rejected";
export type ModelResolution = { kind: "platform-default" | "catalog"; modelId: string } | { kind: "model_missing" };
export interface ExportMissing { kind: "model" | "credential" | "skill"; id: string }
export interface ExportMcp { serverId: string; label: string; url: string; authKind: string; readOnly: boolean; credentialState: "none" | "credential_missing" }
export interface ExportView {
  exportId: string; ownerName: string | null; sourceAgentId: string; displayName: string; state: ExportState; note: string; reason: string;
  createdAt: number; platformAgentId: string | null; knowledgeShareId: string | null;
  model: { modelId: string; resolved: ModelResolution } | null;
  backupModel?: { modelId: string; resolved: ModelResolution } | null;
  skills: Array<{ name: string; digest: string; archived: boolean }>; mcp: ExportMcp[]; knowledge: Array<{ kbId: string; ref: string }>;
  missing: ExportMissing[]; readable: boolean;
}
export interface ExportPreview {
  agentId: string; displayName: string; instructions: string; serviceProfile: Record<string, string>;
  model: { modelId: string; resolved: ModelResolution }; thinkingEffort: string | null; limits: Record<string, number | null>;
  backupModel?: { modelId: string; resolved: ModelResolution } | null;
  skills: Array<{ name: string; digest: string; available: boolean }>; mcp: ExportMcp[]; missing: ExportMissing[];
  knowledgeBases: Array<{ kbId: string; name: string }>; knowledgeAvailable: boolean;
}
const STATES: readonly string[] = ["submitted", "imported", "withdrawn", "rejected"];
const text = (value: unknown) => typeof value === "string" ? value : "";
const rec = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

function model(value: unknown): { modelId: string; resolved: ModelResolution } | null {
  const row = rec(value), resolved = rec(row.resolved);
  if (typeof row.modelId !== "string") return null;
  if (resolved.kind === "model_missing") return { modelId: row.modelId, resolved: { kind: "model_missing" } };
  if ((resolved.kind === "platform-default" || resolved.kind === "catalog") && typeof resolved.modelId === "string") return { modelId: row.modelId, resolved: { kind: resolved.kind, modelId: resolved.modelId } };
  return null;
}
function mcp(value: unknown): ExportMcp[] {
  return list(value).flatMap(raw => {
    const row = rec(raw);
    return typeof row.serverId !== "string" ? [] : [{ serverId: row.serverId, label: text(row.label) || row.serverId, url: text(row.url), authKind: text(row.authKind) || "none",
      readOnly: row.readOnly !== false, credentialState: row.credentialState === "credential_missing" ? "credential_missing" as const : "none" as const }];
  });
}
function missing(value: unknown): ExportMissing[] {
  return list(value).flatMap(raw => {
    const row = rec(raw);
    return (row.kind === "model" || row.kind === "credential" || row.kind === "skill") && typeof row.id === "string" ? [{ kind: row.kind, id: row.id }] : [];
  });
}
export function parseExport(raw: unknown): ExportView | null {
  const row = rec(raw);
  if (typeof row.exportId !== "string" || !STATES.includes(text(row.state))) return null;
  return {
    exportId: row.exportId, ownerName: typeof row.ownerName === "string" ? row.ownerName : null, sourceAgentId: text(row.sourceAgentId), displayName: text(row.displayName),
    state: row.state as ExportState, note: text(row.note), reason: text(row.reason), createdAt: typeof row.createdAt === "number" ? row.createdAt : 0,
    platformAgentId: typeof row.platformAgentId === "string" ? row.platformAgentId : null, knowledgeShareId: typeof row.knowledgeShareId === "string" ? row.knowledgeShareId : null,
    model: model(row.model),
    backupModel: model(row.backupModel),
    skills: list(row.skills).flatMap(item => { const s = rec(item); return typeof s.name === "string" ? [{ name: s.name, digest: text(s.digest), archived: s.archived !== false }] : []; }),
    mcp: mcp(row.mcp),
    knowledge: list(row.knowledge).flatMap(item => { const k = rec(item); return typeof k.kbId === "string" && typeof k.ref === "string" ? [{ kbId: k.kbId, ref: k.ref }] : []; }),
    missing: missing(row.missing), readable: row.readable !== false,
  };
}
export function parseExports(value: unknown): ExportView[] {
  return list(rec(value).exports).flatMap(raw => { const parsed = parseExport(raw); return parsed === null ? [] : [parsed]; });
}
export function parsePreview(value: unknown): ExportPreview | null {
  const row = rec(rec(value).preview), resolved = model(row.model);
  if (typeof row.agentId !== "string" || resolved === null) return null;
  return {
    agentId: row.agentId, displayName: text(row.displayName), instructions: text(row.instructions),
    backupModel: model(row.backupModel),
    serviceProfile: Object.fromEntries(Object.entries(rec(row.serviceProfile)).filter(([, v]) => typeof v === "string")) as Record<string, string>,
    model: resolved, thinkingEffort: typeof row.thinkingEffort === "string" ? row.thinkingEffort : null,
    limits: Object.fromEntries(Object.entries(rec(row.limits)).filter(([, v]) => typeof v === "number" || v === null)) as Record<string, number | null>,
    skills: list(row.skills).flatMap(item => { const s = rec(item); return typeof s.name === "string" ? [{ name: s.name, digest: text(s.digest), available: s.available !== false }] : []; }),
    mcp: mcp(row.mcp), missing: missing(row.missing),
    knowledgeBases: list(row.knowledgeBases).flatMap(item => { const k = rec(item); return typeof k.kbId === "string" ? [{ kbId: k.kbId, name: text(k.name) || k.kbId }] : []; }),
    knowledgeAvailable: row.knowledgeAvailable !== false,
  };
}
export const STATE_LABEL: Record<ExportState, string> = { submitted: "待 operator 导入", imported: "已导入", withdrawn: "已撤回", rejected: "已拒绝" };
export const STATE_KIND: Record<ExportState, "ok" | "warn" | "error" | "neutral"> = { submitted: "warn", imported: "ok", withdrawn: "neutral", rejected: "error" };
export const MISSING_LABEL: Record<ExportMissing["kind"], string> = { model: "缺模型", credential: "缺凭据", skill: "缺技能包" };
export const AUTH_LABEL: Record<string, string> = { none: "无认证", bearer: "Bearer", headers: "密钥请求头", oauth: "OAuth" };
export const LIMIT_LABEL: Record<string, string> = { maxConcurrentTasks: "并发任务数", maxChildAgentsPerTask: "每任务子 Agent 数", maxTaskRuntimeSeconds: "单任务执行上限（秒）", maxChildRuntimeSeconds: "子 Agent 执行上限（秒）", maxToolCallsPerTask: "每任务工具调用次数" };

const CODE_MESSAGE: Record<string, string> = {
  model_required: "这个 Agent 用的是导出方的私有模型，必须先选一个平台模型。", model_invalid: "所选模型不是平台模型。",
  invalid_state: "这个导出的状态已经变化，请刷新后再试。", not_found: "没有找到这个导出。",
  skill_missing: "导出包缺少技能包，请让所有者重新导出。", skill_digest_mismatch: "技能包内容与记录的摘要不一致，已拒绝导入。", skill_archive_invalid: "技能包无法读取，已拒绝导入。",
  knowledge_unavailable: "所有者的知识库共享已不再有效。", package_unreadable: "导出包无法读取。", too_many_exports: "待导入的导出太多，请先撤回一些。",
  unsupported_kind: "只能导出本地 Agent。", owner_disabled: "账号已停用。", kb_not_owned: "只能共享你自己知识库里的知识库。",
  token_unavailable: "知识服务暂时无法签发只读令牌，请稍后再试。", unavailable: "导出服务暂时不可用。", operator_required: "只有平台 operator 可以导入。",
};
/** Chinese wording for an API failure; falls back to a generic line. */
export function exportError(error: unknown): string {
  const code = typeof (error as { code?: unknown } | null)?.code === "string" ? (error as { code: string }).code : "";
  return CODE_MESSAGE[code] ?? "操作未完成，请重试。";
}
