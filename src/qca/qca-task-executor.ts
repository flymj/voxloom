import { agentRun } from "@aerie/agent-core";
import type {
  ConversationInstallation,
  RuntimeOutputEvent,
} from "../domain.ts";
import type { CodingTaskScheduleRecord } from "../storage/registry.ts";
import type {
  CodingTaskExecutionOutcome,
  CodingTaskExecutor,
} from "../coding/task-scheduler.ts";
import type { CodingTaskRecord } from "../coding/task-model.ts";
import type { CodingTaskDelegatedV1 } from "../coding/coding-events.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type {
  QcaCreateSessionInput,
  QcaListEventsInput,
} from "./qca-client.ts";
import { DEFAULT_PUBLIC_PATH_POLICY } from "../presentation/public-path-policy.ts";
import { QcaClientError } from "./qca-client.ts";
import { commonAgentAwareness } from "../runtime/agent-awareness.ts";
import {
  extractQcaMessageText,
  isQcaTurnEndEventType,
  QCA_AGENT_MESSAGE_EVENT_TYPE,
  type QcaSession,
  type QcaSessionEvent,
  type QcaTurnEndEventType,
} from "./wire.ts";

const DEFAULT_POLL_MS = 1_000;
const DEFAULT_TURN_TIMEOUT_MS = 900_000;

export interface QcaSessionClientPort {
  createSession(input: QcaCreateSessionInput): Promise<QcaSession>;
  sendUserMessage(sessionId: string, text: string): Promise<void>;
  listEvents(input: QcaListEventsInput): Promise<QcaSessionEvent[]>;
  cancelSession(sessionId: string): Promise<void>;
  streamTurnEvents(
    sessionId: string,
  ): AsyncGenerator<QcaSessionEvent, QcaTurnEndEventType | undefined>;
}

export interface QcaTaskExecutorOptions {
  workspaces: WorkspaceManager;
  client: QcaSessionClientPort;
  now?: () => number;
  pollMs?: number;
  turnTimeoutMs?: number;
}

interface TurnState {
  lastEventId: string | undefined;
  answer: string;
  end: QcaTurnEndEventType | undefined;
  errorMessage: string;
  sequence: number;
}

