# Console V2 A2.1 Request Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development for this bounded slice. Do not switch the production asset facade or implement the remaining A2 controllers from this slice.

**Goal:** Establish the typed, independently testable request lifetime and transport boundary that the A0 session controller can use without importing UI or domain state.

**Architecture:** A reusable scope owns only invalidation. The API captures an immutable principal plus an injected assertion closure; that closure can later compose A0's generation/epoch/record checks. Authentication rejection delegates to a supplied callback, never directly mutates browser storage or DOM. Domain caches, drafts and cleanup remain owned by their respective controllers.

**Tech Stack:** TypeScript, native Fetch/URL/Headers/DOMException, Bun tests, the existing A1 browser-only dependency graph. No new dependency, runtime service or schema change.

**Status:** A2.1 implemented, independently reviewed and committed locally at `bb14833` following the user's explicit request to commit and keep moving toward usability. The snippets below describe the implementation contract, not a patch to reapply over completed modules. Base `9c81da6199e0717b3ec6c2818c6226c655b891ad` passed clean `bun run verify`: 2,284 passed, 1 skipped, zero failures, both type checks, compilation and official compiled smoke. The additional 64 tests versus the earlier worktree run are the committed prototype suites. These commits are local only; no push or deployment is authorized.

## Scope and source seams

Create only:

- `src/admin/console/client/core/errors.ts`
- `src/admin/console/client/core/scope.ts`
- `src/admin/console/client/core/api.ts`
- `tests/console-client/request-core.test.ts`

The existing script's request boundary is `src/admin/console-assets.ts:355–390`, and synchronous domain/UI cleanup is at `498–518`. Do not modify either. Existing account and workbench tests remain intact. A2.2 will port the complete session/storage lifecycle; editor/router/UI controller work follows separately. No empty stubs for those future modules are needed now.

The new transport deliberately tightens two presentation rules for V2: successful invalid JSON is an explicit `invalid_response`, not a fabricated empty result; unknown server/network error text is not reflected into user-facing errors. Domain adapters will interpret successful payloads and application-level partial/unknown outcomes. An HTTP 200 is not an automatic delivery success.

## Task 1: Write the request-core regressions

- [x] Create `tests/console-client/request-core.test.ts` with this executable baseline and the edge cases in the next code block.

