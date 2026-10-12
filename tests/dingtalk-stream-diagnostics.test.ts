import { describe, expect, test } from "bun:test";
import {
  DingTalkAdapter,
  type DingTalkStreamClient,
} from "../src/channels/dingtalk/adapter.ts";
import {
  DiagnosticDingTalkStreamClient,
  formatConnectionDiagnostic,
  sanitizeConnectionError,
} from "../src/channels/dingtalk/stream-diagnostics.ts";
import { DingTalkOpenApi } from "../src/channels/dingtalk/openapi.ts";
import type { ChannelHealth } from "../src/channels/contracts.ts";
import type { ChannelConnection } from "../src/domain.ts";

const connection: ChannelConnection = {
  connectionId: "diagnostic-test", provider: "dingtalk", clientId: "synthetic-client",
  robotCode: "synthetic-robot", displayName: "Test", secretRef: "synthetic",
  secretGeneration: 1, enabled: true, revision: 1, healthState: "stopped",
  healthDetail: "", healthCheckedAt: 0, defaultAgentId: null,
  streamingCardTemplateId: null, codingCardTemplateId: null,
  streamingCardContentKey: "content", reactionEmoji: null,
};

class FakeClient implements DingTalkStreamClient {
  connected = false;
  reconnecting = false;
  registerCallbackListener() { return this; }
  registerAllEventListener() { return this; }
  async connect() {}
  disconnect() { this.connected = false; this.reconnecting = false; }
  socketCallBackResponse() { throw new Error("Unexpected callback"); }
  async getAccessToken() { throw new Error("Unexpected token request"); }
}

function adapterFixture(...clients: DingTalkStreamClient[]) {
  const published: ChannelHealth[] = [];
  const unexpected = async (): Promise<never> => { throw new Error("Unexpected network or intake"); };
  const adapter = new DingTalkAdapter({
    credentials: { getDingTalkSecret: () => ({ value: "synthetic-secret", generation: 1 }) },
    acceptInbound: unexpected, accessTokenFetcher: unexpected,
    messageFileFetcher: unexpected, openApi: new DingTalkOpenApi(unexpected),
    clientFactory: () => {
      const client = clients.shift();
      if (client === undefined) throw new Error("Unexpected client replacement");
      return client;
    },
    onHealth: (_id, health) => { published.push(health); }, now: () => 123,
    localMediaRoots: [],
  });
  return { adapter, published };
}

