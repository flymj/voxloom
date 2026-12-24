import { HOST_VOICE_SECTIONS } from "../runtime/agent-awareness.ts";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { bestEffortFsync } from "../storage/sqlite-mode.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { delimiter as pathDelimiter, dirname } from "node:path";
import type { inProcess } from "@aerie/agent-core";
import type { RuntimeOutputEvent } from "../domain.ts";
import type { GenericRunInput, RuntimeRunResult } from "../runtime/runtime-host.ts";
import { AcpRpcError, classifyAcpFailure } from "../runtime/acp-failure.ts";
import { resolveHostAcpModel } from "../personal/acp-models.ts";
import { DURABLE_SESSION_PREFIX } from "./session-store.ts";
import { startAcpMcpBridge, type AcpMcpBridgeHandle } from "./acp-mcp-bridge.ts";
import type { McpRunGrant } from "./mcp-mount.ts";
import type { PersonalKnowledgeGrant } from "./knowledge.ts";

const ACP_PROTOCOL_VERSION = 1;
/** `initialize`, `session/new` and one retry share this budget. It ends before the executor gives up on the start, so the real reason is reported. */
const START_BUDGET_MS = 60_000;
/** Pauses before the one automatic retry: a CLI that did not come up, and a model service that asked for time. */
const START_RETRY_DELAY_MS = 1_000;
const PROMPT_RETRY_DELAY_MS = 3_000;
/** A start is only retried with this much of its budget left; otherwise the retry would time out and hide the first reason. */
const MIN_RETRY_BUDGET_MS = 15_000;
const PROMPT_DEFAULT_TIMEOUT_MS = 30 * 60_000;
const CANCEL_KILL_GRACE_MS = 3_000;
const STEER_INTERRUPT_GRACE_MS = 5_000;
const FORCE_KILL_GRACE_MS = 2_000;
const EXIT_DRAIN_GRACE_MS = 250;
const GROUP_CLEANUP_GRACE_MS = 200;
const MAX_TRANSCRIPT_SESSIONS = 256;
const MAX_TRANSCRIPT_TURNS = 20;
const MAX_TRANSCRIPT_CHARS_PER_TURN = 4_000;
const MAX_TRANSCRIPT_CHARS_PER_SESSION = 32_000;
const MAX_STEER_PROGRESS_CHARS = 3_000;
const MAX_STDERR_BYTES = 8 * 1024;

const STRIPPED_INTERNAL_ENV = new Set([
  "FLYCLAW_AGENT_PACK_ROOTS",
  "VOXLOOM_EXECUTOR_MODE",
  "VOXLOOM_HOST_ENV",
  "VOXLOOM_DWS_GATE",
  "VOXLOOM_EXECUTOR_LIFELINE",
  "VOXLOOM_DISABLE_DWS_SEATBELT",
]);

const READ_ONLY_TOOL_KINDS = new Set(["read", "search", "think", "fetch"]);

interface TranscriptTurn {
  readonly at: number;
  readonly user: string;
  readonly assistant: string;
}

interface TranscriptSession {
  updatedAt: number;
  turns: TranscriptTurn[];
}

/**
 * Durable executor-side conversation transcript store for ACP runs.
 * Because ACP CLIs are invoked statelessly per turn (each turn starts a fresh `session/new`
 * with that run's per-run MCP tokens and DWS gate shim), VoxLoom owns the authoritative
 * multi-turn conversation history here and replays it on subsequent turns.
 */
export class AcpTranscriptStore {
  readonly #sessions = new Map<string, TranscriptSession>();

  constructor(private readonly file: string | null = null) {
    if (file === null) return;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { sessions?: unknown };
      if (!isRecord(parsed.sessions)) return;
      for (const [scope, raw] of Object.entries(parsed.sessions)) {
        if (!scope.startsWith(DURABLE_SESSION_PREFIX) || !isRecord(raw) || !Array.isArray(raw.turns)) continue;
        const turns: TranscriptTurn[] = [];
        for (const item of raw.turns) {
          if (!isRecord(item) || typeof item.user !== "string" || typeof item.assistant !== "string") continue;
          turns.push({
            at: typeof item.at === "number" && Number.isFinite(item.at) ? item.at : 0,
            user: item.user.slice(0, MAX_TRANSCRIPT_CHARS_PER_TURN),
            assistant: item.assistant.slice(0, MAX_TRANSCRIPT_CHARS_PER_TURN),
          });
        }
        if (turns.length > 0) {
          this.#sessions.set(scope, {
            updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
            turns: turns.slice(-MAX_TRANSCRIPT_TURNS),
          });
        }
      }
    } catch {
      // Missing or unreadable transcript file starts empty.
    }
  }

  getTurns(scope: string): readonly TranscriptTurn[] {
    return this.#sessions.get(scope)?.turns ?? [];
  }

  append(scope: string, user: string, assistant: string, at: number = Date.now()): void {
    if (!scope.startsWith(DURABLE_SESSION_PREFIX)) return;
    const cleanUser = user.trim();
    const cleanAssistant = assistant.trim();
    if (cleanUser === "" && cleanAssistant === "") return;
    const entry = this.#sessions.get(scope) ?? { updatedAt: at, turns: [] };
    entry.turns.push({
      at,
      user: clipText(cleanUser, MAX_TRANSCRIPT_CHARS_PER_TURN),
      assistant: clipText(cleanAssistant, MAX_TRANSCRIPT_CHARS_PER_TURN),
    });
    while (entry.turns.length > MAX_TRANSCRIPT_TURNS) entry.turns.shift();
    let totalChars = entry.turns.reduce((sum, turn) => sum + turn.user.length + turn.assistant.length, 0);
    while (entry.turns.length > 1 && totalChars > MAX_TRANSCRIPT_CHARS_PER_SESSION) {
      const dropped = entry.turns.shift()!;
      totalChars -= dropped.user.length + dropped.assistant.length;
    }
    entry.updatedAt = at;
    this.#sessions.set(scope, entry);
    if (this.#sessions.size > MAX_TRANSCRIPT_SESSIONS) {
      const oldest = [...this.#sessions.entries()]
        .sort((a, b) => a[1].updatedAt - b[1].updatedAt || a[0].localeCompare(b[0]));
      while (this.#sessions.size > MAX_TRANSCRIPT_SESSIONS && oldest.length > 0) {
        this.#sessions.delete(oldest.shift()![0]);
      }
    }
    this.#persist();
  }

  #persist(): void {
    if (this.file === null) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const payload = JSON.stringify({
        version: 1,
        sessions: Object.fromEntries(this.#sessions),
      });
      const tmp = `${this.file}.${randomBytes(6).toString("hex")}.tmp`;
      const fd = openSync(tmp, "w", 0o600);
      try {
        writeSync(fd, `${payload}\n`);
        bestEffortFsync(fd);
      } finally {
        closeSync(fd);
      }
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.file);
    } catch {
      // Best-effort persistence; never fail a completed turn because of transcript I/O.
    }
  }
}

