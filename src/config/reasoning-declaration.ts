/**
 * The operator's declaration of how much thinking control a custom model has, per upstream model name.
 *
 * It is the effort-level shape only (`reasoning_effort` on an OpenAI-compatible provider): that is what the Runtime's chat adapter
 * can send for an Agent's `thinkingEffort`, and the Runtime stores it as `reasoning_profile` with `source: "user"` so a later model
 * refresh never replaces it. `levels` are the efforts the model accepts (the "off" level is `none`); `default` is what the Runtime
 * sends when the Agent sets nothing; `offAllowed: false` says the model cannot be switched off (so `none` must not be a level).
 */
import { z } from "zod";
import { THINKING_EFFORT_LEVELS } from "../runtime/thinking-profile.ts";

export const declaredReasoningProfileSchema = z.object({
  levels: z.array(z.string().refine(level => THINKING_EFFORT_LEVELS.has(level), "unknown thinking level")).min(1).max(THINKING_EFFORT_LEVELS.size),
  default: z.string().optional(),
  offAllowed: z.boolean().optional(),
}).strict().superRefine((profile, context) => {
  if (new Set(profile.levels).size !== profile.levels.length) context.addIssue({ code: "custom", path: ["levels"], message: "levels must not repeat" });
  if (profile.default !== undefined && !profile.levels.includes(profile.default)) context.addIssue({ code: "custom", path: ["default"], message: "default must be one of levels" });
  if (profile.offAllowed === false && profile.levels.includes("none")) context.addIssue({ code: "custom", path: ["offAllowed"], message: "offAllowed false contradicts the level none" });
  if (profile.offAllowed === true && !profile.levels.includes("none")) context.addIssue({ code: "custom", path: ["offAllowed"], message: "offAllowed true needs the level none" });
});
export type DeclaredReasoningProfile = z.output<typeof declaredReasoningProfileSchema>;
/** Upstream model name to its declared profile. */
export const declaredReasoningSchema = z.record(z.string().min(1).max(200), declaredReasoningProfileSchema)
  .refine(value => Object.keys(value).length <= 32, "at most 32 models");
export type DeclaredReasoning = z.output<typeof declaredReasoningSchema>;

/** The `reasoning_profile` parameter of the Runtime's `runtime.config.upsert_model` (it stamps `source: "user"` itself). */
export function runtimeReasoningProfile(profile: DeclaredReasoningProfile): Record<string, unknown> {
  return {
    param_format: "openai_reasoning_effort",
    levels: [...profile.levels],
    ...(profile.default === undefined ? {} : { default: profile.default }),
    ...(profile.offAllowed === undefined ? {} : { off_allowed: profile.offAllowed }),
  };
}

/** Checks the tool argument; the message names the model and the rule, never echoes more than a clipped model name. */
export function checkReasoningDeclaration(value: unknown): { ok: true; value: DeclaredReasoning } | { ok: false; message: string } {
  const parsed = declaredReasoningSchema.safeParse(value);
  if (parsed.success) return { ok: true, value: Object.fromEntries(Object.entries(parsed.data).map(([model, profile]) => [model, { ...profile, levels: [...profile.levels] }])) };
  const issue = parsed.error.issues[0]!;
  const path = issue.path.map(String);
  const where = path.length === 0 ? "reasoning" : `reasoning.${path.map(part => part.slice(0, 60)).join(".")}`;
  return { ok: false, message: `${where}: ${issue.message}. Declare { "<model>": { "levels": [${[...THINKING_EFFORT_LEVELS].join("|")}], "default"?: <level>, "offAllowed"?: boolean } }.` };
}
