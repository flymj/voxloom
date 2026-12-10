import { AgentApiError } from "./errors.ts";

/** A binding to an external DingTalk conversation through the owner's managed DWS identity. */
export interface DutyGroup {
  id: string;
  name: string;
  enabled: boolean;
  revision: number;
  instructions: string;
  aliasOverride: string[] | null;
  triggerAliases: string[];
  defaultReceiver: boolean;
  replyMode: "approval" | "automatic";
  monitorEnabled: boolean;
  monitorAction: "owner" | "group" | "prompt";
  selfTriggerEnabled: boolean;
  hostExecutionAuthorized: boolean;
}

export interface UnavailableDutyOrganization {
  label: string;
  reason: "network" | "session_expired" | "unexpected_response" | "identity_mismatch" | "timeout" | "unknown";
}
export interface DutyProfile { id: string; label: string; aliases?: string[] }

export interface DutyTwin {
  /** Present for engines advertising dingTalkDutyProfiles. */
  profileId?: string;
  profileLabel?: string;
  id: string;
  name: string;
  enabled: boolean;
  revision: number;
  state: string | null;
  groups: DutyGroup[];
}

/** Omitted fields are preserved. Changing only enabled pauses or resumes a binding. */
export type DutyPatch = Partial<Omit<DutyGroup, "id" | "name" | "revision" | "triggerAliases">>;

export type DutyAction =
  | { kind: "list"; refresh?: true }
  | { kind: "diagnose" }
  | { kind: "login"; targetId?: string }
  | { kind: "loginStatus" | "cancelLogin"; sessionId: string }
  | { kind: "create"; profileId?: string }
  | { kind: "search"; twinId: string; query: string }
  | { kind: "bind"; twinId: string; candidateId: string }
  | { kind: "toggleTwin"; twinId: string; expectedRevision: number; enabled: boolean }
  | { kind: "configure"; twinId: string; groupId: string; expectedRevision: number; patch: DutyPatch };

const binaryStates = ["ready", "binary_changed", "version_unavailable", "not_configured", "catalog_unavailable"] as const;
const organizationStates = ["ready", "network", "session_expired", "unexpected_response", "identity_mismatch", "timeout", "unknown"] as const;
const loginStates = ["waiting", "verified", "failed", "identity_mismatch", "cancelled", "expired", "unavailable", "busy", "selection_changed"] as const;

export type DutyResult =
  | { kind:"diagnose"; state:typeof binaryStates[number]; path:string|null; version:string|null; canLogin:boolean; organizations:{id:string;label:string;reason:typeof organizationStates[number];canLogin:boolean}[] }
  | { kind:"login"; state:"pending"; sessionId:string; expiresAt:number; url:string }
  | { kind:"login"; state:typeof loginStates[number] }
  | { kind: "list"; twins: DutyTwin[]; profiles?: DutyProfile[]; organizationCatalogIncomplete?: true; unavailableOrganizations?: UnavailableDutyOrganization[] }
  | { kind: "search"; candidates: { id: string; name: string; hint: string; expiresAt: number }[]; complete: boolean }
  | { kind: "changed" };

function invalid(): never {
  throw new AgentApiError("internal_error", "VoxLoom returned an invalid DingTalk duty response. Check the engine version and reload.", 200);
}
function row(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : invalid();
}
function str(value: unknown, max: number, min = 0, multiline = false): string {
  return typeof value === "string" && value.length >= min && value.length <= max &&
    !(multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u : /[\u0000-\u001f\u007f-\u009f]/u).test(value)
    ? value : invalid();
}
function id(value: unknown): string {
  return typeof value === "string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value) ? value : invalid();
}
function integer(value: unknown, min: number): number { return typeof value === "number" && Number.isSafeInteger(value) && value >= min ? value : invalid(); }
function bool(value: unknown): boolean { return typeof value === "boolean" ? value : invalid(); }
function oneOf<const T extends readonly string[]>(value: unknown, allowed: T): T[number] {
  return typeof value === "string" && allowed.includes(value) ? value as T[number] : invalid();
}
function list<T>(value: unknown, max: number, decode: (value: unknown) => T): T[] {
  return Array.isArray(value) && value.length <= max ? value.map(decode) : invalid();
}
function rows<T extends { id: string }>(value: unknown, decode: (value: unknown) => T): T[] {
  const items = list(value, 500, decode);
  return new Set(items.map(item => item.id)).size === items.length ? items : invalid();
}
function aliases(value: unknown): string[] {
  return list(value, 8, item => typeof item === "string" && /^[\p{L}\p{N}_-]{1,32}$/u.test(item) ? item : invalid());
}
function group(value: unknown): DutyGroup {
  const r = row(value);
  return {
    id: id(r.id), name: str(r.name, 512, 1), enabled: bool(r.enabled), revision: integer(r.revision, 1),
    instructions: str(r.instructions, 4000, 0, true), aliasOverride: r.aliasOverride === null ? null : aliases(r.aliasOverride),
    triggerAliases: aliases(r.triggerAliases), defaultReceiver: bool(r.defaultReceiver), replyMode: oneOf(r.replyMode, ["approval", "automatic"]),
    monitorEnabled: bool(r.monitorEnabled), monitorAction: oneOf(r.monitorAction, ["owner", "group", "prompt"]),
    selfTriggerEnabled: bool(r.selfTriggerEnabled), hostExecutionAuthorized: bool(r.hostExecutionAuthorized),
  };
}
function profileId(value: unknown): string {
  return typeof value === "string" && value.startsWith("dws-") && id(value.slice(4)) ? value : invalid();
}
function twin(value: unknown): DutyTwin {
  const r = row(value);
  return { ...(r.profileId === undefined && r.profileLabel === undefined ? {} : { profileId: profileId(r.profileId), profileLabel: str(r.profileLabel, 256, 1) }),
    id: id(r.id), name: str(r.name, 120, 1), enabled: bool(r.enabled), revision: integer(r.revision, 1),
    state: r.state === null ? null : oneOf(r.state, ["stopped", "connecting", "ready", "degraded", "held"]), groups: rows(r.groups, group) };
}

