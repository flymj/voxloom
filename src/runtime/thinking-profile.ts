/**
 * What an Agent's `thinkingEffort` can really do for one model, read from the Runtime's `reasoning_profile`
 * (`runtime.config.coding_models` rows, which carry the additive `effort_levels` / `off_allowed`).
 *
 * - `openai_reasoning_effort` / `moonshot_reasoning_effort`: a top-level `reasoning_effort` that must be a member of the
 *   profile's levels (the adapter drops anything else). "none" is offered when the profile lists it, or (`off_allowed: true`
 *   without a "none" level, e.g. DeepSeek) as a synthesized level that is sent as `enable_thinking: false`.
 * - `moonshot_thinking_toggle`: offers exactly `none` (enable_thinking=false) and one on level (`TOGGLE_ON_LEVEL`, sent as
 *   enable_thinking=true), each only when the profile lists the matching `disabled` / `enabled` mode.
 * - `anthropic_thinking` / `bailian_thinking` (budget formats): the Runtime maps a level of its table to a token budget and
 *   `enable_thinking: false` turns thinking off. The offered levels are the profile's `effort_levels`; a profile without that
 *   field (an older Runtime) offers no control. The profile's `default` is a token count, so no default level is reported.
 * `anthropic_thinking_required` cannot be turned off and has no level control: no control.
 */
import { thinkingEffortSchema } from "../domain.ts";

export const THINKING_EFFORT_LEVELS: ReadonlySet<string> = new Set(thinkingEffortSchema.options.filter(level => level !== "auto"));
export const EFFORT_LEVEL_FORMATS: ReadonlySet<string> = new Set(["openai_reasoning_effort", "moonshot_reasoning_effort"]);
export const TOGGLE_FORMAT = "moonshot_thinking_toggle";
export const BUDGET_FORMATS: ReadonlySet<string> = new Set(["anthropic_thinking", "bailian_thinking"]);
/** The one "on" level offered for a thinking switch: the Runtime sends enable_thinking=true whatever the level. */
export const TOGGLE_ON_LEVEL = "medium";

export interface ThinkingControl {
  paramFormat: "openai_reasoning_effort" | "moonshot_reasoning_effort" | typeof TOGGLE_FORMAT | "anthropic_thinking" | "bailian_thinking";
  /** The efforts an Agent may be saved with for this model (never "auto", which every model accepts). */
  levels: string[];
  default?: string;
  /** True only when "none" is among `levels` and the profile does not forbid off (a forbidden "none" stays listed, as before, but is not saved). */
  offAllowed: boolean;
  /** Set when "none" is sent as `enable_thinking: false` (budget formats, a synthesized off level); absent: `reasoning_effort: "none"`. */
  offWire?: "enable_thinking";
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function thinkingControlOf(profile: unknown): ThinkingControl | null {
  if (!isRecord(profile) || typeof profile.param_format !== "string") return null;
  const forbidsOff = profile.off_allowed === false;
  if (EFFORT_LEVEL_FORMATS.has(profile.param_format)) {
    const rawLevels = Array.isArray(profile.levels) ? profile.levels : isRecord(profile.levels) ? Object.keys(profile.levels) : [];
    const levels = [...new Set(rawLevels.filter((level): level is string => typeof level === "string" && THINKING_EFFORT_LEVELS.has(level)))];
    if (levels.length === 0) return null;
    // `off_allowed: true` without a "none" level (the model switches off by flag, not by effort): offer "none" anyway.
    const synthesizeOff = !levels.includes("none") && profile.off_allowed === true;
    const offered = synthesizeOff ? [...levels, "none"] : levels;
    return {
      paramFormat: profile.param_format as ThinkingControl["paramFormat"], levels: offered,
      ...(typeof profile.default === "string" && offered.includes(profile.default) ? { default: profile.default } : {}),
      offAllowed: offered.includes("none") && !forbidsOff,
      ...(synthesizeOff ? { offWire: "enable_thinking" as const } : {}),
    };
  }
  if (BUDGET_FORMATS.has(profile.param_format)) {
    // An older Runtime has no `effort_levels`: nothing is known to be driveable, so no control.
    if (!Array.isArray(profile.effort_levels)) return null;
    const levels = [...new Set(profile.effort_levels.filter((level): level is string => typeof level === "string" && THINKING_EFFORT_LEVELS.has(level)))];
    if (levels.length === 0) return null;
    return { paramFormat: profile.param_format as ThinkingControl["paramFormat"], levels, offAllowed: levels.includes("none") && !forbidsOff, offWire: "enable_thinking" };
  }
  if (profile.param_format === TOGGLE_FORMAT) {
    // The adapter treats an empty list as ["enabled", "disabled"].
    const modes = Array.isArray(profile.levels) && profile.levels.length > 0 ? profile.levels : ["enabled", "disabled"];
    const on = modes.includes("enabled");
    const off = modes.includes("disabled") && !forbidsOff;
    if (!on) return null;
    const levels = [...(off ? ["none"] : []), TOGGLE_ON_LEVEL];
    const fallback = profile.default === "enabled" ? TOGGLE_ON_LEVEL : profile.default === "disabled" && off ? "none" : undefined;
    return { paramFormat: TOGGLE_FORMAT, levels, ...(fallback === undefined ? {} : { default: fallback }), offAllowed: off };
  }
  return null;
}

/** The `model_options` / `options` the Runtime needs for an effort the control offers ("auto" and "no effort" are the caller's: `{thinking:"auto"}` / nothing). */
export function thinkingRequestOptions(control: ThinkingControl | null, effort: string): Record<string, unknown> {
  if (control?.paramFormat === TOGGLE_FORMAT) return { enable_thinking: effort !== "none" };
  if (effort === "none" && control?.offWire === "enable_thinking") return { enable_thinking: false };
  return { reasoning_effort: effort };
}

export class ThinkingEffortUnsupportedError extends Error {
  readonly status = 400;
  readonly code = "thinking_effort_unsupported";
  constructor(readonly modelId: string, readonly effort: string, readonly offered: readonly string[]) {
    super(offered.length === 0
      ? `Model ${modelId} offers no thinking-effort control, so thinkingEffort ${effort} cannot be set; use null (the model default) or "auto".`
      : `Model ${modelId} does not offer thinkingEffort ${effort}; it offers: ${offered.join(", ")} (or null / "auto").`);
    this.name = "ThinkingEffortUnsupportedError";
  }
}
