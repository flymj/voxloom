import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ACCOUNT_SCHEMA, AccountStore, type AccountSession } from "../src/accounts/store.ts";
import { AccountHttp } from "../src/accounts/http.ts";
import { PersonalControlError } from "../src/accounts/personal-tools/control-validation.ts";
import { PersonalHttp } from "../src/accounts/personal-tools/http.ts";
import { taskAttention, TeamRevisionConflict, type PersonalAuthSessionView, type PersonalHttpService, type PersonalTaskView } from "../src/accounts/personal-tools/http-contract.ts";
import type { PersonalAccountView, PersonalApprovalView } from "../src/accounts/personal-tools/model.ts";

const origin = "https://console.example";
const root = "/api/auth/v1/";
const accounts = root + "personal-accounts";
const sessions = root + "personal-auth-sessions";
const tasks = root + "personal-tasks";
const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
const taskId = "bbbbbbbb-1111-2222-3333-444444444444";
const approvalId = "cccccccc-1111-2222-3333-444444444444";
const otherId = "dddddddd-1111-2222-3333-444444444444";
const a1Url = "https://login.alibaba-inc.com/oauth2/auth.htm?client_id=public&state=owner-only";
const dwsUrl = "https://login.dingtalk.com/oauth2/device/verify.htm";
const databases: Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const attentionView = (agentId: string, scheduleId?: string) => {
  const policy = { quietHours: null, repeatSuppression: { enabled: true, windowHours: 24 }, mergeWindow: { enabled: true, windowMinutes: 10 } };
  const layer = { revision: 0, settings: null };
  return { scope: scheduleId === undefined ? "agent" : "schedule", ref: `owner/${agentId}`, agentId, ...(scheduleId === undefined ? {} : { scheduleId }), revision: 0, policy,
    sources: { quietHours: "default", repeatSuppression: "default", mergeWindow: "default" }, layers: { agent: layer, ...(scheduleId === undefined ? {} : { schedule: layer }) }, defaults: policy };
};
type Call = { method: keyof PersonalHttpService; args: unknown[] };
async function fixture() {
  const db = new Database(":memory:"); databases.push(db);
  db.exec("PRAGMA foreign_keys=ON"); db.exec(ACCOUNT_SCHEMA);
  const store = new AccountStore(db);
  const alice = await store.register({ username: "alice", password: "Alice-password-123" });
  const bob = await store.register({ username: "bobby", password: "Bobby-password-123" });
  const accountHttp = new AccountHttp(store, origin);
  const account: PersonalAccountView = {
    provider: "a1", generation: 1, state: "connected", checkedAt: 100,
    identity: { subjectId: "subject", displayName: "Alice", organizationId: "org" },
    capabilities: [{ id: "a1", ready: true, reason: null }, { id: "acode", ready: false, reason: "unavailable" }],
  };
  const authSession: PersonalAuthSessionView = {
    sessionId, provider: "a1", status: "awaiting_user", expiresAt: 500,
    step: { kind: "a1_callback", authorizationUrl: a1Url }, errorCode: null,
  };
  const approval: PersonalApprovalView = {
    approvalId, requestId: taskId, operationId: otherId, actionId: "dws.todo.self.create", digest: "a".repeat(64),
    provider: "dws", bindingGeneration: 1, approvalClass: "caller_exact", targetSummary: "My tasks",
    effectSummary: "Create a task", operationRevision: 1, revision: 2, state: "pending", createdAt: 100, expiresAt: 500,
  };
  const task: PersonalTaskView = {
    request: {
      requestId: taskId, userId: alice.user.userId,
      source: { provider: "web", connectionScope: "console", conversationId: "private", messageId: "message" },
      agent: { ownerAccountId: bob.user.userId, agentId: "assistant", revision: 0 },
      policy: { revision: 0, catalogRevision: 1, actionIds: ["dws.todo.self.create"] },
      inputDigest: "b".repeat(64), accountPins: [{ provider: "dws", generation: 1, identity: account.identity }],
      audience: "private", createdAt: 100, revision: 1, revokedAt: null,
    },
    status: "waiting_for_approval", approvals: [approval], input: "Owner-private input", question: null,
    result: null, attention: "confirm", title: "Owner-private input",
  };
  const calls: Call[] = [];
  const recorder: { reply?: (call: Call) => unknown | Promise<unknown> } = {};
  async function record<T>(method: keyof PersonalHttpService, args: unknown[], value: T): Promise<T> {
    const call = { method, args }; calls.push(call);
    return recorder.reply ? await recorder.reply(call) as T : value;
  }
  const service: PersonalHttpService = {
    accounts: async (...args) => record("accounts", args, [account]),
    authorize: async (...args) => record("authorize", args, args[1] === "a1" ? authSession : {
      ...authSession, provider: "dws", step: { kind: "dws_device", verificationUrl: dwsUrl, verificationCompleteUrl: dwsUrl + "?user_code=TEST", userCode: "TEST" },
    }),
    check: async (...args) => record("check", args, { ...account, provider: args[1], capabilities: args[1] === "a1" ? account.capabilities : [{ id: "dws", ready: true, reason: null }] }),
    revoke: async (...args) => record("revoke", args, { ...account, provider: args[1], state: "revoking", capabilities: args[1] === "a1" ? account.capabilities : [{ id: "dws", ready: false, reason: "revoking" }] }),
    authSession: async (...args) => record("authSession", args, authSession),
    callback: async (...args) => record("callback", args, authSession),
    cancelAuth: async (...args) => record("cancelAuth", args, undefined),
    createTask: async (...args) => record("createTask", args, task),
    tasks: async (...args) => record("tasks", args, [task]),
    taskSummary: async (...args) => record("taskSummary", args, { all: 1, attention: 1, running: 0, done: 0 }),
    task: async (...args) => record("task", args, task),
    resumeTask: async (...args) => record("resumeTask", args, task),
    replyTask: async (...args) => record("replyTask", args, { ...task, status: "waiting_for_input", approvals: [], question: "Which project?", attention: "reply" }),
    decideApproval: async (...args) => record("decideApproval", args, task),
    cancelTask: async (...args) => record("cancelTask", args, undefined),
    trace: async (...args) => record("trace", args, { taskId, steps: [], nextAfter: 0, hasMore: false, total: 0 }),
    collaboration: async (...args) => record("collaboration" as keyof PersonalHttpService, args, { calls: [], messages: [], artifacts: [], evidence: [] }),
    artifactDownload: async (...args) => record("artifactDownload" as keyof PersonalHttpService, args, { name: "报告 v1.md", mediaType: "text/markdown", bytes: new TextEncoder().encode("# body") }),
    teamLimits: () => { calls.push({ method: "teamLimits", args: [] }); return { maxChildrenPerTask: 6, maxDepth: 2, maxMembers: 12, ceilings: { maxChildrenPerTask: 12, maxDepth: 4 } }; },
    listMcpServers: (userId) => { calls.push({ method: "listMcpServers" as keyof PersonalHttpService, args: [userId] });
      return [{ serverId: "gitlab", label: "GitLab", readOnly: true }]; },
    testMcpServer: async (...args) => record("testMcpServer" as keyof PersonalHttpService, args, {
      serverId: "gitlab", label: "GitLab", readOnly: true,
      tools: [{ name: "read_file", level: "read", levelSource: "annotation", description: "Read a file" }],
    }),
    addMcpServer: (userId, input) => { calls.push({ method: "addMcpServer" as keyof PersonalHttpService, args: [userId, input] }); },
    removeMcpServer: (userId, serverId) => { calls.push({ method: "removeMcpServer" as keyof PersonalHttpService, args: [userId, serverId] }); },
    listLoops: (userId) => { calls.push({ method: "listLoops" as keyof PersonalHttpService, args: [userId] });
      return [{ loopId: otherId, goal: "Watch", status: "waiting", revision: 1, nextWakeAt: null, summary: "", updatedAt: 100, resources: [] }]; },
    controlLoop: async (...args) => record("controlLoop" as keyof PersonalHttpService, args, {
      loopId: otherId, goal: "Watch", status: args[3] === "pause" ? "paused" : args[3] === "resume" ? "waiting" : "stopped",
      revision: Number(args[2]) + 1, nextWakeAt: null, summary: "", updatedAt: 200, resources: [],
    }),
    attentionPolicy: async (...args) => {
      if (args[1].agentId === "missing") throw new PersonalControlError("NOT_FOUND", "SECRET-DETAIL");
      return record("attentionPolicy" as keyof PersonalHttpService, args, attentionView(args[1].agentId ?? "agent", args[1].scheduleId));
    },
    setAttentionPolicy: async (...args) => {
      if (args[2].expectedRevision === 9) throw new PersonalControlError("CONFLICT", "SECRET-DETAIL");
      return record("setAttentionPolicy" as keyof PersonalHttpService, args, { ...attentionView(args[1].agentId ?? "agent", args[1].scheduleId), changeId: "change-1" });
    },
    checkTeam: async (...args) => {
      if (args[1] === otherId) throw new PersonalControlError("NOT_FOUND", "SECRET-DETAIL");
      return record("checkTeam", args, { revision: 2, status: "ready" as const, blocking: [],
        warnings: [{ code: "capability_missing", target: { kind: "member" as const, ref: { ownerAccountId: bob.user.userId, agentId: "assistant" } }, message: "尚未填写能力说明" }] });
    },
    previewTeam: async (...args) => {
      if (args[2] !== 2) throw new TeamRevisionConflict(2);
      const ref = { ownerAccountId: bob.user.userId, agentId: "assistant" };
      return record("previewTeam", args, { revision: 2, coordinator: { ref, text: "## 团队工作流\n第二行" }, members: [{ ref, role: "分析员", text: "你在团队中" }] });
    },
    channelPublishState: async (...args) => record("channelPublishState", args, publishState),
    publishChannelResult: async (...args) => record("publishChannelResult", args, publishState),
  };
  const publishState = { available: true, conversationKind: "group" as const, tainted: true, digest: "a".repeat(64), targets: [{ target: "conversation" as const, state: "available" as const }] };
  const http = new PersonalHttp({ origin, auth: accountHttp, service });
  return { store, alice, bob, accountHttp, account, authSession, approval, task, service, calls, recorder, http };
}
function request(session: AccountSession | null, path = accounts, method = "GET", body?: unknown): Request {
  return new Request(origin + path, {
    method, headers: { origin, "content-type": "application/json",
      ...(session ? { cookie: `voxloom_session=${session.sessionToken}`, "x-voxloom-account-id": session.user.userId } : {}),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
function rawRequest(session: AccountSession | null, path: string, body: NonNullable<NonNullable<ConstructorParameters<typeof Request>[1]>["body"]>, method = "POST"): Request {
  const seed = request(session, path, method);
  return new Request(seed.url, { method, headers: seed.headers, body });
}
async function response(http: PersonalHttp, req: Request): Promise<Response> {
  const result = await http.handle(req);
  expect(result).not.toBeNull();
  expect(result!.headers.get("cache-control")).toBe("no-store");
  expect(result!.headers.get("x-content-type-options")).toBe("nosniff");
  expect(result!.headers.get("referrer-policy")).toBe("no-referrer");
  return result!;
}
function input(ownerAccountId: string) {
  return { agent: { ownerAccountId, agentId: "assistant", revision: 0 }, input: "Do the private task", idempotencyKey: "browser-1" };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
const writes: [string, string, unknown?][] = [
  [accounts + "/a1/authorize", "POST", {}], [accounts + "/dws/check", "POST", {}], [accounts + "/a1", "DELETE"],
  [sessions + `/${sessionId}/callback`, "POST", { callbackUrl: "http://127.0.0.1:1234/callback?state=x&code=y" }],
  [sessions + `/${sessionId}`, "DELETE"], [tasks, "POST", input(otherId)],
  [tasks + `/${taskId}/resume`, "POST", { expectedRevision: 1 }],
  [tasks + `/${taskId}/reply`, "POST", { expectedRevision: 1, message: "Orion" }],
  [tasks + `/${taskId}/approvals/${approvalId}`, "POST", { expectedRevision: 2, decision: "approve" }],
  [tasks + `/${taskId}/cancel`, "POST", {}],
];

test("routes every typed internal operation exactly once, using only cookie identity", async () => {
  const f = await fixture();
  const body = input(f.bob.user.userId);
  const cases: [string, string, unknown, keyof PersonalHttpService, unknown[], number][] = [
    [accounts, "GET", undefined, "accounts", [], 200],
    [accounts + "/a1/authorize", "POST", {}, "authorize", ["a1"], 201],
    [accounts + "/dws/authorize", "POST", {}, "authorize", ["dws"], 201],
    [accounts + "/a1/check", "POST", {}, "check", ["a1"], 200],
    [accounts + "/dws/check", "POST", {}, "check", ["dws"], 200],
    [accounts + "/a1", "DELETE", undefined, "revoke", ["a1"], 200],
    [accounts + "/dws", "DELETE", undefined, "revoke", ["dws"], 200],
    [sessions + `/${sessionId}`, "GET", undefined, "authSession", [sessionId], 200],
    [sessions + `/${sessionId}/callback`, "POST", { callbackUrl: "callback text" }, "callback", [sessionId, "callback text"], 200],
    [sessions + `/${sessionId}`, "DELETE", undefined, "cancelAuth", [sessionId], 204],
    [tasks, "POST", body, "createTask", [body], 201],
    [tasks, "GET", undefined, "tasks", [20], 200],
    [tasks + "?limit=1", "GET", undefined, "tasks", [1], 200],
    [tasks + "?limit=100", "GET", undefined, "tasks", [100], 200],
    [tasks + "?filter=attention", "GET", undefined, "tasks", [20, "attention"], 200],
    [tasks + "?filter=all&limit=5", "GET", undefined, "tasks", [5, "all"], 200],
    [tasks + "?limit=5&filter=done", "GET", undefined, "tasks", [5, "done"], 200],
    [tasks + "?teamId=0d6f1c6e-1111-4222-8333-444444444444", "GET", undefined, "tasks", [20, undefined, "0d6f1c6e-1111-4222-8333-444444444444"], 200],
    [tasks + "?filter=done&teamId=team_1&limit=7", "GET", undefined, "tasks", [7, "done", "team_1"], 200],
    [tasks + "/summary", "GET", undefined, "taskSummary", [], 200],
    [tasks + `/${taskId}`, "GET", undefined, "task", [taskId], 200],
    [tasks + `/${taskId}/resume`, "POST", { expectedRevision: 3 }, "resumeTask", [taskId, 3], 200],
    [tasks + `/${taskId}/reply`, "POST", { expectedRevision: 3, message: "Orion" }, "replyTask", [taskId, 3, "Orion"], 200],
    [tasks + `/${taskId}/approvals/${approvalId}`, "POST", { expectedRevision: 2, decision: "approve" }, "decideApproval", [taskId, approvalId, 2, "approve"], 200],
    [tasks + `/${taskId}/approvals/${approvalId}`, "POST", { expectedRevision: 2, decision: "reject" }, "decideApproval", [taskId, approvalId, 2, "reject"], 200],
    [tasks + `/${taskId}/approvals/${approvalId}`, "POST", { expectedRevision: 2, decision: "approve_always" }, "decideApproval", [taskId, approvalId, 2, "approve_always"], 200],
    [tasks + `/${taskId}/cancel`, "POST", {}, "cancelTask", [taskId], 204],
  ];
  for (const [path, method, data, operation, args, status] of cases) {
    const before = f.calls.length;
    const result = await response(f.http, request(f.alice, path, method, data));
    expect(result.status).toBe(status);
    expect(f.calls.slice(before)).toEqual([{ method: operation, args: [f.alice.user.userId, ...args] }]);
    if (status === 204) expect(await result.text()).toBe("");
  }
});

test("only the exact endpoint families are owned; unknown routes and methods are 404", async () => {
  const f = await fixture();
  for (const path of ["/", root + "me", root + "tokens", root + "personal", accounts + "-extra", tasks + "XYZ", "/api/auth/v2/personal-tasks"]) {
    expect(await f.http.handle(request(f.alice, path))).toBeNull();
  }
  for (const [path, method] of [
    [accounts + "/", "GET"], [accounts + "/a1/raw", "POST"], [accounts + "/unknown/authorize", "POST"],
    [sessions, "GET"], [tasks + "/unknown/extra", "GET"], [tasks + `/${taskId}/approvals`, "POST"],
    [accounts, "HEAD"], [accounts, "OPTIONS"], [tasks, "PUT"], [tasks + `/${taskId}`, "DELETE"],
  ]) expect((await response(f.http, request(f.alice, path!, method!))).status).toBe(404);
  expect(f.calls).toEqual([]);
});

test("service injection and a canonical trusted origin are mandatory", async () => {
  const f = await fixture();
  // @ts-expect-error A service is required even when the router is not yet mounted.
  expect(() => new PersonalHttp({ origin, auth: f.accountHttp })).toThrow();
  for (const bad of [origin + "/", origin + "/path", "null", "https://CONSOLE.example", "https://console.example:443", "https://user@console.example"]) {
    expect(() => new PersonalHttp({ origin: bad, auth: f.accountHttp, service: f.service })).toThrow();
  }
});

test("GET requires an active cookie session and rejects a mismatched supplied marker", async () => {
  const f = await fixture();
  for (const path of [accounts, tasks, tasks + `/${taskId}`, sessions + `/${sessionId}`]) {
    expect((await response(f.http, request(null, path))).status).toBe(401);
    const stale = request(f.alice, path); stale.headers.set("x-voxloom-account-id", f.bob.user.userId);
    expect((await response(f.http, stale)).status).toBe(409);
  }
  expect(f.calls).toEqual([]);
  const noMarker = request(f.alice); noMarker.headers.delete("x-voxloom-account-id"); noMarker.headers.delete("origin");
  expect((await response(f.http, noMarker)).status).toBe(200);
  f.calls.length = 0;
  f.store.setUserEnabled(f.alice.user.userId, false);
  expect((await response(f.http, request(f.alice))).status).toBe(401);
  expect(f.calls).toEqual([]);
});

test("Authorization always rejects operator, chat, worker, malformed and dual credentials without fallback", async () => {
  const f = await fixture();
  const chat = f.store.issueAccessToken(f.alice.user.userId, origin).token;
  for (const authorization of [`Bearer ${chat}`, "Bearer operator", "Bearer worker", "Bearer invalid", "Basic whatever", ""]) {
    for (const session of [null, f.alice]) {
      for (const [path, method, body] of [[accounts, "GET", undefined] as const, ...writes]) {
        const req = request(session, path, method, body); req.headers.set("authorization", authorization);
        expect((await response(f.http, req)).status).toBe(401);
      }
    }
  }
  expect(f.calls).toEqual([]);
});

test("every mutation requires an exact Origin and matching account marker", async () => {
  const f = await fixture();
  for (const [path, method, body] of writes) {
    for (const bad of [null, "null", "https://evil.example", origin + "/", "https://CONSOLE.example", "https://console.example:443"]) {
      const req = request(f.alice, path, method, body);
      if (bad === null) req.headers.delete("origin"); else req.headers.set("origin", bad);
      expect((await response(f.http, req)).status).toBe(403);
    }
    for (const marker of [null, f.bob.user.userId, ""]) {
      const req = request(f.alice, path, method, body);
      if (marker === null) req.headers.delete("x-voxloom-account-id"); else req.headers.set("x-voxloom-account-id", marker);
      expect((await response(f.http, req)).status).toBe(409);
    }
  }
  expect(f.calls).toEqual([]);
});

test("authentication precedes any body read, including DELETE", async () => {
  const f = await fixture();
  for (const [path, method] of writes) {
    let reads = 0;
    const body = new ReadableStream<Uint8Array>({ pull() { reads++; return new Promise<void>(() => {}); } }, { highWaterMark: 0 });
    const req = rawRequest(null, path, body, method);
    const result = await response(f.http, req);
    expect(result.status).toBe(401);
    expect(reads).toBe(0);
    expect(req.bodyUsed).toBe(false);
  }
  expect(f.calls).toEqual([]);
});

test("logout and disable while a body streams prevent every service call", async () => {
  for (const disable of [false, true]) {
    const f = await fixture();
    const gate = deferred();
    const stream = new ReadableStream<Uint8Array>({ async start(controller) { await gate.promise; controller.enqueue(new TextEncoder().encode("{}")); controller.close(); } });
    const pending = f.http.handle(rawRequest(f.alice, accounts + "/a1/authorize", stream));
    if (disable) f.store.setUserEnabled(f.alice.user.userId, false); else f.store.logout(f.alice.sessionToken);
    gate.resolve();
    expect((await pending)!.status).toBe(401);
    expect(f.calls).toEqual([]);
  }
});

test("an account switch during streaming cannot be hidden by changing the marker too", async () => {
  const f = await fixture();
  let current = f.alice;
  const http = new PersonalHttp({ origin, auth: { user: () => current.user }, service: f.service });
  const gate = deferred();
  const stream = new ReadableStream<Uint8Array>({ async start(c) { await gate.promise; c.enqueue(new TextEncoder().encode("{}")); c.close(); } });
  const req = rawRequest(f.alice, tasks + `/${taskId}/cancel`, stream);
  const pending = http.handle(req);
  current = f.bob; req.headers.set("x-voxloom-account-id", f.bob.user.userId);
  gate.resolve();
  expect((await pending)!.status).toBe(409);
  expect(f.calls).toEqual([]);
});

test("logout in the post-body microtask gap prevents dispatch, not merely response disclosure", async () => {
  const f = await fixture(); let lookups = 0;
  const http = new PersonalHttp({ origin, service: f.service, auth: { user(req) {
    const user = f.accountHttp.user(req);
    if (++lookups === 2) queueMicrotask(() => f.store.logout(f.alice.sessionToken));
    return user;
  } } });
  const result = await response(http, request(f.alice, accounts + "/a1/authorize", "POST", {}));
  expect(result.status).toBe(401);
  expect(f.calls).toEqual([]);
});

test("DELETE rechecks the cookie after streaming an empty body", async () => {
  const f = await fixture(); const gate = deferred();
  const stream = new ReadableStream<Uint8Array>({ async start(c) { await gate.promise; c.close(); } });
  const pending = f.http.handle(rawRequest(f.alice, sessions + `/${sessionId}`, stream, "DELETE"));
  f.store.logout(f.alice.sessionToken); gate.resolve();
  expect((await pending)!.status).toBe(401);
  expect(f.calls).toEqual([]);
});

test("service completion after logout withholds results without retrying or rolling back effects", async () => {
  const f = await fixture(); const started = deferred(); const complete = deferred();
  f.recorder.reply = async () => { started.resolve(); await complete.promise; return f.authSession; };
  const pending = f.http.handle(request(f.alice, accounts + "/a1/authorize", "POST", {}));
  await started.promise; f.store.logout(f.alice.sessionToken); complete.resolve();
  const result = (await pending)!;
  expect(result.status).toBe(401);
  expect(await result.text()).not.toContain("owner-only");
  expect(f.calls).toEqual([{ method: "authorize", args: [f.alice.user.userId, "a1"] }]);
});

test("GET and void effects also recheck ownership after the awaited service", async () => {
  for (const [path, method, body] of [[accounts, "GET", undefined], [tasks + `/${taskId}/cancel`, "POST", {}]] as const) {
    const f = await fixture(); let current = f.alice;
    const http = new PersonalHttp({ origin, auth: { user: () => current.user }, service: f.service });
    const req = request(f.alice, path, method, body);
    f.recorder.reply = async () => { current = f.bob; req.headers.set("x-voxloom-account-id", f.bob.user.userId); return method === "GET" ? [f.account] : undefined; };
    expect((await response(http, req)).status).toBe(409);
    expect(f.calls).toHaveLength(1);
  }
});

test("strict browser intake rejects policy, authority, runtime and extra nested fields", async () => {
  const f = await fixture(); const valid = input(f.alice.user.userId);
  const forbidden = ["policy", "caller", "userId", "bindingGeneration", "actionId", "runtime", "confirmed", "source", "runtimeAssignment", "arguments", "claimHandle"];
  for (const key of forbidden) expect((await response(f.http, request(f.alice, tasks, "POST", { ...valid, [key]: "forged" }))).status).toBe(400);
  for (const key of ["policy", "confirmed", "executable", "argv", "env"]) {
    expect((await response(f.http, request(f.alice, tasks, "POST", { ...valid, agent: { ...valid.agent, [key]: true } }))).status).toBe(400);
  }
  expect(f.calls).toEqual([]);
});

test("intake identifiers, revisions and UTF-8 input are bounded and well formed", async () => {
  const f = await fixture(); const valid = input(f.alice.user.userId);
  const invalid = [
    ...["", " \t\r\n", "\ud800", "x\0", "x\u000b", "x\u007f", "界".repeat(21_846), "x".repeat(65_537)].map(value => ({ ...valid, input: value })),
    ...["", "x".repeat(257), "bad\n", "\ud800"].map(value => ({ ...valid, idempotencyKey: value })),
    ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "1"].map(value => ({ ...valid, agent: { ...valid.agent, revision: value } })),
    ...["", "x".repeat(257), "bad\0", "\ud800"].map(value => ({ ...valid, agent: { ...valid.agent, agentId: value } })),
    ...[otherId.toUpperCase(), "not-a-uuid"].map(value => ({ ...valid, agent: { ...valid.agent, ownerAccountId: value } })),
    {}, null, [],
  ];
  for (const body of invalid) expect((await response(f.http, request(f.alice, tasks, "POST", body))).status).toBe(400);
  expect(f.calls).toEqual([]);
  const atLimit = { ...valid, input: "界".repeat(21_845) + "x", idempotencyKey: "k".repeat(256), agent: { ...valid.agent, agentId: "a".repeat(256) } };
  expect((await response(f.http, request(f.alice, tasks, "POST", atLimit))).status).toBe(201);
  const escaped = JSON.stringify({ ...valid, input: "x".repeat(65_536) }).replaceAll("x", "\\u0078");
  expect((await response(f.http, rawRequest(f.alice, tasks, escaped))).status).toBe(201);
});

test("only exact CAS and decision fields are accepted; empty actions require an empty object", async () => {
  const f = await fixture();
  for (const expectedRevision of [0, -1, 0.1, Number.MAX_SAFE_INTEGER + 1, "1", null]) {
    expect((await response(f.http, request(f.alice, tasks + `/${taskId}/resume`, "POST", { expectedRevision }))).status).toBe(400);
    expect((await response(f.http, request(f.alice, tasks + `/${taskId}/approvals/${approvalId}`, "POST", { expectedRevision, decision: "approve" }))).status).toBe(400);
  }
  for (const body of [{ expectedRevision: 1, decision: "yes" }, { expectedRevision: 1, decision: "approve", arguments: {} }, { decision: "approve" }, { expectedRevision: 1 }]) {
    expect((await response(f.http, request(f.alice, tasks + `/${taskId}/approvals/${approvalId}`, "POST", body))).status).toBe(400);
  }
  expect((await response(f.http, request(f.alice, tasks + `/${taskId}/resume`, "POST", { expectedRevision: 1, confirmed: true }))).status).toBe(400);
  for (const path of [accounts + "/a1/authorize", accounts + "/dws/check", tasks + `/${taskId}/cancel`]) {
    for (const body of [null, [], "", { confirmed: true }]) expect((await response(f.http, request(f.alice, path, "POST", body))).status).toBe(400);
  }
  expect(f.calls).toEqual([]);
});

test("DELETE rejects any nonempty body, including whitespace, without invoking service", async () => {
  const f = await fixture();
  for (const path of [accounts + "/a1", sessions + `/${sessionId}`]) {
    for (const body of ["{}", " ", "x".repeat(200_000)]) {
      expect((await response(f.http, rawRequest(f.alice, path, body, "DELETE"))).status).toBe(400);
    }
    const declared = request(f.alice, path, "DELETE"); declared.headers.set("content-length", "1");
    expect((await response(f.http, declared)).status).toBe(400);
  }
  expect(f.calls).toEqual([]);
  expect((await response(f.http, rawRequest(f.alice, sessions + `/${sessionId}`, "", "DELETE"))).status).toBe(204);
});

test("JSON bodies reject wrong content types, malformed encoding, missing data and bounded streams", async () => {
  const f = await fixture(); const path = accounts + "/a1/authorize";
  const wrongType = request(f.alice, path, "POST", {}); wrongType.headers.set("content-type", "text/plain");
  expect((await response(f.http, wrongType)).status).toBe(415);
  expect((await response(f.http, request(f.alice, path, "POST"))).status).toBe(400);
  for (const body of ["{", "{} {}", new Uint8Array([0xff])]) expect((await response(f.http, rawRequest(f.alice, path, body))).status).toBe(400);
  for (const target of [path, tasks, sessions + `/${sessionId}/callback`]) {
    const declared = request(f.alice, target, "POST", {}); declared.headers.set("content-length", "999999999");
    expect((await response(f.http, declared)).status).toBe(413);
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(new Uint8Array(4096)); }, cancel() { cancelled = true; } });
    expect((await response(f.http, rawRequest(f.alice, target, stream))).status).toBe(413);
    expect(cancelled).toBe(true);
  }
  expect(f.calls).toEqual([]);
});

test("callback text is forwarded once without fetching, parsing provider envelopes or reflecting secrets", async () => {
  const f = await fixture();
  const noNetwork = () => { throw new Error("HTTP must never fetch callbacks"); };
  const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(noNetwork, { preconnect: noNetwork }));
  try {
    for (const callbackUrl of ["http://169.254.169.254/latest/meta-data?code=private", "file:///private/credentials", "http://127.0.0.1:1/callback?state=private&code=private", "x".repeat(8192)]) {
      const before = f.calls.length;
      const result = await response(f.http, request(f.alice, sessions + `/${sessionId}/callback`, "POST", { callbackUrl }));
      expect(result.status).toBe(200);
      expect(f.calls.slice(before)).toEqual([{ method: "callback", args: [f.alice.user.userId, sessionId, callbackUrl] }]);
      expect(await result.text()).not.toContain(callbackUrl);
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); }
});

