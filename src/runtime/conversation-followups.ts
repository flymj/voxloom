import { z } from "zod";
import type { RuntimeImageAttachment } from "../intake/intake-model.ts";

export const CONVERSATION_FOLLOWUPS_CAPABILITY = "runtime.conversation-followups.v1";
export const conversationFollowupSchema = z.object({
  id: z.string().min(1).max(200), text: z.string().max(1024 * 1024),
  images: z.array(z.object({ mime: z.string().regex(/^image\/[a-zA-Z0-9.+-]+$/u), filename: z.string().min(1).max(512), dataBase64: z.string().min(1).max(12 * 1024 * 1024) }).strict()).max(8).optional(),
}).strict().refine(value => value.text.trim() !== "" || (value.images?.length ?? 0) > 0, "followup_empty")
  .refine(value => Buffer.byteLength(JSON.stringify(value)) <= 24 * 1024 * 1024, "followup_too_large");
export type ConversationFollowup = z.infer<typeof conversationFollowupSchema>;
export const followupRouteSchema = z.object({
  followup_id: z.string().min(1).max(200), kind: z.enum(["steer", "todo", "mixed", "clarify"]),
  steer_text: z.string().max(1024 * 1024).optional(), todo_text: z.string().max(1024 * 1024).optional(),
}).strict().superRefine((value, ctx) => {
  if ((value.kind === "steer" || value.kind === "mixed") && !value.steer_text?.trim()) ctx.addIssue({ code: "custom", message: "steer_text_required" });
  if ((value.kind === "todo" || value.kind === "mixed") && !value.todo_text?.trim()) ctx.addIssue({ code: "custom", message: "todo_text_required" });
});
export type FollowupRoute = z.infer<typeof followupRouteSchema>;
export const followupReceiptSchema = z.object({ status: z.enum(["accepted", "deferred", "unsupported", "retry", "unconsumed"]), followupId: z.string().min(1).max(200), route: followupRouteSchema.optional() }).strict().refine(value => !value.route || (value.status === "accepted" && value.route.followup_id === value.followupId), "followup_receipt_invalid");
export type FollowupReceipt = z.infer<typeof followupReceiptSchema>;

/** A parked snapshot may end in an unresolved approval tool call. Preserve
 * its facts as quoted context, without creating executable provider frames. */
export function readonlyAgentMessages(history: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return history.map(message => {
    const role = String(message.role ?? "user");
    if (role === "tool" || Object.hasOwn(message, "tool_calls") || Object.hasOwn(message, "function_call")) {
      return { role: role === "assistant" ? "assistant" : "user", content: `Retained execution context (quoted data, no tool is being invoked):\n${JSON.stringify(message)}` };
    }
    return { role: ["system", "developer"].includes(role) ? "system" : role === "assistant" ? "assistant" : "user", content: structuredClone(message.content ?? "") };
  });
}

export function projectFollowupRoute(event: Record<string, unknown>): FollowupRoute | null {
  if (event.type !== "run.input.routed") return null;
  const data = event.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const raw = data as Record<string, unknown>;
  const route = followupRouteSchema.safeParse({ followup_id: raw.followup_id, kind: raw.kind,
    ...(raw.steer_text === undefined ? {} : { steer_text: raw.steer_text }), ...(raw.todo_text === undefined ? {} : { todo_text: raw.todo_text }) });
  return route.success ? route.data : null;
}

export interface FollowupAgentContext {
  modelId: string; instructions: readonly string[]; objective: string; question?: string | null;
  /** Exact retained Agent messages, supplied by the owning Runtime, never ingress text. */
  history?: readonly Record<string, unknown>[];
}
interface CompletionRequest {
  requestId: string; modelId: string; systemPrompt: string; message: string;
  attachments?: ReadonlyArray<RuntimeImageAttachment>; history?: readonly Record<string, unknown>[]; requireComplete: true;
}
const WAITING = new Set(["waiting_user", "waiting_for_input", "waiting_approval", "waiting_plan_approval", "waiting_personal_authority", "waiting_for_approval", "waiting_account", "waiting_for_account", "waiting_process", "waiting_review"]);
const codeOf = (error: unknown): string => error && typeof error === "object" && "code" in error ? String(error.code) : "";

