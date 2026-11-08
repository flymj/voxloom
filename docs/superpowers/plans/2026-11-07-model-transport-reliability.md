# Model Transport Reliability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make initial shared/private model connection failures recover through the Runtime's existing bounded policy, distinguish proxy authentication from upstream authentication, and propagate cancellation to the real upstream without exposing base URLs or adding another model retry loop.

**Architecture:** VoxLoom emits a trusted, sanitized initial-error contract from its loopback proxy and executor relay. Flyclaw Runtime accepts that contract only on a marked loopback response, converts it to the existing transport-error path, and retains its current retry/fail-fast budgets. The relay refreshes binding credentials only for marked proxy authentication errors; the Console proxy forwards downstream cancellation and never retries completion POSTs itself.

**Tech Stack:** Bun, TypeScript, Fetch/ReadableStream, VoxLoom `llm-proxy` and executor relay, Flyclaw `agent-core/src/llm-gateway`, Bun tests, real Runtime-to-relay-to-proxy integration.

**Design reference:** `docs/superpowers/specs/2026-11-07-personal-console-dashboard-design.md`, section 5.

**Repository boundary:** VoxLoom changes live in this repository. Runtime changes live only under `../flyclaw-runtime/agent-core/**`; do not edit frozen Python Runtime files. Commit each repository separately. Do not push either repository as part of this plan.

---

## File map

- `src/runtime/model-response-body.ts`: shared proxy error envelope, code normalization, marker helpers, safe logging fields.
- `src/admin/llm-proxy.ts`: marked initial failures and upstream cancellation for `/p` and `/u`.
- `src/executor/model-connection.ts`: marked-only token refresh and consistent relay errors.
- `../flyclaw-runtime/agent-core/src/llm-gateway/gateway.ts`: trusted loopback HTTP cause parsing and transport classification.
- `../flyclaw-runtime/agent-core/src/llm-gateway/stream-diagnostics.ts`: normalized deterministic transport codes.
- `tests/helpers/model-proxy-chain.ts`: reusable real Runtime/relay/proxy chain extracted from the Zen chain test.
- Tests: `tests/llm-proxy.test.ts`, `tests/model-relay.test.ts`, `tests/model-stream-diagnostics.test.ts`, `tests/zen-model-proxy-chain.test.ts`, new `tests/model-proxy-reliability-chain.test.ts`, Runtime `gateway-transport-retry.test.ts`, and `stream-diagnostics.test.ts`.

### Task 1: Shared trusted proxy-error contract

**Files:**
- Modify: `src/runtime/model-response-body.ts`
- Test: `tests/model-stream-diagnostics.test.ts`

- [ ] **Step 1: Write failing contract tests**

Add this test to `tests/model-stream-diagnostics.test.ts`:

```ts
test("initial proxy failures expose a bounded trusted cause without transport secrets", async () => {
  const requestId = "a".repeat(32);
  const response = modelProxyError({
    status: 502, code: "model_upstream_unreachable", message: "Upstream model unreachable",
    hop: "llm-proxy", requestId, elapsedMs: 17,
    error: Object.assign(new TypeError("https://user:secret@upstream.invalid/v1"), { code: "ConnectionRefused" }),
  });
  expect(response.status).toBe(502);
  expect(response.headers.get(MODEL_PROXY_ERROR_HEADER)).toBe("1");
  expect(response.headers.get("x-request-id")).toBe(requestId);
  const body = await response.json() as any;
  expect(body.error).toMatchObject({
    code: "model_upstream_unreachable", request_id: requestId,
    voxloom_cause: { hop: "llm-proxy", code: "ECONNREFUSED", local_idle_timeout: false, elapsed_ms: 17 },
  });
  expect(JSON.stringify(body)).not.toContain("secret");
  expect(JSON.stringify(body)).not.toContain("upstream.invalid");
  expect(isMarkedModelProxyError(response, "model_upstream_unreachable")).toBe(true);
  expect(isMarkedModelProxyError(response, "model_proxy_unauthorized")).toBe(false);
});
```

