import { afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ChannelReactionError,
  type ChannelAdapter,
  type ChannelCapabilities,
  type ChannelHealth,
  type FinalizedSend,
  type InboundMedia,
  type MessageTarget,
  type SendReceipt,
  type StreamStart,
  type StreamUpdate,
} from "../../src/channels/contracts.ts";
import type { OutboundMessage } from "../../src/domain.ts";
import {
  ForgetEpochChangedError,
  type GenericRunInput,
  type KnowledgeAnalysisInput,
  type RuntimeRunOptions,
  type RuntimeRunResult,
} from "../../src/runtime/runtime-host.ts";
import type {
  UnifiedIntakeDecision,
  UnifiedIntakeInput,
} from "../../src/intake/intake-model.ts";
import type { KnowledgeObservation } from "../../src/knowledge/conversation-observer.ts";
import { resolveMemoryBlocks, resolveMemorySlot } from "../../src/knowledge/memory-profile.ts";
import type {
  CodingTaskExecutionOutcome,
  CodingTaskExecutor,
} from "../../src/coding/task-scheduler.ts";
import type {
  CodingTaskBriefV1,
  CodingTaskBriefV2,
} from "../../src/coding/task-model.ts";
import { Registry } from "../../src/storage/registry.ts";
import { WorkspaceManager } from "../../src/workspaces/workspace-manager.ts";
import type { QcaDelegateProbe } from "../../src/qca/delegate-roster.ts";

const fixtures: Array<{
  root: string;
  registry: Registry;
  workspaceManager: WorkspaceManager;
  beforeDispose: Array<() => void | Promise<void>>;
}> = [];

type FixtureCodingTaskBrief =
  | (Omit<CodingTaskBriefV1, "source"> & { source: "model" })
  | (Omit<CodingTaskBriefV2, "source"> & { source: "model" });

type FixtureIntakePreparation =
  | { status: "ready"; brief: FixtureCodingTaskBrief }
  | { status: "clarification_required"; question: string };

