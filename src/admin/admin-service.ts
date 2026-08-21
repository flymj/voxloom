import type {
  AgentCreateInput,
  AgentDefinition,
  ChannelConnection,
  CodingWorkspaceDefinition,
  ConversationInstallation,
} from "../domain.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import {
  type Registry,
  RevisionConflictError,
} from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import { CodingTaskService } from "../coding/task-service.ts";
import type { CodingTaskStatus } from "../coding/task-model.ts";
import { DynamicKnowledgeService } from "../knowledge/dynamic-service.ts";
import { KnowledgeImportService } from "../knowledge/import-service.ts";
import { KnowledgeRetriever } from "../knowledge/retriever.ts";

const TASK_STATES = new Set<CodingTaskStatus>([
  "queued",
  "running",
  "cancelling",
  "completed",
  "failed",
  "cancelled",
]);

export type AdminChannelConnection = Pick<
  ChannelConnection,
  | "connectionId"
  | "provider"
  | "displayName"
  | "clientId"
  | "robotCode"
  | "secretGeneration"
  | "enabled"
  | "revision"
  | "healthState"
  | "defaultAgentId"
  | "streamingCardTemplateId"
  | "streamingCardContentKey"
  | "reactionEmotionId"
  | "reactionBackgroundId"
>;

function presentChannel(channel: ChannelConnection): AdminChannelConnection {
  return {
    connectionId: channel.connectionId,
    provider: channel.provider,
    displayName: channel.displayName,
    clientId: channel.clientId,
    robotCode: channel.robotCode,
    secretGeneration: channel.secretGeneration,
    enabled: channel.enabled,
    revision: channel.revision,
    healthState: channel.healthState,
    defaultAgentId: channel.defaultAgentId,
    streamingCardTemplateId: channel.streamingCardTemplateId,
    streamingCardContentKey: channel.streamingCardContentKey,
    reactionEmotionId: channel.reactionEmotionId,
    reactionBackgroundId: channel.reactionBackgroundId,
  };
}

function notFound(label: string): never {
  throw new Error(`${label} not found`);
}

function taskStateFromSchedule(status: string): CodingTaskStatus {
  if (status === "retry") return "queued";
  if (status === "cancel_requested") return "cancelling";
  if (TASK_STATES.has(status as CodingTaskStatus)) {
    return status as CodingTaskStatus;
  }
  throw new Error("coding task schedule has an invalid state");
}

export class AdminRevisionConflictError extends Error {
  constructor(readonly currentRevision: number) {
    super("administration revision conflict");
    this.name = "AdminRevisionConflictError";
  }
}

function revisionChecked<T>(
  operation: () => T,
  currentRevision: () => number,
): T {
  try {
    return operation();
  } catch (error) {
    if (
      error instanceof RevisionConflictError ||
      (error instanceof Error && error.message.includes("revision conflict"))
    ) {
      throw new AdminRevisionConflictError(currentRevision());
    }
    throw error;
  }
}

export interface AdminServiceOptions {
  registry: Registry;
  workspaces: WorkspaceManager;
  credentials: CredentialStore;
}

export class AdminService {
  readonly #registry: Registry;
  readonly #workspaces: WorkspaceManager;
  readonly #credentials: CredentialStore;

  constructor(options: AdminServiceOptions) {
    this.#registry = options.registry;
    this.#workspaces = options.workspaces;
    this.#credentials = options.credentials;
  }

  overview() {
    const agents = this.#registry.listAgents();
    const channels = this.#registry.listConnections();
    const enabledChannels = channels.filter((channel) => channel.enabled);
    const readyChannels = enabledChannels.filter((channel) =>
      channel.healthState === "ready"
    );
    const installations = this.#registry.listInstallations();
    const schedules = this.#registry.listCodingTaskSchedules();
    const taskStates: Record<string, number> = {};
    for (const schedule of schedules) {
      const state = taskStateFromSchedule(schedule.status);
      taskStates[state] = (taskStates[state] ?? 0) + 1;
    }
    const notificationFailures = schedules.filter((schedule) =>
      this.#registry.getCodingNotificationSchedule(schedule.taskId)?.status ===
      "failed"
    ).length;
    const nextAction = agents.length === 0
      ? "create_agent"
      : channels.length === 0
        ? "connect_channel"
        : readyChannels.length === 0
          ? "review_health"
        : this.#registry.listDiscovered().length === 0
          ? "discover_conversation"
          : installations.length === 0
            ? "bind_installation"
            : "review_health";
    return {
      agents: {
        total: agents.length,
        enabled: agents.filter((agent) => agent.enabled).length,
      },
      channels: {
        total: channels.length,
        enabled: enabledChannels.length,
        ready: readyChannels.length,
        stopped: enabledChannels.filter((channel) =>
          channel.healthState === "stopped"
        ).length,
        connecting: enabledChannels.filter((channel) =>
          channel.healthState === "connecting"
        ).length,
        degraded: enabledChannels.filter((channel) =>
          channel.healthState === "degraded"
        ).length,
        needsAttention: enabledChannels.length - readyChannels.length,
      },
      installations: {
        total: installations.length,
        active: installations.filter((installation) =>
          installation.state === "active" && installation.enabled
        ).length,
      },
      tasks: { total: schedules.length, states: taskStates },
      notificationFailures,
      nextAction,
    };
  }