```ts
import { expect, test } from "bun:test";
import { createScope } from "../../src/admin/console/client/core/scope.ts";
import { createConsoleApi, type ConsolePrincipal } from "../../src/admin/console/client/core/api.ts";

function fixture(fetcher: (path: string, init: RequestInit) => Promise<Response>) {
  const scope = createScope();
  let principal: ConsolePrincipal = { kind: "account", userId: "alice" };
  const rejected: string[] = [];
  const api = createConsoleApi({
    fetch: fetcher,
    capture: () => ({ ...scope.capture(), principal }),
    onRejected: (_context, error) => { rejected.push(error.code); },
  });
  return { api, scope, rejected, setPrincipal(value: ConsolePrincipal) { principal = value; } };
}

test("scope invalidation rejects old snapshots but not newly captured ones", () => {
  const scope = createScope();
  const old = scope.capture();
  old.assertCurrent();
  scope.invalidate();
  expect(() => old.assertCurrent()).toThrow(DOMException);
  scope.capture().assertCurrent();
});

test("account requests carry the captured identity and same-origin policy", async () => {
  let request: RequestInit = {};
  const f = fixture(async (path, init) => {
    expect(path).toBe("/api/admin/v1/agents");
    request = init;
    return Response.json([]);
  });
  expect(await f.api.request("/agents")).toEqual([]);
  expect(new Headers(request.headers).get("x-voxloom-account-id")).toBe("alice");
  expect(new Headers(request.headers).has("authorization")).toBe(false);
  expect(request.credentials).toBe("same-origin");
  expect(request.cache).toBe("no-store");
  expect(request.redirect).toBe("error");
});

test("operator credentials never accompany shared auth requests", async () => {
  const requests: RequestInit[] = [];
  const f = fixture(async (_path, init) => { requests.push(init); return Response.json({}); });
  f.setPrincipal({ kind: "operator", token: "fixture-only" });
  await f.api.request("/session");
  await f.api.request("/api/auth/v1/logout", { method: "POST", body: {}, accountId: "alice", preserveSession: true });
  expect(new Headers(requests[0]!.headers).get("authorization")).toBe("Bearer fixture-only");
  expect(new Headers(requests[1]!.headers).has("authorization")).toBe(false);
  expect(new Headers(requests[1]!.headers).get("x-voxloom-account-id")).toBe("alice");
  expect(requests[1]!.body).toBe("{}");
});

for (const status of [200, 401]) test(`late ${status} cannot affect a newer scope`, async () => {
  let release!: (response: Response) => void;
  const f = fixture(() => new Promise(resolve => { release = resolve; }));
  const pending = f.api.request("/session");
  f.scope.invalidate();
  f.setPrincipal({ kind: "account", userId: "bob" });
  release(Response.json({ private: "alice" }, { status }));
  await expect(pending).rejects.toHaveProperty("name", "AbortError");
  expect(f.rejected).toEqual([]);
});

test("late JSON consumption rechecks the original scope", async () => {
  let release!: (payload: unknown) => void;
  let parsing!: () => void;
  const started = new Promise<void>(resolve => { parsing = resolve; });
  const response = Response.json({});
  response.json = () => { parsing(); return new Promise(resolve => { release = resolve; }); };
  const f = fixture(async () => response);
  const pending = f.api.request("/agents");
  await started;
  f.scope.invalidate(); release({ private: "alice" });
  await expect(pending).rejects.toHaveProperty("name", "AbortError");
});

test("logout preserveSession suppresses rejection hooks, not scope checks", async () => {
  const f = fixture(async () => Response.json({ code: "account_changed" }, { status: 409 }));
  await expect(f.api.request("/api/auth/v1/logout", { method: "POST", body: {}, accountId: "alice", preserveSession: true }))
    .rejects.toHaveProperty("code", "account_changed");
  expect(f.rejected).toEqual([]);
  await expect(f.api.request("/agents")).rejects.toHaveProperty("code", "account_changed");
  expect(f.rejected).toEqual(["account_changed"]);
});

test("unknown errors do not reflect server or transport secrets", async () => {
  const server = fixture(async () => Response.json({ code: "fixture-secret", message: "private fixture text" }, { status: 500 }));
  await expect(server.api.request("/agents")).rejects.toMatchObject({ code: "request_failed", message: "操作未完成，请稍后重试。" });
  const transport = fixture(async () => { throw new Error("private fixture text"); });
  await expect(transport.api.request("/agents")).rejects.toMatchObject({ code: "network_error", message: "无法连接控制台，请检查网络后重试。" });
});

test("invalid successful JSON is not an empty successful result", async () => {
  const f = fixture(async () => new Response("not json"));
  await expect(f.api.request("/agents")).rejects.toHaveProperty("code", "invalid_response");
});

test("application outcome remains a payload, not transport success coercion", async () => {
  const payload = { ok: false, outcome: "outcome_unknown" };
  const f = fixture(async () => Response.json(payload));
  expect(await f.api.request("/robots/test", { method: "POST", body: {} })).toEqual(payload);
});

test("invalid or escaping paths never dispatch", async () => {
  let calls = 0;
  const f = fixture(async () => { calls++; return Response.json({}); });
  for (const path of ["https://example.invalid/", "//example.invalid/", "/../../outside", "/api/workbench/v1/session", "/session#fragment", "/\\outside"]) {
    await expect(f.api.request(path)).rejects.toHaveProperty("code", "invalid_request");
  }
  expect(calls).toBe(0);
});
```

Append these edge cases in the same test-first step:

```ts
for (const method of ["HEAD", "DELETE"] as const) test(`${method} empty success needs no JSON body`, async () => {
  const f = fixture(async () => new Response(null, { status: method === "HEAD" ? 200 : 204 }));
  expect(await f.api.request("/agents", { method })).toEqual({});
});

test("known server error codes have safe localized messages", async () => {
  const f = fixture(async () => Response.json({ code: "USERNAME_TAKEN", message: "private fixture text" }, { status: 409 }));
  await expect(f.api.request("/api/auth/v1/register", { method: "POST", body: {} }))
    .rejects.toMatchObject({ code: "USERNAME_TAKEN", message: "用户名已被使用，请换一个。" });
});

test("preserveSession 401 throws without the rejection side effect", async () => {
  const f = fixture(async () => new Response(null, { status: 401 }));
  await expect(f.api.request("/api/auth/v1/logout", { method: "POST", body: {}, preserveSession: true })).rejects.toHaveProperty("status", 401);
  expect(f.rejected).toEqual([]);
  await expect(f.api.request("/agents")).rejects.toHaveProperty("status", 401);
  expect(f.rejected).toEqual(["unauthorized"]);
});

test("aborted signals and invalid JSON bodies never dispatch", async () => {
  let calls = 0;
  const f = fixture(async () => { calls++; return Response.json({}); });
  const controller = new AbortController(); controller.abort();
  await expect(f.api.request("/agents", { signal: controller.signal })).rejects.toHaveProperty("name", "AbortError");
  const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
  for (const body of [cyclic, () => {}, 1n]) {
    await expect(f.api.request("/agents", { method: "POST", body })).rejects.toHaveProperty("code", "invalid_request");
  }
  expect(calls).toBe(0);
});

test("captured principal is copied before asynchronous request completion", async () => {
  const principal: { kind: "account"; userId: string } = { kind: "account", userId: "alice" };
  let release!: (response: Response) => void;
  let rejectedIdentity = "";
  const scope = createScope();
  const api = createConsoleApi({
    capture: () => ({ ...scope.capture(), principal }),
    fetch: () => new Promise(resolve => { release = resolve; }),
    onRejected: context => { if (context.principal.kind === "account") rejectedIdentity = context.principal.userId; },
  });
  const pending = api.request("/agents");
  principal.userId = "bob";
  release(new Response(null, { status: 401 }));
  await expect(pending).rejects.toHaveProperty("status", 401);
  expect(rejectedIdentity).toBe("alice");
});
```