export type AcpSpawnFn = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: Record<string, string> },
) => ChildProcessWithoutNullStreams;

const defaultSpawn: AcpSpawnFn = (command, args, options) =>
  spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

export interface AcpRuntimeOptions {
  readonly hostEnv: boolean;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly transcripts?: AcpTranscriptStore | undefined;
  readonly hostProviders: readonly inProcess.HostCapabilityProvider[];
  readonly spawn?: AcpSpawnFn | undefined;
  readonly rpcTimeoutMs?: number | undefined;
  /** Test seam: replaces both pauses before an automatic retry. */
  readonly retryDelayMs?: number | undefined;
  readonly steerInterruptGraceMs?: number | undefined;
}

export interface AcpRunExecutionContext {
  readonly input: GenericRunInput;
  readonly workspaceDir: string;
  readonly wantsWrite: boolean;
  readonly clientRequestId: string;
  readonly originClientRequestId?: string | undefined;
  readonly deadlineAt: number | null;
  readonly signal?: AbortSignal | undefined;
  readonly dwsGatePrependPath?: readonly string[] | null | undefined;
  readonly externalMcp?: McpRunGrant | null | undefined;
  readonly externalKnowledge?: PersonalKnowledgeGrant | null | undefined;
}

export interface AcpRunCallbacks {
  onStarted?: (info: { runtimeRunId: string; runtimeSessionId: string }) => Promise<void> | void;
  onOutput?: (event: RuntimeOutputEvent) => Promise<void> | void;
  onEvent?: (envelope: Record<string, unknown>) => void;
}

interface ActiveRun {
  readonly runtimeRunId: string;
  status: "running" | "completed" | "partial" | "failed" | "cancelled";
  cancel(): Promise<void>;
  steer(message: string): boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

function buildChildEnv(
  source: Readonly<Record<string, string | undefined>>,
  dwsGatePrependPath: readonly string[] | null | undefined,
  platform: NodeJS.Platform,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || key === "" || key.includes("\0") || key.includes("=") || value.includes("\0")) continue;
    if (STRIPPED_INTERNAL_ENV.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  const extraDirs = (dwsGatePrependPath ?? []).filter((dir) => dir.trim() !== "");
  if (extraDirs.length > 0) {
    const sep = platform === "win32" ? ";" : pathDelimiter;
    const currentPath = env.PATH ?? "";
    const prefix = extraDirs.join(sep);
    env.PATH = currentPath === "" ? prefix : `${prefix}${sep}${currentPath}`;
  }
  return env;
}

function buildPromptText(options: {
  input: GenericRunInput;
  transcripts: readonly TranscriptTurn[];
  hasVoxloomMcp: boolean;
  hasExternalMcp: boolean;
  hasExternalKb: boolean;
}): string {
  const sections: string[] = [];
  const instructions = options.input.instructions
    .map((block) => block.trim())
    .filter((block) => block.length > 0);
  // An ACP CLI never sees the Runtime's system prompt.
  instructions.push(...HOST_VOICE_SECTIONS);

  if (options.hasVoxloomMcp) {
    instructions.push(
      "VoxLoom 宿主能力工具已通过名为 `voxloom` 的 MCP 服务挂载。工具名采用 `<namespace>__<operation>` 形式，与指令中 `<namespace>.<operation>` 一一对应（例如 `agent_self.describe` → `agent_self__describe`，`agent_self.update_config` → `agent_self__update_config`，`agent_call.list` → `agent_call__list`，`agent_call.call` → `agent_call__call`）。当需要修改自身名称/指令/配置、管理记忆或定时任务、向群分享文件、或调用其他 Agent 时，请直接调用对应的 `voxloom` MCP 工具。",
    );
  }
  if (options.hasExternalMcp) {
    instructions.push(
      "本轮已通过名为 `voxloom_mcp` 的 MCP 服务挂载了外部 MCP 工具，请直接使用该服务暴露的工具名称。",
    );
  }
  if (options.hasExternalKb) {
    instructions.push(
      "本轮已通过名为 `voxloom_kb` 的 MCP 服务挂载了知识库检索工具，需要查知识库时请直接调用。",
    );
  }

  if (instructions.length > 0) {
    sections.push(`<voxloom_system_instructions>\n${instructions.join("\n\n")}\n</voxloom_system_instructions>`);
  }

  const hasParentRecentHistory = options.input.recentConversation?.full != null
    || options.input.instructionBlocks?.some((block) => block.name === "recent_conversation") === true;

  if (!hasParentRecentHistory && options.transcripts.length > 0) {
    const historyLines = options.transcripts.map((turn) => `User: ${turn.user}\nAssistant: ${turn.assistant}`);
    sections.push(`<voxloom_conversation_history>\n${historyLines.join("\n\n")}\n</voxloom_conversation_history>`);
  }

  if (options.input.files && options.input.files.length > 0) {
    const fileLines = options.input.files.map((file) => `- filename: ${file.filename}; mime: ${file.mime}; bytes: ${file.sizeBytes}`);
    sections.push(`<voxloom_attachments>\n${fileLines.join("\n")}\n</voxloom_attachments>`);
  }

  sections.push(options.input.message);
  return sections.join("\n\n");
}

interface SteerTurnSummary {
  readonly assistantText: string;
  readonly tools: readonly string[];
}

function summarizeInterruptedProgress(segments: readonly SteerTurnSummary[]): string {
  const parts: string[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const lines: string[] = [];
    if (seg.tools.length > 0) {
      const uniqueTools = [...new Set(seg.tools)].slice(0, 16);
      lines.push(`Tools already run: ${uniqueTools.join(", ")}`);
    }
    const text = seg.assistantText.trim();
    if (text !== "") {
      lines.push(`Partial response already shown:\n${clipText(text, 1_200)}`);
    }
    if (lines.length > 0) {
      parts.push(segments.length > 1 ? `Attempt ${i + 1}:\n${lines.join("\n")}` : lines.join("\n"));
    }
  }
  return clipText(parts.join("\n\n"), MAX_STEER_PROGRESS_CHARS);
}

function buildSameSessionSteerPrompt(newSteers: readonly string[]): string {
  const inputBody = newSteers.join("\n\n");
  return [
    "<voxloom_user_interjection>",
    "The user interjected while you were working and provided additional information or updated instructions.",
    "Merge this new input with the original user goal and intention:",
    "- Keep valid findings and completed work that still align with the merged goal.",
    "- Abandon or revise any assumptions, searches, or steps invalidated by the new input.",
    "- Continue directly toward the merged goal and provide a clear, complete final response.",
    "",
    "<new_user_input>",
    inputBody,
    "</new_user_input>",
    "</voxloom_user_interjection>",
  ].join("\n");
}

function buildRestartedSteerPrompt(options: {
  basePromptWithoutMessage: string;
  originalMessage: string;
  priorSteers: readonly string[];
  newSteers: readonly string[];
  segments: readonly SteerTurnSummary[];
}): string {
  const sections: string[] = [];
  if (options.basePromptWithoutMessage !== "") {
    sections.push(options.basePromptWithoutMessage);
  }
  sections.push(`<voxloom_original_request>\n${options.originalMessage}\n</voxloom_original_request>`);
  if (options.priorSteers.length > 0) {
    sections.push(`<voxloom_earlier_interjections>\n${options.priorSteers.join("\n\n")}\n</voxloom_earlier_interjections>`);
  }
  const progress = summarizeInterruptedProgress(options.segments);
  if (progress !== "") {
    sections.push(`<voxloom_interrupted_progress>\n${progress}\n</voxloom_interrupted_progress>`);
  }
  sections.push([
    "<voxloom_user_interjection>",
    "Your previous attempt was interrupted because the user provided additional information or updated instructions.",
    "Merge the original request, any earlier interjections, and the new user input below into one unified goal/intention:",
    "- Reuse any valid progress already made; do not repeat invalidated work.",
    "- Incorporate the new information and constraints immediately and complete the merged goal.",
    "",
    "<new_user_input>",
    options.newSteers.join("\n\n"),
    "</new_user_input>",
    "</voxloom_user_interjection>",
  ].join("\n"));
  return sections.join("\n\n");
}

function buildPromptPreamble(options: {
  input: GenericRunInput;
  transcripts: readonly TranscriptTurn[];
  hasVoxloomMcp: boolean;
  hasExternalMcp: boolean;
  hasExternalKb: boolean;
}): string {
  const full = buildPromptText({ ...options, input: { ...options.input, message: "" } });
  return full.trimEnd();
}

function pickPermissionOptionId(
  options: unknown,
  allow: boolean,
): string | null {
  if (!Array.isArray(options)) return null;
  const preferredKinds = allow
    ? ["allow_once", "allow_always"]
    : ["reject_once", "reject_always"];
  for (const kind of preferredKinds) {
    for (const item of options) {
      if (isRecord(item) && item.kind === kind && typeof item.optionId === "string") {
        return item.optionId;
      }
    }
  }
  const needle = allow ? /allow|approve|accept|yes/iu : /reject|deny|cancel|no/iu;
  for (const item of options) {
    if (!isRecord(item) || typeof item.optionId !== "string") continue;
    if (needle.test(item.optionId) || (typeof item.name === "string" && needle.test(item.name))) {
      return item.optionId;
    }
  }
  return null;
}

function isVoxloomMcpPermission(
  toolCall: Record<string, unknown>,
  knownMcpNames: ReadonlySet<string>,
): boolean {
  const title = typeof toolCall.title === "string" ? toolCall.title : "";
  if (/(?:^|\b)(?:voxloom|voxloom_mcp|voxloom_kb)[/:_]/iu.test(title)) return true;
  for (const name of knownMcpNames) {
    if (title.includes(name)) return true;
  }
  const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : null;
  if (rawInput !== null) {
    const server = typeof rawInput.server === "string" ? rawInput.server : typeof rawInput.serverName === "string" ? rawInput.serverName : "";
    if (server === "voxloom" || server === "voxloom_mcp" || server === "voxloom_kb") return true;
    const toolName = typeof rawInput.toolName === "string" ? rawInput.toolName : "";
    if (/^mcp__voxloom(?:_mcp|_kb)?__/iu.test(toolName)) return true;
  }
  return false;
}

function shouldAllowPermission(
  params: Record<string, unknown>,
  wantsWrite: boolean,
  knownMcpNames: ReadonlySet<string>,
): boolean {
  const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
  // VoxLoom's own MCP bridges already enforce owner/grant/approval checks server-side.
  if (isVoxloomMcpPermission(toolCall, knownMcpNames)) return true;
  if (wantsWrite) return true;
  const kind = typeof toolCall.kind === "string" ? toolCall.kind.toLowerCase() : "";
  return READ_ONLY_TOOL_KINDS.has(kind);
}

/**
 * Executes VoxLoom Agent runs whose configured model is `acp:<preset>` by driving the
 * corresponding local ACP CLI over JSON-RPC stdio and exposing the run's granted VoxLoom
 * capabilities over a per-run loopback Streamable-HTTP MCP server.
 */
export class AcpExecutorRuntime {
  readonly #active = new Map<string, ActiveRun>();
  readonly #transcripts: AcpTranscriptStore;
  readonly #spawn: AcpSpawnFn;
  readonly #rpcTimeoutMs: number;
  readonly #steerInterruptGraceMs: number;
  readonly #platform: NodeJS.Platform;

