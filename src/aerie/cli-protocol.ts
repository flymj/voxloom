import { z } from "zod";

import {
  parseAerieCodingResult,
  type AerieCodingResultV1,
} from "./coding-result-contract.ts";

const CLI_OUTPUT_SCHEMA = "aerie.cli.output.v1";
const CLI_EVENT_SCHEMA = "aerie.cli.event.v1";
const MAX_LINE_BYTES = 64 * 1024;
const MAX_INVENTORY_LINE_BYTES = 256 * 1024;

const serverIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
// Repository identities re-enter argv as `--repository <id>` on the credential-
// bearing `aerie config mcp` control lane, so they must satisfy the same
// grammar the Runtime store enforces (agent-core mcp-integrations ID_RE):
// a leading dash would be parsed as a CLI flag, not as a value.
const repositoryIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const mcpScopeSchema = z.object({
  schema_version: z.literal("flyclaw.runtime.mcp-scope.v1"),
  server_ids: z.array(serverIdSchema).max(64).refine(ids => new Set(ids).size === ids.length),
}).strict();
const mcpInventorySchema = z.object({
  schema_version: z.literal("flyclaw.runtime.mcp-inventory.v1"),
  servers: z.array(z.object({
    id: serverIdSchema,
    enabled: z.boolean(),
    run_scoped: z.boolean(),
    status: z.enum(["connected", "disabled", "failed", "unknown"]),
    available: z.boolean(),
  }).strict().refine(row => !row.available || (row.enabled && row.status === "connected"))).max(1000),
  complete: z.literal(true),
  total: z.number().int().min(0).max(1000),
}).strict().refine(value => value.total === value.servers.length && new Set(value.servers.map(row => row.id)).size === value.total);
const mcpUpsertSchema = z.object({ id: serverIdSchema, status: z.literal("upserted") }).strict();
export type AerieMcpScope = z.infer<typeof mcpScopeSchema>;

const recordSchema = z.record(z.unknown());
const eventEnvelopeSchema = z.object({
  schema_version: z.literal(CLI_EVENT_SCHEMA),
  type: z.string().min(1),
  data: recordSchema,
}).strict();
const outputEnvelopeSchema = z.object({
  schema_version: z.literal(CLI_OUTPUT_SCHEMA),
  ok: z.boolean(),
  type: z.string().min(1),
  data: recordSchema,
}).strict();

const sessionCreatedDataSchema = z.object({
  source_repository_id: z.string().min(1),
  session: z.object({
    session_id: z.string().min(1),
    repository_id: repositoryIdSchema,
    approval_mode: z.enum(["request_approval", "full_access", "delegated_approval"]).optional(),
  }).passthrough(),
}).passthrough();

const sessionListDataSchema = z.object({
  sessions: z.array(z.object({
    session_id: z.string().min(1),
    repository_id: repositoryIdSchema,
  }).passthrough()),
}).passthrough();

const acceptedDataSchema = z.object({
  run_id: z.string().min(1),
  session_id: z.string().min(1),
  task_id: z.string().min(1),
  client_request_id: z.string().min(1),
  replaces_run_id: z.string().optional(),
  mcp_scope: mcpScopeSchema.optional(),
  coding_result: z.unknown(),
}).strict();

const runResultDataSchema = z.object({
  run_id: z.string().min(1),
  session_id: z.string().min(1),
  task_id: z.string().min(1),
  status: z.string().min(1),
  result_message: z.string().optional().default(""),
  result_error: z.string().optional().default(""),
  exit_code: z.number().int(),
  resume_id: z.string().optional(),
  replaces_run_id: z.string().optional(),
  mcp_scope: mcpScopeSchema.optional(),
}).passthrough();

const resendResultDataSchema = runResultDataSchema.extend({
  replaces_run_id: z.string().min(1),
});

const resumeResultDataSchema = z.object({
  session_id: z.string().min(1),
  run: z.object({
    run_id: z.string().min(1),
    task_id: z.string().optional(),
    status: z.string().min(1),
    result_message: z.string().optional().default(""),
    result_error: z.string().optional().default(""),
    mcp_scope: mcpScopeSchema.optional(),
  }).passthrough().nullable().optional(),
  exit_code: z.number().int(),
  resume_id: z.string().optional(),
  resumed: z.boolean().optional(),
  coding_result: z.unknown().optional(),
}).passthrough();

const cancelResultDataSchema = z.object({
  run_id: z.string().min(1),
  session_id: z.string().min(1),
  status: z.string().min(1),
  exit_code: z.number().int(),
}).passthrough();

