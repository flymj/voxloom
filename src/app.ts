import type {
  AcceptFeedback,
  ChannelHealth,
} from "./channels/contracts.ts";
import { DingTalkAdapter } from "./channels/dingtalk/adapter.ts";
import { FeishuAdapter } from "./channels/feishu/adapter.ts";
import { ChannelRouter } from "./channels/router.ts";
import type { VoxLoomPaths } from "./config/paths.ts";
import { readSettings } from "./config/settings.ts";
import { Dispatcher } from "./dispatch/dispatcher.ts";
import { WorkspaceKnowledgeContext } from "./knowledge/context.ts";
import { KnowLoomBridge } from "./knowledge/knowloom-bridge.ts";
import {
  CodingTaskService,
  codingTaskIdForInbox,
} from "./coding/task-service.ts";
import { CodingTaskScheduler } from "./coding/task-scheduler.ts";
import { TaskRunner } from "./coding/task-runner.ts";
import { IntegrationCoordinator } from "./coding/integration-coordinator.ts";
import { CodingNotificationScheduler } from "./coding/notification-service.ts";
import { RuntimeHost } from "./runtime/runtime-host.ts";
import { CredentialStore } from "./secrets/credential-store.ts";
import { Registry } from "./storage/registry.ts";
import { WorkspaceManager } from "./workspaces/workspace-manager.ts";
import { DynamicKnowledgeService } from "./knowledge/dynamic-service.ts";
import {
  AutomationScheduler,
  ensureLocalAutomationResources,
} from "./automation/scheduler.ts";

const WORKSPACE_MAINTENANCE_MS = 60 * 60 * 1_000;

function purgeEnabledWorkspaces(
  registry: Registry,
  workspaces: WorkspaceManager,
  now: number,
): void {
  for (const installation of registry.listInstallations()) {
    if (!installation.enabled) continue;
    try {
      workspaces.open(installation).purgeExpiredMessages(now);
    } catch {
      // Workspace identity/path failures stay isolated. Doctor and explicit
      // workspace commands surface the affected installation.
    }
  }
}

export function createFeedbackAcceptance(
  registry: Registry,
  workspaces: WorkspaceManager,
): AcceptFeedback {
  return async (feedback) => {
    const inbox = registry.getInboxByResponseId(feedback.responseId);
    if (
      inbox === null ||
      inbox.event.connectionId !== feedback.connectionId ||
      inbox.event.provider !== feedback.provider
    ) {
      throw new Error("feedback response is not owned by this connection");
    }
    const installation = registry.findInstallation(
      inbox.event.provider,
      inbox.event.connectionId,
      inbox.event.conversationId,
    );
    if (installation === null) {
      throw new Error("feedback installation is unavailable");
    }
    const store = workspaces.open(installation);
    const recordedAt = Date.now();
    const recorded = store.recordFeedback({
      providerEventId: feedback.providerEventId,
      responseId: feedback.responseId,
      sourceInboxId: inbox.inboxId,
      provider: feedback.provider,
      actorId: feedback.actorId,
      sentiment: feedback.sentiment,
      occurredAt: feedback.occurredAt,
      recordedAt,
    });
    if (recorded.inserted) {
      store.retainFeedbackMessage({
        providerEventId: feedback.providerEventId,
        actorId: feedback.actorId,
        sentiment: feedback.sentiment,
        occurredAt: feedback.occurredAt,
        recordedAt,
      });
    }
    if (recorded.inserted && feedback.sentiment === "positive") {
      const messages = store.listConversationMessages();
      const question = messages.find(
        (message) => message.inboxId === inbox.inboxId,
      );
      const foregroundRunId = registry.getRun(inbox.inboxId)?.runtimeRunId;
      const taskId = codingTaskIdForInbox(inbox.inboxId);
      const answer = [...messages].reverse().find((message) =>
        message.direction === "assistant" &&
        (message.runtimeRunId === foregroundRunId ||
          message.runtimeRunId === `coding-notification:${taskId}` ||
          message.runtimeRunId === `coding-foreground:${taskId}`)
      );
      if (question !== undefined && answer !== undefined) {
        new DynamicKnowledgeService(store).propose({
          sourceRuntimeRunId:
            `feedback:${feedback.responseId}:${feedback.actorId}`,
          question: question.text,
          answer: answer.text,
          kind: "solution",
          sourceMessageIds: [question.messageId, answer.messageId],
          createdAt: recordedAt,
        });
      }
    }
    return { inboxId: inbox.inboxId, duplicate: !recorded.inserted };
  };
}

export interface AppReadiness {
  storage: "ready";
  runtime: "ready";
  channels: Record<string, ChannelHealth>;
}

export type ShutdownWaiter = () => Promise<void>;