function sessionErrorMessage(event: QcaSessionEvent): string {
  const message = event.payload?.message;
  return typeof message === "string" ? message : "";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class QcaTaskExecutor implements CodingTaskExecutor {
  readonly #workspaces: WorkspaceManager;
  readonly #client: QcaSessionClientPort;
  readonly #now: () => number;
  readonly #pollMs: number;
  readonly #turnTimeoutMs: number;

  constructor(options: QcaTaskExecutorOptions) {
    const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    if (!Number.isSafeInteger(pollMs) || pollMs < 1) {
      throw new Error("pollMs must be a positive integer");
    }
    const turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    if (!Number.isSafeInteger(turnTimeoutMs) || turnTimeoutMs < 1) {
      throw new Error("turnTimeoutMs must be a positive integer");
    }
    this.#workspaces = options.workspaces;
    this.#client = options.client;
    this.#now = options.now ?? Date.now;
    this.#pollMs = pollMs;
    this.#turnTimeoutMs = turnTimeoutMs;
  }

  async execute(input: {
    schedule: CodingTaskScheduleRecord;
    installation: ConversationInstallation;
    task: CodingTaskRecord;
    onPublicOutput?: (event: RuntimeOutputEvent) => Promise<void>;
  }): Promise<CodingTaskExecutionOutcome> {
    const { schedule, installation, task } = input;
    if (
      schedule.taskId !== task.taskId ||
      schedule.installationId !== task.installationId ||
      task.installationId !== installation.installationId
    ) {
      throw new Error("qca task execution identity mismatch");
    }
    if (task.executorKind !== "qca") {
      throw new Error(`coding task ${task.taskId} is not a qca task`);
    }
    if (task.delegate === null) {
      throw new Error(`coding task ${task.taskId} has no delegate`);
    }

    const store = this.#workspaces.open({
      workspaceId: installation.workspaceId,
      installationId: installation.installationId,
    });
    const record = store.getCodingTask(task.taskId);
    if (record === null || record.delegate === null) {
      throw new Error(`coding task ${task.taskId} has no delegate record`);
    }
    const delegate = record.delegate;
    // One bound for the whole turn. The transport's stream deadline is an idle
    // deadline that a chatty remote agent resets on every event, so elapsed
    // time has to be enforced here — across the streaming phase, not just the
    // poll loop that follows it.
    const deadline = this.#now() + this.#turnTimeoutMs;

    const state: TurnState = {
      lastEventId: undefined,
      answer: "",
      end: undefined,
      errorMessage: "",
      sequence: 0,
    };
    let sessionId = delegate.qcaSessionId;

    if (sessionId === "") {
      const session = await this.#client.createSession({
        agentId: delegate.qcaAgentId,
        agentVersion: delegate.qcaAgentVersion,
        ...(delegate.qcaEnvironmentId === ""
          ? {}
          : { environmentId: delegate.qcaEnvironmentId }),
        metadata: { voxloom_task_id: task.taskId },
      });
      sessionId = session.id;
      this.#bindSession(store, record, sessionId);

      // The stream is live-only: subscribe before the message is posted, or the
      // turn's events are lost. The generator body runs up to its first await
      // as soon as next() is called, so this ordering is deterministic.
      const stream = this.#client.streamTurnEvents(sessionId);
      const first = stream.next();
      await this.#client.sendUserMessage(sessionId, `${task.request}\n\n${commonAgentAwareness({ mode: "external", message: task.request })}\n\n${agentRun.AGENT_VOICE_INSTRUCTIONS}`);
      let streamTimedOut = false;
      try {
        let step = await first;
        while (step.done !== true) {
          if (this.#now() > deadline) {
            streamTimedOut = true;
            break;
          }
          await this.#observe(step.value, state, input.onPublicOutput);
          step = await stream.next();
        }
      } catch (error) {
        // A dropped stream is not a failed turn: the poll loop below picks up
        // from the last observed event. Anything non-retryable is real.
        if (!(error instanceof QcaClientError) || !error.retryable) throw error;
      } finally {
        // Releasing the generator is what aborts the underlying SSE request.
        try {
          await stream.return?.(undefined);
        } catch {
          // Closing an already-broken stream is best effort.
        }
      }
      if (streamTimedOut) return await this.#timeout(store, task.taskId, sessionId);

      // The SSE subscription can land mid-turn and catch the idle marker while
      // missing the answer itself; the recorded events still have it.
      if (state.end === "session.status_idle" && state.answer === "") {
        const page = await this.#client.listEvents({ sessionId });
        for (const event of page) {
          await this.#observe(event, state, input.onPublicOutput);
        }
      }
    }

    // The stream has no replay: after a silent close (or on a replayed task)
    // the recorded events are the only source of truth.
    while (state.end === undefined) {
      if (this.#now() > deadline) {
        return await this.#timeout(store, task.taskId, sessionId);
      }
      const page = await this.#client.listEvents({
        sessionId,
        ...(state.lastEventId === undefined
          ? {}
          : { afterId: state.lastEventId }),
      });
      for (const event of page) {
        await this.#observe(event, state, input.onPublicOutput);
        if (state.end !== undefined) break;
      }
      if (state.end === undefined && page.length === 0) {
        await sleep(this.#pollMs);
      }
    }

    return this.#outcome(store, task.taskId, state);
  }

  async cancel(input: {
    schedule: CodingTaskScheduleRecord;
    installation: ConversationInstallation;
    task: CodingTaskRecord;
  }): Promise<void> {
    const store = this.#workspaces.open({
      workspaceId: input.installation.workspaceId,
      installationId: input.installation.installationId,
    });
    const record = store.getCodingTask(input.task.taskId) ?? input.task;
    const sessionId = record.delegate?.qcaSessionId ?? "";
    if (sessionId === "") return;
    await this.#client.cancelSession(sessionId);
  }

  #bindSession(
    store: WorkspaceStore,
    record: CodingTaskRecord,
    sessionId: string,
  ): void {
    const now = this.#now();
    const delegate = record.delegate!;
    const events = store.domainEvents();
    // One transaction: a bound session whose delegated event failed to append
    // would be unrepairable, because the resume path never re-binds.
    events.transaction(() => {
      store.transitionCodingTask({
        taskId: record.taskId,
        expectedRevision: record.revision,
        expectedStatus: record.status,
        nextStatus: record.status,
        updatedAt: now,
        eventType: "qca.session_bound",
        detail: { qcaSessionId: sessionId },
        patch: { delegate: { ...delegate, qcaSessionId: sessionId } },
      });
      const aggregate = events.readAggregate("coding_task", record.taskId);
      const commandId = `qca-delegated:${record.taskId}:${sessionId}`;
      const payload: CodingTaskDelegatedV1 = {
        taskId: record.taskId,
        attemptId: store.getLogicalCodingTask(record.taskId)?.latestAttemptId ??
          "",
        delegateAgentId: delegate.agentId,
        delegateDisplayName: delegate.displayName,
        qcaAgentId: delegate.qcaAgentId,
        qcaAgentVersion: delegate.qcaAgentVersion,
        qcaEnvironmentId: delegate.qcaEnvironmentId,
        qcaSessionId: sessionId,
        delegatedAt: now,
      };
      events.appendCommand({
        commandId,
        correlationId: record.taskId,
        appends: [{
          aggregateType: "coding_task",
          aggregateId: record.taskId,
          expectedSequence: aggregate.at(-1)?.aggregateSequence ?? 0,
          events: [{
            eventId: `${commandId}:delegated`,
            eventType: "CodingTaskDelegated",
            eventSchemaVersion: 1,
            occurredAt: now,
            actor: { kind: "executor", id: "qca" },
            causationEventId: null,
            payload,
          }],
        }],
        result: { qcaSessionId: sessionId },
      });
    });
  }

  async #observe(
    event: QcaSessionEvent,
    state: TurnState,
    onPublicOutput?: (output: RuntimeOutputEvent) => Promise<void>,
  ): Promise<void> {
    state.lastEventId = event.id;
    if (event.type === QCA_AGENT_MESSAGE_EVENT_TYPE) {
      const text = extractQcaMessageText(event.payload);
      if (text !== "") {
        state.answer = text;
        const outputId = `qca:${event.id}`;
        const occurredAt = this.#now();
        const outputs: RuntimeOutputEvent[] = [
          { kind: "started", sequence: ++state.sequence, outputId, occurredAt },
          {
            kind: "delta",
            sequence: ++state.sequence,
            outputId,
            occurredAt,
            delta: text,
          },
          { kind: "accepted", sequence: ++state.sequence, outputId, occurredAt },
        ];
        for (const output of outputs) await onPublicOutput?.(output);
      }
      return;
    }
    if (isQcaTurnEndEventType(event.type)) {
      state.end = event.type as QcaTurnEndEventType;
      if (state.end === "session.error") {
        state.errorMessage = sessionErrorMessage(event);
      }
    }
  }

  async #timeout(
    store: WorkspaceStore,
    taskId: string,
    sessionId: string,
  ): Promise<CodingTaskExecutionOutcome> {
    try {
      await this.#client.cancelSession(sessionId);
    } catch {
      // Best effort: the timeout outcome stands either way.
    }
    // The coordinator polls cancellation on its heartbeat, so a turn that runs
    // out of time may already have been cancelled by the user.
    const cancelling = store.getCodingTask(taskId)?.status === "cancelling";
    return {
      status: cancelling ? "cancelled" : "failed",
      resultText: "",
      errorText: cancelling
        ? ""
        : `qca session turn timed out after ${this.#turnTimeoutMs}ms`,
      integrationState: "pending",
      completedAt: this.#now(),
    };
  }

  #outcome(
    store: WorkspaceStore,
    taskId: string,
    state: TurnState,
  ): CodingTaskExecutionOutcome {
    const completedAt = this.#now();
    if (state.end === "session.status_idle") {
      // The legacy completion family renders publicProjection.summary, which
      // admission seeds with the requester's own text and the coordinator
      // replaces only from publicSummary. Reporting the answer as resultText
      // alone left the two families disagreeing: the durable one reduced
      // resultText and showed the answer, the legacy one showed the question.
      // publicSummary is the publishable projection, so it takes the same
      // sanitize-and-cap as its only other producer (task-runner.ts:388-392);
      // resultText stays the raw internal record, as the local runner returns it.
      const publicSummary = DEFAULT_PUBLIC_PATH_POLICY.sanitize(state.answer)
        .trim()
        .slice(0, 6_000);
      return {
        status: "completed",
        resultText: state.answer,
        publicSummary,
        errorText: "",
        integrationState: "completed",
        completedAt,
      };
    }
    if (state.end === "session.error") {
      const detail = state.errorMessage === ""
        ? "qca session reported an error"
        : state.errorMessage;
      return {
        status: "failed",
        resultText: "",
        errorText: `qca session failed: ${detail}`,
        integrationState: "pending",
        completedAt,
      };
    }
    const cancelling = store.getCodingTask(taskId)?.status === "cancelling";
    return {
      status: cancelling ? "cancelled" : "failed",
      resultText: "",
      errorText: cancelling ? "" : "qca session terminated unexpectedly",
      integrationState: "pending",
      completedAt,
    };
  }
}