const worktreeMergeResultDataSchema = z.object({
  merge: z.object({
    merged: z.boolean(),
    merged_head: z.string(),
    removed: z.boolean(),
    branch_deleted: z.boolean(),
  }).strict(),
}).strict();

const errorDataSchema = z.object({
  code: z.string().min(1),
  message: z.string(),
  exit_code: z.number().int(),
}).passthrough();

export type AerieExecutionState =
  | "completed"
  | "waiting"
  | "partial"
  | "failed"
  | "cancelled"
  | "temporary"
  | "unavailable";

export type AerieCliRecord =
  | {
      kind: "session_created";
      sourceRepositoryId: string;
      repositoryId: string;
      sessionId: string;
      approvalMode: "request_approval" | "full_access" | "delegated_approval" | "";
      data: Record<string, unknown>;
    }
  | {
      kind: "accepted";
      runId: string;
      sessionId: string;
      taskId: string;
      clientRequestId: string;
      replacesRunId?: string;
      mcpScope?: AerieMcpScope;
    }
  | { kind: "mcp_inventory"; inventory: z.infer<typeof mcpInventorySchema> }
  | { kind: "mcp_upsert"; id: string; status: "upserted" }
  | {
      kind: "session_list";
      sessions: Array<{ sessionId: string; repositoryId: string }>;
    }
  | {
      kind: "event";
      type: "run.submitted" | "run.event";
      data: Record<string, unknown>;
    }
  | {
      kind: "worktree_merged";
      merged: boolean;
      mergedHead: string;
      removed: boolean;
      branchDeleted: boolean;
    }
  | AerieRunTerminal;

export interface AerieRunTerminal {
  kind: "terminal";
  command: "run" | "resume" | "resend" | "cancel" | "error";
  state: AerieExecutionState;
  runId: string;
  sessionId: string;
  taskId: string;
  resumeId: string;
  resultText: string;
  errorText: string;
  exitCode: number;
  data: Record<string, unknown>;
  replacesRunId?: string;
  mcpScope?: AerieMcpScope;
  codingResult?: AerieCodingResultV1;
}

function protocolError(message: string, cause?: unknown): Error {
  return new Error(`Aerie CLI protocol error: ${message}`, cause === undefined ? undefined : { cause });
}

function executionState(status: string, exitCode: number): AerieExecutionState {
  const normalized = status.trim().toLowerCase();
  if (exitCode === 69) return "unavailable";
  if (exitCode === 75) return "temporary";
  if (exitCode === 130 || normalized === "cancelled" || normalized === "canceled") return "cancelled";
  if (exitCode === 4 || normalized === "partial") return "partial";
  if (
    exitCode === 3 ||
    exitCode === 77 ||
    /^(preparing|resolving_intent|queued|running|cancelling|waiting|waiting_)/.test(normalized)
  ) return "waiting";
  if (exitCode === 0 && normalized === "completed") return "completed";
  return "failed";
}

function requireEnvelopeOk(ok: boolean, exitCode: number): void {
  if (ok !== (exitCode === 0)) {
    throw protocolError("terminal ok flag contradicts its exit code");
  }
}

function terminalCodingResult(
  value: unknown,
  runId: string,
  exitCode: number,
): AerieCodingResultV1 {
  let result: AerieCodingResultV1;
  try {
    result = parseAerieCodingResult(value, { expectedRunId: runId });
  } catch (error) {
    throw protocolError(
      `coding result is invalid${error instanceof Error ? `: ${error.message}` : ""}`,
      error,
    );
  }
  const expectedExitCode = {
    completed: 0,
    waiting_user: 3,
    failed: 5,
    cancelled: 130,
  }[result.status];
  if (exitCode !== expectedExitCode) {
    throw protocolError("coding result status contradicts its exit code");
  }
  return result;
}

function codingExecutionState(result: AerieCodingResultV1): AerieExecutionState {
  if (result.status === "waiting_user") return "waiting";
  return result.status;
}

function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    throw protocolError("line is not valid JSON");
  }
}

export function parseAerieJsonLine(line: string): AerieCliRecord {
  try {
    return parseLine(line);
  } catch (error) {
    // Validation diagnostics can echo private fields. Never retain their cause.
    if (error instanceof z.ZodError) throw protocolError("invalid envelope data");
    throw error;
  }
}

