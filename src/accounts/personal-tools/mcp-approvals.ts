/**
 * User confirmation of a write-tier MCP tool call (see src/mcp/mount-server.ts). Same shape as the self-change approvals: a
 * per-task in-memory record decided by the owner over POST /api/auth/v1/personal-tasks/:id/approvals/:aid with the record's CAS
 * revision, or from the DingTalk conversation by quoting the record's 6-character code (「确认 CODE」/「取消 CODE」).
 *
 * The record freezes what the user is asked about: server id, tool name and a bounded, secret-scrubbed argument summary, all
 * produced by the host. The held tool call waits on `settled`; nothing here ever approves on its own. In memory only: a restart
 * drops the record, the held call dies with the run, and nothing is executed.
 */
import { randomInt, randomUUID } from "node:crypto";

/**
 * How long a confirmation stays valid. The Runtime caps an MCP request at 300 seconds and cancels the held call after that,
 * so a longer window would only be a promise the call can no longer keep.
 */
export const MCP_CONFIRMATION_TTL_MS = 270_000;
const PER_TASK_MAX = 20;
const TOTAL_MAX = 500;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_PATTERN = /^[A-Z0-9]{6}$/u;

export type McpApprovalState = "pending" | "approved" | "rejected" | "expired";
export type McpApprovalOutcome = "approved" | "rejected" | "expired";
export interface McpApprovalView {
  approvalId: string;
  requestId: string;
  kind: "mcp_tool";
  /** Display name of the Agent that asked. */
  agentName: string;
  state: McpApprovalState;
  /** CAS revision of this approval, like the DWS approval's. */
  revision: number;
  serverId: string;
  tool: string;
  argsSummary: string;
  /** `high`: a high-risk tool, confirmed per call with its reason; never covered by any "approve all" (none exists). */
  level: "write" | "high";
  reason?: "destructive" | "external_send" | undefined;
  /** Confirmation code quoted in the DingTalk reply; owner-private. */
  code: string;
  createdAt: number;
  expiresAt: number;
  /** Fixed host text once decided or ended; null while pending. */
  outcome: string | null;
}
export type McpApprovalErrorCode = "not_found" | "conflict";
export class McpApprovalError extends Error {
  constructor(readonly code: McpApprovalErrorCode) { super(code); this.name = "McpApprovalError"; }
}

const OUTCOMES: Record<Exclude<McpApprovalState, "pending">, string> = {
  approved: "你已批准，工具正在执行。",
  rejected: "你已拒绝，工具没有执行。",
  expired: "确认已过期，工具没有执行。",
};

interface Record_ extends McpApprovalView {
  userId: string;
  settle: (outcome: McpApprovalOutcome) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

export function newMcpConfirmationCode(): string {
  let code = "";
  for (let index = 0; index < 6; index += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]!;
  return code;
}

/** The normalized code of a user reply, or null when it is not shaped like one. */
export function normalizeMcpConfirmationCode(value: string): string | null {
  const code = value.trim().toUpperCase();
  return CODE_PATTERN.test(code) ? code : null;
}

export class McpApprovals {
  readonly #records = new Map<string, Record_>();
  readonly #now: () => number;
  readonly #ttl: number;
  constructor(options: { now?: () => number; ttlMs?: number } = {}) {
    this.#now = options.now ?? Date.now;
    this.#ttl = options.ttlMs ?? MCP_CONFIRMATION_TTL_MS;
  }

