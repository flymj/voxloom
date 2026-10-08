import { parseRef, type Skill, type SkillRef } from "./model.ts";

// Wire DTOs intentionally contain no absolute server filesystem paths.
export type SkillCatalogStatus = "ready" | "empty" | "missing" | "unreadable";
export interface SkillCatalogRoot { id: string; label: string; status: SkillCatalogStatus; configured?: boolean }
export interface SkillCatalogRootsResult { roots: SkillCatalogRoot[] }
export interface SkillCatalogPluginRef { id: string; label: string; relativePath: string }
export interface SkillCatalogPlugin extends SkillCatalogPluginRef { rootId: string; complete: boolean; entryIds: string[] }
export interface SkillCatalogSource { id: string; rootId: string; relativePath: string; plugin?: SkillCatalogPluginRef }
export type SkillCatalogEntry = SkillCatalogSource & ({ status: "valid"; name: string; description: string; digest: string } | { status: "invalid"; reason: string });
export type ValidSkillEntry = Extract<SkillCatalogEntry, { status: "valid" }>;
export interface SkillCatalogResult { rootId: string; relativePath: string; status: SkillCatalogStatus; complete: boolean; reason?: string }
export interface SkillCatalogBrowseResult extends SkillCatalogResult { directories: Array<{ name: string; relativePath: string }> }
export interface SkillCatalogScanResult extends SkillCatalogResult { entries: SkillCatalogEntry[]; plugins: SkillCatalogPlugin[]; discoveredCount: number }
export interface AgentSkillSourceSelection { rootId: string; relativePath: string; digest: string }
export interface AgentSkillApplyInput { expectedRevision: number; sources: AgentSkillSourceSelection[]; retained: SkillRef[]; replaceNames?: string[] }
export interface AgentSkillApplyResult { agentId: string; revision: number; skills: SkillRef[]; installed: SkillRef[]; reused: SkillRef[] }
export interface AgentSkillInstalled extends Skill { source: string; path: string }
export interface AgentSkillsResult { skills: AgentSkillInstalled[]; selected: SkillRef[] }
export type AgentSkillCatalogErrorCode = "invalid_request" | "agent_not_found" | "local_skills_unsupported" | "source_denied" | "source_unavailable" | "source_changed" | "skill_conflict" | "skill_limit" | "overwrite_required" | "retained_invalid" | "inspection_limit" | "request_cancelled" | "prepare_failed" | "install_failed" | "scope_invalid" | "revision_conflict" | "apply_failed";
export interface AgentSkillCatalogErrorBody { code: AgentSkillCatalogErrorCode; message: string; draftPreserved: true; selectionChanged: false; installedUnselected: SkillRef[]; currentRevision?: number }
export interface RetainedSkillSelection extends Skill { kind: "retained" }
export interface SourceSkillSelection extends Skill, AgentSkillSourceSelection {
  kind: "source"; plugin?: SkillCatalogPluginRef;
  sourceState: "current" | "changed" | "missing" | "unverified";
  latest?: ValidSkillEntry;
}
export interface SkillSelectionDraft { retained: RetainedSkillSelection[]; sources: SourceSkillSelection[] }
export interface SkillPickerValue { retained: SkillRef[]; sources: AgentSkillSourceSelection[]; skills: SkillRef[] }
export interface SkillPickerState { dirty: boolean; busy: boolean; valid: boolean; issues: string[] }

