import { filterRunSkills, normalizeRunPolicy, type InstallationRunPolicy } from "../conversations/run-policy.ts";
import type { AgentSkillRef } from "../domain.ts";
import type { CapabilityGrant } from "../grants/model.ts";
import { SkillLibrary } from "./skill-library.ts";
import { GROUP_SKILL_INSTALL_RULE } from "./skill-install-rule.ts";
import { skillLevelRank, type SkillAccess, type SkillAccessLevel } from "./skill-access.ts";

/** Whose skill library a shared skill lives in. Platform = the platform root's library. */
export type SkillOwner = { kind: "platform" } | { kind: "account"; accountId: string };
export type ExtraSkillOrigin = "account_library" | "group_grant";

/** "agent": an Agent-selected skill delivered through the same scope on the executor path (K3); never produced by the resolver. */
export type ExtraSkillRefOrigin = ExtraSkillOrigin | "agent";
export interface ExtraSkillRef { name: string; digest: string; origin: ExtraSkillRefOrigin; owner: SkillOwner; /** Effective access level when known. */ level?: SkillAccessLevel }

/**
 * Trusted run input field (never accepted from an executor or any external caller): skills layered on top of the
 * Agent's own selection. `roots` are the immutable snapshot directories; when absent the in-process RuntimeHost
 * resolves them from `refs` against the owner's library.
 */
export interface ExtraSkillScope { refs: ReadonlyArray<ExtraSkillRef>; roots?: readonly string[] }

/** `level` is the effective access level; entries without one are treated as write. */
export interface LibraryEntryInfo { name: string; digest: string; description: string; level?: SkillAccessLevel; access?: SkillAccess }
export interface OwnerLibrary { owner: SkillOwner; entries: readonly LibraryEntryInfo[] }

export interface ShadowedSkill { name: string; origin: ExtraSkillOrigin; by: "builtin" | "agent" | ExtraSkillOrigin }

export interface ResolveRunSkillScopeInput {
  selection?: InstallationRunPolicy;
  agentSkills: readonly AgentSkillRef[];
  builtinNames: readonly string[];
  /** The Agent owner's library (all entries are visible); null when the owner has none / is not resolvable. */
  ownerLibrary: OwnerLibrary | null;
  /** Active skill-family grants that apply to this run (already filtered by the GrantResolver: audience, epoch, status). */
  groupGrants: readonly CapabilityGrant[];
  /** Trusted host projection for group sources that have no installation grant rows. */
  groupSkillProjection?: { owner: SkillOwner; items: readonly import("../grants/model.ts").GrantItem[]; maxLevel: SkillAccessLevel };
  libraryOf(owner: SkillOwner): readonly LibraryEntryInfo[];
}

export interface ResolvedRunSkillScope {
  /** Null when no library skill is visible. */
  extraSkillScope: ExtraSkillScope | null;
  shadowed: ShadowedSkill[];
  /** The 「SKILL 位置」 section for the run instructions. */
  awareness: string;
  /** Library / group skills of this run that are write or high level, for the run trace and the shared-use record. */
  loadedLevels: Array<{ name: string; level: "write" | "high"; origin: ExtraSkillOrigin }>;
  /** Every library / group skill of this run at any level (entries without a level count as write), for the `skills.levels` trace step. */
  loadedSkills: Array<{ name: string; level: SkillAccessLevel; origin: ExtraSkillOrigin }>;
}

/** A grant without `maxLevel` predates levels and keeps sharing up to write. */
export const grantMaxLevel = (grant: CapabilityGrant): SkillAccessLevel => grant.policy.maxLevel ?? "write";

const sameOwner = (a: SkillOwner, b: SkillOwner): boolean =>
  a.kind === b.kind && (a.kind === "platform" || a.accountId === (b as { accountId: string }).accountId);

/**
 * Design 3.2 order: builtin > agent-selected > owner account library > group grants. The first layer to claim a
 * name wins; later claimants are reported as shadowed. Pure: no I/O besides `libraryOf`.
 */
