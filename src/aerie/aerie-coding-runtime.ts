import type {
  CodingRuntimePort,
  CodingRuntimeTaskInput,
  CodingRuntimeTaskResult,
} from "../runtime/coding-task-runtime.ts";
import { ACTIVATION_RESEND_REQUIRED } from "../runtime/coding-task-runtime.ts";
import { appendKnowloomInstruction } from "../knowledge/knowloom-runtime.ts";
import {
  normalizeReturnedRunScope,
  retireLegacyPublicKnowloom,
  type RunKnowledgeScopeCoordinator,
  type RunKnowledgeScopeIdentity,
  type RunKnowledgeScopeAdapter,
  type RunMcpScope,
} from "../knowledge/run-knowledge-scope.ts";
import type { AerieCliRecord, AerieRunTerminal } from "./cli-protocol.ts";
import { AerieExecutionLease } from "./execution-lease.ts";
import { AerieProcessError } from "./process-port.ts";
import type { AerieProcessInput, AerieProcessPort, AerieProcessResult } from "./process-port.ts";
import { canonicalDigest } from "../coding/canonical-digest.ts";
import { redactSensitiveText } from "../secrets/credential-store.ts";
import { commonAgentAwareness } from "../runtime/agent-awareness.ts";

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1_000;
const TERMINAL_GRACE_MS = 10_000;
const MAX_PROMPT_BYTES = 256 * 1024;

// Three-tier auto-escalation lanes. build writes; plan_read_only reads with
// repository tools; unattended_read_only answers with no tools at all. The
// Aerie CLI derives a session's access ceiling from its approval mode, so the
// two read lanes use request_approval (no write checkpoints can fire on a
// read-only coding run) while build keeps full_access.
interface AerieLanePosture {
  approvalMode: "full_access" | "request_approval";
  accessMode: "read_only" | "controlled_write";
  executionContract?: "unattended_read_only";
}

function lanePosture(input: CodingRuntimeTaskInput): AerieLanePosture {
  const tier = input.executionTier ??
    (input.requiresWrite === true ? "build" : "plan_read_only");
  if (tier === "build") {
    return { approvalMode: "full_access", accessMode: "controlled_write" };
  }
  if (tier === "unattended_read_only") {
    return {
      approvalMode: "request_approval",
      accessMode: "read_only",
      executionContract: "unattended_read_only",
    };
  }
  return { approvalMode: "request_approval", accessMode: "read_only" };
}

export class AerieRetryableError extends Error {
  readonly code = "aerie_retryable";

  constructor(readonly state: "temporary" | "unavailable") {
    super(`Aerie executor is ${state}; retry the same durable Run`);
    this.name = "AerieRetryableError";
  }
}

export interface AerieCodingRuntimeOptions {
  process: AerieProcessPort;
  dataIdentity: string;
  dataDir: string;
  lease?: AerieExecutionLease;
  timeoutMs?: number;
  /** Shared lifecycle is owned by the app. Omission permits only explicit denial. */
  knowledgeScopes?: RunKnowledgeScopeCoordinator;
}

