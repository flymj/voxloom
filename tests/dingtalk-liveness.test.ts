import { afterEach, describe, expect, test, spyOn } from "bun:test";
import {
  DingTalkAdapter,
  defaultClientFactory,
  type DingTalkStreamClient,
} from "../src/channels/dingtalk/adapter.ts";
import {
  DiagnosticDingTalkStreamClient,
  type DingTalkStreamLiveness,
} from "../src/channels/dingtalk/stream-diagnostics.ts";
import { DingTalkOpenApi } from "../src/channels/dingtalk/openapi.ts";
import type { ChannelHealth } from "../src/channels/contracts.ts";
import type { ChannelConnection } from "../src/domain.ts";

const connection: ChannelConnection = {
  connectionId: "liveness-test", provider: "dingtalk", clientId: "synthetic-client",
  robotCode: "synthetic-robot", displayName: "Test", secretRef: "synthetic",
  secretGeneration: 1, enabled: true, revision: 1, healthState: "stopped",
  healthDetail: "", healthCheckedAt: 0, defaultAgentId: null,
  streamingCardTemplateId: null, codingCardTemplateId: null,
  streamingCardContentKey: "content", reactionEmoji: null,
};

let clock = 1_000_000;

class LiveClient implements DingTalkStreamClient {
  connected = true;
  reconnecting = false;
  registered: boolean | null = true;
  connectedAt: number | null = clock;
  lastFrameAt: number | null = clock;
  lastHeartbeatAt: number | null | undefined = null;
  connects = 0;
  disconnects = 0;
  registerCallbackListener() { return this; }
  registerAllEventListener() { return this; }
  async connect() {
    this.connects++;
    if (this.connects > 1) {
      this.connected = true;
      this.connectedAt = clock;
    }
  }
  disconnect() { this.disconnects++; this.connected = false; }
  liveness(): DingTalkStreamLiveness {
    return {
      connected: this.connected, registered: this.registered,
      connectedAt: this.connectedAt, lastFrameAt: this.lastFrameAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
    };
  }
  socketCallBackResponse() {}
  async getAccessToken() { return ""; }
}

function fixture(client: DingTalkStreamClient, idle: number | null = 90_000) {
  const published: ChannelHealth[] = [];
  const timers = {
    active: new Map<number, () => void>(),
    next: 1,
    setInterval(cb: () => void) { const id = this.next++; this.active.set(id, cb); return id; },
    clearInterval(handle: unknown) { this.active.delete(handle as number); },
    async fire() { for (const cb of [...this.active.values()]) cb(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); },
  };
  const unexpected = async (): Promise<never> => { throw new Error("unexpected"); };
  const adapter = new DingTalkAdapter({
    credentials: { getDingTalkSecret: () => ({ value: "synthetic-secret", generation: 1 }) },
    acceptInbound: unexpected, accessTokenFetcher: unexpected,
    messageFileFetcher: unexpected, openApi: new DingTalkOpenApi(unexpected),
    clientFactory: () => client,
    onHealth: (_id, h) => { published.push(h); }, now: () => clock,
    localMediaRoots: [], timers, ...(idle === null ? {} : { streamIdleTimeoutMs: idle }),
  });
  return { adapter, published, timers };
}

afterEach(() => { clock = 1_000_000; });