function record(v: unknown): Record<string, unknown> { if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Invalid catalog"); return v as Record<string, unknown>; }
function text(v: unknown): string { if (typeof v !== "string") throw new Error("Invalid catalog text"); return v; }
function bool(v: unknown): boolean { if (typeof v !== "boolean") throw new Error("Invalid completeness"); return v; }
function list<T>(v: unknown, fn: (v: unknown) => T): T[] { if (!Array.isArray(v)) throw new Error("Invalid catalog list"); return v.map(fn); }
function status(v: unknown): SkillCatalogStatus { if (v !== "ready" && v !== "empty" && v !== "missing" && v !== "unreadable") throw new Error("Invalid catalog status"); return v; }
function path(v: unknown): string { const s = text(v); if (s.length > 4096 || s.startsWith("/") || /^[A-Za-z]:/u.test(s) || /[\\\u0000-\u001f\u007f]/u.test(s) || s !== "" && s.split("/").some(p => !p || p === "." || p === "..")) throw new Error("Invalid relative path"); return s; }
function pluginRef(v: unknown): SkillCatalogPluginRef { const r = record(v); return { id: text(r.id), label: text(r.label), relativePath: path(r.relativePath) }; }
function source(v: unknown): SkillCatalogSource { const r = record(v); return { id: text(r.id), rootId: text(r.rootId), relativePath: path(r.relativePath), ...(r.plugin === undefined ? {} : { plugin: pluginRef(r.plugin) }) }; }
function result(v: unknown): SkillCatalogResult { const r = record(v); return { rootId: text(r.rootId), relativePath: path(r.relativePath), status: status(r.status), complete: bool(r.complete), ...(r.reason === undefined ? {} : { reason: text(r.reason) }) }; }
function entry(v: unknown): SkillCatalogEntry { const r = record(v), s = source(v); if (r.status === "valid") return { ...s, ...parseRef(r), status: "valid", description: text(r.description) }; if (r.status === "invalid") return { ...s, status: "invalid", reason: text(r.reason) }; throw new Error("Invalid entry"); }
export function parseRoots(v: unknown): SkillCatalogRoot[] { return list(record(v).roots, v => { const r = record(v); return { id: text(r.id), label: text(r.label), status: status(r.status), ...(r.source === "configured" ? { configured: true } : {}) }; }); }
export function parseBrowse(v: unknown): SkillCatalogBrowseResult { return { ...result(v), directories: list(record(v).directories, v => { const r = record(v); return { name: text(r.name), relativePath: path(r.relativePath) }; }) }; }
export function parseScan(v: unknown): SkillCatalogScanResult {
  const r = record(v), count = r.discoveredCount;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) throw new Error("Invalid count");
  const scan = { ...result(v), entries: list(r.entries, entry), plugins: list(r.plugins, v => { const p = record(v); return { ...pluginRef(v), rootId: text(p.rootId), complete: bool(p.complete), entryIds: list(p.entryIds, text) }; }), discoveredCount: count };
  if (new Set(scan.entries.map(e => e.id)).size !== scan.entries.length || new Set(scan.plugins.map(p => p.id)).size !== scan.plugins.length || scan.entries.some(e => e.rootId !== scan.rootId || !covers(scan.relativePath, e.relativePath)) || scan.plugins.some(p => p.rootId !== scan.rootId)) throw new Error("Inconsistent catalog");
  // The picker never sends a query: a count mismatch means coverage is unknown.
  if (scan.discoveredCount !== scan.entries.length) scan.complete = false;
  return scan;
}
export function parseApply(v: unknown): AgentSkillApplyResult { const r = record(v); if (typeof r.revision !== "number" || !Number.isSafeInteger(r.revision) || r.revision < 1) throw new Error("Invalid revision"); return { agentId: text(r.agentId), revision: r.revision, skills: list(r.skills, parseRef), installed: list(r.installed, parseRef), reused: list(r.reused, parseRef) }; }
export function refKey(ref: SkillRef): string { return ref.name + ":" + ref.digest; }
export function covers(parent: string, child: string): boolean { return !parent || child === parent || child.startsWith(parent + "/"); }
export function selectionValue(draft: SkillSelectionDraft): SkillPickerValue {
  const seen = new Set<string>(), retained: SkillRef[] = [], sources: AgentSkillSourceSelection[] = [], skills: SkillRef[] = [];
  for (const item of [...draft.retained, ...draft.sources]) {
    const key = refKey(item); if (seen.has(key)) continue; seen.add(key);
    const ref = { name: item.name, digest: item.digest }; skills.push(ref);
    if (item.kind === "retained") retained.push(ref); else sources.push({ rootId: item.rootId, relativePath: item.relativePath, digest: item.digest });
  }
  return { retained, sources, skills };
}
export function selectionIssues(draft: SkillSelectionDraft): string[] {
  const refs = selectionValue(draft).skills, issues: string[] = [], names = new Set<string>();
  for (const ref of refs) { if (names.has(ref.name)) issues.push(ref.name + "：同名不同摘要，请只保留一个版本。"); names.add(ref.name); }
  if (refs.length > 64) issues.push("最多 64 个 Skill；当前 " + refs.length + " 个。");
  for (const s of draft.sources) if (s.sourceState !== "current") issues.push(s.name + "：" + ({ changed: "来源已变化，请明确采用新摘要或取消选择。", missing: "来源已缺失，请取消选择或恢复来源后刷新。", unverified: "来源未确认，请刷新或取消选择。" }[s.sourceState]));
  return issues;
}