test("callback bodies reject extras, nonstrings, NUL and excess length", async () => {
  const f = await fixture();
  for (const body of [{}, { callbackUrl: 1 }, { callbackUrl: "x\0y" }, { callbackUrl: "x".repeat(8193) }, { callbackUrl: "x", state: "forged" }, { callbackUrl: "x", code: "forged" }]) {
    expect((await response(f.http, request(f.alice, sessions + `/${sessionId}/callback`, "POST", body))).status).toBe(400);
  }
  expect(f.calls).toEqual([]);
});

test("queries are rejected except for one canonical task-list limit", async () => {
  const f = await fixture();
  for (const [path, method, body] of [[accounts, "GET", undefined] as const, [sessions + `/${sessionId}`, "GET", undefined] as const, [tasks + `/${taskId}`, "GET", undefined] as const, ...writes]) {
    expect((await response(f.http, request(f.alice, path + "?code=secret", method, body))).status).toBe(400);
  }
  for (const query of ["?filter=", "?filter=bogus", "?filter=ALL", "?filter=done&filter=all", "?filter=all&code=x", "?filter=att%65ntion"]) {
    expect((await response(f.http, request(f.alice, tasks + query))).status).toBe(400);
  }
  for (const path of [tasks + "/summary?limit=1", tasks + "/summary?filter=all", tasks + "/summary?"]) expect((await response(f.http, request(f.alice, path))).status).toBe(400);
  for (const query of ["?", "?limit=0", "?limit=101", "?limit=-1", "?limit=1.1", "?limit=01", "?limit=", "?limit=1&limit=2", "?limit=1&code=secret", "?offset=1", "?%6cimit=1", "?limit=%31"]) {
    const result = await response(f.http, request(f.alice, tasks + query));
    expect(result.status).toBe(400);
    expect(await result.text()).not.toContain("secret");
  }
  expect(f.calls).toEqual([]);
});

