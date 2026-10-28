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
const empty = z.object({}).strict();
const revision = z.object({ expected_revision: z.number().int().positive() }).strict();
export const loopArgsSchemas = {
 start: z.object({ goal: text, resources: z.array(z.string().min(1).max(2048)).max(32).optional() }).strict(),
 wait: z.object({ wake_at: z.number().finite().optional(), delay_seconds: z.number().finite().positive().optional(), checkpoint: z.string().max(32768), summary: z.string().max(8192) }).strict().refine(x => (x.wake_at === undefined) !== (x.delay_seconds === undefined)),
 complete: z.object({ summary: z.string().max(8192) }).strict(), state: empty, list: empty, pause: revision, resume: revision, stop: revision,
} as const;
export const loopResultSchema = z.record(z.string(), z.unknown()).refine(x => { try { return Buffer.byteLength(JSON.stringify(x)) <= 65536; } catch { return false; } });