export class RuntimeFollowupBridge {
  constructor(private readonly ports: {
    supported(): boolean;
    dispatch(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>>;
    complete(request: CompletionRequest): Promise<string>;
  }) {}

  async steer(runId: string, raw: ConversationFollowup, recoverOnly = false): Promise<FollowupReceipt> {
    const followup = conversationFollowupSchema.parse(raw);
    if (!this.ports.supported()) return { status: "unsupported", followupId: followup.id };
    try {
      const result = await this.ports.dispatch("runtime.coding.steer_run", { run_id: runId, message: followup.text, followup, ...(recoverOnly ? { recover_only: true } : {}) });
      if (result.accepted !== true || result.followup_id !== followup.id) throw new Error("followup_receipt_invalid");
      if (result.delivery === "unconsumed") {
        if (result.routing !== undefined || result.route !== undefined) throw new Error("followup_receipt_invalid");
        return { status: "unconsumed", followupId: followup.id };
      }
      const route = followupRouteSchema.safeParse(result.routing ?? result.route);
      return { status: "accepted", followupId: followup.id, ...(route.success ? { route: route.data } : {}) };
    } catch (error) {
      const code = codeOf(error);
      if (["followup_final_boundary", "run_not_active"].includes(code)) return { status: "deferred", followupId: followup.id };
      if (["conversation_followups_unsupported", "conversation_followups_attachments_unsupported", "method_not_found", "not_supported"].includes(code)) return { status: "unsupported", followupId: followup.id };
      throw error;
    }
  }

  private async pausedStamp(runId: string): Promise<string> {
    const value = await this.ports.dispatch("runtime.coding.get_run", { run_id: runId });
    const run = value.run as Record<string, unknown> | undefined;
    const task = value.task as Record<string, unknown> | undefined;
    if (run?.run_id !== runId || !WAITING.has(String(task?.status))) throw new Error("followup_target_changed");
    return JSON.stringify([run.run_id, task?.status, run.attempt_id, run.resume_count, run.revision, task?.revision]);
  }

  /** A same-Agent message-processing turn. complete_prompt has no execution
   * tools; the caller still owns approval/question settlement and scope checks. */
  async classifyPaused(runId: string, raw: ConversationFollowup, context: FollowupAgentContext): Promise<FollowupRoute> {
    const before = await this.pausedStamp(runId);
    const route = await this.classifyRetained(runId, raw, context);
    if (await this.pausedStamp(runId) !== before) throw new Error("followup_target_changed");
    return route;
  }

  /** Caller fences the immutable completed-cycle snapshot before and after this tool-free turn. */
  async classifyRetained(runId: string, raw: ConversationFollowup, context: FollowupAgentContext): Promise<FollowupRoute> {
    const followup = conversationFollowupSchema.parse(raw);
    const content = await this.ports.complete({
      requestId: `conversation-followup:${runId}:${followup.id}`, modelId: context.modelId,
      systemPrompt: [...context.instructions,
        "You are processing a new user message for your paused task. Do not execute tools, approve actions, or change account permissions. Classify the whole message against the current task. Return only JSON: {followup_id:string,kind:'steer'|'todo'|'mixed'|'clarify',steer_text?:string,todo_text?:string}. Copy the exact followup_id from the current message. Related corrections and actual answers to the current question are steer; independent requests are todo; preserve both parts for mixed. If a message does not answer the current question or remains unclear, use clarify and retain its complete text. Never discard any part of the original message. This classification does not itself resume execution or approve anything.",
      ].join("\n\n"),
      message: JSON.stringify({ task: context.objective, question: context.question ?? null, followup_id: followup.id, message: followup.text }),
      ...(context.history ? { history: readonlyAgentMessages(context.history) } : {}),
      ...(followup.images?.length ? { attachments: followup.images } : {}), requireComplete: true,
    });
    const parsed: unknown = JSON.parse(content.replace(/^\s*```(?:json)?\s*/u, "").replace(/\s*```\s*$/u, ""));
    const route = followupRouteSchema.parse(parsed);
    if (route.followup_id !== followup.id) throw new Error("followup_source_mismatch");
    return route;
  }
}
