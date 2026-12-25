import { isSystemdLinkCredential } from "./systemd-credential.ts";
import { inProcess } from "@aerie/agent-core";
import { identityPath } from "@aerie/agent-core/storage";
import { createTaskConnectorCapabilityProvider, taskConnectorBindingForDispatch, type TaskConnectorCapabilityRun } from "./task-connector-capability.ts";
import { a2aInboxBindingForDispatch, createA2aInboxCapabilityProvider, type A2aInboxCapabilityRun } from "./a2a-inbox-capability.ts";
import { createGrantedToolsCapabilityProvider, grantedToolsBindingForDispatch, grantedToolsInstruction, type GrantedToolsCapabilityRun } from "./granted-tools-capability.ts";
import { A2A_INBOX_INSTRUCTION } from "../accounts/personal-tools/a2a-inbox.ts";
import { createImagegenCapabilityProvider, imagegenBindingForDispatch, type ImagegenCapabilityRun } from "./imagegen-capability.ts";
import { IMAGEGEN_INSTRUCTION } from "../accounts/personal-tools/imagegen-protocol.ts";
import { agentLoopBindingForDispatch, createAgentLoopCapabilityProvider, type AgentLoopCapabilityRun } from "./agent-loop-capability.ts";
import { ExecutorWorkspaceBindings, type ExecutorWorkspaceScope } from "./workspace-bindings.ts";
import { seedWorkspaceFiles } from "./workspace-seed.ts";
import { preparePluginResources, validatePluginPreparationReceipts, type PreparedPluginRunResources } from "./plugin-resources.ts";
import { parseTextGuards } from "../domain.ts";
import { pluginSupportParamsSchema, pluginSupportResultSchema, pluginPrepareParamsSchema, pluginPrepareResultSchema, pluginCommandResultSchema, type PluginRunSnapshot } from "./plugin-contract.ts";
import { pluginDispatchParamsSchema } from "./link-server.ts";
import { MAX_FRAME_BYTES } from "./link-protocol.ts";
import type { FollowupRoute } from "../runtime/conversation-followups.ts";
import { executorErrorCode } from "../runtime/model-failure-reason.ts";
import { createSkillCache, SkillFetchError, type SkillCache, type SkillScopeWire } from "./skill-fetch.ts";
import { materializeDwsGateBin, materializePluginCliBin, setupExecutorDwsGate } from "./native-cli-process.ts";
import { isAcpModelId } from "../personal/acp-models.ts";
import { AcpExecutorRuntime, AcpTranscriptStore } from "./acp-runtime.ts";
/**
 * `voxloom agent-executor --data-dir <executorRoot> --link <socketPath> --secret-file <path>`
 *
 * The executor is the untrusted-domain end of the executor link: it embeds its own RuntimeHost under
 * `executorRoot` (owned by the executor's uid) and reaches the parent only through the link.
 *
 * Startup refusals (exit 78, stderr `agent-executor: <code>`, nothing else is printed):
 *   executor_args_invalid     missing/unknown/duplicate option
 *   executor_uid_zero         running as uid 0
 *   executor_secret_invalid   secret missing or unsafe (private owned file or readonly systemd link credential required)
 *   executor_root_invalid     executorRoot missing, a symlink, not ours, or group/world-writable
 *   executor_link_dir_own_uid the link socket's directory is owned by our own uid (we would be the admin).
 *                             VOXLOOM_EXECUTOR_MODE=local permits same-user self-use; the test seam also relaxes this check.
 * Other exits: 76 executor_link_unavailable (cannot connect/authenticate on the FIRST connection, 30 s budget),
 * 75 executor_link_lost (the link dropped after start and could not be re-established within the reconnect budget),
 * 1 executor_failed, 0 clean exit on SIGTERM/SIGINT (also while reconnecting).
 *
 * Link loss is survivable: when the link drops after start the executor does NOT exit. It cancels every local run (the
 * parent tombstones them as `executor_disconnected` anyway) and forgets them, keeps RuntimeHost, the native CLI server
 * and the model relay alive, writes `agent-executor: executor_link_lost; reconnecting` to stderr once, and reconnects
 * with backoff (250 ms doubling to 5 s, plus jitter). Every capability closure reads the mutable `channel` binding, which
 * is swapped to the new LinkChannel only after its handshake, `model.config` re-fetch (a rotated config is written
 * again; failure keeps retrying) and heartbeat start succeeded; a stale channel is therefore never revived. Then
 * `agent-executor: executor_link_restored` is written. `link_busy` (the parent still holds the stale session) and other
 * transient failures keep retrying; `link_auth_failed` exits 78 `executor_link_refused` immediately. After a total
 * budget (VOXLOOM_EXECUTOR_RECONNECT_BUDGET_MS, default 600000 ms, 0 = unlimited) it exits 75 so the service manager
 * remains the backstop. Durable state (runtime/executor-sessions.json, session workspaces) is untouched.
 *
 * Model config: after authenticating, the executor fetches the parent's non-secret model config (`model.config`) and
 * writes it into its own root BEFORE RuntimeHost.start: runtime/runtime-models.json, provisions.json and
 * provisions-state.json - the same files an account worker gets, so RuntimeHost's existing managed-provider rule
 * resolves providers to the model relay. It is re-fetched on every process start and on every reconnect. Fixed exit 76 `executor_model_config_unavailable` when the parent refuses to serve
 * it. A parent that does not register `model.config` at all (`link_method_unknown`, older parents and the E3 tests)
 * leaves whatever the root already holds in place.
 *
 * Trust notes for the parent (E4): the executor ignores the parent's workspace paths. For every run it creates
 * `executorRoot/workspaces/<personal|general>/<runRef>` (0700) and overrides workspaceRoot, workspaceId and
 * sessionScopeId. A trusted versioned workspace scope can instead select an executor-local persistent binding,
 * adopting a legacy session directory in place when unclaimed; it never accepts a parent-supplied physical path.
 * It also drops repositoryRoot/repositories/defaultRepositoryId/hostGrant and the in-process-only
 * callbacks (forgetEpoch, sessionGuard, memory). Capabilities: only a personal run asking for exactly [read, write] gets
 * write, and then `repositoryRoot` = its own workspace directory (a write session cannot use an allocation root);
 * every other run is forced to [read] with the allocation root.
 */
import { chmodSync, lstatSync, mkdirSync, realpathSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import type { GeneralPersonalToolsRequest, GeneralPersonalToolsRunRef } from "@aerie/agent-core/general-personal-tools";
import { preparePersonalActionPolicy } from "@aerie/agent-core/general-personal-tools";
import { PRODUCTION_PERSONAL_ACTION_IDS, registerVoxPersonalInspection, type PersonalReadinessView } from "../accounts/personal-tools/runtime-catalog.ts";
import { projectOutputEvent, projectRunEnvelope } from "../accounts/personal-tools/run-events/projection.ts";
import { resolvePaths, type VoxLoomPaths } from "../config/paths.ts";
import { writeProvisionsStateRoot, writeSharedProvisionsRoot } from "../config/provisions.ts";
import { LinkError } from "./link-protocol.ts";
import { appendInstruction, reconcileInstructionBlocks, type InstructionCarrier } from "../runtime/instruction-blocks.ts";
import { RuntimeHost, type GenericRunInput, type RuntimeRunResult } from "../runtime/runtime-host.ts";
import { DURABLE_SESSION_PREFIX, ExecutorSessionStore } from "./session-store.ts";
import { ExecutorParkFile } from "./park-file.ts";
import type { RuntimeSessionRecord } from "../storage/registry.ts";
import type { PersonalKnowledgeGrant } from "./knowledge.ts";
import { mcpMountInstruction, mcpMountServerName, type McpRunGrant } from "./mcp-mount.ts";
import { LinkChannel, SUPERVISED_HEARTBEAT_INTERVAL_MS, bunLinkSocketHandlers } from "./link-channel.ts";
import { log } from "../observability/logger.ts";
import { personalToolsDeadline } from "../runtime/run-deadline.ts";
import { z } from "zod";
import { EXECUTOR_HANDLER_CODES, EXECUTOR_METHODS, PARENT_METHODS, linkSchemas, type ExecutorModelConfig } from "./link-server.ts";
import { bindRuntimeProxyEnvironment, startModelRelay, type ModelRelay } from "./model-connection.ts";
import { createPortProxy } from "./port-proxy.ts";
import { RunTracer } from "./run-tracer.ts";
import { RunEventSender, type RunEventDeliveryLoss } from "./run-event-sender.ts";
import type { TraceMasks, TraceWireStep } from "../trace/run-trace.ts";
import { createHostSkillForwardingPort, HostSkillCallError, hostSkillBindingForDispatch } from "./skills-forward.ts";
import { isRemoteSkillSource, isSingleWorkspaceSkill, packWorkspaceSkill, packWorkspaceSkillCollection, PLUGIN_ROOT_FOLDER } from "./skill-upload.ts";
import { agentArtifactBindingForDispatch, createAgentArtifactCapabilityProvider, type AgentArtifactCapabilityRun } from "./agent-artifacts-capability.ts";
import { AGENT_ARTIFACT_INSTRUCTION } from "../accounts/personal-tools/agent-artifact-protocol.ts";
import { agentCallBindingForDispatch, createAgentCallCapabilityProvider, type AgentCallCapabilityRun } from "./agent-call-capability.ts";
import { AGENT_CALL_INSTRUCTION } from "../accounts/personal-tools/agent-call-protocol.ts";
import { createSelfCapabilityProvider, selfBindingForDispatch, SELF_INSTRUCTION, type SelfCapabilityRun } from "./self-capability.ts";
import { invokeSelfThroughLink } from "./self-forward.ts";
import { createAdminCapabilityProviders, adminBindingForDispatch, ADMIN_INSTRUCTION, type AdminCapabilityRun } from "./admin-capability.ts";
import { invokeAdminThroughLink } from "./admin-forward.ts";
import { createMachineCapabilityProvider, HOST_ENV_MACHINE_INSTRUCTION, machineBindingForDispatch, MACHINE_INSTRUCTION, type MachineCapabilityRun } from "./machine-capability.ts";
import { setupExecutorNativeCli, type NativeCliRouteRequest } from "./native-cli-process.ts";

/**
 * host_skills.install with a local `source`: the worker cannot read this executor's files, so the folder is read here from
 * the run's own workspace and sent as `package` (see skill-upload.ts). Git and archive links, and every other operation,
 * pass through unchanged.
 */
export function workspaceSkillArgs(workspaceDir: string | null, operation: string, args: Record<string, unknown>): Record<string, unknown> {
  const calls = workspaceSkillCalls(workspaceDir, operation, args);
  if (calls.length !== 1) throw new HostSkillCallError("self_invalid_input");
  return calls[0]!.args;
}

/**
 * The forwarded calls for one host_skills call. A local folder with its own SKILL.md is one package; a folder of skills (a Claude
 * Code plugin, a marketplace checkout) is one install per skill (`name`, and how many plugin files were bundled with it).
 */
export function workspaceSkillCalls(workspaceDir: string | null, operation: string, args: Record<string, unknown>): Array<{ args: Record<string, unknown>; name?: string; pluginRootFiles?: number }> {
  if (operation !== "install" || typeof args.source !== "string" || isRemoteSkillSource(args.source.trim())) return [{ args }];
  if (workspaceDir === null) throw new HostSkillCallError("self_skill_path_not_found");
  const { source, subdirectory, ...rest } = args;
  if (subdirectory !== undefined && typeof subdirectory !== "string") throw new HostSkillCallError("self_invalid_input");
  if (rest.ref !== undefined) throw new HostSkillCallError("self_invalid_input");
  const path = (source as string).trim();
  if (isSingleWorkspaceSkill(workspaceDir, path, subdirectory)) return [{ args: { ...rest, package: packWorkspaceSkill(workspaceDir, path, subdirectory) } }];
  return packWorkspaceSkillCollection(workspaceDir, path, subdirectory).map(item => ({ args: { ...rest, package: item.package }, name: item.name, pluginRootFiles: item.pluginRootFiles }));
}

/**
 * Installs each skill of a folder in turn, each as its own idempotent call (`<callId>:s<n>`), and answers once: what was installed
 * (with how many plugin files came along) and which skills were refused, by fixed code. All refused: the first refusal is raised.
 */
export async function installSkillCollection(calls: Array<{ args: Record<string, unknown>; name?: string; pluginRootFiles?: number }>, forward: (args: Record<string, unknown>, index: number) => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  const installed: Array<Record<string, unknown>> = [];
  const refused: Array<{ name: string; code: string }> = [];
  let first: unknown = null;
  let last: Record<string, unknown> | null = null;
  for (const [index, call] of calls.entries()) {
    try {
      last = await forward(call.args, index);
      installed.push({ ...(typeof last.installed === "object" && last.installed !== null ? last.installed as Record<string, unknown> : { name: call.name }), ...(call.pluginRootFiles ? { plugin_root_files: call.pluginRootFiles } : {}) });
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "self_failed";
      if (code === "self_cancelled" || code === "self_timed_out" || code === "link_aborted") throw error;
      first ??= error;
      refused.push({ name: call.name ?? "?", code });
    }
  }
  if (installed.length === 0) throw first;
  return {
    collection: true, installed, refused,
    ...(last !== null && last.enabled !== undefined ? { enabled: last.enabled, effective: last.effective } : {}),
    ...(last !== null && last.agent_revision !== undefined ? { agent_revision: last.agent_revision } : {}),
    ...(last !== null && last.current_revision !== undefined ? { current_revision: last.current_revision } : {}),
    ...(installed.some(item => item.plugin_root_files !== undefined) ? { note: `Skills that used \${CLAUDE_PLUGIN_ROOT} carry their plugin's shared files in ${PLUGIN_ROOT_FOLDER}/ and refer to them as ${PLUGIN_ROOT_FOLDER}/... (skill-relative).` } : {}),
  };
}

export const EXECUTOR_EXIT = Object.freeze({ ok: 0, failed: 1, linkLost: 75, linkUnavailable: 76, refused: 78 } as const);
export const SAME_UID_LINK_ENV = "VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK";

class Refusal extends Error {
  constructor(readonly code: string, readonly exit: number = EXECUTOR_EXIT.refused) { super(code); }
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** A dispatch never waits longer than this for the Runtime to start (or a run to start); then it fails with `run_failed`. */
const RUNTIME_START_WAIT_MS = 30_000;
/** Cold-starting a local ACP CLI (initialize + session/new + user MCP handshakes) needs a larger start budget than in-process Runtime. */
const ACP_START_WAIT_MS = 65_000;
/** Upper bound a non-interactive run waits for a busy shared workspace before reporting `workspace_busy`. */
const WORKSPACE_WAIT_MS = 120_000;
async function bounded<T>(pending: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("ETIMEDOUT")), ms); })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