test("reply accepts only a strict revision and a bounded text message", async () => {
  const f = await fixture();
  const reply = (body: unknown) => response(f.http, request(f.alice, tasks + `/${taskId}/reply`, "POST", body));
  for (const body of [{ expectedRevision: 1 }, { message: "x" }, { expectedRevision: 0, message: "x" }, { expectedRevision: 1, message: "" }, { expectedRevision: 1, message: "   " },
    { expectedRevision: 1, message: "x".repeat(65_537) }, { expectedRevision: 1, message: "bad\u0000" }, { expectedRevision: 1, message: 1 }, { expectedRevision: 1, message: "x", extra: true }]) {
    expect((await reply(body)).status).toBe(400);
  }
  expect(f.calls).toEqual([]);
  expect((await reply({ expectedRevision: 1, message: "ok" })).status).toBe(200);
  expect((await response(f.http, request(f.alice, tasks + `/${taskId}/reply`, "GET"))).status).toBe(404);
});

test("malformed or nonlowercase IDs yield generic 400 without identifier reflection", async () => {
  const f = await fixture();
  for (const id of ["secret-invalid-id", otherId.toUpperCase(), "%ZZ", "%2f", "%61" + otherId.slice(1)]) {
    for (const [path, method, body] of [
      [sessions + `/${id}`, "GET", undefined], [sessions + `/${id}/callback`, "POST", { callbackUrl: "x" }],
      [tasks + `/${id}`, "GET", undefined], [tasks + `/${id}/resume`, "POST", { expectedRevision: 1 }], [tasks + `/${id}/reply`, "POST", { expectedRevision: 1, message: "x" }],
      [tasks + `/${taskId}/approvals/${id}`, "POST", { expectedRevision: 1, decision: "approve" }],
    ] as const) {
      const result = await response(f.http, request(f.alice, path, method, body));
      expect(result.status).toBe(400);
      expect(await result.text()).not.toContain(id);
    }
  }
  expect(f.calls).toEqual([]);
});

test("service errors use only approved static codes, never exception details or status", async () => {
  const f = await fixture();
  for (const [code, status] of [["NOT_FOUND", 404], ["INVALID_INPUT", 400], ["CONFLICT", 409], ["UNAVAILABLE", 503]] as const) {
    const error = new PersonalControlError(code);
    error.message = "private-token /private/path";
    Object.assign(error, { status: 200, cause: "callback-code" });
    f.recorder.reply = () => { throw error; };
    const result = await response(f.http, request(f.alice, tasks + `/${otherId}`));
    expect(result.status).toBe(status);
    expect(await result.json()).toEqual({ code, message: new PersonalControlError(code).message });
  }
  for (const error of [new Error("private-token /private/path"), { status: 404, code: "NOT_FOUND", message: "raw stdout" }]) {
    f.recorder.reply = () => { throw error; };
    const result = await response(f.http, request(f.alice));
    expect(result.status).toBe(503);
    expect(await result.text()).not.toMatch(/private-token|private\/path|raw stdout/);
  }
  expect(f.calls).toHaveLength(6);
});

test.each(["changing", "constant", "throwing"] as const)("hostile error classification never invokes a %s code accessor", async kind => {
  const f = await fixture(); let reads = 0; let coercions = 0;
  const secretCode = { secret: "SECRET-MUST-NOT-LEAK", [Symbol.toPrimitive]() { coercions++; return "NOT_FOUND"; } };
  const error = new PersonalControlError("NOT_FOUND");
  Object.defineProperty(error, "code", { get() {
    reads++;
    if (kind === "throwing") throw new Error("SECRET-MUST-NOT-LEAK");
    return kind === "changing" && reads > 1 ? secretCode : "NOT_FOUND";
  } });
  f.recorder.reply = () => { throw error; };
  const result = await response(f.http, request(f.alice)).catch(() => null);
  expect(result?.status).toBe(503);
  expect(await result!.json()).toEqual({ code: "unavailable", message: "Personal control operation unavailable." });
  expect(reads).toBe(0);
  expect(coercions).toBe(0);
  expect(f.calls).toHaveLength(1);
});

test.each(["proxy", "revoked", "prototype"] as const)("hostile error classification handles a thrown %s without prototype hooks", async kind => {
  const f = await fixture(); let hooks = 0;
  const proxy = Proxy.revocable(new PersonalControlError("NOT_FOUND"), {
    getPrototypeOf() { hooks++; throw new Error("SECRET-MUST-NOT-LEAK"); },
    getOwnPropertyDescriptor() { hooks++; throw new Error("SECRET-MUST-NOT-LEAK"); },
    get() { hooks++; throw new Error("SECRET-MUST-NOT-LEAK"); },
  });
  const error = kind === "prototype" ? Object.create(proxy.proxy) : proxy.proxy;
  if (kind === "revoked") proxy.revoke();
  f.recorder.reply = () => { throw error; };
  const result = await response(f.http, request(f.alice)).catch(() => null);
  expect(result?.status).toBe(503);
  expect(await result!.json()).toEqual({ code: "unavailable", message: "Personal control operation unavailable." });
  expect(hooks).toBe(0);
  expect(f.calls).toHaveLength(1);
});

