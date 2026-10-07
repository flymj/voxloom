import { z } from "zod";
import { validateInboundImages } from "../../media/inbound-image-store.ts";
import type { RuntimeImageAttachment } from "../../intake/intake-model.ts";

// The same image limits and validation as conversation runs. Never include bytes in diagnostics.
export const taskImagesSchema = z.array(z.strictObject({
  mime: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  filename: z.string().min(1).max(255),
  dataBase64: z.string().min(1).max(Math.ceil(8 * 1024 * 1024 / 3) * 4),
})).max(8).superRefine((images, ctx) => {
  try { validateInboundImages(images); }
  catch { ctx.addIssue({ code: "custom", message: "Invalid task images" }); }
});
export function taskImages(value: unknown): readonly RuntimeImageAttachment[] {
  return taskImagesSchema.parse(value);
}
