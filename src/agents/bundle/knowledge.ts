/**
 * Knowledge in a portable bundle: descriptions of the Agent's OWN knowledge bases, never content and never a reference
 * that means something on another installation (no `p:` / `u:` / `s:` refs; the kbId is a label only). The DingTalk link
 * set comes from the KB-create job store when a job produced the base (`jobsForKb`); uploads keep only their kind.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import { parseKbRef, isBareKbId } from "../../knowledge/kb-ref.ts";
import { KbCreateStore } from "../../knowledge/kb-create/store.ts";
import type { BundleKnowledge } from "./format.ts";

export interface KnowledgeJobRow { sourceKind: "upload" | "dingtalk"; sourceSpec: unknown }
export interface KnowledgeSources {
  /** The visible-knowledge view of the owner's own bases. Rejects when knowledge is unavailable. */
  listOwnKbs(accountId: string): Promise<Array<{ kbId: string; name: string }>>;
  /** KB-create jobs that built or extended this base, oldest first. */
  jobsForKb(accountId: string, kbId: string): KnowledgeJobRow[];
}

/** The root-level job store, opened only when it exists (describing never creates it). */
export function kbJobSource(platformRoot: string): KnowledgeSources["jobsForKb"] {
  return (accountId, kbId) => {
    const file = join(platformRoot, "knowledge-imports", "jobs.sqlite");
    if (!existsSync(file)) return [];
    const store = KbCreateStore.open(file);
    try { return store.jobsForKb(accountId, kbId).map(job => ({ sourceKind: job.sourceKind, sourceSpec: job.sourceSpec })); } finally { store.close(); }
  };
}

const strings = (value: unknown, max: number): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length <= 2048).slice(0, max) : [];

export async function describeKnowledge(
  sources: KnowledgeSources, accountId: string, kbRefs: readonly string[],
): Promise<{ bases: BundleKnowledge["bases"]; warnings: string[] }> {
  const own = kbRefs.filter(ref => parseKbRef(ref)?.sourceId === "self" && isBareKbId(ref));
  if (own.length === 0) return { bases: [], warnings: [] };
  const warnings: string[] = [];
  let names = new Map<string, string>();
  try { names = new Map((await sources.listOwnKbs(accountId)).map(kb => [kb.kbId, kb.name])); } catch { warnings.push("knowledge_names_unavailable"); }
  const bases: BundleKnowledge["bases"] = [];
  for (const kbId of own.slice(0, 64)) {
    let jobs: KnowledgeJobRow[] = [];
    try { jobs = sources.jobsForKb(accountId, kbId); } catch { /* an unreadable job store describes the base as unknown */ }
    const dingtalk = jobs.filter(job => job.sourceKind === "dingtalk");
    const links: string[] = [];
    const exclude: string[] = [];
    for (const job of dingtalk) {
      const spec = job.sourceSpec as { links?: unknown; excludeNodeIds?: unknown } | null;
      for (const link of strings(spec?.links, 200)) if (!links.includes(link)) links.push(link);
      for (const id of strings(spec?.excludeNodeIds, 5_000)) if (!exclude.includes(id)) exclude.push(id);
    }
    const source = dingtalk.length > 0 ? "dingtalk" : jobs.length > 0 ? "upload" : "unknown";
    bases.push({
      name: (names.get(kbId) ?? kbId).slice(0, 200), kbId, source,
      ...(source === "dingtalk" ? { dingtalk: { links: links.slice(0, 200), excludeNodeIds: exclude.slice(0, 5_000) } } : {}),
    });
  }
  return { bases, warnings };
}