test("hostile error classification never coerces invalid own data codes", async () => {
  const f = await fixture(); let hooks = 0;
  const coercible = { secret: "SECRET-MUST-NOT-LEAK", [Symbol.toPrimitive]() { hooks++; return "NOT_FOUND"; } };
  for (const code of [coercible, "__proto__", "constructor", "SECRET-MUST-NOT-LEAK", undefined, null, 404]) {
    const error = new PersonalControlError("NOT_FOUND");
    Object.defineProperty(error, "code", { value: code });
    f.recorder.reply = () => { throw error; };
    const result = await response(f.http, request(f.alice)).catch(() => null);
    expect(result?.status).toBe(503);
    expect(await result!.json()).toEqual({ code: "unavailable", message: "Personal control operation unavailable." });
  }
  expect(hooks).toBe(0);
  expect(f.calls).toHaveLength(7);
});

test.each([false, true])("hostile error classification contains an output getter throwing a proxy (revoked=%s)", async revoked => {
  const f = await fixture(); let getters = 0; let hooks = 0;
  const proxy = Proxy.revocable({}, { getPrototypeOf() { hooks++; throw new Error("SECRET-MUST-NOT-LEAK"); } });
  if (revoked) proxy.revoke();
  const identity = Object.defineProperty({ ...f.account.identity }, "displayName", { get() { getters++; throw proxy.proxy; } });
  f.recorder.reply = () => [{ ...f.account, identity }];
  const result = await response(f.http, request(f.alice)).catch(() => null);
  expect(result?.status).toBe(503);
  expect(await result!.json()).toEqual({ code: "unavailable", message: "Personal control operation unavailable." });
  expect(getters).toBe(1);
  expect(hooks).toBe(0);
  expect(f.calls).toHaveLength(1);
});

test("hostile error classification preserves genuine approved data codes without reading diagnostics", async () => {
  const f = await fixture(); let hooks = 0;
  for (const [code, status] of [["NOT_FOUND", 404], ["INVALID_INPUT", 400], ["CONFLICT", 409], ["UNAVAILABLE", 503]] as const) {
    const error = new PersonalControlError(code);
    const message = error.message;
    for (const key of ["message", "status", "cause", "name", "stack"]) {
      Object.defineProperty(error, key, { get() { hooks++; throw new Error("SECRET-MUST-NOT-LEAK"); } });
    }
    f.recorder.reply = () => { throw error; };
    const result = await response(f.http, request(f.alice)).catch(() => null);
    expect(result?.status).toBe(status);
    expect(await result!.json()).toEqual({ code, message });
  }
  expect(hooks).toBe(0);
  expect(f.calls).toHaveLength(4);
});

test("hostile body errors also avoid error prototype hooks before returning static invalid_request", async () => {
  const f = await fixture(); let hooks = 0;
  const error = new Proxy({}, { getPrototypeOf() { hooks++; throw new Error("SECRET-MUST-NOT-LEAK"); } });
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(error); } });
  const result = await response(f.http, rawRequest(f.alice, accounts + "/a1/authorize", body)).catch(() => null);
  expect(result?.status).toBe(400);
  expect(await result!.json()).toEqual({ code: "invalid_request", message: "One or more fields are invalid." });
  expect(hooks).toBe(0);
  expect(f.calls).toEqual([]);
});

test("foreign identifiers are scoped to the cookie user and normalized by service NOT_FOUND", async () => {
  const f = await fixture();
  f.recorder.reply = () => { throw new PersonalControlError("NOT_FOUND"); };
  for (const [path, method, body] of [[sessions + `/${otherId}`, "GET", undefined], [tasks + `/${otherId}`, "GET", undefined], [tasks + `/${taskId}/approvals/${otherId}`, "POST", { expectedRevision: 1, decision: "approve" }]] as const) {
    const result = await response(f.http, request(f.bob, path, method, body));
    expect(result.status).toBe(404);
    expect(await result.text()).not.toContain(otherId);
    expect(f.calls.at(-1)!.args[0]).toBe(f.bob.user.userId);
  }
  expect(f.calls).toHaveLength(3);
});

test("all nested credential and execution extras from wider service returns fail closed", async () => {
  const f = await fixture();
  const secret = "SECRET-MUST-NOT-LEAK";
  const capabilityExtra = [{ ...f.account,
    capabilities: f.account.capabilities.map((capability, index) => index === 0 ? { ...capability, accessToken: secret } : capability),
  }];
  // Removing only the credential must restore a valid DTO. Otherwise a malformed
  // capability list could mask a missing strict nested-field check.
  const capabilityBaseline = structuredClone(capabilityExtra);
  Reflect.deleteProperty(capabilityBaseline[0]!.capabilities[0]!, "accessToken");
  f.recorder.reply = () => capabilityBaseline;
  const baseline = await response(f.http, request(f.alice));
  expect(baseline.status).toBe(200);
  expect(await baseline.json()).toEqual([f.account]);
  const bad: [string, unknown][] = [
    [accounts, [{ ...f.account, token: secret }]],
    [accounts, [{ ...f.account, identity: { ...f.account.identity, credentialPath: secret } }]],
    [accounts, capabilityExtra],
    [sessions + `/${sessionId}`, { ...f.authSession, state: secret }],
    [sessions + `/${sessionId}`, { ...f.authSession, step: { ...f.authSession.step, pkceVerifier: secret } }],
    [sessions + `/${sessionId}`, { ...f.authSession, redirectUri: secret }],
    [tasks + `/${taskId}`, { ...f.task, result: { stdout: secret } }],
    [tasks + `/${taskId}`, { ...f.task, request: { ...f.task.request, runtimeAssignment: { runtimeRunId: secret } } }],
    [tasks + `/${taskId}`, { ...f.task, request: { ...f.task.request, source: { ...f.task.request.source, caller: secret } } }],
    [tasks + `/${taskId}`, { ...f.task, request: { ...f.task.request, agent: { ...f.task.request.agent, env: secret } } }],
    [tasks + `/${taskId}`, { ...f.task, request: { ...f.task.request, policy: { ...f.task.request.policy, executable: secret } } }],
    [tasks + `/${taskId}`, { ...f.task, request: { ...f.task.request, accountPins: [{ ...f.task.request.accountPins[0], claimHandle: secret }] } }],
    [tasks + `/${taskId}`, { ...f.task, approvals: [{ ...f.approval, arguments: secret }] }],
    [tasks, [{ ...f.task, argv: [secret] }]],
  ];
  for (const [path, value] of bad) {
    f.recorder.reply = () => value;
    const result = await response(f.http, request(f.alice, path));
    expect(result.status).toBe(503);
    expect(await result.text()).not.toContain(secret);
  }
});

test("public response fields are bounded and never disclose another owner's task", async () => {
  const f = await fixture();
  for (const value of [
    [{ ...f.account, identity: { ...f.account.identity, displayName: "x".repeat(257) } }],
    [{ ...f.account, identity: { ...f.account.identity, subjectId: "bad\0" } }],
    [{ ...f.account, checkedAt: Infinity }], Array(3).fill(f.account),
  ]) {
    f.recorder.reply = () => value;
    expect((await response(f.http, request(f.alice))).status).toBe(503);
  }
  for (const value of [
    { ...f.task, status: "invented" }, { ...f.task, question: "Which project?" }, // a question outside waiting_for_input
    { ...f.task, status: "waiting_for_input", question: "x".repeat(6_001) }, { ...f.task, question: undefined }, { ...f.task, input: "x".repeat(65_537) },
    { ...f.task, request: { ...f.task.request, userId: f.bob.user.userId } },
    { ...f.task, approvals: [{ ...f.approval, requestId: otherId }] },
  ]) {
    f.recorder.reply = () => value;
    expect((await response(f.http, request(f.alice, tasks + `/${taskId}`))).status).toBe(503);
  }
  f.recorder.reply = () => [f.task, f.task];
  expect((await response(f.http, request(f.alice, tasks + "?limit=1"))).status).toBe(503);
});

test("a question is served while waiting for input", async () => {
  const f = await fixture();
  const waiting = { ...f.task, status: "waiting_for_input", approvals: [], question: "Which project?", attention: "reply" };
  f.recorder.reply = () => waiting;
  const result = await response(f.http, request(f.alice, tasks + `/${taskId}`));
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual(waiting);
  const sent = await response(f.http, request(f.alice, tasks + `/${taskId}/reply`, "POST", { expectedRevision: 1, message: "Orion" }));
  expect((await sent.json() as { question: string }).question).toBe("Which project?");
});

test("auth prompts retain raw official URLs only, without requiring a private challenge", async () => {
  const f = await fixture();
  for (const authorizationUrl of [a1Url, a1Url.replace(".com/", ".com:443/")]) {
    const dto = { ...f.authSession, step: { kind: "a1_callback", authorizationUrl } };
    f.recorder.reply = () => dto;
    const result = await response(f.http, request(f.alice, sessions + `/${sessionId}`));
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual(dto);
  }
  for (const authorizationUrl of ["javascript:alert(1)", "https://login.alibaba-inc.com.evil.example/oauth2/auth.htm", "https://user@login.alibaba-inc.com/oauth2/auth.htm", "https://login.alibaba-inc.com:444/oauth2/auth.htm", "https://login.alibaba-inc.com/other", "https://login.alibaba-inc.com/a/../oauth2/auth.htm", a1Url + "#fragment", a1Url + "%ZZ", a1Url + "\n", a1Url + "\\", a1Url + "x".repeat(8192)]) {
    f.recorder.reply = () => ({ ...f.authSession, step: { kind: "a1_callback", authorizationUrl } });
    const result = await response(f.http, request(f.alice, sessions + `/${sessionId}`));
    expect(result.status).toBe(503);
  }
  for (const key of ["verificationUrl", "verificationCompleteUrl"]) {
    f.recorder.reply = () => ({ ...f.authSession, provider: "dws", step: { kind: "dws_device", verificationUrl: dwsUrl, verificationCompleteUrl: dwsUrl + "?user_code=TEST", userCode: "TEST", [key]: "https://evil.example/" } });
    expect((await response(f.http, request(f.alice, sessions + `/${sessionId}`))).status).toBe(503);
  }
});

test("task status is service-sourced and owner-private input is explicit; result is absent", async () => {
  const f = await fixture();
  for (const status of ["waiting_for_account", "waiting_for_approval", "queued", "running", "completed", "failed", "cancelled", "unknown", "unavailable"] as const) {
    const dto = { ...f.task, status, attention: taskAttention(status) };
    f.recorder.reply = () => dto;
    const result = await response(f.http, request(f.alice, tasks + `/${taskId}`));
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual(dto);
  }
});

test("task views carry result, attention and title under a strict, status-consistent schema", async () => {
  const f = await fixture();
  const serve = async (value: unknown) => {
    f.recorder.reply = call => call.method === "task" ? value : undefined;
    return response(f.http, request(f.alice, tasks + `/${taskId}`));
  };
  const done = { ...f.task, status: "completed", approvals: [], attention: null, result: { text: "All done.", completedAt: 200 } };
  const ok = await serve(done);
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ result: { text: "All done.", completedAt: 200 }, attention: null, title: "Owner-private input" });
  const cases: Array<[string, unknown]> = [
    ["attention wrong for status", { ...f.task, attention: "reply" }],
    ["attention missing", { ...f.task, attention: undefined }],
    ["attention invented", { ...f.task, attention: "urgent" }],
    ["result on a non-completed task", { ...f.task, result: { text: "x", completedAt: 1 } }],
    ["result extra key", { ...done, result: { text: "x", completedAt: 1, ref: "r" } }],
    ["result empty text", { ...done, result: { text: "", completedAt: 1 } }],
    ["result too long", { ...done, result: { text: "x".repeat(20_001), completedAt: 1 } }],
    ["result control character", { ...done, result: { text: "bad\u0000", completedAt: 1 } }],
    ["result missing", { ...done, result: undefined }],
    ["title empty", { ...f.task, title: "" }],
    ["title too long", { ...f.task, title: "x".repeat(161) }],
    ["title missing", { ...f.task, title: undefined }],
  ];
  for (const [label, value] of cases) expect([label, (await serve(value)).status]).toEqual([label, 503]);
});