describe("truthful DingTalk connection health", () => {
  test("resolved connect while reconnecting never publishes ready", async () => {
    const client = new FakeClient();
    client.reconnecting = true;
    const { adapter, published } = adapterFixture(client);
    await adapter.connect(connection);
    expect(published.map(health => health.state)).toEqual(["connecting", "connecting"]);
    expect(published.at(-1)).toEqual({ state: "connecting", detail: "reconnecting", updatedAt: 123 });
    expect(adapter.health(connection.connectionId)).toEqual(published.at(-1)!);
  });

  test("an actually connected client remains ready even with the SDK reconnecting flag", async () => {
    const client = new FakeClient();
    client.connected = true;
    client.reconnecting = true;
    const { adapter, published } = adapterFixture(client);
    await adapter.connect(connection);
    expect(published.at(-1)).toEqual({ state: "ready", detail: "", updatedAt: 123 });
    expect(adapter.health(connection.connectionId)).toEqual(published.at(-1)!);
  });

  test("resolved connect with neither flag set is degraded, not ready", async () => {
    const { adapter, published } = adapterFixture(new FakeClient());
    await adapter.connect(connection);
    expect(published.at(-1)).toEqual({ state: "degraded", detail: "not connected", updatedAt: 123 });
    expect(published.some(health => health.state === "ready")).toBe(false);
    expect(adapter.health(connection.connectionId)).toEqual(published.at(-1)!);
  });

  test("a lost connection never falls back to cached ready health", async () => {
    const client = new FakeClient();
    client.connected = true;
    const { adapter } = adapterFixture(client);
    await adapter.connect(connection);
    client.connected = false;
    expect(adapter.health(connection.connectionId)).toEqual({ state: "degraded", detail: "not connected", updatedAt: 123 });
  });

  test("late completion of an old client cannot publish over its replacement", async () => {
    const oldClient = new FakeClient();
    const gate = Promise.withResolvers<void>();
    oldClient.connect = () => gate.promise;
    const replacement = new FakeClient();
    replacement.reconnecting = true;
    const { adapter, published } = adapterFixture(oldClient, replacement);
    const pending = adapter.connect(connection);
    await adapter.disconnect(connection.connectionId);
    await adapter.connect(connection);
    const count = published.length;
    oldClient.connected = true;
    gate.resolve();
    await pending;
    expect(published).toHaveLength(count);
    expect(adapter.health(connection.connectionId)).toEqual({ state: "connecting", detail: "reconnecting", updatedAt: 123 });
  });

  test("late rejection of an old client cannot degrade its replacement", async () => {
    const oldClient = new FakeClient();
    const gate = Promise.withResolvers<void>();
    oldClient.connect = () => gate.promise;
    const replacement = new FakeClient();
    replacement.connected = true;
    const { adapter, published } = adapterFixture(oldClient, replacement);
    const pending = adapter.connect(connection).catch(() => undefined);
    await adapter.disconnect(connection.connectionId);
    await adapter.connect(connection);
    const count = published.length;
    gate.reject(new Error("old attempt"));
    await pending;
    expect(published).toHaveLength(count);
    expect(adapter.health(connection.connectionId)).toEqual({ state: "ready", detail: "", updatedAt: 123 });
  });
});

const SECRET = "synthetic-token-do-not-expose";
const NETWORK_CODES = [
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN",
  "ECONNABORTED", "EPIPE", "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
] as const;

function hookFixture() {
  class StubbedSdkOperations extends DiagnosticDingTalkStreamClient {
    endpointCalls = 0;
    socketCalls = 0;
    caught: unknown[] = [];
    socketStarted = Promise.withResolvers<void>();
    endpointOperation = async () => {};
    socketOperation = async () => { this.connected = true; this.registered = true; };

    // Only our protected base-operation seams are replaced. No SDK internals,
    // endpoint lookup, socket, timers, token request or message send is used.
    protected override async requestEndpoint(): Promise<this> {
      this.endpointCalls++;
      await this.endpointOperation();
      return this;
    }
    protected override async openSocket(): Promise<void> {
      this.socketCalls++;
      this.socketStarted.resolve();
      await this.socketOperation();
    }
    override async connect(): Promise<void> {
      // Model the SDK's catch-and-resolve contract; retry ownership stays there.
      try {
        await this.getEndpoint();
        await this._connect();
      } catch (error) {
        this.caught.push(error);
        this.connected = false;
        this.reconnecting = true;
      }
    }
    override disconnect() { this.connected = false; this.reconnecting = false; }
  }
  return new StubbedSdkOperations({
    clientId: "synthetic-client", clientSecret: "synthetic-secret",
    debug: false, autoReconnect: true,
    maxPendingCallbackHandlers: 20, maxPendingEventHandlers: 20,
  });
}