export function waitForShutdownSignal(): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      process.off("SIGINT", finish);
      process.off("SIGTERM", finish);
      resolve();
    };
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
  });
}

export class AppHost {
  readonly readiness: AppReadiness;
  readonly #registry: Registry;
  readonly #runtime: RuntimeHost;
  readonly #dispatcher: Dispatcher;
  readonly #taskScheduler: CodingTaskScheduler;
  readonly #notificationScheduler: CodingNotificationScheduler;
  readonly #automationScheduler: AutomationScheduler;
  readonly #channels: ChannelRouter;
  readonly #connectionIds: string[];
  readonly #healthTimer: ReturnType<typeof setInterval> | null;
  readonly #maintenanceTimer: ReturnType<typeof setInterval> | null;
  readonly #workspaces: WorkspaceManager;
  #closed = false;

  private constructor(options: {
    registry: Registry;
    runtime: RuntimeHost;
    dispatcher: Dispatcher;
    taskScheduler: CodingTaskScheduler;
    notificationScheduler: CodingNotificationScheduler;
    automationScheduler: AutomationScheduler;
    channels: ChannelRouter;
    connectionIds: string[];
    readiness: AppReadiness;
    healthTimer?: ReturnType<typeof setInterval> | null;
    maintenanceTimer?: ReturnType<typeof setInterval> | null;
    workspaces: WorkspaceManager;
  }) {
    this.#registry = options.registry;
    this.#runtime = options.runtime;
    this.#dispatcher = options.dispatcher;
    this.#taskScheduler = options.taskScheduler;
    this.#notificationScheduler = options.notificationScheduler;
    this.#automationScheduler = options.automationScheduler;
    this.#channels = options.channels;
    this.#connectionIds = options.connectionIds;
    this.#healthTimer = options.healthTimer ?? null;
    this.#maintenanceTimer = options.maintenanceTimer ?? null;
    this.#workspaces = options.workspaces;
    this.readiness = options.readiness;
  }

