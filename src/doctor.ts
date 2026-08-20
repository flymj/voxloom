import { intentResolution, llmGateway } from "@aerie/agent-core";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { BUILD_INFO } from "./build-info.ts";
import type {
  ChannelAdapter,
  ChannelCapabilities,
  ChannelHealth,
  MessageTarget,
  SendReceipt,
  StreamStart,
  StreamUpdate,
} from "./channels/contracts.ts";
import { resolvePaths, type VoxLoomPaths } from "./config/paths.ts";
import { Dispatcher } from "./dispatch/dispatcher.ts";
import type { OutboundMessage } from "./domain.ts";
import { materializeRuntimePack } from "./runtime/pack.ts";
import { RuntimeHost, type RuntimeIdentity } from "./runtime/runtime-host.ts";
import {
  redact,
  type CredentialStore,
} from "./secrets/credential-store.ts";
import { Registry } from "./storage/registry.ts";

export interface DoctorReport {
  ok: boolean;
  binaryMode: string;
  dataDir: string;
  configuredRuntimeModel: string;
  credentialFileMode: string;
  taskPack: "ready" | "failed";
  runtimePack: "ready" | "failed";
  duplicateClientIdCount: number;
  enabledConnections: number;
  runtime: RuntimeIdentity | { unavailable: true };
  voxloomSourceRevision: string;
  voxloomSourceDirty: boolean;
  runtimeSourceRevision: string;
  runtimeSourceDirty: boolean;
  sdk: {
    dingtalkStream: string;
    dingtalkOpenApi: string;
  };
  issues: string[];
  deepVerticalLoop?: "passed" | "failed";
  runtimeOutputProjection?: "passed" | "failed";
  messageLifecycle?: "passed" | "failed";
  runtimeMode?: "in_process";
}

export interface ConnectionReadinessReport {
  ok: boolean;
  duplicateClientIdCount: number;
  enabledConnections: number;
  issues: string[];
}

type DoctorLifecyclePhase = "reaction" | "stream-start" | "reaction-remove" | "stream-update" | "stream-final";

class DoctorChannel implements ChannelAdapter {
  readonly sent: Array<{ target: MessageTarget; message: OutboundMessage }> = [];
  readonly starts: StreamStart[] = [];
  readonly updates: StreamUpdate[] = [];
  readonly lifecycle: Array<{
    inboundTransportEventId: string;
    phase: DoctorLifecyclePhase;
  }> = [];
  readonly #streamEvents = new Map<string, string>();

  async connect(): Promise<void> {}

  async disconnect(): Promise<void> {}

  capabilities(): ChannelCapabilities {
    return { reaction: true, streamingMessage: true, directSend: true };
  }

  async react(target: MessageTarget, _reaction: "👀"): Promise<void> {
    this.lifecycle.push({
      inboundTransportEventId: target.inboundTransportEventId,
      phase: "reaction",
    });
  }

  async removeReaction(target: MessageTarget, _reaction: "👀"): Promise<void> {
    this.lifecycle.push({
      inboundTransportEventId: target.inboundTransportEventId,
      phase: "reaction-remove",
    });
  }

  async startStream(input: StreamStart): Promise<void> {
    this.starts.push(input);
    this.#streamEvents.set(
      input.streamId,
      input.target.inboundTransportEventId,
    );
    this.lifecycle.push({
      inboundTransportEventId: input.target.inboundTransportEventId,
      phase: "stream-start",
    });
  }

  async updateStream(input: StreamUpdate): Promise<void> {
    this.updates.push(input);
    const inboundTransportEventId = this.#streamEvents.get(input.streamId);
    if (inboundTransportEventId === undefined) {
      throw new Error("doctor stream update has no matching start");
    }
    this.lifecycle.push({
      inboundTransportEventId,
      phase: input.final ? "stream-final" : "stream-update",
    });
  }

  health(): ChannelHealth {
    return { state: "ready", detail: "doctor fixture", updatedAt: 0 };
  }

  async send(target: MessageTarget, message: OutboundMessage): Promise<SendReceipt> {
    this.sent.push({ target, message });
    return {
      providerMessageId: `doctor:${this.sent.length}`,
      mode: "proactive",
    };
  }
}

function modelDecision(): Record<string, unknown> {
  return {
    schema_version: "flyclaw.intent.model-decision.v1",
    status: "resolved",
    goal: {
      goal: "Answer the question.",
      original_language_summary: "回答问题",
      constraints: [],
      requested_output: "brief response",
      referenced_turn_refs: [],
      referenced_resource_refs: [],
      grounding_scope: {},
    },
    capability_requirements: [],
    path: {
      revision: 1,
      hypotheses: [],
      steps: [
        {
          step_id: "respond",
          purpose: "answer directly",
          capability_requirement_ids: [],
          expected_observations: [],
          evidence_goal_ids: [],
          adaptable: true,
        },
      ],
      stop_conditions: [
        {
          condition_id: "answered",
          kind: "goal_satisfied",
          description: "Answered.",
        },
      ],
      clarification_points: [],
    },
    evidence_requirements: [],
    requested_effects: [],
    clarification: { required: false, question: "", reason_code: "" },
    confidence: 0.99,
  };
}