export async function disposeDispatchFixtures(): Promise<void> {
  for (const fixture of fixtures.splice(0)) {
    try {
      for (const dispose of fixture.beforeDispose) await dispose();
    } finally {
      fixture.workspaceManager.close();
      fixture.registry.close();
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }
}

afterEach(disposeDispatchFixtures);

export class FakeRuntime {
  readonly calls: GenericRunInput[] = [];
  readonly intakeCalls: UnifiedIntakeInput[] = [];
  readonly knowledgeCalls: KnowledgeAnalysisInput[] = [];
  readonly cursors: number[] = [];
  readonly submittedCorrelations = new Set<string>();
  readonly runGates = new Map<string, Promise<void>>();
  /** M4 emulation: admission_seq frozen per inbox. */
  readonly memorySeq = new Map<string, number>();
  runError: Error = new Error("fixture Runtime failure");
  imageInputSupported = true;
  /**
   * Emulates RuntimeHost's L4/L6 admission: when attached, a foreground run
   * with a forget epoch rechecks the epoch before "submission" and writes the
   * immutable lineage row the real host writes with accepted_run_id.
   */
  registry: Registry | null = null;
  /** Test hook before the fixture's L4 epoch check (a forget "between assembly and session selection"). */
  beforeRun: ((input: GenericRunInput) => void) | null = null;
  /** Test hook between the last epoch check and "Runtime acceptance". */
  beforeAccept: ((input: GenericRunInput) => void) | null = null;
  /** Test hook run before the Run completes (after acceptance). */
  beforeComplete: ((input: GenericRunInput) => void | Promise<void>) | null = null;

  async supportsImageInput(_modelId: string): Promise<boolean> {
    return this.imageInputSupported;
  }

  constructor(private failuresRemaining = 0) {}

  intentFailuresRemaining = 0;
  malformedIntake = false;
  knowledgeFailuresRemaining = 0;
  intakeGate: Promise<void> | null = null;
  knowledgeResult: KnowledgeObservation | null = null;
  preparationResult: FixtureIntakePreparation = {
    status: "ready",
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "修改请求涉及的代码并完成验证",
      steps: ["检查当前实现", "完成改动并运行测试"],
      deliverables: [],
      source: "model",
    },
  };
  runStatus: RuntimeRunResult["status"] = "completed";
  runResultText: string | null = null;
  emptyFailedResult = false;
  /** Raw Runtime events replayed through `onEvent` before the run settles. */
  runtimeEvents: Array<Record<string, unknown>> = [];
  intakeDecision: UnifiedIntakeDecision | null = null;
  intentPreview: {
    selectedCapability: "assistant" | "coding";
    intent: string;
    workflow: string;
    confidence: number;
    requiresWrite: boolean;
  } = {
    selectedCapability: "assistant",
    intent: "conversation",
    workflow: "conversation",
    confidence: 1,
    requiresWrite: false,
  };

  async resolveIntake(input: UnifiedIntakeInput): Promise<UnifiedIntakeDecision> {
    this.intakeCalls.push(input);
    await this.intakeGate;
    if (this.intentFailuresRemaining > 0) {
      this.intentFailuresRemaining -= 1;
      throw new Error("fixture intent preview failure");
    }
    if (this.malformedIntake) {
      return {
        schemaVersion: "broken",
        status: "ready",
      } as unknown as UnifiedIntakeDecision;
    }
    if (this.intakeDecision !== null) return this.intakeDecision;
    if (this.preparationResult.status === "clarification_required") {
      return {
        schemaVersion: "voxloom.intake-decision.v1",
        status: "clarification_required",
        question: this.preparationResult.question,
        source: "model",
      };
    }
    if (this.intentPreview.selectedCapability === "assistant") {
      return {
        schemaVersion: "voxloom.intake-decision.v1",
        status: "ready",
        route: "sync_answer",
        confidence: this.intentPreview.confidence,
        source: "model",
      };
    }
    const brief = this.preparationResult.brief;
    return brief.schemaVersion === "voxloom.coding-task-brief.v2"
      ? {
          schemaVersion: "voxloom.intake-decision.v2",
          status: "ready",
          route: "coding_task",
          confidence: this.intentPreview.confidence,
          requiresWrite: this.intentPreview.requiresWrite,
          brief,
          source: "model",
        }
      : {
          schemaVersion: "voxloom.intake-decision.v1",
          status: "ready",
          route: "coding_task",
          confidence: this.intentPreview.confidence,
          requiresWrite: this.intentPreview.requiresWrite,
          brief,
          source: "model",
        };
  }

  /** Test hook inside the observer model call (after its pass row was written). */
  beforeAnalyze: ((input: KnowledgeAnalysisInput) => void) | null = null;

  async analyzeKnowledge(input: KnowledgeAnalysisInput): Promise<KnowledgeObservation | null> {
    this.knowledgeCalls.push(input);
    this.beforeAnalyze?.(input);
    if (this.knowledgeFailuresRemaining > 0) {
      this.knowledgeFailuresRemaining -= 1;
      throw new Error("fixture knowledge analysis failure");
    }
    return this.knowledgeResult;
  }

  async run(
    input: GenericRunInput,
    options: RuntimeRunOptions = {},
  ): Promise<RuntimeRunResult> {
    const foreground = /^([^:]+):foreground(?::|$)/u.exec(input.sessionScopeId);
    this.beforeRun?.(input);
    if (foreground !== null && input.forgetEpoch !== undefined &&
        input.forgetEpoch.current() !== input.forgetEpoch.expected) {
      throw new ForgetEpochChangedError("select_session");
    }
    // M4: emulate RuntimeHost's injection snapshot (freeze once per inbox,
    // recheck before each "submission", bind after acceptance) so recorded
    // calls carry the same rendered memory sections the real host submits.
    let bind: (() => void) | null = null;
    const withSections = (sections: readonly string[]): GenericRunInput => ({
      ...input, instructions: resolveMemorySlot(input.instructions, sections),
      ...(input.instructionBlocks === undefined ? {} : { instructionBlocks: resolveMemoryBlocks(input.instructionBlocks, sections) }),
    });
    let resolved: GenericRunInput = withSections([]);
    if (foreground !== null && input.memory !== undefined) {
      const memory = input.memory;
      let seq = this.memorySeq.get(input.correlationId);
      if (seq === undefined) {
        seq = memory.freeze({ inboxId: input.correlationId, runtimeSessionId: `session:${input.sessionScopeId}`,
          sourceForgetEpoch: input.forgetEpoch?.expected ?? null });
        this.memorySeq.set(input.correlationId, seq);
      }
      const admissionSeq = seq;
      const checked = memory.recheck(input.correlationId, admissionSeq);
      resolved = withSections(checked.sections);
      bind = () => memory.bind(input.correlationId, admissionSeq, checked.candidateIds, `run:${input.correlationId}`);
    }
    this.calls.push(resolved);
    // Emulates the host's manifest report so dispatcher wiring (trace step) is observable.
    options.onContextManifest?.({
      schema: "voxloom.context-manifest.v1", correlationId: input.correlationId, runtimeSessionId: "fake-session", sessionGeneration: 1, runtimeRunId: null,
      requestedMode: "plan", accessMode: "read_only", capabilitiesDigest: "fake", textGuards: [],
      blocks: (input.instructionBlocks ?? []).map(block => ({ name: block.name, digest: "fake", bytes: Buffer.byteLength(block.text, "utf8"), stability: block.stability })),
      prefixDigest: "fake", suffixDigest: "fake",
      sessionWindow: { count: input.sessionWindow?.length ?? 0, bytes: 0, messageIds: (input.sessionWindow ?? []).map(message => message.messageId), sameRuntimeSession: 0, dedupedMessageIds: [] },
      memory: { profile: 0, retrieval: 0 }, skills: 0, mcpServers: 0, attachments: 0, files: 0, model: input.modelId,
    });
    this.cursors.push(options.afterSequence ?? 0);
    this.submittedCorrelations.add(input.correlationId);
    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      throw this.runError;
    }
    this.beforeAccept?.(input);
    bind?.();
    if (foreground !== null && input.forgetEpoch !== undefined && this.registry !== null &&
        this.registry.getRunLineage(`run:${input.correlationId}`) === null) {
      this.registry.appendRunLineage({
        runtimeRunId: `run:${input.correlationId}`,
        installationId: foreground[1]!,
        sessionScopeId: input.sessionScopeId,
        runtimeSessionId: `session:${input.sessionScopeId}`,
        sourceForgetEpoch: input.forgetEpoch.expected,
        sourceKind: "foreground",
        inboxId: input.correlationId,
        codingTaskId: null,
        createdAt: Date.now(),
      });
    }
    await this.runGates.get(input.message);
    await this.beforeComplete?.(input);
    const resultText = this.runResultText ?? `answer:${input.message}`;
    const events = [
      {
        sequence: 1,
        outputId: `output:${input.correlationId}`,
        occurredAt: 1,
        kind: "started" as const,
      },
      {
        sequence: 2,
        outputId: `output:${input.correlationId}`,
        occurredAt: 2,
        kind: "delta" as const,
        delta: resultText,
      },
      {
        sequence: 3,
        outputId: `output:${input.correlationId}`,
        occurredAt: 3,
        kind: "accepted" as const,
      },
    ];
    for (const event of events) {
      if (event.sequence > (options.afterSequence ?? 0)) {
        await options.onOutput?.(event);
      }
    }
    for (const event of this.runtimeEvents) options.onEvent?.(event);
    const failedEmpty = this.runStatus === "failed" && this.emptyFailedResult;
    return {
      correlationId: input.correlationId,
      runtimeSessionId: `session:${input.sessionScopeId}`,
      runtimeRunId: `run:${input.correlationId}`,
      status: this.runStatus,
      resultText: failedEmpty ? "" : resultText,
      errorText: failedEmpty
        ? "checkpoint admission is outside the migration slice"
        : "",
    };
  }
}