Import `MODEL_PROXY_ERROR_HEADER`, `isMarkedModelProxyError`, and `modelProxyError` from `src/runtime/model-response-body.ts`.

- [ ] **Step 2: Run the focused test and confirm missing exports**

Run: `bun test tests/model-stream-diagnostics.test.ts -t "initial proxy failures"`
Expected: FAIL because the three exports do not exist.

- [ ] **Step 3: Implement the exact contract**

Add to `model-response-body.ts`:

```ts
export const MODEL_PROXY_ERROR_HEADER = "x-voxloom-model-proxy-error";
const REQUEST_ID = /^[a-f0-9]{32}$/u;

export function normalizeModelTransportCode(code: string): string {
  return code === "ConnectionRefused" ? "ECONNREFUSED" : code;
}

export function modelProxyError(input: {
  status: number; code: string; message: string; hop: "llm-proxy" | "executor-relay";
  requestId: string; error?: unknown; elapsedMs?: number; type?: "proxy_error" | "relay_error";
}): Response {
  if (!REQUEST_ID.test(input.requestId)) throw new Error("Invalid model proxy request ID");
  const described = input.error === undefined ? null : describeTransportError(input.error);
  const cause = described === null ? null : {
    hop: input.hop, name: described.name, code: normalizeModelTransportCode(described.code),
    local_idle_timeout: described.local_idle_timeout,
    ...(input.elapsedMs !== undefined ? { elapsed_ms: Math.max(0, Math.round(input.elapsedMs)) } : {}),
    bytes: 0, chunks: 0,
  };
  return Response.json({ error: {
    code: input.code, type: input.type ?? "proxy_error", message: input.message, request_id: input.requestId,
    ...(cause === null ? {} : { voxloom_cause: cause }),
  } }, { status: input.status, headers: {
    [MODEL_PROXY_ERROR_HEADER]: "1", "x-request-id": input.requestId,
  } });
}

export function isMarkedModelProxyError(response: Response, code?: string): boolean {
  if (response.headers.get(MODEL_PROXY_ERROR_HEADER) !== "1") return false;
  if (code === undefined) return true;
  const marker = response.headers.get("x-voxloom-model-error-code");
  return marker === code;
}
```

Set `x-voxloom-model-error-code` to `input.code` in the response headers as well. Extend `logUpstreamFetchFailure`'s context with optional `requestId` and `elapsedMs`, and include `request_id` and `elapsed_ms` in the structured log when supplied. Normalize its `code` through `normalizeModelTransportCode` before logging.

- [ ] **Step 4: Run contract and existing stream diagnostics**

Run: `bun test tests/model-stream-diagnostics.test.ts tests/model-response-body.test.ts`
Expected: PASS. Existing SSE `voxloom_cause` and redaction tests remain unchanged.

- [ ] **Step 5: Commit**

```bash
git add src/runtime/model-response-body.ts tests/model-stream-diagnostics.test.ts
git commit -m "feat(proxy): define trusted initial transport errors"
```

### Task 2: Console proxy emits causes and forwards cancellation

**Files:**
- Modify: `src/admin/llm-proxy.ts`
- Test: `tests/llm-proxy.test.ts`

- [ ] **Step 1: Add failing shared/private initial-failure tests**

Add a parameterized test for both route families. The shared fixture uses `writeProvisionsRoot`; the private fixture uses the existing private-grant helpers in this test file.