/** Project only the public fields of the reply. A different action's acknowledgement is never accepted. */
export function decodeDutyResult(action: DutyAction, value: unknown): DutyResult {
  const r = row(value);
  if (action.kind === "diagnose") {
    if (r.kind !== "diagnose") return invalid();
    return {kind:"diagnose",state:oneOf(r.state,binaryStates),path:r.path===null?null:str(r.path,4096,1),version:r.version===null?null:str(r.version,64,1),canLogin:bool(r.canLogin),organizations:rows(r.organizations,value=>{
      const o=row(value);return {id:id(o.id),label:str(o.label,256,1),reason:oneOf(o.reason,organizationStates),canLogin:bool(o.canLogin)};
    })};
  }
  if (action.kind === "login" || action.kind === "loginStatus" || action.kind === "cancelLogin") {
    if (r.kind !== "login") return invalid();
    if (r.state !== "pending") return {kind:"login",state:oneOf(r.state,loginStates)};
    if (action.kind !== "login") return invalid();
    const url=str(r.url,512,1);
    if (!/^https:\/\/login\.dingtalk\.com\/oauth2\/device\/verify\.htm\?user_code=[A-Za-z0-9_-]{1,64}$/.test(url)) return invalid();
    return {kind:"login",state:"pending",sessionId:id(r.sessionId),expiresAt:integer(r.expiresAt,1),url};
  }
  if (action.kind === "list") {
    if (r.kind !== "list") return invalid();
    if (r.organizationCatalogIncomplete !== undefined && (r.organizationCatalogIncomplete !== true || r.profiles === undefined)) return invalid();
    if (r.unavailableOrganizations !== undefined && r.organizationCatalogIncomplete !== true) return invalid();
    const unavailableOrganizations = r.unavailableOrganizations === undefined ? undefined : list(r.unavailableOrganizations,256, value=>{
      const u=row(value);
      return {label:str(u.label,256,1),reason:oneOf(u.reason,["network","session_expired","unexpected_response","identity_mismatch","timeout","unknown"] as const)};
    });
    const twins = rows(r.twins, twin);
    if (r.profiles === undefined) return twins.every(t => !t.profileId) ? {kind:"list",twins} : invalid();
    const profiles = rows(r.profiles, v => { const p = row(v); return {id:profileId(p.id),label:str(p.label,256,1),...(p.aliases === undefined ? {} : {aliases:list(p.aliases,8,a=>str(a,256,1))})}; });
    const labels = new Map(profiles.map(p => [p.id,p.label]));
    if (twins.some(t => !t.profileId || !labels.has(t.profileId) || labels.get(t.profileId) !== t.profileLabel)) return invalid();
    return {kind:"list",profiles,twins,...(unavailableOrganizations?.length ? {unavailableOrganizations} : {}),...(r.organizationCatalogIncomplete === true ? { organizationCatalogIncomplete:true as const } : {})};
  }
  if (action.kind === "search") {
    if (r.kind !== "search") return invalid();
    return { kind: "search", complete: bool(r.complete), candidates: rows(r.candidates, item => {
      const c = row(item);
      return { id: id(c.id), name: str(c.name, 512, 1), hint: str(c.hint, 32), expiresAt: integer(c.expiresAt, 0) };
    }) };
  }
  return r.kind === "changed" ? { kind: "changed" } : invalid();
}