  static async start(paths: VoxLoomPaths): Promise<AppHost> {
    const registry = Registry.open(paths.registryDb);
    let runtime: RuntimeHost | null = null;
    let dispatcher: Dispatcher | null = null;
    let taskScheduler: CodingTaskScheduler | null = null;
    let notificationScheduler: CodingNotificationScheduler | null = null;
    let automationScheduler: AutomationScheduler | null = null;
    let channels: ChannelRouter | null = null;
    let connectionIds: string[] = [];
    let healthTimer: ReturnType<typeof setInterval> | null = null;
    let maintenanceTimer: ReturnType<typeof setInterval> | null = null;
    const workspaces = new WorkspaceManager(paths.workspacesDir);
    try {
      const credentials = CredentialStore.open(paths.credentialsFile);
      runtime = await RuntimeHost.start({ paths, sessionStore: registry });
      const automationResources = ensureLocalAutomationResources(
        registry,
        paths,
      );
      const readiness: AppReadiness = {
        storage: "ready",
        runtime: "ready",
        channels: {},
      };
      const adapterOptions = {
        credentials,
        acceptInbound: async (event: Parameters<Registry["acceptEvent"]>[0]) => {
          const accepted = registry.acceptEvent(event);
          return { inboxId: accepted.inboxId, duplicate: !accepted.inserted };
        },
        acceptFeedback: createFeedbackAcceptance(registry, workspaces),
        onHealth: (connectionId: string, health: ChannelHealth) => {
          registry.updateConnectionHealth(connectionId, health.state, health.detail);
          readiness.channels[connectionId] = health;
        },
      };
      channels = new ChannelRouter({
        dingtalk: new DingTalkAdapter(adapterOptions),
        feishu: new FeishuAdapter(adapterOptions),
      });
      const taskService = new CodingTaskService(registry, workspaces);
      for (const installation of registry.listInstallations()) {
        if (installation.enabled) {
          taskService.reconcileInstallation(installation, Date.now());
        }
      }
      const integration = new IntegrationCoordinator({
        registry,
        runtime,
        workerId: `voxloom-integration:${process.pid}`,
        leaseMs: 30_000,
      });
      taskScheduler = new CodingTaskScheduler({
        registry,
        workspaces,
        executor: new TaskRunner({
          registry,
          workspaces,
          runtime,
          integration,
        }),
        workerId: `voxloom-coding:${process.pid}`,
        leaseMs: 30_000,
      });
      dispatcher = new Dispatcher({
        registry,
        runtime,
        channels,
        workerId: `voxloom:${process.pid}`,
        leaseMs: 30_000,
        maxAttempts: 5,
        workspaces,
        foregroundCoding: taskScheduler,
        knowledge: new WorkspaceKnowledgeContext(undefined, {
          // The bridge is created per search so a settings change to the
          // MCP endpoint applies without restarting serve; retrieval is
          // fail-soft with a bounded inline budget.
          search: async (kb, query) =>
            await new KnowLoomBridge({
              endpoint: readSettings(paths).knowloomMcpUrl,
              timeoutMs: 12_000,
            }).search({ question: query, kb, topK: 6 }),
        }),
      });
      notificationScheduler = new CodingNotificationScheduler({
        registry,
        workspaces,
        channels,
        workerId: `voxloom-notification:${process.pid}`,
        leaseMs: 30_000,
        maxAttempts: 5,
      });
      automationScheduler = new AutomationScheduler({
        registry,
        runtime,
        paths,
        nodeId: automationResources.nodeId,
        workerId: `voxloom-automation:${process.pid}`,
        leaseMs: 30_000,
      });
      const connections = registry.listConnections().filter((item) => item.enabled);
      connectionIds = connections.map((item) => item.connectionId);
      const adapter = channels;
      purgeEnabledWorkspaces(registry, workspaces, Date.now());
      maintenanceTimer = setInterval(() => {
        purgeEnabledWorkspaces(registry, workspaces, Date.now());
      }, WORKSPACE_MAINTENANCE_MS);
      maintenanceTimer.unref?.();
      const settled = await Promise.allSettled(
        connections.map((connection) => adapter.connect(connection)),
      );
      for (let index = 0; index < connections.length; index += 1) {
        const connection = connections[index]!;
        const result = settled[index]!;
        if (result.status === "rejected") {
          const detail =
            result.reason instanceof Error ? result.reason.message : "connection failed";
          registry.updateConnectionHealth(connection.connectionId, "degraded", detail);
          readiness.channels[connection.connectionId] = {
            state: "degraded",
            detail,
            updatedAt: Date.now(),
          };
        } else {
          readiness.channels[connection.connectionId] = adapter.health(
            connection.connectionId,
          );
        }
      }
      const monitoredConnectionIds = connections
        .map((connection, index) => ({
          connectionId: connection.connectionId,
          settled: settled[index]!,
        }))
        .filter(
          ({ connectionId, settled: result }) =>
            result.status === "fulfilled" ||
            adapter.health(connectionId).state !== "stopped",
        )
        .map(({ connectionId }) => connectionId);
      if (monitoredConnectionIds.length > 0) {
        healthTimer = setInterval(() => {
          for (const connectionId of monitoredConnectionIds) {
            const health = adapter.health(connectionId);
            readiness.channels[connectionId] = health;
            try {
              registry.updateConnectionHealth(
                connectionId,
                health.state,
                health.detail,
              );
            } catch {
              // A later storage health check reports registry failures. The
              // monitor must not crash an otherwise reconnecting SDK client.
            }
          }
        }, 1_000);
        healthTimer.unref?.();
      }
      dispatcher.start();
      taskScheduler.start();
      notificationScheduler.start();
      automationScheduler.start();
      return new AppHost({
        registry,
        runtime,
        dispatcher,
        taskScheduler,
        notificationScheduler,
        automationScheduler,
        channels: adapter,
        connectionIds,
        readiness,
        healthTimer,
        maintenanceTimer,
        workspaces,
      });
    } catch (error) {
      if (healthTimer !== null) clearInterval(healthTimer);
      if (maintenanceTimer !== null) clearInterval(maintenanceTimer);
      if (dispatcher !== null) await dispatcher.stop();
      if (taskScheduler !== null) await taskScheduler.stop();
      if (notificationScheduler !== null) await notificationScheduler.stop();
      if (automationScheduler !== null) await automationScheduler.stop();
      if (channels !== null) {
        await Promise.allSettled(
          connectionIds.map((connectionId) => channels!.disconnect(connectionId)),
        );
      }
      if (runtime !== null) await runtime.close();
      workspaces.close();
      registry.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#healthTimer !== null) clearInterval(this.#healthTimer);
    if (this.#maintenanceTimer !== null) clearInterval(this.#maintenanceTimer);
    await this.#dispatcher.stop();
    await this.#taskScheduler.stop();
    await this.#notificationScheduler.stop();
    await this.#automationScheduler.stop();
    await Promise.allSettled(
      this.#connectionIds.map((connectionId) =>
        this.#channels.disconnect(connectionId),
      ),
    );
    await this.#runtime.close();
    this.#workspaces.close();
    this.#registry.close();
  }

}

export async function serveApp(
  paths: VoxLoomPaths,
  waitForShutdown: ShutdownWaiter = waitForShutdownSignal,
): Promise<void> {
  const host = await AppHost.start(paths);
  try {
    await waitForShutdown();
  } finally {
    await host.close();
  }
}
