import type {
  GroupShareMode,
  InstallationShareSource,
  InstallationSharedKnowledge,
  InstallationSharedMcpServer,
  ShareConfirmation,
  ShareLevel,
} from "./domain.ts";

/** R6-1: pure helpers over `InstallationShareSource` (no storage). Skill sharing stays in the grant store (`policy.maxLevel`). */

const RANK: Record<ShareLevel, number> = { read: 0, write: 1, high: 2 };
export const shareLevelRank = (level: ShareLevel): number => RANK[level];
export const minShareLevel = (a: ShareLevel, b: ShareLevel): ShareLevel => (RANK[a] <= RANK[b] ? a : b);

export const mcpShareItem = (serverId: string, tool: string): string => `mcp:${serverId}/${tool}`;
export const pluginShareItem = (pluginId: string): string => `plugin:${pluginId}`;

/** K2: knowledge audit events name one item per KB (`knowledge:<kbId>`), always at level `read`. They are never pending. */
export const knowledgeShareItem = (kbId: string): string => `knowledge:${kbId}`;

export const shareKnowledgeOf = (source: InstallationShareSource | null): InstallationSharedKnowledge[] => source?.knowledge ?? [];

/** The `s:<shareId>/<kbId>` refs an installation's knowledge grants add to its runs (trusted record only). */
export function installationKnowledgeRefs(source: InstallationShareSource | null): string[] {
  const refs: string[] = [];
  for (const entry of shareKnowledgeOf(source)) {
    for (const kbId of entry.kbIds) {
      const ref = `s:${entry.shareId}/${kbId}`;
      if (!refs.includes(ref)) refs.push(ref);
    }
  }
  return refs;
}

export function isShareLevel(value: unknown): value is ShareLevel {
  return value === "read" || value === "write" || value === "high";
}

/** The legacy fields of an installation, computed from its `shareSource` (the `mcp` mode keeps mcp entries beside plugins, as the old columns did). */
export interface LegacyShareView {
  groupShareMode: GroupShareMode;
  shareSourceAccountId: string | null;
  sharedPluginIds: string[];
  sharedMcp: InstallationSharedMcpServer[];
}

export function legacyViewOf(source: InstallationShareSource | null): LegacyShareView {
  if (source === null) return { groupShareMode: "none", shareSourceAccountId: null, sharedPluginIds: [], sharedMcp: [] };
  const mode: GroupShareMode = source.sharedOnly === true ? "mcp_shared_only" : source.plugins.length > 0 ? "account" : "mcp";
  return {
    groupShareMode: mode,
    shareSourceAccountId: source.accountId,
    sharedPluginIds: source.plugins.map((plugin) => plugin.pluginId),
    sharedMcp: source.mcp.map((entry) => ({
      serverId: entry.serverId,
      fingerprint: entry.fingerprint,
      confirmedAt: entry.confirmedAt ?? latestConfirmation(source, entry.serverId),
      // The runtime restriction level is the confirmed one: an unconfirmed write stays read (and so invisible for a write-tier tool).
      tools: entry.tools.map((tool) => ({ name: tool.name, access: tool.confirmedLevel })),
    })),
  };
}

function latestConfirmation(source: InstallationShareSource, serverId: string): number {
  const prefix = `mcp:${serverId}/`;
  let at = 0;
  for (const confirmation of source.confirmations) if (confirmation.item.startsWith(prefix)) at = Math.max(at, confirmation.confirmedAt);
  return at;
}