export class FakeChannel implements ChannelAdapter {
  readonly sent: Array<{ target: MessageTarget; message: OutboundMessage }> = [];
  readonly reactions: MessageTarget[] = [];
  readonly removals: MessageTarget[] = [];
  readonly starts: StreamStart[] = [];
  readonly updates: StreamUpdate[] = [];
  state: ChannelHealth["state"] = "ready";
  streamingMessageCapability = true;
  reactionFailuresRemaining = 0;
  reactionUnknownFailuresRemaining = 0;
  removalFailuresRemaining = 0;
  fetchInboundMedia?: (input: {
    connectionId: string;
    downloadCode: string;
  }) => Promise<InboundMedia>;

  constructor(private failuresRemaining: number) {}

  async connect(): Promise<void> {}

  async disconnect(): Promise<void> {}

  capabilities(): ChannelCapabilities {
    return {
      reaction: true,
      streamingMessage: this.streamingMessageCapability,
      directSend: true,
      nativeReply: true,
      finalizedResultCard: true,
      feedbackActions: true,
      templateRevision: "fixture-v1",
      templateDigest: "sha256:fixture",
    };
  }

  async react(target: MessageTarget): Promise<void> {
    this.reactions.push(target);
    if (this.reactionUnknownFailuresRemaining > 0) {
      this.reactionUnknownFailuresRemaining -= 1;
      throw new ChannelReactionError("unknown", "fixture reaction outcome unknown");
    }
    if (this.reactionFailuresRemaining > 0) {
      this.reactionFailuresRemaining -= 1;
      throw new Error("fixture reaction apply failure");
    }
  }

