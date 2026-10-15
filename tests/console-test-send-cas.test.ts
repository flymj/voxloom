import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AdminRevisionConflictError, AdminService } from "../src/admin/admin-service.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { runDingTalkSmoke, type DingTalkSmokeInput } from "../src/channels/dingtalk/smoke.ts";
import type { DingTalkOpenApiPort } from "../src/channels/dingtalk/openapi.ts";
import type { DingTalkFetch } from "../src/channels/dingtalk/ipv4-transport.ts";
import { runFeishuSmoke } from "../src/channels/feishu/smoke.ts";
import { FeishuOpenApi, fetchFeishuTenantToken, type FeishuFetch } from "../src/channels/feishu/openapi.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RobotAdmin } from "../src/notify/robot-admin.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const TOKEN = "fake-cas-robot-token-0123456789";
const ROTATED_TOKEN = "fake-cas-robot-rotated-0123456789";
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function expectations(snapshot: { revision: number; secretGeneration?: number; credentialGeneration?: number }) {
  return { expectedRevision: snapshot.revision, expectedSecretGeneration: snapshot.secretGeneration ?? snapshot.credentialGeneration! };
}

function fixture(feishuSmoke?: ConstructorParameters<typeof AdminService>[0]["feishuSmoke"]) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-test-send-cas-"));
  cleanup.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  cleanup.push(() => { workspaces.close(); registry.close(); });
  const credentials = CredentialStore.open(paths.credentialsFile);
  const robots = new RobotAdmin(registry, credentials);
  const robot = robots.add({ displayName: "Authorized robot", securityMode: "keyword", accessToken: TOKEN, keyword: "VoxLoom", ratePerMinute: 1 });
  const robotCalls: string[] = [];
  const transport: DingTalkFetch = async (url) => {
    robotCalls.push(url);
    return { status: 200, text: async () => '{"errcode":0}' };
  };
  const smokeCalls: DingTalkSmokeInput[] = [];
  const smoke: NonNullable<ConstructorParameters<typeof AdminService>[0]["dingTalkSmoke"]> = async (input) => {
    smokeCalls.push(input);
    return { ok: true, via: "card", providerMessageId: "fake-receipt", target: input.target, message: { text: "test", format: "text" } };
  };
  const service = new AdminService({ registry, credentials, workspaces, paths, dingTalkSmoke: smoke, feishuSmoke: feishuSmoke ?? (async (input) => {
    smokeCalls.push({ connection: { ...input.connection, robotCode: "" }, clientSecret: input.clientSecret, target: input.target });
    return { ok: true, via: "text", providerMessageId: "fake-receipt", target: input.target, message: { text: "test", format: "text" } };
  }) });
  const channel = service.createChannel({ provider: "dingtalk", displayName: "Authorized channel", clientId: "fake-client", robotCode: "fake-robot-code", clientSecret: "fake-secret-one" });
  const rotateChannel = (connection = channel) => service.configureChannel({
    connectionId: connection.connectionId, expectedRevision: connection.revision,
    clientId: "fake-client-two", robotCode: "fake-robot-code-two", clientSecret: "fake-secret-two",
    streamingCardTemplateId: "template-two", streamingCardContentKey: "content-two", reactionEmoji: null,
  });
  return { paths, registry, workspaces, credentials, robots, robot, robotCalls, transport, smokeCalls, service, channel, rotateChannel };
}