test("summary is strict and the agents port is mandatory output-validated", async () => {
  const f = await fixture();
  f.recorder.reply = call => call.method === "taskSummary" ? { all: 1, attention: 1, running: 0, done: 0, extra: 1 } : undefined;
  expect((await response(f.http, request(f.alice, tasks + "/summary"))).status).toBe(503);
  f.recorder.reply = call => call.method === "taskSummary" ? { all: 1, attention: 1, running: 0 } : undefined;
  expect((await response(f.http, request(f.alice, tasks + "/summary"))).status).toBe(503);
  const agent = { ownerAccountId: otherId, agentId: "a", revision: 1, name: "A", access: "public", serviceProfile: null, kind: "local", a2aCardUrl: null, a2aAuth: "none", a2aPublished: false, maxTaskRuntimeSeconds: 300 };
  const make = (items: unknown) => new PersonalHttp({ origin, auth: f.accountHttp, service: f.service, agents: () => items as never });
  expect((await response(make([agent]), request(f.alice, root + "agents"))).status).toBe(200);
  for (const bad of [[{ ...agent, instructions: "x" }], [{ ...agent, modelId: "m" }], [{ ...agent, access: "secret" }], [{ ...agent, revision: -1 }],
    [{ ...agent, serviceProfile: { portrait: "engineering", specialty: "", tagline: "", intro: "", example: "", skills: [] } }], [{ ...agent, name: "" }]]) {
    expect((await response(make(bad), request(f.alice, root + "agents"))).status).toBe(503);
  }
  const unwired = new PersonalHttp({ origin, auth: f.accountHttp, service: f.service });
  expect((await response(unwired, request(f.alice, root + "agents"))).status).toBe(503);
});

test("an oversized agent directory is truncated to 200, own Agents first, in directory order", async () => {
  const f = await fixture();
  const row = (owner: string, index: number) => ({ ownerAccountId: owner, agentId: "a" + index, revision: 1, name: "A" + index, access: "public", serviceProfile: null, kind: "local", a2aCardUrl: null, a2aAuth: "none", a2aPublished: false, maxTaskRuntimeSeconds: 300 });
  const items = [...Array.from({ length: 250 }, (_, index) => row(otherId, index)), row(f.alice.user.userId, 900), row(f.alice.user.userId, 901)];
  const http = new PersonalHttp({ origin, auth: f.accountHttp, service: f.service, agents: () => items as never });
  const answer = await response(http, request(f.alice, root + "agents"));
  expect(answer.status).toBe(200);
  const body = await answer.json() as Array<{ agentId: string }>;
  expect(body.length).toBe(200);
  expect(body.slice(0, 4).map(item => item.agentId)).toEqual(["a900", "a901", "a0", "a1"]);
  expect(body[199]!.agentId).toBe("a197");
});

const dwsAccount = (runtime: unknown): PersonalAccountView => ({
  provider: "dws", generation: 2, state: "connected", checkedAt: 100,
  identity: { subjectId: "u1", displayName: "林舟", organizationId: "corp1" },
  capabilities: [{ id: "dws", ready: true, reason: null }],
  ...(runtime === undefined ? {} : { runtime }),
} as PersonalAccountView);

test("accounts carry the run mode and readiness reason for DWS, and nothing else is accepted in it", async () => {
  const f = await fixture();
  for (const runtime of [
    { runMode: "unsandboxed", ready: true, reason: null },
    { runMode: "sandboxed", ready: false, reason: "dws_sandbox_unavailable" },
  ]) {
    f.recorder.reply = () => [dwsAccount(runtime)];
    const result = await response(f.http, request(f.alice, accounts));
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual([dwsAccount(runtime)]);
  }
  f.recorder.reply = () => [dwsAccount(undefined)];
  expect((await response(f.http, request(f.alice, accounts))).status).toBe(200);
  for (const bad of [
    { runMode: "unsandboxed", ready: true, reason: null, path: "/srv/dws" },
    { runMode: "container", ready: true, reason: null },
    { runMode: "unsandboxed", ready: "yes", reason: null },
    { runMode: "unsandboxed", ready: false, reason: "binary at /opt/dws failed: Permission denied" },
    { runMode: "unsandboxed", ready: false, reason: "x".repeat(65) },
    { runMode: "unsandboxed", ready: false },
  ]) {
    f.recorder.reply = () => [dwsAccount(bad)];
    const result = await response(f.http, request(f.alice, accounts));
    expect(result.status).toBe(503);
    expect(JSON.stringify(await result.json())).not.toContain("/opt/dws");
  }
});

test("authorize and poll return the DWS device step with exactly the owner-facing fields", async () => {
  const f = await fixture();
  const view: PersonalAuthSessionView = {
    sessionId, provider: "dws", status: "awaiting_user", expiresAt: 1_800_000_000_000, errorCode: null,
    step: { kind: "dws_device", userCode: "ABCD-EFGH", verificationUrl: dwsUrl, verificationCompleteUrl: dwsUrl + "?user_code=ABCD-EFGH&caller=dws" },
  };
  f.recorder.reply = () => view;
  const created = await response(f.http, request(f.alice, accounts + "/dws/authorize", "POST", {}));
  expect(created.status).toBe(201);
  expect(await created.json()).toEqual(view);
  const polled = await response(f.http, request(f.alice, sessions + `/${sessionId}`));
  expect(await polled.json()).toEqual(view);
  f.recorder.reply = () => ({ ...view, step: { ...view.step, rawOutput: "Step 1: ..." } });
  expect((await response(f.http, request(f.alice, sessions + `/${sessionId}`))).status).toBe(503);
  f.recorder.reply = () => ({ ...view, step: { ...view.step, verificationCompleteUrl: "https://evil.example/oauth2/device/verify.htm?user_code=ABCD-EFGH" } });
  expect((await response(f.http, request(f.alice, sessions + `/${sessionId}`))).status).toBe(503);
  f.recorder.reply = () => ({ ...view, status: "failed", step: null, errorCode: "dws_device_code_renewed" });
  expect(await (await response(f.http, request(f.alice, sessions + `/${sessionId}`))).json()).toMatchObject({ status: "failed", errorCode: "dws_device_code_renewed" });
});

test("the trace read is owner-scoped, takes only canonical after/limit, and returns a strict page", async () => {
  const f = await fixture();
  const step = { seq: 3, at: 1_700_000_000_000, origin: "runtime", kind: "run.failed", level: "error", title: "运行失败：provider_stream_failed", detail: { code: "provider_stream_failed", message: "upstream 502" }, runtimeSequence: 35 };
  const page = { taskId, steps: [step], nextAfter: 3, hasMore: false, total: 3 };
  f.recorder.reply = (call) => call.method === "trace" ? page : undefined;
  const path = tasks + `/${taskId}/trace`;
  for (const [query, options] of [["", { after: 0, limit: 200 }], ["?after=2", { after: 2, limit: 200 }], ["?limit=500&after=0", { after: 0, limit: 500 }]] as const) {
    const before = f.calls.length;
    const result = await response(f.http, request(f.alice, path + query));
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(await result.json()).toEqual(page);
    expect(f.calls.slice(before)).toEqual([{ method: "trace", args: [f.alice.user.userId, taskId, options] }]);
  }
  const before = f.calls.length;
  for (const query of ["?", "?limit=0", "?limit=501", "?after=-1", "?after=01", "?after=1&after=2", "?limit=5&code=secret", "?filter=all", "?after=1.5", "?%61fter=1"]) {
    expect((await response(f.http, request(f.alice, path + query))).status).toBe(400);
  }
  expect((await response(f.http, request(f.alice, path, "POST", {}))).status).toBe(404);
  expect((await response(f.http, request(f.alice, tasks + "/NOT-A-UUID/trace"))).status).toBe(400);
  expect((await response(f.http, request(null, path))).status).toBe(401);
  expect(f.calls.length).toBe(before);
  // A page for another task, a host-origin forgery of the shape, or any extra field fails closed.
  for (const wrong of [{ ...page, taskId: otherId }, { ...page, steps: [{ ...step, admissionRef: "x" }] }, { ...page, steps: [{ ...step, kind: "Bad Kind" }] }, { ...page, path: "/root/traces" }]) {
    f.recorder.reply = (call) => call.method === "trace" ? wrong : undefined;
    const result = await response(f.http, request(f.alice, path));
    expect(result.status).toBe(503);
    expect(await result.text()).not.toMatch(/admissionRef|\/root/);
  }
});

test("the collaboration read is owner-scoped, strict, and returns the detail shape", async () => {
  const f = await fixture();
  const callId = "77777777-7777-4777-8777-777777777777", rev = "88888888-8888-4888-8888-888888888888";
  const detail = {
    calls: [{ callId, direction: "child", counterpartRequestId: otherId, targetAgentId: "beta", targetOwnerAccountId: f.bob.user.userId, childKind: "personal", state: "running", depth: 1,
      deadlineAt: 2_000, reason: null, createdAt: 1_000, updatedAt: 1_500, externalRefs: [] }],
    messages: [{ messageId: "99999999-9999-4999-8999-999999999999", callId, direction: "to_child", purpose: "request", seq: 1, createdAt: 1_000,
      parts: [{ kind: "text", text: "hi" }, { kind: "data", data: { a: 1 } }, { kind: "artifact_ref", revision_id: rev, name: "n", artifact_kind: "json" }] }],
    artifacts: [{ artifactId: rev, revisionId: rev, kind: "text", name: "n", description: "", mediaType: "text/plain", sizeBytes: 2, sha256: "c".repeat(64), origin: "self", state: "available",
      createdAt: 1_000, supersedesRevisionId: null, derivedFromRevisionId: null, source: null }],
    evidence: [{ revisionId: rev, available: true, name: "n" }, { revisionId: otherId, available: false }],
  };
  f.recorder.reply = (call) => (call.method as string) === "collaboration" ? detail : undefined;
  const path = tasks + `/${taskId}/collaboration`;
  const ok = await response(f.http, request(f.alice, path));
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual(detail);
  expect(f.calls.at(-1)).toEqual({ method: "collaboration", args: [f.alice.user.userId, taskId] });
  const before = f.calls.length;
  expect((await response(f.http, request(f.alice, path + "?x=1"))).status).toBe(400);
  expect((await response(f.http, request(f.alice, path, "POST", {}))).status).toBe(404);
  expect((await response(f.http, request(f.alice, tasks + "/NOT-A-UUID/collaboration"))).status).toBe(400);
  expect((await response(f.http, request(null, path))).status).toBe(401);
  expect(f.calls.length).toBe(before);
  // Unknown part kinds and extra fields fail closed.
  for (const wrong of [{ ...detail, messages: [{ ...detail.messages[0], parts: [{ kind: "html", html: "<b>" }] }] }, { ...detail, calls: [{ ...detail.calls[0], remoteCardUrl: "https://x" }] }, { ...detail, path: "/root" }]) {
    f.recorder.reply = (call) => (call.method as string) === "collaboration" ? wrong : undefined;
    const bad = await response(f.http, request(f.alice, path));
    expect(bad.status).toBe(503);
    expect(await bad.text()).not.toMatch(/html|remoteCardUrl|\/root/);
  }
  // A task of someone else is the service's NOT_FOUND, exactly like the other task routes.
  f.recorder.reply = (call) => { if ((call.method as string) === "collaboration") throw new PersonalControlError("NOT_FOUND"); return undefined; };
  expect((await response(f.http, request(f.alice, path))).status).toBe(404);
});

