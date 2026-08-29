import type {
  CodingRuntimePort,
  CodingRuntimeTaskInput,
  CodingRuntimeTaskResult,
} from "../runtime/coding-task-runtime.ts";
import type { AerieCliRecord, AerieRunTerminal } from "./cli-protocol.ts";
import { AerieExecutionLease } from "./execution-lease.ts";
import type { AerieProcessInput, AerieProcessPort } from "./process-port.ts";

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1_000;
const MAX_PROMPT_BYTES = 256 * 1024;

export interface AerieCodingRuntimeOptions {
  process: AerieProcessPort;
  dataIdentity: string;
  dataDir: string;
  lease?: AerieExecutionLease;
  timeoutMs?: number;
}

function taskPrompt(input: CodingRuntimeTaskInput): string {
  const text = [
    "You are the isolated coding executor for one VoxLoom task.",
    "Use only the repository provided as the process working directory.",
    "Return a concise result suitable for the parent agent; do not expose absolute filesystem paths.",
    "",
    "TASK INSTRUCTIONS",
    ...input.instructions,
    "",
    "USER REQUEST",
    input.message,
  ].join("\n");
  if (Buffer.byteLength(text, "utf8") > MAX_PROMPT_BYTES) {
    throw new Error("Aerie task prompt exceeds the 256KiB boundary");
  }
  return text;
}

function terminal(records: AerieCliRecord[]): AerieRunTerminal {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const item = records[index];
    if (item?.kind === "terminal") return item;
  }
  throw new Error("Aerie command returned no terminal result");
}

function taskStatus(state: AerieRunTerminal["state"]): CodingRuntimeTaskResult["status"] {
  if (state === "temporary" || state === "unavailable") return "failed";
  return state;
}

export class AerieCodingRuntime implements CodingRuntimePort {
  readonly #process: AerieProcessPort;
  readonly #dataIdentity: string;
  readonly #dataDir: string;
  readonly #lease: AerieExecutionLease;
  readonly #timeoutMs: number;

  constructor(options: AerieCodingRuntimeOptions) {
    this.#process = options.process;
    this.#dataIdentity = options.dataIdentity;
    this.#dataDir = options.dataDir;
    this.#lease = options.lease ?? new AerieExecutionLease();
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async runCodingTask(input: CodingRuntimeTaskInput): Promise<CodingRuntimeTaskResult> {
    return await this.#lease.run(this.#dataIdentity, async () => {
      const approvalMode = input.requiresWrite === true ? "full_access" : "request_approval";
      const environment = { VIBE_CODING_RUNTIME_DATA_DIR: this.#dataDir };
      const timeoutMs = input.limits.max_wall_seconds === undefined
        ? this.#timeoutMs
        : Math.min(this.#timeoutMs, Math.max(1, input.limits.max_wall_seconds * 1_000));
      let sessionId = input.existingSessionId ?? "";

      if (sessionId === "") {
        const sessionArgs = [
          "session", "create",
          "--model", input.modelId,
          "--approval-mode", approvalMode,
        ];
        if (input.requiresWrite === true) sessionArgs.push("--worktree=auto");
        sessionArgs.push("--json");
        const created = await this.#process.execute({
          args: sessionArgs,
          cwd: input.repositoryRoot,
          environment,
          stdin: "",
          timeoutMs,
        });
        const record = created.records.find((item) => item.kind === "session_created");
        if (!record || record.kind !== "session_created") throw new Error("Aerie did not create a durable session");
        if (record.approvalMode !== "" && record.approvalMode !== approvalMode) {
          throw new Error("Aerie session authority differs from the requested task authority");
        }
        sessionId = record.sessionId;
        await input.onSessionPrepared?.(sessionId);
      }

      let acceptedRunId = "";
      const onRecord = async (record: AerieCliRecord) => {
        if (record.kind !== "accepted") return;
        if (record.sessionId !== sessionId) throw new Error("Aerie accepted the task in an unexpected session");
        const expectedRequestId = `voxloom:${input.correlationId}`;
        if (record.clientRequestId !== expectedRequestId) throw new Error("Aerie accepted an unexpected client request ID");
        acceptedRunId = record.runId;
        await input.onStarted?.({ runtimeSessionId: sessionId, runtimeRunId: record.runId });
      };

      let command: AerieProcessInput;
      if (input.existingRunId) {
        command = {
          args: ["resume", input.existingRunId, "--jsonl", "--no-tui"],
          cwd: input.repositoryRoot,
          environment,
          stdin: "",
          timeoutMs,
        };
      } else {
        command = {
          args: [
            "run", "--session", sessionId,
            "--approval-mode", approvalMode,
            "--client-request-id", `voxloom:${input.correlationId}`,
            "--jsonl",
          ],
          cwd: input.repositoryRoot,
          environment,
          stdin: taskPrompt(input),
          timeoutMs,
          onRecord,
        };
      }
      const execution = await this.#process.execute(command);
      const result = terminal(execution.records);
      if (result.command === "error") throw new Error(result.errorText || "Aerie command failed");
      if (result.sessionId !== sessionId) throw new Error("Aerie terminal result belongs to an unexpected session");
      if (input.existingRunId && result.runId !== input.existingRunId) {
        throw new Error("Aerie resumed an unexpected Run");
      }
      if (!input.existingRunId && acceptedRunId === "") {
        throw new Error("Aerie returned a Run without a durable acceptance event");
      }
      if (acceptedRunId !== "" && result.runId !== acceptedRunId) {
        throw new Error("Aerie terminal result does not match the accepted Run");
      }

      return {
        correlationId: input.correlationId,
        runtimeSessionId: sessionId,
        runtimeRunId: result.runId,
        runtimeTaskId: result.taskId || result.runId,
        resumeId: result.resumeId || result.runId,
        status: taskStatus(result.state),
        resultText: result.resultText,
        errorText: result.errorText || (
          result.state === "temporary" || result.state === "unavailable"
            ? `Aerie is ${result.state}`
            : ""
        ),
        childRuns: [],
      };
    });
  }

  async mergeCodingChild(input: {
    installationId: string;
    runtimeTaskId: string;
    childRunId: string;
  }): Promise<Record<string, unknown>> {
    return {
      integrated: true,
      runtime_task_id: input.runtimeTaskId,
      child_run_id: input.childRunId,
    };
  }

  async cancelCodingTask(input: { runtimeRunId: string; operationId: string }): Promise<void> {
    await this.#lease.run(this.#dataIdentity, async () => {
      const result = await this.#process.execute({
        args: ["cancel", input.runtimeRunId, "--json"],
        cwd: this.#dataDir,
        environment: { VIBE_CODING_RUNTIME_DATA_DIR: this.#dataDir },
        stdin: "",
        timeoutMs: this.#timeoutMs,
      });
      const outcome = terminal(result.records);
      if (outcome.command !== "cancel" || outcome.runId !== input.runtimeRunId) {
        throw new Error("Aerie cancellation did not confirm the requested Run");
      }
    });
  }
}
