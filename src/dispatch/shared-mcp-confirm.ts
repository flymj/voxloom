/**
 * Confirmation of group-shared MCP write calls. One router backs the dispatcher's mount host as its only confirmation port:
 * a held write call is keyed by the run (the inbox id), the prompt goes to the group and names the initiator, and only that
 * same sender's reply 「@机器人 确认 CODE」/「@机器人 取消 CODE」 in the same conversation can settle it. Nothing here approves on its own;
 * expiry, abort and an unknown run all end as "not executed".
 */
import { createHash } from "node:crypto";
import { McpApprovals, parseMcpConfirmationReply } from "../accounts/personal-tools/mcp-approvals.ts";
import type { McpConfirmationPort } from "../mcp/mount-server.ts";

export const SHARED_MCP_CONFIRMATION_TTL_MS = 240_000;
import { SHARED_MCP_HIGH_HOURLY_LIMIT, SHARED_MCP_WRITE_HOURLY_LIMIT } from "../mcp/shared-mcp.ts";

/** Approved shared calls per installation and hour: write 20, high-risk 5 (counted separately by level). */
export { SHARED_MCP_HIGH_HOURLY_LIMIT, SHARED_MCP_WRITE_HOURLY_LIMIT };

export interface SharedMcpRunContext {
  installationId: string;
  connectionId: string;
  conversationId: string;
  senderId: string;
  senderDisplayName: string;
  /** Who executes the write (the account whose credentials the share uses), as the group sees it. */
  hostLabel: string;
  /** Transport event of the inbox the run answers; carried so the prompt can be delivered as a reply to it. */
  inboundTransportEventId?: string | undefined;
}

export type SharedMcpAuditOutcome = "requested" | "approved" | "rejected" | "expired" | "hourly_limit" | "unknown_code" | "prompt_failed";

/** Short digest of a confirmation code: enough to tell two codes apart in the audit, never the code itself. */
export function confirmationCodeDigest(code: string): string {
  return createHash("sha256").update(code.toUpperCase()).digest("hex").slice(0, 12);
}

export interface SharedMcpConfirmationAudit {
  outcome: SharedMcpAuditOutcome;
  senderId: string;
  serverId: string;
  tool: string;
  inboxId: string;
  argsSummary: string;
  level: "write" | "high";
  /** Confirmation id of the held call; absent for rows written before a confirmation exists. */
  approvalId?: string | undefined;
  /** Digest of the issued (or, for `unknown_code`, the typed) code. */
  codeDigest?: string | undefined;
}

export interface SharedMcpPrompt {
  runRef: string;
  approvalId: string;
  context: SharedMcpRunContext;
  text: string;
}

export type SharedMcpReplyDecision = "approved" | "rejected" | "unknown_code";

export interface SharedMcpConfirmationRouter {
  /** Returns the unregister call, which also ends the run's open confirmations. */
  register(runRef: string, context: SharedMcpRunContext): () => void;
  readonly port: McpConfirmationPort;
  decideReply(input: { connectionId: string; conversationId: string; senderId: string; text: string }): SharedMcpReplyDecision | null;
}

const reasonLabel = (reason: "destructive" | "external_send" | undefined): string =>
  reason === "external_send" ? "对外发送" : reason === "destructive" ? "破坏性" : "不可逆或影响较大";

const TAIL_REPLY = /(?:确认|取消)\s+[A-Za-z0-9]{6}\s*[。.!！]?\s*$/u;

/** The reply with a leading @mention removed. Handles both a stripped text and one that still starts with 「@name」. */
export function parseSharedMcpReply(text: string): { decision: "approve" | "reject"; code: string } | null {
  const direct = parseMcpConfirmationReply(text);
  if (direct !== null) return direct;
  const trimmed = text.trim();
  if (!trimmed.startsWith("@")) return null;
  const tail = TAIL_REPLY.exec(trimmed);
  return tail === null ? null : parseMcpConfirmationReply(tail[0]);
}

