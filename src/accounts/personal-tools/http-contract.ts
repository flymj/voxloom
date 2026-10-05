import { z } from "zod";
import type { PersonalAccountView, PersonalApprovalView, PersonalProvider, PersonalRequestAgent, PersonalTaskRequest } from "./model.ts";

/** Cookie-only parent session lookup. Never bind this port to a model or worker. */
export interface PersonalHttpAuth {
  user(request: Request): { userId: string } | null;
}

/** Owner-only prompt, not a provider challenge or proof of authentication. */
export interface PersonalAuthSessionView {
  sessionId: string;
  provider: PersonalProvider;
  status: "starting" | "awaiting_user" | "verifying" | "connected" | "failed" | "cancelled" | "expired" | "revoking" | "unsupported";
  expiresAt: number;
  step: null | { kind: "a1_callback"; authorizationUrl: string }
    | { kind: "dws_device"; verificationUrl: string; verificationCompleteUrl: string; userCode: string };
  errorCode: string | null;
}

/** Browser selection only. Access checks and catalog policy belong to the service. */
export interface PersonalTaskCreateInput {
  agent: PersonalRequestAgent;
  input: string;
  idempotencyKey: string;
}

/** Parent-private owner API, NOT a shared/model DTO. No Runtime result contract yet. */
export interface PersonalTaskView {
  request: PersonalTaskRequest;
  /** Sourced from Runtime/service, never inferred by this HTTP controller. */
  status: "waiting_for_account" | "waiting_for_approval" | "waiting_for_input" | "queued" | "running" | "completed" | "failed" | "cancelled" | "unknown" | "unavailable";
  approvals: PersonalApprovalView[];
  input: string;
  /** The Runtime's question, only while `status` is `waiting_for_input`; otherwise null. Never a ref or digest. */
  question: string | null;
}

/**
 * INTERNAL parent service port, not an external provider API. All operations must enforce
 * owner/resource access. accounts() reads cached views only. The service owns agent/catalog
 * resolution, callback origin/state/expiry/once checks, and task/approval CAS. No default driver.
 * Implementations return these public projections, never authoritative store/process objects.
 */
export interface PersonalHttpService {
  accounts(userId: string): Promise<PersonalAccountView[]>;
  authorize(userId: string, provider: PersonalProvider): Promise<PersonalAuthSessionView>;
  check(userId: string, provider: PersonalProvider): Promise<PersonalAccountView>;
  revoke(userId: string, provider: PersonalProvider): Promise<PersonalAccountView>;
  authSession(userId: string, sessionId: string): Promise<PersonalAuthSessionView>;
  callback(userId: string, sessionId: string, callbackUrl: string): Promise<PersonalAuthSessionView>;
  cancelAuth(userId: string, sessionId: string): Promise<void>;
  createTask(userId: string, input: PersonalTaskCreateInput): Promise<PersonalTaskView>;
  tasks(userId: string, limit: number): Promise<PersonalTaskView[]>;
  task(userId: string, taskId: string): Promise<PersonalTaskView>;
  resumeTask(userId: string, taskId: string, expectedRevision: number): Promise<PersonalTaskView>;
  replyTask(userId: string, taskId: string, expectedRevision: number, message: string): Promise<PersonalTaskView>;
  decideApproval(userId: string, taskId: string, approvalId: string, expectedRevision: number, decision: "approve" | "reject"): Promise<PersonalTaskView>;
  cancelTask(userId: string, taskId: string): Promise<void>;
}

// Every object is strict, including nested DTOs. Serialize the parsed copy, not the port's
// original value: TypeScript structural typing alone cannot prevent credential/execution extras.
const text = (maximum = 256) => z.string().min(1).max(maximum)
  .refine(value => value.isWellFormed() && !/[\u0000-\u001f\u007f-\u009f]/u.test(value));
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positive = integer.min(1);
export const personalUuidSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const provider = z.enum(["a1", "dws"]);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const taskInput = z.string().min(1).max(65_536).refine(value => value.trim().length > 0
  && value.isWellFormed() && Buffer.byteLength(value, "utf8") <= 65_536
  && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value));
const agent = z.object({ ownerAccountId: personalUuidSchema, agentId: text(), revision: integer }).strict();
export const personalTaskCreateSchema = z.object({ agent, input: taskInput, idempotencyKey: text() }).strict() satisfies z.ZodType<PersonalTaskCreateInput>;
export const personalEmptySchema = z.object({}).strict();
export const personalCallbackSchema = z.object({ callbackUrl: z.string().max(8192).refine(value => !value.includes("\0")) }).strict();
export const personalResumeSchema = z.object({ expectedRevision: positive }).strict();
/** Owner answer to a Runtime question. Same text rules and limits as the task input. */
export const personalReplySchema = personalResumeSchema.extend({ message: taskInput }).strict();
export const personalDecisionSchema = personalResumeSchema.extend({ decision: z.enum(["approve", "reject"]) }).strict();