async function httpFixture(feishuSmoke?: ConstructorParameters<typeof AdminService>[0]["feishuSmoke"]) {
  const value = fixture(feishuSmoke);
  // Keep the real HTTP handler, schemas, services and registry. Inject only the
  // existing transport seams; no listener, account, Runtime or provider starts.
  const robotsSpy = spyOn(AdminService.prototype, "robots").mockReturnValue(value.robots);
  cleanup.push(() => robotsSpy.mockRestore());
  const originalTest = value.robots.test.bind(value.robots);
  const testSpy = spyOn(value.robots, "test").mockImplementation((id, options = {}) => originalTest(id, { ...options, transport: value.transport }));
  cleanup.push(() => testSpy.mockRestore());
  const originalSmoke = value.service.smokeTestChannel.bind(value.service);
  const smokeSpy = spyOn(AdminService.prototype, "smokeTestChannel").mockImplementation(input => originalSmoke(input));
  cleanup.push(() => smokeSpy.mockRestore());
  let handle!: (request: Request) => Promise<Response>;
  const serve = spyOn(Bun, "serve").mockImplementation(((options: { fetch: typeof handle }) => {
    handle = options.fetch;
    return { port: 47821, stop: async () => {} };
  }) as typeof Bun.serve);
  let host;
  try {
    host = await startAdminConsole({ paths: value.paths, token: "fake-cas-console-token", runtimeConfig: async () => { throw new Error("Runtime must not run"); },
      accountWorkers: { reconcile: async () => {}, close: async () => {} } as NonNullable<Parameters<typeof startAdminConsole>[0]["accountWorkers"]>,
    });
  } finally { serve.mockRestore(); }
  cleanup.push(() => host.stop());
  const request = (path: string, method = "GET", body?: unknown) => handle(new Request(`${host.origin}/api/admin/v1${path}`, {
    method, headers: { authorization: `Bearer ${host.token}`, origin: host.origin, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const robotSnapshot = async () => (await (await request(`/robots/${value.robot.robotId}`)).json() as { robot: typeof value.robot }).robot;
  const channelSnapshot = async () => (await (await request("/channels")).json() as Array<typeof value.channel>).find(item => item.connectionId === value.channel.connectionId)!;
  return { ...value, request, rawRequest: handle, origin: host.origin, token: host.token, robotSnapshot, channelSnapshot, testSpy, smokeSpy };
}

async function assertConflict(response: Response) {
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "revision_conflict", message: "This item changed. Refresh and review before saving again." });
}

test("Console JSON ingress accepts absent length headers and bounds actual chunked bytes before transport", async () => {
  const value = await httpFixture();
  const snapshot = await value.robotSnapshot();
  expect((await value.request(`/robots/${snapshot.robotId}/test`, "POST", expectations(snapshot))).status).toBe(200);
  const sent = value.robotCalls.length;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new Uint8Array(128 * 1024 + 1)); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const headers = { authorization: `Bearer ${value.token}`, origin: value.origin, "content-type": "application/json" };
  const response = await value.rawRequest(new Request(`${value.origin}/api/admin/v1/robots/${snapshot.robotId}/test`, { method: "POST", headers, body: stream }));
  expect(response.status).toBe(413);
  expect(cancelled).toBe(true);
  expect(value.robotCalls.length).toBe(sent);
  const lying = await value.rawRequest(new Request(`${value.origin}/api/admin/v1/robots/${snapshot.robotId}/test`, { method: "POST", headers: { ...headers, "content-length": "1" }, body: "x".repeat(128 * 1024 + 1) }));
  expect(lying.status).toBe(413);
  expect(value.robotCalls.length).toBe(sent);
});

describe("Console test-send snapshot CAS", () => {
  test("robot snapshot authorized before rotation is rejected without credential reads, transport or quota; a fresh snapshot sends once", async () => {
    const value = await httpFixture();
    const authorized = await value.robotSnapshot();
    value.robots.rotate(authorized.robotId, authorized.revision, { accessToken: ROTATED_TOKEN, keyword: "VoxLoom" });
    const read = spyOn(value.credentials, "getDingTalkSecret");
    cleanup.push(() => read.mockRestore());
    await assertConflict(await value.request(`/robots/${authorized.robotId}/test`, "POST", expectations(authorized)));
    expect(read).not.toHaveBeenCalled();
    expect(value.robotCalls).toEqual([]);
    expect(value.registry.notifyRobots().sendsInWindow(authorized.robotId, Date.now())).toBe(0);
    const fresh = await value.robotSnapshot();
    const result = await value.request(`/robots/${fresh.robotId}/test`, "POST", expectations(fresh));
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ outcome: "delivered" });
    expect(value.robotCalls).toHaveLength(1);
    expect(value.robotCalls[0]).toContain(ROTATED_TOKEN);
    expect(value.registry.notifyRobots().sendsInWindow(fresh.robotId, Date.now())).toBe(1);
  });

  test("channel snapshot authorized before rotation is rejected before credentials and transport; a fresh snapshot sends once", async () => {
    const value = await httpFixture();
    const authorized = await value.channelSnapshot();
    value.rotateChannel(authorized);
    const read = spyOn(value.credentials, "getDingTalkSecret");
    cleanup.push(() => read.mockRestore());
    await assertConflict(await value.request(`/channels/${authorized.connectionId}/smoke`, "POST", { ...expectations(authorized), userId: "fake-user" }));
    expect(read).not.toHaveBeenCalled();
    expect(value.smokeCalls).toEqual([]);
    const fresh = await value.channelSnapshot();
    const result = await value.request(`/channels/${fresh.connectionId}/smoke`, "POST", { ...expectations(fresh), userId: "fake-user" });
    expect(result.status).toBe(200);
    expect(value.smokeCalls).toHaveLength(1);
    expect(value.smokeCalls[0]).toMatchObject({ connection: { clientId: "fake-client-two", robotCode: "fake-robot-code-two" }, clientSecret: "fake-secret-two", target: { kind: "direct", userId: "fake-user" } });
  });

  test("metadata-only edits invalidate both test-send authorizations even with the same secret generation", async () => {
    const value = await httpFixture();
    const robot = await value.robotSnapshot(), channel = await value.channelSnapshot();
    value.robots.update(robot.robotId, robot.revision, { displayName: "Renamed robot" });
    value.service.configureChannel({ connectionId: channel.connectionId, expectedRevision: channel.revision, displayName: "Renamed channel", streamingCardTemplateId: null, streamingCardContentKey: "content", reactionEmoji: null });
    await assertConflict(await value.request(`/robots/${robot.robotId}/test`, "POST", expectations(robot)));
    await assertConflict(await value.request(`/channels/${channel.connectionId}/smoke`, "POST", { ...expectations(channel), userId: "fake-user" }));
    expect(value.robotCalls).toEqual([]);
    expect(value.smokeCalls).toEqual([]);
    expect(value.registry.notifyRobots().sendsInWindow(robot.robotId, Date.now())).toBe(0);
  });

  test("a current revision cannot bypass a stale expected secret generation", async () => {
    const value = await httpFixture();
    const robot = value.robots.rotate(value.robot.robotId, value.robot.revision, { accessToken: ROTATED_TOKEN, keyword: "VoxLoom" });
    const channel = value.rotateChannel();
    await assertConflict(await value.request(`/robots/${robot.robotId}/test`, "POST", { expectedRevision: robot.revision, expectedSecretGeneration: 1 }));
    await assertConflict(await value.request(`/channels/${channel.connectionId}/smoke`, "POST", { expectedRevision: channel.revision, expectedSecretGeneration: 1, userId: "fake-user" }));
    expect(value.robotCalls).toEqual([]);
    expect(value.smokeCalls).toEqual([]);
    expect(value.registry.notifyRobots().sendsInWindow(robot.robotId, Date.now())).toBe(0);
  });

  test("missing, unpaired and malformed HTTP expectations are rejected before service calls", async () => {
    const value = await httpFixture();
    const invalid = [undefined, {}, { expectedRevision: 1 }, { expectedSecretGeneration: 1 }, null, [],
      ...[0, -1, 1.5, "1", null, true, {}, []].flatMap(bad => [
        { expectedRevision: bad, expectedSecretGeneration: 1 },
        { expectedRevision: 1, expectedSecretGeneration: bad },
      ]),
    ];
    for (const body of invalid) {
      expect((await value.request(`/robots/${value.robot.robotId}/test`, "POST", body)).status).toBe(400);
      expect((await value.request(`/channels/${value.channel.connectionId}/smoke`, "POST", body)).status).toBe(400);
    }
    expect(value.testSpy).not.toHaveBeenCalled();
    expect(value.smokeSpy).not.toHaveBeenCalled();
    expect(value.robotCalls).toEqual([]);
    expect(value.smokeCalls).toEqual([]);
    expect(value.registry.notifyRobots().sendsInWindow(value.robot.robotId, Date.now())).toBe(0);
  });
});

