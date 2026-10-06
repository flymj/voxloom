/**
 * Administrator approvals for using ANOTHER account's Agent in DingTalk private-task mode (design §6A.5).
 *
 * `<platformRoot>/control/task-mode-approvals.json`: a regular file owned by this uid with no group/other bits and a strict
 * schema. Any violation reads as NO approvals plus a fixed reason; nothing is ever half-trusted. An approval pins the Agent
 * id and revision, so an Agent whose instructions changed (revision moved) is no longer approved.
 */
import { constants, closeSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

export const TASK_MODE_APPROVALS_FILE = "task-mode-approvals.json";
export const MAX_TASK_MODE_APPROVALS = 500;
const MAX_BYTES = 512 * 1024;

export type TaskModeApprovalsReason = "approvals_unsafe" | "approvals_invalid" | "approvals_too_large" | "approvals_duplicate";

const TEXT = z.string().min(1).max(200);
const approvalSchema = z.strictObject({
  hostAccountId: TEXT, installationId: TEXT, agentId: TEXT,
  agentRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), approvedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
const fileSchema = z.strictObject({ version: z.literal(1), approvals: z.array(approvalSchema) });
export type TaskModeApproval = z.infer<typeof approvalSchema>;
export type TaskModeApprovalsRead = { approvals: TaskModeApproval[]; reason: TaskModeApprovalsReason | null; present: boolean };

const keyOf = (a: { hostAccountId: string; installationId: string }): string => JSON.stringify([a.hostAccountId, a.installationId]);
const none = (reason: TaskModeApprovalsReason | null, present: boolean): TaskModeApprovalsRead => ({ approvals: [], reason, present });

export class TaskModeApprovals {
  readonly #path: string;
  readonly #uid: number;
  readonly #now: () => number;
  constructor(platformRoot: string, options: { uid?: number; now?: () => number } = {}) {
    this.#path = join(platformRoot, "control", TASK_MODE_APPROVALS_FILE);
    this.#uid = options.uid ?? process.getuid?.() ?? -1;
    this.#now = options.now ?? Date.now;
  }

  /** Never throws. A missing file is a valid empty set (`present: false`); anything wrong is an empty set plus a reason. */
  read(): TaskModeApprovalsRead {
    let text: string;
    try {
      let fd: number;
      try { fd = openSync(this.#path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch (error) {
        return (error as { code?: unknown } | null)?.code === "ENOENT" ? none(null, false) : none("approvals_unsafe", true);
      }
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.uid !== this.#uid || (st.mode & 0o077) !== 0 || st.size > MAX_BYTES) return none("approvals_unsafe", true);
        text = readFileSync(fd, "utf8");
      } finally { closeSync(fd); }
    } catch { return none("approvals_unsafe", true); }
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return none("approvals_invalid", true); }
    const count = (raw as { approvals?: unknown } | null)?.approvals;
    if (Array.isArray(count) && count.length > MAX_TASK_MODE_APPROVALS) return none("approvals_too_large", true);
    const parsed = fileSchema.safeParse(raw);
    if (!parsed.success) return none("approvals_invalid", true);
    const seen = new Set<string>();
    for (const approval of parsed.data.approvals) {
      const key = keyOf(approval);
      if (seen.has(key)) return none("approvals_duplicate", true);
      seen.add(key);
    }
    return { approvals: parsed.data.approvals, reason: null, present: true };
  }

  list(): TaskModeApproval[] { return this.read().approvals; }

  isApproved(input: { hostAccountId: string; installationId: string; agentId: string; agentRevision: number }): boolean {
    return this.read().approvals.some(a => a.hostAccountId === input.hostAccountId && a.installationId === input.installationId
      && a.agentId === input.agentId && a.agentRevision === input.agentRevision);
  }

  /** Replaces any earlier approval of the same installation. Refuses (throws) to write over an unsafe or invalid file. */
  approve(input: { hostAccountId: string; installationId: string; agentId: string; agentRevision: number }): TaskModeApproval {
    const current = this.#writable();
    const approval = approvalSchema.parse({ ...input, approvedAt: this.#now() });
    const next = [...current.filter(a => keyOf(a) !== keyOf(approval)), approval];
    if (next.length > MAX_TASK_MODE_APPROVALS) throw new Error("approvals_too_large");
    this.#write(next);
    return approval;
  }

  revoke(input: { hostAccountId: string; installationId: string }): boolean {
    const current = this.#writable();
    const next = current.filter(a => keyOf(a) !== keyOf(input));
    if (next.length === current.length) return false;
    this.#write(next);
    return true;
  }

  #writable(): TaskModeApproval[] {
    const read = this.read();
    if (read.reason !== null) throw new Error(read.reason);
    return read.approvals;
  }

  #write(approvals: TaskModeApproval[]): void {
    mkdirSync(join(this.#path, ".."), { recursive: true, mode: 0o700 });
    const temp = `${this.#path}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ version: 1, approvals }, null, 2)}\n`, { mode: 0o600, flag: "w" });
    renameSync(temp, this.#path);
  }
}