function parseLine(line: string): AerieCliRecord {
  const bytes = Buffer.byteLength(line, "utf8");
  if (bytes > MAX_INVENTORY_LINE_BYTES) throw protocolError("line exceeds the 256KiB limit");
  const parsed = parseJson(line);
  const isInventory = parsed && typeof parsed === "object" &&
    (parsed as Record<string, unknown>).schema_version === CLI_OUTPUT_SCHEMA &&
    (parsed as Record<string, unknown>).type === "config.mcp.inventory";
  if (bytes > MAX_LINE_BYTES && !isInventory) throw protocolError("line exceeds the 64KiB limit");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw protocolError("envelope must be an object");
  }
  const schema = String((parsed as Record<string, unknown>).schema_version ?? "");
  if (schema === CLI_EVENT_SCHEMA) {
    const envelope = eventEnvelopeSchema.parse(parsed);
    if (envelope.type === "run.accepted") {
      const data = acceptedDataSchema.parse(envelope.data);
      return {
        kind: "accepted",
        runId: data.run_id,
        sessionId: data.session_id,
        taskId: data.task_id,
        clientRequestId: data.client_request_id,
        ...(data.replaces_run_id === undefined ? {} : { replacesRunId: data.replaces_run_id }),
        ...(data.mcp_scope === undefined ? {} : { mcpScope: data.mcp_scope }),
      };
    }
    if (envelope.type === "run.submitted" || envelope.type === "run.event") {
      return { kind: "event", type: envelope.type, data: envelope.data };
    }
    throw protocolError("unsupported event type");
  }
  if (schema !== CLI_OUTPUT_SCHEMA) throw protocolError("unsupported schema");
  const envelope = outputEnvelopeSchema.parse(parsed);
  if (envelope.type === "config.mcp.inventory") {
    if (!envelope.ok) throw protocolError("MCP control operation failed");
    return { kind: "mcp_inventory", inventory: mcpInventorySchema.parse(envelope.data) };
  }
  if (envelope.type === "config.mcp.upsert") {
    if (!envelope.ok) throw protocolError("MCP control operation failed");
    return { kind: "mcp_upsert", ...mcpUpsertSchema.parse(envelope.data) };
  }
  if (envelope.type === "session.created") {
    if (!envelope.ok) throw protocolError("session.created ok flag must be true");
    const data = sessionCreatedDataSchema.parse(envelope.data);
    return {
      kind: "session_created",
      sourceRepositoryId: data.source_repository_id,
      repositoryId: data.session.repository_id,
      sessionId: data.session.session_id,
      approvalMode: data.session.approval_mode ?? "",
      data: envelope.data,
    };
  }
  if (envelope.type === "resend.result") {
    const data = resendResultDataSchema.parse(envelope.data);
    requireEnvelopeOk(envelope.ok, data.exit_code);
    const codingResult = terminalCodingResult(data.coding_result, data.run_id, data.exit_code);
    return {
      kind: "terminal",
      command: "resend",
      state: codingExecutionState(codingResult),
      runId: data.run_id,
      sessionId: data.session_id,
      taskId: data.task_id,
      resumeId: data.resume_id ?? data.run_id,
      resultText: data.result_message,
      errorText: data.result_error,
      exitCode: data.exit_code,
      data: envelope.data,
      codingResult,
      ...(data.replaces_run_id === undefined ? {} : { replacesRunId: data.replaces_run_id }),
      ...(data.mcp_scope === undefined ? {} : { mcpScope: data.mcp_scope }),
    };
  }
  if (envelope.type === "session.list") {
    if (!envelope.ok) throw protocolError("session.list ok flag must be true");
    const data = sessionListDataSchema.parse(envelope.data);
    return {
      kind: "session_list",
      sessions: data.sessions.map((session) => ({
        sessionId: session.session_id,
        repositoryId: session.repository_id,
      })),
    };
  }
  if (envelope.type === "run.result") {
    const data = runResultDataSchema.parse(envelope.data);
    requireEnvelopeOk(envelope.ok, data.exit_code);
    const codingResult = terminalCodingResult(data.coding_result, data.run_id, data.exit_code);
    return {
      kind: "terminal",
      command: "run",
      state: codingExecutionState(codingResult),
      runId: data.run_id,
      sessionId: data.session_id,
      taskId: data.task_id,
      resumeId: data.resume_id ?? data.run_id,
      resultText: data.result_message,
      errorText: data.result_error,
      exitCode: data.exit_code,
      data: envelope.data,
      codingResult,
      ...(data.replaces_run_id === undefined ? {} : { replacesRunId: data.replaces_run_id }),
      ...(data.mcp_scope === undefined ? {} : { mcpScope: data.mcp_scope }),
    };
  }
  if (envelope.type === "resume.result") {
    const data = resumeResultDataSchema.parse(envelope.data);
    requireEnvelopeOk(envelope.ok, data.exit_code);
    const run = data.run ?? null;
    const status = run?.status ?? (data.exit_code === 0 ? "completed" : "failed");
    let codingResult: AerieCodingResultV1 | undefined;
    if (data.coding_result !== undefined) {
      if (run !== null) {
        codingResult = terminalCodingResult(
          data.coding_result,
          run.run_id,
          data.exit_code,
        );
      } else {
        let resultIdentity: AerieCodingResultV1;
        try {
          resultIdentity = parseAerieCodingResult(data.coding_result);
        } catch (error) {
          throw protocolError(
            `coding result is invalid${error instanceof Error ? `: ${error.message}` : ""}`,
            error,
          );
        }
        codingResult = terminalCodingResult(
          data.coding_result,
          resultIdentity.runId,
          data.exit_code,
        );
      }
    }
    const runId = run?.run_id ?? codingResult?.runId ?? data.resume_id ?? "";
    return {
      kind: "terminal",
      command: "resume",
      state: codingResult === undefined
        ? executionState(status, data.exit_code)
        : codingExecutionState(codingResult),
      runId,
      sessionId: data.session_id,
      taskId: run?.task_id ?? "",
      resumeId: data.resume_id ?? runId,
      resultText: run?.result_message ?? "",
      errorText: run?.result_error ?? "",
      exitCode: data.exit_code,
      data: envelope.data,
      ...(codingResult === undefined ? {} : { codingResult }),
      ...(run?.mcp_scope === undefined ? {} : { mcpScope: run.mcp_scope }),
    };
  }
  if (envelope.type === "cancel.result") {
    const data = cancelResultDataSchema.parse(envelope.data);
    requireEnvelopeOk(envelope.ok, data.exit_code);
    return {
      kind: "terminal",
      command: "cancel",
      state: executionState(data.status, data.exit_code),
      runId: data.run_id,
      sessionId: data.session_id,
      taskId: "",
      resumeId: data.run_id,
      resultText: "",
      errorText: "",
      exitCode: data.exit_code,
      data: envelope.data,
    };
  }
  if (envelope.type === "worktree.merge") {
    if (!envelope.ok) throw protocolError("worktree.merge ok flag must be true");
    const data = worktreeMergeResultDataSchema.parse(envelope.data);
    return {
      kind: "worktree_merged",
      merged: data.merge.merged,
      mergedHead: data.merge.merged_head,
      removed: data.merge.removed,
      branchDeleted: data.merge.branch_deleted,
    };
  }
  if (envelope.type === "error") {
    const data = errorDataSchema.parse(envelope.data);
    requireEnvelopeOk(envelope.ok, data.exit_code);
    return {
      kind: "terminal",
      command: "error",
      state: executionState("failed", data.exit_code),
      runId: "",
      sessionId: "",
      taskId: "",
      resumeId: "",
      resultText: "",
      errorText: data.message,
      exitCode: data.exit_code,
      data: envelope.data,
    };
  }
  throw protocolError("unsupported output type");
}

