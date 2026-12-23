import { z } from "zod";
import { targetIdSchema, targetRevisionSchema } from "../ops/target-model.ts";

export type MachineOperation = "list" | "exec" | "copy";
export interface MachineExecutionPort {
  invoke(operation: MachineOperation, args: Record<string, unknown>, context: {
    signal: AbortSignal; deadlineAt: number | null;
  }): Promise<Record<string, unknown>>;
}

export const MACHINE_ERROR_CODES = [
  "machine_invalid_input", "machine_target_unknown", "machine_offline", "machine_unavailable", "machine_config_changed", "machine_credentials_unavailable",
  "machine_busy", "machine_cancelled", "machine_timed_out", "machine_execution_failed",
  "machine_file_not_found", "machine_file_exists", "machine_file_unusable", "machine_file_changed",
] as const;
export type MachineErrorCode = (typeof MACHINE_ERROR_CODES)[number];

/** Fixed messages only: never attach causes, SSH diagnostics, credentials or host paths. */
export class MachineExecutionError extends Error {
  constructor(readonly code: MachineErrorCode) { super(code); this.name = "MachineExecutionError"; }
}

export const MACHINE_RESULT_MAX_BYTES = 65_536;
export const MACHINE_OUTPUT_MAX_BYTES = 12_000;
export const machineListArgsSchema = z.object({}).strict();
export const machineExecArgsSchema = z.object({
  targetId: targetIdSchema,
  configVersion: targetRevisionSchema,
  command: z.string().max(16_384).refine(value => value.trim().length > 0 && !value.includes("\0")),
  timeoutMs: z.number().finite().int().min(1).max(3_600_000).optional(),
}).strict();
const machinePathSchema = z.string().min(1).max(4_096).refine(value => value.trim().length > 0 && !value.includes("\0"));
/** One regular file, between two of the person's own computers. `main` is the computer the main voxloom runs on, where it runs as the person. */
export const machineCopyArgsSchema = z.object({
  fromTargetId: targetIdSchema, fromPath: machinePathSchema, toTargetId: targetIdSchema, toPath: machinePathSchema, overwrite: z.boolean().optional(),
}).strict();
export const machineInvocationSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("list"), args: machineListArgsSchema }).strict(),
  z.object({ operation: z.literal("exec"), args: machineExecArgsSchema }).strict(),
  z.object({ operation: z.literal("copy"), args: machineCopyArgsSchema }).strict(),
]);

const machineSummarySchema = z.object({
  targetId: targetIdSchema, displayName: z.string().min(1).max(120), configVersion: targetRevisionSchema,
  host: z.string().min(1).max(253), user: z.string().min(1).max(65), port: z.number().int().min(1).max(65_535).optional(),
  timeoutMs: z.number().int().min(1).max(3_600_000),
  /** One of the person's own computers, attached through its resident agent (personal mode): no port, and its state instead. */
  platform: z.string().min(1).max(20).optional(), home: z.string().min(1).max(1024).optional(),
  connected: z.boolean().optional(), current: z.boolean().optional(),
}).strict();
const machineListResultSchema = z.object({ machines: z.array(machineSummarySchema).max(1024) }).strict();
export const machineExecResultSchema = z.object({
  exitCode: z.number().int().min(0).max(255).nullable(),
  stdout: z.string().max(MACHINE_RESULT_MAX_BYTES), stderr: z.string().max(MACHINE_RESULT_MAX_BYTES),
  truncated: z.boolean(), timedOut: z.boolean(), cancelled: z.boolean(),
}).strict().refine(value => Buffer.byteLength(value.stdout, "utf8") + Buffer.byteLength(value.stderr, "utf8") <= MACHINE_OUTPUT_MAX_BYTES,
  "machine_output_too_large");
export const machineCopyResultSchema = z.object({ path: machinePathSchema, bytes: z.number().int().min(0), sha256: z.string().regex(/^[0-9a-f]{64}$/u) }).strict();
export const machineResultSchema = z.union([machineListResultSchema, machineExecResultSchema, machineCopyResultSchema]).refine(
  value => Buffer.byteLength(JSON.stringify(value), "utf8") <= MACHINE_RESULT_MAX_BYTES,
  "machine_result_too_large",
);
export type MachineExecArgs = z.output<typeof machineExecArgsSchema>;
export type MachineExecResult = z.output<typeof machineExecResultSchema>;
export type MachineCopyArgs = z.output<typeof machineCopyArgsSchema>;
export type MachineCopyResult = z.output<typeof machineCopyResultSchema>;