  constructor(private readonly options: AcpRuntimeOptions) {
    this.#transcripts = options.transcripts ?? new AcpTranscriptStore(null);
    this.#spawn = options.spawn ?? defaultSpawn;
    this.#rpcTimeoutMs = options.rpcTimeoutMs ?? START_BUDGET_MS;
    this.#steerInterruptGraceMs = options.steerInterruptGraceMs ?? STEER_INTERRUPT_GRACE_MS;
    this.#platform = options.platform ?? process.platform;
  }

  hasRun(runtimeRunId: string): boolean {
    return this.#active.has(runtimeRunId);
  }

  runStatus(runtimeRunId: string): string | null {
    return this.#active.get(runtimeRunId)?.status ?? null;
  }

  steerDirect(runtimeRunId: string, message: string): boolean {
    const active = this.#active.get(runtimeRunId);
    if (active === undefined || active.status !== "running") return false;
    return active.steer(message);
  }

  async cancelRun(runtimeRunId: string): Promise<boolean> {
    const active = this.#active.get(runtimeRunId);
    if (active === undefined) return false;
    await active.cancel();
    return true;
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.#active.values()].map((run) => run.cancel()));
  }

  async run(context: AcpRunExecutionContext, callbacks: AcpRunCallbacks = {}): Promise<RuntimeRunResult> {
    const envSource = this.options.env ?? process.env;
    const resolved = resolveHostAcpModel(context.input.modelId, {
      enabled: this.options.hostEnv,
      env: envSource,
      platform: this.#platform,
    });
    if (resolved === null) {
      throw new Error("acp_model_unavailable");
    }

    mkdirSync(context.workspaceDir, { recursive: true, mode: 0o700 });

    const runtimeRunId = `acp-run-${randomUUID()}`;
    const runtimeSessionId = `acp-session-${randomUUID()}`;
    const abortController = new AbortController();

    let seq = 0;
    const emitEnvelope = (type: string, data: Record<string, unknown>): void => {
      try {
        callbacks.onEvent?.({
          sequence: ++seq,
          occurred_at: Date.now() / 1000,
          type,
          data,
        });
      } catch {
        // Observation never fails execution.
      }
    };

    let outputSeq = 0;
    let outputQueue: Promise<void> = Promise.resolve();
    const emitOutput = (
      event:
        | { kind: "started"; outputId: string }
        | { kind: "delta"; outputId: string; delta: string }
        | { kind: "accepted"; outputId: string }
        | { kind: "discarded"; outputId: string; reasonCode: string },
    ): void => {
      if (!callbacks.onOutput) return;
      const stamped: RuntimeOutputEvent = { ...event, sequence: ++outputSeq, occurredAt: Date.now() };
      outputQueue = outputQueue.then(() => callbacks.onOutput!(stamped)).catch(() => {});
    };

    if (context.signal?.aborted) {
      throw new Error("cancelled");
    }

    // Start the per-run loopback MCP bridge for VoxLoom host capabilities if this run has grants.
    let mcpBridge: AcpMcpBridgeHandle | null = null;
    if (context.input.hostCapabilityBinding !== undefined && context.input.hostCapabilityBinding.grants.length > 0) {
      mcpBridge = startAcpMcpBridge({
        providers: this.options.hostProviders,
        binding: context.input.hostCapabilityBinding,
        clientRequestId: context.clientRequestId,
        originClientRequestId: context.originClientRequestId,
        sessionId: runtimeSessionId,
        runId: runtimeRunId,
        signal: abortController.signal,
        onToolEvent: (event) => {
          if (event.phase === "requested") {
            emitEnvelope("tool.requested", {
              tool_id: event.toolName,
              projected_tool_name: event.toolName,
              call_id: event.callId,
              ...(event.args === undefined ? {} : { arguments: event.args }),
            });
          } else if (event.phase === "completed") {
            emitEnvelope("tool.completed", {
              tool_id: event.toolName,
              projected_tool_name: event.toolName,
              call_id: event.callId,
            });
          } else {
            emitEnvelope("tool.failed", {
              tool_id: event.toolName,
              projected_tool_name: event.toolName,
              call_id: event.callId,
              error_code: event.errorCode ?? "capability_failed",
              ...(event.errorMessage ? { message: event.errorMessage } : {}),
            });
          }
        },
      });
    }

    const knownMcpNames = new Set((mcpBridge?.tools ?? []).map((tool) => tool.mcpName));
    const childEnv = buildChildEnv(envSource, context.dwsGatePrependPath, this.#platform);
    const spawnedDetached = this.#spawn === defaultSpawn && this.#platform !== "win32";

    interface PendingRpc {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout> | null;
    }

    interface AcpChildConnection {
      readonly child: ChildProcessWithoutNullStreams;
      acpSessionId: string | null;
      hasVoxloomMcp: boolean;
      hasExternalMcp: boolean;
      hasExternalKb: boolean;
      supportsImagePrompt: boolean;
      isAlive(): boolean;
      stderr(): string;
      requestRpc(method: string, params: Record<string, unknown>, timeoutMs: number | null): Promise<unknown>;
      sendSessionCancel(): boolean;
      cancelForRunStop(): Promise<void>;
      abortForSteerRestart(): void;
      terminate(): Promise<void>;
    }

    let currentConn: AcpChildConnection | null = null;
    let notifiedStarted = false;
    let cancelled = false;
    let timedOut = false;
    let finalizing = false;
    let inFlightPrompt = false;
    let steerInterrupting = false;
    let steerForcedRestart = false;
    let steerInterruptTimer: ReturnType<typeof setTimeout> | null = null;
    const pendingSteers: string[] = [];
    const allSteers: string[] = [];
    const turnSegments: SteerTurnSummary[] = [];

    let currentOutputId = `out-${randomUUID()}`;
    let currentTurnText = "";
    let currentStartedOutput = false;
    let currentTurnTools: string[] = [];

    const clearSteerTimer = (): void => {
      if (steerInterruptTimer !== null) {
        clearTimeout(steerInterruptTimer);
        steerInterruptTimer = null;
      }
    };

    const spawnConnection = (): AcpChildConnection => {
      const child = this.#spawn(resolved.binary, resolved.preset.args, {
        cwd: context.workspaceDir,
        env: childEnv,
      });

      let nextRpcId = 1;
      let dead: Error | null = null;
      let stderrTail = "";
      let exitReason: string | null = null;
      let exitDrainTimer: ReturnType<typeof setTimeout> | null = null;
      let cancelKillTimer: ReturnType<typeof setTimeout> | null = null;
      let killStarted = false;
      const seenToolCalls = new Map<string, string>();
      const pending = new Map<number, PendingRpc>();
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");

      const failPending = (error: Error): void => {
        dead ??= error;
        for (const entry of pending.values()) {
          if (entry.timer !== null) clearTimeout(entry.timer);
          entry.reject(error);
        }
        pending.clear();
      };

      const sendRaw = (payload: Record<string, unknown>): void => {
        if (dead !== null) throw dead;
        if (child.stdin.destroyed || child.stdin.writableEnded) {
          throw new Error("acp_stdin_error:EPIPE");
        }
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      };

      const requestRpc = (method: string, params: Record<string, unknown>, timeoutMs: number | null): Promise<unknown> => {
        if (dead !== null) return Promise.reject(dead);
        const id = nextRpcId++;
        return new Promise((resolve, reject) => {
          const timer = timeoutMs === null ? null : setTimeout(() => {
            pending.delete(id);
            reject(new Error(`acp_rpc_timeout:${method}`));
          }, timeoutMs);
          pending.set(id, { resolve, reject, timer });
          try {
            sendRaw({ jsonrpc: "2.0", id, method, params });
          } catch (error) {
            pending.delete(id);
            if (timer !== null) clearTimeout(timer);
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      };

      const respondRpc = (id: string | number, result: Record<string, unknown>): void => {
        try { sendRaw({ jsonrpc: "2.0", id, result }); } catch { /* process exited */ }
      };

      const refuseRpc = (id: string | number, code: number, message: string): void => {
        try { sendRaw({ jsonrpc: "2.0", id, error: { code, message } }); } catch { /* process exited */ }
      };

      const killProcessGroup = (signal: NodeJS.Signals): boolean => {
        if (!spawnedDetached || typeof child.pid !== "number" || child.pid <= 0) return false;
        try {
          process.kill(-child.pid, signal);
          return true;
        } catch {
          return false;
        }
      };

      const signalChildTree = (signal: NodeJS.Signals): void => {
        if (killProcessGroup(signal)) return;
        try { child.kill(signal); } catch { /* already gone */ }
      };

      const terminate = async (): Promise<void> => {
        if (killStarted) return;
        killStarted = true;
        if (cancelKillTimer !== null) {
          clearTimeout(cancelKillTimer);
          cancelKillTimer = null;
        }
        if (exitDrainTimer !== null) {
          clearTimeout(exitDrainTimer);
          exitDrainTimer = null;
        }
        try { child.stdin.end(); } catch { /* ignore */ }
        if (child.exitCode !== null || child.signalCode !== null) {
          // Reap any lingering grandchildren in the detached process group.
          if (killProcessGroup("SIGTERM")) {
            let groupTimer: ReturnType<typeof setTimeout> | undefined;
            await new Promise<void>((resolve) => { groupTimer = setTimeout(resolve, GROUP_CLEANUP_GRACE_MS); });
            if (groupTimer !== undefined) clearTimeout(groupTimer);
            killProcessGroup("SIGKILL");
          }
          return;
        }
        signalChildTree("SIGTERM");
        const exited = new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
          child.once("exit", () => resolve());
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          exited,
          new Promise<void>((resolve) => { timer = setTimeout(resolve, FORCE_KILL_GRACE_MS); }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
        if (child.exitCode === null && child.signalCode === null) {
          signalChildTree("SIGKILL");
        } else {
          killProcessGroup("SIGKILL");
        }
      };

      const conn: AcpChildConnection = {
        child,
        acpSessionId: null,
        hasVoxloomMcp: false,
        hasExternalMcp: false,
        hasExternalKb: false,
        supportsImagePrompt: resolved.preset.supportsImageInput,
        isAlive: () => dead === null && !killStarted && child.exitCode === null && child.signalCode === null,
        stderr: () => stderrTail,
        requestRpc,
        sendSessionCancel: () => {
          if (conn.acpSessionId === null || dead !== null || killStarted) return false;
          try {
            sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: conn.acpSessionId } });
            return true;
          } catch {
            return false;
          }
        },
        cancelForRunStop: async () => {
          if (conn.acpSessionId !== null && dead === null) {
            conn.sendSessionCancel();
            cancelKillTimer = setTimeout(() => { void terminate(); }, CANCEL_KILL_GRACE_MS);
            (cancelKillTimer as { unref?: () => void }).unref?.();
          } else {
            // Still in pre-session startup (initialize / session/new): terminate immediately.
            failPending(new Error("cancelled"));
            await terminate();
          }
        },
        abortForSteerRestart: () => {
          failPending(new Error("acp_steer_restart"));
          void terminate();
        },
        terminate,
      };

      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        // Never allow broken-pipe writes during child shutdown/crash to throw an uncaught exception.
        if (killStarted || cancelled || dead !== null) return;
        failPending(new Error(`acp_stdin_error:${error.code ?? error.message}`));
      });
      child.stdout.on("error", () => { /* handled via child close/exit */ });
      child.stderr.on("error", () => { /* best effort */ });