export function resolveRunSkillScope(input: ResolveRunSkillScopeInput): ResolvedRunSkillScope {
  const builtin = new Set(input.builtinNames);
  const selection = normalizeRunPolicy(input.selection);
  const agentNames = filterRunSkills(input.agentSkills, selection).map((skill) => skill.name);
  const agent = new Set(agentNames);
  const taken = new Map<string, "builtin" | "agent" | ExtraSkillOrigin>();
  for (const name of builtin) taken.set(name, "builtin");
  for (const name of agent) if (!taken.has(name)) taken.set(name, "agent");

  const refs: ExtraSkillRef[] = [];
  const shadowed: ShadowedSkill[] = [];
  const add = (entry: LibraryEntryInfo, origin: ExtraSkillOrigin, owner: SkillOwner): void => {
    if (filterRunSkills([entry], selection).length === 0) return;
    const by = taken.get(entry.name);
    if (by !== undefined) { shadowed.push({ name: entry.name, origin, by }); return; }
    taken.set(entry.name, origin);
    refs.push({ name: entry.name, digest: entry.digest, origin, owner, ...(entry.level === undefined ? {} : { level: entry.level }) });
  };

  if (input.ownerLibrary !== null) {
    for (const entry of [...input.ownerLibrary.entries].sort((a, b) => a.name.localeCompare(b.name))) {
      add(entry, "account_library", input.ownerLibrary.owner);
    }
  }
  const grants = [...input.groupGrants].filter((grant) => grant.family === "skill" && grant.status === "active")
    .sort((a, b) => a.grantId.localeCompare(b.grantId));
  for (const grant of grants) {
    // A grant to the owner's own library adds nothing new beyond the owner layer.
    const library = input.libraryOf(grant.principal);
    const byName = new Map(library.map((entry) => [entry.name, entry]));
    const wanted = grant.items.some((item) => item.kind === "skill_library")
      ? [...library].sort((a, b) => a.name.localeCompare(b.name))
      : grant.items.flatMap((item) => item.kind === "skill" ? [byName.get(item.name)] : [])
        .filter((entry): entry is LibraryEntryInfo => entry !== undefined);
    const ceiling = skillLevelRank(grantMaxLevel(grant));
    for (const entry of wanted) {
      // Above the grant's maxLevel: not shared until the grant is updated and confirmed again.
      if (skillLevelRank(entry.level ?? "write") > ceiling) continue;
      if (refs.some((ref) => ref.name === entry.name && ref.digest === entry.digest && sameOwner(ref.owner, grant.principal))) continue;
      add(entry, "group_grant", grant.principal);
    }
  }
  if (input.groupSkillProjection !== undefined) {
    const projection = input.groupSkillProjection;
    const library = input.libraryOf(projection.owner);
    const byName = new Map(library.map(entry => [entry.name, entry]));
    const wanted = projection.items.some(item => item.kind === "skill_library") ? [...library].sort((a, b) => a.name.localeCompare(b.name))
      : projection.items.flatMap(item => item.kind === "skill" ? [byName.get(item.name)] : []).filter((entry): entry is LibraryEntryInfo => entry !== undefined);
    for (const entry of wanted) if (skillLevelRank(entry.level ?? "write") <= skillLevelRank(projection.maxLevel)) add(entry, "group_grant", projection.owner);
  }

  const description = new Map<string, string>();
  for (const ref of refs) {
    const entry = (ref.origin === "account_library" ? input.ownerLibrary?.entries : input.libraryOf(ref.owner))?.find((e) => e.name === ref.name);
    if (entry !== undefined) description.set(`${ref.origin}:${ref.name}`, entry.description);
  }
  return {
    extraSkillScope: refs.length === 0 ? null : { refs },
    shadowed,
    awareness: skillLocationAwareness({
      agent: agentNames,
      account: refs.filter((ref) => ref.origin === "account_library").map(marked),
      group: refs.filter((ref) => ref.origin === "group_grant").map(marked),
      shadowed,
    }),
    loadedLevels: refs.flatMap((ref) => (ref.level === "write" || ref.level === "high") && ref.origin !== "agent"
      ? [{ name: ref.name, level: ref.level, origin: ref.origin }] : []),
    loadedSkills: refs.flatMap((ref) => ref.origin !== "agent" ? [{ name: ref.name, level: ref.level ?? "write", origin: ref.origin }] : []),
  };
}