function scriptedTurnSet(answer: string): llmGateway.ModelStreamEvent[][] {
  const decision = modelDecision();
  const digest = intentResolution.digestJson(
    intentResolution.dumpModelIntentDecision(
      intentResolution.makeModelIntentDecision(decision),
    ),
  );
  return [
    [
      { kind: "model.request.started", payload: { request_id: "intent" } },
      {
        kind: "model.content.delta",
        payload: { delta: JSON.stringify(decision) },
      },
      { kind: "model.stop", payload: { reason: "stop" } },
    ],
    [
      { kind: "model.request.started", payload: { request_id: "coverage" } },
      {
        kind: "model.content.delta",
        payload: {
          delta: JSON.stringify({
            schema_version: "flyclaw.intent.model-coverage-review.v1",
            reviewed_resolution_digest: digest,
            verdict: "complete",
            omissions: [],
            clarification_question: "",
            confidence: 0.99,
          }),
        },
      },
      { kind: "model.stop", payload: { reason: "stop" } },
    ],
    [
      { kind: "model.request.started", payload: { request_id: "answer" } },
      { kind: "model.content.delta", payload: { delta: answer } },
      { kind: "model.stop", payload: { reason: "stop" } },
    ],
  ];
}

function inspectModelCatalog(paths: VoxLoomPaths, issues: string[]): string {
  const path = join(paths.runtimeDataDir, "runtime-models.json");
  if (!existsSync(path)) return "not_configured";
  try {
    const document = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof document !== "object" || document === null) throw new Error("not an object");
    const catalog = (document as { catalog?: unknown }).catalog;
    if (typeof catalog !== "object" || catalog === null || Array.isArray(catalog)) {
      throw new Error("catalog is unavailable");
    }
    const models = Object.keys(catalog).sort();
    return models[0] ?? "not_configured";
  } catch (error) {
    issues.push(
      `Runtime model catalog is unreadable: ${error instanceof Error ? error.message : String(error)}`,
    );
    return "not_configured";
  }
}

interface RawConnectionReadiness extends ConnectionReadinessReport {
  redactionValues: string[];
}

function collectConnectionReadiness(
  registry: Registry,
  credentials: CredentialStore,
): RawConnectionReadiness {
  const issues: string[] = [];
  const connections = registry.listConnections();
  const enabledConnections = connections.filter((item) => item.enabled);
  const seenClientIds = new Set<string>();
  const duplicateClientIds = [...new Set(
    connections.flatMap((connection) => {
      if (seenClientIds.has(connection.clientId)) return [connection.clientId];
      seenClientIds.add(connection.clientId);
      return [];
    }),
  )];
  if (duplicateClientIds.length > 0) issues.push("duplicate DingTalk ClientIDs");
  const redactionValues = connections.flatMap((connection) => [
    connection.clientId,
    connection.robotCode,
    connection.secretRef,
  ]);
  for (const connection of enabledConnections) {
    try {
      const credential = credentials.getDingTalkSecret(connection.secretRef);
      redactionValues.push(credential.value);
      if (credential.generation !== connection.secretGeneration) {
        issues.push(`credential generation mismatch for ${connection.connectionId}`);
      }
    } catch {
      issues.push(`credential unavailable for ${connection.connectionId}`);
    }
    if (connection.defaultAgentId !== null) {
      const defaultAgent = registry.getAgent(connection.defaultAgentId);
      if (defaultAgent === null || !defaultAgent.enabled) {
        issues.push(
          `configured default Agent is unavailable for connection ${connection.connectionId}`,
        );
      }
    }
    if (connection.streamingCardTemplateId === null) {
      issues.push(
        `streaming card template is not configured for connection ${connection.connectionId}`,
      );
    }
  }
  return {
    ok: issues.length === 0,
    duplicateClientIdCount: duplicateClientIds.length,
    enabledConnections: enabledConnections.length,
    issues,
    redactionValues,
  };
}

export function inspectConnectionReadiness(
  registry: Registry,
  credentials: CredentialStore,
): ConnectionReadinessReport {
  const { redactionValues, ...report } = collectConnectionReadiness(
    registry,
    credentials,
  );
  return redact(report, redactionValues) as ConnectionReadinessReport;
}

interface DeepVerticalLoopResult {
  runtime: RuntimeIdentity;
  runtimeOutputProjection: "passed";
  messageLifecycle: "passed";
}

