export type TwinCardFlowStatus = 1 | 2 | 3 | 4 | 5;

export interface TwinCardCreateInput {
  conversationId: string;
  content: string;
  flowStatus: TwinCardFlowStatus;
}
export interface TwinCardUpdateInput {
  bizId: string;
  content: string;
  flowStatus: TwinCardFlowStatus;
}
export interface TwinCardCreateCommand extends TwinCardCreateInput {
  twinId: string;
  triggerMessageId: string;
  idempotencyKey: string;
}
export interface TwinCardUpdateCommand extends TwinCardUpdateInput {
  twinId: string;
  conversationId: string;
  triggerMessageId: string;
  idempotencyKey: string;
}
export interface TwinCardDwsPort {
  createCard(identity: import("./model.ts").TwinIdentity, input: TwinCardCreateCommand, signal: AbortSignal): Promise<TwinCardCreateReceipt>;
  updateCard(identity: import("./model.ts").TwinIdentity, input: TwinCardUpdateCommand, signal: AbortSignal): Promise<TwinCardUpdateReceipt>;
}
export type TwinCardCreateReceipt =
  | { status: "created"; bizId: string }
  | { status: "failed" | "unknown"; reason: string };
export type TwinCardUpdateReceipt =
  | { status: "updated" }
  | { status: "failed" | "unknown"; reason: string };

const FLOW = new Set([1, 2, 3, 4, 5]);
const UNSAFE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u;

function text(value: unknown, max: number): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max || UNSAFE.test(value)) throw new Error("invalid_twin_card_command");
  return value;
}
function flow(value: unknown): TwinCardFlowStatus {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || !FLOW.has(value)) throw new Error("invalid_twin_card_command");
  return value as TwinCardFlowStatus;
}
function bizId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512 || !/^[A-Za-z0-9_+=/.:-]+$/u.test(value)) throw new Error("invalid_twin_card_receipt");
  return value;
}
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function reason(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() !== "" ? value.replace(/\s+/gu, " ").slice(0, 240) : fallback;
}

export function twinCardCreateArgv(input: TwinCardCreateInput): string[] {
  return ["chat", "+messages-send-card", "--group", text(input.conversationId, 512), "--content", text(input.content, 32_768), "--flow-status", String(flow(input.flowStatus)), "-f", "json"];
}

export function twinCardUpdateArgv(input: TwinCardUpdateInput): string[] {
  return ["chat", "+messages-update-card", "--biz-id", bizId(input.bizId), "--content", text(input.content, 32_768), "--flow-status", String(flow(input.flowStatus)), "-f", "json"];
}

export function parseTwinCardCreate(stdout: string): TwinCardCreateReceipt {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { return { status: "unknown", reason: "card_create_unparsed" }; }
  const outer = record(value);
  if (!outer) return { status: "unknown", reason: "card_create_unparsed" };
  if (outer.success === false || outer.error !== undefined) return { status: "failed", reason: reason(outer.message, "card_create_failed") };
  const candidates = [outer.bizId, record(outer.result)?.bizId, record(outer.data)?.bizId];
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    try { return { status: "created", bizId: bizId(candidate) }; } catch { return { status: "unknown", reason: "card_create_bad_biz_id" }; }
  }
  return { status: "unknown", reason: "card_create_missing_biz_id" };
}

export function parseTwinCardUpdate(stdout: string): TwinCardUpdateReceipt {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { return { status: "unknown", reason: "card_update_unparsed" }; }
  const outer = record(value);
  if (!outer) return { status: "unknown", reason: "card_update_unparsed" };
  if (outer.success === false || outer.result === false || outer.error !== undefined) return { status: "failed", reason: reason(outer.message, "card_update_failed") };
  if (outer.success === true || outer.result === true) return { status: "updated" };
  return { status: "unknown", reason: "card_update_unconfirmed" };
}