      child.on("error", (error) => {
        failPending(new Error(`acp_spawn_failed:${error.message}`));
      });
      child.on("exit", (code, signal) => {
        exitReason = `${code ?? signal ?? "unknown"}`;
        // Allow buffered stdout frames to drain before failing still-pending RPCs.
        if (exitDrainTimer === null) {
          exitDrainTimer = setTimeout(() => {
            exitDrainTimer = null;
            failPending(new Error(`acp_process_exited:${exitReason ?? "unknown"}`));
          }, EXIT_DRAIN_GRACE_MS);
          (exitDrainTimer as { unref?: () => void }).unref?.();
        }
      });
      child.stderr.on("data", (chunk: Buffer | string) => {
        const text = typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
        if (text === "") return;
        const next = `${stderrTail}${text}`;
        stderrTail = next.length > MAX_STDERR_BYTES ? next.slice(-MAX_STDERR_BYTES) : next;
      });
      child.stderr.on("end", () => {
        const tail = stderrDecoder.end();
        if (tail !== "") {
          const next = `${stderrTail}${tail}`;
          stderrTail = next.length > MAX_STDERR_BYTES ? next.slice(-MAX_STDERR_BYTES) : next;
        }
      });

      const handleNotification = (method: string, params: Record<string, unknown>): void => {
        if (currentConn !== conn || cancelled) return;
        if (method !== "session/update") return;
        if (conn.acpSessionId !== null && typeof params.sessionId === "string" && params.sessionId !== conn.acpSessionId) return;
        const update = isRecord(params.update) ? params.update : null;
        if (update === null) return;
        const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";

        if (kind === "agent_message_chunk") {
          // Drop trailing tokens emitted by an old prompt turn while a steer interrupt is unwinding.
          if (steerInterrupting) return;
          const content = isRecord(update.content) ? update.content : null;
          const text = content !== null && typeof content.text === "string" ? content.text : "";
          if (text === "") return;
          if (!currentStartedOutput) {
            currentStartedOutput = true;
            emitOutput({ kind: "started", outputId: currentOutputId });
          }
          currentTurnText += text;
          emitOutput({ kind: "delta", outputId: currentOutputId, delta: text });
          emitEnvelope("model.content.delta", { delta: text });
          return;
        }

        if (kind === "agent_thought_chunk") {
          if (steerInterrupting) return;
          const content = isRecord(update.content) ? update.content : null;
          const text = content !== null && typeof content.text === "string" ? content.text : "";
          if (text !== "") emitEnvelope("model.reasoning.delta", { delta: text });
          return;
        }

        if (kind === "tool_call") {
          const callId = typeof update.toolCallId === "string" ? update.toolCallId : randomUUID();
          const title = typeof update.title === "string" && update.title.trim() !== ""
            ? update.title.trim()
            : typeof update.kind === "string" ? update.kind : "acp_tool";
          seenToolCalls.set(callId, title);
          currentTurnTools.push(title);
          // Avoid double-emitting VoxLoom MCP bridge tool calls that already emit directly from the bridge.
          if (isVoxloomMcpPermission(update, knownMcpNames)) return;
          emitEnvelope("tool.requested", {
            tool_id: title,
            projected_tool_name: title,
            call_id: callId,
            ...(update.rawInput !== undefined ? { arguments: update.rawInput } : {}),
          });
          return;
        }

        if (kind === "tool_call_update") {
          const callId = typeof update.toolCallId === "string" ? update.toolCallId : "";
          const status = typeof update.status === "string" ? update.status : "";
          const title = typeof update.title === "string" && update.title.trim() !== ""
            ? update.title.trim()
            : seenToolCalls.get(callId) ?? "acp_tool";
          if (isVoxloomMcpPermission({ ...update, title }, knownMcpNames)) return;
          if (status === "completed") {
            emitEnvelope("tool.completed", {
              tool_id: title,
              projected_tool_name: title,
              call_id: callId,
            });
          } else if (status === "failed" || status === "error") {
            emitEnvelope("tool.failed", {
              tool_id: title,
              projected_tool_name: title,
              call_id: callId,
              error_code: "acp_tool_failed",
            });
          }
        }
      };