function assertLifecycle(
  channel: DoctorChannel,
  transportEventIds: readonly string[],
): void {
  for (const transportEventId of transportEventIds) {
    const phases = channel.lifecycle
      .filter((item) => item.inboundTransportEventId === transportEventId)
      .map((item) => item.phase);
    const reaction = phases.indexOf("reaction");
    const streamStart = phases.indexOf("stream-start");
    const reactionRemove = phases.indexOf("reaction-remove");
    const streamFinal = phases.lastIndexOf("stream-final");
    if (
      reaction < 0 ||
      streamStart <= reaction ||
      reactionRemove <= streamStart ||
      streamFinal <= reactionRemove ||
      phases.filter((phase) => phase === "stream-start").length !== 1 ||
      phases.filter((phase) => phase === "stream-final").length !== 1
    ) {
      throw new Error(
        `deep message lifecycle is out of order for ${transportEventId}: ${phases.join(",")}`,
      );
    }
  }
}

async function deepVerticalLoop(paths: VoxLoomPaths): Promise<DeepVerticalLoopResult> {
  mkdirSync(paths.root, { recursive: true });
  const deepRoot = mkdtempSync(join(paths.root, ".doctor-deep-"));
  const deepPaths = resolvePaths(deepRoot);
  mkdirSync(deepPaths.runtimeDataDir, { recursive: true });
  writeFileSync(
    join(deepPaths.runtimeDataDir, "runtime-models.json"),
    JSON.stringify({
      schema_version: "flyclaw.runtime.models.v1",
      providers: { fixture: { label: "Fixture" } },
      catalog: {
        "fixture:model": {
          id: "fixture:model",
          provider: "fixture",
          label: "Fixture",
          capabilities: ["text_generation"],
        },
      },
    }),
    "utf8",
  );
  const turns = [
    ...scriptedTurnSet("doctor-answer-a"),
    ...scriptedTurnSet("doctor-answer-b"),
  ];
  const registry = Registry.open(deepPaths.registryDb);
  let runtime: RuntimeHost | null = null;
  try {
    runtime = await RuntimeHost.start({
      paths: deepPaths,
      sessionStore: registry,
      modelGateway: new llmGateway.ScriptedCorpusGateway(turns),
    });
    const observeMs = Number(process.env.VOXLOOM_PROCESS_TREE_OBSERVE_MS ?? "0");
    if (Number.isSafeInteger(observeMs) && observeMs > 0 && observeMs <= 10_000) {
      await Bun.sleep(observeMs);
    }
    registry.createConnection({
      connectionId: "doctor-connection",
      displayName: "Doctor",
      clientId: `doctor-${crypto.randomUUID()}`,
      robotCode: "doctor-robot",
      secretRef: "doctor/unused",
      secretGeneration: 1,
    });
    registry.configureConnection(
      "doctor-connection",
      {
        defaultAgentId: null,
        streamingCardTemplateId: "doctor-template",
        streamingCardContentKey: "content",
      },
      1,
    );
    const questions = [
      { conversationId: "doctor-group-a", name: "Doctor A", instruction: "A" },
      { conversationId: "doctor-group-b", name: "Doctor B", instruction: "B" },
    ];
    const inboxIds: string[] = [];
    const transportEventIds: string[] = [];
    for (const [index, item] of questions.entries()) {
      registry.discover({
        provider: "dingtalk",
        connectionId: "doctor-connection",
        conversationId: item.conversationId,
        conversationKind: "group",
        displayName: item.conversationId,
        seenAt: index,
      });
      const agent = registry.createAgent({
        displayName: item.name,
        instructions: item.instruction,
        modelId: "fixture:model",
        capabilityPacks: ["assistant"],
      });
      registry.bindGroup(
        "doctor-connection",
        item.conversationId,
        agent.agentId,
        null,
      );
      const transportEventId = `doctor-event-${index}`;
      transportEventIds.push(transportEventId);
      inboxIds.push(registry.acceptEvent({
        provider: "dingtalk",
        connectionId: "doctor-connection",
        transportEventId,
        conversationId: item.conversationId,
        conversationKind: "group",
        conversationTitle: item.conversationId,
        senderId: "doctor-user",
        senderDisplayName: "Doctor",
        mentioned: true,
        messageType: "text",
        text: `doctor question ${index}`,
        occurredAt: index,
        receivedAt: index,
      }).inboxId);
    }
    const channel = new DoctorChannel();
    const runtimeFailures: string[] = [];
    const dispatcher = new Dispatcher({
      registry,
      runtime: {
        run: async (input, options) => {
          try {
            return await runtime!.run(input, options);
          } catch (error) {
            runtimeFailures.push(
              error instanceof Error ? error.message : String(error),
            );
            throw error;
          }
        },
      },
      channels: channel,
      workerId: "doctor",
      leaseMs: 1_000,
      maxAttempts: 1,
    });
    await dispatcher.tick(10);
    await dispatcher.tick(11);
    const replies = channel.updates
      .filter((item) => item.final)
      .map((item) => item.content);
    if (
      replies.length !== 2 ||
      new Set(replies).size !== 2 ||
      registry.count("runtime_sessions") !== 2
    ) {
      const runs = inboxIds.map((inboxId) => registry.getRun(inboxId));
      throw new Error(
        `deep vertical loop did not preserve two isolated replies: ${JSON.stringify({ replies, runs, runtimeFailures })}`,
      );
    }
    const outputProjected = inboxIds.every((inboxId) => {
      const effect = registry.getMessageEffect(inboxId);
      return (
        effect !== null &&
        effect.runtimeCursor > 0 &&
        effect.outputId !== "" &&
        effect.outputDisposition === "accepted" &&
        effect.cardState === "finalized"
      );
    });
    if (!outputProjected) {
      throw new Error("deep Runtime public output was not durably projected");
    }
    assertLifecycle(channel, transportEventIds);
    return {
      runtime: runtime.identity(),
      runtimeOutputProjection: "passed",
      messageLifecycle: "passed",
    };
  } finally {
    if (runtime !== null) await runtime.close();
    registry.close();
    rmSync(deepRoot, { recursive: true, force: true });
  }
}

