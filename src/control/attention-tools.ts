/**
 * Pacing policy settings (design 2026-11-15, "Pacing policy"): the control-plane tools `get_attention_policy` / `set_attention_policy`, and the
 * pure read/write core the operator CLI shares with them. Storage stays in the control database (`attention_policies`, layered default, then
 * per Agent, then per schedule); nothing here touches the Agent definition.
 *
 * A layer's setting is a partial patch: a field it names overrides the layer below, a field it leaves out inherits. `set` replaces the fields
 * it names, `inherit` returns named fields to inheriting. Each layer carries a revision; a write may expect one (0 = unset), so the undo of a
 * change (the previous fields written back, expecting the revision the change produced) is refused when the setting moved on.
 */
import { attentionPolicySchema, DEFAULT_ATTENTION_POLICY, type AttentionPolicy } from "../accounts/personal-tools/attention-policy.ts";
import { AttentionStore } from "../accounts/personal-tools/attention-store.ts";
import { McpToolError, ok, parseAgentRef, toolError, type ToolOutcome } from "./catalog.ts";
import type { ControlContext } from "./execute.ts";

export const ATTENTION_TOOLS: ReadonlySet<string> = new Set(["get_attention_policy", "set_attention_policy"]);
export const ATTENTION_FIELDS = ["quietHours", "repeatSuppression", "mergeWindow"] as const;
export type AttentionField = (typeof ATTENTION_FIELDS)[number];
export type AttentionSource = "default" | "agent" | "schedule";

export class AttentionToolError extends Error { constructor(readonly code: string, message: string) { super(message); this.name = "AttentionToolError"; } }
const fail = (code: string, message: string): never => { throw new AttentionToolError(code, message); };

export interface AttentionTarget { userId: string; ownerAccountId: string; agentId: string; scheduleId?: string }
export interface AttentionLayerView { revision: number; settings: Record<string, unknown> | null }
export interface AttentionView {
  scope: "agent" | "schedule";
  ref: string;
  agentId: string;
  scheduleId?: string;
  /** Revision of the layer this view addresses (the Agent's, or the schedule's); 0 = unset. */
  revision: number;
  policy: AttentionPolicy;
  sources: Record<AttentionField, AttentionSource>;
  layers: { agent: AttentionLayerView | null; schedule?: AttentionLayerView };
  defaults: AttentionPolicy;
  /** The schedule's own timezone, where quiet hours without a zone of their own are read. */
  scheduleTimezone?: string;
}
export interface AttentionChange {
  quietHours?: { start: string; end: string; timezone?: string } | null;
  repeatSuppression?: { enabled: boolean; windowHours: number };
  mergeWindow?: { enabled: boolean; windowMinutes: number };
  inherit?: readonly AttentionField[];
}
export interface AttentionRow { key: AttentionField; label: string; before: string; after: string }

const LABEL: Record<AttentionField, string> = { quietHours: "免打扰时段", repeatSuppression: "重复内容抑制", mergeWindow: "合并窗口" };
const clockOf = (value: unknown): string => typeof value === "string" ? value : "";

/** The setting as a person reads it. */
export function describeAttentionField(key: AttentionField, policy: AttentionPolicy): string {
  if (key === "quietHours") {
    const window = policy.quietHours;
    return window === null ? "关闭" : `${clockOf(window.start)}–${clockOf(window.end)}（${window.timezone ?? "日程所在时区"}）`;
  }
  if (key === "repeatSuppression") return policy.repeatSuppression.enabled ? `开启，${policy.repeatSuppression.windowHours} 小时` : "关闭";
  return policy.mergeWindow.enabled ? `开启，${policy.mergeWindow.windowMinutes} 分钟` : "关闭";
}

const layerKey = (target: AttentionTarget, scope: "agent" | "schedule"): string => scope === "agent" ? AttentionStore.agentKey(target.ownerAccountId, target.agentId) : target.scheduleId!;
const layerView = (store: AttentionStore, target: AttentionTarget, scope: "agent" | "schedule"): AttentionLayerView => {
  const layer = store.layer(scope, layerKey(target, scope));
  return layer === null ? { revision: 0, settings: null } : { revision: layer.revision, settings: layer.patch };
};

/** The resolved policy of one Agent (or one of its schedules) and which layer each field came from. */
export function attentionView(store: AttentionStore, target: AttentionTarget, scheduleTimezone?: string): AttentionView {
  const agent = layerView(store, target, "agent");
  const schedule = target.scheduleId === undefined ? undefined : layerView(store, target, "schedule");
  const sources = Object.fromEntries(ATTENTION_FIELDS.map(field => [field, schedule?.settings !== null && schedule?.settings !== undefined && Object.hasOwn(schedule.settings, field) ? "schedule"
    : agent.settings !== null && Object.hasOwn(agent.settings, field) ? "agent" : "default"])) as Record<AttentionField, AttentionSource>;
  return {
    scope: target.scheduleId === undefined ? "agent" : "schedule", ref: `${target.ownerAccountId}/${target.agentId}`, agentId: target.agentId,
    ...(target.scheduleId === undefined ? {} : { scheduleId: target.scheduleId }),
    revision: (schedule ?? agent).revision, policy: store.policyFor(target.ownerAccountId, target.agentId, target.scheduleId ?? ""), sources,
    layers: { agent, ...(schedule === undefined ? {} : { schedule }) }, defaults: DEFAULT_ATTENTION_POLICY,
    ...(scheduleTimezone === undefined ? {} : { scheduleTimezone }),
  };
}