```ts
for (const kind of ["shared", "private"] as const) test(`${kind} initial upstream refusal is structured`, async () => {
  const root = fixture();
  const upstreamError = Object.assign(new TypeError("fetch failed"), { code: "ConnectionRefused" });
  const proxy = startLlmProxy(root, { fetchImpl: (async () => { throw upstreamError; }) as typeof fetch });
  servers.push(proxy);
  const token = proxy.issueToken("agent-executor");
  let path: string;
  if (kind === "shared") {
    writeProvisionsRoot(root, withProviderProvision(readProvisionsRoot(root), {
      providerId: "shared", label: "Shared", baseUrl: "https://shared.invalid/v1", apiKey: "secret-shared",
      apiFormat: "openai", models: ["m"], sharedModels: ["m"],
    }));
    path = "/p/shared/chat/completions";
  } else {
    const tenantRoot = join(root, "users", "alice");
    mkdirSync(join(tenantRoot, "runtime"), { recursive: true });
    writeFileSync(join(tenantRoot, "runtime", "runtime-models.json"), JSON.stringify({
      providers: { owner: { base_url: "https://private.invalid/v1", credential_ref: "file:key", api_format: "openai" } },
      catalog: { "owner.m": { provider: "owner", model: "m", api_format: "openai" } },
    }));
    writeFileSync(join(tenantRoot, "runtime", "runtime-credentials.json"), JSON.stringify({ key: "secret-private" }));
    const grant = proxy.grantPrivateModel({ principal: "agent-executor", route: { tenantRoot, modelId: "owner.m", providerId: "owner", model: "m" } });
    path = `/u/${grant}/chat/completions`;
  }
  const response = await fetch(proxy.url + path, { method: "POST", headers: {
    authorization: `Bearer ${token}`, "content-type": "application/json",
  }, body: JSON.stringify({ model: "m" }) });
  expect(response.status).toBe(502);
  expect(response.headers.get("x-voxloom-model-proxy-error")).toBe("1");
  const body = await response.json() as any;
  expect(body.error.voxloom_cause).toMatchObject({ hop: "llm-proxy", code: "ECONNREFUSED", bytes: 0, chunks: 0 });
  expect(body.error.request_id).toBe(response.headers.get("x-request-id"));
  expect(JSON.stringify(body)).not.toMatch(/secret-shared|secret-private|shared\.invalid|private\.invalid/);
});
```

- [ ] **Step 2: Add a failing pre-header cancellation test**

Add this complete test; the timeout makes the pre-fix missing-signal behavior fail without hanging:

```ts
test("shared upstream fetch aborts when the downstream cancels before headers", async () => {
  const root = fixture();
  writeProvisionsRoot(root, withProviderProvision(readProvisionsRoot(root), {
    providerId: "shared", label: "Shared", baseUrl: "https://shared.invalid/v1", apiKey: "k",
    apiFormat: "openai", models: ["m"], sharedModels: ["m"],
  }));
  let upstreamSignal: AbortSignal | undefined;
  let markSeen!: () => void;
  const seen = new Promise<void>(resolve => { markSeen = resolve; });
  const proxy = startLlmProxy(root, { fetchImpl: (async (_input, init) => {
    upstreamSignal = init?.signal ?? undefined;
    markSeen();
    return await new Promise<Response>((_resolve, reject) => {
      if (upstreamSignal === undefined) return;
      upstreamSignal.addEventListener("abort", () => reject(upstreamSignal.reason), { once: true });
    });
  }) as typeof fetch });
  servers.push(proxy);
  const controller = new AbortController();
  const pending = fetch(`${proxy.url}/p/shared/chat/completions`, {
    method: "POST", headers: { authorization: `Bearer ${proxy.issueToken("alice")}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "m" }), signal: controller.signal,
  });
  const outcomePromise = pending.then(() => "resolved", () => "rejected");
  await seen;
  controller.abort();
  const outcome = await Promise.race([outcomePromise, Bun.sleep(1_000).then(() => "timeout")]);
  expect(outcome).toBe("rejected");
  expect(upstreamSignal?.aborted).toBe(true);
  const alive = await fetch(`${proxy.url}/p/shared/models`, { headers: { authorization: `Bearer ${proxy.issueToken("alice")}` } });
  expect(alive.status).toBe(200);
});
```

Run both new tests. Expected: the initial failure is a generic unmarked 502 and the upstream signal is undefined/not aborted.

- [ ] **Step 3: Implement marked errors and signal propagation**

At the start of the Bun request handler, generate one `requestId = randomBytes(16).toString("hex")`. Use `modelProxyError` for the token-authentication 401 and for both initial upstream-fetch catch blocks. Keep ordinary route/model/JSON errors on the existing `jsonError` path.

For each shared/private upstream call, capture `const startedAt = Date.now()` and use:

```ts
response = await doFetch(upstream, {
  method: request.method,
  headers,
  body: buffer,
  redirect: "manual",
  signal: request.signal,
});
```

The private branch uses its existing `upstreamUrl` instead of `upstream`. In each catch, call `logUpstreamFetchFailure` with `requestId` and `elapsedMs: Date.now() - startedAt`, then return:

```ts
return modelProxyError({
  status: 502, code: "model_upstream_unreachable", message: `Upstream ${providerId} unreachable`,
  hop: "llm-proxy", requestId, error, elapsedMs: Date.now() - startedAt,
});
```

Use `model_upstream_unreachable` and `Upstream private model unreachable` for the private branch. For invalid proxy tokens return `modelProxyError` with status 401 and code `model_proxy_unauthorized`, without a cause.

- [ ] **Step 4: Run all proxy and idle/cancellation regressions**

```bash
bun test tests/llm-proxy.test.ts tests/llm-proxy-stream-cancel.test.ts tests/model-stream-idle.test.ts
```

Expected: PASS. Both route families emit the contract, upstream cancellation is observed, the listener remains alive, and silent SSE still exceeds ten seconds without a local idle reset.

- [ ] **Step 5: Commit**

```bash
git add src/admin/llm-proxy.ts tests/llm-proxy.test.ts
git commit -m "fix(proxy): preserve initial failures and cancellation"
```

### Task 3: Relay refreshes only marked proxy authentication failures

**Files:**
- Modify: `src/executor/model-connection.ts`
- Test: `tests/model-relay.test.ts`

- [ ] **Step 1: Add the failing upstream-401 test**

```ts
test("an upstream provider 401 is returned once without refreshing the proxy token", async () => {
  let tokenReads = 0, calls = 0;
  const relay = startModelRelay({
    fetchToken: async () => { tokenReads += 1; return { token: "proxy-token", url: "http://127.0.0.1:12345" }; },
    fetchImpl: (async () => { calls += 1; return Response.json({ error: { code: "invalid_api_key", message: "provider denied" } }, { status: 401 }); }) as typeof fetch,
  });
  try {
    const response = await fetch(`${relay.url}/p/shared/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${relay.secret}`, "content-type": "application/json" }, body: "{}",
    });
    expect(response.status).toBe(401);
    expect(calls).toBe(1);
    expect(tokenReads).toBe(1);
  } finally { relay.stop(); }
});
```

Change the pre-existing token-refresh test's first 401 to include `x-voxloom-model-proxy-error: 1` and `x-voxloom-model-error-code: model_proxy_unauthorized`; it must still refresh once and succeed.

- [ ] **Step 2: Run relay tests and confirm the extra replay**

Run: `bun test tests/model-relay.test.ts`
Expected: the new test fails with `calls === 2` and `tokenReads === 2`; the marked proxy-401 test still passes after implementation.

- [ ] **Step 3: Gate refresh on the marker and return marked relay failures**

Import `isMarkedModelProxyError`, `modelProxyError`, and `MODEL_PROXY_ERROR_HEADER`. Replace the retry condition:

```ts
if (response === null || isMarkedModelProxyError(response, "model_proxy_unauthorized")) {
```

Generate a relay request ID at the start of each request. Use `modelProxyError` with `type: "relay_error"` for `model_token_unavailable`, `model_proxy_unreachable`, and `relay_unauthorized`; include `hop: "executor-relay"`. Ordinary upstream responses continue through `forwardModelResponseBody`, whose response-header allowlist must not include either marker header.

- [ ] **Step 4: Run relay and Zen chain tests**

```bash
bun test tests/model-relay.test.ts tests/zen-model-proxy-chain.test.ts
```

Expected: PASS. Existing valid token rotation still refreshes exactly once, provider 401 is not replayed, and Zen shaping survives legitimate refresh.

- [ ] **Step 5: Commit**

```bash
git add src/executor/model-connection.ts tests/model-relay.test.ts
git commit -m "fix(relay): refresh only proxy authentication failures"
```

### Task 4: Runtime consumes only trusted loopback causes

**Files:**
- Modify: `../flyclaw-runtime/agent-core/src/llm-gateway/gateway.ts`
- Modify: `../flyclaw-runtime/agent-core/src/llm-gateway/stream-diagnostics.ts`
- Test: `../flyclaw-runtime/agent-core/src/llm-gateway/gateway-transport-retry.test.ts`
- Test: `../flyclaw-runtime/agent-core/src/llm-gateway/stream-diagnostics.test.ts`

- [ ] **Step 1: Write failing Runtime parser and retry tests**

In `gateway-transport-retry.test.ts`, add a marked 502 helper based on the existing `failWith` helper and test both trust and classification:

```ts
test("a marked loopback proxy 502 enters the bounded transport retry path", async () => {
  const cause = { hop: "llm-proxy", name: "TypeError", code: "ECONNREFUSED", local_idle_timeout: false, elapsed_ms: 4, bytes: 0, chunks: 0 };
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) return new Response(JSON.stringify({ error: {
      code: "model_upstream_unreachable", type: "proxy_error", message: "Upstream unreachable",
      request_id: "a".repeat(32), voxloom_cause: cause,
    } }), { status: 502, headers: {
      "x-voxloom-model-proxy-error": "1", "x-voxloom-model-error-code": "model_upstream_unreachable",
    } });
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
  try {
    const gateway = new RuntimeModelGatewayV2({ resolver: { resolve: () => makeLoopbackConfig() }, cancellation: NOT_CANCELLED, sleep: async () => {} });
    const { error, events } = await collect(gateway, makeRequest());
    expect(error).toBeNull();
    expect(calls).toBe(2);
    expect(events.find(event => event.kind === "model.request.attempt.failed")?.payload.transport_cause).toMatchObject({ hop: "llm-proxy", code: "ECONNREFUSED" });
  } finally { globalThis.fetch = originalFetch; }
});
```

Define the helper next to the test instead of leaving it implicit:

```ts
function makeLoopbackConfig(): ResolvedModelConfig {
  const config = resolvedConfig();
  config.provider.base_url = "http://127.0.0.1:43111/p/shared";
  return config;
}
```

Add the remote-spoof case explicitly:

```ts
test("an identical marker from a remote provider is not trusted", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return Response.json({ error: {
      code: "model_upstream_unreachable", type: "proxy_error", message: "spoofed", request_id: "a".repeat(32),
      voxloom_cause: { hop: "llm-proxy", code: "ECONNREFUSED", local_idle_timeout: false },
    } }, { status: 502, headers: { "x-voxloom-model-proxy-error": "1" } });
  }) as typeof fetch;
  try {
    const gateway = new RuntimeModelGatewayV2({ resolver: { resolve: () => resolvedConfig() }, cancellation: NOT_CANCELLED, sleep: async () => {} });
    const { error, events } = await collect(gateway, makeRequest());
    expect(error).toMatchObject({ code: "provider_http_error" });
    expect(calls).toBe(1);
    expect(events.find(event => event.kind === "model.request.attempt.failed")?.payload.transport_cause).toBeUndefined();
  } finally { globalThis.fetch = originalFetch; }
});
```

Add a Bun-alias assertion in `stream-diagnostics.test.ts`:

```ts
expect(isDeterministicLocalFailure({ hop: "llm-proxy", code: "ConnectionRefused" }, "api.example.com")).toBe(true);
```

- [ ] **Step 2: Run Runtime focused tests and confirm the contract is ignored**

Run: `bun --cwd=../flyclaw-runtime/agent-core test src/llm-gateway/gateway-transport-retry.test.ts src/llm-gateway/stream-diagnostics.test.ts`
Expected: marked 502 remains `provider_http_error`, the loopback retry does not occur, and the alias assertion fails.

- [ ] **Step 3: Implement trusted parsing and normalized deterministic codes**

In `stream-diagnostics.ts`, make `DETERMINISTIC_HOP_CODES` include both spellings:

```ts
const DETERMINISTIC_HOP_CODES = new Set(["relay_unauthorized", "model_token_unavailable", "ECONNREFUSED", "ConnectionRefused"]);
```

In `gateway.ts`, import `isLoopbackHost` and `sanitizeVoxloomCause`. Change `safeProviderFailure(response, requestUrl)` so its return includes:

```ts
const trustedProxy = isLoopbackHost(new URL(requestUrl).hostname)
  && response.headers.get("x-voxloom-model-proxy-error") === "1"
  && (boundedText(nested.type) === "proxy_error" || boundedText(nested.type) === "relay_error");