/** Writes the parent-served, schema-validated model config into the executor's own root (nothing else is written). */
function writeModelConfig(paths: VoxLoomPaths, config: ExecutorModelConfig): void {
  mkdirSync(paths.runtimeDataDir, { recursive: true, mode: 0o700 });
  const target = join(paths.runtimeDataDir, "runtime-models.json");
  const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(config.runtimeModels, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, target);
  writeSharedProvisionsRoot(paths.root, config.provisions);
  writeProvisionsStateRoot(paths.root, config.provisionsState);
}

function registerPrivateModel(paths: VoxLoomPaths, runRef: string, model: PrivateModelWire): void {
  const target = join(paths.runtimeDataDir, "runtime-models.json");
  let data: Record<string, unknown> = {};
  try { data = JSON.parse(readFileSync(target, "utf8")) as Record<string, unknown>; } catch { /* start empty */ }
  const providers = (typeof data.providers === "object" && data.providers !== null ? data.providers : {}) as Record<string, unknown>;
  const catalog = (typeof data.catalog === "object" && data.catalog !== null ? data.catalog : {}) as Record<string, unknown>;
  const providerKey = `private:${runRef}`;
  const modelKey = `private:${runRef}`;
  providers[providerKey] = {
    label: model.label ?? model.providerId,
    base_url: `http://127.0.0.1/u/${model.grantId}`,
    api_format: model.apiFormat,
    request_profile: model.requestProfile ?? "standard",
  };
  catalog[modelKey] = {
    ...model.entry,
    id: modelKey,
    provider: providerKey,
    model: model.model,
    api_format: model.apiFormat,
    label: (model.entry.label as string | undefined) ?? `${model.providerId} ${model.model}`,
    capabilities: Array.isArray(model.entry.capabilities) && model.entry.capabilities.length > 0
      ? model.entry.capabilities : ["text_generation", "streaming", "tool_use"],
  };
  data.providers = providers;
  data.catalog = catalog;
  data.schema_version = data.schema_version ?? "flyclaw.runtime.models.v1";
  const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, target);
}

function unregisterPrivateModel(paths: VoxLoomPaths, runRef: string): void {
  const target = join(paths.runtimeDataDir, "runtime-models.json");
  let data: Record<string, unknown> = {};
  try { data = JSON.parse(readFileSync(target, "utf8")) as Record<string, unknown>; } catch { return; }
  const providers = (typeof data.providers === "object" && data.providers !== null ? data.providers : {}) as Record<string, unknown>;
  const catalog = (typeof data.catalog === "object" && data.catalog !== null ? data.catalog : {}) as Record<string, unknown>;
  delete providers[`private:${runRef}`];
  delete catalog[`private:${runRef}`];
  data.providers = providers;
  data.catalog = catalog;
  const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, target);
  } catch { /* best effort cleanup */ }
}

// ------------------------------------------------------------------ arguments and startup checks

const OPTIONS = ["--data-dir", "--link", "--secret-file"] as const;
export function parseExecutorArgs(argv: readonly string[]): Record<(typeof OPTIONS)[number], string> {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index], value = argv[index + 1];
    if (name === undefined || !(OPTIONS as readonly string[]).includes(name) || value === undefined || value.startsWith("--") || value === "" || values.has(name)) {
      throw new Refusal("executor_args_invalid");
    }
    values.set(name, value);
  }
  for (const name of OPTIONS) if (!values.has(name)) throw new Refusal("executor_args_invalid");
  for (const name of ["--data-dir", "--link", "--secret-file"]) if (!values.get(name)!.startsWith("/")) throw new Refusal("executor_args_invalid");
  return Object.fromEntries(values) as Record<(typeof OPTIONS)[number], string>;
}

function lstatOrNull(path: string) { try { return lstatSync(path); } catch { return null; } }

/** Refuses (throws Refusal) unless the process may start as an executor; returns the registration secret. */
export function checkStartup(args: Record<(typeof OPTIONS)[number], string>): string {
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0) throw new Refusal("executor_uid_zero");
  const secret = lstatOrNull(args["--secret-file"]);
  // Ordinary secrets stay private to this uid. systemd LoadCredential may instead
  // deliver a root-owned 0400/0440 file readable through the service's credential ACL.
  const ownedPrivateSecret = secret !== null && secret.isFile() && secret.uid === uid && (secret.mode & ~0o600 & 0o7777) === 0;
  if (!ownedPrivateSecret && !isSystemdLinkCredential(args["--secret-file"])) throw new Refusal("executor_secret_invalid");
  const root = lstatOrNull(args["--data-dir"]);
  if (root === null || !root.isDirectory() || root.uid !== uid || (root.mode & 0o022) !== 0) throw new Refusal("executor_root_invalid");
  const linkDir = lstatOrNull(dirname(args["--link"]));
  if (linkDir !== null && linkDir.uid === uid && process.env[SAME_UID_LINK_ENV] !== "1" && process.env.VOXLOOM_EXECUTOR_MODE !== "local") throw new Refusal("executor_link_dir_own_uid");
  let text: string;
  try { text = readFileSync(args["--secret-file"], "utf8").trim(); } catch { throw new Refusal("executor_secret_invalid"); }
  if (text === "") throw new Refusal("executor_secret_invalid");
  return text;
}

// ------------------------------------------------------------------ runs

type Settled = { ok: true; result: RuntimeRunResult; legacyParent: boolean; eventDelivery?: RunEventDeliveryLoss; failureCode?: "park_scope_revoked" } | { ok: false };
type PrivateModelWire = NonNullable<z.infer<typeof linkSchemas.dispatchParams>["privateModel"]>;
interface RunRecord extends MachineCapabilityRun, Omit<AgentLoopCapabilityRun, "runRef" | "personal" | "deadlineAt" | "final" | "cancelled">, Omit<TaskConnectorCapabilityRun, "runRef" | "personal" | "deadlineAt" | "final" | "cancelled">, Omit<A2aInboxCapabilityRun, "runRef" | "personal" | "deadlineAt" | "final" | "cancelled">, Omit<ImagegenCapabilityRun, "runRef" | "personal" | "deadlineAt" | "final" | "cancelled">, Omit<SelfCapabilityRun, "runRef" | "personal" | "deadlineAt" | "final" | "cancelled">, Omit<AdminCapabilityRun, "runRef" | "personal" | "deadlineAt" | "final" | "cancelled">, Omit<AgentCallCapabilityRun, "runRef" | "personal" | "deadlineAt" | "final" | "cancelled">, Omit<AgentArtifactCapabilityRun, "runRef" | "personal" | "deadlineAt" | "final" | "cancelled"> {
  grantedToolsBinding: GrantedToolsCapabilityRun["grantedToolsBinding"];
  /** The run's workspace directory once computed (the only place agent_artifacts reads or writes files); null before. */
  workspaceDir: string | null;
  workspaceWrite: boolean;
  /** Active execution lease; parked Runtime questions retain paths but release this lease. */
  workspaceActive: boolean;
  /** The parent gave this personal run a forwarded host_skills.* port. */
  skillsEnabled: boolean;
  runRef: string;
  kind: "personal" | "general";
  personal: { policyInput: Record<string, unknown>; durationMs: number | null } | null;
  deadlineAt: number | null;
  clientRequestIds: Set<string>;
  /**
   * Set by a dispatch that continues a run released at its park: the Runtime run keeps the client request id and
   * instruction revision it was created with, so identity stamps and lookups use these, not this dispatch's own.
   */
  continuation: { clientRequestId: string; instructionRevision: number | null; personalAuthority?: PersonalAuthorityDispatch } | null;
  /** executionVersion whose execution settled parked on a question; null while running, final or never parked. */
  parkedVersion: number | null;
  runtimeRunId: string | null;
  taskId: string | null;
  hookSeen: PromiseWithResolvers<void>;
  current: Promise<Settled> | null;
  /** Execution changes before preparation awaits; currentVersion stamps the promise it produced. */
  executionVersion: number;
  currentVersion: number;
  policy: GeneralPersonalToolsRequest["policy"] | null;
  privateModel: PrivateModelWire | null;
  backupPrivateModel: PrivateModelWire | null;
  /** Durable private session key (personal runs only); set by the dispatch, never by run input. */
  sessionKey: string | null;
  workspace: ExecutorWorkspaceScope | null;
  /** Captured from authenticated dispatch, never accepted from run/resume input. */
  knowledge: PersonalKnowledgeGrant | null;
  /** Captured from authenticated dispatch, never accepted from run/resume input. */
  mcp: McpRunGrant | null;
  /** Captured from authenticated dispatch: the skill refs this run may use (no paths). Never accepted from run/resume input. */
  skillScope: SkillScopeWire | null;
  /** Cache roots resolved from skillScope (verified digests), reused by resumes of the same run. */
  skillRoots: string[] | null;
  /** Parent-gated native CLI guidance; null while the parent bridge is unavailable. */
  pluginSnapshot: PluginRunSnapshot | null;
  pluginResources: PreparedPluginRunResources | null;
  pluginBin: ReturnType<typeof materializePluginCliBin> | null;
  dwsGateBin: ReturnType<typeof materializeDwsGateBin> | null;
  pluginIdentity: {runId:string;clientRequestId:string;sessionId:string} | null;
  pluginResourceDigest: string | null;
  nativeCliGuidance: string | null;
  /** Dispatched as chat-only: no local workspace and no local coding CLI in any round. */
  chatOnly: boolean;
  /** True when this run executes on a local ACP CLI model (`acp:<preset>`) instead of FlyClaw RuntimeHost. */
  isAcp: boolean;
  /** Cancels an ACP execution even before `onStarted` supplies `runtimeRunId` (e.g. stuck in initialize/session/new). */
  acpAbort: AbortController | null;
  /** True once the current execution ended in a non-waiting state (or died): the session key is free again. */
  final: boolean;
  /** Dispatch failed before the parent obtained the handle; cleanup needs the original execution's terminal result. */
  dispatchFailed?: boolean;
  /** `run.await` has already told the parent that this record's execution was rejected (threw); a repeat await is the owner's closure check. */
  rejectionReported?: boolean;
  /** Step trace pushed to the parent for the owner's debugging view; observation only. */
  tracer: RunTracer;
}

/** Existing run.await cleanup seam: settled original execution plus terminal Runtime status.
 * A cancellation response or a status observed across a resume is never sufficient. */
export async function awaitExecutorExecution(
  record:Pick<RunRecord,"current"|"executionVersion"|"currentVersion"|"cancelled"|"runtimeRunId"|"final">&{rejectionReported?:boolean},
  runStatus:(runtimeRunId:string)=>Promise<string>,
  options:{requireTerminalExecution?:boolean}={},
):Promise<Extract<Settled,{ok:true}>&{closureStatus?:string}> {
  const current=record.current,version=record.executionVersion,runId=record.runtimeRunId;
  const sameExecution=()=>record.current===current && record.executionVersion===version && record.currentVersion===version && record.runtimeRunId===runId;
  if(current===null || !sameExecution())throw new Error("run_unknown");
  const settled=await current;
  if(!sameExecution())throw new Error("run_failed");
  if(!settled.ok){
    // The rejected execution has settled and released its resources before its promise resolved: it is closed, whatever the Runtime did.
    // The first await of a rejected run still fails with `run_failed` (that is how the parent learns the run failed); a failed dispatch
    // (nobody holds the run) and every later await are the owner's closure check and get the terminal status, so the parent can release it.
    if(options.requireTerminalExecution || record.rejectionReported===true){
      record.final=true;
      return {ok:true,result:{status:"failed",resultText:"",errorText:"rejected"} as unknown as Extract<Settled,{ok:true}>["result"],legacyParent:false,closureStatus:"failed"};
    }
    record.rejectionReported=true;
    throw new Error("run_failed");
  }
  const result=settled.result;
  if(!options.requireTerminalExecution && record.cancelled && runId!==null && (result.waitingForInput===true || result.waitingStatus || result.status.startsWith("waiting_"))){
    let status:string|undefined;
    try{status=await runStatus(runId);}catch{/* Missing/failed status is ambiguous, never proof. */}
    if(!sameExecution() || !record.cancelled)throw new Error("run_failed");
    if(status!==undefined && ["completed","failed","cancelled","partial","timeout"].includes(status)){
      record.final=true;
      return {...settled,closureStatus:status};
    }
  }
  return settled;
}

