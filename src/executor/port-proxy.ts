/**
 * The executor's single stable PersonalExecutionPort. It forwards bindRun / authorize / execute over the link to
 * the parent and nothing else. The Runtime binding's `admissionRef` value IS the runRef (the executor never sees
 * the parent's real admission ref); every call carries `{runRef, runtimeRunId, executionRunId, ...}` and no other
 * identity. Decisions and events are returned exactly as the parent produced them (schema-validated).
 *
 * Failures map to fixed codes only: bindRun throws `personal_binding_invalid`; authorize denies with
 * `personal_authority_unavailable` / `personal_authorization_aborted` / `personal_deadline_exceeded`; execute ends
 * with `failed` (nothing was sent) or `unknown_outcome` (the call may have reached the parent) carrying
 * `personal_authority_unavailable` / `personal_driver_failed`. A Runtime AbortSignal aborts the link call.
 */
import type { PersonalAuthorityDecision, PersonalExecutionPort } from "@aerie/agent-core/general-personal-tools";
import type { LinkChannel } from "./link-channel.ts";
import { LinkError } from "./link-protocol.ts";
import { linkSchemas } from "./link-server.ts";

export interface PortProxyOptions {
  channel(): LinkChannel | null;
  /** Maps the binding's admissionRef value to a locally registered runRef; null for anything unknown. */
  runRefFor(admissionRef: string): string | null;
}

type ExecuteEvent = ReturnType<PersonalExecutionPort["execute"]> extends AsyncIterable<infer E> ? E : never;

const deny = (code: string): PersonalAuthorityDecision => ({ status: "deny", code });

function denyCode(error: unknown, signal: AbortSignal): string {
  if (signal.aborted) return "personal_authorization_aborted";
  if (error instanceof LinkError && error.code === "link_deadline_exceeded") return "personal_deadline_exceeded";
  return "personal_authority_unavailable";
}

export function createPortProxy(options: PortProxyOptions): PersonalExecutionPort {
  const live = (): LinkChannel | null => { const channel = options.channel(); return channel !== null && !channel.isClosed ? channel : null; };
  return {
    async bindRun(binding, context) {
      const runRef = options.runRefFor(binding.admissionRef);
      const channel = live();
      if (runRef === null || channel === null) throw new Error("personal_binding_invalid");
      try {
        await channel.call("personal.bindRun", { runRef, runtimeRunId: context.runtimeRunId, executionRunId: context.executionRunId },
          { signal: context.signal, result: linkSchemas.empty });
      } catch { throw new Error("personal_binding_invalid"); }
    },
    async authorize(binding, context, action, phase) {
      const runRef = options.runRefFor(binding.admissionRef);
      const channel = live();
      if (runRef === null) return deny("personal_binding_invalid");
      if (channel === null) return deny("personal_authority_unavailable");
      try {
        const value = await channel.call("personal.authorize", {
          runRef, runtimeRunId: context.runtimeRunId, executionRunId: context.executionRunId, callId: context.callId,
          deadlineAt: context.deadlineAt, action: { actionId: action.actionId, arguments: action.arguments }, phase,
        }, { signal: context.signal, deadlineAt: context.deadlineAt, result: linkSchemas.decision });
        return linkSchemas.decision.parse(value);
      } catch (error) { return deny(denyCode(error, context.signal)); }
    },
    async *execute(binding, context, action) {
      const runRef = options.runRefFor(binding.admissionRef);
      const channel = live();
      const failed = (code: string, kind: "failed" | "unknown_outcome" = "failed"): ExecuteEvent => ({ kind, payload: { error_code: code } }) as unknown as ExecuteEvent;
      if (runRef === null) { yield failed("personal_binding_invalid"); return; }
      if (channel === null) { yield failed("personal_authority_unavailable"); return; }
      let terminal = false;
      try {
        const events = channel.stream("personal.execute", {
          runRef, runtimeRunId: context.runtimeRunId, executionRunId: context.executionRunId, callId: context.callId,
          deadlineAt: context.deadlineAt, attemptId: context.attemptId, leaseGeneration: context.leaseGeneration,
          cancellationRevision: context.cancellationRevision, action: { actionId: action.actionId, arguments: action.arguments },
        }, { signal: context.signal, deadlineAt: context.deadlineAt, event: linkSchemas.event });
        for await (const raw of events) {
          const event = linkSchemas.event.parse(raw);
          if (event.kind !== "progress") terminal = true;
          yield event as unknown as ExecuteEvent;
          if (terminal) return;
        }
      } catch { /* fall through to the uncertain terminal */ }
      if (!terminal && !context.signal.aborted) yield failed("personal_driver_failed", "unknown_outcome");
    },
  };
}
