import type { TaskConnector } from "../plugins/task-connector-contract.ts";
import type { TaskConnectorInstanceConfig } from "./config.ts";

/**
 * Everything Task Core needs from the rest of the host, as narrow ports. The
 * core imports no personal-task, channel or plugin-launch code; the
 * composition root supplies these.
 */

export type RunPhase =
  /** Admitted, not finished: queued, running, or waiting on something that is not this connector's to answer. */
  | "active"
  /** The Agent asked a question and waits for a reply. */
  | "waiting_input"
  | "completed"
  | "failed"
  | "cancelled"
  /** The host restarted under the run. It did not finish and will not continue. */
  | "interrupted"
  /** The host cannot say (no record). Treated as needing a person. */
  | "unknown";

export interface RunSnapshot {
  phase: RunPhase;
  /** The pending question, when `phase` is `waiting_input`. */
  question: string | null;
  /** Final answer text, when `phase` is `completed`. */
  resultText: string | null;
  /** Machine reason for failed/interrupted/cancelled runs. */
  reason: string | null;
}

export interface RunProgress {
  /** Progress narration lines after the cursor, oldest first. */
  lines: string[];
  cursor: number;
}

export interface RunAdmission {
  /** The personal task ID. The same idempotency key always returns the same ID. */
  requestId: string;
}

export class RunAdmissionError extends Error {
  /** `retryable` false: the Agent or account cannot run this; hand the task back. */
  constructor(readonly code: string, readonly retryable: boolean) {
    super(code);
    this.name = "RunAdmissionError";
  }
}

/** A Run is a personal task. This port is the only way Task Core touches execution. */
export interface TaskRunPort {
  admit(input: {
    userId: string;
    agentId: string;
    idempotencyKey: string;
    text: string;
    /** Provenance recorded on the personal task (`source.provider = "connector"`). */
    origin: { instanceId: string; taskId: string; runSeq: number; externalUrl: string | null };
  }): Promise<RunAdmission>;
  inspect(userId: string, requestId: string): Promise<RunSnapshot>;
  progress(userId: string, requestId: string, after: number): Promise<RunProgress>;
  /** Answer the pending question. Resolves false when the run is no longer waiting. */
  reply(userId: string, requestId: string, message: string): Promise<boolean>;
  cancel(userId: string, requestId: string): Promise<void>;
}

export type FeedbackOutcome = "delivered" | "failed" | "unknown";

/** Posts a text into the instance's configured conversation inside the network. */
export interface FeedbackPort {
  deliver(input: { instance: TaskConnectorInstanceConfig; dedupeKey: string; text: string }): Promise<FeedbackOutcome>;
}

/** Resolves the connector implementation for an instance; null when it is not installed or not usable. */
export interface ConnectorResolver {
  resolve(instance: TaskConnectorInstanceConfig): Promise<TaskConnector | null>;
}
