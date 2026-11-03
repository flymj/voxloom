import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ChannelSupervisor } from "../src/channels/supervisor.ts";
import { ChannelSendError, type ChannelHealth } from "../src/channels/contracts.ts";
import { resolvePaths } from "../src/config/paths.ts";
import type { ChannelConnection } from "../src/domain.ts";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

class RecordingAdapter {
  readonly connected: string[] = [];
  readonly disconnected: string[] = [];
  readonly refusals = new Map<string, string>();
  #live = new Set<string>();

  refuse(connectionId: string, detail: string): void {
    this.refusals.set(connectionId, detail);
  }

  allow(connectionId: string): void {
    this.refusals.delete(connectionId);
  }

  async connect(connection: ChannelConnection): Promise<void> {
    const refusal = this.refusals.get(connection.connectionId);
    if (refusal) throw new ChannelSendError("transient", refusal);
    this.connected.push(connection.connectionId);
    this.#live.add(connection.connectionId);
  }

  async disconnect(connectionId: string): Promise<void> {
    this.disconnected.push(connectionId);
    this.#live.delete(connectionId);
  }

  health(connectionId: string): ChannelHealth {
    return this.#live.has(connectionId)
      ? { state: "ready", detail: "", updatedAt: 1 }
      : { state: "stopped", detail: "not connected", updatedAt: 1 };
  }
}

function fixture(now = Date.now) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-channel-supervisor-"));
  roots.push(root);
  const registry = Registry.open(resolvePaths(root).registryDb);
  const channels = new RecordingAdapter();
  const readiness: Record<string, ChannelHealth> = {};
  const supervisor = new ChannelSupervisor({ registry, channels, readiness, now });
  return { registry, channels, readiness, supervisor };
}

function addPzone(
  registry: Registry,
  connectionId: string,
  handle = connectionId,
): ChannelConnection {
  return registry.createConnection({
    connectionId,
    provider: "pzone",
    displayName: connectionId,
    clientId: "http://127.0.0.1:8140",
    robotCode: handle,
    secretRef: `pzone/${connectionId}`,
    secretGeneration: 1,
  });
}

