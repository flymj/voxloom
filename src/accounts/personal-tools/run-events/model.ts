import { z } from "zod";

/** Frozen button labels; wire callers must already normalize whitespace. */
export const questionChoiceLabelsSchema = z.array(z.string().min(1).refine(value =>
  value === value.trim() && Array.from(value).length <= 200 && !/[\p{Cc}\p{Cf}]/u.test(value)
)).min(1).max(8).refine(values => new Set(values).size === values.length);
export const questionEventInteractionSchema = z.object({
  token: z.string().uuid(), choices: questionChoiceLabelsSchema,
}).strict();
export type QuestionEventInteraction = z.infer<typeof questionEventInteractionSchema>;

export const STATUS_CODES = ["received", "running", "waiting_input", "waiting_approval", "waiting_account"] as const;
export type StatusCode = typeof STATUS_CODES[number];
export const STAGE_CODES = ["run_started", "tool_batch", "tool_batch_done", "reply_started"] as const;
export type StageCode = typeof STAGE_CODES[number];
export const STATUS_TEXT: Record<StatusCode, string> = {
  received: "已接收",
  running: "思考中",
  waiting_input: "等你回复",
  waiting_approval: "等你确认",
  waiting_account: "等连接账号",
};
/** Short stage names for the console and protocol status. Stream cards do not use these as progress copy. */
export const STAGE_TEXT: Record<StageCode, string> = {
  run_started: "已开始处理",
  tool_batch: "正在执行步骤",
  tool_batch_done: "步骤已返回",
  reply_started: "正在生成回复",
};
export const TERMINAL_CODES = ["completed", "failed", "cancelled", "not_started", "stream_lost", "partial"] as const;
export type TerminalCode = typeof TERMINAL_CODES[number];
export interface PeerReplyAgent { ownerAccountId: string; agentId: string; name: string }
export type UserRunEvent =
  | { kind: "status"; code: StatusCode }
  | { kind: "stage"; code: StageCode }
  | { kind: "body.start"; outputId: string }
  | { kind: "body.delta"; outputId: string; delta: string }
  | { kind: "body.reset"; outputId: string; reasonCode: string }
  | { kind: "body.commit"; outputId: string; text: string; purpose?: "progress" }
  | { kind: "user.steer"; inputId: string; text: string }
  /** A callee Agent's answer shown to the user as its own message (`agent_call` with `reply: "direct"`); written by the parent on the caller's run, never by an executor. */
  | { kind: "peer.reply"; callId: string; agent: PeerReplyAgent; remote: boolean; text: string; at: number }
  | { kind: "question"; text: string; interaction?: QuestionEventInteraction }
  | { kind: "terminal"; code: TerminalCode; reasonCode?: string; resultOutputId?: string; modelFailureLine?: string };
export interface SourceIdentity { taskId: string; runRound: number; sourceSeq: number }
export interface LoggedEvent { readSeq: number; source: SourceIdentity; event: UserRunEvent; at: number }
export interface BodyCheckpoint {
  watermark: number;
  committed: Record<string, string>;
  candidate: { outputId: string; text: string } | null;
}
export function isMergeable(event: UserRunEvent): boolean {
  return event.kind === "body.delta" || event.kind === "stage";
}