      const handleIncomingRequest = (id: string | number, method: string, params: Record<string, unknown>): void => {
        if (method === "session/request_permission") {
          if (currentConn !== conn || cancelled || steerInterrupting) {
            respondRpc(id, { outcome: { outcome: "cancelled" } });
            return;
          }
          const allow = shouldAllowPermission(params, context.wantsWrite, knownMcpNames);
          const optionId = pickPermissionOptionId(params.options, allow);
          if (optionId !== null) {
            respondRpc(id, { outcome: { outcome: "selected", optionId } });
          } else {
            respondRpc(id, { outcome: { outcome: "cancelled" } });
          }
          return;
        }
        refuseRpc(id, -32601, `Unsupported ACP client method: ${method}`);
      };

      let stdoutBuffer = "";
      const parseStdoutLine = (line: string): void => {
        if (line === "") return;
        let message: unknown;
        try { message = JSON.parse(line); } catch { return; }
        if (!isRecord(message)) return;
        if (typeof message.method === "string") {
          const params = isRecord(message.params) ? message.params : {};
          if (typeof message.id === "string" || typeof message.id === "number") {
            handleIncomingRequest(message.id, message.method, params);
          } else {
            handleNotification(message.method, params);
          }
          return;
        }
        if (typeof message.id === "number") {
          const entry = pending.get(message.id);
          if (entry === undefined) return;
          pending.delete(message.id);
          if (entry.timer !== null) clearTimeout(entry.timer);
          if (isRecord(message.error)) {
            const msg = typeof message.error.message === "string" ? message.error.message : "ACP request failed";
            // The ACP SDK answers an unexpected exception with a bare "Internal error" and puts the reason in `data.details`.
            const details = isRecord(message.error.data) && typeof message.error.data.details === "string" ? message.error.data.details.trim() : "";
            entry.reject(new AcpRpcError(
              details === "" || msg.includes(details) ? msg : `${msg}: ${clipText(details, 500)}`,
              typeof message.error.code === "number" ? message.error.code : undefined,
            ));
          } else {
            entry.resolve(message.result);
          }
        }
      };
      const drainStdoutLines = (flush: boolean): void => {
        for (;;) {
          const newline = stdoutBuffer.indexOf("\n");
          if (newline === -1) break;
          const line = stdoutBuffer.slice(0, newline).trim();
          stdoutBuffer = stdoutBuffer.slice(newline + 1);
          parseStdoutLine(line);
        }
        if (flush) {
          const remainder = stdoutBuffer.trim();
          stdoutBuffer = "";
          if (remainder !== "") parseStdoutLine(remainder);
        }
      };
      let stdoutFlushed = false;
      const flushStdout = (): void => {
        if (stdoutFlushed) return;
        stdoutFlushed = true;
        stdoutBuffer += stdoutDecoder.end();
        drainStdoutLines(true);
      };
      child.stdout.on("data", (chunk: Buffer | string) => {
        stdoutBuffer += typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
        drainStdoutLines(false);
      });
      child.stdout.on("end", () => {
        flushStdout();
      });
      child.on("close", (code, signal) => {
        flushStdout();
        if (exitDrainTimer !== null) {
          clearTimeout(exitDrainTimer);
          exitDrainTimer = null;
        }
        failPending(new Error(`acp_process_exited:${code ?? signal ?? exitReason ?? "unknown"}`));
      });

