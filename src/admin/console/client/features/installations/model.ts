import type { FormValues } from "../../ui/form-types.ts";
export type SharedMcpStatus = "active" | "needs_reconfirm" | "unavailable";
export interface SharedMcpTool { name: string; access: "read" | "write" | "high" }
export interface SharedMcpEntry { serverId: string; tools: SharedMcpTool[]; status: SharedMcpStatus; fingerprint?: string; confirmedAt?: number }
export const SHARED_MCP_STATUS_LABELS: Record<SharedMcpStatus, string> = { active: "生效", needs_reconfirm: "需重新确认", unavailable: "不可用" };
/** Tolerant read of an installation's `sharedMcp`; anything malformed is dropped rather than shown. */
export function parseSharedMcp(value: unknown): SharedMcpEntry[] {
  if (!Array.isArray(value)) return [];
  const out: SharedMcpEntry[] = [];
  for (const raw of value) {
    const r = raw as Record<string, unknown>;
    if (!r || typeof r !== "object" || typeof r.serverId !== "string" || !r.serverId || !Array.isArray(r.tools)) continue;
    const status: SharedMcpStatus = r.status === "needs_reconfirm" || r.status === "unavailable" ? r.status : "active";
    out.push({ serverId: r.serverId, tools: r.tools.flatMap((t): SharedMcpTool[] => typeof t === "string" ? [{ name: t, access: "read" }] : t && typeof t === "object" && typeof (t as SharedMcpTool).name === "string" ? [{ name: (t as SharedMcpTool).name, access: (t as SharedMcpTool).access === "write" || (t as SharedMcpTool).access === "high" ? (t as SharedMcpTool).access : "read" }] : []), status });
  }
  return out;
}
export type GroupShareMode = "none" | "mcp" | "mcp_shared_only" | "account";
export type ShareLevel = "read" | "write" | "high";
export interface ShareSourceTool { name: string; level: ShareLevel; requestedLevel: ShareLevel; confirmedLevel: ShareLevel }
export interface ShareSourceConfirmation { item: string; level: ShareLevel; by: "account" | "operator"; byId?: string; at: number }
/** The installation's single sharing configuration (R6-1), as read from the API. */
export interface ShareSourceModel {
  sharedOnly?: true;
  accountId: string | null;
  plugins: Array<{ pluginId: string; confirmedLevel: ShareLevel; requestedLevel?: ShareLevel }>;
  mcp: Array<{ serverId: string; tools: ShareSourceTool[] }>;
  confirmations: ShareSourceConfirmation[];
  /** Knowledge bases this group reads, one entry per grant (`accountId` = the owning account); read/search only, effective on save. */
  knowledge: Array<{ accountId: string; kbIds: string[]; shareId: string; confirmedAt: number }>;
}
const level = (v: unknown): ShareLevel | null => v === "read" || v === "write" || v === "high" ? v : null;
/** Tolerant read: anything malformed is dropped; null = nothing shared. */
export function parseShareSource(value: unknown): ShareSourceModel | null {
  const r = value as Record<string, unknown> | null;
  if (!r || typeof r !== "object" || Array.isArray(r) || !(r.accountId === null || typeof r.accountId === "string")) return null;
  const plugins = (Array.isArray(r.plugins) ? r.plugins : []).flatMap((p: Record<string, unknown>) => {
    const confirmedLevel = level(p?.confirmedLevel), requested = level(p?.requestedLevel);
    return p && typeof p.pluginId === "string" && confirmedLevel ? [{ pluginId: p.pluginId, confirmedLevel, ...(requested ? { requestedLevel: requested } : {}) }] : [];
  });
  const mcp = (Array.isArray(r.mcp) ? r.mcp : []).flatMap((m: Record<string, unknown>) => {
    if (!m || typeof m.serverId !== "string" || !Array.isArray(m.tools)) return [];
    const tools = m.tools.flatMap((t: Record<string, unknown>): ShareSourceTool[] => {
      const judged = level(t?.level), requestedLevel = level(t?.requestedLevel), confirmedLevel = level(t?.confirmedLevel);
      return t && typeof t.name === "string" && judged && requestedLevel && confirmedLevel ? [{ name: t.name, level: judged, requestedLevel, confirmedLevel }] : [];
    });
    return [{ serverId: m.serverId, tools }];
  });
  const confirmations = (Array.isArray(r.confirmations) ? r.confirmations : []).flatMap((c: Record<string, unknown>): ShareSourceConfirmation[] => {
    const by = c?.confirmedBy as Record<string, unknown> | undefined, lv = level(c?.level);
    return c && typeof c.item === "string" && lv && typeof c.confirmedAt === "number" && (by?.kind === "account" || by?.kind === "operator")
      ? [{ item: c.item, level: lv, by: by.kind, ...(typeof by.id === "string" ? { byId: by.id } : {}), at: c.confirmedAt }] : [];
  });
  const knowledge = (Array.isArray(r.knowledge) ? r.knowledge : []).flatMap((k: Record<string, unknown>) => {
    const kbIds = Array.isArray(k?.kbIds) ? k.kbIds.filter((id): id is string => typeof id === "string") : [];
    return k && kbIds.length > 0 && typeof k.accountId === "string" && k.accountId !== "" && typeof k.shareId === "string" && k.shareId !== "" && typeof k.confirmedAt === "number"
      ? [{ accountId: k.accountId, kbIds, shareId: k.shareId, confirmedAt: k.confirmedAt }] : [];
  });
  return { accountId: r.accountId as string | null, plugins, mcp, confirmations, knowledge, ...(r.sharedOnly === true ? { sharedOnly: true } : {}) };
}
export type SharingStatus = "active" | "inactive_source_disabled" | "inactive_no_plugins" | "withdrawn" | "none";
export const SHARING_STATUS_LABELS: Record<SharingStatus, string> = { active: "生效", inactive_source_disabled: "来源账号已停用", inactive_no_plugins: "未选择插件", withdrawn: "已被来源账号撤回", none: "未共享" };
export interface InstallationRunPolicy { extraPrompt: string; skillMode: "inherit" | "selected" | "none"; skills: string[]; qaLane?: "auto" | "never" }
export interface Installation {
  runPolicy?: InstallationRunPolicy;
  installationId: string; provider: string; connectionId: string; conversationId: string; agentId: string;
  state: "active" | "paused" | "unbound_retained"; enabled: boolean; revision: number;
  agentRevisionPolicy: "follow_latest" | "pinned"; pinnedAgentRevision: number | null;
  dreamTimeOverride: string | null;
  replyMode: "mention_only" | "adaptive"; textGuards?: Record<string, boolean>; taskMode: "conversation" | "private_task" | "answer_only"; webAccess: "inherit" | "on" | "off"; sharedMcp?: SharedMcpEntry[]; shareSource?: unknown;
  groupShareMode?: GroupShareMode; shareSourceAccountId?: string | null; shareSourceDisplayName?: string | null; sharedPluginIds?: string[]; sharingStatus?: SharingStatus;
}
export interface Agent { agentId: string; kind: string; enabled: boolean; displayName: string; revision: number; knowloomKbs: string[] }
export interface KbCatalogEntry { kbId: string; name: string; queryable: boolean }
export function parseKbCatalog(value: unknown): KbCatalogEntry[] {
  const root = value as { kbs?: unknown } | null;
  if (!root || typeof root !== "object" || !Array.isArray(root.kbs)) return [];
  const out: KbCatalogEntry[] = [];
  for (const raw of root.kbs) {
    const item = raw as Record<string, unknown>;
    if (!item || typeof item !== "object" || typeof item.kbId !== "string" || !item.kbId) continue;
    out.push({ kbId: item.kbId, name: typeof item.name === "string" && item.name ? item.name : item.kbId, queryable: item.queryable === true });
  }
  return out;
}
export function parseAgentKnowledgePatch(value: unknown, agent: { agentId: string; revision: number }, wanted: string[]): unknown {
  const v = value as Record<string, unknown>;
  const kbs = v && typeof v === "object" && Array.isArray(v.knowloomKbs) ? v.knowloomKbs : null;
  if (!v || typeof v !== "object" || v.agentId !== agent.agentId || typeof v.revision !== "number" || v.revision <= agent.revision ||
    !kbs || kbs.length > 16 || kbs.some(entry => typeof entry !== "string") ||
    JSON.stringify([...(kbs as string[])].sort()) !== JSON.stringify([...wanted].sort())) throw new Error("Agent 知识库关联回执不匹配；请重新读取核对。");
  return value;
}
export interface Conversation { provider: string; connectionId: string; conversationId: string; displayName: string; conversationKind?: string; firstSeenAt?: number; lastSeenAt?: number }
export interface InstallationMutationExpectation { installationId?: string; revision?: number; connectionId: string; conversationId: string; fields: Record<string, unknown> }
/** API schemas may reorder object fields; array order and every value remain significant. */
function sameReceiptValue(actual: unknown, expected: unknown): boolean {
  if (actual === expected) return true;
  if (actual === null || expected === null || typeof actual !== "object" || typeof expected !== "object") return false;
  if (Array.isArray(actual) || Array.isArray(expected)) return Array.isArray(actual) && Array.isArray(expected)
    && actual.length === expected.length && actual.every((value, index) => sameReceiptValue(value, expected[index]));
  const a = actual as Record<string, unknown>, b = expected as Record<string, unknown>;
  return Object.keys(a).length === Object.keys(b).length
    && Object.keys(b).every(key => Object.hasOwn(a, key) && sameReceiptValue(a[key], b[key]));
}
export function parseInstallationMutation(value: unknown, expected: InstallationMutationExpectation): Installation {
  const v = value as Record<string, unknown>;
  const text = (value: unknown) => typeof value === "string" && value.trim().length > 0;
  const integer = (value: unknown, min: number) => typeof value === "number" && Number.isSafeInteger(value) && value >= min;
  if (!v || typeof v !== "object" || Array.isArray(v) || !["installationId", "workspaceId", "connectionId", "conversationId", "agentId"].every(key => text(v[key])) ||
    !["dingtalk", "feishu", "workbench", "pzone"].includes(String(v.provider)) || (expected.installationId !== undefined && v.installationId !== expected.installationId) ||
    v.connectionId !== expected.connectionId || v.conversationId !== expected.conversationId || !integer(v.revision, 1) || (expected.revision !== undefined && Number(v.revision) <= expected.revision) ||
    !["active", "paused", "unbound_retained"].includes(String(v.state)) || typeof v.enabled !== "boolean" || !["inherit", "on", "off"].includes(String(v.webAccess)) ||
    !["mention_only", "adaptive"].includes(String(v.replyMode)) || !["conversation", "private_task", "answer_only"].includes(String(v.taskMode)) || !["follow_latest", "pinned"].includes(String(v.agentRevisionPolicy)) ||
    (v.agentRevisionPolicy === "pinned" ? !integer(v.pinnedAgentRevision, 1) : v.pinnedAgentRevision !== null) ||
    !(v.dreamTimeOverride === null || (typeof v.dreamTimeOverride === "string" && /^(none|([01]\d|2[0-3]):[0-5]\d)$/.test(v.dreamTimeOverride)))) throw new Error("安装操作回执不完整或不匹配；请重新读取核对。");
  for (const [key, wanted] of Object.entries(expected.fields)) {
    if (!sameReceiptValue(v[key], wanted)) throw new Error("安装操作未得到匹配的状态确认；请重新读取核对。");
  }
  return value as Installation;
}
export function pinVersions(agent: Agent | undefined, item?: Installation): number[] {
  if (!agent) return [];
  const old = item?.agentId === agent.agentId && item.agentRevisionPolicy === "pinned" ? item.pinnedAgentRevision : null;
  return [...new Set([...(old !== null ? [old] : []), agent.revision])];
}
export function bindingBody(v: FormValues, agents: Agent[], item?: Installation): Record<string, unknown> {
  const agent = agents.find(a => a.agentId === v.agentId && a.enabled && a.kind === "local");
  if (!agent) throw new Error("请选择已启用的本地 Agent。");
  if (!["follow_latest", "pinned"].includes(String(v.agentRevisionPolicy))) throw new Error("请选择修订策略。");
  const pinned = v.agentRevisionPolicy === "pinned" ? Number(v.pinnedAgentRevision) : null;
  if (pinned !== null && (!Number.isInteger(pinned) || !pinVersions(agent, item).includes(pinned))) throw new Error("请选择原固定修订或当前已读取的 Agent 修订。");
  const dream = String(v.dreamTimeOverride ?? "").trim();
  if (dream && !/^(none|([01]\d|2[0-3]):[0-5]\d)$/.test(dream)) throw new Error("梦境覆盖使用 HH:mm、none，或留空继承。");
  return { ...(item ? {} : { connectionId: v.connectionId, conversationId: v.conversationId }), agentId: agent.agentId, agentRevisionPolicy: v.agentRevisionPolicy,
    pinnedAgentRevision: pinned,
    dreamTimeOverride: dream || null, expectedRevision: item?.revision ?? null };
}