type PersonalAuthorityDispatch = NonNullable<NonNullable<z.infer<typeof linkSchemas.dispatchParams>["continuation"]>["personalAuthority"]>;
const FORBIDDEN_INPUT = ["workspace","pluginSnapshot", "pluginPreparationId", "pluginResources", "hostProcessPath", "host_process_path", "pluginBinding", "pluginRoot", "workspaceRoot", "repositoryRoot", "repositories", "defaultRepositoryId", "hostGrant", "hostCapabilityBinding", "host_capability_binding", "hostSkillBinding", "host_skill_binding", "forgetEpoch", "sessionGuard", "memory", "chatIsolation", "localWorkspace", "externalKnowledge", "externalMcp", "mcpServers", "knowledgeInstallationId", "extraSkillScope", "answerLane", "requireQuestionContinuation", "personalAuthority"] as const;
// extraSkillScope is re-added only from the authenticated dispatch record (record.skillScope, fetched into skill-cache); never from input.
const MAX_RESULT_TEXT = 1_048_576;
const LEGACY_MAX_RESULT_TEXT = 400_000;
/** Leave room for the old 1 MiB link envelope, including escaped text and other final fields. */
const LEGACY_MAX_RESULT_BYTES = 900 * 1024;
function legacyResultText(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  let lower = 0, upper = Math.min(text.length, LEGACY_MAX_RESULT_TEXT);
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    if (Buffer.byteLength(JSON.stringify(text.slice(0, middle)), "utf8") <= LEGACY_MAX_RESULT_BYTES) lower = middle;
    else upper = middle - 1;
  }
  if (lower > 0 && lower < text.length && /[\uD800-\uDBFF]/.test(text[lower - 1]!) && /[\uDC00-\uDFFF]/.test(text[lower]!)) lower--;
  return text.slice(0, lower);
}
const HOOK_WAIT_MS = 10_000;
/** Reconnect backoff after the link drops: 250 ms doubling to a 5 s cap, plus up to 25% jitter. */
const RECONNECT_INITIAL_MS = 250;
const RECONNECT_MAX_MS = 5_000;
const RECONNECT_HANDSHAKE_MS = 10_000;
export const RECONNECT_BUDGET_ENV = "VOXLOOM_EXECUTOR_RECONNECT_BUDGET_MS";
const DEFAULT_RECONNECT_BUDGET_MS = 10 * 60_000;
/** Total time a dropped link may stay unrecovered before exit 75; 0 means unlimited. Invalid values use the default. */
function reconnectBudgetMs(): number {
  const raw = process.env[RECONNECT_BUDGET_ENV];
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return DEFAULT_RECONNECT_BUDGET_MS;
  return Number(raw.trim());
}
/** After a run's final result is delivered the parent may still ask for its projected status once; then it is forgotten. */
const FINAL_RUN_GRACE_MS = 30_000;

/** Set by `voxloom up` only: the executor's stdin is a pipe held by its supervisor; EOF means the supervisor is gone. */
export const EXECUTOR_LIFELINE_ENV = "VOXLOOM_EXECUTOR_LIFELINE";

/**
 * Heartbeat of the executor's side of the link. Any same-machine local executor (supervised via lifeline env or started with
 * `VOXLOOM_EXECUTOR_MODE=local`, e.g. under systemd) never closes the Unix socket for missed pongs: a transient parent pause
 * must not tombstone unrelated in-flight runs, and a dead parent closes the OS socket immediately. Slow pongs are still logged.
 * Isolated / cross-boundary executors keep the default 30 s silence window.
 */
export function startLinkHeartbeat(channel: LinkChannel, environment: Readonly<Record<string, string | undefined>> = process.env): () => void {
  const sameMachine = environment[EXECUTOR_LIFELINE_ENV] === "stdin" || environment.VOXLOOM_EXECUTOR_MODE === "local";
  return sameMachine
    ? channel.startHeartbeat(SUPERVISED_HEARTBEAT_INTERVAL_MS, Number.POSITIVE_INFINITY, {
        onMissed: (missed, silenceMs) => {
          log("warn", "agent-executor", "heartbeat_slow", { missed, silenceMs });
        },
      })
    : channel.startHeartbeat(2_000);
}

/**
 * Supervised mode (personal mode, design 2026-11-14 D11): when stdin reaches EOF the executor shuts down exactly as on
 * SIGTERM (the process signals itself, so the existing handler or the default action applies). A no-op unless the
 * supervisor explicitly set {@link EXECUTOR_LIFELINE_ENV}`=stdin`; otherwise stdin is never read.
 */
export function watchExecutorLifeline(environment: Readonly<Record<string, string | undefined>> = process.env, signal: () => void = () => { process.kill(process.pid, "SIGTERM"); }): boolean {
  if (environment[EXECUTOR_LIFELINE_ENV] !== "stdin") return false;
  void (async () => {
    try {
      const reader = Bun.stdin.stream().getReader();
      for (;;) { if ((await reader.read()).done) break; }
    } catch { /* an unreadable lifeline counts as closed */ }
    signal();
  })();
  return true;
}

