import { mkdirSync } from "node:fs";
import { join } from "node:path";

import {
  contracts,
  inProcess,
  intentResolution,
  llmGateway,
  sessionManager,
} from "@aerie/agent-core";

import type { VoxLoomPaths } from "../config/paths.ts";
import type { RuntimeSessionRecord } from "../storage/registry.ts";
import { materializeRuntimePack } from "./pack.ts";

const PACK_ROOTS_ENV = "FLYCLAW_AGENT_PACK_ROOTS";

let activeHost = false;

export interface GenericRunInput {
  correlationId: string;
  sessionScopeId: string;
  workspaceId: string;
  instructionRevision: number;
  instructions: string[];
  modelId: string;
  message: string;
}

export interface RuntimeRunResult {
  correlationId: string;
  runtimeSessionId: string;
  runtimeRunId: string;
  status: "completed" | "failed";
  resultText: string;
  errorText: string;
}

interface RuntimeOutputEventBase {
  sequence: number;
  outputId: string;
  occurredAt: number;
}

export type RuntimeOutputEvent =
  | (RuntimeOutputEventBase & { kind: "started" })
  | (RuntimeOutputEventBase & { kind: "delta"; delta: string })
  | (RuntimeOutputEventBase & {
      kind: "discarded";
      reasonCode: string;
    })
  | (RuntimeOutputEventBase & { kind: "accepted" });

export interface RuntimeRunOptions {
  afterSequence?: number;
  onOutput?: (event: RuntimeOutputEvent) => Promise<void>;
}

export interface RuntimeSessionStore {
  getRuntimeSession(
    sessionScopeId: string,
    instructionRevision: number,
  ): RuntimeSessionRecord | null;
  recordRuntimeSession(record: RuntimeSessionRecord): RuntimeSessionRecord;
}

export interface RuntimeHostOptions {
  paths: VoxLoomPaths;
  sessionStore: RuntimeSessionStore;
  modelGateway?: llmGateway.ModelGateway;
}

interface RpcResponse {
  status: number;
  payload: Record<string, unknown>;
}

export interface RuntimeIdentity {
  version: string;
  buildId: string;
  dataIdentity: string;
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Runtime returned an invalid ${label}`);
  }
  return value as Record<string, unknown>;
}

function requiredText(value: unknown, label: string): string {
  const result = String(value ?? "").trim();
  if (result === "") throw new Error(`Runtime response is missing ${label}`);
  return result;
}

function requiredInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`Runtime returned an invalid ${label}`);
  }
  return value;
}

function requiredNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Runtime returned an invalid ${label}`);
  }
  return value;
}

function projectOutputEvent(event: Record<string, unknown>): RuntimeOutputEvent | null {
  const type = String(event.type ?? "");
  if (!type.startsWith("run.output.")) return null;
  const sequence = requiredInteger(event.sequence, "output sequence");
  const occurredAt = requiredNumber(event.occurred_at, "output occurred_at");
  const data = record(event.data, "output data");
  const outputId = requiredText(data.output_id, "output_id");
  const base = { sequence, outputId, occurredAt };
  switch (type) {
    case "run.output.started":
      return { ...base, kind: "started" };
    case "run.output.delta": {
      if (typeof data.delta !== "string" || data.delta === "") {
        throw new Error("Runtime returned an invalid output delta");
      }
      return { ...base, kind: "delta", delta: data.delta };
    }
    case "run.output.discarded":
      return {
        ...base,
        kind: "discarded",
        reasonCode: requiredText(data.reason_code, "output reason_code"),
      };
    case "run.output.accepted":
      return { ...base, kind: "accepted" };
    default:
      throw new Error(`Runtime returned an unsupported public output event: ${type}`);
  }
}

function safeSegment(value: string, label: string): string {
  const normalized = value.trim();
  if (
    normalized === "" ||
    normalized === "." ||
    normalized === ".." ||
    normalized.includes("/") ||
    normalized.includes("\\")
  ) {
    throw new Error(`${label} is not a safe path segment`);
  }
  return normalized;
}

function rpcError(response: RpcResponse, method: string): Error {
  const error = record(response.payload.error ?? {}, `${method} error`);
  const code = String(error.code ?? "runtime_error");
  const message = String(error.message ?? `${method} failed`);
  return new Error(`${method} failed (${code}): ${message}`);
}

export class RuntimeHost {
  readonly #handle: inProcess.InProcessRuntimeHandle;
  readonly #paths: VoxLoomPaths;
  readonly #sessionStore: RuntimeSessionStore;
  readonly #previousPackRoots: string | undefined;
  #closed = false;

  private constructor(
    handle: inProcess.InProcessRuntimeHandle,
    options: RuntimeHostOptions,
    previousPackRoots: string | undefined,
  ) {
    this.#handle = handle;
    this.#paths = options.paths;
    this.#sessionStore = options.sessionStore;
    this.#previousPackRoots = previousPackRoots;
  }

  static async start(options: RuntimeHostOptions): Promise<RuntimeHost> {
    if (activeHost) throw new Error("VoxLoom already has an active in-process Runtime");

    materializeRuntimePack(options.paths.runtimePackDir);
    mkdirSync(options.paths.runtimeDataDir, { recursive: true });
    mkdirSync(options.paths.workspacesDir, { recursive: true });

    const previousPackRoots = process.env[PACK_ROOTS_ENV];
    process.env[PACK_ROOTS_ENV] = options.paths.runtimePackDir;
    activeHost = true;
    try {
      const runtimeOptions: inProcess.InProcessRuntimeOptions = {
        dataDir: options.paths.runtimeDataDir,
      };
      if (options.modelGateway !== undefined) {
        runtimeOptions.modelGateway = options.modelGateway;
      }
      const handle = inProcess.startInProcessRuntime(runtimeOptions);
      return new RuntimeHost(handle, options, previousPackRoots);
    } catch (error) {
      activeHost = false;
      if (previousPackRoots === undefined) delete process.env[PACK_ROOTS_ENV];
      else process.env[PACK_ROOTS_ENV] = previousPackRoots;
      throw error;
    }
  }