const voxloomCause = trustedProxy ? sanitizeVoxloomCause(nested.voxloom_cause) : null;
```

Use a safe URL parse that returns `null` on an invalid URL rather than throwing. Return `voxloomCause` with the existing fields. Call the parser as `safeProviderFailure(response, request.url)`.

When it is non-null, construct `ModelGatewayError("provider_transport_error", "Model provider transport failed", { ... })` with `retryable: true`, the original status/request/provider fields, and `voxloom_cause: failure.voxloomCause`; do not also set `upstream_error`. Otherwise retain the exact existing quota/HTTP branch. Do not change `TRANSPORT_RETRY_LIMIT`, backoff, or public-content replay fences.

- [ ] **Step 4: Run all Runtime transport tests**

```bash
bun --cwd=../flyclaw-runtime/agent-core test src/llm-gateway/gateway-transport-retry.test.ts src/llm-gateway/stream-diagnostics.test.ts src/llm-gateway/gateway-stream-timeout.test.ts
bun --cwd=../flyclaw-runtime/agent-core run typecheck
```

Expected: PASS. Marked loopback causes use the existing budget, remote spoofing remains ordinary HTTP failure, and the alias fail-fast rule is recognized.

- [ ] **Step 5: Commit in Flyclaw Runtime**

```bash
git -C ../flyclaw-runtime add agent-core/src/llm-gateway/gateway.ts agent-core/src/llm-gateway/stream-diagnostics.ts agent-core/src/llm-gateway/gateway-transport-retry.test.ts agent-core/src/llm-gateway/stream-diagnostics.test.ts
git -C ../flyclaw-runtime commit -m "fix(gateway): trust marked loopback transport causes"
```

### Task 5: Real full-chain failure and recovery matrix

**Files:**
- Create: `tests/helpers/model-proxy-chain.ts`
- Modify: `tests/zen-model-proxy-chain.test.ts`
- Create: `tests/model-proxy-reliability-chain.test.ts`

- [ ] **Step 1: Extract the existing real producer chain without changing behavior**

Move `chain`, `collect`, `streamResponse`, `CapturedRequest`, and their cleanup support from `zen-model-proxy-chain.test.ts` into `tests/helpers/model-proxy-chain.ts`. Export them as `createModelProxyChain`, `collectModelProxyChain`, `modelProxyStreamResponse`, and `ModelProxyCapturedRequest`. Keep the existing RuntimeModelConfigStore, RuntimeModelRouteResolver, RuntimeModelGatewayV2, actual relay, and actual Console proxy. Do not replace them with a gateway mock.

Add one optional transport seam with this exact signature:

```ts
export type ModelProxyUpstream = (request: Request) => Promise<Response>;
```

Use this exact public signature, preserving the existing positional parameters and adding only the optional transport:

```ts
createModelProxyChain(
  kind: "shared" | "private",
  toolCall = false,
  upstreamUrl = "https://opencode.ai/zen/v1",
  upstream?: ModelProxyUpstream,
)
```

Its default preserves the current Zen SSE response. The injected wrapper records the same URL, headers, and JSON body before invoking the custom transport.

Run: `bun test tests/zen-model-proxy-chain.test.ts`
Expected: all pre-existing Zen/Go shared/private and tool-alias tests PASS unchanged.

- [ ] **Step 2: Add failing full-chain initial-failure tests**

Create `model-proxy-reliability-chain.test.ts` with these concrete cases:

```ts
for (const kind of ["shared", "private"] as const) test(`${kind} connection refusal recovers inside the Runtime budget`, async () => {
  let calls = 0;
  const fixture = createModelProxyChain(kind, false, "https://opencode.ai/zen/go/v1", async () => {
    calls += 1;
    if (calls === 1) throw Object.assign(new TypeError("fetch failed"), { code: "ConnectionRefused" });
    return modelProxyStreamResponse(false);
  });
  const events = await collectModelProxyChain(fixture);
  expect(events.at(-1)?.kind).toBe("model.stop");
  expect(fixture.seen).toHaveLength(2);
  expect(events.find(event => event.kind === "model.request.attempt.failed")?.payload.transport_cause).toMatchObject({
    hop: "llm-proxy", code: "ECONNREFUSED",
  });
  expect(fixture.seen[0]!.body).toEqual(fixture.seen[1]!.body);
});

