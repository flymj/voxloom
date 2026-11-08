import { z } from "zod";
import { normalizeTwinAliases } from "./aliases.ts";

const revision = z.number().int().nonnegative().safe();
export const twinConfigInput = z.object({ agentId: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/), enabled: z.boolean(), expectedRevision: revision }).strict();
export const twinConfigView = z.object({ agentId: z.string().min(1).max(128), enabled: z.boolean(), revision: revision }).strict();
export const twinSearchInput = z.object({ query: z.string().trim().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/) }).strict();
export const twinCandidates = z.object({ candidates: z.array(z.object({ id: z.string().uuid(), name: z.string().min(1).max(512), hint: z.string().max(32), expiresAt: revision }).strict()).max(500), complete: z.boolean() }).strict();
export const twinSelectionInput = z.object({ candidateIds: z.array(z.string().uuid()).min(1).max(500).refine(ids => new Set(ids).size === ids.length) }).strict();
const aliases = z.array(z.string().regex(/^[\p{L}\p{N}_-]{1,32}$/u)).max(8).transform(normalizeTwinAliases);
const instructionText = z.string().max(4000).refine(value => value.isWellFormed() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value));
export const twinGroupView = z.object({ id: z.string().uuid(), name: z.string().min(1).max(512), enabled: z.boolean(), replyMode: z.enum(["approval", "automatic"]), hostExecutionAuthorized: z.boolean(), selfTriggerEnabled: z.boolean(), triggerAliases: aliases, revision, instructions: z.string().max(4000), monitorEnabled: z.boolean(), monitorAction: z.enum(["owner", "group", "prompt"]), share: z.object({ skills: z.array(z.string().max(128)).max(128), plugins: z.array(z.object({ id: z.string().max(128), level: z.enum(["read", "write", "high"]) }).strict()).max(128), mcp: z.array(z.object({ serverId: z.string().max(128), tools: z.array(z.object({ name: z.string().max(256), level: z.enum(["read", "write", "high"]) }).strict()).max(128) }).strict()).max(64) }).strict() }).strict();
export const twinGroupPatch = z.object({ expectedRevision: revision.refine(n => n > 0), enabled: z.boolean().optional(), replyMode: z.enum(["approval", "automatic"]).optional(), hostExecutionAuthorized: z.boolean().optional(), selfTriggerEnabled: z.boolean().optional(), triggerAliases: aliases.optional(), instructions: instructionText.optional(), monitorEnabled: z.boolean().optional(), monitorAction: z.enum(["owner", "group", "prompt"]).optional() }).strict().refine(value => value.enabled !== undefined || value.replyMode !== undefined || value.hostExecutionAuthorized !== undefined || value.selfTriggerEnabled !== undefined || value.triggerAliases !== undefined || value.instructions !== undefined || value.monitorEnabled !== undefined || value.monitorAction !== undefined);
export const twinDraftView = z.object({ id: z.string().uuid(), kind: z.enum(["task", "resource_notice"]), taskId: z.string().uuid().nullable(), groupName: z.string().max(512), text: z.string().max(40000), digest: z.string().regex(/^[a-f0-9]{64}$/), revision, status: z.enum(["pending", "awaiting_approval", "sending", "accepted", "sent", "rejected", "cancelled", "expired", "failed", "unknown"]), createdAt: revision, updatedAt: revision, expiresAt: revision }).strict().refine(value => value.kind === "resource_notice" ? value.taskId === null : value.taskId !== null);
export const twinDecisionInput = z.object({ revision: revision.refine(n => n > 0), digest: z.string().regex(/^[a-f0-9]{64}$/), decision: z.enum(["approve", "reject"]) }).strict();
export const twinStatusView = z.object({ lastEventAt:revision.nullable().default(null), catchup:z.array(z.object({through:revision,groupId:z.string().uuid(),state:z.enum(["initializing","active"]),reason:z.string().regex(/^[a-z0-9_]{1,128}$/).nullable()}).strict()).max(500).default([]), state: z.enum(["stopped", "connecting", "ready", "degraded", "held"]), reason: z.string().regex(/^[a-z0-9_]{1,128}$/).nullable(), coverage: z.literal("uncertain").nullable(), history: z.array(z.object({ reason: z.string().regex(/^[a-z0-9_]{1,128}$/), recordedAt: revision }).strict()).max(50), resourceIssues: z.array(z.object({ groupId: z.string().uuid(), groupName: z.string().max(512), reason: z.enum(["changed", "unavailable"]) }).strict()).max(500) }).strict();
const shareLevel = z.enum(["read", "write", "high"]);
export const twinCatalogView = z.object({ skills: z.array(z.object({ name: z.string().min(1).max(128), level: shareLevel }).strict()).max(128), plugins: z.array(z.object({ id: z.string().min(1).max(128), name: z.string().min(1).max(256) }).strict()).max(128), mcp: z.array(z.object({ id: z.string().min(1).max(128), name: z.string().min(1).max(256), available: z.boolean(), tools: z.array(z.object({ name: z.string().min(1).max(256), level: shareLevel, share: z.enum(["read", "write"]), readOnly: z.boolean() }).strict()).max(128) }).strict()).max(64) }).strict();
export const twinShareRequest = z.object({ expectedRevision: revision.refine(n => n > 0), skills: z.array(z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(128)).max(128), plugins: z.array(z.object({ id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/), level: shareLevel }).strict()).max(128), mcp: z.array(z.object({ serverId: z.string().min(1).max(128), tools: z.array(z.object({ name: z.string().min(1).max(256), level: shareLevel }).strict()).min(1).max(128) }).strict()).max(64) }).strict();
export const twinSharePlanView = z.object({ token: z.string().uuid(), preview: z.array(z.string().min(1).max(512)).max(512), expiresAt: revision }).strict();
export const twinShareConfirm = z.object({ token: z.string().uuid(), expectedRevision: revision.refine(n => n > 0) }).strict();
export type TwinConfigInput = z.infer<typeof twinConfigInput>;
export interface TwinHttpPort {
  config(owner: string): Promise<z.infer<typeof twinConfigView> | null>;
  saveConfig(owner: string, input: TwinConfigInput): Promise<z.infer<typeof twinConfigView>>;
  search(owner: string, query: string): Promise<z.infer<typeof twinCandidates>>;
  selectGroups(owner: string, ids: string[]): Promise<Array<z.infer<typeof twinGroupView>>>;
  groups(owner: string): Promise<Array<z.infer<typeof twinGroupView>>>;
  updateGroup(owner: string, id: string, input: z.infer<typeof twinGroupPatch>): Promise<z.infer<typeof twinGroupView>>;
  drafts(owner: string): Promise<Array<z.infer<typeof twinDraftView>>>;
  decide(owner: string, id: string, input: z.infer<typeof twinDecisionInput>): Promise<z.infer<typeof twinDraftView>>;
  status(owner: string): Promise<z.infer<typeof twinStatusView>>;
  sharePlan(owner: string, id: string, input: z.infer<typeof twinShareRequest>): Promise<z.infer<typeof twinSharePlanView>>;
  confirmShare(owner: string, id: string, input: z.infer<typeof twinShareConfirm>): Promise<z.infer<typeof twinGroupView>>;
  catalog(owner: string): Promise<z.infer<typeof twinCatalogView>>;
}
