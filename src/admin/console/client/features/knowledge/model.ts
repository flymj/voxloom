import type { ConversationInstallation } from "../../../../../domain.ts";

export interface Kb { kbId: string; name: string; path: string; state: string; queryable: boolean; docs: number; recipe: string }
export interface Release { buildId: string; releaseDir: string; createdAt: string }
export type Installation = Pick<ConversationInstallation, "installationId" | "conversationId" | "state">;
export interface Bundle { bundleId: string; label: string; buildId: string; releaseDigest: string; active: boolean; status: string; revision: number; segmentCount: number; importedAt: number }
export interface Candidate { candidateId: string; title: string; content: string; kind: string; status: string; revision: number; sourceMessageIds: string[]; sourceRuntimeRunId: string; createdAt: number }
export interface Knowledge { installationId: string; staticBundles: Bundle[]; dynamicCandidates: Candidate[] }
function object(value: unknown): Record<string, unknown> { if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid response"); return value as Record<string, unknown>; }
function text(value: unknown): string { if (typeof value !== "string") throw new Error("Invalid text"); return value; }
function number(value: unknown): number { if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Invalid number"); return value; }
function revision(value: unknown): number { const n = number(value); if (!Number.isInteger(n) || n < 1) throw new Error("Invalid revision"); return n; }
function bool(value: unknown): boolean { if (typeof value !== "boolean") throw new Error("Invalid boolean"); return value; }
function array<T>(value: unknown, parse: (value: unknown) => T): T[] { if (!Array.isArray(value)) throw new Error("Invalid list"); return value.map(parse); }
export function parseKbs(value: unknown): Kb[] { return array(object(value).kbs, v => { const r = object(v); return { kbId: text(r.kbId), name: text(r.name), path: text(r.path), state: text(r.state), queryable: bool(r.queryable), docs: number(r.docs), recipe: text(r.recipe) }; }); }
export function parseReleases(value: unknown): Release[] { return array(value, v => { const r = object(v); return { buildId: text(r.buildId), releaseDir: text(r.releaseDir), createdAt: text(r.createdAt) }; }); }
export function parseInstallations(value: unknown): Installation[] {
  return array(value, v => {
    const r = object(v), state = text(r.state);
    if (state !== "active" && state !== "paused" && state !== "unbound_retained") throw new Error("Invalid installation state");
    return { installationId: text(r.installationId), conversationId: text(r.conversationId), state };
  });
}
export function parseBundle(value: unknown): Bundle { const r = object(value); return { bundleId: text(r.bundleId), label: text(r.label), buildId: text(r.buildId), releaseDigest: text(r.releaseDigest), active: bool(r.active), status: text(r.status), revision: revision(r.revision), segmentCount: number(r.segmentCount), importedAt: number(r.importedAt) }; }
export function parseCandidate(value: unknown): Candidate { const r = object(value); if (!["pending", "active", "rejected"].includes(text(r.status))) throw new Error("Invalid candidate state"); return { candidateId: text(r.candidateId), title: text(r.title), content: text(r.content), kind: text(r.kind), status: text(r.status), revision: revision(r.revision), sourceMessageIds: array(r.sourceMessageIds, text), sourceRuntimeRunId: text(r.sourceRuntimeRunId), createdAt: number(r.createdAt) }; }
export function parseKnowledge(value: unknown, id: string): Knowledge { const r = object(value); if (r.installationId !== id) throw new Error("Wrong installation"); return { installationId: id, staticBundles: array(r.staticBundles, parseBundle), dynamicCandidates: array(r.dynamicCandidates, parseCandidate) }; }
export function parseAnswer(value: unknown, kb: string, question: string): string { const r = object(value); if (r.kb !== kb || r.question !== question) throw new Error("Wrong query response"); return text(r.markdown); }
export function parseReachable(value: unknown): boolean { return bool(object(value).reachable); }
export function validReleasePath(value: string): boolean { return value.startsWith("/") && value.length <= 4096 && !/[\u0000-\u001f\u007f\\]/u.test(value) && !value.split("/").includes(".."); }
export function isConflict(error: unknown): boolean { return !!error && typeof error === "object" && "status" in error && error.status === 409; }
// Never turn service-supplied URLs into links, and never print inline authentication.
export function safeText(value: string): string { return value.replace(/https?:\/\/[^\s<>\])]+/giu, url => /\/\/[^/]*@|[?&](?:token|key|api_key|access_token|authorization|secret|password|signature)=/iu.test(url) ? "[认证地址已隐藏]" : url); }