  async removeReaction(target: MessageTarget): Promise<void> {
    this.removals.push(target);
    if (this.removalFailuresRemaining > 0) {
      this.removalFailuresRemaining -= 1;
      throw new Error("fixture reaction removal failure");
    }
  }

  async startStream(input: StreamStart): Promise<void> {
    this.starts.push(input);
  }

  async updateStream(input: StreamUpdate): Promise<void> {
    this.updates.push(input);
  }

  health(): ChannelHealth {
    return { state: this.state, detail: "fixture", updatedAt: 0 };
  }

  async send(target: MessageTarget, message: OutboundMessage): Promise<SendReceipt> {
    this.sent.push({ target, message });
    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      throw new Error("fixture outbound failure");
    }
    return {
      providerMessageId: `sent:${this.sent.length}`,
      mode: "proactive",
    };
  }

  async sendFinalized(input: FinalizedSend): Promise<SendReceipt> {
    const message = input.presentation.kind === "text"
      ? { text: input.presentation.text, format: input.presentation.format }
      : {
          text: `## ${input.presentation.title}\n\n${input.presentation.body}`,
          format: "markdown" as const,
        };
    return await this.send(input.target, message);
  }
}

export class FakeCodingExecutor implements CodingTaskExecutor {
  readonly calls: Parameters<CodingTaskExecutor["execute"]>[0][] = [];
  readonly gates = new Map<string, Promise<void>>();
  gate: Promise<void> | null = null;
  outcome: CodingTaskExecutionOutcome = {
    status: "completed",
    resultText: "implemented and verified",
    errorText: "",
    publicSummary: "implemented and verified",
    integrationState: "completed",
    completedAt: 1_100,
  };

  async execute(
    input: Parameters<CodingTaskExecutor["execute"]>[0],
  ): Promise<CodingTaskExecutionOutcome> {
    this.calls.push(input);
    await input.onPublicOutput?.({
      sequence: 1,
      outputId: `output:${input.task.taskId}`,
      occurredAt: 1,
      kind: "started",
    });
    await input.onPublicOutput?.({
      sequence: 2,
      outputId: `output:${input.task.taskId}`,
      occurredAt: 2,
      kind: "delta",
      delta: "正在实施并验证…",
    });
    await (this.gate ?? this.gates.get(input.task.taskId));
    await input.onPublicOutput?.({
      sequence: 3,
      outputId: `output:${input.task.taskId}`,
      occurredAt: 3,
      kind: "accepted",
    });
    return { ...this.outcome };
  }
}