const identity = z.object({ subjectId: text(512), displayName: text(), organizationId: text(512).nullable() }).strict();
const capability = z.object({ id: z.enum(["a1", "acode", "dws"]), ready: z.boolean(), reason: text(512).nullable() }).strict();
export const personalAccountSchema = z.object({
  provider, generation: integer, state: z.enum(["not_connected", "connected", "expired", "revoking", "unsupported"]),
  identity: identity.nullable(), checkedAt: integer.nullable(), capabilities: z.array(capability).max(2),
}).strict().refine(value => {
  const expected = value.provider === "a1" ? ["a1", "acode"] : ["dws"];
  return value.capabilities.length === expected.length && expected.every(id => value.capabilities.some(item => item.id === id));
}) satisfies z.ZodType<PersonalAccountView>;
export const personalAccountsSchema = z.array(personalAccountSchema).max(2)
  .refine(value => new Set(value.map(item => item.provider)).size === value.length);

function officialUrl(base: string) {
  // Same raw official authority/path rules as auth-protocol.ts (its helpers are private).
  // Do not normalize away userinfo, dot segments, case, slashes or ports. Query values are
  // intentionally retained in this owner-only prompt; no private challenge/envelope is required.
  return z.string().min(1).max(8192).refine(value => {
    if (!/^[\x21-\x7e]+$/.test(value) || /[#\\]/.test(value) || /%(?![\da-fA-F]{2})/.test(value)) return false;
    const location = value.split("?", 1)[0];
    return location === base || location === base.replace(".com/", ".com:443/");
  });
}
const authorizationUrl = officialUrl("https://login.alibaba-inc.com/oauth2/auth.htm");
const verificationUrl = officialUrl("https://login.dingtalk.com/oauth2/device/verify.htm");
export const personalAuthSessionSchema = z.object({
  sessionId: personalUuidSchema, provider,
  status: z.enum(["starting", "awaiting_user", "verifying", "connected", "failed", "cancelled", "expired", "revoking", "unsupported"]),
  expiresAt: integer,
  step: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("a1_callback"), authorizationUrl }).strict(),
    z.object({ kind: z.literal("dws_device"), verificationUrl, verificationCompleteUrl: verificationUrl,
      userCode: z.string().min(1).max(128).regex(/^[\x21-\x7e]+$/) }).strict(),
  ]).nullable(),
  errorCode: z.string().max(64).regex(/^[A-Za-z][A-Za-z0-9_]*$/).nullable(),
}).strict().refine(value => value.step === null || (value.provider === "a1" ? value.step.kind === "a1_callback" : value.step.kind === "dws_device")) satisfies z.ZodType<PersonalAuthSessionView>;

const actionId = z.enum(["a1.workitem.get", "a1.ci.run.get", "acode.project.get", "dws.doc.search", "dws.doc.fetch", "dws.todo.self.create"]);
const pin = z.object({ provider, generation: positive.nullable(), identity: identity.nullable() }).strict();
const taskRequest = z.object({
  requestId: personalUuidSchema, userId: personalUuidSchema,
  source: z.object({ provider: z.enum(["web", "dingtalk", "routine"]), connectionScope: text(512), conversationId: text(), messageId: text() }).strict(),
  agent,
  policy: z.object({ revision: integer, catalogRevision: positive,
    actionIds: z.array(actionId).min(1).max(6).refine(value => new Set(value).size === value.length) }).strict(),
  inputDigest: digest,
  accountPins: z.array(pin).max(2).refine(value => new Set(value.map(item => item.provider)).size === value.length),
  audience: z.literal("private"), createdAt: integer, revision: positive, revokedAt: integer.nullable(),
}).strict() satisfies z.ZodType<PersonalTaskRequest>;
const approval = z.object({
  operationId: personalUuidSchema, requestId: personalUuidSchema, actionId, digest, provider,
  bindingGeneration: positive, approvalClass: z.enum(["admission", "caller_exact"]),
  targetSummary: text(1024), effectSummary: text(1024), approvalId: personalUuidSchema,
  operationRevision: positive, revision: positive, state: z.enum(["pending", "approved", "consumed", "rejected"]),
  createdAt: integer, expiresAt: integer,
}).strict() satisfies z.ZodType<PersonalApprovalView>;
export const personalTaskSchema = z.object({
  request: taskRequest,
  status: z.enum(["waiting_for_account", "waiting_for_approval", "waiting_for_input", "queued", "running", "completed", "failed", "cancelled", "unknown", "unavailable"]),
  // Bounded owner-private review batch. Larger histories need a future explicit pagination contract.
  approvals: z.array(approval).max(100), input: taskInput,
  question: z.string().min(1).max(6_000).nullable(),
}).strict().refine(value => value.approvals.every(item => item.requestId === value.request.requestId)
  && (value.question === null || value.status === "waiting_for_input")) satisfies z.ZodType<PersonalTaskView>;