describe("safe DingTalk pre-connect diagnostics", () => {
  test.each([...NETWORK_CODES])("retains only allowlisted network/TLS code %s", async code => {
    expect(sanitizeConnectionError("socket", { code })).toEqual({ phase: "socket", code });
  });

  test("reads own error data and a bounded cause including HTTP status", async () => {
    const error = Object.assign(new Error(SECRET), {
      code: "ECONNRESET", errno: -54, name: "TypeError",
      cause: { statusCode: 503, response: { status: 401, body: SECRET } },
    });
    const diagnostic = sanitizeConnectionError("endpoint", error);
    expect(diagnostic).toEqual({ phase: "endpoint", code: "ECONNRESET", errno: -54, httpStatus: 503, errorClass: "TypeError" });
    expect(formatConnectionDiagnostic(diagnostic)).toBe("endpoint ECONNRESET errno=-54 HTTP=503 TypeError");
  });

  test("recovers the branded native ErrorEvent.error without reading message", async () => {
    const event = new ErrorEvent("error", {
      error: Object.assign(new Error(SECRET), { code: "ECONNRESET", errno: -54 }),
      message: SECRET, filename: `https://${SECRET}.invalid/`,
    });
    expect(Object.hasOwn(event, "error")).toBe(false);
    expect(sanitizeConnectionError("socket", event)).toEqual({ phase: "socket", code: "ECONNRESET", errno: -54 });
    let reads = 0;
    Object.defineProperty(event, "error", { get() { reads++; throw new Error(SECRET); } });
    expect(sanitizeConnectionError("socket", event)).toEqual({ phase: "socket", code: "ECONNRESET", errno: -54 });
    expect(reads).toBe(0);
  });

  test("an empty event does not imply a TLS or network cause", async () => {
    for (const error of [new ErrorEvent("error"), { isTrusted: true }, null, SECRET]) {
      const diagnostic = sanitizeConnectionError("socket", error);
      expect(diagnostic).toEqual({ phase: "socket" });
      expect(formatConnectionDiagnostic(diagnostic)).toBe("socket failed");
    }
  });

  test("accepts bounded integer errno and own HTTP status only", async () => {
    for (const errno of [-2_147_483_648, -3008, 0, 2_147_483_647]) {
      expect(sanitizeConnectionError("socket", { errno })).toEqual({ phase: "socket", errno });
    }
    for (const errno of [-2_147_483_649, 2_147_483_648, NaN, Infinity, 0.5, "-54"]) {
      expect(sanitizeConnectionError("socket", { errno })).toEqual({ phase: "socket" });
    }
    for (const status of [100, 401, 599]) {
      for (const error of [{ status }, { statusCode: status }, { response: { status, body: SECRET } }]) {
        expect(sanitizeConnectionError("endpoint", error)).toEqual({ phase: "endpoint", httpStatus: status });
      }
    }
    for (const status of [99, 600, NaN, Infinity, 401.5, "401"]) {
      expect(sanitizeConnectionError("endpoint", { status, statusCode: status, response: { status } })).toEqual({ phase: "endpoint" });
    }
    const response = Object.create(null);
    response.status = 502;
    expect(sanitizeConnectionError("endpoint", { response })).toEqual({ phase: "endpoint", httpStatus: 502 });
    expect(sanitizeConnectionError("endpoint", { response: Object.create({ status: 503 }) })).toEqual({ phase: "endpoint" });
    expect(sanitizeConnectionError("endpoint", { response: Object.assign(new Error(), { status: 503 }) })).toEqual({ phase: "endpoint" });
  });

  test("ignores arbitrary strings, token-bearing messages, URLs, headers and bodies", async () => {
    const error = {
      code: `ECONNRESET ${SECRET}`, name: `TypeError ${SECRET}`, errno: SECRET,
      message: SECRET, stack: SECRET, url: `https://${SECRET}.invalid/`,
      headers: { authorization: SECRET }, request: { token: SECRET },
      config: { clientSecret: SECRET }, body: SECRET, hostname: SECRET, id: SECRET,
      reason: { code: "ECONNRESET" }, response: { body: { status: 401, code: "ECONNRESET" } },
      toJSON() { throw new Error("Raw errors must never be serialized"); },
      toString() { throw new Error("Raw errors must never be stringified"); },
    };
    const diagnostic = sanitizeConnectionError("endpoint", error);
    expect(diagnostic).toEqual({ phase: "endpoint" });
    expect(JSON.stringify([diagnostic, formatConnectionDiagnostic(diagnostic)])).not.toContain(SECRET);
    expect(formatConnectionDiagnostic(diagnostic)).toBe("endpoint failed");
  });

  test("never executes own or inherited custom accessors", async () => {
    let reads = 0;
    const fields = ["code", "errno", "name", "status", "statusCode", "response", "error", "cause", "message", "stack", "phase", "httpStatus", "errorClass"];
    const accessors = Object.fromEntries(fields.map(field => [field, { get() { reads++; throw new Error(SECRET); } }]));
    const own = Object.defineProperties({}, accessors);
    const inherited = Object.create(own);
    for (const error of [own, inherited, { response: Object.defineProperties({}, accessors) }]) {
      expect(sanitizeConnectionError("socket", error)).toEqual({ phase: "socket" });
    }
    expect(formatConnectionDiagnostic(own)).toBe("");
    expect(formatConnectionDiagnostic(Object.defineProperties({ phase: "socket" }, { code: accessors.code! }))).toBe("socket failed");
    expect(reads).toBe(0);
  });

  test("ignores inherited data and unbranded ErrorEvent lookalikes", async () => {
    expect(sanitizeConnectionError("socket", Object.create({ code: "ECONNRESET", errno: -54, cause: { status: 503 } }))).toEqual({ phase: "socket" });
    expect(sanitizeConnectionError("socket", Object.create(ErrorEvent.prototype))).toEqual({ phase: "socket" });
  });

  test("rejects proxies, including nested, prototype and revoked proxies, without traps", async () => {
    let traps = 0;
    const trap = () => { traps++; throw new Error(SECRET); };
    const handler = { get: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap, ownKeys: trap, has: trap };
    const proxy = new Proxy({}, handler);
    const revoked = Proxy.revocable({}, handler);
    revoked.revoke();
    for (const error of [proxy, revoked.proxy, { error: proxy }, { cause: proxy }, { response: proxy }, Object.create(proxy), { response: Object.create(proxy) }]) {
      expect(sanitizeConnectionError("socket", error)).toEqual({ phase: "socket" });
    }
    expect(formatConnectionDiagnostic(proxy)).toBe("");
    expect(formatConnectionDiagnostic({ phase: "socket", code: proxy, errno: proxy })).toBe("socket failed");
    expect(traps).toBe(0);
  });

  test("guards cycles and stops after four error/cause objects", async () => {
    const cycle: Record<string, unknown> = { status: 502 };
    cycle.error = { cause: cycle, code: "EPIPE" };
    expect(sanitizeConnectionError("endpoint", cycle)).toEqual({ phase: "endpoint", code: "EPIPE", httpStatus: 502 });
    for (const field of ["error", "cause"]) {
      let chain: unknown = { code: "ENOTFOUND" };
      for (let depth = 0; depth < 4; depth++) {
        expect(sanitizeConnectionError("socket", chain)).toEqual({ phase: "socket", code: "ENOTFOUND" });
        chain = { [field]: chain };
      }
      expect(sanitizeConnectionError("socket", chain)).toEqual({ phase: "socket" });
    }
    expect(sanitizeConnectionError("endpoint", { error: { code: "EPIPE" }, cause: { status: 503 } })).toEqual({ phase: "endpoint", code: "EPIPE", httpStatus: 503 });
  });

  test("health revalidates injected DTOs rather than rendering arbitrary strings", async () => {
    const client = new FakeClient();
    client.reconnecting = true;
    const diagnostic = {
      phase: "socket", code: "ECONNRESET", errno: -54, httpStatus: 503, errorClass: "TypeError",
      message: SECRET, url: SECRET, headers: { authorization: SECRET },
    };
    Object.defineProperty(client, "lastConnectionDiagnostic", { value: diagnostic });
    const { adapter, published } = adapterFixture(client);
    await adapter.connect(connection);
    expect(published.at(-1)?.detail).toBe("reconnecting; socket ECONNRESET errno=-54 HTTP=503 TypeError");
    expect(adapter.health(connection.connectionId).detail).toBe(published.at(-1)!.detail);
    diagnostic.code = SECRET;
    diagnostic.errorClass = SECRET;
    diagnostic.errno = Infinity;
    diagnostic.httpStatus = 999;
    expect(adapter.health(connection.connectionId).detail).toBe("reconnecting; socket failed");
    diagnostic.phase = SECRET;
    expect(adapter.health(connection.connectionId).detail).toBe("reconnecting");
    expect(JSON.stringify([published, adapter.health(connection.connectionId)])).not.toContain(SECRET);
  });
});

