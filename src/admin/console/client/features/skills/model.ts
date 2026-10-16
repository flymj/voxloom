/** Wire parsing and pure helpers for the Skill page (slice U4). Everything here is tolerant: a malformed entry is dropped. */
export type Level = "read" | "write" | "high";
const RANK: Record<Level, number> = { read: 0, write: 1, high: 2 };
export const LEVEL_TEXT: Record<Level, string> = { read: "读", write: "写", high: "高风险" };
export const levelRank = (level: Level): number => RANK[level];
export const isLevel = (value: unknown): value is Level => value === "read" || value === "write" || value === "high";
const text = (value: unknown): string => typeof value === "string" ? value : "";
const obj = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const arr = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

export interface AccessView { declared: Level | null; detectedLevel: Level; evidence: string[]; override: Level | null; effective: Level }
export interface SkillRow {
  id: string; kind: "library" | "agent"; name: string; digest: string; description: string;
  level: Level; access: AccessView | null; sourceKind: string; sourceDisplay: string; installedAt: string | null;
  updateAvailable: boolean | null; agentId: string | null; agentName: string | null; enabled: boolean;
}
export interface SharedGrant { grantId: string; installationId: string; label: string; names: string[]; all: boolean }
export interface EffectiveSet { agentId: string; visible: Array<{ name: string; origin: string; level: Level | null }>; shadowed: Array<{ name: string; origin: string; by: string }> }
export interface Overview {
  owner: string; rows: SkillRow[]; agents: Array<{ agentId: string; displayName: string }>;
  shared: SharedGrant[]; effective: EffectiveSet[]; agentsUnavailable: boolean; sharedUnavailable: boolean;
}

export function parseAccess(value: unknown): AccessView | null {
  const raw = obj(value);
  if (!isLevel(raw.effective)) return null;
  const detected = obj(raw.detected);
  return {
    declared: isLevel(raw.declared) ? raw.declared : null, detectedLevel: isLevel(detected.level) ? detected.level : "read",
    evidence: arr(detected.evidence).filter((item): item is string => typeof item === "string").slice(0, 50),
    override: isLevel(raw.override) ? raw.override : null, effective: raw.effective,
  };
}
const levelOf = (raw: Record<string, unknown>, access: AccessView | null): Level => isLevel(raw.level) ? raw.level : access?.effective ?? "write";

export function parseOverview(value: unknown): Overview {
  const root = obj(value);
  const rows: SkillRow[] = [];
  for (const item of arr(root.library)) {
    const raw = obj(item);
    if (!text(raw.name)) continue;
    const source = obj(raw.source), access = parseAccess(raw.access);
    rows.push({
      id: "lib:" + text(raw.name), kind: "library", name: text(raw.name), digest: text(raw.digest), description: text(raw.description),
      level: levelOf(raw, access), access, sourceKind: text(source.kind), sourceDisplay: text(source.display), installedAt: text(raw.installedAt) || null,
      updateAvailable: raw.updateAvailable === true ? true : raw.updateAvailable === false ? false : null, agentId: null, agentName: null, enabled: true,
    });
  }
  const agents: Overview["agents"] = [];
  for (const item of arr(root.agents)) {
    const agent = obj(item);
    if (!text(agent.agentId)) continue;
    const displayName = text(agent.displayName) || text(agent.agentId);
    agents.push({ agentId: text(agent.agentId), displayName });
    for (const installed of arr(agent.installed)) {
      const raw = obj(installed);
      if (!text(raw.name)) continue;
      const access = parseAccess(raw.access);
      rows.push({
        id: "agent:" + text(agent.agentId) + ":" + text(raw.name), kind: "agent", name: text(raw.name), digest: text(raw.digest), description: text(raw.description),
        level: levelOf(raw, access), access, sourceKind: "agent", sourceDisplay: "Agent 专属", installedAt: null,
        updateAvailable: null, agentId: text(agent.agentId), agentName: displayName, enabled: raw.enabled === true,
      });
    }
  }
  const shared: SharedGrant[] = [];
  for (const item of arr(root.shared)) {
    const raw = obj(item);
    if (!text(raw.grantId)) continue;
    const items = arr(raw.items).map(obj);
    shared.push({
      grantId: text(raw.grantId), installationId: text(raw.installationId), label: text(raw.label) || text(raw.installationId),
      names: items.filter(it => text(it.kind) === "skill" && text(it.name)).map(it => text(it.name)), all: items.some(it => text(it.kind) === "skill_library"),
    });
  }
  const effective: EffectiveSet[] = arr(root.effective).map(obj).filter(raw => text(raw.agentId)).map(raw => ({
    agentId: text(raw.agentId),
    visible: arr(raw.visible).map(obj).filter(v => text(v.name)).map(v => ({ name: text(v.name), origin: text(v.origin), level: isLevel(v.level) ? v.level : null })),
    shadowed: arr(raw.shadowed).map(obj).filter(v => text(v.name)).map(v => ({ name: text(v.name), origin: text(v.origin), by: text(v.by) })),
  }));
  return { owner: text(root.owner), rows, agents, shared, effective, agentsUnavailable: root.agentsUnavailable === true, sharedUnavailable: root.sharedUnavailable === true };
}

