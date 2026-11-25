/**
 * The operator's declaration of how much thinking control a custom model has, per upstream model name.
 *
 * `paramFormat` picks the request shape the Runtime's adapters send for an Agent's `thinkingEffort`; the Runtime stores the
 * declaration as `reasoning_profile` with `source: "user"` so a later model refresh never replaces it.
 * - `openai_reasoning_effort` (default; openai chat providers): `levels` are the efforts the model accepts as `reasoning_effort`
 *   (the "off" level is `none`); `default` is what the Runtime sends when the Agent sets nothing; `offAllowed: false` says the
 *   model cannot be switched off (so `none` must not be a level).
 * - `anthropic_thinking` (anthropic providers) / `bailian_thinking` (openai chat providers): budget formats. `budget` bounds the
 *   thinking tokens, `default` is a token count, `effortLevels` are the table levels (minimal..max, plus `none`) an Agent may pick,
 *   `offAllowed` says whether thinking can be switched off. The adapters ignore a budget format on the other provider face.
 * - `anthropic_thinking_required`: the model always thinks; only `budget` is declared.
 */
import { z } from "zod";
import { THINKING_EFFORT_LEVELS } from "../runtime/thinking-profile.ts";

/** The Runtime's effort table (agent-core THINKING_EFFORT_BUDGETS) plus the off level; what a budget format's `effort_levels` may hold. */
export const BUDGET_EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max", "none"] as const;
export const DECLARED_PARAM_FORMATS = ["openai_reasoning_effort", "anthropic_thinking", "bailian_thinking", "anthropic_thinking_required"] as const;
export type DeclaredParamFormat = (typeof DECLARED_PARAM_FORMATS)[number];
/** The provider apiFormat each format works on (the adapters ignore a mismatched pairing). */
export const DECLARED_FORMAT_API: Readonly<Record<DeclaredParamFormat, "openai" | "anthropic">> = {
  openai_reasoning_effort: "openai", anthropic_thinking: "anthropic", bailian_thinking: "openai", anthropic_thinking_required: "anthropic",
};

const positiveInt = z.number().int().positive().max(10_000_000);
export const declaredReasoningProfileSchema = z.object({
  paramFormat: z.enum(DECLARED_PARAM_FORMATS).optional(),
  levels: z.array(z.string().refine(level => THINKING_EFFORT_LEVELS.has(level), "unknown thinking level")).min(1).max(THINKING_EFFORT_LEVELS.size).optional(),
  default: z.union([z.string(), positiveInt]).optional(),
  offAllowed: z.boolean().optional(),
  budget: z.object({ min: positiveInt, max: positiveInt }).strict().optional(),
  effortLevels: z.array(z.string().refine(level => (BUDGET_EFFORT_LEVELS as readonly string[]).includes(level), `unknown budget level (use ${BUDGET_EFFORT_LEVELS.join("|")})`)).max(BUDGET_EFFORT_LEVELS.length).optional(),
}).strict().superRefine((profile, context) => {
  const issue = (path: string, message: string) => context.addIssue({ code: "custom", path: [path], message });
  const format = profile.paramFormat ?? "openai_reasoning_effort";
  if (format === "openai_reasoning_effort") {
    if (profile.levels === undefined) issue("levels", "levels is required for openai_reasoning_effort");
    if (profile.budget !== undefined) issue("budget", "budget applies only to the budget formats");
    if (profile.effortLevels !== undefined) issue("effortLevels", "effortLevels applies only to the budget formats");
    if (profile.levels === undefined) return;
    if (new Set(profile.levels).size !== profile.levels.length) issue("levels", "levels must not repeat");
    if (profile.default !== undefined && (typeof profile.default !== "string" || !profile.levels.includes(profile.default))) issue("default", "default must be one of levels");
    if (profile.offAllowed === false && profile.levels.includes("none")) issue("offAllowed", "offAllowed false contradicts the level none");
    if (profile.offAllowed === true && !profile.levels.includes("none")) issue("offAllowed", "offAllowed true needs the level none");
    return;
  }
  if (profile.levels !== undefined) issue("levels", `levels does not apply to ${format}; declare budget (and effortLevels)`);
  if (profile.budget === undefined) issue("budget", `budget { min, max } is required for ${format}`);
  else if (profile.budget.min > profile.budget.max) issue("budget", "budget.min must not exceed budget.max");
  if (format === "anthropic_thinking_required") {
    if (profile.default !== undefined) issue("default", "anthropic_thinking_required declares only budget");
    if (profile.effortLevels !== undefined) issue("effortLevels", "anthropic_thinking_required cannot be level-controlled; declare only budget");
    if (profile.offAllowed !== undefined) issue("offAllowed", "anthropic_thinking_required always thinks; declare only budget");
    return;
  }
  if (profile.default !== undefined) {
    if (typeof profile.default !== "number") issue("default", "default is a token count (integer) for a budget format");
    else if (profile.budget !== undefined && (profile.default < profile.budget.min || profile.default > profile.budget.max)) issue("default", "default must lie within budget");
  }
  if (profile.effortLevels !== undefined && new Set(profile.effortLevels).size !== profile.effortLevels.length) issue("effortLevels", "effortLevels must not repeat");
  if (profile.offAllowed === false && profile.effortLevels?.includes("none")) issue("offAllowed", "offAllowed false contradicts the level none");
});
export type DeclaredReasoningProfile = z.output<typeof declaredReasoningProfileSchema>;
/** Upstream model name to its declared profile. */
export const declaredReasoningSchema = z.record(z.string().min(1).max(200), declaredReasoningProfileSchema)
  .refine(value => Object.keys(value).length <= 32, "at most 32 models");