test("the artifact download is an attachment with safe headers; an unreadable revision is the service's NOT_FOUND", async () => {
  const f = await fixture();
  const rev = "88888888-8888-4888-8888-888888888888";
  const path = tasks + `/${taskId}/artifacts/${rev}`;
  const ok = await response(f.http, request(f.alice, path));
  expect(ok.status).toBe(200);
  expect(await ok.text()).toBe("# body");
  expect(ok.headers.get("content-type")).toBe("text/markdown");
  expect(ok.headers.get("content-disposition")).toBe(`attachment; filename="_v1.md"; filename*=UTF-8''%E6%8A%A5%E5%91%8A%20v1.md`);
  expect(f.calls.at(-1)).toEqual({ method: "artifactDownload", args: [f.alice.user.userId, taskId, rev] });
  // A hostile stored media type or name never reaches a header unfiltered.
  f.recorder.reply = (call) => (call.method as string) === "artifactDownload" ? { name: 'a"\r\nx: y/../../b', mediaType: "text/html; charset=utf-8\r\nSet-Cookie: a=b", bytes: new Uint8Array([1]) } : undefined;
  const hostile = await response(f.http, request(f.alice, path));
  expect(hostile.headers.get("content-type")).toBe("application/octet-stream");
  expect(hostile.headers.get("content-disposition")).toMatch(/^attachment; filename="[A-Za-z0-9._-]+"; filename\*=UTF-8''[A-Za-z0-9%._-]+$/);
  expect(hostile.headers.get("set-cookie")).toBeNull();
  const before = f.calls.length;
  expect((await response(f.http, request(f.alice, path, "POST", {}))).status).toBe(404);
  expect((await response(f.http, request(f.alice, tasks + `/${taskId}/artifacts/NOT-A-UUID`))).status).toBe(400);
  expect((await response(f.http, request(f.alice, path + "?x=1"))).status).toBe(400);
  expect((await response(f.http, request(null, path))).status).toBe(401);
  expect(f.calls.length).toBe(before);
  f.recorder.reply = (call) => { if ((call.method as string) === "artifactDownload") throw new PersonalControlError("NOT_FOUND"); return undefined; };
  const missing = await response(f.http, request(f.alice, path));
  expect(missing.status).toBe(404);
  expect(missing.headers.get("content-disposition")).toBeNull();
});

test("the publish routes are owner-scoped, strict about the body, and return a strict state", async () => {
  const f = await fixture();
  const path = tasks + `/${taskId}/publish`;
  const state = { available: true, conversationKind: "group", tainted: true, digest: "a".repeat(64), targets: [{ target: "conversation", state: "available" }] };
  f.recorder.reply = (call) => call.method === "channelPublishState" || call.method === "publishChannelResult" ? state : undefined;
  let before = f.calls.length;
  const read = await response(f.http, request(f.alice, path));
  expect(read.status).toBe(200);
  expect(await read.json()).toEqual(state);
  const body = { target: "robot", digest: "b".repeat(64) };
  const posted = await response(f.http, request(f.alice, path, "POST", body));
  expect(posted.status).toBe(200);
  expect(f.calls.slice(before)).toEqual([
    { method: "channelPublishState", args: [f.alice.user.userId, taskId] },
    { method: "publishChannelResult", args: [f.alice.user.userId, taskId, body] },
  ]);
  before = f.calls.length;
  for (const bad of [{ ...body, text: "x" }, { ...body, digest: "B".repeat(64) }, { ...body, digest: "b".repeat(63) }, { ...body, target: "group" }, { target: "robot" }, {}]) {
    expect((await response(f.http, request(f.alice, path, "POST", bad))).status).toBe(400);
  }
  expect((await response(f.http, request(f.alice, path + "?x=1"))).status).toBe(400);
  expect((await response(f.http, request(f.alice, tasks + "/NOT-A-UUID/publish"))).status).toBe(400);
  expect((await response(f.http, request(null, path))).status).toBe(401);
  expect((await response(f.http, request(null, path, "POST", body))).status).toBe(401);
  const foreign = request(f.alice, path, "POST", body);
  foreign.headers.set("origin", "https://evil.example");
  expect((await response(f.http, foreign)).status).toBe(403);
  expect(f.calls.length).toBe(before);
  for (const wrong of [{ ...state, text: "leak" }, { ...state, digest: "zz" }, { ...state, targets: [{ target: "conversation", state: "done" }] }]) {
    f.recorder.reply = (call) => call.method === "channelPublishState" ? wrong : undefined;
    expect((await response(f.http, request(f.alice, path))).status).toBe(503);
  }
});

// ---- personal schedules (console visibility) ----
import { mkdtempSync as scheduleTmp, realpathSync as scheduleReal, rmSync as scheduleRm } from "node:fs";
import { tmpdir as scheduleTmpdir } from "node:os";
import { join as scheduleJoin } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { createSchedulesPort } from "../src/accounts/personal-tools/schedule-views.ts";
import { SelfExecutionError } from "../src/accounts/personal-tools/self-protocol.ts";

const schedules = root + "personal-schedules";
async function scheduleFixture(authorizeAction?: Parameters<typeof createSchedulesPort>[2], now = Date.now) {
  const f = await fixture();
  const dir = scheduleReal(scheduleTmp(scheduleJoin(scheduleTmpdir(), "personal-http-schedules-")));
  const control = PersonalControlStore.open(dir, { isUserEnabled: () => true });
  const store = control.schedules();
  const ownerAccountId = f.bob.user.userId;
  const agents = (userId: string) => userId === f.alice.user.userId
    ? [{ ownerAccountId, agentId: "assistant", revision: 1, name: "Helper", access: "off" as const, serviceProfile: null, kind: "local" as const, a2aCardUrl: null, a2aAuth: "none" as const, a2aPublished: false, maxTaskRuntimeSeconds: 300 }] : [];
  const http = new PersonalHttp({ origin, auth: f.accountHttp, service: f.service, agents, schedules: createSchedulesPort(store, now, authorizeAction, (userId, ref) => {
    if (!agents(userId).some(agent => agent.ownerAccountId === ref.ownerAccountId && agent.agentId === ref.agentId && agent.revision === ref.revision)) throw new Error("agent_not_authorized");
  }) });
  const created = store.create({ userId: f.alice.user.userId, ownerAccountId, agentId: "assistant", message: "m".repeat(300), schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    destination: { kind: "task_page" }, createdFromRequestId: "req-1", now: Date.now() });
  const close = () => { control.close(); scheduleRm(dir, { recursive: true, force: true }); };
  return { ...f, http, store, created, close, ownerAccountId };
}
test("mcp servers: list and readiness are authenticated and never expose the endpoint", async () => {
  const f = await fixture();
  const servers = root + "mcp-servers";
  expect((await response(f.http, request(null, servers))).status).toBe(401);
  const listed = await response(f.http, request(f.alice, servers));
  expect(listed.status).toBe(200);
  expect(await listed.json()).toEqual({ servers: [{ serverId: "gitlab", label: "GitLab", readOnly: true }] });
  expect((await response(f.http, request(f.alice, `${servers}/gitlab/test`, "POST", {}))).status).toBe(200);
  const tested = await (await response(f.http, request(f.alice, `${servers}/gitlab/test`, "POST", {}))).json();
  expect(tested).toMatchObject({ serverId: "gitlab", label: "GitLab", readOnly: true,
    tools: [{ name: "read_file", level: "read", levelSource: "annotation", description: "Read a file" }] });
  expect(JSON.stringify(tested)).not.toContain("mcp.example.test");
  expect(f.calls.at(-1)).toEqual({ method: "testMcpServer", args: [f.alice.user.userId, "gitlab"] });
});

test("mcp servers: add and remove are authenticated, strict and scoped to the caller", async () => {
  const f = await fixture();
  const servers = root + "mcp-servers";
  expect((await response(f.http, request(null, servers, "POST", { serverId: "gitlab", label: "GitLab", url: "https://mcp.example.test/mcp" }))).status).toBe(401);
  expect((await response(f.http, request(f.alice, servers, "POST", { serverId: "gitlab", label: "GitLab" }))).status).toBe(400);
  const added = await response(f.http, request(f.alice, servers, "POST", { serverId: "gitlab", label: "GitLab", url: "https://203.0.113.10/mcp" }));
  expect(added.status).toBe(200);
  expect(await added.json()).toEqual({ serverId: "gitlab", label: "GitLab", readOnly: true });
  expect(f.calls.at(-1)).toEqual({ method: "addMcpServer", args: [f.alice.user.userId, { serverId: "gitlab", label: "GitLab", url: "https://203.0.113.10/mcp", auth: "none", readOnly: true, allowPrivate: false, ack: [] }] });
  const removed = await response(f.http, request(f.alice, `${servers}/gitlab`, "DELETE"));
  expect(removed.status).toBe(200);
  expect(await removed.json()).toEqual({ serverId: "gitlab", removed: true });
  expect(f.calls.at(-1)).toEqual({ method: "removeMcpServer", args: [f.alice.user.userId, "gitlab"] });
});

test("loops: list and actions are authenticated, UUID-checked and revision-bound", async () => {
  const f = await fixture();
  const loops = root + "personal-loops";
  expect((await response(f.http, request(null, loops))).status).toBe(401);
  const listed = await response(f.http, request(f.alice, loops));
  expect(listed.status).toBe(200);
  expect(await listed.json()).toMatchObject({ loops: [{ loopId: otherId, status: "waiting", revision: 1 }] });
  expect((await response(f.http, request(f.alice, `${loops}/not-a-uuid/pause`, "POST", { expectedRevision: 1 }))).status).toBe(400);
  expect((await response(f.http, request(f.alice, `${loops}/${otherId}/pause`, "POST", { expectedRevision: 0 }))).status).toBe(400);
  expect((await response(f.http, request(f.alice, `${loops}/${otherId}/pause`, "POST", { expectedRevision: 1, action: "resume" }))).status).toBe(400);
  const paused = await response(f.http, request(f.alice, `${loops}/${otherId}/pause`, "POST", { expectedRevision: 1 }));
  expect(paused.status).toBe(200);
  expect(await paused.json()).toMatchObject({ loopId: otherId, status: "paused", revision: 2 });
  expect(f.calls.at(-1)).toEqual({ method: "controlLoop", args: [f.alice.user.userId, otherId, 1, "pause"] });
});