export function createSharedMcpConfirmationRouter(options: {
  approvals?: McpApprovals | undefined;
  send: (prompt: SharedMcpPrompt) => void | Promise<void>;
  audit: (installationId: string, detail: SharedMcpConfirmationAudit) => void;
  /** Approved calls of `level` since `sinceMs` (rows recorded before levels existed count as write). */
  countApprovedSince: (installationId: string, sinceMs: number, level: "write" | "high") => number;
  now?: (() => number) | undefined;
  ttlMs?: number | undefined;
  hourlyLimit?: number | undefined;
  highHourlyLimit?: number | undefined;
}): SharedMcpConfirmationRouter {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? SHARED_MCP_CONFIRMATION_TTL_MS;
  const hourlyLimit = options.hourlyLimit ?? SHARED_MCP_WRITE_HOURLY_LIMIT;
  const highHourlyLimit = options.highHourlyLimit ?? SHARED_MCP_HIGH_HOURLY_LIMIT;
  const approvals = options.approvals ?? new McpApprovals({ ttlMs, now });
  const runs = new Map<string, SharedMcpRunContext>();
  /** approvalId -> run, only while pending: what makes `unknown_code` possible for a sender. */
  const pending = new Map<string, string>();
  const audit = (context: SharedMcpRunContext, runRef: string, outcome: SharedMcpAuditOutcome, serverId: string, tool: string, argsSummary: string, level: "write" | "high",
    extra: { approvalId?: string; codeDigest?: string } = {}): void => {
    try {
      options.audit(context.installationId, { outcome, senderId: context.senderId, serverId, tool, inboxId: runRef, argsSummary, level, ...extra });
    } catch {
      // auditing must never break a call
    }
  };

  const port: McpConfirmationPort = {
    async request(input) {
      const context = runs.get(input.runRef);
      if (context === undefined) return "rejected";
      if (input.signal.aborted) return "expired";
      const level = input.level === "high" ? "high" : "write";
      if (options.countApprovedSince(context.installationId, now() - 3_600_000, level) >= (level === "high" ? highHourlyLimit : hourlyLimit)) {
        audit(context, input.runRef, "hourly_limit", input.serverId, input.tool, input.argsSummary, level);
        return "rejected";
      }
      const created = approvals.create({
        userId: context.senderId, requestId: input.runRef, agentName: context.hostLabel,
        serverId: input.serverId, tool: input.tool, argsSummary: input.argsSummary,
        level, reason: input.reason,
      });
      const { view, settled } = created;
      pending.set(view.approvalId, input.runRef);
      const onAbort = (): void => approvals.abandon(view.approvalId);
      input.signal.addEventListener("abort", onAbort, { once: true });
      const ids = { approvalId: view.approvalId, codeDigest: confirmationCodeDigest(view.code) };
      audit(context, input.runRef, "requested", view.serverId, view.tool, view.argsSummary, level, ids);
      try {
        const minutes = Math.max(1, Math.ceil(ttlMs / 60_000));
        const kind = level === "high" ? `高风险操作（${reasonLabel(input.reason)}）` : "写操作";
        const text = `@${context.senderDisplayName} 机器人将使用本群共享的${kind}「${view.serverId}/${view.tool}」（参数：${view.argsSummary}），由 ${context.hostLabel} 的账号执行。`
          + `回复「@机器人 确认 ${view.code}」执行，或「@机器人 取消 ${view.code}」拒绝，${minutes} 分钟内有效。`;
        await options.send({ runRef: input.runRef, approvalId: view.approvalId, context, text });
      } catch {
        // The group never saw the prompt: nobody can answer it, so it is abandoned and recorded as such.
        audit(context, input.runRef, "prompt_failed", view.serverId, view.tool, view.argsSummary, level, ids);
        approvals.abandon(view.approvalId);
      }
      if (input.signal.aborted) approvals.abandon(view.approvalId);
      const outcome = await settled;
      input.signal.removeEventListener("abort", onAbort);
      pending.delete(view.approvalId);
      audit(context, input.runRef, outcome, view.serverId, view.tool, view.argsSummary, level, ids);
      return outcome;
    },
  };

  return {
    port,
    register(runRef, context) {
      runs.set(runRef, context);
      return () => {
        if (runs.get(runRef) === context) runs.delete(runRef);
        approvals.expireTask(runRef);
      };
    },
    decideReply({ connectionId, conversationId, senderId, text }) {
      const reply = parseSharedMcpReply(text);
      if (reply === null) return null;
      const mine = [...runs].filter(([, run]) => run.connectionId === connectionId && run.conversationId === conversationId && run.senderId === senderId);
      if (!mine.some(([runRef]) => approvals.hasPending(runRef) && [...pending.values()].includes(runRef))) return null;
      for (const [runRef] of mine) {
        const decided = approvals.decideByCode(senderId, runRef, reply.code, reply.decision);
        if (decided !== null) return decided.state === "approved" ? "approved" : "rejected";
      }
      const first = mine[0]?.[1];
      if (first !== undefined) audit(first, mine[0]![0], "unknown_code", "", "", "", "write", { codeDigest: confirmationCodeDigest(reply.code) });
      return "unknown_code";
    },
  };
}