export type DeclaredReasoning = z.output<typeof declaredReasoningSchema>;

export const declaredParamFormat = (profile: DeclaredReasoningProfile): DeclaredParamFormat => profile.paramFormat ?? "openai_reasoning_effort";

/**
 * The `reasoning_profile` parameter of the Runtime's `runtime.config.upsert_model` (it stamps `source: "user"` itself), in the
 * form the Runtime stores it (budget `effort_levels` narrowed to the table plus none and never "none" under `off_allowed: false`),
 * so a reconcile that compares the stored row with this finds them equal.
 */
export function runtimeReasoningProfile(profile: DeclaredReasoningProfile): Record<string, unknown> {
  const format = declaredParamFormat(profile);
  if (format === "openai_reasoning_effort") {
    return {
      param_format: format,
      levels: [...(profile.levels ?? [])],
      ...(typeof profile.default === "string" ? { default: profile.default } : {}),
      ...(profile.offAllowed === undefined ? {} : { off_allowed: profile.offAllowed }),
    };
  }
  const levels = { min: profile.budget!.min, max: profile.budget!.max };
  if (format === "anthropic_thinking_required") return { param_format: format, levels };
  return {
    param_format: format,
    levels,
    ...(typeof profile.default === "number" ? { default: profile.default } : {}),
    ...(profile.effortLevels === undefined ? {} : { effort_levels: profile.effortLevels.filter(level => !(profile.offAllowed === false && level === "none")) }),
    ...(profile.offAllowed === undefined ? {} : { off_allowed: profile.offAllowed }),
  };
}

/** Names what a declaration needs from the provider (its apiFormat), or null when every provider face works. */
export function declaredFormatMismatch(model: string, profile: DeclaredReasoningProfile, apiFormat: string): string | null {
  const format = declaredParamFormat(profile);
  const needs = DECLARED_FORMAT_API[format];
  if (apiFormat === needs) return null;
  return `reasoning for ${model.slice(0, 60)}: paramFormat ${format} works only on an ${needs} provider (this one is ${apiFormat}); the adapters ignore a mismatched pairing.`;
}

/** Checks the tool argument; the message names the model and the rule, never echoes more than a clipped model name. */
export function checkReasoningDeclaration(value: unknown): { ok: true; value: DeclaredReasoning } | { ok: false; message: string } {
  const parsed = declaredReasoningSchema.safeParse(value);
  if (parsed.success) return { ok: true, value: Object.fromEntries(Object.entries(parsed.data).map(([model, profile]) => [model, { ...profile, ...(profile.levels === undefined ? {} : { levels: [...profile.levels] }) }])) };
  const issue = parsed.error.issues[0]!;
  const path = issue.path.map(String);
  const where = path.length === 0 ? "reasoning" : `reasoning.${path.map(part => part.slice(0, 60)).join(".")}`;
  return { ok: false, message: `${where}: ${issue.message}. Declare { "<model>": { "levels": [${[...THINKING_EFFORT_LEVELS].join("|")}], "default"?: <level>, "offAllowed"?: boolean } } (openai effort levels), or { "paramFormat": "anthropic_thinking" | "bailian_thinking", "budget": { "min": <tokens>, "max": <tokens> }, "default"?: <tokens>, "effortLevels"?: [${BUDGET_EFFORT_LEVELS.join("|")}], "offAllowed"?: boolean }, or { "paramFormat": "anthropic_thinking_required", "budget": {...} }.` };
}