const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item !== null && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : item);

function checkedPatch(patch: Record<string, unknown>): void {
  const parsed = attentionPolicySchema.safeParse({ ...DEFAULT_ATTENTION_POLICY, ...patch });
  if (parsed.success) return;
  const issue = parsed.error.issues[0];
  fail("invalid_arguments", `Invalid pacing setting${issue === undefined ? "" : ` (${issue.path.join(".") || "policy"}: ${issue.message})`}.`);
}

/** Parses the model- or app-supplied fields of a set call; an unknown field, or one both set and inherited, is refused. */
export function parseAttentionChange(args: Record<string, unknown>): AttentionChange {
  const change: Record<string, unknown> = {};
  for (const field of ATTENTION_FIELDS) if (args[field] !== undefined) change[field] = args[field];
  let inherit: AttentionField[] = [];
  if (args.inherit !== undefined) {
    if (!Array.isArray(args.inherit) || args.inherit.some(item => !(ATTENTION_FIELDS as readonly unknown[]).includes(item))) fail("invalid_arguments", `inherit must list some of ${ATTENTION_FIELDS.join(", ")}.`);
    inherit = [...new Set(args.inherit as AttentionField[])];
  }
  if (Object.keys(change).length === 0 && inherit.length === 0) fail("invalid_arguments", "Give at least one of quietHours, repeatSuppression, mergeWindow or inherit.");
  if (inherit.some(field => Object.hasOwn(change, field))) fail("invalid_arguments", "A field cannot be both set and inherited in one call.");
  checkedPatch(change);
  return { ...change, ...(inherit.length === 0 ? {} : { inherit }) } as AttentionChange;
}

export interface AttentionWrite { view: AttentionView; previous: Record<string, unknown> | null; changed: boolean; changes: AttentionRow[] }
/** Applies one change to the addressed layer. `expectedRevision` (0 = unset) makes it a compare-and-set; a moved layer is `revision_conflict`. */
export function writeAttention(store: AttentionStore, target: AttentionTarget, change: AttentionChange, expectedRevision: number | undefined, now: number, scheduleTimezone?: string): AttentionWrite {
  const scope = target.scheduleId === undefined ? "agent" as const : "schedule" as const;
  const before = attentionView(store, target, scheduleTimezone);
  const layer = scope === "agent" ? before.layers.agent! : before.layers.schedule!;
  if (expectedRevision !== undefined && expectedRevision !== layer.revision) fail("revision_conflict", "The pacing setting changed since it was read.");
  const next: Record<string, unknown> = { ...(layer.settings ?? {}) };
  for (const field of ATTENTION_FIELDS) if ((change as Record<string, unknown>)[field] !== undefined) next[field] = (change as Record<string, unknown>)[field];
  for (const field of change.inherit ?? []) delete next[field];
  checkedPatch(next);
  if (canonical(next) === canonical(layer.settings ?? {})) return { view: before, previous: layer.settings, changed: false, changes: [] };
  const written = store.writeLayer(scope, layerKey(target, scope), target.userId, Object.keys(next).length === 0 ? null : next, now, layer.revision);
  if (written === "conflict") return fail("revision_conflict", "The pacing setting changed since it was read.");
  const view = attentionView(store, target, scheduleTimezone);
  const changes = ATTENTION_FIELDS.filter(field => canonical(before.policy[field]) !== canonical(view.policy[field]) || before.sources[field] !== view.sources[field])
    .map(field => ({ key: field, label: LABEL[field], before: describeAttentionField(field, before.policy), after: describeAttentionField(field, view.policy) }));
  return { view, previous: layer.settings, changed: true, changes };
}

// ---- the control tools ----

