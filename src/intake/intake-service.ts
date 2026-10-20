import type { CodingExecutionMode } from "../coding/task-model.ts";
import { RuntimeHostError } from "../runtime/runtime-host.ts";
import {
  DEFAULT_PUBLIC_PATH_POLICY,
  type PublicPathPolicy,
} from "../presentation/public-path-policy.ts";
import {
  IntakeDecisionCommandService,
  type IntakeDecisionRecord,
} from "./intake-events.ts";
import {
  effectiveIntakeHandling,
  IntakeContractError,
  parseUnifiedIntakeDecision,
  type IntakeFailureClass,
  type UnifiedIntakeInput,
  type UnifiedIntakePort,
} from "./intake-model.ts";

class IntakeTimeoutError extends Error {}

export class IntakeDeferredError extends Error {
  readonly failureClass: "timeout" | "runtime_failed";

  constructor(failureClass: "timeout" | "runtime_failed") {
    super(`intake decision deferred after ${failureClass}`);
    this.name = "IntakeDeferredError";
    this.failureClass = failureClass;
  }
}

export interface DurableIntakeInput extends UnifiedIntakeInput {
  inboxId: string;
  agentId: string;
}

export interface DurableIntakePolicy {
  codingExecutionMode: CodingExecutionMode;
  inboxAttemptNumber: number;
  maxInboxAttempts: number;
  /** L8: the epoch of this input, frozen when the dispatcher assembled it. */
  sourceForgetEpoch: number | null;
}

export class DurableIntakeService {
  readonly #timeoutMs: number;
  readonly #settlementMarginMs: number;
  readonly #pathPolicy: PublicPathPolicy;
  readonly #now: () => number;

  constructor(
    private readonly port: UnifiedIntakePort,
    private readonly commands: IntakeDecisionCommandService,
    options: {
      timeoutMs?: number;
      settlementMarginMs?: number;
      pathPolicy?: PublicPathPolicy;
      now?: () => number;
    } = {},
  ) {
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#settlementMarginMs = options.settlementMarginMs ?? 5_000;
    this.#pathPolicy = options.pathPolicy ?? DEFAULT_PUBLIC_PATH_POLICY;
    this.#now = options.now ?? Date.now;
    if (!Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs < 1) {
      throw new Error("intake timeout must be a positive integer");
    }
    if (
      !Number.isSafeInteger(this.#settlementMarginMs) ||
      this.#settlementMarginMs < 0
    ) throw new Error("intake settlement margin must be nonnegative");
  }

  async resolve(
    input: DurableIntakeInput,
    policy: DurableIntakePolicy,
  ): Promise<IntakeDecisionRecord> {
    if (
      !Number.isSafeInteger(policy.inboxAttemptNumber) ||
      policy.inboxAttemptNumber < 1
    ) throw new Error("inbox attempt number must be a positive integer");
    if (
      !Number.isSafeInteger(policy.maxInboxAttempts) ||
      policy.maxInboxAttempts < policy.inboxAttemptNumber
    ) throw new Error("max inbox attempts must include the current attempt");
    const existing = this.commands.resolveRecorded(input.inboxId);
    if (existing !== null) {
      if (policy.inboxAttemptNumber > 1) {
        return this.commands.recordReplay({
          inboxId: input.inboxId,
          correlationId: input.correlationId,
          agentId: input.agentId,
          inboxAttemptNumber: policy.inboxAttemptNumber,
        }).record;
      }
      return existing;
    }

    const startedAt = this.#now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failureClass: IntakeFailureClass | null = null;
    let retryableFailure = true;
    let decision: ReturnType<typeof parseUnifiedIntakeDecision> | null = null;
    const pending = Promise.resolve().then(async () => await this.port.resolveIntake(input));
    pending.catch(() => {});
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new IntakeTimeoutError("unified intake timed out")),
          this.#timeoutMs + this.#settlementMarginMs,
        );
      });
      const candidate = await Promise.race([pending, timeout]);
      decision = parseUnifiedIntakeDecision(
        this.#pathPolicy.sanitizeValue(candidate),
      );
    } catch (error) {
      if (error instanceof RuntimeHostError && !error.retryable) {
        retryableFailure = false;
      }
      failureClass = error instanceof IntakeTimeoutError
        ? "timeout"
        : error instanceof IntakeContractError || error instanceof SyntaxError ||
            (error instanceof Error && error.name === "ZodError")
        ? "invalid_contract"
        : "runtime_failed";
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    const latencyMs = Math.max(0, this.#now() - startedAt);
    if (
      (failureClass === "timeout" || failureClass === "runtime_failed") &&
      retryableFailure &&
      policy.inboxAttemptNumber < policy.maxInboxAttempts
    ) {
      this.commands.recordDeferred({
        inboxId: input.inboxId,
        correlationId: input.correlationId,
        agentId: input.agentId,
        failureClass,
        inboxAttemptNumber: policy.inboxAttemptNumber,
        modelId: input.modelId,
        latencyMs,
      });
      throw new IntakeDeferredError(failureClass);
    }
    if (failureClass !== null || decision === null) {
      return this.commands.recordFailure({
        inboxId: input.inboxId,
        correlationId: input.correlationId,
        agentId: input.agentId,
        failureClass: failureClass ?? "runtime_failed",
        modelId: input.modelId,
        latencyMs,
      }).record;
    }
    return this.commands.recordSuccess({
      inboxId: input.inboxId,
      correlationId: input.correlationId,
      agentId: input.agentId,
      decision,
      effectiveHandling: effectiveIntakeHandling(
        decision,
        policy.codingExecutionMode,
      ),
      modelId: input.modelId,
      latencyMs,
      sourceForgetEpoch: policy.sourceForgetEpoch,
    }).record;
  }
}