/** Groups that receive this library Skill (by name, or the whole library). */
export function sharedWith(overview: Overview, row: SkillRow): SharedGrant[] {
  return row.kind === "library" ? overview.shared.filter(grant => grant.all || grant.names.includes(row.name)) : [];
}
/** Agents whose Agent-level Skill of the same name hides a library Skill. */
export function shadowedBy(overview: Overview, row: SkillRow): string[] {
  if (row.kind !== "library") return [];
  const agents = new Map(overview.agents.map(agent => [agent.agentId, agent.displayName]));
  return overview.effective.filter(set => set.shadowed.some(item => item.name === row.name && item.origin === "account_library")).map(set => agents.get(set.agentId) ?? set.agentId);
}
/** Agents that can use a library Skill (not shadowed). */
export function visibleTo(overview: Overview, row: SkillRow): string[] {
  if (row.kind !== "library") return row.enabled && row.agentName ? [row.agentName] : [];
  const agents = new Map(overview.agents.map(agent => [agent.agentId, agent.displayName]));
  return overview.effective.filter(set => set.visible.some(item => item.name === row.name && item.origin === "account_library")).map(set => agents.get(set.agentId) ?? set.agentId);
}

/** The 「可用于」 cell: text plus whether it needs attention (⚠). */
export function availability(overview: Overview, row: SkillRow): { text: string; warn: boolean } {
  if (row.kind === "agent") return row.enabled ? { text: row.agentName ?? "", warn: false } : { text: "未启用 ⚠", warn: true };
  const groups = sharedWith(overview, row).length;
  const parts: string[] = [];
  let warn = false;
  const shadowed = shadowedBy(overview, row).length;
  if (overview.agentsUnavailable || overview.agents.length === 0) parts.push("全部 Agent");
  else if (shadowed >= overview.agents.length) { parts.push("被遮蔽 ⚠"); warn = true; }
  else if (shadowed > 0) { parts.push(`全部 Agent（${shadowed} 个被遮蔽 ⚠）`); warn = true; }
  else parts.push("全部 Agent");
  if (groups > 0) parts.push(`共享给 ${groups} 个群`);
  return { text: parts.join(" · "), warn };
}

export function counts(overview: Overview): { library: number; agent: number; enabled: number; groups: number } {
  const agentRows = overview.rows.filter(row => row.kind === "agent");
  return { library: overview.rows.length - agentRows.length, agent: agentRows.length, enabled: agentRows.filter(row => row.enabled).length, groups: overview.shared.length };
}
export const subtitleOf = (overview: Overview, libraryLabel = "账号库"): string => {
  const c = counts(overview);
  return `${libraryLabel} ${c.library} · Agent 专属 ${c.agent}（已启用 ${c.enabled}） · 共享给群 ${c.groups}`;
};

export const shortDigest = (digest: string): string => digest.slice(0, 7);
export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