const marked = (ref: ExtraSkillRef): string => ref.level === "write" ? `${ref.name}[写]` : ref.level === "high" ? `${ref.name}[高]` : ref.name;

const LAYER_LABEL: Record<ShadowedSkill["by"], string> = {
  builtin: "内置", agent: "Agent 已选", account_library: "账号级库", group_grant: "群共享",
};

export function skillLocationAwareness(input: { agent: readonly string[]; account: readonly string[]; group: readonly string[]; shadowed: readonly ShadowedSkill[] }): string {
  const list = (names: readonly string[]) => names.length === 0 ? "无" : names.join("、");
  return [
    "SKILL 位置",
    `本轮可见的用户技能（按层级，仅列名字）：Agent 已选：${list(input.agent)}；账号级库：${list(input.account)}；群共享：${list(input.group)}。内置说明另行提供，名字保留。`,
    ...(input.shadowed.length === 0 ? [] : [`被同名遮蔽、本轮不可用：${input.shadowed.map((s) => `${s.name}（${LAYER_LABEL[s.origin]}，被${LAYER_LABEL[s.by]}遮蔽）`).join("、")}。`]),
    ...(/\[[写高]\]/u.test([...input.account, ...input.group].join("")) ? ["[写] 表示该技能的步骤可能写文件或执行命令，[高] 表示可能对外发送；技能只是内容，实际能否执行仍由本轮的工具权限和确认决定。"] : []),
    "查找顺序：内置 > Agent 已选 > 所有者账号级库 > 群共享，同名时前者胜出。账号级库对该账号拥有的所有 Agent 自动可见；群共享只在对应群的运行中可见，单聊和其他群看不到。使用共享技能不改变本轮的身份和权限。",
    `安装位置：${GROUP_SKILL_INSTALL_RULE}`,
    "技能的安装方式、可接受的来源和“手工放进文件夹不会加载”的规则见本轮的「技能加载范围」「技能安装」「本轮技能来源」，不在此重复。",
    "新装或变更的技能从下一条消息起生效，本轮不会改变。",
  ].join("\n");
}

export interface MaterializeOptions {
  /** The data root holding `skill-library/` of an owner, or null when this process cannot reach it. */
  dataRootOf(owner: SkillOwner): string | null;
  warn?(message: string): void;
}

/**
 * Resolves each ref to its immutable library snapshot root (strict: the digest must still match). Refs of owners
 * this process cannot reach are dropped with a warning; the returned scope has `roots` set.
 */
export function materializeExtraSkillScope(scope: ExtraSkillScope, options: MaterializeOptions): ExtraSkillScope {
  const kept: ExtraSkillRef[] = [];
  const roots: string[] = [];
  const groups = new Map<string, { owner: SkillOwner; root: string; refs: ExtraSkillRef[] }>();
  for (const ref of scope.refs) {
    const root = options.dataRootOf(ref.owner);
    if (root === null) { options.warn?.(`shared skill ${ref.name} skipped: its library is not reachable from this process`); continue; }
    const key = root;
    const group = groups.get(key) ?? { owner: ref.owner, root, refs: [] };
    group.refs.push(ref); groups.set(key, group);
  }
  for (const group of groups.values()) {
    const resolved = SkillLibrary.open(group.root).scope(group.refs.map((ref) => ref.name));
    for (const ref of group.refs) {
      if (resolved.refs.find((r) => r.name === ref.name)?.digest !== ref.digest) {
        throw new Error(`Shared skill ${ref.name} changed since the run scope was frozen`);
      }
    }
    for (const root of resolved.roots) if (!roots.includes(root)) roots.push(root);
    kept.push(...group.refs);
  }
  return { refs: kept, roots };
}

