/**
 * What an Agent's `thinkingEffort` can really do for one model, read from the Runtime's `reasoning_profile`.
 *
 * Only two request shapes are driven by the effort this host sends today:
 * - `openai_reasoning_effort` / `moonshot_reasoning_effort`: a top-level `reasoning_effort` that must be a member of the
 *   profile's levels (the adapter drops anything else), so the levels are the offered efforts and "none" is offered only when
 *   the profile itself lists it.
 * - `moonshot_thinking_toggle`: the adapter reads only a boolean `enable_thinking` (`thinking.type` enabled/disabled). The host
 *   therefore offers exactly `none` (disabled) and one on level (`TOGGLE_ON_LEVEL`, sent as enable_thinking=true), each only when
 *   the profile lists the matching `disabled` / `enabled` mode.
 * Budget-style (`anthropic_thinking*`, `bailian_thinking`) profiles are driven by `thinking_budget_tokens`, which this host does
 * not send, and the adapters never turn thinking off for them: no control is offered (see the report for the Runtime side).
 */
import { thinkingEffortSchema } from "../domain.ts";

export const THINKING_EFFORT_LEVELS: ReadonlySet<string> = new Set(thinkingEffortSchema.options.filter(level => level !== "auto"));
export const EFFORT_LEVEL_FORMATS: ReadonlySet<string> = new Set(["openai_reasoning_effort", "moonshot_reasoning_effort"]);
export const TOGGLE_FORMAT = "moonshot_thinking_toggle";
/** The one "on" level offered for a thinking switch: the Runtime sends enable_thinking=true whatever the level. */
export const TOGGLE_ON_LEVEL = "medium";

export interface ThinkingControl {
  paramFormat: "openai_reasoning_effort" | "moonshot_reasoning_effort" | typeof TOGGLE_FORMAT;
  /** The efforts an Agent may be saved with for this model (never "auto", which every model accepts). */
  levels: string[];
  default?: string;
  /** True only when "none" is among `levels` and the profile does not forbid off (a forbidden "none" stays listed, as before, but is not saved). */
  offAllowed: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function thinkingControlOf(profile: unknown): ThinkingControl | null {
  if (!isRecord(profile) || typeof profile.param_format !== "string") return null;
  const forbidsOff = profile.off_allowed === false;
  if (EFFORT_LEVEL_FORMATS.has(profile.param_format)) {
    const rawLevels = Array.isArray(profile.levels) ? profile.levels : isRecord(profile.levels) ? Object.keys(profile.levels) : [];
    const levels = [...new Set(rawLevels.filter((level): level is string => typeof level === "string" && THINKING_EFFORT_LEVELS.has(level)))];
    if (levels.length === 0) return null;
    return {
      paramFormat: profile.param_format as ThinkingControl["paramFormat"], levels,
      ...(typeof profile.default === "string" && levels.includes(profile.default) ? { default: profile.default } : {}),
      offAllowed: levels.includes("none") && !forbidsOff,
    };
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

/** The `model_options` / `options` the Runtime needs for an effort the control offers (an effort-level model keeps `reasoning_effort`). */
export function thinkingRequestOptions(control: ThinkingControl | null, effort: string): Record<string, unknown> {
  if (control?.paramFormat === TOGGLE_FORMAT) return { enable_thinking: effort !== "none" };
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
