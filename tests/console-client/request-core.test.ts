import { afterEach, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ApiContext, ApiDependencies, ApiOptions, ConsoleBinaryResponse, ConsolePrincipal } from "../../src/admin/console/client/core/api.ts";

const projectRoot = resolve(import.meta.dir, "../..");
const clientRoot = join(projectRoot, "src/admin/console/client");
const temporaryRoots: string[] = [];
const secret = "token-must-never-appear-in-errors";

async function core() {
  // Missing implementation must fail an assertion, not module loading, on RED.
  for (const name of ["errors", "scope", "api"]) {
    expect(await Bun.file(join(clientRoot, `core/${name}.ts`)).exists()).toBe(true);
  }
  const [errors, scope, api] = await Promise.all([
    import("../../src/admin/console/client/core/errors.ts"),
    import("../../src/admin/console/client/core/scope.ts"),
    import("../../src/admin/console/client/core/api.ts"),
  ]);
  return { ...errors, ...scope, ...api };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function failure(promise: Promise<unknown>) {
  const result = await promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected request rejection");
  expect(result.error).toBeInstanceOf(Error);
  return result.error as Error & { status?: number; code?: string };
}

function expectAbort(error: Error) {
  expect(error).toBeInstanceOf(DOMException);
  expect(error.name).toBe("AbortError");
  expect(error.message).not.toContain(secret);
}

async function harness(principal: ConsolePrincipal = { kind: "account", userId: "account-a" }) {
  const module = await core();
  let scope = module.createScope();
  let currentPrincipal = principal;
  let captures = 0;
  const calls: { path: string; init: RequestInit }[] = [];
  const rejected: { context: ApiContext; error: InstanceType<typeof module.ApiError> }[] = [];
  let transport: ApiDependencies["fetch"] = async () => Response.json({ ok: true });
  const api = module.createConsoleApi({
    capture() {
      captures++;
      return { ...scope.capture(), principal: currentPrincipal };
    },
    fetch(path, init) { calls.push({ path, init }); return transport(path, init); },
    onRejected(context, error) { rejected.push({ context, error }); },
  });
  return {
    ...module, ...api, calls, rejected,
    get captures() { return captures; },
    setTransport(value: ApiDependencies["fetch"]) { transport = value; },
    switchScope() {
      scope.invalidate();
      scope = module.createScope();
      currentPrincipal = { kind: "account", userId: "account-b" };
    },
  };
}

function streamingResponse(status = 200) {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) { stream = controller; },
  }), { status });
  const started = deferred<void>();
  const json = response.json.bind(response);
  Object.defineProperty(response, "json", { value: () => { started.resolve(); return json(); } });
  return {
    response, started: started.promise,
    finish(payload: unknown) {
      stream.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
      stream.close();
    },
    fail() { stream.error(new Error(secret)); },
  };
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Console A2 scope and safe errors", () => {
  test("freezes snapshots and rejects only invalidated generations", async () => {
    const { createScope, staleScope } = await core();
    const scope = createScope();
    const old = scope.capture();
    expect(Object.isFrozen(old)).toBe(true);
    old.assertCurrent();
    scope.invalidate();
    expect(() => old.assertCurrent()).toThrow(DOMException);
    try { old.assertCurrent(); } catch (error) { expectAbort(error as Error); }
    scope.capture().assertCurrent();
    createScope().capture().assertCurrent();
    scope.invalidate();
    expect(() => old.assertCurrent()).toThrow();
    expectAbort(staleScope());
  });

  test("checks the local epoch before the additional storage fence", async () => {
    const { createScope, staleScope } = await core();
    const scope = createScope();
    let calls = 0;
    let active = true;
    const snapshot = scope.capture(() => { calls++; if (!active) throw staleScope(); });
    snapshot.assertCurrent();
    active = false;
    expect(() => snapshot.assertCurrent()).toThrow(DOMException);
    expect(calls).toBe(2);
    scope.invalidate();
    expect(() => snapshot.assertCurrent()).toThrow(DOMException);
    expect(calls).toBe(2);
  });

  const messages = [
    ["unauthorized", "登录已失效，请重新登录。"],
    ["account_changed", "帐号已在其他窗口切换，请重新登录。"],
    ["operator_required", "此操作仅供平台操作者使用。"],
    ["revision_conflict", "内容已变化，请核对最新版本。"],
    ["conflict", "内容已变化，请核对最新版本。"],
    ["not_found", "请求的资源已不存在。"],
    ["USERNAME_TAKEN", "用户名已被使用，请换一个。"],
    ["INVALID_INVITATION", "邀请码无效、已到期或已用尽，请联系管理员。"],
    ["INVALID_CREDENTIALS", "用户名或密码不正确，请重新登录。"],
    ["INVALID_INPUT", "请检查输入内容。"],
  ] as const;
  for (const [code, message] of messages) {
    test(`maps only the safe message for ${code}`, async () => {
      const { ApiError, responseError } = await core();
      const error = responseError(409, { code, message: secret });
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ name: "ApiError", status: 409, code, message });
      expect(String(error)).not.toContain(secret);
    });
  }

  test("does not reflect arbitrary payloads, prototype keys or unknown codes", async () => {
    const { responseError } = await core();
    for (const payload of [null, undefined, secret, 42, [], { message: secret },
      { code: secret, message: secret }, { code: "__proto__" }, { code: "constructor" },
      { code: "toString" }, { code: { token: secret } }]) {
      const error = responseError(500, payload);
      expect(error).toMatchObject({ status: 500, code: "request_failed", message: "操作未完成，请稍后重试。" });
      expect(JSON.stringify(error) + String(error)).not.toContain(secret);
    }
    // An allowlisted server code wins over the 401 default; the payload's own
    // message never reaches the user, so a hostile body cannot inject copy.
    expect(responseError(401, { code: "INVALID_CREDENTIALS", message: secret })).toMatchObject({
      status: 401, code: "INVALID_CREDENTIALS", message: "用户名或密码不正确，请重新登录。",
    });
    expect(responseError(401, { code: "not_allowlisted", message: secret })).toMatchObject({
      status: 401, code: "unauthorized", message: "登录已失效，请重新登录。",
    });
  });
});

