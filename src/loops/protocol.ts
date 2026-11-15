import { z } from 'zod';
export const AGENT_LOOP_PROVIDER_ID = 'voxloom.agent-loop';
export const AGENT_LOOP_NAMESPACE = 'agent_loop';
export const AGENT_LOOP_OPERATIONS = ['start', 'wait', 'complete', 'state', 'list', 'pause', 'resume', 'stop'] as const;
export type LoopOperation = typeof AGENT_LOOP_OPERATIONS[number];
export const LOOP_ERROR_CODES = ['agent_loop_invalid_input', 'agent_loop_unavailable', 'agent_loop_cancelled', 'agent_loop_timed_out', 'agent_loop_failed', 'agent_loop_terminal_unsupported', 'agent_loop_unverified_effect'] as const;
export type LoopErrorCode = typeof LOOP_ERROR_CODES[number];
export class LoopExecutionError extends Error { constructor(readonly code: LoopErrorCode) { super(code); } }
export interface LoopExecutionPort { invoke(operation: LoopOperation, args: Record<string, unknown>, context: {toolCallId: string; signal: AbortSignal; deadlineAt: number | null}): Promise<Record<string, unknown>> }
const text = z.string().min(1).max(8192).refine(s => s.trim().length > 0);
/** The checkpoint budget covers the free text and every structured item together. */
export const CHECKPOINT_BUDGET = 32768;
export const CHECKPOINT_LIST_MAX_ITEMS = 32;
export const CHECKPOINT_ITEM_MAX_CHARS = 1024;
export const CHECKPOINT_LIST_KEYS = ['done', 'remaining', 'artifacts', 'unconfirmed'] as const;
const checkpointList = z.array(z.string().min(1).max(CHECKPOINT_ITEM_MAX_CHARS).refine(s => s.trim().length > 0)).max(CHECKPOINT_LIST_MAX_ITEMS);
/** Structured part of a cycle checkpoint; every list is optional and the free-text `checkpoint` stays the wire's source of truth. */
export interface CheckpointState { done: string[]; remaining: string[]; artifacts: string[]; unconfirmed: string[] }
/** Model-facing JSON schema of the optional structured wait fields (shared with the executor's tool description). */
export const LOOP_WAIT_STRUCTURED_PARAMETERS = Object.fromEntries(CHECKPOINT_LIST_KEYS.map(key => [key, { type: 'array', maxItems: CHECKPOINT_LIST_MAX_ITEMS, items: { type: 'string', maxLength: CHECKPOINT_ITEM_MAX_CHARS } }])) as unknown as Record<typeof CHECKPOINT_LIST_KEYS[number], Record<string, unknown>>;
export const LOOP_WAIT_DESCRIPTION = 'Finish this cycle and schedule a future check. checkpoint is free text; optionally also list done (verified-complete items), remaining (next actions), artifacts (links, paths or ids produced) and unconfirmed (side effects attempted whose outcome is not confirmed). Name every unconfirmed operation: the next cycle must check it before repeating anything.';
const empty = z.object({}).strict();
const revision = z.object({ expected_revision: z.number().int().positive() }).strict();
export const loopArgsSchemas = {
 start: z.object({ goal: text, resources: z.array(z.string().min(1).max(2048)).max(32).optional() }).strict(),
 wait: z.object({ wake_at: z.number().finite().optional(), delay_seconds: z.number().finite().positive().optional(), checkpoint: z.string().max(CHECKPOINT_BUDGET), summary: z.string().max(8192), done: checkpointList.optional(), remaining: checkpointList.optional(), artifacts: checkpointList.optional(), unconfirmed: checkpointList.optional() }).strict()
  .refine(x => (x.wake_at === undefined) !== (x.delay_seconds === undefined))
  .refine(x => x.checkpoint.length + CHECKPOINT_LIST_KEYS.reduce((n, key) => n + (x[key] ?? []).reduce((m, item) => m + item.length, 0), 0) <= CHECKPOINT_BUDGET),
 complete: z.object({ summary: z.string().max(8192) }).strict(), state: empty, list: empty, pause: revision, resume: revision, stop: revision,
} as const;
export const loopResultSchema = z.record(z.string(), z.unknown()).refine(x => { try { return Buffer.byteLength(JSON.stringify(x)) <= 65536; } catch { return false; } });