/** The v71 migration (and the lazy fallback for rows written only in legacy columns): today's configuration mapped 1:1. */
export function shareSourceFromLegacy(input: {
  mode: GroupShareMode;
  sourceAccountId: string | null;
  pluginIds: readonly string[];
  sharedMcp: readonly InstallationSharedMcpServer[];
  now: number;
}): InstallationShareSource | null {
  if (input.mode === "none") return null;
  const confirmations: ShareConfirmation[] = [];
  const mcp = input.sharedMcp.map((entry) => ({
    serverId: entry.serverId,
    fingerprint: entry.fingerprint,
    confirmedAt: entry.confirmedAt,
    tools: entry.tools.map((tool) => {
      if (tool.access !== "read") {
        confirmations.push({
          item: mcpShareItem(entry.serverId, tool.name), level: tool.access, confirmedBy: { kind: "operator" },
          confirmedAt: entry.confirmedAt > 0 ? entry.confirmedAt : input.now, fingerprint: entry.fingerprint,
        });
      }
      // The tool's own judged level is only known with the live upstream annotations; the stored access is the best static answer.
      return { name: tool.name, level: tool.access, requestedLevel: tool.access, confirmedLevel: tool.access };
    }),
  }));
  const plugins = input.mode === "account" ? [...new Set(input.pluginIds)].map((pluginId) => ({ pluginId, confirmedLevel: "read" as ShareLevel })) : [];
  return {
    accountId: input.sourceAccountId,
    ...(input.mode === "mcp_shared_only" ? { sharedOnly: true as const } : {}),
    plugins,
    mcp,
    confirmations,
  };
}

export function parseShareSource(raw: string | null | undefined): InstallationShareSource | null {
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown> | null;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const accountId = value.accountId === null ? null : typeof value.accountId === "string" ? value.accountId : undefined;
    if (accountId === undefined) return null;
    const plugins: InstallationShareSource["plugins"] = [];
    for (const item of Array.isArray(value.plugins) ? value.plugins : []) {
      const entry = item as { pluginId?: unknown; confirmedLevel?: unknown; requestedLevel?: unknown } | null;
      if (typeof entry?.pluginId !== "string" || !isShareLevel(entry.confirmedLevel)) continue;
      plugins.push({ pluginId: entry.pluginId, confirmedLevel: entry.confirmedLevel, ...(isShareLevel(entry.requestedLevel) ? { requestedLevel: entry.requestedLevel } : {}) });
    }
    const mcp: InstallationShareSource["mcp"] = [];
    for (const item of Array.isArray(value.mcp) ? value.mcp : []) {
      const entry = item as { serverId?: unknown; fingerprint?: unknown; confirmedAt?: unknown; tools?: unknown } | null;
      if (typeof entry?.serverId !== "string" || typeof entry.fingerprint !== "string" || !Array.isArray(entry.tools)) continue;
      const tools: InstallationShareSource["mcp"][number]["tools"] = [];
      for (const tool of entry.tools) {
        const t = tool as { name?: unknown; level?: unknown; requestedLevel?: unknown; confirmedLevel?: unknown } | null;
        if (typeof t?.name !== "string" || !isShareLevel(t.level) || !isShareLevel(t.requestedLevel) || !isShareLevel(t.confirmedLevel)) continue;
        tools.push({ name: t.name, level: t.level, requestedLevel: t.requestedLevel, confirmedLevel: t.confirmedLevel });
      }
      mcp.push({ serverId: entry.serverId, fingerprint: entry.fingerprint, ...(typeof entry.confirmedAt === "number" ? { confirmedAt: entry.confirmedAt } : {}), tools });
    }
    const confirmations: ShareConfirmation[] = [];
    for (const item of Array.isArray(value.confirmations) ? value.confirmations : []) {
      const c = item as { item?: unknown; level?: unknown; confirmedBy?: { kind?: unknown; id?: unknown } | null; confirmedAt?: unknown; fingerprint?: unknown } | null;
      if (typeof c?.item !== "string" || !isShareLevel(c.level) || typeof c.confirmedAt !== "number" || typeof c.fingerprint !== "string") continue;
      const kind = c.confirmedBy?.kind;
      if (kind !== "account" && kind !== "operator") continue;
      confirmations.push({ item: c.item, level: c.level, confirmedBy: { kind, ...(typeof c.confirmedBy?.id === "string" ? { id: c.confirmedBy.id } : {}) }, confirmedAt: c.confirmedAt, fingerprint: c.fingerprint });
    }
    const knowledge: InstallationSharedKnowledge[] = [];
    for (const item of Array.isArray(value.knowledge) ? value.knowledge : []) {
      const k = item as { kbIds?: unknown; shareId?: unknown; confirmedAt?: unknown; accountId?: unknown } | null;
      // Only an effective grant is an entry: it names its share. A row that held just a pending request (older shape, no shareId) is
      // dropped, and a grant written before entries carried their owner falls back to the share source's account.
      if (!Array.isArray(k?.kbIds) || typeof k!.shareId !== "string" || k!.shareId === "" || typeof k!.confirmedAt !== "number") continue;
      const kbIds = (k!.kbIds as unknown[]).filter((id): id is string => typeof id === "string");
      if (kbIds.length === 0) continue;
      if (typeof k!.accountId === "string" && k!.accountId === "") continue;
      const owner = typeof k!.accountId === "string" ? k!.accountId : accountId;
      if (owner === null) continue;
      if (knowledge.some((entry) => entry.shareId === k!.shareId)) continue;
      knowledge.push({ accountId: owner, kbIds, shareId: k!.shareId, confirmedAt: k!.confirmedAt });
    }
    return { accountId, plugins, mcp, confirmations, ...(knowledge.length > 0 ? { knowledge } : {}), ...(value.sharedOnly === true ? { sharedOnly: true } : {}) };
  } catch {
    return null;
  }
}