export function makeDispatchFixture(
  options: {
    failFirstSend?: boolean;
    provider?: "dingtalk" | "feishu" | "workbench";
    runtimeFailures?: number;
    qcaDelegateProbe?: QcaDelegateProbe;
    /** Pipeline-level (R11: no longer an Agent field). */
    codingExecutionMode?: "background" | "foreground";
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-dispatch-"));
  const registry = Registry.open(join(root, "registry.sqlite"));
  const workspaceManager = new WorkspaceManager(join(root, "workspaces"));
  const beforeDispose: Array<() => void | Promise<void>> = [];
  fixtures.push({ root, registry, workspaceManager, beforeDispose });
  const provider = options.provider ?? "dingtalk";
  registry.createConnection({
    provider,
    connectionId: "c1",
    displayName: "DingTalk",
    clientId: `app-${crypto.randomUUID()}`,
    robotCode: "robot",
    secretRef: "dingtalk/c1",
    secretGeneration: 1,
  });
  registry.configureConnection(
    "c1",
    {
      defaultAgentId: null,
      streamingCardTemplateId: "template-1",
      codingCardTemplateId: "coding-template-1",
      streamingCardContentKey: "content",
      reactionEmoji: "👀",
    },
    1,
  );
  const runtime = new FakeRuntime(options.runtimeFailures ?? 0);
  runtime.registry = registry;
  const channel = new FakeChannel(options.failFirstSend === true ? 1 : 0);
  const codingExecutor = new FakeCodingExecutor();
  const codingWorkspaces = new Map<string, ReturnType<Registry["createCodingWorkspace"]>>();
  const codingWorkspaceByInstallation = new Map<string, ReturnType<Registry["createCodingWorkspace"]> | undefined>();
  const event = (
    conversationId: string,
    transportEventId: string,
    mentioned: boolean,
    text = "question",
    conversationKind: "group" | "direct" = "group",
    senderId = "user",
  ) => ({
    provider,
    connectionId: "c1",
    transportEventId,
    conversationId,
    conversationKind,
    conversationTitle: conversationId,
    senderId,
    senderDisplayName: senderId === "user" ? "User" : senderId,
    mentioned,
    messageType: "text" as const,
    text,
    occurredAt: 0,
    receivedAt: 0,
  });

  return {
    registry,
    workspaceManager,
    beforeDispose(dispose: () => void | Promise<void>) {
      beforeDispose.push(dispose);
    },
    runtime,
    channel,
    codingExecutor,
    dependencies: {
      registry,
      runtime,
      channels: channel,
      workerId: "fixture-worker",
      leaseMs: 100,
      maxAttempts: 3,
      workspaces: workspaceManager,
      codingExecutor,
      // R12: the pipeline's own repository source, standing in for a deployment that supplies one.
      codingRepositories: (installation: { installationId: string }) => {
        const workspace = codingWorkspaceByInstallation.get(installation.installationId);
        return workspace === undefined ? [] : [{ workspace, accessMode: "controlled_write" as const, isDefault: true }];
      },
      ...(options.codingExecutionMode === undefined ? {} : { codingExecutionMode: options.codingExecutionMode }),
      ...(options.qcaDelegateProbe === undefined
        ? {}
        : { qcaDelegateProbe: options.qcaDelegateProbe }),
    },
    bind(
      conversationId: string,
      displayName: string,
      instructions: string,
      options: {
        codingWorkspace?: boolean;
        conversationKind?: "group" | "direct";
        dreamTime?: string | null;
        dreamTimeOverride?: string | null;
        knowloomKbs?: readonly string[];
        discloseCodePaths?: boolean;
      } = {},
    ) {
      registry.discover({
        provider,
        connectionId: "c1",
        conversationId,
        conversationKind: options.conversationKind ?? "group",
        displayName: conversationId,
        seenAt: 1,
      });
      const agent = registry.createAgent({
        displayName,
        instructions,
        modelId: "fixture:model",
        ...(options.dreamTime === undefined ? {} : { dreamTime: options.dreamTime }),
        ...(options.knowloomKbs === undefined ? {} : { knowloomKbs: [...options.knowloomKbs] }),
        ...(options.discloseCodePaths === undefined
          ? {}
          : { discloseCodePaths: options.discloseCodePaths }),
      });
      // R12: a repository is no longer installation configuration; the coding-pipeline tests still need a
      // workspace record to admit tasks against, so it is created beside the binding and looked up by installation.
      if (options.codingWorkspace === true) {
        const repositoryRoot = join(root, "repositories", conversationId);
        mkdirSync(repositoryRoot, { recursive: true });
        codingWorkspaces.set(conversationId, registry.createCodingWorkspace({
          displayName: `${conversationId} repository`,
          rootPath: repositoryRoot,
        }));
      }
      const installation = registry.bindGroup(
        "c1",
        conversationId,
        agent.agentId,
        null,
        {
          ...(options.dreamTimeOverride === undefined
            ? {}
            : { dreamTimeOverride: options.dreamTimeOverride }),
        },
      );
      codingWorkspaceByInstallation.set(installation.installationId, codingWorkspaces.get(conversationId));
      return installation;
    },
    /** The coding workspace record `bind(..., { codingWorkspace: true })` created for this installation. */
    codingWorkspaceOf(installation: { installationId: string }) {
      const workspace = codingWorkspaceByInstallation.get(installation.installationId);
      if (workspace === undefined) throw new Error("fixture: installation has no coding workspace");
      return workspace;
    },
    createQcaDelegateAgent(displayName = "远端专家") {
      return registry.createAgent({
        displayName,
        instructions: "Private remote instructions.",
        serviceProfile: { portrait: "robot", specialty: "", tagline: "", intro: "在云端沙箱里执行独立的调研与验证任务。", example: "" },
        modelId: "fixture:model",
        kind: "qca",
        qcaAgentId: "agent_00o8tennlspa8gg24bn9",
        qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
      });
    },
    accept(conversationId: string, transportEventId: string, mentioned: boolean) {
      return registry.acceptEvent(
        event(conversationId, transportEventId, mentioned),
      ).inboxId;
    },
    acceptText(
      conversationId: string,
      transportEventId: string,
      mentioned: boolean,
      text: string,
      senderId = "user",
    ) {
      return registry.acceptEvent(
        event(conversationId, transportEventId, mentioned, text, "group", senderId),
      ).inboxId;
    },
    acceptMention(
      conversationId: string,
      transportEventId: string,
      text: string,
      senderId = "user",
    ) {
      return registry.acceptEvent(
        event(conversationId, transportEventId, true, text, "group", senderId),
      ).inboxId;
    },
    acceptDirect(conversationId: string, transportEventId: string, text: string) {
      return registry.acceptEvent(
        event(conversationId, transportEventId, false, text, "direct"),
      ).inboxId;
    },
    acceptImage(
      conversationId: string,
      transportEventId: string,
      downloadCodes: readonly string[],
      text = "",
    ) {
      const base = event(
        conversationId,
        transportEventId,
        true,
        text,
        "group",
      );
      return registry.acceptEvent({
        ...base,
        messageType: text === "" ? "image" : "rich_text",
        attachments: downloadCodes.map((downloadCode) => ({
          kind: "image" as const,
          downloadCode,
          filename: "",
        })),
      }).inboxId;
    },
    createDefaultAgent(
      displayName = "Default Agent",
      instructions = "Default instructions",
    ) {
      const agent = registry.createAgent({
        displayName,
        instructions,
        modelId: "fixture:model",
      });
      const current = registry.getConnection("c1")!;
      registry.configureConnection(
        "c1",
        {
          defaultAgentId: agent.agentId,
          streamingCardTemplateId: current.streamingCardTemplateId,
          streamingCardContentKey: current.streamingCardContentKey,
        },
        current.revision,
      );
      return agent;
    },
    clearStreamingTemplate() {
      const current = registry.getConnection("c1")!;
      registry.configureConnection(
        "c1",
        {
          defaultAgentId: current.defaultAgentId,
          streamingCardTemplateId: null,
          streamingCardContentKey: current.streamingCardContentKey,
        },
        current.revision,
      );
    },
    clearCodingTemplate() {
      const current = registry.getConnection("c1")!;
      registry.configureConnection(
        "c1",
        {
          defaultAgentId: current.defaultAgentId,
          streamingCardTemplateId: current.streamingCardTemplateId,
          codingCardTemplateId: null,
          streamingCardContentKey: current.streamingCardContentKey,
        },
        current.revision,
      );
    },
  };
}
