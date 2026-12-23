// The line protocol between the main voxloom's computer hub and the resident agent of another computer: one JSON
// object per line, each way. The transport is the person's own ssh (`voxloom computer-link` on the main computer) or a
// WebSocket the computer opened with its own sign-in, so the protocol carries no credential; both ends still validate every frame and bound every line.
import { z } from "zod";
import { MACHINE_OUTPUT_MAX_BYTES, machineExecResultSchema } from "../../accounts/machine-protocol.ts";

export const COMPUTER_PROTOCOL_VERSION = 2;
/** A command result is at most 64 KiB of JSON; anything longer than this is not a frame of ours. */
export const COMPUTER_LINE_MAX_BYTES = 256 * 1024;
export const COMPUTER_PING_MS = 15_000;
export const COMPUTER_SILENCE_MS = 45_000;
/** A command without its own limit ends after ten minutes; an hour is the most it can ask for. */
export const COMPUTER_DEFAULT_TIMEOUT_MS = 600_000;
export const COMPUTER_MAX_TIMEOUT_MS = 3_600_000;
export const COMPUTER_MAX_CONCURRENT = 8;
/** A file crosses in pieces, a few of them on their way at a time; a piece in base64 stays well inside one line. */
export const COMPUTER_FILE_CHUNK_BYTES = 128 * 1024;
export const COMPUTER_FILE_WINDOW = 8;
export const COMPUTER_FILE_MAX_BYTES = 4 * 1024 ** 3;
export { MACHINE_OUTPUT_MAX_BYTES as COMPUTER_OUTPUT_MAX_BYTES };

export const COMPUTER_ID = /^pc-[a-z0-9]{8,40}$/u;
const line = (max: number) => z.string().min(1).max(max).regex(/^[^\u0000-\u001f\u007f]+$/u);
export const computerDescriptionSchema = z.object({
  id: z.string().regex(COMPUTER_ID), name: line(80), platform: z.enum(["darwin", "linux"]), arch: line(20),
  hostname: line(253), user: line(64), home: line(1024),
}).strict();
export type ComputerDescription = z.output<typeof computerDescriptionSchema>;

const path = z.string().min(1).max(4_096);
const offset = z.number().int().min(0).max(COMPUTER_FILE_MAX_BYTES);
const data = z.string().max(Math.ceil(COMPUTER_FILE_CHUNK_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]*={0,2}$/u);
const transfer = z.string().regex(/^[0-9a-f]{16}$/u);
export const COMPUTER_FILE_ERRORS = ["machine_file_not_found", "machine_file_exists", "machine_file_unusable", "machine_file_changed"] as const;
export type ComputerFileError = (typeof COMPUTER_FILE_ERRORS)[number];

const requestId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
/** Resident agent to hub. `hello` is the first frame and never repeats. */
export const computerUpFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), v: z.number().int().min(1), computer: computerDescriptionSchema }).strict(),
  z.object({ type: z.literal("pong") }).strict(),
  z.object({ type: z.literal("result"), id: requestId, result: machineExecResultSchema }).strict(),
  z.object({ type: z.literal("failed"), id: requestId, code: z.enum(COMPUTER_FILE_ERRORS).optional() }).strict(),
  /** One piece of a file. `version` changes when the file does. */
  z.object({ type: z.literal("piece"), id: requestId, data, size: z.number().int().min(0), mode: z.number().int().min(0).max(0o777), version: z.string().max(100) }).strict(),
  z.object({ type: z.literal("wrote"), id: requestId, path }).strict(),
]);
/** Hub to resident agent. */
export const computerDownFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready"), v: z.number().int().min(1) }).strict(),
  z.object({ type: z.literal("refused"), reason: z.enum(["version", "invalid", "limit", "replaced", "signed_out"]) }).strict(),
  z.object({ type: z.literal("ping") }).strict(),
  z.object({ type: z.literal("exec"), id: requestId, command: z.string().min(1).max(16_384), timeoutMs: z.number().int().min(1).max(COMPUTER_MAX_TIMEOUT_MS) }).strict(),
  z.object({ type: z.literal("cancel"), id: requestId }).strict(),
  z.object({ type: z.literal("read"), id: requestId, path, offset }).strict(),
  /** Pieces arrive in order. Nothing is at `path` before `end`, which carries what the whole file must be. */
  z.object({
    type: z.literal("write"), id: requestId, transfer, path, name: z.string().min(1).max(255), overwrite: z.boolean(), offset, data,
    end: z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/u), mode: z.number().int().min(0).max(0o777) }).strict().optional(),
  }).strict(),
  z.object({ type: z.literal("drop"), transfer }).strict(),
]);
export type ComputerUpFrame = z.output<typeof computerUpFrameSchema>;
export type ComputerDownFrame = z.output<typeof computerDownFrameSchema>;

export const encodeFrame = (frame: ComputerUpFrame | ComputerDownFrame): string => `${JSON.stringify(frame)}\n`;

/** Splits a byte stream into parsed frames. Returns false once the stream is not our protocol; the caller then closes it. */
export function frameReader<T>(schema: z.ZodType<T>, onFrame: (frame: T) => void): (chunk: Uint8Array) => boolean {
  let pending: Buffer = Buffer.alloc(0);
  let broken = false;
  return (chunk) => {
    if (broken) return false;
    pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk]);
    for (;;) {
      const end = pending.indexOf(0x0a);
      if (end < 0 || end > COMPUTER_LINE_MAX_BYTES) {
        if (end < 0 && pending.length <= COMPUTER_LINE_MAX_BYTES) return true;
        broken = true; pending = Buffer.alloc(0);
        return false;
      }
      const text = pending.subarray(0, end).toString("utf8");
      pending = pending.subarray(end + 1);
      let value: unknown;
      try { value = JSON.parse(text); } catch { broken = true; return false; }
      const frame = schema.safeParse(value);
      if (!frame.success) { broken = true; return false; }
      onFrame(frame.data);
    }
  };
}