export async function runAgentExecutor(argv: readonly string[]): Promise<number> {
  const fatal = (code: string, exit: number): number => { process.stderr.write(`agent-executor: ${code}\n`); return exit; };
  const hostEnv = process.env.VOXLOOM_EXECUTOR_MODE === "local" && process.env.VOXLOOM_HOST_ENV === "1";
  const dwsGateEnabled = hostEnv && process.env.VOXLOOM_DWS_GATE !== "0";
  let relay: ModelRelay | null = null;
  let nativeCli: ReturnType<typeof setupExecutorNativeCli> | null = null;
  let dwsGate: ReturnType<typeof setupExecutorDwsGate> | null = null;
  let host: RuntimeHost | null = null;
  let acpRuntime: AcpExecutorRuntime | null = null;
  let workspaceBindings: ExecutorWorkspaceBindings | null = null;
  try {
    const args = parseExecutorArgs(argv);
    const secret = checkStartup(args);
    watchExecutorLifeline();
    const paths = resolvePaths(realpathSync(args["--data-dir"]), {});
    mkdirSync(paths.workspacesDir, { recursive: true, mode: 0o700 });
    workspaceBindings = new ExecutorWorkspaceBindings(paths.root);
    const sessionStore = new ExecutorSessionStore(join(paths.runtimeDataDir, "executor-sessions.json"));

    let channel: LinkChannel | null = null;
    const runs = new Map<string, RunRecord>();
    const workspaceWaiters = new Set<RunRecord>();
    const workspaceConflict = (record: RunRecord): boolean => {
      const dir = record.workspaceDir!;
      const overlaps = (other: RunRecord): boolean => other !== record && other.workspaceDir !== null &&
        (record.workspaceWrite || other.workspaceWrite) &&
        (other.workspaceDir === dir || other.workspaceDir.startsWith(`${dir}/`) || dir.startsWith(`${other.workspaceDir}/`));
      for (const other of runs.values()) if (other.workspaceActive && overlaps(other)) return true;
      for (const other of workspaceWaiters) {
        if (other === record) break;
        if (!other.cancelled && overlaps(other)) return true;
      }
      return false;
    };
    const byClient = new Map<string, RunRecord>();
    const revokedPluginClients = new Set<string>();
    /**
     * Runs this process released at their park (run.release): the Runtime run lives on, waiting for the owner, and no record
     * exists. Keyed by Runtime run id. It is what lets the parent cancel such a run by id (run.cancelParked: only ids this
     * process released itself), keeps the private session busy for everyone but the run's own continuation, and keeps the scoped
     * resources (knowledge scope, MCP mount, loop run control) that the release deliberately did not touch. Bounded, memory only.
     */
    const releasedParks = new Map<string, { runRef: string; sessionKey: string | null; knowledge: PersonalKnowledgeGrant | null; mcp: McpRunGrant | null; clientRequestIds: string[]; releasedAt: number;
      /** Names of the run's scoped catalog entries and (keyless task) its Runtime session record: both are persisted with the park. */
      scopeNames: string[]; session: RuntimeSessionRecord | null }>();
    const RELEASED_PARKS_MAX = 1024;
    // Kept across an executor restart (ids only, never a grant or token): see park-file.ts for what each field buys.
    const parkFile = new ExecutorParkFile(join(paths.runtimeDataDir, "executor-parks.json"));
    const persistParks = (): void => {
      try {
        parkFile.save([...releasedParks].map(([runtimeRunId, park]) => ({ runtimeRunId, runRef: park.runRef, sessionKey: park.sessionKey, clientRequestIds: park.clientRequestIds, releasedAt: park.releasedAt,
          scopeNames: park.scopeNames, session: park.session })));
      } catch { /* a park that cannot be persisted is answered run_unknown after a restart, as before */ }
    };
    /** Ends a released park's bookkeeping after its run was cancelled: the entry goes, its scoped catalog entries are retired (by grant, or by persisted name after an executor restart), its session is forgotten. */
    const retireParked = async (runtime: RuntimeHost, runtimeRunId: string, park: { runRef: string; sessionKey: string | null; knowledge: PersonalKnowledgeGrant | null; mcp: McpRunGrant | null; clientRequestIds: string[]; scopeNames: string[]; session: RuntimeSessionRecord | null }): Promise<void> => {
      releasedParks.delete(runtimeRunId);
      persistParks();
      try {
        if (park.knowledge !== null || park.mcp !== null) await releaseScoped(runtime, park);
        else {
          // After an executor restart only the names survive: retire them in the repository of the run's own Runtime session.
          const repositoryId = (park.sessionKey === null ? park.session : sessionStore.getRuntimeSession(`${DURABLE_SESSION_PREFIX}${park.sessionKey}`))?.repositoryId;
          if (repositoryId !== undefined) for (const name of park.scopeNames) await runtime.releaseExternalKnowledge(name, repositoryId);
        }
      } catch { /* the grant revocation on the parent is the access fence */ }
      if (park.sessionKey === null) sessionStore.forgetEphemeral(`executor:${park.runRef}`);
      for (const id of park.clientRequestIds) loopRunControl.forget(id);
    };
    for (const park of parkFile.load(Date.now())) {
      releasedParks.set(park.runtimeRunId, { runRef: park.runRef, sessionKey: park.sessionKey, knowledge: null, mcp: null, clientRequestIds: park.clientRequestIds, releasedAt: park.releasedAt,
        scopeNames: park.scopeNames, session: park.session });
      // A keyless task's Runtime session lives only in its park entry: put it back so the continuation finds the same session.
      if (park.session !== null && park.sessionKey === null) sessionStore.recordRuntimeSession(park.session);
    }
    const preparations = new Map<string, PreparedPluginRunResources>();
    const hostProcessPath = {forRun(context:{runId:string;clientRequestId:string;sessionId:string}) {
      const record=byClient.get(context.clientRequestId);
      if(!record) {if(revokedPluginClients.has(context.clientRequestId))throw Error("plugin_command_refused");return null;}
      const hasPlugin = record.pluginSnapshot !== null && record.pluginBin !== null;
      const hasDwsGate = record.dwsGateBin !== null;
      if(!hasPlugin && !hasDwsGate)return null;
      if(channel===null || channel.isClosed || record.final || record.cancelled || (record.deadlineAt !== null && record.deadlineAt<=Date.now()))throw Error(hasPlugin ? "plugin_command_refused" : "dws_gate_refused");
      if(record.runtimeRunId!==null && record.runtimeRunId!==context.runId)throw Error(hasPlugin ? "plugin_command_refused" : "dws_gate_refused");
      if(record.pluginIdentity!==null && (record.pluginIdentity.runId!==context.runId || record.pluginIdentity.clientRequestId!==context.clientRequestId || record.pluginIdentity.sessionId!==context.sessionId))throw Error(hasPlugin ? "plugin_command_refused" : "dws_gate_refused");
      record.pluginIdentity??={...context};record.runtimeRunId??=context.runId;
      if (hasPlugin) {
        record.pluginBin!.verify();
        return {prependPath:record.pluginBin!.prependPath,bindingDigest:record.pluginBin!.bindingDigest};
      }
      record.dwsGateBin!.verify();
      return { prependPath: record.dwsGateBin!.prependPath, bindingDigest: record.dwsGateBin!.bindingDigest };
    }};

    // ---- step trace (debugging only): the executor's own root never appears in a step, and an older parent without
    // `run.trace` turns sending off for the session.
    let traceSupported = true;
    const traceMasks: TraceMasks = [[paths.root, "$EXECUTOR_ROOT"]];
    const tracerFor = (runRef: string, knowledge: PersonalKnowledgeGrant | null, mcp: McpRunGrant | null): RunTracer => new RunTracer({
      masks: [...traceMasks, ...(knowledge === null ? [] : [[knowledge.token, "$KNOWLEDGE_SCOPE_TOKEN"] as const]), ...(mcp === null ? [] : [[mcp.token, "$MCP_MOUNT_TOKEN"] as const])],
      enabled: () => traceSupported && channel !== null && !channel.isClosed,
      send: async (steps: TraceWireStep[]) => {
        if (channel === null || channel.isClosed) throw new Error("link_closed");
        try { await channel.call(PARENT_METHODS.trace, { runRef, steps }, { result: linkSchemas.empty }); }
        catch (error) { if (error instanceof LinkError && error.code === "link_method_unknown") traceSupported = false; throw error; }
      },
    });
    /** Records why a run could not start or continue, and gets it to the parent before the fixed `run_failed` does. */
    const traceFailure = async (record: RunRecord, kind: string, title: string, error?: unknown): Promise<void> => {
      const code = executorErrorCode(error);
      record.tracer.note(kind, title, code === undefined ? undefined : { error: code }, "error");
      await record.tracer.flush();
    };

    const fetchToken = async (): Promise<{ token: string; url: string }> => {
      if (channel === null || channel.isClosed) throw new Error("model_token_unavailable");
      return linkSchemas.modelToken.parse(await channel.call(PARENT_METHODS.modelToken, {}, { result: linkSchemas.modelToken }));
    };
    relay = startModelRelay({ fetchToken });

    const inspections = new WeakMap<RunRecord, ReturnType<typeof registerVoxPersonalInspection>>();
    const createInspection = (supportedActionIds: readonly string[]) => registerVoxPersonalInspection({
      supportedActionIds,
      readiness: async (trusted, actionId) => {
        const record = byClient.get(trusted.clientRequestId) ?? byClient.get(trusted.originClientRequestId ?? "");
        const unknown: PersonalReadinessView = { state: "unknown", capabilityReady: false, reason: null };
        if (!record || channel === null || channel.isClosed) return { ...unknown, reason: record ? null : "personal_request_unknown" };
        try {
          return linkSchemas.readiness.parse(await channel.call(PARENT_METHODS.readiness, { runRef: record.runRef, actionId }, { result: linkSchemas.readiness })) as PersonalReadinessView;
        } catch { return unknown; }
      },
    });

    const portProxy = createPortProxy({
      channel: () => channel,
      runRefFor: (admissionRef) => (runs.has(admissionRef) ? admissionRef : null),
    });
    const machineProvider = createMachineCapabilityProvider({
      runForClientRequestId: id => byClient.get(id),
      invoke: async (runRef, operation, args, context) => {
        if (channel === null || channel.isClosed) throw new LinkError("link_closed");
        return await channel.call(PARENT_METHODS.machineInvoke, { runRef, operation, args }, {
          result: linkSchemas.machineResult, signal: context.signal, deadlineAt: context.deadlineAt,
        }) as Record<string, unknown>;
      },
    });

    const selfProvider = createSelfCapabilityProvider({
      runForClientRequestId: id => byClient.get(id),
      invoke: async (runRef, operation, args, context) => {
        if (channel === null || channel.isClosed) throw new LinkError("link_closed");
        return await invokeSelfThroughLink(channel, runRef, operation, args, context);
      },
    });

    const adminProviders = createAdminCapabilityProviders({
      runForClientRequestId: id => byClient.get(id),
      invoke: async (runRef, name, args, context) => {
        if (channel === null || channel.isClosed) throw new LinkError("link_closed");
        return await invokeAdminThroughLink(channel, runRef, name, args, context);
      },
    });

    const agentCallProvider = createAgentCallCapabilityProvider({
      runForClientRequestId: id => byClient.get(id),
      invoke: async (runRef, operation, args, context) => {
        if (channel === null || channel.isClosed) throw new LinkError("link_closed");
        return await channel.call(PARENT_METHODS.agentsInvoke, { runRef, toolCallId: context.toolCallId, operation, args }, {
          result: linkSchemas.agentsResult, signal: context.signal, deadlineAt: context.deadlineAt,
        }) as Record<string, unknown>;
      },
    });

    const agentArtifactProvider = createAgentArtifactCapabilityProvider({
      runForClientRequestId: id => byClient.get(id),
      // A chat-only run publishes inline text and JSON only: no file on this computer is ever its own.
      workspaceDirFor: runRef => { const run = runs.get(runRef); return run === undefined || run.chatOnly ? null : run.workspaceDir; },
      invoke: async (runRef, operation, args, context) => {
        if (channel === null || channel.isClosed) throw new LinkError("link_closed");
        return await channel.call(PARENT_METHODS.artifactsInvoke, { runRef, toolCallId: context.toolCallId, operation, args }, {
          result: linkSchemas.artifactsResult, signal: context.signal, deadlineAt: context.deadlineAt,
        }) as Record<string, unknown>;
      },
    });

    const loopRunControl = new inProcess.HostRunControl();
    const loopProvider = createAgentLoopCapabilityProvider({
      terminate: key => loopRunControl.terminate(key),
      runForClientRequestId: id => byClient.get(id),
      invoke: async (runRef, operation, args, context) => {
        if (channel === null || channel.isClosed) throw new LinkError("link_closed");
        return await channel.call(PARENT_METHODS.loopsInvoke, { runRef, toolCallId: context.toolCallId, operation, args }, {
          result: linkSchemas.loopsResult, signal: context.signal, deadlineAt: context.deadlineAt,
        }) as Record<string, unknown>;
      },
    });

    const taskConnectorProvider = createTaskConnectorCapabilityProvider({
      runForClientRequestId: id => byClient.get(id),
      invoke: async (runRef, operation, args, context) => {
        if (channel === null || channel.isClosed) throw new LinkError("link_closed");
        return await channel.call(PARENT_METHODS.taskConnectorInvoke, { runRef, toolCallId: context.toolCallId, operation, args }, {
          result: linkSchemas.taskConnectorResult, signal: context.signal, deadlineAt: context.deadlineAt,
        }) as Record<string, unknown>;
      },
    });

    const imagegenProvider = createImagegenCapabilityProvider({
      runForClientRequestId: id => byClient.get(id),
      invoke: async (runRef, operation, args, context) => {
        if (channel === null || channel.isClosed) throw new LinkError("link_closed");
        return await channel.call(PARENT_METHODS.imagegenInvoke, { runRef, toolCallId: context.toolCallId, operation, args }, {
          result: linkSchemas.imagegenResult, signal: context.signal, deadlineAt: context.deadlineAt,
        }) as Record<string, unknown>;
      },
    });

    const a2aInboxProvider = createA2aInboxCapabilityProvider({
      runForClientRequestId: id => byClient.get(id),
      invoke: async (runRef, operation, args, context) => {
        if (channel === null || channel.isClosed) throw new LinkError("link_closed");
        return await channel.call(PARENT_METHODS.a2aInboxInvoke, { runRef, toolCallId: context.toolCallId, operation, args }, {
          result: linkSchemas.a2aInboxResult, signal: context.signal, deadlineAt: context.deadlineAt,
        }) as Record<string, unknown>;
      },
    });

    const grantedToolsProvider = createGrantedToolsCapabilityProvider({ runForClientRequestId: id => byClient.get(id) });

    const hostCapabilities = [machineProvider, selfProvider, ...adminProviders, agentCallProvider, agentArtifactProvider, loopProvider, taskConnectorProvider, a2aInboxProvider, imagegenProvider, grantedToolsProvider];
    const acpTranscripts = new AcpTranscriptStore(join(paths.runtimeDataDir, "acp-transcripts.json"));
    acpRuntime = new AcpExecutorRuntime({ hostEnv, transcripts: acpTranscripts, hostProviders: hostCapabilities });

    const skillsPort = createHostSkillForwardingPort({
      runForRuntimeRunId: runId => [...runs.values()].find(record => !record.final && record.runtimeRunId === runId),
      invoke: async (runRef, context, operation, args, deadlineAt) => {
        if (channel === null || channel.isClosed) throw new LinkError("link_closed");
        const forward = async (forwarded: Record<string, unknown>, callId: string) => {
          if (channel === null || channel.isClosed) throw new LinkError("link_closed");
          return await channel.call(PARENT_METHODS.skillsInvoke, {
            runRef, operation, args: forwarded,
            context: { subject_id: context.subject_id, subject_revision: context.subject_revision, session_id: context.session_id, run_id: context.run_id, call_id: callId },
          }, { result: linkSchemas.skillsResult, signal: context.signal, deadlineAt }) as Record<string, unknown>;
        };
        const calls = workspaceSkillCalls(runs.get(runRef)?.workspaceDir ?? null, operation, args);
        if (calls.length === 1 && calls[0]!.name === undefined) return await forward(calls[0]!.args, context.call_id);
        return await installSkillCollection(calls, (forwarded, index) => forward(forwarded, `${context.call_id}:s${index}`));
      },
    });

    const hook = async (run: GeneralPersonalToolsRunRef): Promise<GeneralPersonalToolsRequest | null> => {
      const record = byClient.get(run.clientRequestId);
      if (!record) return null;
      record.tracer.note("personal.hook.started", "个人工具挂接开始", { personal_enabled: record.personal !== null, policy_cached: record.policy !== null, same_runtime_run: record.runtimeRunId === null || record.runtimeRunId === run.runId, deadline_expired: (record.deadlineAt !== null && record.deadlineAt <= Date.now()), deadline_remaining_ms: record.deadlineAt === null ? null : Math.max(0, record.deadlineAt - Date.now()) });
      if (record.runtimeRunId !== null && record.runtimeRunId !== run.runId) {
        record.tracer.note("personal.hook.failed", "个人工具挂接被拒绝", { reason: "runtime_run_mismatch" }, "error");
        throw new Error("personal_tools_unavailable");
      }
      record.runtimeRunId = run.runId;
      record.taskId = run.taskId;
      record.hookSeen.resolve();
      if (record.personal === null) return null;
      let inspection = inspections.get(record);
      if (inspection === undefined) {
        // The authenticated parent policy may include test/rehearsal adapters.
        // Production policies already exclude unsupported legacy actions.
        const allowed = record.personal.policyInput.allowedActionIds;
        inspection = createInspection([...PRODUCTION_PERSONAL_ACTION_IDS, ...(Array.isArray(allowed) ? allowed.filter((id): id is string => typeof id === "string") : [])]);
        inspections.set(record, inspection);
      }
      try { record.policy ??= preparePersonalActionPolicy({ policy: record.personal.policyInput as never, inspection }); }
      catch {
        record.tracer.note("personal.hook.failed", "个人工具策略准备失败", { reason: "policy_prepare_failed" }, "error");
        throw new Error("personal_tools_unavailable");
      }
      record.tracer.note("personal.hook.ready", "个人工具挂接参数已准备", { deadline_expired: (record.deadlineAt !== null && record.deadlineAt <= Date.now()), deadline_remaining_ms: record.deadlineAt === null ? null : Math.max(0, record.deadlineAt - Date.now()) });
      // prepareGeneralPersonalTools requires a finite future deadline; null wall-clock limit means unlimited.
      return { binding: { admissionRef: record.runRef }, inspection, policy: record.policy, deadlineAt: personalToolsDeadline(record.deadlineAt) };
    };

    const nativeRun = (ref: string) => {
      const direct = runs.get(ref);
      if (direct && !direct.final) return direct;
      const matches = [...runs.values()].filter(r => !r.final && r.sessionKey !== null && `s-${r.sessionKey}` === ref);
      return matches.length === 1 ? matches[0] : undefined;
    };
    nativeCli = hostEnv ? null : setupExecutorNativeCli({
      executorRoot: paths.root,
      pluginRoute: async (request,signal)=>{
        const run=runs.get(request.runRef);
        if(channel===null||channel.isClosed||!run||run.final||run.cancelled||(run.deadlineAt !== null && run.deadlineAt<=Date.now())||
          !run.pluginSnapshot?.some(e=>e.preparation?.documentsReady&&e.commandBindings.some(b=>b.id===request.bindingId)))throw Error("plugin_command_refused");
        run.pluginBin!.verify();
        return pluginCommandResultSchema.parse(await channel.call(PARENT_METHODS.pluginExecute,request,{result:pluginCommandResultSchema,signal,deadlineAt:run.deadlineAt}));
      },
      hasRun: (runRef: string) => nativeRun(runRef) !== undefined,
      route: async (request: NativeCliRouteRequest, signal: AbortSignal) => {
        if (channel === null || channel.isClosed) throw new Error("native_cli_link_closed");
        const run = nativeRun(request.runRef);
        if (!run) throw new Error("native_cli_run_unknown");
        if(run.pluginSnapshot!==null)throw Error("plugin_command_refused");
        return linkSchemas.nativeCliResult.parse(await channel.call(PARENT_METHODS.nativeCli, { ...request, runRef: run.runRef }, { result: linkSchemas.nativeCliResult, signal }));
      },
    });
    dwsGate = dwsGateEnabled ? setupExecutorDwsGate({
      executorRoot: paths.root,
      hasRun: (runRef: string) => nativeRun(runRef) !== undefined,
      dwsGateRoute: async (request, signal) => {
        if (channel === null || channel.isClosed) throw new Error("native_cli_link_closed");
        const run = nativeRun(request.runRef);
        if (!run || run.final || run.cancelled || (run.deadlineAt !== null && run.deadlineAt <= Date.now())) throw new Error("native_cli_run_unknown");
        run.dwsGateBin?.verify();
        return linkSchemas.nativeCliResult.parse(await channel.call(
          PARENT_METHODS.dwsGate,
          { runRef: run.runRef, argv: request.argv, ...(request.stdinBase64 === undefined ? {} : { stdinBase64: request.stdinBase64 }) },
          { result: linkSchemas.nativeCliResult, signal },
        ));
      },
    }) : null;

    // The Runtime starts after the link is up and the model config is written (below); link handlers wait for it.
    const hostReady = Promise.withResolvers<RuntimeHost>();
    hostReady.promise.catch(() => {});
    const runtimeFor = (): Promise<RuntimeHost> => bounded(hostReady.promise, RUNTIME_START_WAIT_MS).catch(() => { throw new Error("run_failed"); });

    // Retire the run-scoped Runtime entries this run created (knowledge scope and MCP mount); the parent's grant revocation is the access fence.
    const releaseScoped = async (host: RuntimeHost, record: Pick<RunRecord, "knowledge" | "mcp">): Promise<void> => {
      if (record.knowledge !== null) await host.releaseExternalKnowledge(record.knowledge.serverId);
      if (record.mcp !== null) await host.releaseExternalKnowledge(mcpMountServerName(record.mcp));
    };

    // ---- skill delivery (K3): every ref in the authenticated dispatch record is fetched into skill-cache/<digest>/<name>
    const skillCache: SkillCache = createSkillCache({
      cacheRoot: join(paths.root, "skill-cache"),
      fetchPage: async (ref, cursor, runRef) => {
        if (channel === null || channel.isClosed) throw new SkillFetchError("skill_fetch_failed");
        try { return linkSchemas.skillFetchResult.parse(await channel.call(PARENT_METHODS.skillsFetch, { runRef, digest: ref.digest, name: ref.name, cursor }, { result: linkSchemas.skillFetchResult })); }
        catch (error) { throw new SkillFetchError((error as { code?: string }).code === "skill_fetch_denied" ? "skill_fetch_denied" : "skill_fetch_failed"); }
      },
    });
    const resolveSkills = async (record: RunRecord): Promise<void> => {
      if (record.skillScope === null || record.skillRoots !== null) return;
      const roots: string[] = [];
      for (const ref of [...record.skillScope.agent, ...record.skillScope.extra]) {
        const root = await skillCache.ensure({ name: ref.name, digest: ref.digest }, record.runRef,
          outcome => record.tracer.note("skills.fetch", `Skill ${outcome.name}：${outcome.cache === "hit" ? "缓存命中" : "已从宿主取回"}`, { ...outcome }));
        if (!roots.includes(root)) roots.push(root);
      }
      record.skillRoots = roots;
    };

    // ---- run management
    const sanitize = (raw: Record<string, unknown>, record: RunRecord): GenericRunInput => {
      const input: Record<string, unknown> = { ...raw };
      for (const key of FORBIDDEN_INPUT) delete input[key];
      // textGuards arrives only from the authenticated parent link (installation record); normalise to the five booleans.
      if (input.textGuards !== undefined) input.textGuards = parseTextGuards(input.textGuards);
      if (typeof input.correlationId !== "string" || input.correlationId === "" || typeof input.modelId !== "string" || typeof input.message !== "string") {
        throw new Error("run_failed");
      }
      if(record.pluginResources!==null) {
        input.pluginResources=record.pluginResources;
        const aliases=record.pluginSnapshot!.flatMap(e=>e.commandBindings.map(b=>b.alias));
        if(aliases.length)appendInstruction(input as unknown as InstructionCarrier,"plugin_aliases",`Prepared plugin command aliases for this run: ${aliases.join(", ")}. Use these through the command tool; host authorization is checked on every invocation.`);
      }
      if (record.skillScope !== null && record.skillRoots !== null) {
        // Agent-selected skills ride the same cache roots: the Runtime would otherwise resolve them in the executor's own (empty) agent store.
        // Names stay visible to the model through the awareness the parent wrote plus the "agent" refs RuntimeHost lists.
        input.skills = [];
        input.extraSkillScope = {
          refs: [
            ...record.skillScope.agent.map(ref => ({ ...ref, origin: "agent" as const, owner: { kind: "platform" as const } })),
            ...record.skillScope.extra,
          ],
          roots: [...record.skillRoots],
        };
      }
      if (record.chatOnly) input.knowloomKbs = [];
      else if (record.knowledge === null) {
        if (input.knowloomKbs !== undefined && (!Array.isArray(input.knowloomKbs) || input.knowloomKbs.length > 0)) throw new Error("run_failed");
        input.knowloomKbs = [];
      } else {
        input.externalKnowledge = record.knowledge;
        input.knowloomKbs = [...record.knowledge.kbIds];
      }
      // A run without a local workspace cannot mount MCP servers in the Runtime: it reaches them through granted_tools (below).
      if (record.mcp !== null && !record.chatOnly) {
        input.externalMcp = record.mcp;
        appendInstruction(input as unknown as InstructionCarrier, "mcp_mount", mcpMountInstruction(record.mcp));
      }
      // A continuation is stamped with the identity the Runtime run was created with, not this dispatch's own.
      const stampClientId = record.continuation?.clientRequestId ?? `voxloom:${input.correlationId}`;
      const stampRevision = record.continuation?.instructionRevision ?? (typeof input.instructionRevision === "number" ? input.instructionRevision : 0);
      if (record.continuation !== null) { input.allowQuestionReply = true; input.requireQuestionContinuation = true; }
      // Step 3: the parent's validated instruction (never raw input) settles the parked call; the Runtime run's own client id travels with it.
      if (record.continuation?.personalAuthority !== undefined) input.personalAuthority = { ...record.continuation.personalAuthority, clientRequestId: record.continuation.clientRequestId } as never;
      record.machineBinding ??= machineBindingForDispatch({
        enabled: record.machinesEnabled, personal: record.personal, clientRequestId: stampClientId,
        instructionRevision: stampRevision,
      });
      record.selfBinding ??= selfBindingForDispatch({
        enabled: record.selfEnabled, personal: record.personal, clientRequestId: stampClientId,
        instructionRevision: stampRevision, memory: record.selfMemoryEnabled === true,
        background: record.selfBackgroundEnabled !== false,
      });
      record.adminBinding ??= adminBindingForDispatch({
        enabled: record.adminEnabled, operator: record.adminOperatorEnabled, personal: record.personal, clientRequestId: stampClientId,
        instructionRevision: stampRevision,
      });
      record.agentsBinding ??= agentCallBindingForDispatch({
        enabled: record.agentsEnabled, personal: record.personal, clientRequestId: stampClientId,
        instructionRevision: stampRevision,
      });
      record.artifactsBinding ??= agentArtifactBindingForDispatch({
        enabled: record.artifactsEnabled, personal: record.personal, clientRequestId: stampClientId,
        instructionRevision: stampRevision,
      });
      record.loopBinding ??= agentLoopBindingForDispatch({ enabled: record.loopEnabled, personal: record.personal, clientRequestId: stampClientId, instructionRevision: stampRevision });
      record.taskConnectorBinding ??= taskConnectorBindingForDispatch({ enabled: record.taskConnectorEnabled, personal: record.personal, clientRequestId: stampClientId, instructionRevision: stampRevision });
      record.a2aInboxBinding ??= a2aInboxBindingForDispatch({ enabled: record.a2aInboxEnabled, personal: record.personal, clientRequestId: stampClientId, instructionRevision: stampRevision });
      record.imagegenBinding ??= imagegenBindingForDispatch({ enabled: record.imagegenEnabled, personal: record.personal, clientRequestId: stampClientId, instructionRevision: stampRevision });
      record.grantedToolsBinding ??= grantedToolsBindingForDispatch({ enabled: record.chatOnly && (record.mcp !== null || record.knowledge !== null), personal: record.personal, clientRequestId: stampClientId, instructionRevision: stampRevision });
      // The skill-management identity is the run's own Agent; set here after the raw input was stripped, never accepted from it.
      const skillBinding = hostSkillBindingForDispatch({ enabled: record.skillsEnabled, personal: record.personal, agentId: input.agentId, instructionRevision: record.continuation?.instructionRevision ?? input.instructionRevision });
      if (skillBinding !== null) input.hostSkillBinding = skillBinding;
      // Both providers share one subject, so their grants merge into the single binding the Runtime accepts.
      const bindings = [record.machineBinding, record.selfBinding, record.adminBinding, record.agentsBinding, record.artifactsBinding, record.loopBinding, record.taskConnectorBinding, record.a2aInboxBinding, record.imagegenBinding, record.grantedToolsBinding].filter(binding => binding !== null);
      if (bindings.length > 0) {
        input.hostCapabilityBinding = { ...bindings[0]!, grants: bindings.flatMap(binding => binding.grants) };
        if (!Array.isArray(input.instructions)) throw new Error("run_failed");
        const carrier = input as unknown as InstructionCarrier;
        if (record.machineBinding !== null) appendInstruction(carrier, "machines", hostEnv ? HOST_ENV_MACHINE_INSTRUCTION : MACHINE_INSTRUCTION);
        if (record.selfBinding !== null) appendInstruction(carrier, "agent_self", SELF_INSTRUCTION);
        if (record.adminBinding !== null) appendInstruction(carrier, "voxloom_admin", ADMIN_INSTRUCTION);
        if (record.agentsBinding !== null) appendInstruction(carrier, "agent_call", AGENT_CALL_INSTRUCTION);
        if (record.artifactsBinding !== null) appendInstruction(carrier, "agent_artifacts", AGENT_ARTIFACT_INSTRUCTION);
        if (record.a2aInboxBinding !== null) appendInstruction(carrier, "a2a_inbox", A2A_INBOX_INSTRUCTION);
        if (record.imagegenBinding !== null) appendInstruction(carrier, "imagegen", IMAGEGEN_INSTRUCTION);
        if (record.grantedToolsBinding !== null) appendInstruction(carrier, "granted_tools", grantedToolsInstruction(record.mcp, record.knowledge));
      }
      // The parent gates this on real bridge availability; without it the native CLIs are simply not advertised.
      if (record.nativeCliGuidance !== null) {
        appendInstruction(input as unknown as InstructionCarrier, "native_cli_guidance", record.nativeCliGuidance);
      }
      // A session key (dispatch-level only) selects a stable directory/scope; otherwise everything is per run.
      const leaf = record.sessionKey === null ? record.runRef : `s-${record.sessionKey}`;
      const priorSession = record.sessionKey === null ? null : sessionStore.getRuntimeSession(`${DURABLE_SESSION_PREFIX}${record.sessionKey}`);
      const digest = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
      const legacyReadRoot = join(paths.workspacesDir, "personal", leaf, "runtime-root");
      let canonicalLegacyReadRoot = legacyReadRoot;
      try { canonicalLegacyReadRoot = realpathSync(legacyReadRoot); } catch { /* Missing proven legacy state must fail closed in resolve. */ }
      const legacyReadOnly = priorSession !== null && priorSession.requestedCapabilitiesDigest === digest(JSON.stringify(["read"])) &&
        [legacyReadRoot, canonicalLegacyReadRoot].some(root => priorSession.repositoryRootDigest === digest(identityPath(root)));
      const binding = record.workspace === null ? null : workspaceBindings!.resolve(record.workspace, record.sessionKey, { legacyReadOnly });
      const dir = binding?.path ?? join(paths.workspacesDir, record.kind, leaf);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const st = lstatSync(dir);
      if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("run_failed");
      chmodSync(dir, 0o700);
      const base: Record<string, unknown> = { ...input, workspaceId: binding?.workspaceId ?? `${record.kind}-${leaf}`, sessionScopeId: record.sessionKey === null ? `executor:${record.runRef}` : `${DURABLE_SESSION_PREFIX}${record.sessionKey}` };
      if (record.privateModel !== null) {
        base.modelId = `private:${record.runRef}`;
      }
      if (record.backupPrivateModel !== null) base.backupModelId = `private:${record.runRef}:backup`;
      // Write is granted only to a personal run dispatched through the link (the parent decided it at dispatch time and
      // asks for exactly read+write); everything else, including every general run, is forced read-only. A write
      // Runtime session cannot use an assistant allocation root, so the executor-owned per-run directory becomes the
      // repository root instead; the parent never names it.
      const wantsWrite = !record.chatOnly && record.personal !== null && JSON.stringify(raw.requestedCapabilities) === JSON.stringify(["read", "write"]);
      // The model's relative paths resolve against the Runtime's root: `<dir>/runtime-root` for an allocation (read-only)
      // session, the directory itself when it is the repository root of a write session. agent_artifacts uses the same root.
      const selectedRoot = realpathSync(dir);
      record.workspaceDir = wantsWrite || binding !== null ? selectedRoot : join(selectedRoot, "runtime-root");
      record.workspaceWrite = wantsWrite;
      // Runtime's read tools accept absolute paths, so a read-only workspace still shows the whole computer: a chat-only run gets no workspace.
      if (record.chatOnly) return { ...base, requestedCapabilities: ["read"], localWorkspace: false } as unknown as GenericRunInput;
      if (!wantsWrite && binding !== null) return { ...base, requestedCapabilities: ["read"], repositoryRoot: selectedRoot } as unknown as GenericRunInput;
      if (!wantsWrite) return { ...base, requestedCapabilities: ["read"], workspaceRoot: dir } as unknown as GenericRunInput;
      return { ...base, requestedCapabilities: ["read", "write"], repositoryRoot: selectedRoot } as unknown as GenericRunInput;
    };

    const execute = async (record: RunRecord, raw: Record<string, unknown>): Promise<{ runtimeRunId: string; taskId: string }> => {
      if(record.cancelled || record.workspaceActive || workspaceWaiters.has(record))throw new Error("run_failed");
      const version=++record.executionVersion;
      let executionStarted = false;
      let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const isAcp = typeof raw.modelId === "string" && isAcpModelId(raw.modelId);
        record.isAcp = isAcp;
        if (isAcp && record.chatOnly) {
          await traceFailure(record, "executor.chat_only_model_refused", "只能对话的运行不能使用本机编码 CLI 模型");
          throw new Error("run_failed");
        }
        let runtime: RuntimeHost | null = null;
        if (!isAcp) {
          try { runtime = await bounded(hostReady.promise, RUNTIME_START_WAIT_MS); }
          catch (error) { await traceFailure(record, "executor.runtime_unavailable", "执行服务内的 Runtime 未能启动", error); throw new Error("run_failed"); }
        }
        try { await resolveSkills(record); }
        catch (error) {
          await traceFailure(record, "executor.skill_fetch_failed", "执行服务未能取得本次运行的 Skill", error);
          throw new Error("run_failed");
        }
        if(record.cancelled || record.executionVersion!==version)throw new Error("run_failed");
        let input: GenericRunInput;
        try { input = reconcileInstructionBlocks(sanitize(raw, record)); }
        catch (error) { await traceFailure(record, "executor.input_rejected", "执行服务拒绝了运行输入", error); throw new Error("run_failed"); }
        if (workspaceConflict(record)) {
          const source = (raw.telemetry as { source?: unknown } | null | undefined)?.source;
          const now = Date.now();
          const waitUntil = Math.min(record.deadlineAt ?? Infinity, now + WORKSPACE_WAIT_MS);
          const mayWait = (source === "routine" || source === "schedule") && waitUntil - now >= 1_000;
          if (mayWait) {
            workspaceWaiters.add(record);
            try {
              record.tracer.note("executor.workspace_wait", "该工作区正被另一次运行使用，等待其结束后开始", { wait_ms: waitUntil - now });
              while (!record.cancelled && record.executionVersion === version && workspaceConflict(record) && Date.now() < waitUntil) await sleep(200);
            } finally {
              workspaceWaiters.delete(record);
            }
            if (record.cancelled || record.executionVersion !== version) throw new Error("run_failed");
          }
          if (!mayWait || Date.now() >= waitUntil) {
            await traceFailure(record, "executor.workspace_busy", "该工作区已有运行正在使用，请在其结束后重试");
            throw new Error("run_failed");
          }
        }
        record.workspaceActive = true;
        record.tracer.note("executor.run.accepted", record.current === null ? "执行服务已接收运行" : "执行服务继续运行（收到回复）", {
          kind: record.kind, capabilities: input.requestedCapabilities, model: input.modelId, private_model: record.privateModel !== null,
          max_wall_seconds: (input.limits as { max_wall_seconds?: unknown } | undefined)?.max_wall_seconds,
        });
        const clientRequestId = `voxloom:${input.correlationId}`;
        const existing = byClient.get(clientRequestId);
        if (existing !== undefined && existing !== record) throw new Error("run_failed");
        const baseId = record.continuation?.clientRequestId;
        const baseHolder = baseId === undefined ? undefined : byClient.get(baseId);
        if (baseHolder !== undefined && baseHolder !== record) throw new Error("run_failed");
        record.clientRequestIds.add(clientRequestId);
        byClient.set(clientRequestId, record);
        if (baseId !== undefined) { record.clientRequestIds.add(baseId); byClient.set(baseId, record); }
        record.parkedVersion = null;
        record.hookSeen = Promise.withResolvers<void>();
        record.final = false;
        const wallSeconds = (input.limits as { max_wall_seconds?: unknown } | undefined)?.max_wall_seconds;
        const wallDeadline = typeof wallSeconds === "number" && Number.isFinite(wallSeconds) && wallSeconds > 0 ? Date.now() + wallSeconds * 1000 : null;
        const watchdogAt = record.deadlineAt === null ? wallDeadline : wallDeadline === null ? record.deadlineAt : Math.min(record.deadlineAt, wallDeadline);
        if (watchdogAt !== null) {
          watchdogTimer = setTimeout(() => {
            record.cancelled = true;
            record.tracer.note("executor.run.deadline_exceeded", "运行超出时限，执行服务强制终结", { deadline_at: watchdogAt, runtime_run_id: record.runtimeRunId }, "warn");
            void record.tracer.flush();
            if (isAcp) record.acpAbort?.abort();
            const runtimeRunId = record.runtimeRunId;
            if (runtimeRunId !== null) {
              if (isAcp) void acpRuntime?.cancelRun(runtimeRunId).catch(() => {});
              else void runtime?.cancelCodingTask({ runtimeRunId, operationId: `executor-deadline:${record.runRef}` }).catch(() => {});
            }
          }, Math.max(1, watchdogAt - Date.now()));
          (watchdogTimer as { unref?: () => void }).unref?.();
        }
        const stampedRound = raw.runRound;
        const runRound = typeof stampedRound === "number" && Number.isInteger(stampedRound) && stampedRound >= 1 ? stampedRound : 1;
        const events = new RunEventSender({
          runRound,
          send: (batch, options) => {
            if (channel === null || channel.isClosed) throw new LinkError("link_closed");
            return channel.call(PARENT_METHODS.events, { runRef: record.runRef, ...batch }, { ...options, result: linkSchemas.empty });
          },
          onLoss: loss => {
            record.tracer.note("executor.events.lost", "运行事件无法确认，进度流已停止", {
              reason_code: loss.reasonCode, run_round: loss.runRound, batch_seq: loss.batchSeq,
            }, "warn");
            process.stderr.write("agent-executor: run_event_delivery_lost\n");
          },
        });
        const started = Promise.withResolvers<string>();
        if(record.cancelled || record.executionVersion!==version)throw new Error("run_failed");
        const acpAbort = isAcp ? new AbortController() : null;
        record.acpAbort = acpAbort;
        const execution = isAcp
          ? acpRuntime!.run({
            input,
            workspaceDir: record.workspaceDir!,
            wantsWrite: record.workspaceWrite,
            clientRequestId,
            originClientRequestId: baseId,
            deadlineAt: record.deadlineAt,
            ...(acpAbort === null ? {} : { signal: acpAbort.signal }),
            dwsGatePrependPath: record.dwsGateBin?.prependPath ?? null,
            externalMcp: record.mcp,
            externalKnowledge: record.knowledge,
          }, {
            onStarted: async ({ runtimeRunId, runtimeSessionId }) => {
              if (record.runtimeRunId !== null && record.runtimeRunId !== runtimeRunId) { started.reject(new Error("run_failed")); throw new Error("run_failed"); }
              record.runtimeRunId = runtimeRunId;
              record.taskId = runtimeRunId;
              if (record.personal !== null) {
                await portProxy.bindRun(
                  { admissionRef: record.runRef },
                  { runtimeRunId, executionRunId: runtimeSessionId, signal: AbortSignal.timeout(10_000) },
                );
              }
              record.hookSeen.resolve();
              started.resolve(runtimeRunId);
              if (record.cancelled) {
                try { await acpRuntime!.cancelRun(runtimeRunId); } catch { /* best effort */ }
              }
            },
            onOutput: async (event) => { await events.send(projectOutputEvent(event)); },
            onEvent: (event) => { record.tracer.event(event); void events.send(projectRunEnvelope(event)); },
          })
          : runtime!.run(input, {
            onStarted: async ({ runtimeRunId, runtimeSessionId, pluginResourceDigest }) => {
              if(record.pluginIdentity!==null && (record.pluginIdentity.runId!==runtimeRunId || record.pluginIdentity.sessionId!==runtimeSessionId)) throw Error("run_failed");
              if(record.pluginResources!==null) {
                if(!pluginResourceDigest || (record.pluginResourceDigest!==null&&record.pluginResourceDigest!==pluginResourceDigest))throw Error("run_failed");
                record.pluginResourceDigest=pluginResourceDigest;
              }
              if (record.runtimeRunId !== null && record.runtimeRunId !== runtimeRunId) { started.reject(new Error("run_failed")); throw new Error("run_failed"); }
              record.runtimeRunId = runtimeRunId;
              started.resolve(runtimeRunId);
              // A failed dispatch can time out before this identity becomes known.
              // Cancel that exact late-starting run while retaining its lease until settlement.
              if (record.cancelled) {
                try { await runtime!.cancelCodingTask({ runtimeRunId, operationId: `executor-cancel:${record.runRef}` }); }
                catch { /* Keep observing the original execution; a failed cancel is not closure. */ }
              }
            },
            onOutput: async (event) => { await events.send(projectOutputEvent(event)); },
            onFollowupRouted: async (route: FollowupRoute) => {
              for (let attempt = 0; ; attempt++) {
                try {
                  if (channel === null || channel.isClosed) throw new LinkError("link_closed");
                  await channel.call(PARENT_METHODS.followupRouted, { runRef: record.runRef, route }, { result: linkSchemas.empty, deadlineAt: Date.now() + 2_000 });
                  return;
                } catch (error) {
                  if (attempt >= 3 || record.cancelled) {
                    // Receipt delivery is a projection, not execution truth.
                    // The parent's durable ledger can poll Runtime after reconnect.
                    process.stderr.write("agent-executor: followup_receipt_delivery_unconfirmed\n");
                    return;
                  }
                  await Bun.sleep(50 * (2 ** attempt));
                }
              }
            },
            onEvent: (event) => { record.tracer.event(event); void events.send(projectRunEnvelope(event)); },
          });
        executionStarted = true;
        let rejected = false;
        let startFailure = "run_failed";
        // The trace reaches the parent before the result does: `run.await` answers only after this settles.
        const settled: Promise<Settled> = execution.then(async (result) => {
          // Revoke before any producer/trace drain; waiting executions retain the same binding.
          record.final=result.waitingForInput!==true && !result.status.startsWith("waiting_");
          await events.flush();
          if (!events.legacyParent && (result.resultText?.length ?? 0) > MAX_RESULT_TEXT) events.markLost();
          const waiting = result.waitingForInput === true ? result.waitingStatus ?? "waiting" : null;
          record.tracer.note("executor.run.settled", waiting !== null ? `运行已挂起（${waiting}）` : `运行结束（${result.status}）`,
            { status: result.status, ...(waiting === null ? {} : { waiting_status: waiting }), ...(result.errorText ? { error: result.errorText } : {}) },
            waiting !== null || result.status === "partial" ? "warn" : result.status === "completed" ? "info" : "error");
          await record.tracer.flush();
          record.final = waiting === null && !result.status.startsWith("waiting_");
          if (record.final && runtime !== null) await releaseScoped(runtime, record);
          else if (result.waitingForInput === true && (result.waitingStatus === "waiting_user" || result.waitingStatus === "waiting_personal_authority") && record.executionVersion === version) record.parkedVersion = version;
          // C1e-2: a continuation the Runtime refused because a frozen run-scoped server no longer matches (a changed tool surface, or a pin
          // admitted before run-scoped pins relaxed) fails AFTER the run started; the parent is told apart from any other failure.
          const failureCode = record.continuation !== null && result.status === "failed" && /Selected MCP scope is invalid or unavailable/.test(result.errorText ?? "")
            ? "park_scope_revoked" as const : undefined;
          return { ok: true as const, result, legacyParent: events.legacyParent,
            ...(events.deliveryLoss === undefined ? {} : { eventDelivery: events.deliveryLoss }),
            ...(failureCode === undefined ? {} : { failureCode }) };
        }, async (error) => {
          rejected = true;
          if(error instanceof Error && error.message === "plugin_skill_conflict") startFailure = "plugin_namespace_conflict";
          // C1e-2: a continuation whose frozen run-scoped servers could not all be restored is told apart from any other start failure.
          const startCode = (error as { code?: unknown } | null)?.code;
          if (startCode === "park_scope_revoked" || startCode === "park_scope_pinned_before_upgrade") startFailure = startCode;
          record.final = true;
          if (runtime !== null) await releaseScoped(runtime, record);
          await events.flush();
          await traceFailure(record, "executor.run.rejected", "运行在执行服务内异常结束", error);
          return { ok: false as const };
        }).finally(() => {
          // Tool work and producer drains are quiescent, including a parked question.
          // An old promise must never release a newer execution's lease.
          if (watchdogTimer !== undefined) clearTimeout(watchdogTimer);
          if (record.executionVersion === version && record.currentVersion === version) record.workspaceActive = false;
        });
        record.current = settled;record.currentVersion=version;
        void settled.then((value) => { if (!value.ok) started.reject(new Error(startFailure)); });
        started.promise.catch(() => {});
        const startWaitMs = isAcp ? ACP_START_WAIT_MS : RUNTIME_START_WAIT_MS;
        let runtimeRunId: string;
        try { runtimeRunId = await bounded(started.promise, startWaitMs); }
        catch {
          // A rejected run has already said why; only a run that is still pending here actually timed out.
          if (!rejected) {
            if (isAcp) acpAbort?.abort();
            await traceFailure(record, "executor.run.start_failed", `Runtime 未能在 ${startWaitMs / 1000} 秒内开始运行`);
          }
          throw new Error(startFailure);
        }
        await Promise.race([record.hookSeen.promise, settled, sleep(HOOK_WAIT_MS)]);
        return { runtimeRunId, taskId: record.taskId ?? runtimeRunId };
      } catch (error) {
        if (watchdogTimer !== undefined) clearTimeout(watchdogTimer);
        // Preparation failures have no Runtime promise to release the reservation.
        // Once execution starts, retain it until that execution actually settles.
        if (!executionStarted && record.executionVersion === version) record.workspaceActive = false;
        throw error;
      }
    };

    const find = (runRef: string): RunRecord => {
      const record = runs.get(runRef);
      if (!record) throw new Error("run_unknown");
      return record;
    };

    /** Forget a run that reached a final state, so `runs` and `byClient` stay bounded by live runs. */
    const prune = (record: RunRecord, options: { parked?: boolean } = {}): void => {
      if (record.backupPrivateModel !== null) unregisterPrivateModel(paths, `${record.runRef}:backup`);
      if (record.privateModel !== null) {
        unregisterPrivateModel(paths, record.runRef);
      }
      if (runs.get(record.runRef) === record) runs.delete(record.runRef);
      // A keyless run's Runtime session (memory only) ends with the run; a parked release keeps it (it goes into the park entry).
      if (options.parked !== true && record.sessionKey === null && ![...releasedParks.values()].some(park => park.runRef === record.runRef)) sessionStore.forgetEphemeral(`executor:${record.runRef}`);
      // A parked release keeps the run alive in the Runtime: its loop run control (closed / unverified-effect state) and its plugin
      // client ids must survive until the run really ends, so neither is forgotten nor revoked here.
      for (const id of record.clientRequestIds) { if (options.parked !== true) loopRunControl.forget(id); if (byClient.get(id) === record) { if(record.pluginSnapshot!==null && options.parked !== true)revokedPluginClients.add(id); byClient.delete(id); } }
    };
    const pruneSoon = (record: RunRecord): void => {
      const timer = setTimeout(() => prune(record), FINAL_RUN_GRACE_MS);
      (timer as { unref?: () => void }).unref?.();
    };

    // Link loss cancels every Runtime run this process still knows. A run parked on a question is expected to have been
    // released (run.release) by the parent when it parked, so none is left here; a parked record that still exists
    // (an old parent, or release not yet confirmed) is cancelled like any other.
    const cancelAll = async (): Promise<void> => {
      for (const record of runs.values()) {
        record.cancelled = true;
        if (record.backupPrivateModel !== null) unregisterPrivateModel(paths, `${record.runRef}:backup`);
        if (record.privateModel !== null) unregisterPrivateModel(paths, record.runRef);
      }
      const runtime = host;
      await Promise.race([sleep(2_000), Promise.allSettled([...runs.values()].map(async (record) => {
        if (record.isAcp) {
          record.acpAbort?.abort();
          if (record.runtimeRunId !== null) await acpRuntime?.cancelRun(record.runtimeRunId);
          return;
        }
        if (record.runtimeRunId === null) return;
        if (runtime === null) return;
        await runtime.cancelCodingTask({ runtimeRunId: record.runtimeRunId, operationId: `executor-cancel:${record.runRef}` });
      }))]);
    };

    // ---- link
    // Built once per connection attempt: `onClose` is that connection's own one-shot "lost" signal and `adopt` receives
    // the new channel (the first connection adopts it into `channel` at once; a reconnect adopts it only after `ready`).
    const makeHandlers = (onClose: () => void, adopt: (created: LinkChannel) => void) => bunLinkSocketHandlers((transport) => {
      const created = new LinkChannel({ side: "client", secret, transport, maxQueuedWriteBytes:MAX_FRAME_BYTES+4, onClose:code=>{process.stderr.write(`agent-executor: link_closed at=${new Date().toISOString()} code=${code}\n`);onClose();} });
      const codes = [...EXECUTOR_HANDLER_CODES];
      created.register(EXECUTOR_METHODS.eventSupport, {
        params: linkSchemas.empty, result: linkSchemas.eventSupport, codes: [], handler: () => ({ supported: true as const }),
      });
      created.register(EXECUTOR_METHODS.followupSupport, {
        params: linkSchemas.empty, result: linkSchemas.followupSupport, codes: [],
        handler: async () => ({ supported: (await runtimeFor()).conversationFollowupsSupported }),
      });
      created.register(EXECUTOR_METHODS.recoverFollowup, {
        params: linkSchemas.followupRecoveryParams, result: linkSchemas.followupReceipt, codes,
        async handler(p) {
          // Only the authenticated parent owns this endpoint; no capability
          // exposes it to model tools. The parent verifies durable task/root
          // ownership. Runtime performs a read-only immutable source lookup,
          // even when this process no longer retains the original RunRecord.
          return (await runtimeFor()).recoverFollowup(p.runtimeRunId, p.followup);
        },
      });
      created.register(EXECUTOR_METHODS.classifyRetainedFollowup, {
        params: linkSchemas.followupRecoveryParams, result: linkSchemas.followupReceipt, codes,
        async handler(p) {
          const runtime = await runtimeFor();
          if (!runtime.conversationFollowupsSupported) return { status: "unsupported" as const, followupId: p.followup.id };
          try {
            return { status: "accepted" as const, followupId: p.followup.id,
              route: await runtime.classifyRetainedFollowup(p.runtimeRunId, p.followup) };
          } catch (error) {
            if (error instanceof Error && error.message === "followup_model_unavailable") {
              return { status: "unsupported" as const, followupId: p.followup.id };
            }
            throw error;
          }
        },
      });
      created.register(EXECUTOR_METHODS.steerDirect, {
        params: linkSchemas.steerDirectParams, result: linkSchemas.steerDirectResult, codes,
        async handler(p) {
          const record = find(p.runRef);
          if (record.cancelled || record.final || record.runtimeRunId === null) return "deferred" as const;
          if (record.isAcp) {
            return acpRuntime?.steerDirect(record.runtimeRunId, p.message) ? "accepted" as const : "deferred" as const;
          }
          return await (await runtimeFor()).steerDirect(record.runtimeRunId, p.message) ? "accepted" as const : "deferred" as const;
        },
      });
      created.register(EXECUTOR_METHODS.steer, {
        params: linkSchemas.followupParams, result: linkSchemas.followupReceipt, codes,
        async handler(p) {
          const record = find(p.runRef);
          // Closed/cancelled runs can still own an already-consumed source.
          // Runtime checks its immutable receipt before rejecting a new input.
          if (record.isAcp) return { status: "unsupported" as const, followupId: p.followup.id };
          if (record.runtimeRunId === null) return { status: "deferred" as const, followupId: p.followup.id };
          return (await runtimeFor()).steerRun(record.runtimeRunId, p.followup);
        },
      });
      created.register(EXECUTOR_METHODS.classifyFollowup, {
        params: linkSchemas.followupParams, result: linkSchemas.followupReceipt, codes,
        async handler(p) {
          const record = find(p.runRef);
          if (record.isAcp) return { status: "unsupported" as const, followupId: p.followup.id };
          if (record.cancelled || record.final || record.runtimeRunId === null) return { status: "deferred" as const, followupId: p.followup.id };
          const runtime = await runtimeFor();
          if (!runtime.conversationFollowupsSupported) return { status: "unsupported" as const, followupId: p.followup.id };
          try { return { status: "accepted" as const, followupId: p.followup.id, route: await runtime.classifyPausedFollowup(record.runtimeRunId, p.followup) }; }
          catch (error) {
            if (error instanceof Error && error.message === "followup_target_changed") return { status: "deferred" as const, followupId: p.followup.id };
            if (error instanceof Error && error.message === "followup_model_unavailable") return { status: "unsupported" as const, followupId: p.followup.id };
            throw new Error("run_failed");
          }
        },
      });
      created.register(EXECUTOR_METHODS.pluginSupport, {
        params:pluginSupportParamsSchema,result:pluginSupportResultSchema,codes:["plugin_unsupported"],
        async handler(){if(!(await runtimeFor()).pluginCommandsSupported)throw Error("plugin_unsupported");return {resourceProtocol:1 as const,commandProtocol:1 as const};},
      });
      created.register(EXECUTOR_METHODS.pluginPrepare, {
        params:pluginPrepareParamsSchema,result:pluginPrepareResultSchema,codes:["plugin_preparation_invalid","plugin_namespace_conflict"],
        async handler(p,ctx){
          try {
            if(!(await runtimeFor()).pluginCommandsSupported || preparations.has(p.preparationId) || preparations.size>=128)throw Error("plugin_preparation_invalid");
            const result=await preparePluginResources({root:join(paths.root,"plugin-resources"),preparationId:p.preparationId,packages:p.packages});
            if(ctx.signal.aborted || created.isClosed)throw Error("plugin_preparation_invalid");
            preparations.set(p.preparationId,{...result,transfers:p.packages});return result.receipts;
          }catch(error){throw Error(error instanceof Error&&error.message==="plugin_skill_conflict"?"plugin_namespace_conflict":"plugin_preparation_invalid");}
        },
      });
      created.register(EXECUTOR_METHODS.seedWorkspace, {
        params: linkSchemas.workspaceSeedParams, result: linkSchemas.workspaceSeedResult, codes,
        handler(p) {
          if (workspaceBindings === null) throw new Error("run_failed");
          // `from` must already be bound (the creating run); `to` is allocated here so the schedule starts with a dir.
          const source = workspaceBindings.lookup(p.from);
          if (source === null) return { workspaceId: null, copied: [] };
          const binding = workspaceBindings.resolve(p.to);
          return { workspaceId: binding.workspaceId, copied: seedWorkspaceFiles({ sourceDir: source, targetDir: binding.path, files: p.files }) };
        },
      });
      created.register(EXECUTOR_METHODS.dispatch, {
        params: z.union([linkSchemas.dispatchParams,pluginDispatchParamsSchema]), result: linkSchemas.dispatched, codes,
        async handler(p) {
          if (runs.has(p.runRef)) throw new Error("run_failed");
          const sessionKey = p.session?.key ?? null;
          if ((sessionKey !== null || p.workspace !== undefined) && p.personal === null) throw new Error("run_failed");
          const knowledge = p.knowledge ?? null;
          if (knowledge !== null && p.personal === null) throw new Error("run_failed");
          const mcp = p.mcp ?? null;
          if (mcp !== null && p.personal === null) throw new Error("run_failed");
          const tracer = tracerFor(p.runRef, knowledge, mcp);
          // One live run per session: a run that has not reached a final state (parked on a question included) holds it.
          // A run released at its park keeps holding its session until it is continued or cancelled; only its own continuation may use it.
          if (sessionKey !== null && ([...runs.values()].some((r) => r.sessionKey === sessionKey && !r.final)
            || [...releasedParks.values()].some((park) => park.sessionKey === sessionKey && (p.continuation === undefined || !park.clientRequestIds.includes(`voxloom:${p.continuation.baseCorrelationId}`))))) {
            tracer.note("executor.session_busy", "同一私有会话已有运行未结束", undefined, "error");
            await tracer.flush();
            throw new Error("run_failed");
          }
          // A continuation takes the base client request id the Runtime run was created with; two live records never share it.
          const continuation = p.continuation === undefined ? null
            : { clientRequestId: `voxloom:${p.continuation.baseCorrelationId}`, instructionRevision: p.continuation.instructionRevision ?? null,
              ...(p.continuation.personalAuthority === undefined ? {} : { personalAuthority: p.continuation.personalAuthority }) };
          if (continuation !== null && byClient.has(continuation.clientRequestId)) throw new Error("run_failed");
          // The park this dispatch continues: it stops counting as released only once the Runtime execution has started, so a
          // continuation that is refused leaves the entry (and with it the parent's way to cancel the run) in place.
          const continued = continuation === null ? undefined : [...releasedParks].find(([, park]) => park.clientRequestIds.includes(continuation.clientRequestId));
          let pluginResources:PreparedPluginRunResources|null=null;
          let pluginSnapshot:PluginRunSnapshot|null=null;
          if("pluginPreparationId" in p) {
            if(p.personal===null)throw Error("run_failed");
            pluginResources=preparations.get(p.pluginPreparationId)??null;
            if(pluginResources===null)throw Error("run_failed");
            const entries=p.pluginSnapshot;
            if(entries.length!==pluginResources.transfers.length || entries.some(e=>!pluginResources!.transfers.some(t=>JSON.stringify(t.ref)===JSON.stringify(e.ref)&&JSON.stringify([...t.skillIds].sort())===JSON.stringify([...e.skillIds].sort()))))throw Error("run_failed");
            validatePluginPreparationReceipts(pluginResources.transfers,entries.map(e=>e.preparation));
            if(entries.some(e=>!e.preparation?.documentsReady))throw Error("run_failed");
            pluginSnapshot=entries;
          }
          const now = Date.now();
          const record: RunRecord = {
            pluginSnapshot,pluginResources,pluginBin:null,dwsGateBin:null,pluginIdentity:null,pluginResourceDigest:null,
            runRef: p.runRef, kind: p.personal === null ? "general" : "personal",
            personal: p.personal === null ? null : { policyInput: p.personal.policyInput, durationMs: p.personal.deadlineAt === null ? null : Math.max(1, p.personal.deadlineAt - now) },
            deadlineAt: p.personal?.deadlineAt ?? null, clientRequestIds: new Set(), continuation: null, parkedVersion: null, runtimeRunId: null, taskId: null,
            hookSeen: Promise.withResolvers<void>(), current: null, executionVersion:0, currentVersion:0, policy: null,
            privateModel: p.privateModel ?? null, backupPrivateModel: p.backupPrivateModel ?? null, sessionKey, workspace: p.workspace ?? null, knowledge, mcp, skillScope: p.personal === null ? null : p.skillScope ?? null, skillRoots: null, isAcp: false, acpAbort: null, final: false, tracer,
            nativeCliGuidance: typeof p.nativeCliGuidance === "string" ? p.nativeCliGuidance : null,
            chatOnly: p.chatOnly === true, machinesEnabled: p.machines === true && p.personal !== null, machineBinding: null, cancelled: false,
            selfEnabled: p.self === true && p.personal !== null, selfMemoryEnabled: p.self === true && p.selfMemory === true && p.personal !== null, selfBackgroundEnabled: p.selfBackground !== false, selfBinding: null, adminEnabled: p.admin === true && p.personal !== null, adminOperatorEnabled: p.admin === true && p.adminOperator === true && p.personal !== null, adminBinding: null, agentsEnabled: p.agents === true && p.personal !== null, agentsBinding: null, artifactsEnabled: p.artifacts === true && p.personal !== null, artifactsBinding: null, workspaceDir: null, workspaceWrite: false, workspaceActive: false, skillsEnabled: p.skills === true && p.personal !== null, loopEnabled: p.loop === true && p.personal !== null, loopBinding: null, taskConnectorEnabled: p.taskConnector === true && p.personal !== null, taskConnectorBinding: null, a2aInboxEnabled: p.a2aInbox === true && p.personal !== null, a2aInboxBinding: null, imagegenEnabled: p.imagegen === true && p.personal !== null, imagegenBinding: null, grantedToolsBinding: null,
          };
          record.continuation = continuation;
          if(pluginSnapshot!==null) {
            if(!hostEnv && nativeCli!==null) {
              record.pluginBin=materializePluginCliBin({executorRoot:paths.root,socketPath:nativeCli.socketPath,bun:process.execPath,runRef:p.runRef,bindings:pluginSnapshot.flatMap(e=>e.commandBindings)});
            }
            preparations.delete((p as {pluginPreparationId:string}).pluginPreparationId);
          }
          if (dwsGate !== null) {
            record.dwsGateBin = materializeDwsGateBin({ executorRoot: paths.root, socketPath: dwsGate.socketPath, bun: process.execPath, runRef: p.runRef });
          }
          runs.set(p.runRef, record);
          try {
            if (record.backupPrivateModel !== null) registerPrivateModel(paths, `${record.runRef}:backup`, record.backupPrivateModel);
            if (record.privateModel !== null) {
              registerPrivateModel(paths, record.runRef, record.privateModel);
            }
            const started = await execute(record, p.input);
            if (continued !== undefined) { releasedParks.delete(continued[0]); persistParks(); }
            return started;
          }
          catch (error) {
            record.dispatchFailed=true;
            if (record.current === null) prune(record);
            else {
              // A start timeout is not execution closure: retain all local resources and
              // the workspace fence until the original promise has actually settled.
              record.cancelled = true;
              void (async () => {
                const settled = await record.current!.catch(() => null);
                const waiting = settled?.ok === true && (settled.result.waitingForInput === true ||
                  settled.result.waitingStatus || settled.result.status.startsWith("waiting_"));
                if (waiting) {
                  // A parked execution plus a later status lookup is not proof that
                  // this failed dispatch's original execution physically closed.
                  return;
                }
                try { if (host !== null) await releaseScoped(host, record); }
                finally { if(record.privateModel!==null)unregisterPrivateModel(paths,record.runRef);if(record.backupPrivateModel!==null)unregisterPrivateModel(paths,`${record.runRef}:backup`);pruneSoon(record); }
              })().catch(() => {});
            }
            throw error;
          }
        },
      });
      created.register(EXECUTOR_METHODS.parkSupport, {
        params: linkSchemas.empty, result: linkSchemas.parkSupport, codes: [], handler: () => ({ supported: true as const, stableScopes: true as const }),
      });
      created.register(EXECUTOR_METHODS.release, {
        params: linkSchemas.runRefParams, result: linkSchemas.empty, codes,
        async handler(p) {
          const record = find(p.runRef); // run_unknown: nothing to release
          // Settled parked = the current execution ended waiting for the owner (parkedVersion, set when it settled),
          // it is still the latest execution, and the run was neither cancelled nor finished.
          const parked = (): boolean => record.current !== null && record.parkedVersion !== null &&
            record.parkedVersion === record.executionVersion && record.currentVersion === record.executionVersion &&
            !record.final && !record.cancelled;
          if (!parked()) throw new Error("run_not_parked");
          // The settled promise resolves after the execution's own cleanup (workspace lease), so quiescence is certain.
          await record.current;
          if (!parked() || record.workspaceActive || runs.get(p.runRef) !== record) throw new Error("run_not_parked");
          record.tracer.note("executor.run.released", "执行服务释放了已挂起的运行记录（Runtime 运行保持等待）");
          await record.tracer.flush();
          // Never touches the Runtime run: no cancel, no scope release; only this process's bookkeeping goes.
          if (record.runtimeRunId !== null) {
            if (releasedParks.size >= RELEASED_PARKS_MAX) releasedParks.delete(releasedParks.keys().next().value!);
            releasedParks.set(record.runtimeRunId, { runRef: record.runRef, sessionKey: record.sessionKey, knowledge: record.knowledge, mcp: record.mcp, clientRequestIds: [...record.clientRequestIds], releasedAt: Date.now(),
              scopeNames: [...(record.knowledge === null ? [] : [record.knowledge.serverId]), ...(record.mcp === null ? [] : [mcpMountServerName(record.mcp)])],
              session: record.sessionKey === null ? sessionStore.getRuntimeSession(`executor:${record.runRef}`) : null });
            persistParks();
          }
          prune(record, { parked: true });
          return {};
        },
      });
      created.register(EXECUTOR_METHODS.classifyParked, {
        params: linkSchemas.followupRecoveryParams, result: linkSchemas.followupReceipt, codes,
        async handler(p) {
          // Same rule as cancelParked: only a run this process released itself; a live continuation round defers the message.
          if ([...runs.values()].some(record => record.runtimeRunId === p.runtimeRunId)) return { status: "deferred" as const, followupId: p.followup.id };
          if (!releasedParks.has(p.runtimeRunId)) throw new Error("run_unknown");
          const runtime = await runtimeFor();
          if (!runtime.conversationFollowupsSupported) return { status: "unsupported" as const, followupId: p.followup.id };
          try { return { status: "accepted" as const, followupId: p.followup.id, route: await runtime.classifyPausedFollowup(p.runtimeRunId, p.followup) }; }
          catch (error) {
            if (error instanceof Error && error.message === "followup_target_changed") return { status: "deferred" as const, followupId: p.followup.id };
            if (error instanceof Error && error.message === "followup_model_unavailable") return { status: "unsupported" as const, followupId: p.followup.id };
            throw new Error("run_failed");
          }
        },
      });
      created.register(EXECUTOR_METHODS.cancelParked, {
        params: linkSchemas.cancelParkedParams, result: linkSchemas.empty, codes,
        async handler(p) {
          // A live record (a continuation round already started) is cancelled like any run.
          const live = [...runs.values()].find(record => record.runtimeRunId === p.runtimeRunId);
          if (live !== undefined) {
            live.cancelled = true;
            live.tracer.note("executor.run.cancel", "执行服务收到取消请求（按 Runtime 运行号）", undefined, "warn");
            if (host !== null && !live.workspaceActive) await releaseScoped(host, live);
            const runtime = await runtimeFor();
            try { await runtime.cancelCodingTask({ runtimeRunId: p.runtimeRunId, operationId: `executor-cancel:${live.runRef}` }); } catch { throw new Error("run_failed"); }
            // C1e-2: a continuation that was refused leaves the park entry (it stops counting only once the execution started): its scoped
            // catalog entries, which the refused record never held, are retired here, once.
            const leftover = releasedParks.get(p.runtimeRunId);
            if (leftover !== undefined) await retireParked(runtime, p.runtimeRunId, leftover);
            return {};
          }
          // Only a run this process released at its park: nothing else proves the run belongs to the calling parent's task.
          const park = releasedParks.get(p.runtimeRunId);
          if (park === undefined) throw new Error("run_unknown");
          const runtime = await runtimeFor();
          try { await runtime.cancelCodingTask({ runtimeRunId: p.runtimeRunId, operationId: `executor-cancel:${park.runRef}` }); } catch { throw new Error("run_failed"); }
          // Cancelled: the scoped resources the release kept are retired now, once, and the park no longer holds its session.
          await retireParked(runtime, p.runtimeRunId, park);
          return {};
        },
      });
      created.register(EXECUTOR_METHODS.resume, {
        params: linkSchemas.resumeParams, result: linkSchemas.dispatched, codes,
        async handler(p) {
          const record = find(p.runRef);
          if(record.cancelled)throw new Error("run_failed");
          // The deadline is per execution: keep the dispatched duration, restarted at the reply.
          if (record.personal !== null) record.deadlineAt = record.personal.durationMs === null ? null : Date.now() + record.personal.durationMs;
          return await execute(record, p.input);
        },
      });
      created.register(EXECUTOR_METHODS.status, {
        params: linkSchemas.runRefParams, result: linkSchemas.status, codes,
        async handler(p) {
          const record = find(p.runRef);
          if (record.runtimeRunId === null) throw new Error("run_unknown");
          if (record.isAcp) return { status: acpRuntime?.runStatus(record.runtimeRunId) ?? "unknown" };
          const runtime = await runtimeFor();
          try { return { status: (await runtime.runStatus(record.runtimeRunId)) || "unknown" }; } catch { throw new Error("run_failed"); }
        },
      });
      created.register(EXECUTOR_METHODS.cancel, {
        params: linkSchemas.runRefParams, result: linkSchemas.empty, codes,
        async handler(p) {
          const record = find(p.runRef);
          record.cancelled = true;
          record.tracer.note("executor.run.cancel", "执行服务收到取消请求", undefined, "warn");
          if (!record.isAcp && host !== null && !record.workspaceActive) await releaseScoped(host, record);
          if (record.isAcp) {
            record.acpAbort?.abort();
            if (record.runtimeRunId !== null) await acpRuntime?.cancelRun(record.runtimeRunId);
            return {};
          }
          if (record.runtimeRunId === null) return {};
          const runtime = await runtimeFor();
          try { await runtime.cancelCodingTask({ runtimeRunId: record.runtimeRunId, operationId: `executor-cancel:${record.runRef}` }); } catch { throw new Error("run_failed"); }
          return {};
        },
      });
      created.register(EXECUTOR_METHODS.await, {
        params: linkSchemas.runRefParams, result: linkSchemas.final, codes,
        async handler(p) {
          const record = find(p.runRef);
          const settled = await awaitExecutorExecution(
            record,
            async (id) => record.isAcp ? (acpRuntime?.runStatus(id) ?? "unknown") : (await runtimeFor()).runStatus(id),
            { requireTerminalExecution: record.dispatchFailed === true },
          );
          const { result,closureStatus } = settled;
          const resultText = closureStatus!==undefined ? undefined : settled.legacyParent ? legacyResultText(result.resultText)
            : (result.resultText?.length ?? 0) <= MAX_RESULT_TEXT ? result.resultText : undefined;
          // Parked on a question (or any wait) the run lives on and will be resumed; anything else is final.
          if (closureStatus!==undefined || !(result.waitingForInput === true || result.waitingStatus || result.status.startsWith("waiting_"))) pruneSoon(record);
          return {
            status: closureStatus??result.status,
            ...(settled.eventDelivery === undefined ? {} : { eventDelivery: settled.eventDelivery }),
            ...(settled.failureCode === undefined ? {} : { failureCode: settled.failureCode }),
            ...(closureStatus===undefined && result.waitingForInput === true && result.waitingStatus ? { waitingStatus: result.waitingStatus } : {}),
            ...(closureStatus === undefined && result.waitingForInput === true && result.waitingStatus === "waiting_user" && result.questionInteraction !== undefined
              ? { questionInteraction: result.questionInteraction } : {}),
            ...(closureStatus === undefined && result.waitingForInput === true && result.waitingStatus === "waiting_personal_authority" && result.personalAuthority !== undefined
              ? { personalAuthority: result.personalAuthority } : {}),
            ...(resultText ? { resultText } : {}),
          };
        },
      });
      created.register(EXECUTOR_METHODS.authoritySupport, {
        params: linkSchemas.empty, result: linkSchemas.authoritySupport, codes: [],
        // Answers true when the executor's Runtime advertises `personal_authority_resume`; an old Runtime answers false and the parent keeps the
        // hold path. VOXLOOM_PERSONAL_AUTHORITY_PARK=0 is the kill switch (forces the hold path).
        handler: async () => ({ supported: process.env.VOXLOOM_PERSONAL_AUTHORITY_PARK !== "0" && (await runtimeFor()).capabilities.personalAuthorityResume === true }),
      });
      adopt(created);
      return created;
    });

    let connectionLost = Promise.withResolvers<"lost">();
    const handlers = makeHandlers(() => { connectionLost.resolve("lost"); }, (created) => { channel = created; });

    const connected = await connectWithRetry(args["--link"], handlers, 30_000);
    if (connected === null || channel === null) return fatal("executor_link_unavailable", EXECUTOR_EXIT.linkUnavailable);
    const live: LinkChannel = channel;
    try { await live.ready; } catch { return fatal("executor_link_unavailable", EXECUTOR_EXIT.linkUnavailable); }
    startLinkHeartbeat(live);
    // Fetched on every start (and on every reconnect), before the Runtime reads its model config.
    try {
      writeModelConfig(paths, linkSchemas.modelConfig.parse(await live.call(PARENT_METHODS.modelConfig, {}, { result: linkSchemas.modelConfig })));
    } catch (error) {
      if (!(error instanceof LinkError && error.code === "link_method_unknown")) {
        hostReady.reject(new Error("model_config"));
        return fatal("executor_model_config_unavailable", EXECUTOR_EXIT.linkUnavailable);
      }
    }
    try {
      host = await bindRuntimeProxyEnvironment(relay, () => RuntimeHost.start({
        gitCredentialPolicy: !hostEnv,
        hostEnv,
        paths, sessionStore, personalExecution: portProxy, generalPersonalTools: hook,
        hostCapabilities, hostRunControl: {control: loopRunControl, terminalTools: ["agent_loop.wait", "agent_loop.complete"]}, hostSkillManagement: skillsPort, hostProcessPath,
      }));
    } catch (error) { hostReady.reject(error); throw error; }
    hostReady.resolve(host);

    const signalled = Promise.withResolvers<"signal">();
    let signalledFlag = false;
    const onSignal = () => { signalledFlag = true; signalled.resolve("signal"); };
    process.once("SIGTERM", onSignal);
    process.once("SIGINT", onSignal);
    const signalOrDone = <T,>(pending: Promise<T>) => Promise.race([pending, signalled.promise]);
    const budgetMs = reconnectBudgetMs();
    for (;;) {
      const reason = await Promise.race([connectionLost.promise, signalled.promise]);
      // The parent tombstones every run of the dropped session anyway; stop the local ones and forget them so a
      // still-settling cancelled run cannot hold a session key against the next connection.
      await cancelAll();
      for (const record of [...runs.values()]) prune(record);
      try { channel?.close(); } catch { /* already closed */ }
      if (reason === "signal") return EXECUTOR_EXIT.ok;
      process.stderr.write("agent-executor: executor_link_lost; reconnecting\n");
      const outcome = await reconnect(budgetMs);
      if (outcome.kind === "signal") return EXECUTOR_EXIT.ok;
      if (outcome.kind === "refused") return fatal("executor_link_refused", EXECUTOR_EXIT.refused);
      if (outcome.kind !== "connected") return fatal("executor_link_lost", EXECUTOR_EXIT.linkLost);
      channel = outcome.channel;
      connectionLost = outcome.lost;
      // A drop between the handshake and here is seen at once by the next loop turn.
      if (outcome.channel.isClosed) connectionLost.resolve("lost");
      process.stderr.write("agent-executor: executor_link_restored\n");
    }

    type ReconnectOutcome = { kind: "connected"; channel: LinkChannel; lost: typeof connectionLost } | { kind: "signal" | "budget" | "refused" };
    async function reconnect(totalMs: number): Promise<ReconnectOutcome> {
      const end = totalMs === 0 ? Number.POSITIVE_INFINITY : Date.now() + totalMs;
      let delay = RECONNECT_INITIAL_MS;
      for (;;) {
        if (signalledFlag) return { kind: "signal" };
        const attemptLost = Promise.withResolvers<"lost">();
        let pending: LinkChannel | null = null;
        const attemptHandlers = makeHandlers(() => { attemptLost.resolve("lost"); }, (created) => { pending = created; });
        let connectedSocket = false;
        try { await Bun.connect({ unix: args["--link"], socket: attemptHandlers }); connectedSocket = true; } catch { /* parent not listening yet */ }
        if (connectedSocket && pending !== null) {
          const attempt: LinkChannel = pending;
          const handshake = await signalOrDone(Promise.race([
            attempt.ready.then(() => "ready" as const, (error: unknown) => error),
            sleep(RECONNECT_HANDSHAKE_MS).then(() => "timeout" as const),
          ]));
          if (handshake === "signal") { try { attempt.close(); } catch { /* gone */ } return { kind: "signal" }; }
          if (handshake === "ready") {
            try {
              startLinkHeartbeat(attempt);
              // Adopt before the config fetch: the parent may dispatch as soon as the handshake is done.
              channel = attempt;
              try { writeModelConfig(paths, linkSchemas.modelConfig.parse(await attempt.call(PARENT_METHODS.modelConfig, {}, { result: linkSchemas.modelConfig }))); }
              catch (error) { if (!(error instanceof LinkError && error.code === "link_method_unknown")) throw error; }
              if (!attempt.isClosed) return { kind: "connected", channel: attempt, lost: attemptLost };
            } catch { /* model.config unavailable or the link dropped again: keep retrying */ }
          } else if (handshake instanceof LinkError && handshake.code === "link_auth_failed") {
            try { attempt.close(); } catch { /* gone */ }
            return { kind: "refused" };
          }
          // link_busy (the parent still holds the stale session), timeout, or any other failure: retry.
          try { attempt.close(); } catch { /* gone */ }
        }
        if (Date.now() >= end) return { kind: "budget" };
        const wait = Math.min(delay + Math.floor(Math.random() * (delay / 4 + 1)), Math.max(0, end - Date.now()));
        await signalOrDone(sleep(wait));
        delay = Math.min(delay * 2, RECONNECT_MAX_MS);
      }
    }
  } catch (error) {
    if (error instanceof Refusal) return fatal(error.code, error.exit);
    return fatal("executor_failed", EXECUTOR_EXIT.failed);
  } finally {
    workspaceBindings?.close();
    await acpRuntime?.close();
    await dwsGate?.close();
    await nativeCli?.close();
    relay?.stop();
    const closing = host?.close();
    if (closing) await Promise.race([closing.catch(() => {}), sleep(2_000)]);
  }
}

async function connectWithRetry(path: string, handlers: ReturnType<typeof bunLinkSocketHandlers>, budgetMs: number): Promise<unknown | null> {
  const end = Date.now() + budgetMs;
  for (;;) {
    try { return await Bun.connect({ unix: path, socket: handlers }); }
    catch { if (Date.now() >= end) return null; await sleep(250); }
  }
}