- [x] Run `bun test tests/console-client/request-core.test.ts` before implementation. Assert the new module/API is absent before adding it (use a guarded dynamic import if needed to keep the first RED an assertion, not an unrelated loader error). Every behavior above must subsequently execute, not be replaced with source-text-only assertions.

## Task 2: Implement the bounded core

- [x] Create `core/errors.ts`:

```ts
export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

export function staleScope(): DOMException {
  return new DOMException("会话或操作范围已变化", "AbortError");
}

const messages: Readonly<Record<string, string>> = {
  unauthorized: "登录已失效，请重新登录。",
  account_changed: "帐号已在其他窗口切换，请重新登录。",
  operator_required: "此操作仅供平台操作者使用。",
  revision_conflict: "内容已变化，请核对最新版本。",
  conflict: "内容已变化，请核对最新版本。",
  not_found: "请求的资源已不存在。",
  USERNAME_TAKEN: "用户名已被使用，请换一个。",
  INVALID_INVITATION: "邀请码无效、已到期或已用尽，请联系管理员。",
  INVALID_CREDENTIALS: "用户名或密码不正确，请重新登录。",
  INVALID_INPUT: "请检查输入内容。",
};

export function responseError(status: number, payload: unknown): ApiError {
  const candidate = payload !== null && typeof payload === "object" && "code" in payload ? payload.code : null;
  const code = status === 401 ? "unauthorized"
    : typeof candidate === "string" && Object.hasOwn(messages, candidate) ? candidate : "request_failed";
  return new ApiError(status, code, messages[code] ?? "操作未完成，请稍后重试。");
}
```

- [x] Create `core/scope.ts`:

```ts
import { staleScope } from "./errors.ts";

export interface ScopeSnapshot {
  readonly assertCurrent: () => void;
}

export function createScope() {
  let generation = 0;
  return {
    invalidate() { generation += 1; },
    capture(additionalGuard?: () => void): ScopeSnapshot {
      const captured = generation;
      return Object.freeze({
        assertCurrent() {
          if (captured !== generation) throw staleScope();
          additionalGuard?.();
        },
      });
    },
  };
}
```

- [x] Create `core/api.ts`:

