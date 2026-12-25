import { isExtraDwsSlot } from "../../plugins/account-slot.ts";
import { pluginIdSchema } from "../../plugins/model.ts";
import { createHash } from "node:crypto";
import { isProxy } from "node:util/types";
import { listPersonalActions, preparePersonalAction, type PersonalActionDescriptor } from "./actions.ts";
import { PERSONAL_ACTION_CATALOG_REVISION, type PersonalActionId, type PersonalApprovalClass,
  type PersonalCapability, type PersonalExternalIdentity, type PersonalProvider,
  type PersonalRequestAgent, type PersonalRequestSource, type PersonalRuntimeAssignment } from "./model.ts";

const ERRORS = {
  INVALID_INPUT: { status: 400, message: "Invalid personal control input." },
  NOT_FOUND: { status: 404, message: "Personal control resource not found." },
  CONFLICT: { status: 409, message: "Personal control operation conflicts with current state." },
  UNAVAILABLE: { status: 503, message: "Personal control operation unavailable." },
  twin_group_limit: { status: 409, message: "Personal digital twin group limit reached." },
  twin_contract_unavailable: { status: 503, message: "Personal digital twin DWS contract is unavailable." },
  twin_native_owner_notify_unavailable: { status: 409, message: "Private owner notifications have no verified delivery receipt for this local DWS login. Choose observation or a group reply." },
  twin_native_dws_profiles_unavailable: { status: 503, message: "Unable to verify local DWS organization profiles." },
  twin_dws_not_connected: { status: 409, message: "Personal digital twin DWS account is not connected." },
  twin_dws_not_ready: { status: 503, message: "Personal digital twin DWS commands are not ready." },
  twin_dws_busy: { status: 409, message: "Personal digital twin DWS is running another operation." },
  twin_dws_authority_invalid: { status: 503, message: "Personal digital twin DWS authority is invalid." },
  twin_dws_search_auth_rejected: { status: 503, message: "DWS did not accept the authorization for the selected DingTalk organization. Check that organization's login and retry." },
  twin_dws_search_network_unavailable: { status: 503, message: "The DWS search for the selected DingTalk organization could not reach the service or timed out. Check the network and retry." },
  twin_dws_command_failed: { status: 503, message: "Personal digital twin DWS probe command failed." },
  /** The configuration committed, but the host could not refresh runtime state. */
  twin_configuration_committed_unrefreshed: { status: 503, message: "Personal twin configuration committed but runtime convergence failed." },
  /** The Agent coordinates several enabled teams and the request named none (design 2026-10-10 §4.1). */
  team_selection_required: { status: 409, message: "The Agent coordinates several teams; choose one." },
  /** The named team (or the team lookup itself) cannot be used now; never downgraded to an ordinary task. */
  team_unavailable: { status: 409, message: "The team is unavailable." },
  /** A Change with owner-supplied fields (an API key) is decided only through the app, never by a run approval, a chat reply or a task card. */
  /** An Agent proposed for another machine is never created on this engine unless the decision says `placement: "here"`. */
  placement_elsewhere: { status: 409, message: "This Agent was proposed for another machine; it was not created here." },
  fields_required: { status: 409, message: "This change needs values only you can supply; finish it in the app." },
  /** Agent API conversations: one turn at a time, and one Agent per conversation. */
  conversation_busy: { status: 409, message: "A run of this conversation is still in progress." },
  conversation_agent_mismatch: { status: 400, message: "This conversation belongs to a different Agent." },
} as const;
/** Never expose SQL, identifiers, filesystem paths or callback errors. */
export class PersonalControlError extends Error {
  readonly status: number;
  readonly code: keyof typeof ERRORS;
  constructor(code: keyof typeof ERRORS, detail?: string) {
    super(detail ?? ERRORS[code].message);
    this.name = "PersonalControlError";
    this.code = code;
    this.status = ERRORS[code].status;
  }
}
export function fail(code: keyof typeof ERRORS): never { throw new PersonalControlError(code); }
export function guarded<T>(fn: () => T): T {
  try { return fn(); } catch (error) {
    throw error instanceof PersonalControlError ? error : new PersonalControlError("UNAVAILABLE");
  }
}
export const PROVIDERS: PersonalProvider[] = ["a1", "dws", "github"];
const CLASSES: Record<PersonalActionId, PersonalApprovalClass> = {
  "a1.workitem.get": "admission", "a1.ci.run.get": "admission", "acode.project.get": "admission",
  "dws.doc.search": "admission", "dws.doc.fetch": "admission", "dws.todo.self.create": "caller_exact", "dws.chat.messages": "admission",
};
/** Catalog actions the catalog itself marks as high-risk (sharing them needs `confirmedLevel = high`). None today; tests add to it. */
export const HIGH_LEVEL_ACTIONS: Set<PersonalActionId> = new Set<PersonalActionId>();
export interface FrozenAction extends PersonalActionDescriptor {
  catalogRevision: number;
  approvalClass: PersonalApprovalClass;
}
// Private copies: neither public catalog DTO mutation nor a caller effect can alter policy classes.
const CATALOG = new Map<PersonalActionId, FrozenAction>(listPersonalActions().map((item) => [item.actionId,
  { ...item, catalogRevision: PERSONAL_ACTION_CATALOG_REVISION, approvalClass: CLASSES[item.actionId] }]));