describe("Console A2 typed request boundary", () => {
  test("captures once and sends the account fence with same-origin transport policy", async () => {
    const h = await harness();
    const body = { label: "中文" };
    await h.request("/agents?limit=2", { method: "POST", body });
    expect(h.captures).toBe(1);
    expect(h.calls).toHaveLength(1);
    const { path, init } = h.calls[0]!;
    expect(path).toBe("/api/admin/v1/agents?limit=2");
    expect(init).toMatchObject({ method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error", body: JSON.stringify(body) });
    const headers = new Headers(init.headers);
    expect(headers.get("x-voxloom-account-id")).toBe("account-a");
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.has("authorization")).toBe(false);
    await h.request("/agents");
    expect(h.calls[1]!.init.method).toBe("GET");
    expect(h.calls[1]!.init.body).toBeUndefined();
    expect(new Headers(h.calls[1]!.init.headers).has("content-type")).toBe(false);
  });

  test("sends an operator bearer only to admin, never to auth", async () => {
    const h = await harness({ kind: "operator", token: secret });
    await h.request("/agents");
    await h.request("/api/auth/v1/login", { method: "POST", body: { username: "u" } });
    expect(new Headers(h.calls[0]!.init.headers).get("authorization")).toBe(`Bearer ${secret}`);
    expect(new Headers(h.calls[0]!.init.headers).has("x-voxloom-account-id")).toBe(false);
    expect(new Headers(h.calls[1]!.init.headers).has("authorization")).toBe(false);
    expect(h.calls[1]!.path).toBe("/api/auth/v1/login");
  });

  test("keeps explicit known-account logout after identity clear and allows an account override", async () => {
    const anonymous = await harness({ kind: "anonymous" });
    await anonymous.request("/api/auth/v1/logout", { method: "POST", accountId: "old-account", preserveSession: true });
    expect(new Headers(anonymous.calls[0]!.init.headers).get("x-voxloom-account-id")).toBe("old-account");
    expect(new Headers(anonymous.calls[0]!.init.headers).has("authorization")).toBe(false);
    await anonymous.request("/api/auth/v1/session");
    expect(new Headers(anonymous.calls[1]!.init.headers).has("x-voxloom-account-id")).toBe(false);
    const account = await harness();
    await account.request("/api/auth/v1/logout", { method: "POST", accountId: "known-account" });
    expect(new Headers(account.calls[0]!.init.headers).get("x-voxloom-account-id")).toBe("known-account");
  });

  for (const kind of ["account", "operator"] as const) {
    test(`copies and freezes the ${kind} principal for rejection callbacks`, async () => {
      const principal = kind === "account"
        ? { kind, userId: "original-account" } : { kind, token: "original-token" };
      const h = await harness(principal);
      const pending = deferred<Response>();
      h.setTransport(() => pending.promise);
      const request = failure(h.request("/agents"));
      if (principal.kind === "account") principal.userId = "changed-account";
      else principal.token = "changed-token";
      pending.resolve(new Response(null, { status: 401 }));
      const error = await request;
      expect(h.captures).toBe(1);
      expect(h.rejected).toHaveLength(1);
      const snapshot = h.rejected[0]!.context.principal;
      expect(snapshot).not.toBe(principal);
      expect(Object.isFrozen(snapshot)).toBe(true);
      expect(snapshot).toEqual(kind === "account"
        ? { kind, userId: "original-account" } : { kind, token: "original-token" });
      expect(error).toBe(h.rejected[0]!.error);
    });
  }

  test("normalizes in-prefix dot segments and preserves the query", async () => {
    const h = await harness();
    await h.request("/agents/../robots?name=a%20b&next=%2Fagents");
    await h.request("/api/auth/v1/session/../logout?all=1");
    expect(h.calls.map(({ path }) => path)).toEqual([
      "/api/admin/v1/robots?name=a%20b&next=%2Fagents", "/api/auth/v1/logout?all=1",
    ]);
  });

  const invalidPaths = [
    "", "agents", "https://evil.invalid/agents", "//evil.invalid/agents", "///evil.invalid/agents",
    "/\\evil.invalid/agents", "/agents\\next", "/agents#secret", "/agents?token=x#secret",
    "/agents with space", "/agents?name=raw space", "/agents\nnext", "/agents\tnext", "/agents\u0000next", "/agents\u007fnext",
    "/api/admin/v1/agents", "/api/auth/v2/login", "/api/auth/v1", "/api/auth/v1/../logout",
    "/api/auth/v1/../../admin/v1/agents", "/api/auth/v1/%2e%2e/logout", "/..", "/../agents",
    "/%2e%2e/agents", "/.%2e/agents", "/agents/../../escape", "/../../../evil.invalid",
  ];
  for (const path of invalidPaths) {
    test(`rejects an unsafe or escaping path without fetch: ${JSON.stringify(path)}`, async () => {
      const h = await harness({ kind: "operator", token: secret });
      const error = await failure(h.request(path));
      expect(error).toBeInstanceOf(h.ApiError);
      expect(error).toMatchObject({ status: 0, code: "invalid_request" });
      expect(String(error)).not.toContain(secret);
      expect(h.calls).toHaveLength(0);
      expect(h.rejected).toHaveLength(0);
    });
  }

  test("rejects unserializable bodies safely before fetching", async () => {
    const h = await harness();
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    for (const body of [cyclic, 1n, () => secret, Symbol(secret),
      { toJSON: () => undefined }, { toJSON() { throw new Error(secret); } }]) {
      const error = await failure(h.request("/agents", { method: "POST", body }));
      expect(error).toBeInstanceOf(h.ApiError);
      expect(error).toMatchObject({ status: 0, code: "invalid_request" });
      expect(String(error)).not.toContain(secret);
    }
    expect(h.calls).toHaveLength(0);
  });

  test("serializes null and primitive bodies instead of dropping them", async () => {
    const h = await harness();
    for (const body of [null, false, 0, ""]) await h.request("/agents", { method: "POST", body });
    expect(h.calls.map(({ init }) => init.body)).toEqual(["null", "false", "0", '""']);
  });

  test("returns successful HEAD and 204 without reading JSON", async () => {
    const h = await harness();
    const responses = [new Response("not JSON"), new Response(null, { status: 204 })];
    let reads = 0;
    for (const response of responses) {
      Object.defineProperty(response, "json", { value: async () => { reads++; throw new Error(secret); } });
    }
    h.setTransport(async () => responses.shift()!);
    expect(await h.request("/agents", { method: "HEAD" })).toEqual({});
    expect(await h.request("/agents")).toEqual({});
    expect(reads).toBe(0);
  });

  test("does not turn a failed HEAD into success", async () => {
    const h = await harness();
    h.setTransport(async () => new Response(null, { status: 404 }));
    expect(await failure(h.request("/agents", { method: "HEAD" }))).toMatchObject({ status: 404, code: "request_failed" });
  });

  test("maps successful invalid JSON to a safe invalid_response", async () => {
    const h = await harness();
    h.setTransport(async () => new Response(secret));
    const error = await failure(h.request("/agents"));
    expect(error).toMatchObject({ status: 502, code: "invalid_response", message: "控制台响应格式异常，请重试。" });
    expect(String(error)).not.toContain(secret);
    expect(h.rejected).toHaveLength(0);
  });

  test("maps failed invalid JSON and unknown server errors without leaking or retrying", async () => {
    const h = await harness();
    for (const response of [new Response(secret, { status: 500 }), Response.json({ code: secret, message: secret }, { status: 503 })]) {
      h.setTransport(async () => response);
      const error = await failure(h.request("/agents"));
      expect(error).toMatchObject({ status: response.status, code: "request_failed", message: "操作未完成，请稍后重试。" });
      expect(String(error)).not.toContain(secret);
    }
    expect(h.calls).toHaveLength(2);
    expect(h.rejected).toHaveLength(0);
  });

  test("returns 200 partial and outcome_unknown payloads unchanged", async () => {
    const h = await harness();
    for (const payload of [{ outcome: "partial", completed: ["a"], failed: ["b"] },
      { outcome: "outcome_unknown", operationId: "op-1" }, null, [1, 2], false]) {
      h.setTransport(async () => Response.json(payload));
      expect(await h.request("/agents")).toEqual(payload);
    }
    expect(h.calls).toHaveLength(5);
  });

  test("sanitizes transport failures including abort messages and never retries", async () => {
    const h = await harness();
    for (const cause of [new Error(secret), new TypeError(secret), secret]) {
      h.setTransport(async () => { throw cause; });
      const error = await failure(h.request("/agents"));
      expect(error).toMatchObject({ status: 0, code: "network_error", message: "无法连接控制台，请检查网络后重试。" });
      expect(String(error)).not.toContain(secret);
    }
    h.setTransport(async () => { throw new DOMException(secret, "AbortError"); });
    expectAbort(await failure(h.request("/agents")));
    expect(h.calls).toHaveLength(4);
    expect(h.rejected).toHaveLength(0);
  });
});

describe("Console A2 rejection and request lifetime", () => {
  test("rejects 401 before JSON and does not await best-effort body cancellation", async () => {
    const h = await harness();
    let cancellations = 0;
    let reads = 0;
    const response = new Response(new ReadableStream({
      cancel() { cancellations++; return new Promise<void>(() => {}); },
    }), { status: 401 });
    Object.defineProperty(response, "json", { value: async () => { reads++; throw new Error(secret); } });
    h.setTransport(async () => response);
    const error = await failure(h.request("/agents"));
    expect(error).toMatchObject({ status: 401, code: "unauthorized", message: "登录已失效，请重新登录。" });
    expect(cancellations).toBe(1);
    expect(reads).toBe(0);
    expect(h.rejected).toHaveLength(1);
    expect(error).toBe(h.rejected[0]!.error);
  });

  test("ignores rejected body cancellation without leaking its error", async () => {
    const h = await harness();
    h.setTransport(async () => new Response(new ReadableStream({
      cancel() { return Promise.reject(new Error(secret)); },
    }), { status: 401 }));
    expect(await failure(h.request("/agents"))).toMatchObject({ status: 401, code: "unauthorized" });
    expect(h.rejected).toHaveLength(1);
  });

  test("checks the fence again before onRejected if cancellation switches scope", async () => {
    const h = await harness();
    h.setTransport(async () => new Response(new ReadableStream({
      cancel() { h.switchScope(); },
    }), { status: 401 }));
    expectAbort(await failure(h.request("/agents")));
    expect(h.rejected).toHaveLength(0);
  });

  for (const [status, code, callbacks] of [[409, "account_changed", 1], [409, "revision_conflict", 0], [403, "account_changed", 0]] as const) {
    test(`only 409 account_changed rejects the session: ${status}/${code}`, async () => {
      const h = await harness();
      h.setTransport(async () => Response.json({ code, message: secret }, { status }));
      expect(await failure(h.request("/agents"))).toMatchObject({ status, code });
      expect(h.rejected).toHaveLength(callbacks);
    });
  }

  for (const status of [401, 409]) {
    test(`preserveSession suppresses ${status} callbacks but not stale rejection`, async () => {
      const h = await harness();
      h.setTransport(async () => Response.json({ code: "account_changed" }, { status }));
      expect(await failure(h.request("/agents", { preserveSession: true }))).toMatchObject({ status });
      expect(h.rejected).toHaveLength(0);
      const pending = deferred<Response>();
      h.setTransport(() => pending.promise);
      const request = failure(h.request("/agents", { preserveSession: true }));
      h.switchScope();
      pending.resolve(Response.json({ code: "account_changed" }, { status }));
      expectAbort(await request);
      expect(h.rejected).toHaveLength(0);
    });
  }

  for (const outcome of ["200", "401", "reject"] as const) {
    test(`rejects late fetch ${outcome} without touching the new scope`, async () => {
      const h = await harness();
      const pending = deferred<Response>();
      h.setTransport(() => pending.promise);
      const oldRequest = failure(h.request("/agents"));
      h.switchScope();
      h.setTransport(async () => Response.json({ current: true }));
      expect(await h.request("/agents")).toEqual({ current: true });
      if (outcome === "reject") pending.reject(new Error(secret));
      else pending.resolve(Response.json({ old: true }, { status: Number(outcome) }));
      expectAbort(await oldRequest);
      expect(h.rejected).toHaveLength(0);
      expect(new Headers(h.calls[1]!.init.headers).get("x-voxloom-account-id")).toBe("account-b");
    });
  }

  for (const [method, status] of [["GET", 204], ["HEAD", 200]] as const) {
    test(`rejects late fetch ${method} ${status} before the no-JSON early return`, async () => {
      const h = await harness();
      const pending = deferred<Response>();
      h.setTransport(() => pending.promise);
      const oldRequest = failure(h.request("/agents", { method }));
      expect(h.calls).toHaveLength(1);
      h.switchScope();
      pending.resolve(new Response(null, { status }));
      expectAbort(await oldRequest);
      expect(h.rejected).toHaveLength(0);
      h.setTransport(async () => Response.json({ current: true }));
      expect(await h.request("/agents")).toEqual({ current: true });
      expect(h.rejected).toHaveLength(0);
      expect(new Headers(h.calls[1]!.init.headers).get("x-voxloom-account-id")).toBe("account-b");
    });
  }

  for (const status of [200, 409]) {
    for (const outcome of ["success", "reject"] as const) {
      test(`rejects late JSON ${outcome} (${status}) without new-scope callbacks`, async () => {
        const h = await harness();
        const stream = streamingResponse(status);
        h.setTransport(async () => stream.response);
        const request = failure(h.request("/agents"));
        await stream.started;
        h.switchScope();
        if (outcome === "success") stream.finish({ code: "account_changed", old: true });
        else stream.fail();
        expectAbort(await request);
        expect(h.rejected).toHaveLength(0);
      });
    }
  }

  test("honors an additional fence before fetch and after JSON", async () => {
    const { createConsoleApi, createScope, staleScope } = await core();
    const scope = createScope();
    let current = false;
    let fetches = 0;
    let callbacks = 0;
    const stream = streamingResponse(409);
    const api = createConsoleApi({
      capture: () => ({ ...scope.capture(() => { if (!current) throw staleScope(); }), principal: { kind: "anonymous" } }),
      fetch: async () => { fetches++; return stream.response; },
      onRejected: () => { callbacks++; },
    });
    expectAbort(await failure(api.request("/agents", { preserveSession: true })));
    expect(fetches).toBe(0);
    current = true;
    const request = failure(api.request("/agents"));
    await stream.started;
    current = false;
    stream.finish({ code: "account_changed" });
    expectAbort(await request);
    expect(callbacks).toBe(0);
  });

  test("guards after body serialization before sending", async () => {
    const h = await harness();
    expectAbort(await failure(h.request("/agents", { body: { toJSON() { h.switchScope(); return {}; } } })));
    expect(h.calls).toHaveLength(0);
  });

  test("rejects an already-aborted signal before fetch without exposing the reason", async () => {
    const h = await harness();
    const controller = new AbortController();
    controller.abort(new Error(secret));
    expectAbort(await failure(h.request("/agents", { signal: controller.signal, preserveSession: true })));
    expect(h.calls).toHaveLength(0);
    expect(h.rejected).toHaveLength(0);
  });

  for (const outcome of ["200", "401", "reject"] as const) {
    test(`rejects an abort during fetch ${outcome} even if transport ignores the signal`, async () => {
      const h = await harness();
      const controller = new AbortController();
      const pending = deferred<Response>();
      h.setTransport(() => pending.promise);
      const request = failure(h.request("/agents", { signal: controller.signal }));
      expect(h.calls[0]!.init.signal).toBe(controller.signal);
      controller.abort(secret);
      if (outcome === "reject") pending.reject(new Error(secret));
      else pending.resolve(Response.json({}, { status: Number(outcome) }));
      expectAbort(await request);
      expect(h.rejected).toHaveLength(0);
    });
  }

  for (const outcome of ["success", "reject"] as const) {
    test(`rejects an abort during JSON ${outcome}`, async () => {
      const h = await harness();
      const controller = new AbortController();
      const stream = streamingResponse();
      h.setTransport(async () => stream.response);
      const request = failure(h.request("/agents", { signal: controller.signal }));
      await stream.started;
      controller.abort(secret);
      if (outcome === "success") stream.finish({ ok: true });
      else stream.fail();
      expectAbort(await request);
      expect(h.rejected).toHaveLength(0);
    });
  }
});

describe("Console bounded binary requests", () => {
  const limit = 16 * 1024 * 1024;
  const originalPath = "/knowledge/managed/documents/doc-1/original";
  const bytesOptions = { responseType: "bytes" } as const;

  function binaryStream(init: ResponseInit = {}, onCancel?: () => void | Promise<void>) {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const started = deferred<void>();
    let pulls = 0;
    let cancellations = 0;
    const response = new Response(new ReadableStream<Uint8Array>({
      start(value) { controller = value; },
      pull() { pulls++; started.resolve(); },
      cancel() { cancellations++; return onCancel?.(); },
    }, { highWaterMark: 0 }), init);
    return {
      response, started: started.promise,
      get pulls() { return pulls; },
      get cancellations() { return cancellations; },
      enqueue(bytes: Uint8Array) { controller.enqueue(bytes); },
      close() { controller.close(); },
      fail() { controller.error(new Error(secret)); },
    };
  }

  for (const size of [7, limit - 1, limit]) {
    test(`returns exact bytes from real response streams at ${size} bytes`, async () => {
      const h = await harness();
      const half = Math.floor(size / 2);
      let chunk = 0;
      const response = new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunk === 0) controller.enqueue(new Uint8Array(half).fill(0xff));
          else if (chunk === 1) controller.enqueue(new Uint8Array(size - half).fill(0x80));
          else controller.close();
          chunk++;
        },
      }, { highWaterMark: 0 }), { headers: { "content-type": "application/pdf", "content-length": String(size) } });
      h.setTransport(async () => response);
      const result = await h.request(originalPath, bytesOptions) as ConsoleBinaryResponse;
      expect(Object.keys(result).sort()).toEqual(["bytes", "contentType"]);
      expect(result.bytes).toBeInstanceOf(Uint8Array);
      expect(result.bytes.byteLength).toBe(size);
      expect(result.bytes[0]).toBe(0xff);
      expect(result.bytes[half - 1]).toBe(0xff);
      expect(result.bytes[half]).toBe(0x80);
      expect(result.bytes[size - 1]).toBe(0x80);
      expect(result.contentType).toBe("application/pdf");
      expect(response.body!.locked).toBe(false);
      expect(h.calls).toHaveLength(1);
    });
  }

  test("returns a zero-length byte array for empty 200, 204 and empty streamed success", async () => {
    const h = await harness();
    for (const response of [new Response(null), new Response(null, { status: 204 }),
      new Response(new ReadableStream({ start(controller) { controller.close(); } }), { headers: { "content-length": "0" } })]) {
      h.setTransport(async () => response);
      expect(await h.request(originalPath, bytesOptions)).toEqual({ bytes: new Uint8Array(0), contentType: "application/octet-stream" });
      expect(response.body?.locked ?? false).toBe(false);
    }
  });

  for (const declared of [undefined, "0", String(limit)]) {
    test(`bounds streamed bytes independently of declared length ${declared}`, async () => {
      const h = await harness();
      let chunks = 0;
      let cancellations = 0;
      const response = new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunks === 2) { controller.close(); return; }
          controller.enqueue(new Uint8Array(chunks++ === 0 ? limit : 1));
        },
        cancel() { cancellations++; },
      }, { highWaterMark: 0 }), { headers: declared === undefined ? {} : { "content-length": declared } });
      h.setTransport(async () => response);
      expect(await failure(h.request(originalPath, bytesOptions))).toMatchObject({ code: "response_too_large" });
      expect(chunks).toBe(2);
      expect(cancellations).toBe(1);
      expect(response.body!.locked).toBe(false);
      expect(h.calls).toHaveLength(1);
      expect(h.rejected).toHaveLength(0);
    });
  }

  test("rejects declared overflow before reading, without awaiting cancellation", async () => {
    const h = await harness();
    const stream = binaryStream({ headers: { "content-length": String(limit + 1) } }, () => new Promise<void>(() => {}));
    h.setTransport(async () => stream.response);
    expect(await failure(h.request(originalPath, bytesOptions))).toMatchObject({ code: "response_too_large" });
    expect(stream.pulls).toBe(0);
    expect(stream.cancellations).toBe(1);
    expect(stream.response.body!.locked).toBe(false);
  });

  for (const value of ["", "-1", "1.5", "+1", "1e2", "1, 2", "12junk", secret]) {
    test(`rejects malformed Content-Length safely: ${value}`, async () => {
      const h = await harness();
      const stream = binaryStream({ headers: { "content-length": value } });
      h.setTransport(async () => stream.response);
      const error = await failure(h.request(originalPath, bytesOptions));
      expect(error).toMatchObject({ status: 502, code: "invalid_response" });
      expect(String(error) + JSON.stringify(error)).not.toContain(secret);
      expect(stream.pulls).toBe(0);
      expect(stream.cancellations).toBe(1);
      expect(stream.response.body!.locked).toBe(false);
    });
  }

  for (const [header, expected] of [
    [undefined, "application/octet-stream"], ["application/pdf", "application/pdf"],
    ['Text/Plain; charset="utf-8"', "text/plain"], ["application/vnd.example+json", "application/vnd.example+json"],
    ["text", "application/octet-stream"], ["text/html, application/pdf", "application/octet-stream"],
    ["text/*", "application/octet-stream"], ["text/plain; invalid", "application/octet-stream"],
    ["text/<script>", "application/octet-stream"], ["text/" + "a".repeat(300), "application/octet-stream"],
  ] as const) {
    test(`returns only a bounded MIME essence for ${header?.slice(0, 50)}`, async () => {
      const h = await harness();
      h.setTransport(async () => new Response(new Uint8Array([0, 255]), { headers: {
        ...(header === undefined ? {} : { "content-type": header }),
        "content-disposition": `attachment; filename="${secret}"`, "x-secret": secret,
      } }));
      expect(await h.request(originalPath, bytesOptions)).toEqual({ bytes: new Uint8Array([0, 255]), contentType: expected });
    });
  }

  test("retains account fencing, explicit overrides, operator/admin-only bearer and transport policy", async () => {
    for (const principal of [{ kind: "account", userId: "account-a" }, { kind: "operator", token: secret }, { kind: "anonymous" }] as const) {
      const h = await harness(principal);
      const controller = new AbortController();
      h.setTransport(async () => new Response(null));
      await h.request(originalPath + "?revision=r1", { ...bytesOptions, signal: controller.signal });
      await h.request("/api/auth/v1/session", { ...bytesOptions, accountId: "known-account" });
      expect(h.captures).toBe(2);
      expect(h.calls[0]!.path).toBe("/api/admin/v1" + originalPath + "?revision=r1");
      expect(h.calls[0]!.init).toMatchObject({ method: "GET", credentials: "same-origin", cache: "no-store", redirect: "error", signal: controller.signal });
      expect(h.calls[0]!.init.body).toBeUndefined();
      const headers = new Headers(h.calls[0]!.init.headers);
      expect(headers.get("x-voxloom-account-id")).toBe(principal.kind === "account" ? "account-a" : null);
      expect(headers.get("authorization")).toBe(principal.kind === "operator" ? `Bearer ${secret}` : null);
      expect(headers.has("content-type")).toBe(false);
      expect(new Headers(h.calls[1]!.init.headers).get("x-voxloom-account-id")).toBe("known-account");
      expect(new Headers(h.calls[1]!.init.headers).has("authorization")).toBe(false);
    }
  });

  test("does not create new path authority for bytes", async () => {
    const h = await harness({ kind: "operator", token: secret });
    for (const path of ["https://evil.invalid/download", "//evil.invalid/file", "/\\evil.invalid/file", "/api/admin/v1/agents",
      "/api/auth/v1/../../admin/v1/agents", "/%2e%2e/file", "/documents/../../escape", "/file#token"]) {
      expect(await failure(h.request(path, bytesOptions))).toMatchObject({ code: "invalid_request" });
    }
    expect(h.calls).toHaveLength(0);
  });

  test("rejects invalid responseType or method before fetch, including all non-GET bytes", async () => {
    const h = await harness();
    for (const options of [
      ...[null, "blob", "arrayBuffer", "", 1].map((responseType) => ({ responseType })),
      ...["HEAD", "POST", "PUT", "PATCH", "DELETE", "get", "TRACE", "", null, 1].map((method) => ({ ...bytesOptions, method })),
      { method: "TRACE" }, { method: null },
    ]) {
      expect(await failure(h.request(originalPath, options as ApiOptions))).toMatchObject({ code: "invalid_request" });
    }
    expect(h.calls).toHaveLength(0);
    expect(h.rejected).toHaveLength(0);
  });

  test("explicit json preserves default payload, HEAD and 204 semantics", async () => {
    const h = await harness();
    for (const responseType of [undefined, "json"] as const) {
      const options = { ...(responseType === undefined ? {} : { responseType }) };
      h.setTransport(async () => Response.json({ original: true }));
      expect(await h.request(originalPath, options)).toEqual({ original: true });
      h.setTransport(async () => new Response(secret));
      expect(await h.request(originalPath, { ...options, method: "HEAD" })).toEqual({});
      h.setTransport(async () => new Response(null, { status: 204 }));
      expect(await h.request(originalPath, options)).toEqual({});
    }
  });

  for (const preserveSession of [false, true]) {
    test(`401 rejects before any body read; preserveSession=${preserveSession}`, async () => {
      const h = await harness();
      const stream = binaryStream({ status: 401 }, () => new Promise<void>(() => {}));
      h.setTransport(async () => stream.response);
      expect(await failure(h.request(originalPath, { ...bytesOptions, preserveSession }))).toMatchObject({ status: 401, code: "unauthorized" });
      expect(stream.pulls).toBe(0);
      expect(stream.cancellations).toBe(1);
      expect(stream.response.body!.locked).toBe(false);
      expect(h.rejected).toHaveLength(preserveSession ? 0 : 1);
    });

    test(`409 still parses safe JSON with captured principal; preserveSession=${preserveSession}`, async () => {
      const principal = { kind: "account" as const, userId: "account-a" };
      const h = await harness(principal);
      const stream = streamingResponse(409);
      h.setTransport(async () => stream.response);
      const pending = failure(h.request(originalPath, { ...bytesOptions, preserveSession }));
      await stream.started;
      principal.userId = "changed";
      stream.finish({ code: "account_changed", message: secret });
      const error = await pending;
      expect(error).toMatchObject({ status: 409, code: "account_changed" });
      expect(String(error)).not.toContain(secret);
      expect(h.rejected).toHaveLength(preserveSession ? 0 : 1);
      if (!preserveSession) {
        expect(h.rejected[0]!.context.principal).toEqual({ kind: "account", userId: "account-a" });
        expect(Object.isFrozen(h.rejected[0]!.context.principal)).toBe(true);
      }
    });
  }

  test("non-2xx responses never return downloads or reflect error bytes", async () => {
    const h = await harness({ kind: "operator", token: secret });
    for (const status of [302, 403, 404, 409, 500]) {
      h.setTransport(async () => new Response(secret, { status, headers: { "content-type": "application/octet-stream" } }));
      const error = await failure(h.request(originalPath, bytesOptions));
      expect(error).toMatchObject({ status, code: "request_failed" });
      expect(String(error) + JSON.stringify(error)).not.toContain(secret);
    }
    expect(h.calls).toHaveLength(5);
    expect(h.rejected).toHaveLength(0);
  });

  for (const transition of ["scope", "abort"] as const) {
    for (const status of [200, 401, 409]) {
      test(`cancels a late fetch ${status} after ${transition} without reading or callbacks`, async () => {
        const h = await harness();
        const controller = new AbortController();
        const pending = deferred<Response>();
        const stream = binaryStream({ status });
        h.setTransport(() => pending.promise);
        const request = failure(h.request(originalPath, { ...bytesOptions, signal: controller.signal, preserveSession: true }));
        if (transition === "scope") h.switchScope(); else controller.abort(secret);
        pending.resolve(stream.response);
        expectAbort(await request);
        expect(stream.pulls).toBe(0);
        expect(stream.cancellations).toBe(1);
        expect(stream.response.body!.locked).toBe(false);
        expect(h.rejected).toHaveLength(0);
        expect(h.calls).toHaveLength(1);
      });
    }

    for (const outcome of ["chunk", "close", "error"] as const) {
      test(`rejects a late ${outcome} after ${transition} and releases the reader`, async () => {
        const h = await harness();
        const controller = new AbortController();
        const stream = binaryStream();
        h.setTransport(async () => stream.response);
        const request = failure(h.request(originalPath, { ...bytesOptions, signal: controller.signal }));
        await stream.started;
        if (transition === "scope") h.switchScope();
        if (outcome === "chunk") stream.enqueue(new Uint8Array([255]));
        else if (outcome === "close") stream.close();
        else stream.fail();
        // Even a read already resolved by transport must be fenced before acceptance.
        if (transition === "abort") controller.abort(secret);
        expectAbort(await request);
        expect(stream.response.body!.locked).toBe(false);
        if (outcome === "chunk") expect(stream.cancellations).toBe(1);
        expect(h.rejected).toHaveLength(0);
        expect(h.calls).toHaveLength(1);
      });
    }

    test(`late account_changed JSON after ${transition} cannot reject the current session`, async () => {
      const h = await harness();
      const controller = new AbortController();
      const stream = streamingResponse(409);
      h.setTransport(async () => stream.response);
      const request = failure(h.request(originalPath, { ...bytesOptions, signal: controller.signal }));
      await stream.started;
      if (transition === "scope") h.switchScope(); else controller.abort(secret);
      stream.finish({ code: "account_changed" });
      expectAbort(await request);
      expect(h.rejected).toHaveLength(0);
    });
  }

  test("cancels the body if scope expires between response acceptance and the helper await", async () => {
    const h = await harness();
    const stream = binaryStream();
    Object.defineProperty(stream.response, "ok", { get() { h.switchScope(); return true; } });
    h.setTransport(async () => stream.response);
    expectAbort(await failure(h.request(originalPath, bytesOptions)));
    expect(stream.pulls).toBe(0);
    expect(stream.cancellations).toBe(1);
    expect(stream.response.body!.locked).toBe(false);
    expect(h.rejected).toHaveLength(0);
  });

  test("abort cancels a stalled read even when transport ignores the signal", async () => {
    const h = await harness();
    const controller = new AbortController();
    const stream = binaryStream({}, () => new Promise<void>(() => {}));
    h.setTransport(async () => stream.response);
    const request = failure(h.request(originalPath, { ...bytesOptions, signal: controller.signal }));
    await stream.started;
    controller.abort(secret);
    expect(stream.cancellations).toBe(1);
    expectAbort(await request);
    expect(stream.response.body!.locked).toBe(false);
    expect(h.rejected).toHaveLength(0);
    expect(h.calls).toHaveLength(1);
  });

  test("checks scope again after a later chunk, without returning a partial download", async () => {
    const h = await harness();
    let chunks = 0;
    let cancellations = 0;
    const response = new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        chunks++;
        if (chunks === 2) h.switchScope();
        controller.enqueue(new Uint8Array([chunks]));
      },
      cancel() { cancellations++; },
    }, { highWaterMark: 0 }));
    h.setTransport(async () => response);
    expectAbort(await failure(h.request(originalPath, bytesOptions)));
    expect(chunks).toBe(2);
    expect(cancellations).toBe(1);
    expect(response.body!.locked).toBe(false);
    expect(h.rejected).toHaveLength(0);
  });

  test("sanitizes a stream read error and releases its lock without retrying", async () => {
    const h = await harness();
    const stream = binaryStream();
    h.setTransport(async () => stream.response);
    const request = failure(h.request(originalPath, bytesOptions));
    await stream.started;
    stream.fail();
    const error = await request;
    expect(error).toMatchObject({ status: 502, code: "invalid_response" });
    expect(String(error) + JSON.stringify(error)).not.toContain(secret);
    expect(stream.response.body!.locked).toBe(false);
    expect(h.calls).toHaveLength(1);
  });
});