      return conn;
    };

    let startDeadline = Date.now() + START_BUDGET_MS;
    const startTimeout = (): number => Math.min(this.#rpcTimeoutMs, Math.max(1, startDeadline - Date.now()));
    let retried = false;
    /** Waits before the one automatic retry of this run. False: the run was cancelled meanwhile. */
    const pauseBeforeRetry = async (error: unknown, delayMs: number): Promise<boolean> => {
      retried = true;
      const waitMs = this.options.retryDelayMs ?? delayMs;
      emitEnvelope("acp.retry", { code: classifyAcpFailure(error, currentConn?.stderr()).code, delay_ms: waitMs });
      await new Promise<void>((resolve) => {
        const done = (): void => { clearTimeout(timer); abortController.signal.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, waitMs);
        abortController.signal.addEventListener("abort", done, { once: true });
        if (abortController.signal.aborted) done();
      });
      return !cancelled;
    };

    const initializeSession = async (conn: AcpChildConnection): Promise<void> => {
      const initResult = await conn.requestRpc("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "voxloom", version: "1.0.0" },
      }, startTimeout());

      const agentCaps = isRecord(initResult) && isRecord(initResult.agentCapabilities)
        ? initResult.agentCapabilities
        : {};
      const mcpCaps = isRecord(agentCaps.mcpCapabilities) ? agentCaps.mcpCapabilities : {};
      const promptCaps = isRecord(agentCaps.promptCapabilities) ? agentCaps.promptCapabilities : {};
      const supportsHttpMcp = mcpCaps.http === true;
      conn.supportsImagePrompt = promptCaps.image === true || resolved.preset.supportsImageInput;

      const mcpServers: Array<Record<string, unknown>> = [];
      if (supportsHttpMcp) {
        if (mcpBridge !== null) {
          mcpServers.push({
            type: "http",
            name: mcpBridge.serverName,
            url: mcpBridge.url,
            headers: [{ name: "Authorization", value: `Bearer ${mcpBridge.token}` }],
          });
          conn.hasVoxloomMcp = true;
        }
        if (context.externalMcp != null) {
          mcpServers.push({
            type: "http",
            name: "voxloom_mcp",
            url: context.externalMcp.url,
            headers: [{ name: "Authorization", value: `Bearer ${context.externalMcp.token}` }],
          });
          conn.hasExternalMcp = true;
        }
        if (context.externalKnowledge != null) {
          mcpServers.push({
            type: "http",
            name: "voxloom_kb",
            url: context.externalKnowledge.url,
            headers: [{ name: "Authorization", value: `Bearer ${context.externalKnowledge.token}` }],
          });
          conn.hasExternalKb = true;
        }
      }

      const sessionResult = await conn.requestRpc("session/new", {
        cwd: context.workspaceDir,
        mcpServers,
      }, startTimeout());
      if (!isRecord(sessionResult) || typeof sessionResult.sessionId !== "string" || sessionResult.sessionId === "") {
        throw new Error("acp_session_missing_id");
      }
      conn.acpSessionId = sessionResult.sessionId;
    };

    const startFreshConnection = async (): Promise<AcpChildConnection> => {
      const prev = currentConn;
      currentConn = null;
      if (prev !== null) await prev.terminate();
      const conn = spawnConnection();
      currentConn = conn;
      if (notifiedStarted) startDeadline = Date.now() + START_BUDGET_MS;
      await initializeSession(conn);
      return conn;
    };

    const buildImageBlocks = (conn: AcpChildConnection): Array<Record<string, unknown>> => {
      if (!conn.supportsImagePrompt || !context.input.attachments || context.input.attachments.length === 0) {
        return [];
      }
      return context.input.attachments.map((image) => ({
        type: "image",
        data: image.dataBase64,
        mimeType: image.mime,
      }));
    };

