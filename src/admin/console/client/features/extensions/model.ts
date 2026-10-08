export interface SkillRef { name: string; digest: string }
export interface Skill extends SkillRef { description: string }
export interface SkillAgent { agentId: string; displayName: string; kind: "local" | "qca" | "a2a"; revision: number; skills: SkillRef[] }
export interface Catalog { skills: Skill[]; selected: SkillRef[] }
function record(value: unknown): Record<string, unknown> { if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid response"); return value as Record<string, unknown>; }
function text(value: unknown): string { if (typeof value !== "string") throw new Error("Invalid string"); return value; }
function array<T>(value: unknown, parse: (v: unknown) => T): T[] { if (!Array.isArray(value)) throw new Error("Invalid array"); return value.map(parse); }
export function parseRef(value: unknown): SkillRef { const r = record(value), name = text(r.name), digest = text(r.digest); if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name) || name.length > 128 || !/^[0-9a-f]{64}$/u.test(digest)) throw new Error("Invalid skill reference"); return { name, digest }; }
export function parseSkill(value: unknown): Skill { return { ...parseRef(value), description: text(record(value).description) }; }
export function parseAgent(value: unknown): SkillAgent { const r = record(value); if (r.kind !== "local" && r.kind !== "qca" && r.kind !== "a2a" || typeof r.revision !== "number" || !Number.isInteger(r.revision) || r.revision < 1) throw new Error("Invalid agent"); return { agentId: text(r.agentId), displayName: text(r.displayName), kind: r.kind, revision: r.revision, skills: array(r.skills, parseRef) }; }
export function parseAgents(value: unknown): SkillAgent[] { return array(value, parseAgent); }
export function parseCatalog(value: unknown): Catalog { const r = record(value); return { skills: array(r.skills, parseSkill), selected: array(r.selected, parseRef) }; }
export function parseInstalled(value: unknown): Skill { return parseSkill(record(value).installed); }
export function parseRemoved(value: unknown): void { if (record(value).removed !== true) throw new Error("Removal not confirmed"); }
export function isConflict(error: unknown): boolean { return !!error && typeof error === "object" && "status" in error && error.status === 409; }
export function sameRefs(a: SkillRef[], b: SkillRef[]): boolean { return a.length === b.length && a.every(item => b.some(other => item.name === other.name && item.digest === other.digest)); }
export function validSource(source: string): boolean { return source.startsWith("/") && source.length <= 4096 && !/[\u0000-\u001f\u007f\\]/u.test(source) && !source.split("/").includes(".."); }
