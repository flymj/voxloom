import type { PersonalAction, PersonalExecutionPort } from "@aerie/agent-core/general-personal-tools";
import type { PersonalAuthoritativeOperation } from "./model.ts";

/**
 * Runtime's `ToolExecutionEvent` is not exported from `@aerie/agent-core/general-personal-tools`, so the type is
 * taken from the port's own `execute` signature. It stays exactly the shape the Runtime backend validates.
 */
export type PersonalExecutionEvent = ReturnType<PersonalExecutionPort["execute"]> extends AsyncIterable<infer E> ? E : never;

/**
 * Executes one already-released operation. The parent port calls this at most once per operation, after the
 * single release. Implementations receive no credentials from the port; the driver owns its own isolation.
 */
export interface PersonalActionDriver {
  /**
   * True when this driver releases the operation itself through `store.armOperation` (release + process intent in
   * one transaction). The parent port then skips its own `releaseOperation`; the driver receives the operation
   * still unreleased. Absent or false: the port releases first and the driver receives a released operation.
   */
  releasesOperation?(action: PersonalAction): boolean;
  execute(input: {
    userId: string;
    requestId: string;
    operation: PersonalAuthoritativeOperation;
    action: PersonalAction;
    signal: AbortSignal;
  }): AsyncIterable<PersonalExecutionEvent>;
}

/** Production default until a real provider driver exists: one safe failed terminal, nothing is spawned. */
export const unavailablePersonalActionDriver: PersonalActionDriver = Object.freeze({
  async *execute() {
    yield { kind: "failed", payload: { error_code: "personal_provider_unavailable" } } as PersonalExecutionEvent;
  },
});
