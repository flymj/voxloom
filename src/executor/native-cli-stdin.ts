import { z } from "zod";

/** One private CLI invocation: bounded raw bytes, never argv text or a journal field. */
export const NATIVE_CLI_MAX_STDIN_BYTES = 1024 * 1024;
export const NATIVE_CLI_MAX_STDIN_BASE64_CHARS = 4 * Math.ceil(NATIVE_CLI_MAX_STDIN_BYTES / 3);
export function validNativeCliStdin(value: unknown): value is string {
  if (typeof value !== "string" || value.length > NATIVE_CLI_MAX_STDIN_BASE64_CHARS
    || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return false;
  const bytes = Buffer.from(value, "base64");
  return bytes.length <= NATIVE_CLI_MAX_STDIN_BYTES && bytes.toString("base64") === value;
}
export const nativeCliStdinSchema = z.string().max(NATIVE_CLI_MAX_STDIN_BASE64_CHARS).refine(validNativeCliStdin);