describe("internal test-send compatibility and captured delivery", () => {
  test("internal callers can omit the pair, but cannot supply only one expectation", async () => {
    const value = fixture();
    for (const pair of [{ expectedRevision: 1 }, { expectedSecretGeneration: 1 }]) {
      await expect(value.robots.test(value.robot.robotId, { ...pair, transport: value.transport })).rejects.toThrow("expectedRevision and expectedSecretGeneration");
      await expect(value.service.smokeTestChannel({ connectionId: value.channel.connectionId, conversationId: null, userId: "fake-user", ...pair })).rejects.toThrow("expectedRevision and expectedSecretGeneration");
    }
    expect(value.robotCalls).toEqual([]);
    expect(value.smokeCalls).toEqual([]);
    expect(value.registry.notifyRobots().sendsInWindow(value.robot.robotId, Date.now())).toBe(0);
    expect((await value.robots.test(value.robot.robotId, { transport: value.transport })).outcome).toBe("delivered");
    expect((await value.service.smokeTestChannel({ connectionId: value.channel.connectionId, conversationId: null, userId: "fake-user" })).ok).toBe(true);
  });

  test("Feishu uses the same expectation check before its smoke transport", async () => {
    const value = fixture();
    const channel = value.service.createChannel({ provider: "feishu", displayName: "Fake Feishu", clientId: "fake-feishu-client", clientSecret: "fake-feishu-secret" });
    value.rotateChannel(channel);
    await expect(value.service.smokeTestChannel({ connectionId: channel.connectionId, conversationId: null, userId: "fake-user", ...expectations(channel) })).rejects.toBeInstanceOf(AdminRevisionConflictError);
    expect(value.smokeCalls).toEqual([]);
    await value.service.smokeTestChannel({ connectionId: channel.connectionId, conversationId: null, userId: "fake-user", ...expectations(value.service.channel(channel.connectionId)) });
    expect(value.smokeCalls).toHaveLength(1);
  });

  test("robot delivery keeps the authorized URL after rotation while awaiting transport, with no automatic replay", async () => {
    const value = fixture();
    const barrier = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const calls: string[] = [];
    const pending = value.robots.test(value.robot.robotId, { ...expectations(value.robot), transport: async (url) => {
      started.resolve();
      await barrier.promise;
      calls.push(url);
      throw new Error("fake timeout; outcome unknown");
    } });
    await started.promise;
    try { value.robots.rotate(value.robot.robotId, value.robot.revision, { accessToken: ROTATED_TOKEN, keyword: "VoxLoom" }); }
    finally { barrier.resolve(); }
    expect((await pending).outcome).toBe("outcome_unknown");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(TOKEN);
    expect(calls[0]).not.toContain(ROTATED_TOKEN);
    expect(value.registry.notifyRobots().sendsInWindow(value.robot.robotId, Date.now())).toBe(1);
  });

  test("channel delivery uses the captured connection and secret across asynchronous token acquisition without holding a registry transaction", async () => {
    const value = fixture();
    const barrier = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    const tokenInputs: unknown[] = [], sends: unknown[] = [];
    const service = new AdminService({ registry: value.registry, credentials: value.credentials, workspaces: value.workspaces,
      dingTalkSmoke: input => runDingTalkSmoke({ ...input,
        accessTokenFetch: async credentials => { tokenInputs.push(credentials); started.resolve(); return await barrier.promise; },
        openApi: { createStream: async (input: Parameters<DingTalkOpenApiPort["createStream"]>[0]) => { sends.push(input); }, updateStream: async () => {} } as unknown as DingTalkOpenApiPort,
      }),
    });
    const pending = service.smokeTestChannel({ connectionId: value.channel.connectionId, conversationId: null, userId: "fake-user", ...expectations(value.channel) });
    await started.promise;
    const otherRegistry = Registry.open(value.paths.registryDb);
    try {
      const other = new AdminService({ registry: otherRegistry, credentials: value.credentials, workspaces: value.workspaces });
      other.configureChannel({ connectionId: value.channel.connectionId, expectedRevision: value.channel.revision, clientId: "later-client", robotCode: "later-robot", clientSecret: "later-secret", streamingCardTemplateId: "later-template", streamingCardContentKey: "later-content", reactionEmoji: null });
    } finally { otherRegistry.close(); barrier.resolve("fake-token"); }
    expect((await pending).ok).toBe(true);
    expect(tokenInputs).toEqual([{ clientId: "fake-client", clientSecret: "fake-secret-one" }]);
    expect(sends).toEqual([expect.objectContaining({ robotCode: "fake-robot-code", senderId: "fake-user", contentKey: "content" })]);
    expect(sends[0]).not.toMatchObject({ templateId: "later-template" });
  });
});

