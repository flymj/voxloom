import { clusterLiveRecords } from "../../node_modules/@aerie/agent-core/src/memory-port/consolidation.ts";
import type { MemoryRecord } from "../../node_modules/@aerie/agent-core/src/memory-port/types.ts";
import { secretRules, type MemoryEntry } from "../knowledge/memory-lifecycle.ts";

/**
 * P2-4 procedure -> skill. Dream turns a recurring procedure (>= 3 near-duplicate active `procedure` facts of one personal store)
 * into a SKILL.md draft for the owner to adopt. Pure functions: clustering reuses the Runtime's `clusterLiveRecords`; the template is
 * the host's (the model may only reword the steps). Nothing here installs anything.
 */

export const SKILL_CANDIDATE_MIN_FACTS = 3;
/** At most this many new drafts per store and day, and this many pending drafts in all. */
export const SKILL_CANDIDATES_PER_DAY = 2;
export const SKILL_CANDIDATES_PENDING_MAX = 10;
export const SKILL_BODY_MAX = 8_000;

export interface SkillDraft {
  name: string;
  description: string;
  /** The SKILL.md body (without frontmatter). */
  body: string;
  sourceIds: string[];
  /** Entries the draft quotes, oldest first. */
  steps: string[];
  shortCodes: string[];
}

function toRecord(entry: MemoryEntry): MemoryRecord {
  return {
    id: entry.candidateId, scope: "profile", kind: "procedure", content: entry.content, status: "active",
    createdAt: new Date(entry.createdAt).toISOString(), updatedAt: new Date(entry.updatedAt).toISOString(), metadata: {},
  } as MemoryRecord;
}

/** Clusters of >= 3 active, non-sensitive, unexpired procedure facts, largest first. */
export function planSkillClusters(entries: readonly MemoryEntry[], now: number): MemoryEntry[][] {
  const eligible = entries.filter(e => e.status === "active" && e.factType === "procedure" && !e.sensitive
    && (e.validUntil === null || e.validUntil > now) && (e.expiresAt === null || e.expiresAt > now));
  const byId = new Map(eligible.map(e => [e.candidateId, e]));
  return clusterLiveRecords(eligible.map(toRecord))
    .map(records => records.map(r => byId.get(r.id)!))
    .filter(cluster => cluster.length >= SKILL_CANDIDATE_MIN_FACTS)
    .sort((a, b) => b.length - a.length || a[0]!.candidateId.localeCompare(b[0]!.candidateId));
}

function slugOf(text: string, seed: string): string {
  const words = text.normalize("NFKC").toLowerCase().match(/[a-z0-9]+/gu) ?? [];
  const slug = words.slice(0, 4).join("-").slice(0, 32).replace(/-+$/u, "");
  return slug.length >= 3 ? `memory-${slug}` : `memory-procedure-${seed.replace(/[^a-f0-9]/giu, "").slice(0, 8).toLowerCase() || "draft"}`;
}

const oneLine = (text: string, max: number): string => Array.from(text.replace(/\s+/gu, " ").trim()).slice(0, max).join("");

/** The host template. `steps` defaults to the facts' own statements, de-duplicated, oldest first; a model polish may replace them. */
export function buildSkillDraft(cluster: readonly MemoryEntry[], polishedSteps?: readonly string[]): SkillDraft {
  const ordered = [...cluster].sort((a, b) => a.createdAt - b.createdAt || a.candidateId.localeCompare(b.candidateId));
  const seen = new Set<string>();
  const raw = ordered.map(e => oneLine(e.content, 400)).filter(text => { const key = text.toLowerCase(); if (seen.has(key)) return false; seen.add(key); return true; });
  const steps = (polishedSteps !== undefined && polishedSteps.length > 0 ? polishedSteps : raw).map(step => oneLine(step, 400)).filter(step => step !== "");
  const title = oneLine(ordered[ordered.length - 1]!.title || raw[0] || "常用做法", 40);
  const name = slugOf(raw.join(" "), ordered[0]!.candidateId + ordered[0]!.statementDigest);
  const description = `你多次提到的做法：${oneLine(raw[0] ?? title, 80)}。需要时按下面的步骤执行。`;
  const shortCodes = ordered.map(e => e.shortCode);
  const body = [
    `# ${title}`, "",
    "以下步骤整理自你在对话中多次提到的做法，由 Dream 生成草稿；采纳前请检查，必要时修改。", "",
    "## 步骤", "",
    ...steps.map((step, index) => `${index + 1}. ${step}`), "",
    "## 来源", "",
    `来自个人记忆条目：${shortCodes.map(code => `#${code}`).join("、")}`, "",
  ].join("\n");
  return { name, description, body: body.slice(0, SKILL_BODY_MAX), sourceIds: ordered.map(e => e.candidateId), steps, shortCodes };
}

/** The complete SKILL.md of a stored draft: frontmatter from the host template (access level read), then the body. */
export function skillMarkdown(candidate: { name: string; description: string; body: string }): string {
  return ["---", `name: ${candidate.name}`, `description: ${JSON.stringify(oneLine(candidate.description, 300))}`, "voxloom-access: read", "---", "", candidate.body.trimEnd(), ""].join("\n");
}

/** A draft may be stored only when neither it nor its frontmatter carries a credential-like string. */
export function skillTextHasSecret(text: string): boolean {
  return secretRules(text, text).length > 0;
}

/** Model polish prompt: rewording only; the answer is a numbered list that {@link parsePolishedSteps} validates. */
export function polishMessages(cluster: readonly MemoryEntry[]): { system: string; user: string } {
  return {
    system: "你整理用户重复提到的做法。把给定的几条相近的步骤说明合并成一个简洁的、按顺序的步骤清单，保持用户原来的语言和事实，不要添加新的步骤、命令、路径或凭证。只输出编号清单，每行一步（`1. …`），不要其他文字。",
    user: cluster.map((e, index) => `${index + 1}) ${oneLine(e.content, 400)}`).join("\n"),
  };
}

export function parsePolishedSteps(text: string): string[] | null {
  const steps = text.split(/\r?\n/u).map(line => /^\s*\d+[.)、]\s*(.+?)\s*$/u.exec(line)?.[1]).filter((step): step is string => step !== undefined && step !== "");
  if (steps.length === 0 || steps.length > 12) return null;
  if (steps.some(step => step.startsWith("---") || skillTextHasSecret(step))) return null;
  return steps;
}