  listAgents(): AgentDefinition[] {
    return this.#registry.listAgents();
  }

  agent(agentId: string): AgentDefinition {
    return this.#registry.getAgent(agentId) ?? notFound("Agent");
  }

  createAgent(input: AgentCreateInput): AgentDefinition {
    return this.#registry.createAgent(input);
  }

  updateAgent(
    agentId: string,
    expectedRevision: number,
    patch: Partial<AgentCreateInput>,
  ): AgentDefinition {
    return revisionChecked(
      () => this.#registry.updateAgent(agentId, expectedRevision, patch),
      () => this.agent(agentId).revision,
    );
  }

  setAgentEnabled(
    agentId: string,
    enabled: boolean,
    expectedRevision: number,
  ): AgentDefinition {
    return revisionChecked(
      () => this.#registry.setAgentEnabled(agentId, enabled, expectedRevision),
      () => this.agent(agentId).revision,
    );
  }

  listChannels(): AdminChannelConnection[] {
    return this.#registry.listConnections().map(presentChannel);
  }

  channel(connectionId: string): AdminChannelConnection {
    return presentChannel(
      this.#registry.getConnection(connectionId) ??
        notFound("Channel connection"),
    );
  }

  createChannel(input: {
    displayName: string;
    clientId: string;
    robotCode: string;
    clientSecret: string;
  }): AdminChannelConnection {
    if (
      this.#registry.listConnections().some((item) =>
        item.clientId === input.clientId.trim()
      )
    ) {
      throw new Error("DingTalk ClientID already exists");
    }
    const secret = input.clientSecret.trim();
    if (secret === "") throw new Error("DingTalk ClientSecret is required");
    const connectionId = crypto.randomUUID();
    const secretRef = `dingtalk/${connectionId}`;
    const secretGeneration = this.#credentials.putDingTalkSecret(
      secretRef,
      secret,
    );
    return presentChannel(this.#registry.createConnection({
      connectionId,
      displayName: input.displayName,
      clientId: input.clientId,
      robotCode: input.robotCode,
      secretRef,
      secretGeneration,
    }));
  }

  configureChannel(input: {
    connectionId: string;
    expectedRevision: number;
    defaultAgentId: string | null;
    streamingCardTemplateId: string | null;
    streamingCardContentKey: string;
    reactionEmotionId: string | null;
    reactionBackgroundId: string | null;
  }): AdminChannelConnection {
    return revisionChecked(
      () => presentChannel(this.#registry.configureConnection(
        input.connectionId,
        {
          defaultAgentId: input.defaultAgentId,
          streamingCardTemplateId: input.streamingCardTemplateId,
          streamingCardContentKey: input.streamingCardContentKey,
          reactionEmotionId: input.reactionEmotionId,
          reactionBackgroundId: input.reactionBackgroundId,
        },
        input.expectedRevision,
      )),
      () => this.channel(input.connectionId).revision,
    );
  }

  setChannelEnabled(
    connectionId: string,
    enabled: boolean,
    expectedRevision: number,
  ): AdminChannelConnection {
    return revisionChecked(
      () => presentChannel(this.#registry.setConnectionEnabled(
        connectionId,
        enabled,
        expectedRevision,
      )),
      () => this.channel(connectionId).revision,
    );
  }

  listDiscoveredConversations() {
    return this.#registry.listDiscovered();
  }

  listInstallations(): ConversationInstallation[] {
    return this.#registry.listInstallations();
  }

  installation(installationId: string): ConversationInstallation {
    return this.#registry.getInstallation(installationId) ??
      notFound("Conversation installation");
  }

  bindInstallation(input: {
    connectionId: string;
    conversationId: string;
    agentId: string;
    agentRevisionPolicy: ConversationInstallation["agentRevisionPolicy"];
    pinnedAgentRevision: number | null;
    codingWorkspaceId: string | null;
    expectedRevision: number | null;
  }): ConversationInstallation {
    return revisionChecked(
      () => this.#registry.bindGroup(
        input.connectionId,
        input.conversationId,
        input.agentId,
        input.expectedRevision,
        {
          agentRevisionPolicy: input.agentRevisionPolicy,
          pinnedAgentRevision: input.pinnedAgentRevision,
          codingWorkspaceId: input.codingWorkspaceId,
        },
      ),
      () =>
        this.#registry.listInstallations().find((installation) =>
          installation.connectionId === input.connectionId &&
          installation.conversationId === input.conversationId
        )?.revision ?? input.expectedRevision ?? 1,
    );
  }

  setInstallationState(
    installationId: string,
    action: "pause" | "resume" | "unbind",
    expectedRevision: number,
  ): ConversationInstallation {
    return revisionChecked(
      () => {
        if (action === "pause") {
          return this.#registry.pauseInstallation(
            installationId,
            expectedRevision,
          );
        }
        if (action === "resume") {
          return this.#registry.resumeInstallation(
            installationId,
            expectedRevision,
          );
        }
        return this.#registry.unbindInstallation(
          installationId,
          expectedRevision,
        );
      },
      () => this.installation(installationId).revision,
    );
  }

  rebindInstallation(input: {
    installationId: string;
    agentId: string;
    expectedRevision: number;
    agentRevisionPolicy?: ConversationInstallation["agentRevisionPolicy"];
    pinnedAgentRevision?: number | null;
    codingWorkspaceId?: string | null;
  }): ConversationInstallation {
    return revisionChecked(
      () => this.#registry.rebindInstallation(
        input.installationId,
        input.agentId,
        input.expectedRevision,
        {
          ...(input.agentRevisionPolicy === undefined
            ? {}
            : { agentRevisionPolicy: input.agentRevisionPolicy }),
          ...(input.pinnedAgentRevision === undefined
            ? {}
            : { pinnedAgentRevision: input.pinnedAgentRevision }),
          ...(input.codingWorkspaceId === undefined
            ? {}
            : { codingWorkspaceId: input.codingWorkspaceId }),
        },
      ),
      () => this.installation(input.installationId).revision,
    );
  }

  listCodingWorkspaces(): CodingWorkspaceDefinition[] {
    return this.#registry.listCodingWorkspaces();
  }

  codingWorkspace(codingWorkspaceId: string): CodingWorkspaceDefinition {
    return this.#registry.getCodingWorkspace(codingWorkspaceId) ??
      notFound("Coding workspace");
  }

  createCodingWorkspace(input: {
    displayName: string;
    rootPath: string;
  }): CodingWorkspaceDefinition {
    return this.#registry.createCodingWorkspace(input);
  }

  setCodingWorkspaceEnabled(
    codingWorkspaceId: string,
    enabled: boolean,
    expectedRevision: number,
  ): CodingWorkspaceDefinition {
    return revisionChecked(
      () => this.#registry.setCodingWorkspaceEnabled(
        codingWorkspaceId,
        enabled,
        expectedRevision,
      ),
      () => this.codingWorkspace(codingWorkspaceId).revision,
    );
  }

  installationKnowledge(installationId: string) {
    const installation = this.installation(installationId);
    const store = this.#workspaces.open(installation);
    return {
      installationId,
      staticBundles: store.listStaticBundles(),
      dynamicCandidates: store.listDynamicCandidates(),
    };
  }

  staticKnowledgeBundle(installationId: string, bundleId: string) {
    const installation = this.installation(installationId);
    return this.#workspaces.open(installation).getStaticBundle(bundleId) ??
      notFound("Knowledge bundle");
  }

  dynamicKnowledgeCandidate(installationId: string, candidateId: string) {
    const installation = this.installation(installationId);
    return this.#workspaces.open(installation).getDynamicCandidate(candidateId) ??
      notFound("Dynamic candidate");
  }

  searchKnowledge(installationId: string, query: string) {
    const installation = this.#activeInstallation(installationId);
    return new KnowledgeRetriever(this.#workspaces.open(installation)).search(query);
  }

  importStaticKnowledge(input: {
    installationId: string;
    releaseDir: string;
    label: string;
  }) {
    const installation = this.#activeInstallation(input.installationId);
    const imported = new KnowledgeImportService(
      this.#workspaces.open(installation),
    ).import({ releaseDir: input.releaseDir, label: input.label });
    const { bundlePath: _bundlePath, releasePath: _releasePath, ...record } =
      imported;
    return record;
  }

  disableStaticKnowledge(input: {
    installationId: string;
    bundleId: string;
    expectedRevision: number;
  }) {
    const installation = this.#activeInstallation(input.installationId);
    const store = this.#workspaces.open(installation);
    return revisionChecked(
      () => store.disableStaticBundle(input.bundleId, input.expectedRevision),
      () => store.getStaticBundle(input.bundleId)?.revision ?? notFound("Knowledge bundle"),
    );
  }

  editDynamicKnowledge(input: {
    installationId: string;
    candidateId: string;
    expectedRevision: number;
    title: string;
    content: string;
  }) {
    const installation = this.#activeInstallation(input.installationId);
    const store = this.#workspaces.open(installation);
    return revisionChecked(
      () => new DynamicKnowledgeService(store).edit(
        input.candidateId,
        input.expectedRevision,
        input.title,
        input.content,
        Date.now(),
      ),
      () =>
        store.getDynamicCandidate(input.candidateId)?.revision ??
        notFound("Dynamic candidate"),
    );
  }

  confirmDynamicKnowledge(input: {
    installationId: string;
    candidateId: string;
    expectedRevision: number;
  }) {
    const installation = this.#activeInstallation(input.installationId);
    const store = this.#workspaces.open(installation);
    return revisionChecked(
      () => new DynamicKnowledgeService(store).confirm(
        input.candidateId,
        input.expectedRevision,
        Date.now(),
      ),
      () =>
        store.getDynamicCandidate(input.candidateId)?.revision ??
        notFound("Dynamic candidate"),
    );
  }

  rejectDynamicKnowledge(input: {
    installationId: string;
    candidateId: string;
    expectedRevision: number;
  }) {
    const installation = this.#activeInstallation(input.installationId);
    const store = this.#workspaces.open(installation);
    return revisionChecked(
      () => new DynamicKnowledgeService(store).reject(
        input.candidateId,
        input.expectedRevision,
        Date.now(),
      ),
      () =>
        store.getDynamicCandidate(input.candidateId)?.revision ??
        notFound("Dynamic candidate"),
    );
  }

  listTasks(input: {
    installationId: string | null;
    state: CodingTaskStatus | null;
  }) {
    if (input.state !== null && !TASK_STATES.has(input.state)) {
      throw new Error("invalid coding task state");
    }
    if (input.installationId === null) {
      const states = this.#registry
        .listCodingTaskSchedules()
        .map((schedule) => taskStateFromSchedule(schedule.status))
        .filter((state) => input.state === null || state === input.state);
      const counts: Record<string, number> = {};
      for (const state of states) counts[state] = (counts[state] ?? 0) + 1;
      return { total: states.length, states: counts };
    }
    const installation = this.installation(input.installationId);
    const store = this.#workspaces.open(installation);
    const tasks = store
      .listCodingTasks()
      .filter((task) => input.state === null || task.status === input.state)
      .map((task) => ({
        taskId: task.taskId,
        status: task.status,
        revision: task.revision,
        attemptCount: task.attemptCount,
        requestDigest: task.requestDigest,
        agentRevision: task.agentRevision,
        integrationState: task.integrationState,
        notificationState:
          store.getCodingTaskNotification(task.taskId)?.state ??
          task.notificationState,
        admittedAt: task.admittedAt,
        startedAt: task.startedAt,
        completedAt: task.completedAt,
        updatedAt: task.updatedAt,
      }));
    return { installationId: input.installationId, tasks };
  }

  taskDetail(taskId: string) {
    const context = this.#taskContext(taskId);
    return {
      task: context.task,
      schedule: context.schedule,
      runs: context.store.listCodingTaskRuns(taskId),
      events: context.store.listCodingTaskEvents(taskId),
      notification: context.store.getCodingTaskNotification(taskId),
    };
  }

  cancelTask(taskId: string, expectedRevision: number, now = Date.now()) {
    const context = this.#taskContext(taskId);
    return revisionChecked(
      () => new CodingTaskService(this.#registry, this.#workspaces)
        .requestCancellation({
          installation: context.installation,
          taskId,
          expectedRevision,
          now,
        }),
      () => this.#taskContext(taskId).task.revision,
    );
  }

  retryTask(taskId: string, expectedRevision: number, now = Date.now()) {
    const context = this.#taskContext(taskId);
    return revisionChecked(
      () => new CodingTaskService(this.#registry, this.#workspaces).requestRetry({
        installation: context.installation,
        taskId,
        expectedRevision,
        now,
      }),
      () => this.#taskContext(taskId).task.revision,
    );
  }

  #taskContext(taskId: string) {
    const schedule = this.#registry.getCodingTaskSchedule(taskId) ??
      notFound("Coding task");
    const installation = this.installation(schedule.installationId);
    const store = this.#workspaces.open(installation);
    const task = store.getCodingTask(taskId) ?? notFound("Coding task");
    if (task.installationId !== installation.installationId) {
      throw new Error("coding task installation mismatch");
    }
    return { schedule, installation, store, task };
  }

  #activeInstallation(installationId: string): ConversationInstallation {
    const installation = this.installation(installationId);
    if (!installation.enabled) {
      throw new Error("Conversation installation is inactive");
    }
    return installation;
  }
}