function taskPrompt(input: CodingRuntimeTaskInput): string {
  const intention = input.taskSpec?.goal.trim() ||
    input.taskBrief?.intention.trim() || input.message;
  const briefSteps = input.taskSpec?.acceptanceCriteria ??
    input.taskBrief?.steps ?? [];
  const deliverables = input.taskSpec?.requestedOutputs ??
    input.taskBrief?.deliverables ?? [];
  const references = input.taskSpec?.references ?? [];
  const waitingReplies = input.attemptInputs?.filter((item) =>
    item.kind === "waiting_reply"
  ) ?? [];
  const tier = input.executionTier ??
    (input.requiresWrite === true ? "build" : "plan_read_only");
  const authority = tier === "build"
    ? "controlled write directly in the bound repository"
    : tier === "unattended_read_only"
      ? "no repository tools. Answer from general knowledge and the conversation only. If you cannot answer correctly without reading, searching, or verifying the bound repository, set needsRepository=true in your coding result instead of guessing"
      : "repository read and analysis only. Do not wait for Plan approval; execute with the available read tools";
  const text = [
    "You are the coding executor for one VoxLoom task.",
    "Use only the repository provided as the process working directory.",
    "Return a concise result suitable for the parent agent; do not expose absolute filesystem paths.",
    "",
    "PARENT TASK BRIEF",
    `Intention: ${intention}`,
    ...(briefSteps.length === 0 ? [] : ["Plan:", ...briefSteps.map((step, index) => `${index + 1}. ${step}`)]),
    `Deliverable: ${deliverables.length === 0 ? "a verified coding result and concise public summary" : deliverables.join("; ")}.`,
    `Authority: ${authority}.`,
    ...(references.length === 0
      ? []
      : [
          "Referenced immutable results:",
          ...references.map((reference) => JSON.stringify(reference)),
        ]),
    "",
    "EXECUTION PLAN AND CONSTRAINTS",
    commonAgentAwareness({ mode: "external", runtimeExecutor: true, message: input.message }),
    ...appendKnowloomInstruction(input.instructions, input.knowloomKbs),
    "",
    "USER REQUEST",
    input.message,
    ...(waitingReplies.length === 0
      ? []
      : [
          "",
          "USER RESPONSES TO WAITING PROMPTS",
          ...waitingReplies.map((reply) => reply.content),
        ]),
  ].join("\n");
  if (Buffer.byteLength(text, "utf8") > MAX_PROMPT_BYTES) {
    throw new Error("Aerie task prompt exceeds the 256KiB boundary");
  }
  return text;
}

function assertFrozenAttemptInput(input: CodingRuntimeTaskInput): void {
  const frozen = [
    input.attemptId,
    input.taskSpec,
    input.taskSpecDigest,
    input.authorityDigest,
    input.effectiveInputDigest,
  ];
  if (frozen.every((value) => value === undefined)) return;
  if (frozen.some((value) => value === undefined)) {
    throw new Error("Aerie frozen attempt contract is incomplete");
  }
  const spec = input.taskSpec!;
  if (input.attemptId !== spec.attemptId || input.taskId !== spec.taskId) {
    throw new Error("Aerie TaskSpec attempt identity mismatch");
  }
  if (input.authorityDigest !== spec.permissionSnapshot.snapshotDigest) {
    throw new Error("Aerie authority digest differs from the frozen TaskSpec");
  }
  if (input.taskSpecDigest !== spec.specDigest) {
    throw new Error("Aerie TaskSpec digest differs from the frozen task");
  }
  const { snapshotDigest: _snapshotDigest, ...permissionContent } =
    spec.permissionSnapshot;
  if (canonicalDigest(permissionContent) !== spec.permissionSnapshot.snapshotDigest) {
    throw new Error("Aerie frozen permission snapshot digest mismatch");
  }
  const { specDigest: _specDigest, ...specContent } = spec;
  if (canonicalDigest(specContent) !== spec.specDigest) {
    throw new Error("Aerie frozen TaskSpec content digest mismatch");
  }
  const requiresWrite = spec.permissionSnapshot.accessMode === "controlled_write";
  if (requiresWrite !== (input.requiresWrite === true)) {
    throw new Error("Aerie TaskSpec access mode differs from requested authority");
  }
  if (
    spec.workspace.rootDigest !==
      spec.permissionSnapshot.codingWorkspaceRootDigest
  ) {
    throw new Error("Aerie TaskSpec workspace authority mismatch");
  }
}

function terminal(records: AerieCliRecord[]): AerieRunTerminal {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const item = records[index];
    if (item?.kind === "terminal") return item;
  }
  throw new Error("Aerie command returned no terminal result");
}

function recordObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function worktreeReceipt(data: Record<string, unknown>): {
  repositoryId: string;
  branch: string;
  sourceBranch: string;
} | null {
  const worktree = recordObject(data["worktree"]);
  if (worktree === null) return null;
  const repositoryId = String(worktree["repository_id"] ?? "").trim();
  if (repositoryId === "") throw new Error("Aerie worktree receipt has no repository identity");
  return {
    repositoryId,
    branch: String(worktree["branch"] ?? "").trim().slice(0, 256),
    sourceBranch: String(worktree["source_branch"] ?? "").trim().slice(0, 256),
  };
}