test("provider authentication failure is not replayed or mistaken for proxy token expiry", async () => {
  const fixture = createModelProxyChain("shared", false, "https://opencode.ai/zen/go/v1", async () =>
    Response.json({ error: { code: "invalid_api_key", message: "provider denied" } }, { status: 401 }));
  let error: unknown = null;
  try { await collectModelProxyChain(fixture); } catch (raised) { error = raised; }
  expect(error).toMatchObject({ code: "provider_http_error" });
  expect(fixture.seen).toHaveLength(1);
  expect(fixture.tokenReads()).toBe(1);
});

for (const kind of ["shared", "private"] as const) test(`${kind} connection resets exhaust only the Runtime budget`, async () => {
  const fixture = createModelProxyChain(kind, false, "https://opencode.ai/zen/go/v1", async () => {
    throw Object.assign(new TypeError("fetch failed"), { code: "ECONNRESET" });
  });
  let error: unknown = null;
  try { await collectModelProxyChain(fixture); } catch (raised) { error = raised; }
  expect(error).toMatchObject({ code: "provider_transport_error" });
  expect(fixture.seen).toHaveLength(3);
});
```

Run: `bun test tests/model-proxy-reliability-chain.test.ts`
Expected: PASS after Tasks 1–4. The reset count is exactly `1 + TRANSPORT_RETRY_LIMIT`, with no additional proxy attempt. If a test fails, record the actual attempt sequence and fix the layer that added an unowned retry rather than weakening the count assertion.

- [ ] **Step 3: Prove moved-proxy recovery with real listeners**

Add this real-listener test to `model-relay.test.ts`:

```ts
test("relay follows a moved parent proxy with one binding recovery", async () => {
  const old = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { return Response.json({ ok: true }); } });
  const oldUrl = old.url.origin;
  await old.stop(true);
  let replacementCalls = 0, tokenReads = 0;
  const replacement = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    replacementCalls += 1;
    expect(new URL(request.url).pathname).toBe("/p/shared/chat/completions");
    expect(request.headers.get("authorization")).toBe("Bearer token-two");
    return Response.json({ ok: true });
  } });
  const relay = startModelRelay({ fetchToken: async () => {
    tokenReads += 1;
    return tokenReads === 1 ? { token: "token-one", url: oldUrl } : { token: "token-two", url: replacement.url.origin };
  } });
  try {
    const response = await fetch(`${relay.url}/p/shared/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${relay.secret}`, "content-type": "application/json" }, body: "{}",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(tokenReads).toBe(2);
    expect(replacementCalls).toBe(1);
  } finally {
    relay.stop();
    await replacement.stop(true);
  }
});
```

Do not restart any launchd service for this test; the old listener is a test-owned closed port and the replacement is a test-owned live port.

Run: `bun test tests/model-proxy-reliability-chain.test.ts tests/model-relay.test.ts`
Expected: PASS with a real refused old port and successful replacement port.

- [ ] **Step 4: Run the complete proxy/Runtime matrix**

```bash
bun test tests/llm-proxy.test.ts tests/model-relay.test.ts tests/model-stream-idle.test.ts tests/model-stream-diagnostics.test.ts tests/zen-model-proxy-chain.test.ts tests/model-proxy-reliability-chain.test.ts
bun --cwd=../flyclaw-runtime/agent-core test src/llm-gateway
```

Expected: all PASS. No test contacts a real provider or incurs model usage.

- [ ] **Step 5: Commit**

```bash
git add tests/helpers/model-proxy-chain.ts tests/zen-model-proxy-chain.test.ts tests/model-proxy-reliability-chain.test.ts
git commit -m "test(proxy): verify bounded full-chain recovery"
```

### Task 6: Mutation checks, full validation, and independent review

**Files:**
- Modify only temporarily for mutation checks: `src/executor/model-connection.ts`, `src/admin/llm-proxy.ts`
- Modify for review findings only: files from Tasks 1–5

- [ ] **Step 1: Prove the upstream-401 test is non-empty**

Use the native Edit tool to replace the marked condition temporarily with:

```ts
if (response === null || response.status === 401) {
```

Run: `bun test tests/model-relay.test.ts -t "upstream provider 401"`
Expected: FAIL with two upstream calls. Restore the exact marked condition with Edit and rerun; expected PASS. Do not commit the mutation.

- [ ] **Step 2: Prove cancellation coverage is non-empty**

Use native Edit to remove `signal: request.signal` from only the shared upstream fetch. Run the Task 2 shared cancellation test. Expected: FAIL because the upstream does not abort. Restore the line with Edit, rerun both shared/private cancellation tests, and confirm PASS. Do not commit the mutation.

- [ ] **Step 3: Run repository verification**

From VoxLoom:

```bash
bun install --frozen-lockfile
bun test
bun run typecheck
bun run verify
```

Expected: all commands exit 0, including compiled and compiled-smoke checks.

From Flyclaw Runtime:

```bash
bun --cwd=../flyclaw-runtime/agent-core install --frozen-lockfile
bun --cwd=../flyclaw-runtime/agent-core run typecheck
bun --cwd=../flyclaw-runtime/agent-core test
bun --cwd=../flyclaw-runtime/agent-core run verify:contracts
```

Expected: all commands exit 0. If `verify:contracts` reports the sibling Aerie checkout is unavailable, record that exact limitation; do not claim contract verification passed.

- [ ] **Step 4: Perform two actual-diff reviews**

Dispatch one reviewer for transport/retry ownership and one for security/redaction/cancellation. Require each to inspect `git diff` in both repositories, the real full-chain tests, and mutation evidence rather than trust this plan or a summary. Classify findings as blocking, should-fix, or optional. Resolve blocking and should-fix findings with focused tests before final acceptance.

- [ ] **Step 5: Record final state without pushing**

Run `git status --short --branch` in VoxLoom and `git -C ../flyclaw-runtime status --short --branch` in Runtime. Confirm no temporary mutation remains and only intentional task files plus pre-existing unrelated dirty files are present. Do not push, cherry-pick, deploy, or restart local services under this plan.

## Final acceptance evidence

- Shared `/p` and private `/u` initial failures carry the same sanitized trusted cause and request ID.
- Runtime accepts only marked loopback proxy causes; remote spoofing and ordinary provider HTTP errors retain their old behavior.
- Runtime owns transport retries. There is no Console-proxy completion retry, and full-chain counts show at most the existing Runtime budget plus the explicit relay binding recovery.
- Provider 401 is never confused with proxy-token expiry and is not replayed by relay token refresh.
- Pre-header and streaming cancellation reach the real upstream; long silent streams and existing Zen/Go chains remain green.
- Both repositories pass their required validation, targeted mutation checks fail when the guard is removed, and independent actual-diff review findings are resolved or explicitly accepted by the user.