describe("DingTalk stream liveness", () => {
  test("recent frames keep the connection ready", async () => {
    clock = 1_000_000;
    const client = new LiveClient();
    const { adapter, timers } = fixture(client);
    await adapter.connect(connection);
    clock += 60_000;
    await timers.fire();
    expect(adapter.health(connection.connectionId).state).toBe("ready");
    expect(client.disconnects).toBe(0);
  });

  test("stalled transport degrades, pushes health, logs and reconnects once; a new frame restores ready", async () => {
    clock = 1_000_000;
    const client = new LiveClient();
    const { adapter, published, timers } = fixture(client);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await adapter.connect(connection);
      published.length = 0;
      clock += 100_000;
      expect(adapter.health(connection.connectionId)).toMatchObject({
        state: "degraded", detail: "heartbeat stalled; reconnecting",
      });
      await timers.fire();
      expect(published[0]).toMatchObject({ state: "degraded", detail: "heartbeat stalled; reconnecting" });
      expect(client.disconnects).toBe(1);
      expect(client.connects).toBe(2);
      const lines = warn.mock.calls.map(c => String(c[0])).filter(l => l.includes("dingtalk_stream_heartbeat_stalled"));
      expect(lines.map(l => JSON.parse(l))).toEqual([
        { kind: "dingtalk_stream_heartbeat_stalled", connectionId: connection.connectionId, sinceHeartbeatMs: 100_000, sinceFrameMs: 100_000 },
      ]);
      // Reconnected: fresh connectedAt, then a frame arrives.
      client.lastFrameAt = clock;
      await timers.fire();
      expect(adapter.health(connection.connectionId).state).toBe("ready");
      expect(published.at(-1)?.state).toBe("ready");
    } finally {
      warn.mockRestore();
    }
  });

  test("a quiet stream with pongs every 8 seconds stays ready for ten minutes without warnings", async () => {
    const client = new LiveClient();
    client.lastFrameAt = null;
    const { adapter, published, timers } = fixture(client);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await adapter.connect(connection);
      for (let elapsed = 8_000; elapsed <= 600_000; elapsed += 8_000) {
        clock += 8_000;
        client.lastHeartbeatAt = clock;
        await timers.fire();
        expect(adapter.health(connection.connectionId).state).toBe("ready");
      }
      expect(client.disconnects).toBe(0);
      expect(client.connects).toBe(1);
      expect(published.every(health => health.state !== "degraded")).toBe(true);
      expect(warn.mock.calls).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  test("heartbeats and frames each extend the stall deadline, including its boundary", async () => {
    const client = new LiveClient();
    const { adapter, timers } = fixture(client);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await adapter.connect(connection);
      clock += 80_000;
      client.lastHeartbeatAt = clock;
      clock += 80_000;
      await timers.fire();
      expect(client.disconnects).toBe(0);
      client.lastFrameAt = clock;
      clock += 90_000;
      await timers.fire();
      expect(client.disconnects).toBe(0);
      clock += 1;
      await timers.fire();
      expect(client.disconnects).toBe(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
        kind: "dingtalk_stream_heartbeat_stalled", connectionId: connection.connectionId,
        sinceHeartbeatMs: 170_001, sinceFrameMs: 90_001,
      });
    } finally {
      warn.mockRestore();
    }
  });

  test("clients without heartbeat reporting stay idle without forcing; log once per quiet period", async () => {
    const client = new LiveClient();
    client.lastHeartbeatAt = undefined;
    const { adapter, published, timers } = fixture(client);
    const info = spyOn(console, "info").mockImplementation(() => {});
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await adapter.connect(connection);
      clock += 100_000;
      await timers.fire();
      for (let n = 0; n < 60; n++) {
        clock += 10_000;
        await timers.fire();
      }
      expect(client.disconnects).toBe(0);
      expect(client.connects).toBe(1);
      expect(warn.mock.calls).toHaveLength(0);
      expect(adapter.health(connection.connectionId)).toMatchObject({
        state: "degraded", detail: "stream idle 700s; heartbeat unknown",
      });
      expect(published.some(health => health.detail === "stream idle 100s; heartbeat unknown")).toBe(true);
      expect(info.mock.calls.map(call => JSON.parse(String(call[0])))).toEqual([
        { kind: "dingtalk_stream_quiet", connectionId: connection.connectionId, quietMs: 100_000, heartbeat: "unknown" },
      ]);
      client.lastFrameAt = clock;
      await timers.fire();
      expect(adapter.health(connection.connectionId).state).toBe("ready");
      clock += 100_000;
      await timers.fire();
      expect(info.mock.calls).toHaveLength(2);
      expect(client.disconnects).toBe(0);
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  test.each(["heartbeat", "frame", "connection"])("forced backoff grows and resets after new %s proof of life", async (proof) => {
    const client = new LiveClient();
    // Model a stuck SDK that claims connected without opening a fresh socket.
    client.connect = async function (this: LiveClient) { this.connects++; this.connected = true; };
    const { adapter, timers } = fixture(client, 1_000);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await adapter.connect(connection);
      clock += 1_001;
      await timers.fire();
      expect(client.disconnects).toBe(1);
      clock += 30_000;
      await timers.fire();
      expect(client.disconnects).toBe(2);
      clock += 30_000;
      await timers.fire();
      expect(client.disconnects).toBe(2); // second attempt waits 60 seconds
      clock += 30_000;
      await timers.fire();
      expect(client.disconnects).toBe(3);
      clock += 1;
      if (proof === "heartbeat") client.lastHeartbeatAt = clock;
      else if (proof === "frame") client.lastFrameAt = clock;
      else client.connectedAt = clock;
      await timers.fire();
      expect(adapter.health(connection.connectionId).state).toBe("ready");
      clock += 120_000; // honor the third attempt's existing cooldown
      await timers.fire();
      expect(client.disconnects).toBe(4);
      clock += 29_999;
      await timers.fire();
      expect(client.disconnects).toBe(4);
      clock += 1;
      await timers.fire();
      expect(client.disconnects).toBe(5); // reset to 30 seconds, not 240 seconds
    } finally {
      warn.mockRestore();
    }
  });

  test.each([
    [undefined, undefined, 90_000],
    [undefined, "20000", 20_000],
    ["30000", "20000", 30_000],
  ] as const)("heartbeat stall env alias %s takes precedence over legacy %s", async (alias, legacy, threshold) => {
    const oldAlias = process.env.VOXLOOM_DINGTALK_STREAM_HEARTBEAT_STALL_MS;
    const oldLegacy = process.env.VOXLOOM_DINGTALK_STREAM_IDLE_TIMEOUT_MS;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      if (alias === undefined) delete process.env.VOXLOOM_DINGTALK_STREAM_HEARTBEAT_STALL_MS;
      else process.env.VOXLOOM_DINGTALK_STREAM_HEARTBEAT_STALL_MS = alias;
      if (legacy === undefined) delete process.env.VOXLOOM_DINGTALK_STREAM_IDLE_TIMEOUT_MS;
      else process.env.VOXLOOM_DINGTALK_STREAM_IDLE_TIMEOUT_MS = legacy;
      const client = new LiveClient();
      const { adapter, timers } = fixture(client, null);
      await adapter.connect(connection);
      clock += threshold;
      await timers.fire();
      expect(client.disconnects).toBe(0);
      clock += 1;
      await timers.fire();
      expect(client.disconnects).toBe(1);
    } finally {
      if (oldAlias === undefined) delete process.env.VOXLOOM_DINGTALK_STREAM_HEARTBEAT_STALL_MS;
      else process.env.VOXLOOM_DINGTALK_STREAM_HEARTBEAT_STALL_MS = oldAlias;
      if (oldLegacy === undefined) delete process.env.VOXLOOM_DINGTALK_STREAM_IDLE_TIMEOUT_MS;
      else process.env.VOXLOOM_DINGTALK_STREAM_IDLE_TIMEOUT_MS = oldLegacy;
      warn.mockRestore();
    }
  });

  test("connected but not registered is connecting", async () => {
    const client = new LiveClient();
    client.registered = false;
    const { adapter } = fixture(client);
    await adapter.connect(connection);
    expect(adapter.health(connection.connectionId).state).toBe("connecting");
  });

  test("not connected reports the last frame age", async () => {
    clock = 1_000_000;
    const client = new LiveClient();
    const { adapter } = fixture(client);
    await adapter.connect(connection);
    client.connected = false;
    clock += 5_000;
    expect(adapter.health(connection.connectionId)).toMatchObject({
      state: "degraded", detail: "not connected; last frame 5s ago",
    });
  });

  test("backoff prevents a second reconnect inside the window", async () => {
    clock = 1_000_000;
    const client = new LiveClient();
    client.connect = async function (this: LiveClient) { this.connects++; this.connected = true; };
    const { adapter, timers } = fixture(client);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await adapter.connect(connection);
      clock += 100_000;
      await timers.fire();
      expect(client.disconnects).toBe(1);
      clock += 10_000; // still idle (connectedAt never refreshed), inside the 30 s backoff
      await timers.fire();
      expect(client.disconnects).toBe(1);
      clock += 30_000;
      await timers.fire();
      expect(client.disconnects).toBe(2);
    } finally {
      warn.mockRestore();
    }
  });

  test("never runs two reconnects concurrently", async () => {
    clock = 1_000_000;
    const client = new LiveClient();
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    client.connect = async () => { if (++calls > 1) await gate.promise; };
    const { adapter, timers } = fixture(client);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await adapter.connect(connection);
      clock += 100_000;
      await timers.fire();
      client.connected = true;
      clock += 100_000;
      await timers.fire();
      expect(client.disconnects).toBe(1);
      gate.resolve();
    } finally {
      warn.mockRestore();
    }
  });

  test("disconnect clears the watchdog timer", async () => {
    const { adapter, timers } = fixture(new LiveClient());
    await adapter.connect(connection);
    expect(timers.active.size).toBe(1);
    await adapter.disconnect(connection.connectionId);
    expect(timers.active.size).toBe(0);
  });

  test("clients without liveness are never forced to reconnect", async () => {
    const client = new LiveClient();
    (client as { liveness?: unknown }).liveness = undefined;
    const { adapter, timers } = fixture(client);
    await adapter.connect(connection);
    clock += 1_000_000;
    await timers.fire();
    expect(client.disconnects).toBe(0);
    expect(adapter.health(connection.connectionId).state).toBe("ready");
  });

  test("defaultClientFactory enables transport keep-alive", () => {
    const client = defaultClientFactory(connection, "synthetic-secret") as unknown as DiagnosticDingTalkStreamClient;
    expect(client.getConfig()).toMatchObject({ keepAlive: true, autoReconnect: true });
  });
});

