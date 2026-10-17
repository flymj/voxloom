import type { FormValues } from "../../ui/form-types.ts";
export interface RepositoryBinding { codingWorkspaceId: string; accessMode: "read_only" | "controlled_write"; isDefault: boolean }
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
export type GroupShareMode = "none" | "mcp" | "account";
export type ShareLevel = "read" | "write" | "high";
export interface ShareSourceTool { name: string; level: ShareLevel; requestedLevel: ShareLevel; confirmedLevel: ShareLevel }
export interface ShareSourceConfirmation { item: string; level: ShareLevel; by: "account" | "operator"; byId?: string; at: number }
/** The installation's single sharing configuration (R6-1), as read from the API. */
export interface ShareSourceModel {
  accountId: string | null;
  plugins: Array<{ pluginId: string; confirmedLevel: ShareLevel; requestedLevel?: ShareLevel }>;
  mcp: Array<{ serverId: string; tools: ShareSourceTool[] }>;
  confirmations: ShareSourceConfirmation[];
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
  return { accountId: r.accountId as string | null, plugins, mcp, confirmations };
}
export type SharingStatus = "active" | "inactive_source_disabled" | "inactive_no_plugins" | "withdrawn" | "none";
export const SHARING_STATUS_LABELS: Record<SharingStatus, string> = { active: "生效", inactive_source_disabled: "来源账号已停用", inactive_no_plugins: "未选择插件", withdrawn: "已被来源账号撤回", none: "未共享" };
export interface Installation {
  installationId: string; provider: string; connectionId: string; conversationId: string; agentId: string;
  state: "active" | "paused" | "unbound_retained"; enabled: boolean; revision: number;
  agentRevisionPolicy: "follow_latest" | "pinned"; pinnedAgentRevision: number | null;
  repositoryBindings?: RepositoryBinding[]; codingWorkspaceId: string | null; dreamTimeOverride: string | null;
  replyMode: "mention_only" | "adaptive"; taskMode: "conversation" | "private_task"; webAccess: "inherit" | "on" | "off"; sharedMcp?: SharedMcpEntry[]; shareSource?: unknown;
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
export interface Workspace { codingWorkspaceId: string; displayName: string; enabled: boolean }
export interface InstallationMutationExpectation { installationId?: string; revision?: number; connectionId: string; conversationId: string; fields: Record<string, unknown> }
export function parseInstallationMutation(value: unknown, expected: InstallationMutationExpectation): Installation {
  const v = value as Record<string, unknown>;
  const text = (value: unknown) => typeof value === "string" && value.trim().length > 0;
  const nullable = (value: unknown) => value === null || text(value);
  const integer = (value: unknown, min: number) => typeof value === "number" && Number.isSafeInteger(value) && value >= min;
  if (!v || typeof v !== "object" || Array.isArray(v) || !["installationId", "workspaceId", "connectionId", "conversationId", "agentId"].every(key => text(v[key])) ||
    !["dingtalk", "feishu", "workbench", "pzone"].includes(String(v.provider)) || (expected.installationId !== undefined && v.installationId !== expected.installationId) ||
    v.connectionId !== expected.connectionId || v.conversationId !== expected.conversationId || !integer(v.revision, 1) || (expected.revision !== undefined && Number(v.revision) <= expected.revision) ||
    !["active", "paused", "unbound_retained"].includes(String(v.state)) || typeof v.enabled !== "boolean" || !["inherit", "on", "off"].includes(String(v.webAccess)) ||
    !["mention_only", "adaptive"].includes(String(v.replyMode)) || !["conversation", "private_task"].includes(String(v.taskMode)) || !["follow_latest", "pinned"].includes(String(v.agentRevisionPolicy)) ||
    (v.agentRevisionPolicy === "pinned" ? !integer(v.pinnedAgentRevision, 1) : v.pinnedAgentRevision !== null) ||
    !nullable(v.codingWorkspaceId) || !(v.dreamTimeOverride === null || (typeof v.dreamTimeOverride === "string" && /^(none|([01]\d|2[0-3]):[0-5]\d)$/.test(v.dreamTimeOverride))) ||
    !Array.isArray(v.repositoryBindings) || v.repositoryBindings.length > 16) throw new Error("安装操作回执不完整或不匹配；请重新读取核对。");
  const bindings = v.repositoryBindings as Array<Record<string, unknown>>;
  if (bindings.some(b => !b || typeof b !== "object" || !text(b.bindingId) || !text(b.codingWorkspaceId) || !integer(b.ordinal, 0) || !integer(b.revision, 1) || !["read_only", "controlled_write"].includes(String(b.accessMode)) || typeof b.isDefault !== "boolean") ||
    new Set(bindings.map(b => b.codingWorkspaceId)).size !== bindings.length || new Set(bindings.map(b => b.ordinal)).size !== bindings.length ||
    bindings.filter(b => b.isDefault).length !== (bindings.length ? 1 : 0) || v.codingWorkspaceId !== (bindings.find(b => b.isDefault)?.codingWorkspaceId ?? null)) throw new Error("仓库授权回执不完整；请重新读取核对。");
  for (const [key, wanted] of Object.entries(expected.fields)) {
    const actual = key === "repositoryBindings" ? bindings.map(b => ({ codingWorkspaceId: b.codingWorkspaceId, accessMode: b.accessMode, isDefault: b.isDefault })) : v[key];
    if (JSON.stringify(actual) !== JSON.stringify(wanted)) throw new Error("安装操作未得到匹配的状态确认；请重新读取核对。");
  }
  return value as Installation;
}
export function repositories(item?: Installation): RepositoryBinding[] {
  return item?.repositoryBindings ?? (item?.codingWorkspaceId ? [{ codingWorkspaceId: item.codingWorkspaceId, accessMode: "controlled_write", isDefault: true }] : []);
}
export function pinVersions(agent: Agent | undefined, item?: Installation): number[] {
  if (!agent) return [];
  const old = item?.agentId === agent.agentId && item.agentRevisionPolicy === "pinned" ? item.pinnedAgentRevision : null;
  return [...new Set([...(old !== null ? [old] : []), agent.revision])];
}
export function bindingBody(v: FormValues, workspaces: Workspace[], agents: Agent[], item?: Installation): Record<string, unknown> {
  const selected = workspaces.flatMap(w => {
    const mode = v["repository-" + w.codingWorkspaceId];
    if (mode === "off") return [];
    if (!w.enabled) throw new Error("原授权不可用：请显式收回不可用仓库，再选择可用仓库；服务端仍会校验授权。");
    if (mode === undefined) return [];
    if (mode !== "read_only" && mode !== "controlled_write") throw new Error("请选择显式仓库权限。");
    return [{ codingWorkspaceId: w.codingWorkspaceId, accessMode: mode, isDefault: false }];
  });
  if (selected.length > 16) throw new Error("最多授权 16 个仓库。");
  const defaultId = selected.length === 1 ? selected[0]!.codingWorkspaceId : v.defaultRepositoryId;
  if (selected.length && !selected.some(r => r.codingWorkspaceId === defaultId)) throw new Error("多仓库必须选择一个已授权的默认仓库。");
  selected.forEach(r => { r.isDefault = r.codingWorkspaceId === defaultId; });
  const agent = agents.find(a => a.agentId === v.agentId && a.enabled && a.kind === "local");
  if (!agent) throw new Error("请选择已启用的本地 Agent。");
  if (!["follow_latest", "pinned"].includes(String(v.agentRevisionPolicy))) throw new Error("请选择修订策略。");
  const pinned = v.agentRevisionPolicy === "pinned" ? Number(v.pinnedAgentRevision) : null;
  if (pinned !== null && (!Number.isInteger(pinned) || !pinVersions(agent, item).includes(pinned))) throw new Error("请选择原固定修订或当前已读取的 Agent 修订。");
  const dream = String(v.dreamTimeOverride ?? "").trim();
  if (dream && !/^(none|([01]\d|2[0-3]):[0-5]\d)$/.test(dream)) throw new Error("梦境覆盖使用 HH:mm、none，或留空继承。");
  return { ...(item ? {} : { connectionId: v.connectionId, conversationId: v.conversationId }), agentId: agent.agentId, agentRevisionPolicy: v.agentRevisionPolicy,
    pinnedAgentRevision: pinned,
    repositoryBindings: selected, dreamTimeOverride: dream || null, expectedRevision: item?.revision ?? null };
}