export class AerieCodingRuntime implements CodingRuntimePort {
  readonly #process: AerieProcessPort;
  readonly #dataIdentity: string;
  readonly #dataDir: string;
  readonly #lease: AerieExecutionLease;
  readonly #timeoutMs: number | null;
  readonly #knowledgeScopes: RunKnowledgeScopeCoordinator | undefined;
  readonly #activeRuns = new Map<string, AbortController>();

  constructor(options: AerieCodingRuntimeOptions) {
    this.#process = options.process;
    this.#dataIdentity = options.dataIdentity;
    this.#dataDir = options.dataDir;
    this.#lease = options.lease ?? new AerieExecutionLease();
    this.#timeoutMs = options.timeoutMs ?? null;
    this.#knowledgeScopes = options.knowledgeScopes;
  }

  async runCodingTask(input: CodingRuntimeTaskInput): Promise<CodingRuntimeTaskResult> {
    if ((input.skills?.length ?? 0) > 0) {
      throw new Error("Agent-owned skills require the embedded Runtime executor; Aerie CLI does not support this scope yet");
    }
    if (
      input.repositories !== undefined ||
      input.defaultRepositoryId !== undefined ||
      input.taskSpec?.permissionSnapshot.repositoryScope !== undefined
    ) {
      throw new Error("Aerie CLI does not support repository scope; use the embedded Runtime executor");
    }
    assertFrozenAttemptInput(input);
    if (this.#knowledgeScopes === undefined && (input.knowloomKbs?.length ?? 0) > 0) {
      throw new Error("Aerie knowledge scope coordinator is required for KB access");
    }
    return await this.#lease.run(this.#dataIdentity, async () => {
      // Only explicit CodingTask authority participates in the durable identity.
      const scopeIdentity: RunKnowledgeScopeIdentity = {
        executor: "aerie",
        sessionScopeId: input.sessionScopeId,
        correlationId: input.correlationId,
        ...(input.agentId === undefined ? {} : { agentId: input.agentId, revision: input.instructionRevision }),
        ...(input.installationId === undefined ? {} : { installationId: input.installationId }),
      };
      let prepared = this.#knowledgeScopes?.lookup(scopeIdentity) ?? null;
      if (input.existingRunId && (prepared === null || !input.existingSessionId)) {
        throw new Error("Aerie cannot resume a Run without its saved knowledge scope and session");
      }
      // VoxLoom has no Plan-approval host. The build lane maps full_access to a
      // write-eligible Build session; the two read lanes use request_approval so
      // the Aerie CLI derives a read_only access ceiling (no write checkpoint can
      // fire on a read-only coding run). The lane is decided at intake.
      const posture = lanePosture(input);
      const approvalMode = posture.approvalMode;
      const environment = { VIBE_CODING_RUNTIME_DATA_DIR: this.#dataDir };
      const timeoutMs = input.limits.max_wall_seconds === undefined
        ? this.#timeoutMs
        : this.#timeoutMs === null
          ? Math.max(1, input.limits.max_wall_seconds * 1_000 + TERMINAL_GRACE_MS)
          : Math.min(
              this.#timeoutMs,
              Math.max(1, input.limits.max_wall_seconds * 1_000 + TERMINAL_GRACE_MS),
            );
      const controlTimeoutMs = Math.min(timeoutMs ?? DEFAULT_TIMEOUT_MS, this.#timeoutMs ?? DEFAULT_TIMEOUT_MS);
      let sessionId = input.existingSessionId ?? "";
      let repositoryId = "";
      // New tasks execute directly in the bound repository. Keep an existing
      // child identity only so already-started legacy attempts can still be
      // resumed and integrated after an upgrade.
      let managedWorktreeId = input.existingChildRunIds?.[0] ?? "";

      if (sessionId === "") {
        const sessionArgs = [
          "session", "create",
          "--model", input.modelId,
          "--approval-mode", approvalMode,
        ];
        sessionArgs.push("--json");
        const created = await this.#process.execute({
          args: sessionArgs,
          cwd: input.repositoryRoot,
          environment,
          stdin: "",
          timeoutMs: controlTimeoutMs,
        });
        if (created.exitCode !== 0) throw new Error("Aerie session creation exit code is invalid");
        const record = created.records.find((item) => item.kind === "session_created");
        if (!record || record.kind !== "session_created") throw new Error("Aerie did not create a durable session");
        if (record.approvalMode !== "" && record.approvalMode !== approvalMode) {
          throw new Error("Aerie session authority differs from the requested task authority");
        }
        sessionId = record.sessionId;
        repositoryId = record.repositoryId;
        await input.onSessionPrepared?.(sessionId);
      } else if (!input.existingRunId && prepared === null) {
        const listed = await this.#process.execute({
          args: ["session", "list", "--all", "--json"],
          cwd: input.repositoryRoot, environment, stdin: "", timeoutMs: controlTimeoutMs,
        });
        const record = listed.records.length === 1 ? listed.records[0] : undefined;
        if (listed.exitCode !== 0 || record?.kind !== "session_list") {
          throw new Error("Aerie session repository lookup failed");
        }
        const sessions = record.sessions.filter(session => session.sessionId === sessionId);
        if (sessions.length !== 1) throw new Error("Aerie session repository is not unique");
        repositoryId = sessions[0]!.repositoryId;
      }
      if (prepared === null && this.#knowledgeScopes !== undefined) {
        if (!repositoryId?.trim()) throw new Error("Aerie session has no repository identity");
        const adapter = this.#scopeAdapter(repositoryId, input.repositoryRoot, environment, controlTimeoutMs);
        // Secret-free capability check: older CLIs/runtimes must fail BEFORE any
        // scoped bearer is issued or handed to a subprocess.
        const capability = await adapter.inventory([]);
        // Retire the legacy public knowloom credential before a scoped bearer
        // exists, so a failure here can never leave both entries behind. A
        // deferred retirement is retried by the next Run in this repository.
        await retireLegacyPublicKnowloom(adapter, capability);
        prepared = await this.#knowledgeScopes.prepare({
          ...scopeIdentity,
          ...(input.knowloomKbs === undefined ? {} : { requestedKbIds: input.knowloomKbs }),
          webAccessEnabled: false,
        }, adapter);
      }
      const expectedScope: RunMcpScope = prepared?.mcp_scope ?? {
        schema_version: "flyclaw.runtime.mcp-scope.v1", server_ids: [],
      };
      const scopeArgs = ["--mcp-scope-json", JSON.stringify(expectedScope)];
      const assertScope = (scope: unknown) => {
        if (this.#knowledgeScopes !== undefined) {
          this.#knowledgeScopes.assertReturned(scopeIdentity, { mcp_scope: scope });
        } else if (JSON.stringify(normalizeReturnedRunScope({ mcp_scope: scope })) !== JSON.stringify(expectedScope)) {
          throw new Error("Aerie returned an unexpected knowledge scope");
        }
      };
      const promptInput = { ...input, knowloomKbs: prepared?.kbIds ?? [] };

      let acceptedRunId = "";
      let expectedRequestId = `voxloom:${input.correlationId}`;
      let expectedReplacementSourceRunId = "";
      let replacement: { sourceRunId: string; requestId: string } | undefined;
      const activeController = new AbortController();
      const trackedRunIds = new Set<string>();
      const onRecord = async (record: AerieCliRecord) => {
        if (record.kind !== "accepted") return;
        if (acceptedRunId !== "") throw new Error("Aerie emitted more than one durable acceptance event");
        if (record.sessionId !== sessionId) throw new Error("Aerie accepted the task in an unexpected session");
        if (record.clientRequestId !== expectedRequestId) throw new Error("Aerie accepted an unexpected client request ID");
        if (
          (expectedReplacementSourceRunId === "" && record.replacesRunId !== undefined) ||
          (expectedReplacementSourceRunId !== "" &&
            record.replacesRunId !== expectedReplacementSourceRunId)
        ) {
          throw new Error("Aerie accepted a replacement outside the expected Run lineage");
        }
        assertScope(record.mcpScope);
        acceptedRunId = record.runId;
        trackedRunIds.add(record.runId);
        this.#activeRuns.set(record.runId, activeController);
        await input.onStarted?.({
          runtimeSessionId: sessionId,
          runtimeRunId: record.runId,
          ...(expectedReplacementSourceRunId === ""
            ? {}
            : {
                replacement: {
                  sourceRunId: expectedReplacementSourceRunId,
                  requestId: expectedRequestId,
                },
              }),
        });
      };

      let command: AerieProcessInput;
      if (input.existingRunId) {
        command = {
          args: ["resume", input.existingRunId, ...scopeArgs, "--jsonl", "--no-tui"],
          cwd: input.repositoryRoot,
          environment,
          stdin: "",
          timeoutMs,
          signal: activeController.signal,
        };
        trackedRunIds.add(input.existingRunId);
        this.#activeRuns.set(input.existingRunId, activeController);
      } else {
        const limitArgs: string[] = [];
        if (input.limits.max_wall_seconds !== undefined) {
          limitArgs.push("--max-wall-seconds", String(input.limits.max_wall_seconds));
        }
        if (input.limits.max_effects !== undefined) {
          limitArgs.push("--max-effects", String(input.limits.max_effects));
        }
        command = {
          args: [
            "run", "--session", sessionId,
            "--approval-mode", approvalMode,
            "--access-mode", posture.accessMode,
            ...(posture.executionContract === undefined
              ? []
              : ["--execution-contract", posture.executionContract]),
            "--client-request-id", `voxloom:${input.correlationId}`,
            ...(input.attachments?.length ? ["--input-format", "json"] : []),
            ...limitArgs,
            ...scopeArgs,
            "--jsonl",
          ],
          cwd: input.repositoryRoot,
          environment,
          stdin: input.attachments?.length
            ? JSON.stringify({
                message: taskPrompt(promptInput),
                attachments: input.attachments.map((attachment) => ({
                  kind: "image",
                  mime: attachment.mime,
                  filename: attachment.filename,
                  data: attachment.dataBase64,
                })),
              })
            : taskPrompt(promptInput),
          timeoutMs,
          signal: activeController.signal,
          onRecord,
        };
      }
      let execution: AerieProcessResult;
      let result: AerieRunTerminal;
      let activationApprovalRequired = false;
      try {
        execution = await this.#executeScoped(command);
        result = terminal(execution.records);
        if (execution.exitCode !== result.exitCode) {
          throw new Error("Aerie process exit code differs from its terminal envelope");
        }
        if (
          input.existingRunId &&
          result.command === "error" &&
          String(result.data["code"] ?? "") === "run_activation_incompatible"
        ) {
          if (input.allowActivationResend !== true) {
            // Host-only waiting projection, NOT new Runtime scope evidence.
            activationApprovalRequired = true;
            result = {
              kind: "terminal",
              command: "resume",
              state: "waiting",
              runId: input.existingRunId,
              sessionId,
              taskId: "",
              resumeId: input.existingRunId,
              resultText: "",
              errorText: ACTIVATION_RESEND_REQUIRED,
              exitCode: 3,
              data: { delivery: { status: "waiting_user" } },
              codingResult: {
                schemaVersion: "aerie.coding-result.v1",
                runId: input.existingRunId,
                status: "waiting_user",
                summary: "",
                details: "",
                proposedQuality: null,
                facts: [],
                evidence: [],
                artifacts: [],
                gaps: [],
                waitingQuestion: ACTIVATION_RESEND_REQUIRED,
                error: null,
              },
            };
          } else {
            // This is a deliberate host decision, not a silent resume fallback:
            // Runtime keeps the old Run immutable and admits a new current-
            // activation Run linked by replaces_run_id. The stable request ID
            // makes an ACK-loss retry resolve to that same replacement Run.
            acceptedRunId = "";
            expectedRequestId = `voxloom:${input.correlationId}:resend:${input.existingRunId}`;
            expectedReplacementSourceRunId = input.existingRunId;
            replacement = {
              sourceRunId: input.existingRunId,
              requestId: expectedRequestId,
            };
            execution = await this.#executeScoped({
              args: [
                "resend", input.existingRunId,
                "--client-request-id", expectedRequestId,
                ...scopeArgs,
                "--jsonl",
              ],
              cwd: input.repositoryRoot,
              environment,
              stdin: "",
              timeoutMs,
              signal: activeController.signal,
              onRecord,
            });
            result = terminal(execution.records);
            if (execution.exitCode !== result.exitCode) {
              throw new Error("Aerie process exit code differs from its terminal envelope");
            }
          }
        }
      } finally {
        for (const runId of trackedRunIds) {
          if (this.#activeRuns.get(runId) === activeController) {
            this.#activeRuns.delete(runId);
          }
        }
      }
      if (result.command === "error") {
        // The coordinator persists error.message as the durable failure detail,
        // so keep the CLI's own envelope text after pattern-based redaction
        // (labels, bearer values and ws URLs) instead of discarding it.
        const detail = redactSensitiveText(result.errorText, []).trim().slice(0, 500);
        throw new Error(detail === ""
          ? "Aerie scoped execution failed"
          : `Aerie scoped execution failed: ${detail}`);
      }
      if (!activationApprovalRequired) assertScope(result.mcpScope);
      if (result.sessionId !== sessionId) throw new Error("Aerie terminal result belongs to an unexpected session");
      if (
        input.existingRunId &&
        result.command !== "resend" &&
        result.runId !== input.existingRunId
      ) {
        throw new Error("Aerie resumed an unexpected Run");
      }
      if (result.command === "resend" && result.replacesRunId !== input.existingRunId) {
        throw new Error("Aerie replacement Run does not link the expected predecessor");
      }
      if (result.command !== "resend" && result.replacesRunId !== undefined) {
        throw new Error("Aerie returned unexpected replacement lineage for a normal Run");
      }
      if ((!input.existingRunId || result.command === "resend") && acceptedRunId === "") {
        throw new Error("Aerie returned a Run without a durable acceptance event");
      }
      if (acceptedRunId !== "" && result.runId !== acceptedRunId) {
        throw new Error("Aerie terminal result does not match the accepted Run");
      }
      if (result.state === "temporary" || result.state === "unavailable") {
        throw new AerieRetryableError(result.state);
      }
      const codingResult = result.codingResult;
      if (codingResult === undefined) {
        throw new Error("Aerie terminal result has no versioned coding result");
      }
      const receipt = worktreeReceipt(result.data);
      if (receipt !== null) {
        if (managedWorktreeId !== "" && managedWorktreeId !== receipt.repositoryId) {
          throw new Error("Aerie worktree receipt differs from the durable task worktree");
        }
        managedWorktreeId = receipt.repositoryId;
      }
      const childRuns = managedWorktreeId === ""
        ? []
        : [{
            runtimeRunId: managedWorktreeId,
            status: result.state,
            role: "aerie_managed_worktree",
            readOnly: false,
            receipt: {
              executor: "aerie",
              ...(receipt?.branch ? { branch: receipt.branch } : {}),
              ...(receipt?.sourceBranch ? { sourceBranch: receipt.sourceBranch } : {}),
            },
            summary: result.resultText,
          }];

      return {
        correlationId: input.correlationId,
        runtimeSessionId: sessionId,
        runtimeRunId: result.runId,
        runtimeTaskId: result.taskId || result.runId,
        resumeId: result.resumeId || result.runId,
        status: result.state,
        resultText: codingResult.status === "completed"
          ? codingResult.details
          : codingResult.status === "waiting_user"
          ? codingResult.waitingQuestion ?? ""
          : "",
        errorText: codingResult.status === "failed"
          ? codingResult.error?.message ?? ""
          : codingResult.status === "cancelled"
          ? codingResult.error?.message ?? ""
          : codingResult.status === "waiting_user"
          ? result.errorText
          : "",
        childRuns,
        codingResult,
        terminalDigest: canonicalDigest({
          command: result.command,
          runId: result.runId,
          exitCode: result.exitCode,
          data: result.data,
          codingResult,
        }),
        ...(replacement === undefined ? {} : { replacement }),
      };
    });
  }

  async mergeCodingChild(input: {
    installationId: string;
    runtimeTaskId: string;
    childRunId: string;
  }): Promise<Record<string, unknown>> {
    if (input.childRunId.trim() === "" || input.runtimeTaskId.trim() === "") {
      throw new Error("Aerie integration requires durable task and worktree identities");
    }
    return await this.#lease.run(this.#dataIdentity, async () => {
      const execution = await this.#process.execute({
        args: [
          "worktree", "merge", input.childRunId,
          "--remove", "--delete-branch", "--json",
        ],
        cwd: this.#dataDir,
        environment: { VIBE_CODING_RUNTIME_DATA_DIR: this.#dataDir },
        stdin: "",
        timeoutMs: this.#timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });
      const receipt = execution.records.find((record) => record.kind === "worktree_merged");
      if (
        execution.exitCode !== 0 ||
        receipt?.kind !== "worktree_merged" ||
        receipt.merged !== true ||
        !/^[0-9a-f]{7,64}$/iu.test(receipt.mergedHead)
      ) {
        throw new Error("Aerie worktree did not produce a verified merge receipt");
      }
      return {
        status: "merged",
        commit: receipt.mergedHead,
        removed: receipt.removed,
        branchDeleted: receipt.branchDeleted,
      };
    });
  }

  async cancelCodingTask(input: { runtimeRunId: string; operationId: string }): Promise<void> {
    if (input.runtimeRunId.trim() === "" || input.operationId.trim() === "") {
      throw new Error("Aerie cancellation requires durable Run and operation identities");
    }
    this.#activeRuns.get(input.runtimeRunId)?.abort();
    await this.#lease.run(this.#dataIdentity, async () => {
      const result = await this.#process.execute({
        args: ["cancel", input.runtimeRunId, "--json"],
        cwd: this.#dataDir,
        environment: { VIBE_CODING_RUNTIME_DATA_DIR: this.#dataDir },
        stdin: "",
        timeoutMs: this.#timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });
      const outcome = terminal(result.records);
      if (outcome.command !== "cancel" || outcome.runId !== input.runtimeRunId) {
        throw new Error("Aerie cancellation did not confirm the requested Run");
      }
      if (result.exitCode !== outcome.exitCode || outcome.exitCode !== 130 || outcome.state !== "cancelled") {
        throw new Error("Aerie cancellation did not reach the durable cancelled state");
      }
    });
  }

  #scopeAdapter(
    repositoryId: string,
    cwd: string,
    environment: Record<string, string>,
    timeoutMs: number,
  ): RunKnowledgeScopeAdapter {
    const control = async (args: string[], stdin: string): Promise<AerieCliRecord> => {
      try {
        const result = await this.#process.execute({ args: ["config", "mcp", ...args, "--repository", repositoryId, "--json"], cwd, environment, stdin, timeoutMs });
        if (result.exitCode !== 0 || result.records.length !== 1) throw new Error();
        return result.records[0]!;
      } catch {
        // Neither stderr nor upstream exceptions/config may escape this boundary.
        throw new Error("Aerie MCP control operation failed");
      }
    };
    return {
      upsert: async (id, config) => {
        try {
          const record = await control(["upsert", "--id", id, "--config-stdin"], JSON.stringify(config));
          if (record.kind !== "mcp_upsert" || record.id !== id || record.status !== "upserted") throw new Error();
        } catch { throw new Error("Aerie MCP control operation failed"); }
      },
      inventory: async (ids) => {
        const record = await control(["inventory", "--run-scoped-ids-json", JSON.stringify(ids)], "");
        if (record.kind !== "mcp_inventory" || record.inventory.servers.some(row => row.run_scoped && !ids.includes(row.id))) {
          throw new Error("Aerie MCP control operation failed");
        }
        return record.inventory;
      },
    };
  }

  async #executeScoped(command: AerieProcessInput): Promise<AerieProcessResult> {
    let callbackError: unknown;
    try {
      return await this.#process.execute({
        ...command,
        ...(command.onRecord === undefined ? {} : { onRecord: async (record: AerieCliRecord) => {
          try { await command.onRecord!(record); } catch (error) { callbackError = error; throw error; }
        } }),
      });
    } catch (error) {
      // Scope/acceptance assertions keep their precise callback error.
      if (callbackError !== undefined) throw callbackError;
      // Process-lifecycle failures carry fixed, credential-free diagnostics and
      // a durable code (timeout/abort/overflow) that the coordinator persists
      // verbatim; they must stay distinguishable from scope violations.
      if (error instanceof AerieProcessError) throw error;
      // Arbitrary transport errors are still replaced: their text can bear
      // private diagnostics, and error.message becomes the durable detail.
      throw new Error("Aerie scoped execution failed");
    }
  }
}