describe("DiagnosticDingTalkStreamClient frame tracking", () => {
  class Probe extends DiagnosticDingTalkStreamClient {
    constructor() {
      super({ clientId: "c", clientSecret: "s", debug: false });
      this.now = () => clock;
    }
    protected override async openSocket(): Promise<void> { this.connected = true; }
  }

  test("heartbeat records its timestamp and preserves the SDK heartbeat operation", () => {
    const client = new Probe();
    expect(client.liveness().lastHeartbeatAt).toBeNull();
    clock = 2_000_000;
    const debug = spyOn(client, "printDebug").mockImplementation(() => {});
    try {
      client.heartbeat();
      expect(client.liveness().lastHeartbeatAt).toBe(2_000_000);
      expect(debug).toHaveBeenCalledWith("CLIENT-SIDE HEARTBEAT");
      clock += 8_000;
      client.heartbeat();
      expect(client.liveness().lastHeartbeatAt).toBe(2_008_000);
      expect(client.liveness().lastFrameAt).toBeNull();
    } finally {
      debug.mockRestore();
    }
  });

  test("a new socket resets heartbeat and frame timestamps with connectedAt", async () => {
    const client = new Probe();
    await client._connect();
    clock += 8_000;
    client.heartbeat();
    client.onDownStream(JSON.stringify({ type: "UNKNOWN" }));
    clock += 2_000;
    await client._connect();
    expect(client.liveness()).toMatchObject({
      connectedAt: 1_010_000, lastHeartbeatAt: null, lastFrameAt: null,
    });
    clock += 8_000;
    client.heartbeat();
    expect(client.liveness().lastHeartbeatAt).toBe(1_018_000);
  });

  test.each([
    ["SYSTEM ping", { type: "SYSTEM", headers: { topic: "ping", messageId: "1" }, data: "{}" }],
    ["SYSTEM KEEPALIVE", { type: "SYSTEM", headers: { topic: "KEEPALIVE", messageId: "2" }, data: "{}" }],
    ["EVENT", { type: "EVENT", headers: { topic: "t", messageId: "3", eventType: "e" }, data: "{}" }],
    ["CALLBACK", { type: "CALLBACK", headers: { topic: "/v1.0/x", messageId: "4" }, data: "{}" }],
  ])("%s records lastFrameAt", (_name, frame) => {
    clock = 2_000_000;
    const client = new Probe();
    expect(client.liveness().lastFrameAt).toBeNull();
    client.onDownStream(JSON.stringify(frame));
    expect(client.liveness().lastFrameAt).toBe(2_000_000);
  });

  test("even an unparseable frame counts as traffic", () => {
    clock = 3_000_000;
    const client = new Probe();
    client.onDownStream("not json");
    expect(client.liveness().lastFrameAt).toBe(3_000_000);
  });
});
