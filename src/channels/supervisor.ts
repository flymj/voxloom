import type { ChannelConnection } from "../domain.ts";
import { providerEnabled } from "../config/features.ts";
import type { ChannelHealth } from "./contracts.ts";

export interface SupervisedRegistry {
  listConnections(): ChannelConnection[];
  updateConnectionHealth(
    connectionId: string,
    health: ChannelConnection["healthState"],
    detail: string,
  ): void;
}

export interface SupervisedChannels {
  connect(connection: ChannelConnection): Promise<void>;
  disconnect(connectionId: string): Promise<void>;
  health(connectionId: string): ChannelHealth;
}

interface LiveConnection {
  revision: number;
  secretGeneration: number;
  persistedHealth?: { state: ChannelHealth["state"]; detail: string; at: number };
}

// Keep persisted heartbeats inside the Console's 15-second stale window.
const HEALTH_HEARTBEAT_MS = 10_000;

/**
 * Keeps the live channel connections in step with the registry. The console
 * runs in its own process, so a connection added, disabled, reconfigured or
 * re-credentialed there is only visible to `serve` by re-reading the registry.
 */
export class ChannelSupervisor {
  readonly #registry: SupervisedRegistry;
  readonly #channels: SupervisedChannels;
  readonly #readiness: Record<string, ChannelHealth>;
  readonly #now: () => number;
  readonly #providerEnabled: (provider: ChannelConnection["provider"]) => boolean;
  readonly #live = new Map<string, LiveConnection>();
  #stopped = false;
  #running: Promise<void> | null = null;

  constructor(input: {
    registry: SupervisedRegistry;
    channels: SupervisedChannels;
    readiness: Record<string, ChannelHealth>;
    now?: () => number;
    /** Defaults to the feature registry; the chat worker keeps its internal chat transport. */
    providerEnabled?: (provider: ChannelConnection["provider"]) => boolean;
  }) {
    this.#registry = input.registry;
    this.#channels = input.channels;
    this.#readiness = input.readiness;
    this.#now = input.now ?? Date.now;
    this.#providerEnabled = input.providerEnabled ?? providerEnabled;
  }

  liveConnectionIds(): string[] {
    return [...this.#live.keys()];
  }

  async reconcile(): Promise<void> {
    if (this.#stopped) return;
    if (this.#running !== null) return this.#running;
    this.#running = this.#pass().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  async #pass(): Promise<void> {
    const wanted = new Map(
      this.#registry
        .listConnections()
        .filter((connection) => connection.enabled)
        .filter((connection) => this.#skipDisabledProvider(connection))
        .map((connection) => [connection.connectionId, connection]),
    );

    for (const connectionId of this.liveConnectionIds()) {
      const wantedConnection = wanted.get(connectionId);
      const live = this.#live.get(connectionId)!;
      if (
        wantedConnection &&
        wantedConnection.revision === live.revision &&
        wantedConnection.secretGeneration === live.secretGeneration
      ) {
        wanted.delete(connectionId);
        continue;
      }
      await this.#drop(connectionId);
    }

    for (const connection of wanted.values()) {
      await this.#bring(connection);
    }
  }

  /** A connection of a provider this build does not include is tolerated in storage but never connected. */
  #skipDisabledProvider(connection: ChannelConnection): boolean {
    if (this.#providerEnabled(connection.provider)) return true;
    const detail = "provider_disabled";
    const current = this.#readiness[connection.connectionId];
    if (current?.state !== "degraded" || current.detail !== detail) {
      this.#readiness[connection.connectionId] = { state: "degraded", detail, updatedAt: this.#now() };
      try {
        this.#registry.updateConnectionHealth(connection.connectionId, "degraded", detail);
      } catch { /* a later storage health check reports registry failures */ }
    }
    return false;
  }

  sampleHealth(): void {
    for (const [connectionId, live] of this.#live) {
      const health = this.#channels.health(connectionId);
      this.#readiness[connectionId] = health;
      const now = this.#now();
      const previous = live.persistedHealth;
      if (previous?.state === health.state && previous.detail === health.detail &&
        now >= previous.at && now - previous.at < HEALTH_HEARTBEAT_MS) continue;
      try {
        this.#registry.updateConnectionHealth(connectionId, health.state, health.detail);
        live.persistedHealth = { state: health.state, detail: health.detail, at: now };
      } catch {
        // A later storage health check reports registry failures. The monitor
        // must not crash an otherwise reconnecting SDK client.
      }
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    await Promise.allSettled(
      this.liveConnectionIds().map((connectionId) => this.#drop(connectionId)),
    );
  }

  async #bring(connection: ChannelConnection): Promise<void> {
    try {
      await this.#channels.connect(connection);
      this.#live.set(connection.connectionId, {
        revision: connection.revision,
        secretGeneration: connection.secretGeneration,
      });
      this.#readiness[connection.connectionId] = this.#channels.health(
        connection.connectionId,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : "connection failed";
      this.#readiness[connection.connectionId] = {
        state: "degraded",
        detail,
        updatedAt: this.#now(),
      };
      try {
        this.#registry.updateConnectionHealth(
          connection.connectionId,
          "degraded",
          detail,
        );
      } catch {
        // Same reasoning as sampleHealth: a registry write must not abort the
        // supervisor loop.
      }
    }
  }

  async #drop(connectionId: string): Promise<void> {
    this.#live.delete(connectionId);
    try {
      await this.#channels.disconnect(connectionId);
    } catch {
      // A connection that refuses to close cleanly is still gone as far as the
      // supervisor is concerned; the next reconcile may bring it back.
    }
  }
}
