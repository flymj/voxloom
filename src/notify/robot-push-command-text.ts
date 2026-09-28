/**
 * The fixed requester reply 「确认推送 CODE」/「取消推送 CODE」. This module is
 * pure so the Chat platform can recognize the command at ingest without
 * loading worker-side stores (design 2026-09-28, D4).
 */
const COMMAND = /^\s*(确认推送|取消推送)\s*[:：]?\s*([A-Za-z0-9]{6})\s*[。.!！]?\s*$/u;

export interface RobotPushCommand {
  decision: "confirm" | "cancel";
  code: string;
}

/** Parses the fixed requester reply 「确认推送 CODE」/「取消推送 CODE」. */
export function parseRobotPushCommand(text: string): RobotPushCommand | null {
  const match = COMMAND.exec(text);
  if (match === null) return null;
  return { decision: match[1] === "确认推送" ? "confirm" : "cancel", code: match[2]!.toUpperCase() };
}
