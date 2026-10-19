export const STATUS_CODES = ["received", "running", "waiting_input", "waiting_approval", "waiting_account"] as const;
export type StatusCode = typeof STATUS_CODES[number];
export const STAGE_CODES = ["run_started", "tool_batch", "tool_batch_done", "reply_started"] as const;
export type StageCode = typeof STAGE_CODES[number];
export const STATUS_TEXT: Record<StatusCode, string> = {
  received: "已接收",
  running: "执行中",
  waiting_input: "等你回复",
  waiting_approval: "等你确认",
  waiting_account: "等连接账号",
};
export const STAGE_TEXT: Record<StageCode, string> = {
  run_started: "已开始梳理请求，正在确认处理范围与可用资料",
  tool_batch: "正在获取和核对任务所需信息",
  tool_batch_done: "当前步骤已返回，正在检查结果",
  reply_started: "正在核对已获取的信息，准备下一步处理",
};
export const TERMINAL_CODES = ["completed", "failed", "cancelled", "not_started", "stream_lost", "partial"] as const;
export type TerminalCode = typeof TERMINAL_CODES[number];
export type UserRunEvent =
  | { kind: "status"; code: StatusCode }
  | { kind: "stage"; code: StageCode }
  | { kind: "body.start"; outputId: string }
  | { kind: "body.delta"; outputId: string; delta: string }
  | { kind: "body.reset"; outputId: string; reasonCode: string }
  | { kind: "body.commit"; outputId: string; text: string; purpose?: "progress" }
  | { kind: "question"; text: string }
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
