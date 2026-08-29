import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import type { VoxLoomPaths } from "../config/paths.ts";
import { PublicPathPolicy } from "../presentation/public-path-policy.ts";
import type { Registry } from "../storage/registry.ts";
import { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import { resolveWorkspacePaths } from "../workspaces/workspace-store.ts";

const PROBE_LIMIT_BYTES = 64 * 1024;
const PROBE_TIMEOUT_MS = 5_000;

export interface AerieReadinessReport {
  kind: "aerie" | "runtime";
  status: "ready" | "unused" | "failed";
  identity: string;
  version: string;
  runtimeContract: string;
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
): Promise<AerieReadinessReport> {
  const configured = registry.listAgents().some(
    (agent) => agent.enabled && agent.capabilityPacks.includes("coding"),
  );
  const resumableTaskCount = countResumableTasks(paths, registry);
  const pathFirewall = pathFirewallStatus(paths);
  if (paths.codingExecutor === "runtime") {
    return {
      kind: "runtime",
      status: configured ? "ready" : "unused",
      identity: "runtime",
      version: "",
      runtimeContract: "",
      modelStatus: "not_applicable",
      dataIdentity: "",
      leasePolicy: "not_applicable",
      resumableTaskCount,
      pathFirewall,
      issues: [],
    };
  }
  if (!configured) {
    return {
      kind: "aerie",
      status: "unused",
      identity: "",
      version: "",
      runtimeContract: "",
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
      modelStatus: "failed",
      dataIdentity: dataIdentity(paths),
      leasePolicy: "single_process_per_data_identity",
      resumableTaskCount,
      pathFirewall,
      issues: ["Aerie coding executor is configured but unavailable"],
    };
  }
  const identity = aerieExecutableIdentity(binary);
  const configuredModelIds = registry.listAgents()
    .filter((agent) => agent.enabled && agent.capabilityPacks.includes("coding"))
    .map((agent) => agent.modelId);
  try {
    const [version, modelIds] = await Promise.all([
      probeAerieVersion(binary, paths),
      probeAerieModels(binary, paths),
    ]);
    const modelsReady = configuredModelIds.every((modelId) => modelIds.has(modelId));
    return {
      kind: "aerie",
      status: modelsReady && pathFirewall === "passed" ? "ready" : "failed",
      identity,
      version: version.cli,
      runtimeContract: version.runtimeContract,
      modelStatus: modelsReady ? "ready" : "failed",
      dataIdentity: dataIdentity(paths),
      leasePolicy: "single_process_per_data_identity",
      resumableTaskCount,
      pathFirewall,
      issues: [
        ...(modelsReady ? [] : ["Aerie model catalog is missing one or more Coding Agent models"]),
        ...(pathFirewall === "passed" ? [] : ["public path firewall canary failed"]),
      ],
    };
  } catch {
    return {
      kind: "aerie",
      status: "failed",
      identity,
      version: "",
      runtimeContract: "",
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
): Promise<{ cli: string; runtimeContract: string }> {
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
  return {
    cli: record.cli,
    runtimeContract:
      typeof record.runtime_contract === "string" ? record.runtime_contract : "",
  };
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
  const process = Bun.spawn([binary, ...args], {
    cwd: paths.root,
    env: { ...globalThis.process.env, VIBE_CODING_RUNTIME_DATA_DIR: paths.aerieDataDir },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    process.kill();
  }, PROBE_TIMEOUT_MS);
  timer.unref?.();
  try {
    const [exitCode, stdout] = await Promise.all([
      process.exited,
      readBounded(process.stdout, PROBE_LIMIT_BYTES),
      readBounded(process.stderr, PROBE_LIMIT_BYTES),
    ]).then(([code, output]) => [code, output] as const);
    if (timedOut || exitCode !== 0) throw new Error("Aerie version probe failed");
    const envelope = JSON.parse(stdout) as Record<string, unknown>;
    if (
      envelope.schema_version !== "aerie.cli.output.v1" ||
      envelope.ok !== true ||
      typeof envelope.type !== "string"
    ) {
      throw new Error("Aerie probe contract is invalid");
    }
    return envelope;
  } finally {
    clearTimeout(timer);
  }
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

function countResumableTasks(paths: VoxLoomPaths, registry: Registry): number {
  const manager = new WorkspaceManager(paths.workspacesDir);
  let count = 0;
  try {
    for (const installation of registry.listInstallations()) {
      const workspace = resolveWorkspacePaths(paths.workspacesDir, installation.workspaceId);
      if (!existsSync(workspace.database)) continue;
      count += manager.open(installation).listCodingTasks().filter(
        (task) => task.status === "waiting" || task.status === "partial",
      ).length;
    }
    return count;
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
      if (size > limit) throw new Error("Aerie version output exceeded its bound");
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