test("schedules: list returns the caller's schedules with the Agent name resolved through the directory; foreign users see none", async () => {
  const f = await scheduleFixture();
  try {
    const list = await response(f.http, request(f.alice, schedules));
    expect(list.status).toBe(200);
    const body = await list.json() as { schedules: Array<Record<string, any>> };
    expect(body.schedules).toHaveLength(1);
    expect(body.schedules[0]).toMatchObject({ scheduleId: f.created.scheduleId, enabled: true, revision: 1, lastFiredAt: null, destination: { kind: "task_page" },
      agent: { ownerAccountId: f.ownerAccountId, agentId: "assistant", name: "Helper" } });
    expect(body.schedules[0]!.message).toHaveLength(120);
    expect(body.schedules[0]!.summary).toContain("每天 09:00");
    expect(body.schedules[0]!.nextRunAt).toMatch(/^\d{4}-\d\d-\d\dT09:00:00\+08:00$/);
    expect(await (await response(f.http, request(f.bob, schedules))).json()).toEqual({ schedules: [] });
    expect((await response(f.http, request(null, schedules))).status).toBe(401);
  } finally { f.close(); }
});
test("schedules: a foreign or missing id is the same 404 for runs and every action", async () => {
  const f = await scheduleFixture();
  try {
    const missing = "eeeeeeee-1111-2222-3333-444444444444";
    for (const [path, method, body] of [["", "GET"], ["", "PATCH", { expectedRevision: 1, message: "changed" }], ["/runs", "GET"], ["/pause", "POST", { expectedRevision: 1 }], ["/resume", "POST", { expectedRevision: 1 }], ["/delete", "POST", { expectedRevision: 1 }]] as const) {
      const foreign = await response(f.http, request(f.bob, `${schedules}/${f.created.scheduleId}${path}`, method, body));
      const absent = await response(f.http, request(f.bob, `${schedules}/${missing}${path}`, method, body));
      expect([foreign.status, absent.status]).toEqual([404, 404]);
      expect(await foreign.json()).toEqual(await absent.json());
    }
    expect(f.store.get(f.alice.user.userId, f.created.scheduleId)).toMatchObject({ enabled: true, revision: 1 });
  } finally { f.close(); }
});
test("schedules: strict query, ids and bodies", async () => {
  const f = await scheduleFixture();
  try {
    const id = f.created.scheduleId;
    for (const path of [schedules + "?limit=1", schedules + `/${id}?limit=1`, schedules + "/not-a-uuid", schedules + `/${id}/runs?limit=0`, schedules + `/${id}/runs?limit=51`, schedules + `/${id}/runs?foo=1`, schedules + `/${id}/runs?limit=1&limit=2`, schedules + "/not-a-uuid/runs"]) {
      expect((await response(f.http, request(f.alice, path))).status).toBe(400);
    }
    expect((await response(f.http, request(f.alice, schedules + `/${id}/runs?limit=50`))).status).toBe(200);
    for (const body of [{}, { expectedRevision: 0 }, { expectedRevision: 1, extra: true }, { expectedRevision: "1" }]) {
      expect((await response(f.http, request(f.alice, `${schedules}/${id}/pause`, "POST", body))).status).toBe(400);
    }
    expect((await response(f.http, request(f.alice, `${schedules}/${id}/explode`, "POST", { expectedRevision: 1 }))).status).toBe(404);
    expect((await response(f.http, request(f.alice, `${schedules}/${id}`, "DELETE"))).status).toBe(404);
    expect(f.store.get(f.alice.user.userId, id)).toMatchObject({ enabled: true, revision: 1 });
  } finally { f.close(); }
});
test("schedules: pause, resume and delete use the revision; a stale revision is 409 with the current one", async () => {
  const f = await scheduleFixture();
  try {
    const id = f.created.scheduleId, base = `${schedules}/${id}`;
    const paused = await response(f.http, request(f.alice, base + "/pause", "POST", { expectedRevision: 1 }));
    expect(paused.status).toBe(200);
    expect(await paused.json()).toMatchObject({ scheduleId: id, enabled: false, revision: 2, nextRunAt: null });
    const stale = await response(f.http, request(f.alice, base + "/resume", "POST", { expectedRevision: 1 }));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ code: "revision_conflict", message: expect.any(String), currentRevision: 2 });
    expect(await (await response(f.http, request(f.alice, base + "/resume", "POST", { expectedRevision: 2 }))).json()).toMatchObject({ enabled: true, revision: 3 });
    expect((await response(f.http, request(f.alice, base + "/delete", "POST", { expectedRevision: 3 }))).status).toBe(204);
    expect(await (await response(f.http, request(f.alice, schedules))).json()).toEqual({ schedules: [] });
    expect((await response(f.http, request(f.alice, base + "/runs"))).status).toBe(404);
  } finally { f.close(); }
});
test("schedules: runs are listed newest first with ISO times and a pending row", async () => {
  const f = await scheduleFixture();
  try {
    f.store.materializeDue(f.created.nextRunAt! + 10);
    const runs = await (await response(f.http, request(f.alice, `${schedules}/${f.created.scheduleId}/runs?limit=5`))).json() as { runs: Array<Record<string, unknown>> };
    expect(runs.runs).toEqual([{ scheduledFor: expect.stringMatching(/\+08:00$/), outcome: "pending", reason: null, requestId: null, deliveryOutcome: "pending" }]);
  } finally { f.close(); }
});
test("schedules: POST needs the exact Origin and the account marker; nothing changes otherwise", async () => {
  const f = await scheduleFixture();
  try {
    const id = f.created.scheduleId, path = `${schedules}/${id}/pause`;
    const wrongOrigin = new Request(origin + path, { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json", cookie: `voxloom_session=${f.alice.sessionToken}`, "x-voxloom-account-id": f.alice.user.userId }, body: JSON.stringify({ expectedRevision: 1 }) });
    expect((await response(f.http, wrongOrigin)).status).toBe(403);
    const noMarker = new Request(origin + path, { method: "POST", headers: { origin, "content-type": "application/json", cookie: `voxloom_session=${f.alice.sessionToken}` }, body: JSON.stringify({ expectedRevision: 1 }) });
    expect((await response(f.http, noMarker)).status).toBe(409);
    const text = new Request(origin + path, { method: "POST", headers: { origin, "content-type": "text/plain", cookie: `voxloom_session=${f.alice.sessionToken}`, "x-voxloom-account-id": f.alice.user.userId }, body: "{}" });
    expect((await response(f.http, text)).status).toBe(415);
    expect(f.store.get(f.alice.user.userId, id)).toMatchObject({ enabled: true, revision: 1 });
  } finally { f.close(); }
});
test("schedules: without a schedules port the routes answer 503", async () => {
  const f = await fixture();
  expect((await response(f.http, request(f.alice, schedules))).status).toBe(503);
});

test("task list accepts one teamId (at most 128 id characters); the create body takes a strict team reference", async () => {
  const f = await fixture();
  for (const query of ["?teamId=", "?teamId=a&teamId=b", "?teamId=bad%20id", "?teamId=" + "a".repeat(129), "?teamID=x", "?teamId=a/b"]) {
    expect((await response(f.http, request(f.alice, tasks + query))).status).toBe(400);
  }
  expect((await response(f.http, request(f.alice, tasks + "?teamId=" + "a".repeat(128)))).status).toBe(200);
  const body = input(f.bob.user.userId);
  const team = { teamId: "0d6f1c6e-1111-4222-8333-444444444444", revision: 3 };
  const before = f.calls.length;
  expect((await response(f.http, request(f.alice, tasks, "POST", { ...body, team }))).status).toBe(201);
  expect(f.calls.slice(before)).toEqual([{ method: "createTask", args: [f.alice.user.userId, { ...body, team }] }]);
  for (const bad of [{ ...team, extra: 1 }, { teamId: team.teamId }, { ...team, revision: 0 }, { ...team, teamId: "" }, "team"]) {
    expect((await response(f.http, request(f.alice, tasks, "POST", { ...body, team: bad }))).status).toBe(400);
  }
});

test("team admission failures map to fixed 409 codes and the public task request may carry the team summary only", async () => {
  const f = await fixture();
  for (const code of ["team_selection_required", "team_unavailable"] as const) {
    f.recorder.reply = call => { if (call.method === "createTask") throw new PersonalControlError(code, "SECRET-DETAIL /home/x"); return undefined; };
    const result = await response(f.http, request(f.alice, tasks, "POST", input(f.bob.user.userId)));
    expect(result.status).toBe(409);
    const text = await result.text();
    expect(JSON.parse(text).code).toBe(code);
    expect(text).not.toContain("SECRET-DETAIL");
  }
  const team = { ownerAccountId: f.alice.user.userId, teamId: "t-1", revision: 2, name: "PM" };
  f.recorder.reply = call => call.method === "task" ? { ...f.task, request: { ...f.task.request, team } } : undefined;
  const ok = await response(f.http, request(f.alice, tasks + `/${taskId}`));
  expect(ok.status).toBe(200);
  expect((await ok.json() as { request: { team: unknown } }).request.team).toEqual(team);
  // A leaked snapshot field is rejected by the strict response schema, never forwarded.
  f.recorder.reply = call => call.method === "task" ? { ...f.task, request: { ...f.task.request, team: { ...team, members: [] } } } : undefined;
  expect((await response(f.http, request(f.alice, tasks + `/${taskId}`))).status).toBe(503);
});

const teams = root + "teams";
test("team limits, check and preview are cookie-only GETs that forward the caller and parse strictly", async () => {
  const f = await fixture();
  const limits = await response(f.http, request(f.alice, teams + "/limits"));
  expect(limits.status).toBe(200);
  expect(await limits.json()).toEqual({ maxChildrenPerTask: 6, maxDepth: 2, maxMembers: 12, ceilings: { maxChildrenPerTask: 12, maxDepth: 4 } });
  const check = await response(f.http, request(f.alice, teams + `/${taskId}/check`));
  expect(check.status).toBe(200);
  expect(await check.json()).toMatchObject({ revision: 2, status: "ready", blocking: [], warnings: [{ code: "capability_missing", target: { kind: "member" } }] });
  const preview = await response(f.http, request(f.alice, teams + `/${taskId}/preview?revision=2`));
  expect(preview.status).toBe(200);
  expect(await preview.json()).toMatchObject({ revision: 2, coordinator: { text: "## 团队工作流\n第二行" }, members: [{ role: "分析员" }] });
  expect(f.calls.map(call => call.method)).toEqual(["teamLimits", "checkTeam", "previewTeam"]);
  expect(f.calls[1]!.args).toEqual([f.alice.user.userId, taskId]);
  expect(f.calls[2]!.args).toEqual([f.alice.user.userId, taskId, 2]);
  // Session first: nothing reaches the service without a cookie.
  const before = f.calls.length;
  for (const path of ["/limits", `/${taskId}/check`, `/${taskId}/preview?revision=2`]) expect((await response(f.http, request(null, teams + path))).status).toBe(401);
  expect(f.calls.length).toBe(before);
});

test("team routes validate ids and queries: the preview needs exactly one revision, the others take no query, writes are 404", async () => {
  const f = await fixture();
  const cases: Array<[string, number]> = [
    [`/${taskId}/preview`, 400], [`/${taskId}/preview?revision=0`, 400], [`/${taskId}/preview?revision=01`, 400], [`/${taskId}/preview?revision=2&x=1`, 400],
    [`/${taskId}/preview?revision=2&revision=2`, 400], [`/${taskId}/preview?revision=2#a`, 400], ["/limits?x=1", 400], [`/${taskId}/check?x=1`, 400],
    ["/not-a-uuid/check", 400], ["/not-a-uuid/preview?revision=2", 400], [`/${taskId}`, 404], [`/${taskId}/other`, 404],
  ];
  for (const [path, status] of cases) expect([path, (await response(f.http, request(f.alice, teams + path))).status]).toEqual([path, status]);
  for (const method of ["POST", "DELETE", "PUT"]) expect((await response(f.http, request(f.alice, teams + "/limits", method, {}))).status).toBe(404);
  expect(f.calls).toEqual([]);
});

test("an unknown team is a 404 without detail, and a stale preview revision is 409 revision_conflict carrying the current one", async () => {
  const f = await fixture();
  const missing = await response(f.http, request(f.alice, teams + `/${otherId}/check`));
  expect(missing.status).toBe(404);
  expect(await missing.text()).not.toContain("SECRET-DETAIL");
  const stale = await response(f.http, request(f.alice, teams + `/${taskId}/preview?revision=1`));
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: "revision_conflict", currentRevision: 2 });
  // A service without the team ports answers 503 rather than inventing an answer.
  const bare = { ...f.service }; delete bare.teamLimits; delete bare.checkTeam; delete bare.previewTeam;
  const http = new PersonalHttp({ origin, auth: f.accountHttp, service: bare });
  for (const path of ["/limits", `/${taskId}/check`, `/${taskId}/preview?revision=2`]) expect((await response(http, request(f.alice, teams + path))).status).toBe(503);
  // A malformed service answer is never forwarded.
  f.recorder.reply = () => ({ revision: 2, status: "ready", blocking: [], warnings: [], leaked: true });
  expect((await response(f.http, request(f.alice, teams + `/${taskId}/check`))).status).toBe(503);
});

test("schedules: detail and CAS editing preserve complete multiline emoji prompts", async () => {
  const f = await scheduleFixture();
  try {
    const id = f.created.scheduleId, path = `${schedules}/${id}`;
    const original = `  开始\r\n\t${"🧶".repeat(90)}\n结束  `;
    f.store.update(f.alice.user.userId, id, 1, { message: original }, Date.now());
    const detail = await response(f.http, request(f.alice, path));
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ message: original, revision: 2, agent: { name: "Helper" } });
    const edited = ` \t编辑\r\n${"🧵".repeat(100)}\n `;
    const updated = await response(f.http, request(f.alice, path, "PATCH", { expectedRevision: 2, message: edited }));
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ message: edited, revision: 3 });
    expect(f.store.get(f.alice.user.userId, id)).toMatchObject({ message: edited, revision: 3, schedule: f.created.schedule, destination: f.created.destination });
    const stale = await response(f.http, request(f.alice, path, "PATCH", { expectedRevision: 2, message: "stale" }));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "revision_conflict", currentRevision: 3 });
    const list = await (await response(f.http, request(f.alice, schedules))).json() as { schedules: { message: string }[] };
    expect(list.schedules[0]!.message.length).toBeLessThanOrEqual(120);
    expect(list.schedules[0]!.message).not.toMatch(/[\r\n\t]/);
    for (const method of ["GET", "PATCH"]) {
      expect((await response(f.http, request(f.bob, path, method, method === "PATCH" ? { expectedRevision: 3, message: "foreign" } : undefined))).status).toBe(404);
    }
  } finally { f.close(); }
});

