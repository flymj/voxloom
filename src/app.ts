import type { ChannelHealth } from "./channels/contracts.ts";
import { DingTalkAdapter } from "./channels/dingtalk/adapter.ts";
import type { VoxLoomPaths } from "./config/paths.ts";
import { Dispatcher } from "./dispatch/dispatcher.ts";
import { RuntimeHost } from "./runtime/runtime-host.ts";
import { CredentialStore } from "./secrets/credential-store.ts";
import { Registry } from "./storage/registry.ts";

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
  readonly #channels: DingTalkAdapter;
  readonly #connectionIds: string[];
  readonly #healthTimer: ReturnType<typeof setInterval> | null;
  #closed = false;

  private constructor(options: {
    registry: Registry;
    runtime: RuntimeHost;
    dispatcher: Dispatcher;
    channels: DingTalkAdapter;
    connectionIds: string[];
    readiness: AppReadiness;
    healthTimer?: ReturnType<typeof setInterval> | null;
  }) {
    this.#registry = options.registry;
    this.#runtime = options.runtime;
    this.#dispatcher = options.dispatcher;
    this.#channels = options.channels;
    this.#connectionIds = options.connectionIds;
    this.#healthTimer = options.healthTimer ?? null;
    this.readiness = options.readiness;
  }

  static async start(paths: VoxLoomPaths): Promise<AppHost> {
    const registry = Registry.open(paths.registryDb);
    let runtime: RuntimeHost | null = null;
    let dispatcher: Dispatcher | null = null;
    let channels: DingTalkAdapter | null = null;
    let connectionIds: string[] = [];
    let healthTimer: ReturnType<typeof setInterval> | null = null;
    try {
      const credentials = CredentialStore.open(paths.credentialsFile);
      runtime = await RuntimeHost.start({ paths, sessionStore: registry });
      const readiness: AppReadiness = {
        storage: "ready",
        runtime: "ready",
        channels: {},
      };
      channels = new DingTalkAdapter({
        credentials,
        acceptInbound: async (event) => {
          const accepted = registry.acceptEvent(event);
          return { inboxId: accepted.inboxId, duplicate: !accepted.inserted };
        },
        onHealth: (connectionId, health) => {
          registry.updateConnectionHealth(connectionId, health.state, health.detail);
          readiness.channels[connectionId] = health;
        },
      });
      dispatcher = new Dispatcher({
        registry,
        runtime,
        channels,
        workerId: `voxloom:${process.pid}`,
        leaseMs: 30_000,
        maxAttempts: 5,
      });
      const connections = registry.listConnections().filter((item) => item.enabled);
      connectionIds = connections.map((item) => item.connectionId);
      const adapter = channels;
      dispatcher.start();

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
      return new AppHost({
        registry,
        runtime,
        dispatcher,
        channels: adapter,
        connectionIds,
        readiness,
        healthTimer,
      });
    } catch (error) {
      if (healthTimer !== null) clearInterval(healthTimer);
      if (dispatcher !== null) await dispatcher.stop();
      if (channels !== null) {
        await Promise.allSettled(
          connectionIds.map((connectionId) => channels!.disconnect(connectionId)),
        );
      }
      if (runtime !== null) await runtime.close();
      registry.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#healthTimer !== null) clearInterval(this.#healthTimer);
    await this.#dispatcher.stop();
    await Promise.allSettled(
      this.#connectionIds.map((connectionId) =>
        this.#channels.disconnect(connectionId),
      ),
    );
    await this.#runtime.close();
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