export async function runDoctor(
  paths: VoxLoomPaths,
  registry: Registry,
  credentials: CredentialStore,
  deep: boolean,
): Promise<DoctorReport> {
  const connectionReadiness = collectConnectionReadiness(registry, credentials);
  const issues = [...connectionReadiness.issues];
  const diagnosticSecrets = connectionReadiness.redactionValues;

  let credentialFileMode = "not_created";
  if (existsSync(paths.credentialsFile)) {
    credentialFileMode = `0${(statSync(paths.credentialsFile).mode & 0o777).toString(8)}`;
    if (credentialFileMode !== "0600") issues.push("credential file mode is not 0600");
  }
  const configuredRuntimeModel = inspectModelCatalog(paths, issues);
  if (
    connectionReadiness.enabledConnections > 0 &&
    configuredRuntimeModel === "not_configured"
  ) {
    issues.push("enabled channels require a configured Runtime model");
  }
  let taskPack: DoctorReport["taskPack"] = "ready";
  try {
    materializeRuntimePack(paths.runtimePackDir);
  } catch (error) {
    taskPack = "failed";
    issues.push(
      `Task Pack materialization failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let runtime: DoctorReport["runtime"] = { unavailable: true };
  let runtimeOutputProjection: DoctorReport["runtimeOutputProjection"];
  let messageLifecycle: DoctorReport["messageLifecycle"];
  if (deep) {
    try {
      const deepResult = await deepVerticalLoop(paths);
      runtime = deepResult.runtime;
      runtimeOutputProjection = deepResult.runtimeOutputProjection;
      messageLifecycle = deepResult.messageLifecycle;
    } catch (error) {
      runtimeOutputProjection = "failed";
      messageLifecycle = "failed";
      issues.push(
        `deep vertical loop failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    let host: RuntimeHost | null = null;
    try {
      host = await RuntimeHost.start({ paths, sessionStore: registry });
      runtime = host.identity();
    } catch (error) {
      issues.push(
        `Runtime startup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (host !== null) await host.close();
    }
  }

  const deepPassed = deep && !("unavailable" in runtime);
  const report: DoctorReport = {
    ok: issues.length === 0,
    binaryMode: BUILD_INFO.binaryMode,
    dataDir: paths.root,
    configuredRuntimeModel,
    credentialFileMode,
    taskPack,
    runtimePack: taskPack,
    duplicateClientIdCount: connectionReadiness.duplicateClientIdCount,
    enabledConnections: connectionReadiness.enabledConnections,
    runtime,
    voxloomSourceRevision: BUILD_INFO.voxloomSourceRevision,
    voxloomSourceDirty: BUILD_INFO.voxloomSourceDirty,
    runtimeSourceRevision: BUILD_INFO.runtimeSourceRevision,
    runtimeSourceDirty: BUILD_INFO.runtimeSourceDirty,
    sdk: {
      dingtalkStream: BUILD_INFO.dingtalkStreamVersion,
      dingtalkOpenApi: BUILD_INFO.dingtalkOpenApiVersion,
    },
    issues,
  };
  if (deep) {
    report.deepVerticalLoop = deepPassed ? "passed" : "failed";
    report.runtimeOutputProjection = runtimeOutputProjection ?? "failed";
    report.messageLifecycle = messageLifecycle ?? "failed";
    report.runtimeMode = "in_process";
  }
  return redact(report, diagnosticSecrets) as DoctorReport;
}