    let cancelRequested = false;
    const activeRun: ActiveRun = {
      runtimeRunId,
      status: "running",
      cancel: async () => {
        if (cancelRequested) return;
        cancelRequested = true;
        cancelled = true;
        activeRun.status = "cancelled";
        clearSteerTimer();
        abortController.abort();
        if (currentConn !== null) {
          await currentConn.cancelForRunStop();
        }
      },
      steer: (message: string) => {
        if (cancelled || finalizing || activeRun.status !== "running") return false;
        const trimmed = message.trim();
        if (trimmed === "") return false;
        pendingSteers.push(trimmed);
        allSteers.push(trimmed);
        emitEnvelope("run.steered", { message_length: trimmed.length, pending_count: pendingSteers.length });
        if (inFlightPrompt && !steerInterrupting) {
          steerInterrupting = true;
          const conn = currentConn;
          if (conn !== null && conn.acpSessionId !== null && conn.isAlive()) {
            conn.sendSessionCancel();
            clearSteerTimer();
            steerInterruptTimer = setTimeout(() => {
              steerInterruptTimer = null;
              if (!cancelled && steerInterrupting && currentConn === conn) {
                steerForcedRestart = true;
                conn.abortForSteerRestart();
              }
            }, this.#steerInterruptGraceMs);
            (steerInterruptTimer as { unref?: () => void }).unref?.();
          }
        }
        return true;
      },
    };
    this.#active.set(runtimeRunId, activeRun);

    const onExternalAbort = (): void => {
      void activeRun.cancel();
    };
    if (context.signal) {
      if (context.signal.aborted) {
        void activeRun.cancel();
      } else {
        context.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    try {
      currentConn = spawnConnection();
    } catch (error) {
      context.signal?.removeEventListener("abort", onExternalAbort);
      this.#active.delete(runtimeRunId);
      await mcpBridge?.close().catch(() => {});
      throw error;
    }

    // Compute overall run wall-clock timeout from limits / deadlineAt.
    const maxWallSeconds = context.input.limits?.max_wall_seconds;
    const limitMs = typeof maxWallSeconds === "number" && Number.isFinite(maxWallSeconds) && maxWallSeconds > 0
      ? Math.round(maxWallSeconds * 1_000)
      : PROMPT_DEFAULT_TIMEOUT_MS;
    const deadlineMs = context.deadlineAt === null ? limitMs : Math.max(1_000, context.deadlineAt - Date.now());
    const effectiveTimeoutMs = Math.min(limitMs, deadlineMs);

    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      let initialConn = currentConn;
      try {
        await initializeSession(initialConn);
      } catch (error) {
        // No prompt was sent, so nothing has run: starting the CLI again repeats nothing.
        if (cancelled || startDeadline - Date.now() < MIN_RETRY_BUDGET_MS || !classifyAcpFailure(error, initialConn.stderr()).transient
          || !await pauseBeforeRetry(error, START_RETRY_DELAY_MS)) throw error;
        initialConn = await startFreshConnection();
      }

      await callbacks.onStarted?.({ runtimeRunId, runtimeSessionId });
      notifiedStarted = true;
      if (cancelled || context.signal?.aborted) {
        activeRun.status = "cancelled";
        emitEnvelope("run.cancelled", { reason: timedOut ? "timeout" : "cancelled" });
        await outputQueue;
        return {
          correlationId: context.input.correlationId,
          runtimeSessionId,
          runtimeRunId,
          status: "failed",
          resultText: "",
          errorText: timedOut ? "timeout" : "cancelled",
        };
      }
      emitEnvelope("run.started", {
        model_binding: context.input.modelId,
        harness: { id: `acp:${resolved.preset.id}` },
        algorithm: "acp",
        access_mode: context.wantsWrite ? "controlled_write" : "read_only",
        tool_exposure_count: initialConn.hasVoxloomMcp ? (mcpBridge?.tools.length ?? 0) : 0,
      });

      const transcripts = this.#transcripts.getTurns(context.input.sessionScopeId);
      const makeRestartPrompt = (conn: AcpChildConnection, priorSteers: readonly string[], newSteers: readonly string[]): Array<Record<string, unknown>> => {
        const preamble = buildPromptPreamble({
          input: context.input,
          transcripts,
          hasVoxloomMcp: conn.hasVoxloomMcp,
          hasExternalMcp: conn.hasExternalMcp,
          hasExternalKb: conn.hasExternalKb,
        });
        const text = buildRestartedSteerPrompt({
          basePromptWithoutMessage: preamble,
          originalMessage: context.input.message,
          priorSteers,
          newSteers,
          segments: turnSegments,
        });
        return [{ type: "text", text }, ...buildImageBlocks(conn)];
      };

      // If any steer arrived between onStarted and the first session/prompt, fold it directly into turn 1.
      let priorSteersSent: string[] = [];
      let currentBatch: string[] = [];
      let promptBlocks: Array<Record<string, unknown>>;
      if (pendingSteers.length > 0) {
        currentBatch = pendingSteers.splice(0);
        promptBlocks = makeRestartPrompt(initialConn, [], currentBatch);
      } else {
        const promptText = buildPromptText({
          input: context.input,
          transcripts,
          hasVoxloomMcp: initialConn.hasVoxloomMcp,
          hasExternalMcp: initialConn.hasExternalMcp,
          hasExternalKb: initialConn.hasExternalKb,
        });
        promptBlocks = [{ type: "text", text: promptText }, ...buildImageBlocks(initialConn)];
      }

      deadlineTimer = setTimeout(() => {
        timedOut = true;
        void activeRun.cancel();
      }, effectiveTimeoutMs);
      (deadlineTimer as { unref?: () => void }).unref?.();

      let turnIndex = 0;
      let restartedForCurrentTurn = false;
      emitEnvelope("model.requested", { turn: 1 });

      for (;;) {
        const conn = currentConn!;
        inFlightPrompt = true;
        let promptResult: unknown;
        let promptError: Error | null = null;
        try {
          promptResult = await conn.requestRpc("session/prompt", {
            sessionId: conn.acpSessionId!,
            prompt: promptBlocks,
          }, null);
        } catch (error) {
          promptError = error instanceof Error ? error : new Error(String(error));
        } finally {
          inFlightPrompt = false;
          clearSteerTimer();
        }

        if (cancelled) {
          activeRun.status = "cancelled";
          if (currentStartedOutput) emitOutput({ kind: "discarded", outputId: currentOutputId, reasonCode: "cancelled" });
          emitEnvelope("run.cancelled", { reason: timedOut ? "timeout" : "cancelled" });
          await outputQueue;
          return {
            correlationId: context.input.correlationId,
            runtimeSessionId,
            runtimeRunId,
            status: "failed",
            resultText: "",
            errorText: timedOut ? "timeout" : "cancelled",
          };
        }

        // Did the user interject during (or right as) this prompt turn finished?
        if (pendingSteers.length > 0) {
          const nextBatch = pendingSteers.splice(0);
          if (currentStartedOutput) {
            emitOutput({ kind: "discarded", outputId: currentOutputId, reasonCode: "cancelled" });
          }
          turnSegments.push({
            assistantText: currentTurnText,
            tools: [...currentTurnTools],
          });
          priorSteersSent = [...priorSteersSent, ...currentBatch];
          currentBatch = nextBatch;
          currentOutputId = `out-${randomUUID()}`;
          currentStartedOutput = false;
          currentTurnText = "";
          currentTurnTools = [];
          steerInterrupting = false;
          const forced = steerForcedRestart;
          steerForcedRestart = false;
          turnIndex += 1;
          restartedForCurrentTurn = false;

          const stopReason = promptError === null && isRecord(promptResult) && typeof promptResult.stopReason === "string"
            ? promptResult.stopReason
            : null;
          const canReuseSession = promptError === null
            && !forced
            && conn.isAlive()
            && conn.acpSessionId !== null
            && (stopReason === "cancelled" || stopReason === "end_turn" || stopReason === null);

          if (canReuseSession) {
            promptBlocks = [{ type: "text", text: buildSameSessionSteerPrompt(nextBatch) }];
            emitEnvelope("model.requested", { turn: turnIndex + 1, reason: "steer" });
            continue;
          }

          // Fallback: respawn a clean ACP process sharing the same MCP bridge/workspace and carry merged goal + progress.
          const freshConn = await startFreshConnection();
          restartedForCurrentTurn = true;
          promptBlocks = makeRestartPrompt(freshConn, priorSteersSent, nextBatch);
          emitEnvelope("model.requested", { turn: turnIndex + 1, reason: "steer_restart" });
          continue;
        }

        if (promptError !== null) {
          // If a reused session rejected or exited on a post-steer prompt, transparently retry once on a fresh ACP session.
          if (turnIndex > 0 && !restartedForCurrentTurn && !cancelled) {
            if (currentStartedOutput) {
              emitOutput({ kind: "discarded", outputId: currentOutputId, reasonCode: "cancelled" });
            }
            currentOutputId = `out-${randomUUID()}`;
            currentStartedOutput = false;
            currentTurnText = "";
            currentTurnTools = [];
            restartedForCurrentTurn = true;
            const freshConn = await startFreshConnection();
            promptBlocks = makeRestartPrompt(freshConn, priorSteersSent, currentBatch);
            emitEnvelope("model.requested", { turn: turnIndex + 1, reason: "steer_fallback" });
            continue;
          }
          // The CLI itself answered that this turn is over, before it said or did anything, for a reason that passes. A CLI that
          // died or went silent is not retried here: its work may still be running, and a second prompt could do it twice.
          if (!retried && promptError instanceof AcpRpcError && classifyAcpFailure(promptError).transient
            && turnIndex === 0 && !currentStartedOutput && currentTurnTools.length === 0) {
            if (!await pauseBeforeRetry(promptError, PROMPT_RETRY_DELAY_MS)) throw promptError;
            await startFreshConnection();
            emitEnvelope("model.requested", { turn: 1, reason: "retry" });
            continue;
          }
          throw promptError;
        }

        const stopReason = isRecord(promptResult) && typeof promptResult.stopReason === "string"
          ? promptResult.stopReason
          : "end_turn";

        if (stopReason === "cancelled") {
          activeRun.status = "cancelled";
          if (currentStartedOutput) emitOutput({ kind: "discarded", outputId: currentOutputId, reasonCode: "cancelled" });
          emitEnvelope("run.cancelled", { reason: timedOut ? "timeout" : "cancelled" });
          await outputQueue;
          return {
            correlationId: context.input.correlationId,
            runtimeSessionId,
            runtimeRunId,
            status: "failed",
            resultText: "",
            errorText: timedOut ? "timeout" : "cancelled",
          };
        }

        if (stopReason === "refusal") {
          finalizing = true;
          activeRun.status = "failed";
          if (currentStartedOutput) emitOutput({ kind: "discarded", outputId: currentOutputId, reasonCode: "provider_error" });
          emitEnvelope("run.failed", { code: "model_refusal" });
          await outputQueue;
          return {
            correlationId: context.input.correlationId,
            runtimeSessionId,
            runtimeRunId,
            status: "failed",
            resultText: "",
            errorText: "acp_refused",
          };
        }

        // Synchronously close the steer window before awaiting outputQueue so a late steer defers cleanly.
        finalizing = true;
        const finalStatus: RuntimeRunResult["status"] = stopReason === "max_tokens" || stopReason === "max_turn_requests"
          ? "partial"
          : "completed";
        // The host settles the task from this status, not from the result: an unfinished run must not read as completed.
        activeRun.status = finalStatus;
        if (!currentStartedOutput && currentTurnText !== "") {
          currentStartedOutput = true;
          emitOutput({ kind: "started", outputId: currentOutputId });
          emitOutput({ kind: "delta", outputId: currentOutputId, delta: currentTurnText });
        }
        if (currentStartedOutput) emitOutput({ kind: "accepted", outputId: currentOutputId });
        emitEnvelope(finalStatus === "completed" ? "run.completed" : "run.partial",
          { stop_reason: stopReason, ...(finalStatus === "completed" ? {} : { reason: "runtime_partial" }) });
        await outputQueue;

        if (currentTurnText.trim() !== "") {
          const mergedUser = allSteers.length === 0
            ? context.input.message
            : [context.input.message, ...allSteers.map((entry) => `[Follow-up] ${entry}`)].join("\n\n");
          this.#transcripts.append(context.input.sessionScopeId, mergedUser, currentTurnText);
        }

        return {
          correlationId: context.input.correlationId,
          runtimeSessionId,
          runtimeRunId,
          status: finalStatus,
          resultText: currentTurnText,
          errorText: "",
        };
      }
    } catch (error) {
      finalizing = true;
      const stderrTail = currentConn?.stderr() ?? "";
      const errorText = timedOut
        ? "timeout"
        : cancelled
          ? "cancelled"
          : error instanceof Error
            ? `${error.message}${stderrTail.trim() === "" ? "" : ` (${stderrTail.trim().slice(-300)})`}`
            : String(error);
      activeRun.status = cancelled ? "cancelled" : "failed";
      if (currentStartedOutput) emitOutput({ kind: "discarded", outputId: currentOutputId, reasonCode: cancelled ? "cancelled" : "provider_error" });
      if (cancelled) {
        emitEnvelope("run.cancelled", { code: "cancelled", message: errorText });
      } else {
        const failure = classifyAcpFailure(error, stderrTail);
        emitEnvelope("run.failed", {
          code: failure.code,
          message: errorText,
          agent: resolved.preset.label.replace(/ \(ACP\)$/u, ""),
          ...(failure.httpStatus === undefined ? {} : { http_status: failure.httpStatus }),
          ...(failure.identifier === undefined ? {} : { identifier: failure.identifier }),
          ...(retried ? { retried: true } : {}),
        });
      }
      await outputQueue;
      // If the run never even started (e.g. initialize/session/onStarted failed), propagate rejection so dispatch reports failure cleanly.
      if (!notifiedStarted) throw error;
      return {
        correlationId: context.input.correlationId,
        runtimeSessionId,
        runtimeRunId,
        status: "failed",
        resultText: "",
        errorText,
      };
    } finally {
      finalizing = true;
      clearSteerTimer();
      context.signal?.removeEventListener("abort", onExternalAbort);
      if (deadlineTimer !== null) clearTimeout(deadlineTimer);
      abortController.abort();
      if (currentConn !== null) {
        await currentConn.terminate();
      }
      await mcpBridge?.close().catch(() => {});
      // Keep terminal status briefly readable for status/await closure checks, then forget.
      const cleanup = setTimeout(() => {
        if (this.#active.get(runtimeRunId) === activeRun) this.#active.delete(runtimeRunId);
      }, 60_000);
      (cleanup as { unref?: () => void }).unref?.();
    }
  }
}