```ts
import { ApiError, responseError, staleScope } from "./errors.ts";
import type { ScopeSnapshot } from "./scope.ts";

export type ConsolePrincipal =
  | { readonly kind: "anonymous" }
  | { readonly kind: "account"; readonly userId: string }
  | { readonly kind: "operator"; readonly token: string };

export interface ApiContext extends ScopeSnapshot {
  readonly principal: ConsolePrincipal;
}

export interface ApiOptions {
  readonly method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly body?: unknown;
  readonly accountId?: string;
  readonly preserveSession?: boolean;
  readonly signal?: AbortSignal;
}

export interface ApiDependencies {
  readonly fetch: (path: string, init: RequestInit) => Promise<Response>;
  readonly capture: () => ApiContext;
  readonly onRejected: (context: ApiContext, error: ApiError) => void;
}

function apiPath(path: string): string {
  const invalid = () => new ApiError(0, "invalid_request", "控制台请求路径无效。");
  if (!path.startsWith("/") || path.startsWith("//") || /[\\\u0000-\u0020\u007f]/u.test(path)) throw invalid();
  const auth = path.startsWith("/api/auth/v1/");
  if (!auth && path.startsWith("/api/")) throw invalid();
  const prefix = auth ? "/api/auth/v1/" : "/api/admin/v1/";
  const url = new URL(auth ? path : "/api/admin/v1" + path, "https://console.invalid");
  if (url.hash || !url.pathname.startsWith(prefix)) throw invalid();
  return url.pathname + url.search;
}

export function createConsoleApi(dependencies: ApiDependencies) {
  return {
    async request(path: string, options: ApiOptions = {}): Promise<unknown> {
      const captured = dependencies.capture();
      const context: ApiContext = Object.freeze({ ...captured, principal: Object.freeze({ ...captured.principal }) });
      const guard = () => {
        context.assertCurrent();
        if (options.signal?.aborted) throw staleScope();
      };
      guard();
      const target = apiPath(path);
      const auth = target.startsWith("/api/auth/v1/");
      const headers = new Headers();
      const accountId = options.accountId ?? (context.principal.kind === "account" ? context.principal.userId : undefined);
      if (accountId) headers.set("x-voxloom-account-id", accountId);
      if (!auth && context.principal.kind === "operator") headers.set("authorization", "Bearer " + context.principal.token);
      const init: RequestInit & { cache: "no-store" } = {
        method: options.method ?? "GET", credentials: "same-origin", cache: "no-store", redirect: "error", headers,
        ...(options.signal ? { signal: options.signal } : {}),
      };
      if (options.body !== undefined) {
        headers.set("content-type", "application/json");
        try {
          const body = JSON.stringify(options.body);
          if (body === undefined) throw new Error("Unsupported JSON value");
          init.body = body;
        } catch { throw new ApiError(0, "invalid_request", "请求内容无法编码。"); }
      }
      guard();
      let response: Response;
      try { response = await dependencies.fetch(target, init); }
      catch (error) {
        guard();
        if (error instanceof Error && error.name === "AbortError") throw staleScope();
        throw new ApiError(0, "network_error", "无法连接控制台，请检查网络后重试。");
      }
      guard();
      if (response.status === 401) {
        void response.body?.cancel().catch(() => {});
        const error = responseError(401, null);
        if (!options.preserveSession) dependencies.onRejected(context, error);
        throw error;
      }
      if (response.ok && (response.status === 204 || init.method === "HEAD")) return {};
      let payload: unknown;
      try { payload = await response.json(); }
      catch {
        guard();
        if (response.ok) throw new ApiError(502, "invalid_response", "控制台响应格式异常，请重试。");
        payload = null;
      }
      guard();
      if (!response.ok) {
        const error = responseError(response.status, payload);
        if (response.status === 409 && error.code === "account_changed" && !options.preserveSession) dependencies.onRejected(context, error);
        throw error;
      }
      return payload;
    },
  };
}
```

Verify against both real TypeScript configurations. JSON serialization that returns `undefined` is explicitly rejected rather than assigned to exact-optional `RequestInit.body`; no strict compiler option is relaxed.

- [x] Run `bun test tests/console-client/request-core.test.ts` and `bun run typecheck`. Both must pass; verify all new error cases report safe messages and no credential-bearing error text is reflected.

## Task 3: Integration and review gates

- [x] Build a temporary A1 client entry importing all three new modules. The actual browser graph must accept them; its output executes scoped assertions against fixture data and does not import Bun/Node. Do not modify the shared entry to make a temporary test pass.
- [x] Keep A0's four files and the shipped generated module byte-identical; this slice does not expose a new route or enable a business workflow.
- [x] Obtain specification review followed by quality review. Mutations that remove the post-fetch or post-JSON scope assertion must fail the corresponding tests in an isolated source copy, then pass after restoration.
- [x] Run the affected suites, `bun run console:check` and both type checks. Record the exact stage if full compiled verification is attempted after new uncommitted changes; never bypass dirty provenance.
- [x] Update the delivery ledger to say A2.1 complete only after these gates, with session/editor/router/UI ports still open.

## Execution receipt

A2.1 added only the three core modules and `request-core.test.ts`. The first test-first run failed 78 assertions because the implementation was absent; the implemented suite passed all 78. Two additional delayed HEAD/204 assertions raised the final focused count to 80. Specification and quality reviews independently passed the core; the extra assertions also passed unchanged production code.

In isolated source copies outside the checkout, removing the post-fetch guard caused the delayed GET 204 assertion to fail, and removing the post-JSON guard caused delayed JSON success (200) to fail. Each selected test passed before mutation and after restoration; the shared API source hash remained unchanged. Empty-response coverage matters because ordinary JSON responses also encounter another guard before parsing.

The final full regression passed **2,364 tests, 1 skipped, zero failures** across 180 files. Both TypeScript domains, `console:check`, and compilation passed. The actual A1 browser graph bundled and executed all three new modules against controlled fixture responses; no production route or browser entry was switched. The new modules are not yet the complete A2 session/editor/router/UI migration.

The user's instruction authorized committing A0/A1 before starting A2. It does not automatically authorize committing, pushing or deploying subsequent A2 changes. The prior clean official smoke proof belongs to commit `9c81da6`, not to these new uncommitted files.