export interface PreviewSkill {
  path: string; name: string; digest: string; description: string; sizeBytes: number; files: number; valid: boolean; problem: string;
  conflict: { where: string; digest: string } | null; level: Level;
}
export interface Preview {
  token: string; expiresAt: string;
  source: { kind: string; repo: string; url: string; ref: string; commit: string; sha256: string };
  skills: PreviewSkill[];
}
export function parsePreview(value: unknown): Preview | null {
  const root = obj(value);
  if (!text(root.token)) return null;
  const source = obj(root.source);
  const skills: PreviewSkill[] = [];
  for (const item of arr(root.skills)) {
    const raw = obj(item);
    if (!text(raw.path) && !text(raw.name)) continue;
    const conflict = raw.conflict === null || raw.conflict === undefined ? null : { where: text(obj(raw.conflict).where), digest: text(obj(raw.conflict).digest) };
    skills.push({
      path: text(raw.path), name: text(raw.name), digest: text(raw.digest), description: text(raw.description),
      sizeBytes: typeof raw.sizeBytes === "number" ? raw.sizeBytes : 0, files: typeof raw.files === "number" ? raw.files : 0,
      valid: raw.valid === true, problem: text(raw.problem), conflict, level: isLevel(raw.level) ? raw.level : "write",
    });
  }
  return {
    token: text(root.token), expiresAt: text(root.expiresAt),
    source: { kind: text(source.kind), repo: text(source.repo), url: text(source.url), ref: text(source.ref), commit: text(source.commit), sha256: text(source.sha256) },
    skills,
  };
}
export function sourceSummary(source: Preview["source"]): string {
  const stripped = (value: string) => value.replace(/^[a-z+]+:\/\//iu, "").replace(/[?#].*$/u, "").replace(/\.git$/u, "");
  if (source.kind === "git") return `Git 仓库 ${stripped(source.repo)}${source.ref ? " · " + source.ref : ""}${source.commit ? " · " + shortDigest(source.commit) : ""}`;
  if (source.kind === "archive") return `压缩包 ${stripped(source.url)}${source.sha256 ? " · " + shortDigest(source.sha256) : ""}`;
  if (source.kind === "raw") return `SKILL.md 文件 ${stripped(source.url)}${source.sha256 ? " · " + shortDigest(source.sha256) : ""}`;
  if (source.kind === "upload") return "上传的文件";
  return "本地目录";
}

export interface InstallResult { installed: Array<{ name: string; digest: string; level: Level | null }>; failures: Array<{ name: string; path: string; code: string | null; message: string }> }
export function parseInstallResult(value: unknown): InstallResult {
  const root = obj(value);
  const entries = arr(root.entries).length ? arr(root.entries) : root.entry ? [root.entry] : [];
  return {
    installed: entries.map(obj).filter(raw => text(raw.name)).map(raw => ({ name: text(raw.name), digest: text(raw.digest), level: isLevel(raw.level) ? raw.level : null })),
    failures: arr(root.failures).map(obj).map(raw => ({ name: text(raw.name), path: text(raw.path), code: text(raw.code) || null, message: text(raw.message) })),
  };
}

/** What a pasted link already says: a tree/blob URL carries ref and sub-path; archives and raw files take neither. */
export function detectLink(raw: string): { kind: "ref"; hint: string } | { kind: "fixed"; hint: string } | null {
  const value = raw.trim();
  if (!/^https?:\/\//iu.test(value)) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  const path = url.pathname;
  const marker = /\/(?:-\/)?(tree|blob)\/(.+)$/u.exec(path);
  if (marker) {
    const rest = decodeURIComponent(marker[2]!).replace(/\/+$/u, "");
    const slash = rest.indexOf("/");
    return { kind: "ref", hint: slash < 0 ? `已从链接识别：${rest}` : `已从链接识别：${rest.slice(0, slash)} / ${rest.slice(slash + 1)}` };
  }
  if (/\.(?:zip|tgz|tar\.gz)$/iu.test(path)) return { kind: "fixed", hint: "已从链接识别：压缩包" };
  if (/(?:^|\/)SKILL\.md$/u.test(path)) return { kind: "fixed", hint: "已从链接识别：SKILL.md 文件" };
  return null;
}