describe("Console A2 actual browser graph", () => {
  test("bundles and executes the three core modules from an isolated client copy", async () => {
    await core();
    const { buildConsoleBundle } = await import("../../scripts/lib/console-bundle.ts");
    const root = await realpath(await mkdtemp(join(tmpdir(), "voxloom-request-core-")));
    temporaryRoots.push(root);
    const client = join(root, "src/admin/console/client");
    await mkdir(join(root, "src/admin/console"), { recursive: true });
    await cp(clientRoot, client, { recursive: true });
    await writeFile(join(client, "entry.ts"), `import { ApiError, responseError, staleScope } from "./core/errors.ts";
import { createScope } from "./core/scope.ts";
import { createConsoleApi } from "./core/api.ts";
Object.assign(globalThis, { requestCore: { ApiError, responseError, staleScope, createScope, createConsoleApi } });`);
    const { js } = await buildConsoleBundle(root);
    expect(js).not.toMatch(/\bBun\b|\bprocess\b|\bBuffer\b|\brequire\b|node:|bun:|sourceMappingURL/);
    expect(js).not.toContain(root);
    // Execute generated browser JS only in this test, without browser/server globals.
    const sandbox: { requestCore?: Awaited<ReturnType<typeof core>> } = {};
    new Function("globalThis", "Bun", "process", "require", "document", js)(sandbox, undefined, undefined, undefined, undefined);
    const browser = sandbox.requestCore!;
    expect(browser).toBeDefined();
    const scope = browser.createScope();
    const pending = deferred<Response>();
    const calls: { path: string; init: RequestInit }[] = [];
    const rejected: ApiContext[] = [];
    const api = browser.createConsoleApi({
      capture: () => ({ ...scope.capture(), principal: { kind: "operator", token: secret } }),
      fetch(path, init) { calls.push({ path, init }); return pending.promise; },
      onRejected(context) { rejected.push(context); },
    });
    const request = failure(api.request("/api/auth/v1/logout", { method: "POST", accountId: "known-account" }));
    expect(calls[0]!.path).toBe("/api/auth/v1/logout");
    expect(new Headers(calls[0]!.init.headers).has("authorization")).toBe(false);
    expect(new Headers(calls[0]!.init.headers).get("x-voxloom-account-id")).toBe("known-account");
    scope.invalidate();
    pending.resolve(new Response(null, { status: 401 }));
    expectAbort(await request);
    expect(rejected).toHaveLength(0);
    const error = browser.responseError(500, { code: secret, message: secret });
    expect(error).toBeInstanceOf(browser.ApiError);
    expect(error.message).toBe("操作未完成，请稍后重试。");
    expectAbort(browser.staleScope());
  });
});