for (const stage of ["token", "send", "custom"] as const) {
  test(`Feishu ${stage} failure after rotation redacts captured and current credentials from HTTP`, async () => {
    const oldSecret = "fakeFeishuCaptured0123456789";
    const newSecret = "fakeFeishuReplacement0123456789";
    const unrelatedSecret = "fakeCurrentCredential0123456789";
    const transientToken = "fakeEphemeralFeishu0123456789";
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const detail = `permission denied 99991672; values ${oldSecret} ${newSecret} ${unrelatedSecret}${stage === "send" ? ` ${transientToken}` : ""}`;
    const transport: FeishuFetch = async (url, init) => {
      calls.push({ url, init });
      if (url.includes("/auth/") && stage === "send") {
        return Response.json({ code: 0, tenant_access_token: transientToken, expire: 7200 });
      }
      started.resolve();
      await release.promise;
      return Response.json({ code: 99991672, msg: detail }, { status: 403 });
    };
    const value = await httpFixture(async input => {
      if (stage === "custom") {
        expect(input.clientSecret).toBe(oldSecret);
        started.resolve();
        await release.promise;
        const error = new Error(detail, { cause: new Error("raw cause must not escape") });
        error.stack = "raw stack must not escape";
        throw error;
      }
      return runFeishuSmoke({ ...input, openApi: new FeishuOpenApi(transport),
        tokenFetch: credentials => fetchFeishuTenantToken({ ...credentials, transport }),
      });
    });
    const channel = value.service.createChannel({ provider: "feishu", displayName: "Paused Feishu", clientId: "captured-app", clientSecret: oldSecret });
    const pending = value.request(`/channels/${channel.connectionId}/smoke`, "POST", { ...expectations(channel), userId: "fake-user" });
    await started.promise;
    try {
      value.service.configureChannel({ connectionId: channel.connectionId, expectedRevision: channel.revision,
        clientId: "replacement-app", clientSecret: newSecret, streamingCardTemplateId: null, streamingCardContentKey: "content", reactionEmoji: null,
      });
      value.credentials.putDingTalkSecret("unrelated-current", unrelatedSecret);
    } finally { release.resolve(); }
    const response = await pending;
    expect(response.status).toBe(400);
    const body = await response.text();
    for (const secret of [oldSecret, newSecret, unrelatedSecret, transientToken]) expect(body).not.toContain(secret);
    expect(body).toContain("permission denied");
    expect(body).toContain("99991672");
    expect(body).not.toContain("raw stack");
    expect(body).not.toContain("raw cause");
    if (stage !== "custom") {
      expect(body).toContain("403");
      expect(calls).toHaveLength(stage === "send" ? 2 : 1);
      expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ app_id: "captured-app", app_secret: oldSecret });
      if (stage === "send") expect(new Headers(calls[1]!.init.headers).get("authorization")).toBe(`Bearer ${transientToken}`);
    }
  });
}