export interface PendingShareItem { item: string; level: ShareLevel; confirmedLevel: ShareLevel; serverId?: string; tool?: string; pluginId?: string }

/** Items whose requested level exceeds the confirmed one: waiting for the source account. Knowledge grants are effective at once. */
export function pendingShareItems(source: InstallationShareSource | null): PendingShareItem[] {
  if (source === null) return [];
  const pending: PendingShareItem[] = [];
  for (const plugin of source.plugins) {
    if (plugin.requestedLevel !== undefined && RANK[plugin.requestedLevel] > RANK[plugin.confirmedLevel]) {
      pending.push({ item: pluginShareItem(plugin.pluginId), level: plugin.requestedLevel, confirmedLevel: plugin.confirmedLevel, pluginId: plugin.pluginId });
    }
  }
  for (const entry of source.mcp) {
    for (const tool of entry.tools) {
      if (RANK[tool.requestedLevel] > RANK[tool.confirmedLevel]) {
        pending.push({ item: mcpShareItem(entry.serverId, tool.name), level: tool.requestedLevel, confirmedLevel: tool.confirmedLevel, serverId: entry.serverId, tool: tool.name });
      }
    }
  }
  return pending;
}

export function parseStringList(raw: string | null | undefined): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export function parseSharedMcp(raw: string | null | undefined): InstallationSharedMcpServer[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const servers: InstallationSharedMcpServer[] = [];
    for (const item of parsed as unknown[]) {
      if (typeof item !== "object" || item === null) continue;
      const { serverId, tools, fingerprint, confirmedAt } = item as Record<string, unknown>;
      if (typeof serverId !== "string" || typeof fingerprint !== "string" || typeof confirmedAt !== "number") continue;
      if (!Array.isArray(tools)) continue;
      // Legacy rows stored plain tool names, which were always read.
      const parsedTools: InstallationSharedMcpServer["tools"] = [];
      let valid = true;
      for (const tool of tools as unknown[]) {
        const entry = tool as { name?: unknown; access?: unknown } | null;
        if (typeof tool === "string") parsedTools.push({ name: tool, access: "read" });
        else if (typeof entry === "object" && entry !== null && typeof entry.name === "string" && (entry.access === "read" || entry.access === "write" || entry.access === "high")) {
          parsedTools.push({ name: entry.name, access: entry.access });
        } else valid = false;
      }
      if (!valid) continue;
      servers.push({ serverId, tools: parsedTools, fingerprint, confirmedAt });
    }
    return servers;
  } catch {
    return [];
  }
}