export function catalogAction(id: unknown): FrozenAction {
  if (typeof id !== "string" || !CATALOG.has(id as PersonalActionId)) fail("INVALID_INPUT");
  return structuredClone(CATALOG.get(id as PersonalActionId)!);
}
/**
 * R6-3: the share level of a catalog action, from its approval class. `admission` (read-only, no per-call approval) is `read`;
 * `caller_exact` (a mutating action the caller must approve one by one) is `write`; `high` only where the catalog marks it.
 */
export function shareLevelOfAction(id: unknown): "read" | "write" | "high" {
  const action = catalogAction(id);
  if (HIGH_LEVEL_ACTIONS.has(action.actionId)) return "high";
  return action.approvalClass === "caller_exact" || action.effect === "write" ? "write" : "read";
}
export function text(value: unknown, max = 256): string {
  if (typeof value !== "string" || !value.length || value.length > max
    || /[\u0000-\u001f\u007f-\u009f]/u.test(value) || !value.isWellFormed()) fail("INVALID_INPUT");
  return value;
}
export function integer(value: unknown, min = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) fail("INVALID_INPUT");
  return value;
}
export function next(value: number): number { return integer(value + 1, 1); }
export function uuid(value: unknown): string {
  const id = text(value, 36);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) fail("INVALID_INPUT");
  return id;
}
export function provider(value: unknown): PersonalProvider {
  const parsed = pluginIdSchema.safeParse(value);
  if (!parsed.success) fail("INVALID_INPUT");
  return parsed.data;
}
export function fields(value: unknown, expected: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || isProxy(value) || Array.isArray(value)
    || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) fail("INVALID_INPUT");
  const keys = Reflect.ownKeys(value);
  if (keys.length !== expected.length || keys.some((key) => typeof key !== "string" || !expected.includes(key))) fail("INVALID_INPUT");
  const result: Record<string, unknown> = {};
  for (const key of expected) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor) || descriptor.value === undefined) fail("INVALID_INPUT");
    result[key] = descriptor.value;
  }
  return result;
}
function array(value: unknown, max: number): unknown[] {
  if (!value || typeof value !== "object" || isProxy(value) || !Array.isArray(value)
    || Object.getPrototypeOf(value) !== Array.prototype || value.length > max
    || Reflect.ownKeys(value).length !== value.length + 1) fail("INVALID_INPUT");
  const result: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    if (!descriptor?.enumerable || !("value" in descriptor)) fail("INVALID_INPUT");
    result.push(descriptor.value);
  }
  return result;
}
export function validateIdentity(value: unknown): PersonalExternalIdentity {
  const obj = fields(value, ["subjectId", "displayName", "organizationId"]);
  return { subjectId: text(obj.subjectId, 512), displayName: text(obj.displayName), organizationId: obj.organizationId === null ? null : text(obj.organizationId, 512) };
}
/** Transitional legacy declarations until bundled manifests are seeded. Never infer new IDs. */
export function legacyCapabilityIds(p: PersonalProvider): string[] { return p === "a1" ? ["a1", "acode"] : (p === "dws" || isExtraDwsSlot(p)) ? ["dws"] : p === "github" ? ["github"] : []; }
export function validateCapabilities(value: unknown, expected: readonly string[]): PersonalCapability[] {
  const entries = array(value, expected.length);
  if (entries.length !== expected.length) fail("INVALID_INPUT");
  const seen = new Set<string>();
  const result = entries.map((entry) => {
    const obj = fields(entry, ["id", "ready", "reason"]);
    if (!expected.includes(obj.id as PersonalCapability["id"]) || seen.has(String(obj.id)) || typeof obj.ready !== "boolean") fail("INVALID_INPUT");
    seen.add(String(obj.id));
    return { id: obj.id as PersonalCapability["id"], ready: obj.ready, reason: obj.reason === null ? null : text(obj.reason, 512) };
  });
  return expected.map((id) => result.find((item) => item.id === id)!);
}
export function unavailableCapabilities(expected: readonly string[], reason: string): PersonalCapability[] {
  return expected.map((id) => ({ id, ready: false, reason }));
}
export function validateAdmission(value: unknown, options: { allowEmptyPolicy?: boolean } = {}) {
  const hasTeam = value !== null && typeof value === "object" && Object.hasOwn(value, "team");
  const obj = fields(value, hasTeam ? ["source", "agent", "input", "policy", "idempotencyKey", "team"] : ["source", "agent", "input", "policy", "idempotencyKey"]);
  const hasEntry = obj.source !== null && typeof obj.source === "object" && Object.hasOwn(obj.source, "mcpEntry");
  const hasAgentApi = obj.source !== null && typeof obj.source === "object" && Object.hasOwn(obj.source, "agentApi");
  const hasGroupChat = obj.source !== null && typeof obj.source === "object" && Object.hasOwn(obj.source, "groupChat");
  const hasA2aAccess = obj.source !== null && typeof obj.source === "object" && Object.hasOwn(obj.source, "a2aAccess");
  const src = fields(obj.source, ["provider", "connectionScope", "conversationId", "messageId", ...(hasEntry ? ["mcpEntry"] : []), ...(hasAgentApi ? ["agentApi"] : []), ...(hasGroupChat ? ["groupChat"] : []), ...(hasA2aAccess ? ["a2aAccess"] : [])]);
  if (src.provider !== "web" && src.provider !== "dingtalk" && src.provider !== "workbench" && src.provider !== "routine" && src.provider !== "agent" && src.provider !== "a2a" && src.provider !== "digital_twin" && src.provider !== "mcp" && src.provider !== "connector") fail("INVALID_INPUT");
  if (hasA2aAccess && (src.provider !== "a2a" || src.a2aAccess !== "full")) fail("INVALID_INPUT");
  let mcpEntry: PersonalRequestSource["mcpEntry"];
  if (hasEntry) {
    const entry = fields(src.mcpEntry, ["entryId", "ownerAccountId", "agentId", "revision", "fingerprint"]);
    if (src.provider !== "mcp" && src.provider !== "agent") fail("INVALID_INPUT");
    mcpEntry = { entryId: uuid(entry.entryId), ownerAccountId: uuid(entry.ownerAccountId), agentId: text(entry.agentId),
      revision: integer(entry.revision, 1), fingerprint: /^[a-f0-9]{64}$/u.test(String(entry.fingerprint)) ? String(entry.fingerprint) : fail("INVALID_INPUT") };
  }
  let agentApi: PersonalRequestSource["agentApi"];
  if (hasAgentApi) {
    const marker = fields(src.agentApi, ["management"]);
    if (src.provider !== "mcp" || marker.management !== true || hasEntry) fail("INVALID_INPUT");
    agentApi = { management: true };
  }
  let groupChat: PersonalRequestSource["groupChat"];
  if (hasGroupChat) {
    const given = src.groupChat as { grantSeq?: unknown; ownerOnly?: unknown } | null;
    const marker = fields(src.groupChat, ["groupId", ...(typeof given?.grantSeq === "number" ? ["grantSeq"] : []), ...(given?.ownerOnly === true ? ["ownerOnly"] : [])]);
    const groupId = text(marker.groupId, 64);
    const grantSeq = marker.grantSeq;
    if (grantSeq !== undefined && !(typeof grantSeq === "number" && Number.isSafeInteger(grantSeq) && grantSeq >= 1)) fail("INVALID_INPUT");
    if (src.provider !== "mcp" || hasEntry || hasAgentApi || !/^[A-Za-z0-9_-]{1,64}$/u.test(groupId) || !text(src.conversationId).startsWith(`api:group.${groupId}.`)) fail("INVALID_INPUT");
    groupChat = { groupId, ...(typeof grantSeq === "number" ? { grantSeq } : {}), ...(marker.ownerOnly === true ? { ownerOnly: true } : {}) };
  }
  const source: PersonalRequestSource = { provider: src.provider, connectionScope: text(src.connectionScope, 512),
    conversationId: text(src.conversationId), messageId: text(src.messageId), ...(mcpEntry === undefined ? {} : { mcpEntry }), ...(agentApi === undefined ? {} : { agentApi }), ...(groupChat === undefined ? {} : { groupChat }), ...(hasA2aAccess ? { a2aAccess: "full" as const } : {}) };
  const ag = fields(obj.agent, ["ownerAccountId", "agentId", "revision"]);
  const agent: PersonalRequestAgent = { ownerAccountId: uuid(ag.ownerAccountId), agentId: text(ag.agentId), revision: integer(ag.revision) };
  const policyObj = fields(obj.policy, ["revision", "catalogRevision", "actionIds"]);
  if (policyObj.catalogRevision !== PERSONAL_ACTION_CATALOG_REVISION) fail("INVALID_INPUT");
  const actionIds = array(policyObj.actionIds, CATALOG.size).map((id) => catalogAction(id).actionId).sort();
  if ((!actionIds.length && options.allowEmptyPolicy !== true) || new Set(actionIds).size !== actionIds.length) fail("INVALID_INPUT");
  const policy = { revision: integer(policyObj.revision), catalogRevision: PERSONAL_ACTION_CATALOG_REVISION, actionIds };
  if (typeof obj.input !== "string" || !obj.input.trim() || !obj.input.isWellFormed()
    || Buffer.byteLength(obj.input, "utf8") > 65_536 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(obj.input)) fail("INVALID_INPUT");
  // The explicit team reference is part of the immutable intent: omitted and explicit (or a different revision) never match on replay.
  let team: { teamId: string; revision: number } | undefined;
  if (hasTeam) {
    const t = fields(obj.team, ["teamId", "revision"]);
    team = { teamId: text(t.teamId, 128), revision: integer(t.revision, 1) };
  }
  const validated = { source, agent, input: obj.input, policy, idempotencyKey: text(obj.idempotencyKey), ...(team === undefined ? {} : { team }) };
  return { ...validated, digest: createHash("sha256").update(obj.input, "utf8").digest("hex"), admission: JSON.stringify(validated),
    // Exclude Agent revision: source redelivery under a revised Agent must conflict.
    sourceKey: JSON.stringify([source.provider, source.connectionScope, source.conversationId, source.messageId, agent.ownerAccountId, agent.agentId]) };
}
export function validateRuntime(value: unknown): PersonalRuntimeAssignment {
  const obj = fields(value, ["runtimeRunId", "executionRunId", "processGeneration"]);
  return { runtimeRunId: text(obj.runtimeRunId), executionRunId: text(obj.executionRunId), processGeneration: integer(obj.processGeneration, 1) };
}
export function validateOperation(value: unknown) {
  const obj = fields(value, ["callId", "actionId", "arguments"]);
  const callId = text(obj.callId);
  const descriptor = catalogAction(obj.actionId);
  let prepared;
  try { prepared = preparePersonalAction(descriptor.actionId, obj.arguments); } catch { fail("INVALID_INPUT"); }
  const args = JSON.stringify(prepared.normalizedArguments);
  return { callId, descriptor, prepared, args,
    admission: JSON.stringify({ callId, actionId: descriptor.actionId, arguments: prepared.normalizedArguments }) };
}