  identity(): RuntimeIdentity {
    return {
      version: this.#handle.context.runtimeVersion,
      buildId: this.#handle.context.runtimeBuildId,
      dataIdentity: this.#handle.context.dataIdentity,
    };
  }

  async run(
    input: GenericRunInput,
    options: RuntimeRunOptions = {},
  ): Promise<RuntimeRunResult> {
    if (this.#closed) throw new Error("VoxLoom RuntimeHost is closed");
    const session = await this.#ensureSession(input);
    const clientRequestId = `voxloom:${input.correlationId}`;
    const runtimeRunId = await this.#lookupOrSubmit(
      session.runtimeSessionId,
      clientRequestId,
      input,
    );

    const afterSequence = options.afterSequence ?? 0;
    if (!Number.isInteger(afterSequence) || afterSequence < 0) {
      throw new Error("afterSequence must be a non-negative integer");
    }
    let lastSequence = afterSequence;
    for await (const event of this.#handle.followRunEvents(runtimeRunId, afterSequence)) {
      const envelope = record(event, "run event");
      const sequence = requiredInteger(envelope.sequence, "run event sequence");
      if (sequence <= lastSequence) {
        throw new Error("Runtime returned a non-monotonic run event sequence");
      }
      lastSequence = sequence;
      const output = projectOutputEvent(envelope);
      if (output !== null && options.onOutput !== undefined) {
        await options.onOutput(output);
      }
    }

    const result = await this.#dispatchResult("runtime.coding.get_run", {
      run_id: runtimeRunId,
    });
    const task = record(result.task, "get_run task");
    const runtimeStatus = String(task.status ?? "failed");
    const resultText = String(task.message ?? "");
    const errorText = String(task.error ?? "");
    return {
      correlationId: input.correlationId,
      runtimeSessionId: session.runtimeSessionId,
      runtimeRunId,
      status: runtimeStatus === "completed" ? "completed" : "failed",
      resultText,
      errorText,
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      await this.#handle.close();
    } finally {
      activeHost = false;
      if (this.#previousPackRoots === undefined) delete process.env[PACK_ROOTS_ENV];
      else process.env[PACK_ROOTS_ENV] = this.#previousPackRoots;
    }
  }

  async #ensureSession(input: GenericRunInput): Promise<RuntimeSessionRecord> {
    const existing = this.#sessionStore.getRuntimeSession(
      input.sessionScopeId,
      input.instructionRevision,
    );
    if (existing !== null) return existing;

    const workspaceId = safeSegment(input.workspaceId, "workspaceId");
    const runtimeRoot = join(this.#paths.workspacesDir, workspaceId, "runtime-root");
    mkdirSync(runtimeRoot, { recursive: true });
    const registered = await this.#dispatchResult(
      "runtime.coding.register_repository",
      { path: runtimeRoot },
    );
    const repository = record(registered.repository, "registered repository");
    const repositoryId = requiredText(repository.repository_id, "repository_id");
    const created = await this.#dispatchResult("runtime.coding.create_session", {
      repository_id: repositoryId,
      contract_version: sessionManager.AGENT_RUN_CODING_CONTRACT_VERSION,
      requested_capabilities: ["read"],
    });
    const runtimeSession = record(created.session, "created session");
    return this.#sessionStore.recordRuntimeSession({
      sessionScopeId: input.sessionScopeId,
      instructionRevision: input.instructionRevision,
      repositoryId,
      runtimeSessionId: requiredText(runtimeSession.session_id, "session_id"),
      createdAt: Date.now(),
    });
  }

  async #lookupOrSubmit(
    runtimeSessionId: string,
    clientRequestId: string,
    input: GenericRunInput,
  ): Promise<string> {
    const lookup = await this.#dispatch("runtime.coding.lookup_submission", {
      session_id: runtimeSessionId,
      client_request_id: clientRequestId,
    });
    if (lookup.status === 200) {
      const result = record(lookup.payload.result, "lookup_submission result");
      return this.#runIdFromResult(result);
    }
    const error = record(lookup.payload.error ?? {}, "lookup_submission error");
    if (String(error.code ?? "") !== "not_found") throw rpcError(lookup, "runtime.coding.lookup_submission");

    const submitted = await this.#dispatchResult("runtime.coding.submit_run", {
      session_id: runtimeSessionId,
      contract_version: sessionManager.AGENT_RUN_CODING_CONTRACT_VERSION,
      message: input.message,
      model_id: input.modelId,
      client_request_id: clientRequestId,
      host_id: "voxloom",
      requested_mode: "auto",
      intent_mode: "auto",
      instructions: input.instructions,
      negotiated_protocol_capabilities: [
        ...contracts.RUNTIME_INTENT_CAPABILITIES,
        ...intentResolution.RUNTIME_GOAL_CONTRACT_CAPABILITIES,
      ],
    });
    return this.#runIdFromResult(submitted);
  }

  #runIdFromResult(result: Record<string, unknown>): string {
    const receipt = record(result.receipt, "submission receipt");
    return requiredText(receipt.run_id, "run_id");
  }

  async #dispatch(
    method: string,
    params: Record<string, unknown>,
  ): Promise<RpcResponse> {
    return await this.#handle.dispatch(method, params);
  }

  async #dispatchResult(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const response = await this.#dispatch(method, params);
    if (response.status !== 200) throw rpcError(response, method);
    return record(response.payload.result, `${method} result`);
  }
}
