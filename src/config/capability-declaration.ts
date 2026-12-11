/**
 * Operator-declared multimodal capabilities per upstream model name (`imageInput`, `pdfInput`).
 *
 * Tri-state per capability:
 * - `true`: explicitly force-enable (stamped on the Runtime catalog row as `supports_vision: true` / `supports_pdf: true`
 *   and included in `capabilities` so probes/refreshes never drop it).
 * - `false`: explicitly force-disable even when name heuristics would infer multimodal support.
 * - omitted (`undefined`): automatic (probed capability or shared `llmGateway.resolveModelCapabilities` heuristics).
 */
import { z } from "zod";

export const MODEL_CONTEXT_WINDOW_MIN = 4_096;
export const MODEL_CONTEXT_WINDOW_MAX = 10_000_000;

export const declaredModelCapabilitySchema = z.object({
  imageInput: z.boolean().optional(),
  pdfInput: z.boolean().optional(),
  contextWindow: z.number().int().min(MODEL_CONTEXT_WINDOW_MIN).max(MODEL_CONTEXT_WINDOW_MAX).optional(),
}).strict();

export const declaredModelCapabilitiesSchema = z
  .record(z.string().min(1).max(200), declaredModelCapabilitySchema)
  .refine((value) => Object.keys(value).length <= 128, "at most 128 models");

export type DeclaredModelCapability = z.output<typeof declaredModelCapabilitySchema>;
export type DeclaredModelCapabilities = z.output<typeof declaredModelCapabilitiesSchema>;

/** Strips empty per-model records so provisions stay minimal and deterministic. */
export function normalizeDeclaredModelCapabilities(
  input: DeclaredModelCapabilities | undefined,
  allowedModels?: readonly string[],
): DeclaredModelCapabilities {
  if (input === undefined) return {};
  const out: DeclaredModelCapabilities = {};
  for (const [model, caps] of Object.entries(input)) {
    if (allowedModels !== undefined && !allowedModels.includes(model)) continue;
    const entry: DeclaredModelCapability = {};
    if (typeof caps.imageInput === "boolean") entry.imageInput = caps.imageInput;
    if (typeof caps.pdfInput === "boolean") entry.pdfInput = caps.pdfInput;
    if (typeof caps.contextWindow === "number" && Number.isSafeInteger(caps.contextWindow)
      && caps.contextWindow >= MODEL_CONTEXT_WINDOW_MIN && caps.contextWindow <= MODEL_CONTEXT_WINDOW_MAX) {
      entry.contextWindow = caps.contextWindow;
    }
    if (Object.keys(entry).length > 0) out[model] = entry;
  }
  return out;
}

export function checkModelCapabilitiesDeclaration(
  value: unknown,
): { ok: true; value: DeclaredModelCapabilities } | { ok: false; message: string } {
  const parsed = declaredModelCapabilitiesSchema.safeParse(value);
  if (parsed.success) {
    return { ok: true, value: normalizeDeclaredModelCapabilities(parsed.data) };
  }
  const issue = parsed.error.issues[0]!;
  const path = issue.path.map(String);
  const where = path.length === 0 ? "modelCapabilities" : `modelCapabilities.${path.map((part) => part.slice(0, 60)).join(".")}`;
  return {
    ok: false,
    message: `${where}: ${issue.message}. Declare { "<model>": { "imageInput"?: boolean, "pdfInput"?: boolean, "contextWindow"?: integer } }.`,
  };
}
