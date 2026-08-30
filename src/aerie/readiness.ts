import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import type { VoxLoomPaths } from "../config/paths.ts";
import { PublicPathPolicy } from "../presentation/public-path-policy.ts";
import type { Registry } from "../storage/registry.ts";
import { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import { resolveWorkspacePaths } from "../workspaces/workspace-store.ts";
import { AerieExecutionLease } from "./execution-lease.ts";
import { AERIE_CODING_RESULT_V1_DIGEST } from "./coding-result-contract.ts";

const PROBE_LIMIT_BYTES = 64 * 1024;
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_TERMINATION_GRACE_MS = 250;

export interface AerieReadinessReport {
  kind: "aerie" | "runtime";
  status: "ready" | "unused" | "failed";
  identity: string;
  version: string;
  runtimeContract: string;
  runtimeBuildId: string;
  agentPackDigest: string;
  codingResultContractDigest: string;
  transport: "in-process" | "";
  modelStatus: "ready" | "failed" | "unused" | "not_applicable";
  dataIdentity: string;
  leasePolicy: "single_process_per_data_identity" | "not_applicable";
  resumableTaskCount: number;
  pathFirewall: "passed" | "failed";
  issues: string[];
}

export function resolveAerieExecutable(paths: VoxLoomPaths): string | null {
  const candidate = isAbsolute(paths.aerieBinary)
    ? paths.aerieBinary
    : Bun.which(paths.aerieBinary) ?? null;
  if (candidate === null) return null;
  try {
    accessSync(candidate, constants.X_OK);
    return realpathSync(candidate);
  } catch {
    return null;
  }
}

export function aerieExecutableIdentity(binary: string): string {
  return `sha256:${createHash("sha256").update(readFileSync(binary)).digest("hex")}`;
}

export async function inspectAerieReadiness(
  paths: VoxLoomPaths,
  registry: Registry,
  options: { requireAerie?: boolean } = {},
): Promise<AerieReadinessReport> {
  const configured = registry.listAgents().some(
    (agent) => agent.enabled && agent.capabilityPacks.includes("coding"),
  );
  const taskRequirements = inspectAerieTaskRequirements(paths, registry);
  const resumableTaskCount = taskRequirements.resumableTaskCount;
  const required = options.requireAerie === true || configured || taskRequirements.modelIds.size > 0;
  const pathFirewall = pathFirewallStatus(paths);
  if (paths.codingExecutor === "runtime" && options.requireAerie !== true) {
    return {
      kind: "runtime",
      status: configured ? "ready" : "unused",
      identity: "runtime",
      version: "",
      runtimeContract: "",
      runtimeBuildId: "",
      agentPackDigest: "",
      codingResultContractDigest: "",
      transport: "",
      modelStatus: "not_applicable",
      dataIdentity: "",
      leasePolicy: "not_applicable",
      resumableTaskCount,
      pathFirewall,
      issues: [],
    };
  }
  if (!required) {
    return {
      kind: "aerie",
      status: "unused",
      identity: "",
      version: "",
      runtimeContract: "",
      runtimeBuildId: "",
      agentPackDigest: "",
      codingResultContractDigest: "",
      transport: "",
      modelStatus: "unused",
      dataIdentity: "",
      leasePolicy: "single_process_per_data_identity",
      resumableTaskCount,
      pathFirewall,
      issues: [],
    };
  }
  const binary = resolveAerieExecutable(paths);
  if (binary === null) {
    return {
      kind: "aerie",
      status: "failed",
      identity: "",
      version: "",
      runtimeContract: "",
      runtimeBuildId: "",
      agentPackDigest: "",
      codingResultContractDigest: "",
      transport: "",
      modelStatus: "failed",
      dataIdentity: dataIdentity(paths),
      leasePolicy: "single_process_per_data_identity",
      resumableTaskCount,
      pathFirewall,
      issues: ["Aerie coding executor is configured but unavailable"],
    };
  }
  const binaryIdentity = aerieExecutableIdentity(binary);
  const configuredModelIds = new Set(paths.codingExecutor === "aerie"
    ? registry.listAgents()
      .filter((agent) => agent.enabled && agent.capabilityPacks.includes("coding"))
      .map((agent) => agent.modelId)
    : []);
  for (const modelId of taskRequirements.modelIds) configuredModelIds.add(modelId);
  try {
    return await new AerieExecutionLease({
      lockFile: join(paths.aerieDataDir, ".voxloom-executor-lease.sqlite"),
      acquireTimeoutMs: PROBE_TIMEOUT_MS * 4,
    }).run(dataIdentity(paths), async () => {
      // The embedded Runtime owns one persistent data identity. The lease
      // serializes the whole probe set across VoxLoom processes as well as
      // keeping the three child processes sequential inside this startup.
      const version = await probeAerieVersion(binary, paths);
      const runtime = await probeAerieRuntime(binary, paths);
      const modelIds = await probeAerieModels(binary, paths);
      if (
        version.runtimeContract !== runtime.codingContract ||
        version.runtimeBuildId !== runtime.runtimeBuildId ||
        version.agentPackDigest !== runtime.agentPackDigest ||
        version.transport !== runtime.transport
      ) {
        throw new Error("Aerie CLI and embedded Runtime identities diverged");
      }
      const modelsReady = [...configuredModelIds].every((modelId) => modelIds.has(modelId));
      // Persist the execution lineage, not the executable bytes. A code-only
      // CLI/Runtime upgrade keeps the same data, Pack and contract, so an old
      // task may be explicitly re-admitted through Runtime's linked resend
      // gate. Pack, transport, contract or data changes still fail closed.
      const identity = aerieExecutionCompatibilityIdentity({
        binaryIdentity,
        cliVersion: version.cli,
        machineContract: version.machineContract,
        linkedResendContract: version.linkedResendContract,
        codingResultContractDigest: version.codingResultContractDigest,
        transport: runtime.transport,
        codingContract: runtime.codingContract,
        runtimeBuildId: runtime.runtimeBuildId,
        agentPackDigest: runtime.agentPackDigest,
        dataIdentity: runtime.dataIdentity,
      });
      return {
        kind: "aerie" as const,
        status: modelsReady && pathFirewall === "passed" ? "ready" as const : "failed" as const,
        identity,
        version: version.cli,
        runtimeContract: version.runtimeContract,
        runtimeBuildId: runtime.runtimeBuildId,
        agentPackDigest: runtime.agentPackDigest,
        codingResultContractDigest: version.codingResultContractDigest,
        transport: runtime.transport,
        modelStatus: modelsReady ? "ready" as const : "failed" as const,
        dataIdentity: `sha256:${runtime.dataIdentity}`,
        leasePolicy: "single_process_per_data_identity" as const,
        resumableTaskCount,
        pathFirewall,
        issues: [
          ...(modelsReady ? [] : ["Aerie model catalog is missing one or more Coding Agent models"]),
          ...(pathFirewall === "passed" ? [] : ["public path firewall canary failed"]),
        ],
      };
    });
  } catch {
    return {
      kind: "aerie",
      status: "failed",
      identity: binaryIdentity,
      version: "",
      runtimeContract: "",
      runtimeBuildId: "",
      agentPackDigest: "",
      codingResultContractDigest: "",
      transport: "",
      modelStatus: "failed",
      dataIdentity: dataIdentity(paths),
      leasePolicy: "single_process_per_data_identity",
      resumableTaskCount,
      pathFirewall,
      issues: ["Aerie coding executor version probe failed"],
    };
  }
}

async function probeAerieVersion(
  binary: string,
  paths: VoxLoomPaths,
): Promise<{
  cli: string;
  runtimeContract: string;
  runtimeBuildId: string;
  agentPackDigest: string;
  transport: "in-process";
  machineContract: "aerie.machine.v1";
  linkedResendContract: "aerie.linked-resend.v1";
  codingResultContractDigest: string;
}> {
  const envelope = await probeAerieCommand(binary, ["version", "--json"], paths);
  const data = envelope.data;
  if (
    envelope.type !== "version.result" ||
    data === null ||
    typeof data !== "object"
  ) {
    throw new Error("Aerie version contract is invalid");
  }
  const record = data as Record<string, unknown>;
  if (typeof record.cli !== "string" || record.cli.trim() === "") {
    throw new Error("Aerie CLI version is missing");
  }
  if (
    record.runtime_contract !== "flyclaw.coding.v3" ||
    record.machine_contract !== "aerie.machine.v1" ||
    record.linked_resend_contract !== "aerie.linked-resend.v1" ||
    record.coding_result_contract_digest !== AERIE_CODING_RESULT_V1_DIGEST ||
    typeof record.runtime_build_id !== "string" || record.runtime_build_id.trim() === "" ||
    typeof record.coding_pack_digest !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(record.coding_pack_digest) ||
    record.runtime_transport !== "in-process"
  ) {
    throw new Error("Aerie embedded identity is invalid");
  }
  return {
    cli: record.cli,
    runtimeContract: record.runtime_contract,
    runtimeBuildId: record.runtime_build_id,
    agentPackDigest: record.coding_pack_digest,
    transport: record.runtime_transport,
    machineContract: record.machine_contract,
    linkedResendContract: record.linked_resend_contract,
    codingResultContractDigest: record.coding_result_contract_digest,
  };
}

interface EmbeddedRuntimeProbe {
  transport: "in-process";
  runtimeBuildId: string;
  agentPackDigest: string;
  codingContract: "flyclaw.coding.v3";
  dataIdentity: string;
}

async function probeAerieRuntime(binary: string, paths: VoxLoomPaths): Promise<EmbeddedRuntimeProbe> {
  const { exitCode, stdout } = await runAerieProbe(
    binary,
    ["--check-in-process-runtime"],
    paths,
    {
      AERIE_CLI_EMBEDDED_SMOKE: "1",
    },
  );
  if (exitCode !== 0) throw new Error("Aerie embedded Runtime probe failed");
  const envelope = JSON.parse(stdout) as Record<string, unknown>;
  const result = envelope.result;
  if (envelope.ok !== true || result === null || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("Aerie embedded Runtime envelope is invalid");
  }
  const value = result as Record<string, unknown>;
  if (
    value.transport !== "in-process" ||
    value.agent_pack_id !== "aerie.coding" ||
    value.coding_contract !== "flyclaw.coding.v3" ||
    typeof value.runtime_build_id !== "string" || value.runtime_build_id.trim() === "" ||
    typeof value.runtime_version !== "string" || !/^\d+\.\d+\.\d+$/u.test(value.runtime_version) ||
    typeof value.agent_pack_digest !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(value.agent_pack_digest) ||
    typeof value.activation_id !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(value.activation_id) ||
    typeof value.data_identity !== "string" || !/^[0-9a-f]{64}$/u.test(value.data_identity) ||
    !Number.isSafeInteger(value.pid) || Number(value.pid) <= 0
  ) {
    throw new Error("Aerie embedded Runtime identity is invalid");
  }
  return {
    transport: "in-process",
    runtimeBuildId: value.runtime_build_id,
    agentPackDigest: value.agent_pack_digest,
    codingContract: "flyclaw.coding.v3",
    dataIdentity: value.data_identity,
  };
}

export function aerieExecutionCompatibilityIdentity(input: {
  binaryIdentity: string;
  cliVersion: string;
  machineContract: "aerie.machine.v1";
  linkedResendContract: "aerie.linked-resend.v1";
  codingResultContractDigest: string;
  transport: "in-process";
  codingContract: string;
  runtimeBuildId: string;
  agentPackDigest: string;
  dataIdentity: string;
}): string {
  return `sha256:${createHash("sha256").update(JSON.stringify({
    cli_version: input.cliVersion,
    machine_contract: input.machineContract,
    linked_resend_contract: input.linkedResendContract,
    coding_result_contract_digest: input.codingResultContractDigest,
    transport: input.transport,
    coding_contract: input.codingContract,
    agent_pack_digest: input.agentPackDigest,
    data_identity: input.dataIdentity,
  }), "utf8").digest("hex")}`;
}

async function probeAerieModels(
  binary: string,
  paths: VoxLoomPaths,
): Promise<Set<string>> {
  const envelope = await probeAerieCommand(binary, ["config", "show", "--json"], paths);
  if (envelope.type !== "config.show") throw new Error("Aerie model contract is invalid");
  const data = envelope.data as Record<string, unknown> | null;
  if (data === null || !Array.isArray(data.models)) {
    throw new Error("Aerie model catalog is missing");
  }
  return new Set(
    data.models.flatMap((model) => {
      if (model === null || typeof model !== "object") return [];
      const modelId = (model as Record<string, unknown>).model_id;
      return typeof modelId === "string" && modelId !== "" ? [modelId] : [];
    }),
  );
}

async function probeAerieCommand(
  binary: string,
  args: string[],
  paths: VoxLoomPaths,
): Promise<Record<string, unknown>> {
  const { exitCode, stdout } = await runAerieProbe(binary, args, paths);
  if (exitCode !== 0) throw new Error("Aerie version probe failed");
  const envelope = JSON.parse(stdout) as Record<string, unknown>;
  if (
    envelope.schema_version !== "aerie.cli.output.v1" ||
    envelope.ok !== true ||
    typeof envelope.type !== "string"
  ) {
    throw new Error("Aerie probe contract is invalid");
  }
  return envelope;
}

async function runAerieProbe(
  binary: string,
  args: string[],
  paths: VoxLoomPaths,
  environment: Record<string, string> = {},
): Promise<{ exitCode: number; stdout: string }> {
  const child = Bun.spawn({
    cmd: [binary, ...args],
    cwd: paths.root,
    env: {
      ...probeEnvironment(),
      ...environment,
      VIBE_CODING_RUNTIME_DATA_DIR: paths.aerieDataDir,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: process.platform !== "win32",
  });
  let timedOut = false;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  const signalChild = (signal: "SIGTERM" | "SIGKILL") => {
    if (process.platform !== "win32" && child.pid > 0) {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {}
    }
    try { child.kill(signal); } catch {}
  };
  const terminate = () => {
    signalChild("SIGTERM");
    if (forceKillTimer === undefined) {
      forceKillTimer = setTimeout(
        () => signalChild("SIGKILL"),
        PROBE_TERMINATION_GRACE_MS,
      );
      forceKillTimer.unref?.();
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    terminate();
  }, PROBE_TIMEOUT_MS);
  timer.unref?.();
  try {
    const [exitCode, stdout] = await Promise.all([
      child.exited,
      readBounded(child.stdout, PROBE_LIMIT_BYTES),
      readBounded(child.stderr, PROBE_LIMIT_BYTES),
    ]).then(([code, output]) => [code, output] as const);
    if (timedOut) throw new Error("Aerie probe timed out");
    return { exitCode, stdout };
  } catch (error) {
    terminate();
    await child.exited.catch(() => {});
    if (timedOut) throw new Error("Aerie probe timed out");
    throw error;
  } finally {
    clearTimeout(timer);
    if (forceKillTimer !== undefined) clearTimeout(forceKillTimer);
  }
}

function probeEnvironment(): Record<string, string> {
  return Object.fromEntries(
    ["HOME", "LANG", "LC_ALL", "LC_CTYPE", "LOGNAME", "PATH", "SHELL", "TMPDIR", "USER"]
      .flatMap((name) => {
        const value = process.env[name];
        return value === undefined ? [] : [[name, value]];
      }),
  );
}

function dataIdentity(paths: VoxLoomPaths): string {
  return `sha256:${createHash("sha256").update(paths.aerieDataDir, "utf8").digest("hex")}`;
}

function pathFirewallStatus(paths: VoxLoomPaths): "passed" | "failed" {
  const root = join(paths.root, "doctor-private-repository");
  const canary = join(root, "src", "private.ts");
  const projected = new PublicPathPolicy({ roots: [{ path: root }] }).sanitize(canary);
  return projected.includes(paths.root) || projected.includes(root) ? "failed" : "passed";
}

function inspectAerieTaskRequirements(
  paths: VoxLoomPaths,
  registry: Registry,
): { resumableTaskCount: number; modelIds: Set<string> } {
  const manager = new WorkspaceManager(paths.workspacesDir);
  let resumableTaskCount = 0;
  const modelIds = new Set<string>();
  try {
    for (const installation of registry.listInstallations()) {
      const workspace = resolveWorkspacePaths(paths.workspacesDir, installation.workspaceId);
      if (!existsSync(workspace.database)) continue;
      for (const task of manager.open(installation).listCodingTasks()) {
        if (
          task.executorKind !== "aerie" ||
          task.status === "completed" ||
          task.status === "failed" ||
          task.status === "cancelled"
        ) continue;
        modelIds.add(task.agentSnapshot.modelId);
        if (task.status === "waiting") {
          resumableTaskCount += 1;
        }
      }
    }
    return { resumableTaskCount, modelIds };
  } finally {
    manager.close();
  }
}

async function readBounded(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit) throw new Error("Aerie probe output exceeded its bound");
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}