test("schedules: prompt editing validates text and mutation boundaries without changing the record", async () => {
  const f = await scheduleFixture();
  try {
    const path = `${schedules}/${f.created.scheduleId}`;
    for (const body of [{ expectedRevision: 1, message: "\u0000" }, { expectedRevision: 1, message: "\u0085" }, { expectedRevision: 1, message: "\ud800" }, { expectedRevision: 1, message: " \t\r\n" }, { expectedRevision: 1, message: "x".repeat(8193) }, { expectedRevision: 1, message: "valid", destination: { kind: "task_page" } }, { expectedRevision: 0, message: "valid" }]) {
      expect((await response(f.http, request(f.alice, path, "PATCH", body))).status).toBe(400);
    }
    for (const [headers, status] of [[{ origin: "https://evil.example", "x-voxloom-account-id": f.alice.user.userId }, 403], [{ origin }, 409], [{ origin, "x-voxloom-account-id": f.alice.user.userId, "content-type": "text/plain" }, 415]] as const) {
      const req = new Request(origin + path, { method: "PATCH", headers: { "content-type": "application/json", cookie: `voxloom_session=${f.alice.sessionToken}`, ...headers }, body: JSON.stringify({ expectedRevision: 1, message: "changed" }) });
      expect((await response(f.http, req)).status).toBe(status);
    }
    expect(f.store.get(f.alice.user.userId, f.created.scheduleId)).toMatchObject({ revision: 1, message: "m".repeat(300) });
    const message = "🧵".repeat(4096);
    const maximum = await response(f.http, request(f.alice, path, "PATCH", { expectedRevision: 1, message }));
    expect(maximum.status).toBe(200);
    expect(await maximum.json()).toMatchObject({ message, revision: 2 });
    const escaped = "x" + "\t".repeat(8191);
    expect((await response(f.http, request(f.alice, path, "PATCH", { expectedRevision: 2, message: escaped }))).status).toBe(200);
    expect(f.store.get(f.alice.user.userId, f.created.scheduleId)!.message).toBe(escaped);
  } finally { f.close(); }
});


test("schedules: a revoked delivery authority blocks prompt edits through HTTP", async () => {
  const f = await scheduleFixture(() => { throw new SelfExecutionError("self_schedule_forbidden"); });
  try {
    const path = `${schedules}/${f.created.scheduleId}`;
    const rejected = await response(f.http, request(f.alice, path, "PATCH", { expectedRevision: 1, message: "unauthorized edit" }));
    expect(rejected.status).toBe(403);
    expect(await rejected.json()).toMatchObject({ code: "self_schedule_forbidden" });
    expect(f.store.get(f.alice.user.userId, f.created.scheduleId)).toMatchObject({ revision: 1, message: "m".repeat(300) });
    expect((await response(f.http, request(f.alice, path))).status).toBe(200);
    expect((await response(f.http, request(f.bob, path, "PATCH", { expectedRevision: 1, message: "foreign" }))).status).toBe(404);
  } finally { f.close(); }
});


test("schedules: saving a prompt after its due time preserves the pending occurrence", async () => {
  let clock = Date.now();
  const f = await scheduleFixture(undefined, () => clock);
  try {
    clock = f.created.nextRunAt! + 60_000;
    const updated = await response(f.http, request(f.alice, `${schedules}/${f.created.scheduleId}`, "PATCH", { expectedRevision: 1, message: "revised due prompt" }));
    expect(updated.status).toBe(200);
    const persisted = f.store.get(f.alice.user.userId, f.created.scheduleId)!;
    expect(persisted).toMatchObject({ nextRunAt: f.created.nextRunAt, lastFiredAt: f.created.lastFiredAt, schedule: f.created.schedule, destination: f.created.destination });
    f.store.materializeDue(clock);
    expect(f.store.listRuns(f.alice.user.userId, f.created.scheduleId, 1)[0]!.scheduledFor).toBe(f.created.nextRunAt!);
  } finally { f.close(); }
});

test("schedules: create is cookie-owned, accepts the complete prompt, validates schedule and deduplicates retries", async () => {
  const f = await scheduleFixture();
  try {
    const body={agent:{ownerAccountId:f.ownerAccountId,agentId:"assistant",revision:1},message:"\t完整提示词\n"+"报告🙂".repeat(800),schedule:{kind:"once",at:"2099-10-20T15:00",timezone:"Asia/Shanghai"},idempotencyKey:crypto.randomUUID()};
    expect((await response(f.http,request(null,schedules,"POST",body))).status).toBe(401);
    const one=await response(f.http,request(f.alice,schedules,"POST",body));expect(one.status).toBe(201);const created=await one.json() as any;
    expect(created.message).toBe(body.message);expect(created.nextRunAt).toBe("2099-10-20T15:00:00+08:00");expect(created.agent.name).toBe("Helper");
    const retry=await response(f.http,request(f.alice,schedules,"POST",body));expect(retry.status).toBe(201);expect((await retry.json() as any).scheduleId).toBe(created.scheduleId);expect(f.store.list(f.alice.user.userId)).toHaveLength(2);
    for (const change of [{message:"changed"},{schedule:{kind:"once",at:"2020-01-01T15:00",timezone:"Asia/Shanghai"}},{schedule:{kind:"interval",everySeconds:60,timezone:"Asia/Shanghai"}},{destination:{kind:"conversation",conversationId:"forged"}}]) {
      expect((await response(f.http,request(f.alice,schedules,"POST",{...body,...change}))).status).toBe(400);
    }
    const wrong=await response(f.http,request(f.bob,schedules,"POST",body));expect(wrong.status).not.toBe(201);expect(f.store.list(f.bob.user.userId)).toHaveLength(0);
  } finally { f.close(); }
});

test("attention: the pacing policy of an Agent or a schedule is read and written through the service, with strict bodies", async () => {
  const f = await fixture();
  const agentPath = `${root}agents/assistant/attention`, schedulePath = `${root}personal-schedules/${otherId}/attention`;
  expect((await response(f.http, request(null, agentPath))).status).toBe(401);
  const read = await response(f.http, request(f.alice, agentPath));
  expect(read.status).toBe(200);
  expect(await read.json()).toMatchObject({ scope: "agent", agentId: "assistant", revision: 0 });
  expect(f.calls.at(-1)).toEqual({ method: "attentionPolicy", args: [f.alice.user.userId, { agentId: "assistant" }] });
  expect((await response(f.http, request(f.alice, schedulePath))).status).toBe(200);
  expect(f.calls.at(-1)).toEqual({ method: "attentionPolicy", args: [f.alice.user.userId, { scheduleId: otherId }] });
  const change = { expectedRevision: 0, quietHours: { start: "22:00", end: "07:00" }, inherit: ["mergeWindow"] };
  const written = await response(f.http, request(f.alice, schedulePath, "PUT", change));
  expect(written.status).toBe(200);
  expect(await written.json()).toMatchObject({ scope: "schedule", changeId: "change-1" });
  expect(f.calls.at(-1)).toEqual({ method: "setAttentionPolicy", args: [f.alice.user.userId, { scheduleId: otherId }, change] });
  for (const bad of [{ quietHours: { start: "25:00", end: "07:00" } }, { surprise: 1 }, { mergeWindow: { enabled: true, windowMinutes: 500 } }, { inherit: ["nope"] }])
    expect((await response(f.http, request(f.alice, agentPath, "PUT", bad))).status, JSON.stringify(bad)).toBe(400);
  expect((await response(f.http, request(f.alice, `${root}personal-schedules/not-a-uuid/attention`))).status).toBe(400);
  expect((await response(f.http, request(f.alice, agentPath + "?x=1"))).status).toBe(400);
  expect((await response(f.http, request(f.alice, `${root}agents/missing/attention`))).status).toBe(404);
  const conflict = await response(f.http, request(f.alice, agentPath, "PUT", { expectedRevision: 9, inherit: ["mergeWindow"] }));
  expect(conflict.status).toBe(409);
  expect(JSON.stringify(await conflict.json())).not.toContain("SECRET-DETAIL");
});

import { randomUUID as standingUuid } from "node:crypto";
import type { StandingApprovalView } from "../src/accounts/personal-tools/standing-approvals.ts";

test("standing approvals (D5) manage the owner's own grants over cookie identity, failing closed without the port", async () => {
  const f = await fixture();
  const standingRoot = root + "standing-approvals";
  // An older wiring without the standing port refuses instead of guessing.
  expect((await response(f.http, request(f.alice, standingRoot))).status).toBe(503);
  expect((await response(f.http, request(f.alice, standingRoot, "POST", { agentId: "assistant", tool: "update_config" }))).status).toBe(503);
  const grants = new Map<string, StandingApprovalView>();
  const clock = 1000;
  Object.assign(f.service, {
    standingApprovals: (userId: string) => [...grants.values()].filter(grant => grant.ownerAccountId === userId),
    setStandingApproval: (userId: string, input: { agentId: string; tool: string; ttlMs?: number | null }) => {
      if (input.tool === "delete_agent") throw new PersonalControlError("INVALID_INPUT", "SECRET-DETAIL");
      const view: StandingApprovalView = {
        standingId: standingUuid(), ownerAccountId: userId, agentId: input.agentId, tool: input.tool, label: "更新配置",
        createdAt: clock, expiresAt: input.ttlMs == null ? null : clock + input.ttlMs, revokedAt: null, sourceApprovalId: null,
      };
      grants.set(view.standingId, view);
      return view;
    },
    revokeStandingApproval: (userId: string, standingId: string) => {
      const grant = grants.get(standingId);
      if (grant === undefined || grant.ownerAccountId !== userId || grant.revokedAt !== null) return false;
      grant.revokedAt = clock; return true;
    },
    setStandingApprovalExpiry: (userId: string, standingId: string, expiresAt: number | null) => {
      const grant = grants.get(standingId);
      if (grant === undefined || grant.ownerAccountId !== userId) return false;
      grant.expiresAt = expiresAt; return true;
    },
  });
  const created = await response(f.http, request(f.alice, standingRoot, "POST", { agentId: "assistant", tool: "update_config", ttlMs: 60_000 }));
  expect(created.status).toBe(201);
  const grant = await created.json() as StandingApprovalView;
  expect(grant).toMatchObject({ ownerAccountId: f.alice.user.userId, agentId: "assistant", tool: "update_config", createdAt: clock, expiresAt: clock + 60_000, revokedAt: null, sourceApprovalId: null });
  const listed = await response(f.http, request(f.alice, standingRoot));
  expect(listed.status).toBe(200);
  expect(await listed.json()).toEqual([grant]);
  // Grants are owner-scoped: another signed-in account never sees or touches them.
  expect(await (await response(f.http, request(f.bob, standingRoot))).json()).toEqual([]);
  expect((await response(f.http, request(f.bob, `${standingRoot}/${grant.standingId}/revoke`, "POST", {}))).status).toBe(404);
  // Expiry clears to unlimited, then a revoke is immediate and idempotence is refused.
  expect((await response(f.http, request(f.alice, `${standingRoot}/${grant.standingId}/expiry`, "POST", { expiresAt: null }))).status).toBe(204);
  expect(grants.get(grant.standingId)?.expiresAt).toBeNull();
  expect((await response(f.http, request(f.alice, `${standingRoot}/${grant.standingId}/revoke`, "POST", {}))).status).toBe(204);
  expect(grants.get(grant.standingId)?.revokedAt).toBe(clock);
  expect((await response(f.http, request(f.alice, `${standingRoot}/${grant.standingId}/revoke`, "POST", {}))).status).toBe(404);
  // Ineligible tools refuse without leaking the internal detail; malformed input never reaches the port.
  const refused = await response(f.http, request(f.alice, standingRoot, "POST", { agentId: "assistant", tool: "delete_agent" }));
  expect(refused.status).toBe(400);
  expect(JSON.stringify(await refused.json())).not.toContain("SECRET-DETAIL");
  for (const bad of [{ agentId: "assistant" }, { agentId: "assistant", tool: "update_config", ttlMs: 0 }, { agentId: "assistant", tool: "update_config", surprise: 1 }])
    expect((await response(f.http, request(f.alice, standingRoot, "POST", bad))).status, JSON.stringify(bad)).toBe(400);
  expect((await response(f.http, request(f.alice, `${standingRoot}/not-a-uuid/revoke`, "POST", {}))).status).toBe(400);
  expect((await response(f.http, request(f.alice, `${standingRoot}/${grant.standingId}/expiry`, "POST", { expiresAt: 1.5 }))).status).toBe(400);
});