  get ttlMs(): number { return this.#ttl; }

  /** A new pending approval and the promise that settles with its fate. Expiry settles it on its own. */
  create(input: { userId: string; requestId: string; agentName: string; serverId: string; tool: string; argsSummary: string; level?: "write" | "high" | undefined; reason?: "destructive" | "external_send" | undefined }): { view: McpApprovalView; settled: Promise<McpApprovalOutcome> } {
    const mine = [...this.#records.values()].filter(record => record.requestId === input.requestId);
    if (mine.length >= PER_TASK_MAX) this.#drop(mine[0]!.approvalId);
    if (this.#records.size >= TOTAL_MAX) this.#drop(this.#records.keys().next().value!);
    const time = this.#now();
    let settle!: (outcome: McpApprovalOutcome) => void;
    const settled = new Promise<McpApprovalOutcome>(resolve => { settle = resolve; });
    let code = newMcpConfirmationCode();
    // Codes only need to be unique among the task's open approvals; a collision is re-drawn.
    while ([...this.#records.values()].some(record => record.requestId === input.requestId && record.state === "pending" && record.code === code)) code = newMcpConfirmationCode();
    const record: Record_ = {
      approvalId: randomUUID(), requestId: input.requestId, kind: "mcp_tool", agentName: input.agentName.slice(0, 120), state: "pending", revision: 1,
      serverId: input.serverId, tool: input.tool.slice(0, 128), argsSummary: input.argsSummary.slice(0, 300), code,
      level: input.level === "high" ? "high" : "write", ...(input.level === "high" && input.reason !== undefined ? { reason: input.reason } : {}),
      createdAt: time, expiresAt: time + this.#ttl, outcome: null, userId: input.userId, settle, timer: null,
    };
    record.timer = setTimeout(() => this.#expire(record, Number.POSITIVE_INFINITY), this.#ttl);
    (record.timer as { unref?: () => void }).unref?.();
    this.#records.set(record.approvalId, record);
    return { view: this.#view(record), settled };
  }

  has(userId: string, requestId: string, approvalId: string): boolean {
    const record = this.#records.get(approvalId);
    return record !== undefined && record.userId === userId && record.requestId === requestId;
  }

  list(userId: string, requestId: string): McpApprovalView[] {
    const time = this.#now();
    return [...this.#records.values()].filter(record => record.userId === userId && record.requestId === requestId)
      .map(record => { this.#expire(record, time); return this.#view(record); });
  }

  hasPending(requestId: string): boolean {
    const time = this.#now();
    for (const record of this.#records.values()) {
      if (record.requestId !== requestId) continue;
      this.#expire(record, time);
      if (record.state === "pending") return true;
    }
    return false;
  }

  /** The oldest still-pending approval of the task, or null. */
  firstPending(userId: string, requestId: string): McpApprovalView | null {
    return this.list(userId, requestId).find(view => view.state === "pending") ?? null;
  }

  /** The owner's decision over the approvals route: pending, unexpired and `expectedRevision` is the current CAS revision. */
  decide(userId: string, requestId: string, approvalId: string, expectedRevision: number, decision: "approve" | "reject"): McpApprovalView {
    const record = this.#records.get(approvalId);
    if (record === undefined || record.userId !== userId || record.requestId !== requestId) throw new McpApprovalError("not_found");
    this.#expire(record, this.#now());
    if (record.state !== "pending" || record.revision !== expectedRevision) throw new McpApprovalError("conflict");
    return this.#end(record, decision === "approve" ? "approved" : "rejected");
  }

  /** The requester's reply in the conversation: matched by code within the task, never across tasks or users. Null when no pending approval has that code. */
  decideByCode(userId: string, requestId: string, code: string, decision: "approve" | "reject"): McpApprovalView | null {
    const normalized = normalizeMcpConfirmationCode(code);
    if (normalized === null) return null;
    const time = this.#now();
    for (const record of this.#records.values()) {
      if (record.userId !== userId || record.requestId !== requestId || record.code !== normalized) continue;
      this.#expire(record, time);
      if (record.state !== "pending") continue;
      return this.#end(record, decision === "approve" ? "approved" : "rejected");
    }
    return null;
  }

  /** The held call went away (run revoked, client disconnected): the approval can no longer be acted on. */
  abandon(approvalId: string): void {
    const record = this.#records.get(approvalId);
    if (record !== undefined && record.state === "pending") this.#end(record, "expired");
  }

  /** Ends every open approval of a task (cancelled / finished): nothing is executed. */
  expireTask(requestId: string): void {
    for (const record of this.#records.values()) if (record.requestId === requestId && record.state === "pending") this.#end(record, "expired");
  }

  #expire(record: Record_, time: number): void { if (record.state === "pending" && time >= record.expiresAt) this.#end(record, "expired"); }
  #end(record: Record_, state: Exclude<McpApprovalState, "pending">): McpApprovalView {
    record.state = state;
    record.revision += 1;
    record.outcome = OUTCOMES[state];
    if (record.timer !== null) clearTimeout(record.timer);
    record.timer = null;
    record.settle(state);
    return this.#view(record);
  }
  #drop(approvalId: string): void {
    const record = this.#records.get(approvalId);
    if (record !== undefined && record.state === "pending") this.#end(record, "expired");
    this.#records.delete(approvalId);
  }
  #view(record: Record_): McpApprovalView {
    return { approvalId: record.approvalId, requestId: record.requestId, kind: "mcp_tool", agentName: record.agentName, state: record.state, revision: record.revision,
      serverId: record.serverId, tool: record.tool, argsSummary: record.argsSummary, level: record.level, ...(record.reason === undefined ? {} : { reason: record.reason }), code: record.code,
      createdAt: record.createdAt, expiresAt: record.expiresAt, outcome: record.outcome };
  }
}

const REPLY = /^\s*(确认|取消)\s+([A-Za-z0-9]{6})\s*[。.!！]?\s*$/u;
/**
 * The fixed requester reply 「确认 CODE」/「取消 CODE」. The space is required, so the robot-push replies 「确认推送 CODE」/「取消推送 CODE」
 * and the bare 「取消」 (cancel the task) never match.
 */
export function parseMcpConfirmationReply(text: string): { decision: "approve" | "reject"; code: string } | null {
  const match = REPLY.exec(text);
  if (match === null) return null;
  return { decision: match[1] === "确认" ? "approve" : "reject", code: match[2]!.toUpperCase() };
}