describe("channel supervisor", () => {
  test("connects a connection that appeared after startup", async () => {
    const { registry, channels, supervisor } = fixture();
    await supervisor.reconcile();
    expect(channels.connected).toEqual([]);

    addPzone(registry, "late-arrival");
    await supervisor.reconcile();

    expect(channels.connected).toEqual(["late-arrival"]);
    expect(supervisor.liveConnectionIds()).toEqual(["late-arrival"]);
  });

  test("leaves an already connected connection alone", async () => {
    const { registry, channels, supervisor } = fixture();
    addPzone(registry, "steady");
    await supervisor.reconcile();

    await supervisor.reconcile();
    await supervisor.reconcile();

    expect(channels.connected).toEqual(["steady"]);
    expect(channels.disconnected).toEqual([]);
  });

  test("disconnects a connection that was disabled", async () => {
    const { registry, channels, supervisor } = fixture();
    const connection = addPzone(registry, "switched-off");
    await supervisor.reconcile();

    registry.setConnectionEnabled(connection.connectionId, false, connection.revision);
    await supervisor.reconcile();

    expect(channels.disconnected).toEqual(["switched-off"]);
    expect(supervisor.liveConnectionIds()).toEqual([]);
  });

  test("never connects a connection that is disabled from the start", async () => {
    const { registry, channels, supervisor } = fixture();
    const connection = addPzone(registry, "born-off");
    registry.setConnectionEnabled(connection.connectionId, false, connection.revision);

    await supervisor.reconcile();

    expect(channels.connected).toEqual([]);
  });

  test("reconnects when the connection was reconfigured", async () => {
    const { registry, channels, supervisor } = fixture();
    const connection = addPzone(registry, "reconfigured");
    await supervisor.reconcile();

    registry.configureConnection(
      connection.connectionId,
      {
        defaultAgentId: null,
        streamingCardTemplateId: "pzone-stream",
        streamingCardContentKey: "content",
        robotCode: "renamed_handle",
      },
      connection.revision,
    );
    await supervisor.reconcile();

    expect(channels.disconnected).toEqual(["reconfigured"]);
    expect(channels.connected).toEqual(["reconfigured", "reconfigured"]);
  });

  test("reconnects when the credential was rotated", async () => {
    const { registry, channels, supervisor } = fixture();
    const connection = addPzone(registry, "rotated");
    await supervisor.reconcile();

    registry.configureConnection(
      connection.connectionId,
      {
        defaultAgentId: null,
        streamingCardTemplateId: "pzone-stream",
        streamingCardContentKey: "content",
        secretGeneration: connection.secretGeneration + 1,
      },
      connection.revision,
    );
    await supervisor.reconcile();

    expect(channels.connected).toEqual(["rotated", "rotated"]);
  });

  test("records a refused connection as degraded and keeps trying", async () => {
    const { registry, channels, readiness, supervisor } = fixture();
    channels.refuse("flaky", "pzone unreachable");
    addPzone(registry, "flaky");

    await supervisor.reconcile();

    expect(readiness.flaky?.state).toBe("degraded");
    expect(readiness.flaky?.detail).toContain("pzone unreachable");
    expect(registry.getConnection("flaky")?.healthState).toBe("degraded");
    expect(supervisor.liveConnectionIds()).toEqual([]);

    channels.allow("flaky");
    await supervisor.reconcile();

    expect(supervisor.liveConnectionIds()).toEqual(["flaky"]);
    expect(readiness.flaky?.state).toBe("ready");
  });

  test("samples health for live connections only", async () => {
    const { registry, channels, readiness, supervisor } = fixture();
    addPzone(registry, "watched");
    channels.refuse("unreachable", "pzone down");
    addPzone(registry, "unreachable", "unreachable_handle");
    await supervisor.reconcile();
    readiness.watched = { state: "stopped", detail: "stale", updatedAt: 0 };
    readiness.unreachable = { state: "stopped", detail: "stale", updatedAt: 0 };

    supervisor.sampleHealth();

    expect(readiness.watched).toMatchObject({ state: "ready" });
    expect(registry.getConnection("watched")?.healthState).toBe("ready");
    expect(readiness.unreachable).toMatchObject({ detail: "stale" });
  });

  test("persists health changes immediately and throttles unchanged heartbeats", async () => {
    let now = 1_000;
    const { registry, channels, supervisor } = fixture(() => now);
    const writes: string[] = [];
    const persist = registry.updateConnectionHealth.bind(registry);
    registry.updateConnectionHealth = (id, state, detail) => {
      writes.push(detail);
      persist(id, state, detail);
    };
    addPzone(registry, "watched");
    await supervisor.reconcile();
    supervisor.sampleHealth();
    now += 1_000;
    supervisor.sampleHealth();
    expect(writes).toEqual([""]);
    channels.health = () => ({ state: "degraded", detail: "reconnecting", updatedAt: now });
    supervisor.sampleHealth();
    expect(writes).toEqual(["", "reconnecting"]);
    now += 10_000;
    supervisor.sampleHealth();
    expect(writes).toEqual(["", "reconnecting", "reconnecting"]);
  });

  test("stopping disconnects everything it brought up", async () => {
    const { registry, channels, supervisor } = fixture();
    addPzone(registry, "one");
    addPzone(registry, "two", "two_handle");
    await supervisor.reconcile();

    await supervisor.stop();

    expect(new Set(channels.disconnected)).toEqual(new Set(["one", "two"]));
    expect(supervisor.liveConnectionIds()).toEqual([]);
  });

  test("a stopped supervisor no longer reconciles", async () => {
    const { registry, channels, supervisor } = fixture();
    await supervisor.stop();

    addPzone(registry, "too-late");
    await supervisor.reconcile();

    expect(channels.connected).toEqual([]);
  });

  test("an overlapping reconcile does not connect the same connection twice", async () => {
    const { registry, channels, supervisor } = fixture();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowConnect = channels.connect.bind(channels);
    channels.connect = async (connection) => {
      await gate;
      await slowConnect(connection);
    };
    addPzone(registry, "slow");

    const first = supervisor.reconcile();
    const second = supervisor.reconcile();
    release();
    await Promise.all([first, second]);

    expect(channels.connected).toEqual(["slow"]);
  });
});