function resolveTarget(context: ControlContext, args: Record<string, unknown>): { target: AttentionTarget; store: AttentionStore; scheduleTimezone?: string } {
  const { principal } = context;
  if (principal.anonymous === true || principal.guest === true || principal.userId === "") fail("auth_required", "An authenticated principal is required.");
  const userId = principal.userId;
  const refRaw = args.ref !== undefined ? args.ref : args.agentId !== undefined ? `${userId}/${String(args.agentId)}` : undefined;
  const ref = refRaw === undefined ? null : parseAgentRef(refRaw);
  if (refRaw !== undefined && ref === null) fail("invalid_arguments", "ref must be `<ownerAccountId>/<agentId>`.");
  if (args.scheduleId !== undefined && (typeof args.scheduleId !== "string" || args.scheduleId === "" || args.scheduleId.length > 128)) fail("invalid_arguments", "scheduleId must be a schedule id.");
  if (ref === null && args.scheduleId === undefined) fail("invalid_arguments", "Name an Agent (ref) or a schedule (scheduleId).");
  let schedules: { get(userId: string, scheduleId: string): { ownerAccountId: string; agentId: string; timezone: string } | null; attention(): AttentionStore };
  try { schedules = context.service.schedules() as unknown as typeof schedules; } catch { return fail("unavailable", "Pacing settings are unavailable in this deployment."); }
  if (typeof schedules?.attention !== "function") return fail("unavailable", "Pacing settings are unavailable in this deployment.");
  const store = schedules.attention();
  let agentId = ref?.agentId ?? "", ownerAccountId = ref?.ownerAccountId ?? userId;
  let scheduleTimezone: string | undefined;
  if (typeof args.scheduleId === "string") {
    // Scoped by the caller's own account: a missing, deleted or foreign schedule is the same not_found.
    const record = schedules.get(userId, args.scheduleId);
    if (record === null) return fail("not_found", "Schedule not found.");
    if (ref !== null && (ref.agentId !== record.agentId || ref.ownerAccountId !== record.ownerAccountId)) fail("invalid_arguments", "The schedule does not belong to that Agent.");
    agentId = record.agentId; ownerAccountId = record.ownerAccountId; scheduleTimezone = record.timezone;
  } else {
    // The Agent layer is the owner's: another account's Agent (even one it may call) looks exactly like a missing one.
    if (ref!.ownerAccountId !== userId) return fail("not_found", "Agent not found for this principal.");
    const owned = context.ownedAgents?.();
    const found = owned !== undefined ? owned.some(agent => agent.agentId === agentId) : context.agents.get(userId, ref!)?.ownerAccountId === userId;
    if (!found) return fail("not_found", "Agent not found for this principal.");
  }
  return { target: { userId, ownerAccountId, agentId, ...(typeof args.scheduleId === "string" ? { scheduleId: args.scheduleId } : {}) }, store, ...(scheduleTimezone === undefined ? {} : { scheduleTimezone }) };
}

export function executeAttentionTool(name: string, args: Record<string, unknown>, context: ControlContext): ToolOutcome {
  try {
    const { target, store, scheduleTimezone } = resolveTarget(context, args);
    if (name === "get_attention_policy") return ok(attentionView(store, target, scheduleTimezone));
    if (name !== "set_attention_policy") throw new McpToolError("unknown_tool", `Unknown tool: ${name}`);
    const unknown = Object.keys(args).find(key => !["ref", "agentId", "scheduleId", "expectedRevision", ...ATTENTION_FIELDS, "inherit"].includes(key));
    if (unknown !== undefined) fail("invalid_arguments", `Unknown argument ${unknown}.`);
    if (args.expectedRevision !== undefined && (!Number.isSafeInteger(args.expectedRevision) || (args.expectedRevision as number) < 0)) fail("invalid_arguments", "expectedRevision must be a non-negative integer.");
    const change = parseAttentionChange(args);
    const done = writeAttention(store, target, change, args.expectedRevision as number | undefined, Date.now(), scheduleTimezone);
    return ok({ ...done.view, changed: done.changed, changes: done.changes, previous: done.previous });
  } catch (error) {
    if (error instanceof AttentionToolError) return toolError(error.code, error.message);
    if (error instanceof McpToolError) return toolError(error.code, error.message);
    return toolError("internal_error", "The operation could not be completed.");
  }
}

/** The inverse of an applied set call: the layer's previous fields written back, expecting the revision the change produced. */
export function attentionInverse(args: Record<string, unknown>, result: Record<string, unknown>): { tool: string; args: Record<string, unknown> } | null {
  const revision = Number.isSafeInteger(result.revision) ? result.revision as number : null;
  if (revision === null || result.changed !== true) return null;
  const previous = typeof result.previous === "object" && result.previous !== null && !Array.isArray(result.previous) ? result.previous as Record<string, unknown> : result.previous === null ? null : undefined;
  if (previous === undefined) return null;
  const keep = ATTENTION_FIELDS.filter(field => previous !== null && Object.hasOwn(previous, field));
  const inherit = ATTENTION_FIELDS.filter(field => !keep.includes(field));
  const named = Object.fromEntries(["ref", "agentId", "scheduleId"].filter(key => typeof args[key] === "string").map(key => [key, args[key]]));
  return { tool: "set_attention_policy", args: { ...named, expectedRevision: revision, ...Object.fromEntries(keep.map(field => [field, previous![field]])), ...(inherit.length === 0 ? {} : { inherit }) } };
}