/** Library entries of an owner as plain facts; an unreadable or absent library is empty. */
export function libraryEntriesAt(dataRoot: string | null): LibraryEntryInfo[] {
  if (dataRoot === null) return [];
  try {
    return SkillLibrary.open(dataRoot).list().map(({ name, digest, description, level }) => ({ name, digest, description, level }));
  } catch { return []; }
}

/** One run's group-shared layer as advisory skill.search candidates (D4). Names are the pinned identities. */
export interface AdvisoryGroupScope { names: readonly string[]; candidates: readonly import("./skill-search.ts").SkillSearchCandidate[] }

/**
 * The group_grant refs of a resolved run scope as search candidates: name/description/digest/level only,
 * never a host path. Account-library and agent-selected refs are excluded — the library layer is fed
 * separately and agent picks are already runtime skills. Null when the run has no group layer.
 */
export function advisoryGroupSearchCandidates(
  scope: ExtraSkillScope | null | undefined,
  entriesOf: (owner: SkillOwner) => readonly LibraryEntryInfo[],
): AdvisoryGroupScope | null {
  return advisoryOriginSearchCandidates(scope, "group_grant", entriesOf);
}

/**
 * The account_library refs of a resolved run scope as search candidates: mirrors {@link advisoryGroupSearchCandidates}
 * so executors running outside an account worker still surface the owner's library in `skill.search`.
 */
export function advisoryLibrarySearchCandidates(
  scope: ExtraSkillScope | null | undefined,
  entriesOf: (owner: SkillOwner) => readonly LibraryEntryInfo[],
): AdvisoryGroupScope | null {
  return advisoryOriginSearchCandidates(scope, "account_library", entriesOf);
}

function advisoryOriginSearchCandidates(
  scope: ExtraSkillScope | null | undefined,
  origin: ExtraSkillOrigin,
  entriesOf: (owner: SkillOwner) => readonly LibraryEntryInfo[],
): AdvisoryGroupScope | null {
  const refs = (scope?.refs ?? []).filter((ref) => ref.origin === origin);
  if (refs.length === 0) return null;
  const candidates = refs.map((ref) => {
    const entry = entriesOf(ref.owner).find((item) => item.name === ref.name);
    return {
      name: ref.name,
      description: entry?.description ?? null,
      digest: ref.digest,
      ...(ref.level === undefined ? {} : { level: ref.level }),
    };
  });
  return { names: refs.map((ref) => ref.name), candidates };
}

/**
 * Attributes registered group scopes to the run being searched: the scope with the highest pinned-name
 * overlap fraction wins (larger scope breaks ties). A run with no overlap — e.g. a single chat — sees no
 * group candidates, so group shares never leak across conversations. Advisory: no match degrades to empty.
 */
export function selectAdvisoryGroupCandidates(
  scopes: readonly AdvisoryGroupScope[],
  introducedNames: readonly string[],
): readonly import("./skill-search.ts").SkillSearchCandidate[] {
  const introduced = new Set(introducedNames);
  let best: AdvisoryGroupScope | null = null;
  let bestFraction = 0;
  for (const scope of scopes) {
    if (scope.names.length === 0) continue;
    const overlap = scope.names.filter((name) => introduced.has(name)).length;
    if (overlap === 0) continue;
    const fraction = overlap / scope.names.length;
    if (fraction > bestFraction || (fraction === bestFraction && best !== null && scope.names.length > best.names.length)) {
      best = scope;
      bestFraction = fraction;
    }
  }
  return best === null ? [] : best.candidates;
}
