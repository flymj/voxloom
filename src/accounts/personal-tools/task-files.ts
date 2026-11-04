import { z } from "zod";
import type { RuntimeFileAttachment } from "../../intake/intake-model.ts";

// Inbound files of a private task: host-trusted metadata plus the host-side snapshot path (never the bytes).
export const taskFilesSchema = z.array(z.strictObject({
  filename: z.string().min(1).max(255),
  mime: z.string().min(1).max(100),
  sizeBytes: z.number().int().min(0).max(20 * 1024 * 1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  path: z.string().min(1).max(4096),
})).max(8);
export function taskFiles(value: unknown): readonly RuntimeFileAttachment[] {
  return taskFilesSchema.parse(value);
}
/** The identity of a file set for the intake digest: content, not the snapshot location. */
export function taskFilesIdentity(files: readonly RuntimeFileAttachment[]): unknown {
  return files.map(file => ({ filename: file.filename, mime: file.mime, sizeBytes: file.sizeBytes, sha256: file.sha256 }));
}
