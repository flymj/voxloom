/**
 * A model's control-plane call that is refused with `secret_detected` (it tried to pass a secret as an argument) must not leave that
 * argument in the run's trace. The tool is protected by the refusal; this protects the records VoxLoom writes about the call.
 *
 * Every step the executor or the in-process projector reports passes `apply` before the trace store, the outcome observer and the failure
 * observer see it. The call is recognised by the same predicate the port refuses with (`secretRefusedCall`), on the model's own tool-call
 * step; every later step of that call (`tool.requested`, `tool.started`, `tool.failed`, ...) is matched by its call id. The values are not
 * redacted selectively: every argument-carrying field of those steps is replaced by one fixed marker. As a fallback for a step whose call id
 * is not recognised (a Runtime that names it differently), an argument field of a step that names a tool taking owner fields is replaced
 * when it contains a credential-shaped value.
 */
import { fieldsToolNames, secretRefusedCall } from "../../control/owner-fields.ts";
import { secretRules } from "../../knowledge/memory-lifecycle.ts";
import type { TraceStepInput } from "../../trace/run-trace.ts";

export const REDACTED_ARGUMENTS = "[arguments withheld: a secret was detected]";
const ARGUMENT_KEYS = ["arguments", "arguments_preview", "arguments_json", "args", "input", "parameters", "params"] as const;
const CALL_ID_KEYS = ["call_id", "request_id", "tool_call_id"] as const;
const MAX_CALLS = 512;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => typeof value === "string" ? value : "";
const parsed = (value: unknown): unknown => { if (typeof value !== "string") return value; try { return JSON.parse(value) as unknown; } catch { return value; } };

export class SecretCallRedactor {
  readonly #calls = new Set<string>();

  /** The step to record: the same step, or a copy whose argument fields are the fixed marker. Never throws. */
  apply<T extends TraceStepInput>(step: T): T {
    try {
      const detail = step.detail;
      if (detail === undefined || !isRecord(detail)) return step;
      if (step.kind === "model.tool.request.completed") {
        if (!secretRefusedCall(text(detail.name), parsed(detail.arguments))) return step;
        const callId = text(detail.call_id);
        if (callId !== "") { if (this.#calls.size >= MAX_CALLS) this.#calls.delete(this.#calls.keys().next().value!); this.#calls.add(callId); }
        return this.#redacted(step);
      }
      if (!step.kind.startsWith("tool.") && !step.kind.startsWith("model.tool.")) return step;
      if (CALL_ID_KEYS.some(key => this.#calls.has(text(detail[key])))) return this.#redacted(step);
      // Fallback: a call this redactor did not see start. Only a tool that takes owner fields, only when a credential-shaped value is there.
      const named = `${text(detail.projected_tool_name)} ${text(detail.tool_id)} ${text(detail.name)}`;
      const carriers = ARGUMENT_KEYS.filter(key => detail[key] !== undefined);
      if (carriers.length > 0 && carriers.some(key => { const raw = JSON.stringify(detail[key]) ?? "";
        return (fieldsToolNames().some(name => named.includes(name) || raw.includes(name))) && secretRules("", raw).length > 0; })) return this.#redacted(step);
      return step;
    } catch {
      // Fail closed for a tool-call step: an argument that cannot be judged is not recorded.
      return step.kind === "model.tool.request.completed" || step.kind.startsWith("tool.") ? this.#redacted(step) : step;
    }
  }

  #redacted<T extends TraceStepInput>(step: T): T {
    const detail = { ...(step.detail ?? {}) } as Record<string, unknown>;
    for (const key of ARGUMENT_KEYS) if (detail[key] !== undefined) detail[key] = REDACTED_ARGUMENTS;
    return { ...step, detail: detail as T["detail"] };
  }
}