describe("public SDK pre-connect hooks", () => {
  test.each(["endpoint", "socket"] as const)("retains %s rejection even when SDK-style connect resolves", async phase => {
    const client = hookFixture();
    const error = Object.assign(new Error(SECRET), { code: "ECONNREFUSED" });
    if (phase === "endpoint") client.endpointOperation = async () => { throw error; };
    else client.socketOperation = async () => { throw error; };
    const { adapter, published } = adapterFixture(client as unknown as DingTalkStreamClient);
    await adapter.connect(connection);
    expect(client.caught).toEqual([error]); // hooks rethrow the original failure to the SDK
    expect(client.lastConnectionDiagnostic).toEqual({ phase, code: "ECONNREFUSED" });
    expect(client.endpointCalls).toBe(1);
    expect(client.socketCalls).toBe(phase === "endpoint" ? 0 : 1);
    expect(client.connected).toBe(false);
    expect(published.map(health => health.state)).toEqual(["connecting", "connecting"]);
    expect(published.at(-1)?.detail).toBe(`reconnecting; ${phase} ECONNREFUSED`);
    expect(JSON.stringify([client.lastConnectionDiagnostic, published])).not.toContain(SECRET);
  });

  test("only successful socket connection clears the previous diagnostic", async () => {
    const client = hookFixture();
    client.socketOperation = async () => { throw { code: "ETIMEDOUT" }; };
    await client.connect();
    expect(await client.getEndpoint()).toBe(client);
    expect(client.lastConnectionDiagnostic).toEqual({ phase: "socket", code: "ETIMEDOUT" });
    client.socketOperation = async () => { client.connected = true; client.registered = true; };
    await client.connect();
    expect(client.lastConnectionDiagnostic).toBeUndefined();
    expect(client.connected).toBe(true);
    const { adapter } = adapterFixture(client as unknown as DingTalkStreamClient);
    await adapter.connect(connection);
    expect(adapter.health(connection.connectionId)).toEqual({ state: "ready", detail: "", updatedAt: 123 });
    // These hooks do not observe post-open failures or invent their cause.
    client.connected = false;
    client.reconnecting = true;
    expect(adapter.health(connection.connectionId).detail).toBe("reconnecting");
  });

  test("a resolved base operation does not synthesize connected state", async () => {
    const client = hookFixture();
    client.socketOperation = async () => {};
    await client._connect();
    expect(client.connected).toBe(false);
    expect(client.lastConnectionDiagnostic).toBeUndefined();
    expect(client.getConfig()).toMatchObject({ debug: false, autoReconnect: true, maxPendingCallbackHandlers: 20, maxPendingEventHandlers: 20 });
  });

  test("a late old-client diagnostic cannot leak into replacement health", async () => {
    const oldClient = hookFixture();
    const gate = Promise.withResolvers<void>();
    oldClient.socketOperation = () => gate.promise;
    const replacement = new FakeClient();
    replacement.reconnecting = true;
    const { adapter, published } = adapterFixture(oldClient as unknown as DingTalkStreamClient, replacement);
    const pending = adapter.connect(connection);
    await oldClient.socketStarted.promise;
    await adapter.disconnect(connection.connectionId);
    await adapter.connect(connection);
    const count = published.length;
    gate.reject({ code: "ECONNRESET" });
    await pending;
    expect(oldClient.lastConnectionDiagnostic).toEqual({ phase: "socket", code: "ECONNRESET" });
    expect(published).toHaveLength(count);
    expect(adapter.health(connection.connectionId).detail).toBe("reconnecting");
  });
});
