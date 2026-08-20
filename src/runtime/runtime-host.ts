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

  async run(input: GenericRunInput): Promise<RuntimeRunResult> {
    if (this.#closed) throw new Error("VoxLoom RuntimeHost is closed");
    const session = await this.#ensureSession(input);
    const clientRequestId = `voxloom:${input.correlationId}`;
    const runtimeRunId = await this.#lookupOrSubmit(
      session.runtimeSessionId,
      clientRequestId,
      input,
    );

    for await (const _event of this.#handle.followRunEvents(runtimeRunId, 0)) {
      // Runtime owns streamed intent and coverage traffic. The stable result
      // is read only after the durable run reaches a terminal state.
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