export function parseAerieTranscript(stdout: string): AerieCliRecord[] {
  const lines = stdout.split(/\r?\n/).filter((line) => line !== "");
  const parser = new AerieTranscriptParser();
  for (const line of lines) parser.push(line);
  return parser.finish();
}

export class AerieTranscriptParser {
  readonly #records: AerieCliRecord[] = [];
  #terminalSeen = false;
  #accepted: Extract<AerieCliRecord, { kind: "accepted" }> | null = null;

  push(line: string): AerieCliRecord {
    if (this.#terminalSeen) throw protocolError("output appeared after terminal envelope");
    const record = parseAerieJsonLine(line);
    if (record.kind === "accepted") {
      if (this.#accepted !== null) throw protocolError("duplicate durable acceptance event");
      this.#accepted = record;
    }
    if (
      record.kind === "terminal" &&
      (record.command === "run" || record.command === "resend") &&
      this.#accepted !== null
    ) {
      if (
        record.runId !== this.#accepted.runId ||
        record.sessionId !== this.#accepted.sessionId ||
        record.taskId !== this.#accepted.taskId
      ) {
        throw protocolError("terminal Run identity differs from durable acceptance");
      }
      if (
        record.command === "resend" &&
        record.replacesRunId !== this.#accepted.replacesRunId
      ) {
        throw protocolError("terminal replacement predecessor differs from durable acceptance");
      }
    }
    this.#records.push(record);
    if (
      record.kind === "session_created" ||
      record.kind === "session_list" ||
      record.kind === "mcp_inventory" ||
      record.kind === "mcp_upsert" ||
      record.kind === "terminal" ||
      record.kind === "worktree_merged"
    ) {
      this.#terminalSeen = true;
    }
    return record;
  }

  finish(): AerieCliRecord[] {
    if (!this.#terminalSeen) throw protocolError("stdout contains no terminal envelope");
    return [...this.#records];
  }
}
