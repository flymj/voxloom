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
    };
  }
  socketCallBackResponse() {}
  async getAccessToken() { return ""; }
}

function fixture(client: DingTalkStreamClient, idle = 90_000) {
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
    localMediaRoots: [], timers, streamIdleTimeoutMs: idle,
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

  test("idle stream degrades, pushes health, logs and reconnects once; a new frame restores ready", async () => {
    clock = 1_000_000;
    const client = new LiveClient();
    const { adapter, published, timers } = fixture(client);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await adapter.connect(connection);
      published.length = 0;
      clock += 100_000;
      expect(adapter.health(connection.connectionId)).toMatchObject({
        state: "degraded", detail: "stream idle 100s; reconnecting",
      });
      await timers.fire();
      expect(published[0]).toMatchObject({ state: "degraded", detail: "stream idle 100s; reconnecting" });
      expect(client.disconnects).toBe(1);
      expect(client.connects).toBe(2);
      const lines = warn.mock.calls.map(c => String(c[0])).filter(l => l.includes("dingtalk_stream_idle"));
      expect(lines.map(l => JSON.parse(l))).toEqual([
        { kind: "dingtalk_stream_idle", connectionId: connection.connectionId, idleMs: 100_000 },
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
  }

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