const healthOutcomes = [
  { kind: "delivered", body: '{"errcode":0}', health: "ready" },
  { kind: "throttled", body: '{"errcode":410100,"errmsg":"rate limit"}', health: "unknown" },
  { kind: "robot_rejected", body: '{"errcode":300001,"errmsg":"invalid credential"}', health: "suspended" },
] as const;

for (const outcome of healthOutcomes) {
  test(`late robot ${outcome.kind} cannot change rotated health or time; fresh URL remains usable`, async () => {
    const value = fixture();
    let now = Date.now();
    const robots = new RobotAdmin(value.registry, value.credentials, () => now);
    const robot = robots.update(value.robot.robotId, value.robot.revision, { ratePerMinute: 2 });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const urls: string[] = [];
    const pending = robots.test(robot.robotId, { ...expectations(robot), transport: async url => {
      urls.push(url);
      started.resolve();
      await release.promise;
      return { status: 200, text: async () => outcome.body };
    } });
    await started.promise;
    now += 1000;
    let rotated;
    try { rotated = robots.rotate(robot.robotId, robot.revision, { accessToken: ROTATED_TOKEN, keyword: "VoxLoom" }); }
    finally { release.resolve(); }
    const before = value.registry.notifyRobots().getRobot(robot.robotId);
    const result = await pending;
    expect(result.outcome).toBe(outcome.kind);
    expect(value.registry.notifyRobots().getRobot(robot.robotId)).toEqual(before);
    expect(result.robot).toMatchObject({ health: "unknown", blockedUntil: 0, lastError: "", updatedAt: rotated.updatedAt, sendsLastMinute: 1 });
    const fresh = await robots.test(robot.robotId, { ...expectations(rotated), transport: async url => {
      urls.push(url);
      return { status: 200, text: async () => '{"errcode":0}' };
    } });
    expect(fresh.outcome).toBe("delivered");
    expect(urls).toEqual([
      `https://oapi.dingtalk.com/robot/send?access_token=${TOKEN}`,
      `https://oapi.dingtalk.com/robot/send?access_token=${ROTATED_TOKEN}`,
    ]);
    expect(fresh.robot.sendsLastMinute).toBe(2);
    expect((await robots.test(robot.robotId, { transport: value.transport })).outcome).toBe("rate_limited");
    expect(value.robotCalls).toEqual([]);
  });

  test(`same-generation robot ${outcome.kind} never regresses a newer metadata timestamp`, async () => {
    const value = fixture();
    let now = Date.now();
    const robots = new RobotAdmin(value.registry, value.credentials, () => now);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pending = robots.test(value.robot.robotId, { ...expectations(value.robot), transport: async () => {
      started.resolve();
      await release.promise;
      return { status: 200, text: async () => outcome.body };
    } });
    await started.promise;
    now += 1000;
    let edited;
    try { edited = robots.update(value.robot.robotId, value.robot.revision, { displayName: "Edited during send" }); }
    finally { release.resolve(); }
    const result = await pending;
    expect(result.outcome).toBe(outcome.kind);
    expect(result.robot).toMatchObject({ health: outcome.health, updatedAt: edited.updatedAt, revision: edited.revision });
    if (outcome.kind === "throttled") expect(result.robot.blockedUntil).toBeGreaterThan(now);
  });
}
