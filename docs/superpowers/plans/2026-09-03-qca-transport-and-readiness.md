# QCA Transport and Readiness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give VoxLoom a verified, tested HTTPS client for Qoder Cloud Agents plus a strict readiness probe surfaced through `voxloom doctor`, and resolve the REST wire format that the rest of the QCA delegate work depends on.

**Architecture:** A three-layer split inside a new `src/qca/` directory. `wire.ts` holds zod contracts for the platform payloads and nothing else. `http-port.ts` defines an injectable request port so every client test runs without a network. `qca-client.ts` composes them into typed operations and classifies failures as retryable or terminal. `readiness.ts` turns a live probe into a report shaped like the existing `AerieReadinessReport`, which `doctor.ts` already knows how to render.

**Tech Stack:** Bun, TypeScript with `exactOptionalPropertyTypes`, zod 3.25.76, `bun:test`, bun:sqlite (unchanged by this plan).

**Spec:** `docs/superpowers/specs/2026-09-03-voxloom-qca-remote-delegate-design.md` (commit `a8f778e`), sections 3, 5, 10, 11.

> ## STATUS — this is a record of intent, not of what shipped
>
> Plan 1 is implemented. Read the code and the spec for truth; read this for the
> reasoning that produced them. Validity differs per task:
>
> | Task | Status |
> | --- | --- |
> | 1 — config and credentials | **Shipped**, then hardened twice. The snippet below was already replaced during execution — see the `normalizeQcaEndpoint` block, which rejects userinfo, query and fragment and rebuilds from `origin` plus `pathname`. |
> | 2 — discovery probe | **Superseded, never executed.** The wire format was read from `shared/ts/qcaClient.ts` in the `qca-workshop` repository instead, which is stronger evidence than a probe. Three narrow questions survive. |
> | 3, 4, 5 — wire, port, client | **Superseded.** Their code came from the Qoder desktop MCP connector's schemas, which reshape payloads. Spec sections 3.2 to 3.4 hold the verified REST contract. Specifics below. |
> | 6 — readiness | **Shipped**, written against the real client API rather than this document. |
> | 7 — doctor | **Shipped.** |
> | 8 — full verification | **Not passed.** `bun test`, `tsc --noEmit` and `compile` are green; `smoke:compiled` refuses because `../flyclaw-runtime` has uncommitted work and provenance requires a clean runtime tree. |
>
> What Tasks 3 to 5 got wrong, kept visible rather than quietly revised:
>
> - **Collection envelope.** They parse `{ items, first_id, last_id, has_more }`. REST returns `{ data: [...] }`.
> - **Terminal detection.** `isTerminalStatus` tests session *status* strings. A turn ends on one of three *event names*: `session.status_idle`, `session.status_terminated`, `session.error`.
> - **Session creation.** They send `agent: { id, type: "agent", version }`. REST takes `agent` as a plain id string and `environment_id` is optional. Whether the object form is accepted at all is still unverified, which is why spec decision 10's version pinning was downgraded to post-hoc detection.
> - **Missing entirely: SSE framing.** No heartbeat filtering, no comment-line handling, no fallback from a missing `event:` name to `data.type`. All three are required and all three shipped.
> - **Error envelope.** They report only an HTTP status. REST returns `{ request_id, error: { type, message } }`, and both fields are server-generated and safe to surface.
>
> Remaining work is sequenced in
> `docs/superpowers/plans/2026-09-03-qca-closeout-and-remaining-plans.md`.

**This is Plan 1 of 3.** It deliberately excludes the Agent kind, the storage migration, the executor, the router change, the intake route, and attribution. Those depend on the wire format Task 2 discovers.

- Plan 1 (this document): transport, credentials, readiness, doctor. Deliverable — `voxloom doctor` reports the remote plane, and `bun scripts/qca-probe.ts` completes a real session round-trip.
- Plan 2: `kind: "qca"` Agent, workspace schema migration for `delegate` and the widened `executor_kind`, three-way `CodingTaskExecutorRouter`, `QcaTaskExecutor`, `CodingTaskDelegated`. Deliverable — a hand-created remote task runs end to end.
- Plan 3: `remote_delegate` intake route, roster, guards, attribution in the three render sites, conversation attribution chain. Deliverable — a group message produces a signed delegated answer.

---

## Conventions this codebase enforces

Read these before writing code. Violating them produces compile errors or review churn.

1. **`exactOptionalPropertyTypes` is on.** Never assign `undefined` to an optional property. Build objects with spread guards:
   ```ts
   const value = { required: 1, ...(maybe === undefined ? {} : { maybe }) };
   ```
2. **Private class members use `#`,** not `private`. See `src/aerie/aerie-coding-runtime.ts:154-159`.
3. **Ports are injected for testability.** `AerieCodingRuntime` takes an `AerieProcessPort` so `tests/aerie-coding-runtime.test.ts` never spawns a process. Do the same with HTTP.
4. **Imports use explicit `.ts` extensions.** See any file in `src/`.
5. **Tests use `bun:test`** with `import { describe, expect, test } from "bun:test";`.
6. **Default to no comments.** Add one only when the reason is non-obvious.
7. **Errors are thrown with plain sentences,** lowercase-start, no trailing period. See `throw new Error("coding task workspace authority changed after admission")`.

---

## File Structure

| File | Responsibility |
| --- | --- |
| Create `src/qca/wire.ts` | zod schemas and inferred types for every platform payload this plan touches. No I/O, no policy. |
| Create `src/qca/http-port.ts` | `QcaHttpPort` interface, its request/response shapes, and the real `fetch`-backed implementation. |
| Create `src/qca/qca-client.ts` | `QcaClient` with typed operations and `QcaRequestError` carrying `retryable`. |
| Create `src/qca/readiness.ts` | `QcaReadinessReport` and `inspectQcaReadiness`. |
| Modify `src/config/paths.ts` | Add `qcaEndpoint` to `VoxLoomPaths`. |
| Modify `src/secrets/credential-store.ts` | Add `readInjectedQcaPat` and include it in `redactionSecrets`. |
| Modify `src/doctor.ts` | Add `qca` to `DoctorReport` and populate it in `runDoctor`. |
| Create `scripts/qca-probe.ts` | Discovery and live round-trip script. Resolves spec section 3.3. |
| Create `tests/qca-wire.test.ts` | Contract parsing, including the recorded probe event sequence. |
| Create `tests/qca-client.test.ts` | Client behavior against a fake port. |
| Create `tests/qca-readiness.test.ts` | Readiness states. |

---

## Task 1: Configuration and credential plumbing

**Files:**
- Modify: `src/config/paths.ts`
- Modify: `src/secrets/credential-store.ts:245-253` (add alongside the other injected-secret readers)
- Test: `tests/qca-config.test.ts` (create)

- [ ] **Step 1: Write the failing test**

Create `tests/qca-config.test.ts`:

```ts
import { describe, expect, test } from "bun:test";

import { resolvePaths } from "../src/config/paths.ts";
import { readInjectedQcaPat } from "../src/secrets/credential-store.ts";

describe("QCA configuration", () => {
  test("an absent endpoint leaves the remote plane unconfigured", () => {
    const paths = resolvePaths("/tmp/voxloom-qca-test", {});
    expect(paths.qcaEndpoint).toBe("");
  });

  test("an endpoint is normalized without a trailing slash", () => {
    const paths = resolvePaths("/tmp/voxloom-qca-test", {
      VOXLOOM_QCA_ENDPOINT: "https://example.invalid/api/v1/  ",
    });
    expect(paths.qcaEndpoint).toBe("https://example.invalid/api/v1");
  });

  test("a non-HTTPS endpoint is rejected", () => {
    expect(() =>
      resolvePaths("/tmp/voxloom-qca-test", {
        VOXLOOM_QCA_ENDPOINT: "http://example.invalid",
      })
    ).toThrow("VOXLOOM_QCA_ENDPOINT must be an https URL");
  });

  test("the token is read from the environment and trimmed", () => {
    expect(readInjectedQcaPat({ VOXLOOM_QCA_PAT: "  pt-abc  " })).toBe("pt-abc");
    expect(readInjectedQcaPat({})).toBeNull();
    expect(readInjectedQcaPat({ VOXLOOM_QCA_PAT: "   " })).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/qca-config.test.ts`
Expected: FAIL — `readInjectedQcaPat` is not exported, and `qcaEndpoint` does not exist on `VoxLoomPaths`.

- [ ] **Step 3: Add the endpoint to `VoxLoomPaths`**

In `src/config/paths.ts`, add the field to the interface after `aerieDataDir`:

```ts
export interface VoxLoomPaths {
  root: string;
  registryDb: string;
  credentialsFile: string;
  runtimeDataDir: string;
  runtimePackDir: string;
  workspacesDir: string;
  resourceWorkspacesDir: string;
  receiptsDir: string;
  codingExecutor: "aerie" | "runtime";
  aerieBinary: string;
  aerieDataDir: string;
  qcaEndpoint: string;
}
```

Inside `resolvePaths`, after the `configuredAerieData` line, add a call to a
non-exported module-level helper. A prefix check on `https://` is not sufficient:
`"https://"` passes it, and then stripping trailing slashes yields `"https:"`, so
`resolvePaths` would return a value that fails its own validation. Parse instead,
and strip only after validation succeeds:

```ts
  const qcaEndpoint = normalizeQcaEndpoint(environment.VOXLOOM_QCA_ENDPOINT);
```

```ts
function normalizeQcaEndpoint(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("VOXLOOM_QCA_ENDPOINT must be an https URL");
  }
  // Userinfo is rejected because redaction never sees it, so the password would print in cleartext.
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error("VOXLOOM_QCA_ENDPOINT must be an https URL");
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/u, "")}`;
}
```

Three details are load-bearing:

- **Userinfo is rejected** because `paths.qcaEndpoint` reaches `doctor` output in Task 7, and a password embedded in the URL is not in `redactionSecrets()`, so it would print in cleartext.
- **A query or fragment is rejected** because this value is a base URL that later code joins paths onto; `https://host/?q=1` plus `/agents` yields nonsense.
- **The result is rebuilt from `origin` plus `pathname`**, not from `href`. `origin` structurally cannot contain userinfo, path, query, or fragment, so the trailing-slash strip can only ever touch the path. Stripping `href` instead would eat a slash from inside a query value or fragment.

There is deliberately no `hostname === ""` check: `https:` is a WHATWG special scheme, so an empty host always fails inside `new URL()` and never reaches a successful parse.

Stripping the path rather than the raw string also means the stored value is canonically
serialized, so `"HTTPS://example.invalid"` is accepted and normalized rather than
rejected on case. Add `qcaEndpoint,` to the returned object.

- [ ] **Step 4: Add the token reader**

In `src/secrets/credential-store.ts`, add after `readInjectedFeishuSecret` (line 253):

```ts
export function readInjectedQcaPat(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const value = environment.VOXLOOM_QCA_PAT?.trim();
  return value ? value : null;
}
```

- [ ] **Step 5: Include the token in redaction**

In `src/secrets/credential-store.ts`, extend `redactionSecrets` (line 236) so the token can never reach a log line, a card, or a task result:

```ts
  redactionSecrets(): string[] {
    return [...new Set([
      ...Object.values(this.read().values).map((item) => item.value.trim()),
      readInjectedDingTalkSecret() ?? "",
      readInjectedFeishuSecret() ?? "",
      readInjectedQcaPat() ?? "",
    ].filter(Boolean))];
  }
```

- [ ] **Step 6: Run tests to verify they pass**

Add seven further cases to `tests/qca-config.test.ts` covering what a prefix check
could not express: a bare `"https://"` and a non-URL string are both rejected;
multiple trailing slashes are stripped, which exercises the `+` in the strip
pattern; an uppercase scheme is accepted and normalized; userinfo is rejected both
with and without a password; a query string is rejected; a fragment is rejected; a
non-default port survives, which became load-bearing once the result is rebuilt
from `origin`; and a plain path such as `https://e.invalid/api/v1` passes through
untouched.

Run: `bun test tests/qca-config.test.ts`
Expected: PASS, 11 tests.

- [ ] **Step 7: Run typecheck**

Run: `bun run typecheck`
Expected: exit 0. If `VoxLoomPaths` is constructed anywhere else in the repo, the compiler names the file; add `qcaEndpoint: ""` there.

- [ ] **Step 8: Commit**

```bash
git add src/config/paths.ts src/secrets/credential-store.ts tests/qca-config.test.ts
git commit -m "feat: configure the Qoder Cloud Agents endpoint and token"
```

---

## Task 2: Discovery probe that resolves the unverified wire format

This task exists because spec section 3.3 records that the REST base URL, the
authentication header, the payload envelopes, and the existence of a server-sent
event stream have **no evidence**. Every later task depends on the answers. The
probe is a permanent operator tool, not scaffolding.

**Files:**
- Create: `scripts/qca-probe.ts`

- [ ] **Step 1: Write the probe**

Create `scripts/qca-probe.ts`:

```ts
import { readInjectedQcaPat } from "../src/secrets/credential-store.ts";

const AUTH_CANDIDATES = [
  (token: string) => ({ authorization: `Bearer ${token}` }),
  (token: string) => ({ authorization: token }),
  (token: string) => ({ "x-qoder-pat": token }),
] as const;

interface Attempt {
  header: string;
  status: number;
  body: string;
}

async function attempt(
  endpoint: string,
  headers: Record<string, string>,
): Promise<Attempt> {
  const response = await fetch(`${endpoint}/environments`, {
    method: "GET",
    headers: { accept: "application/json", ...headers },
  });
  const body = await response.text();
  return {
    header: Object.keys(headers).join(","),
    status: response.status,
    body: body.slice(0, 2_000),
  };
}

function requireEndpoint(): string {
  const endpoint = (process.env.VOXLOOM_QCA_ENDPOINT ?? "").trim().replace(/\/+$/u, "");
  if (!endpoint.startsWith("https://")) {
    throw new Error("set VOXLOOM_QCA_ENDPOINT to the https REST base URL");
  }
  return endpoint;
}

async function main(): Promise<void> {
  const endpoint = requireEndpoint();
  const token = readInjectedQcaPat();
  if (token === null) throw new Error("set VOXLOOM_QCA_PAT to a personal access token");

  console.log(`endpoint: ${endpoint}`);
  let working: Record<string, string> | null = null;
  for (const build of AUTH_CANDIDATES) {
    const headers = build(token) as Record<string, string>;
    const result = await attempt(endpoint, headers);
    console.log(`auth ${result.header}: HTTP ${result.status}`);
    if (result.status === 200) {
      working = headers;
      console.log(`envelope: ${result.body}`);
      break;
    }
    console.log(`  body: ${result.body}`);
  }
  if (working === null) throw new Error("no candidate authentication header was accepted");

  const agentId = (process.env.VOXLOOM_QCA_PROBE_AGENT ?? "").trim();
  const environmentId = (process.env.VOXLOOM_QCA_PROBE_ENV ?? "").trim();
  if (agentId === "" || environmentId === "") {
    console.log("set VOXLOOM_QCA_PROBE_AGENT and VOXLOOM_QCA_PROBE_ENV to run the session probe");
    return;
  }

  const created = await fetch(`${endpoint}/sessions`, {
    method: "POST",
    headers: { ...working, accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      agent: { id: agentId, type: "agent", version: 1 },
      environment_id: environmentId,
      metadata: { voxloom_probe: "1" },
      title: "voxloom-qca-probe",
    }),
  });
  const createdBody = await created.text();
  console.log(`POST /sessions: HTTP ${created.status}`);
  console.log(createdBody.slice(0, 4_000));
  if (created.status !== 200 && created.status !== 201) return;
  const sessionId = String(
    (JSON.parse(createdBody) as { item?: { id?: unknown } }).item?.id ?? "",
  );
  if (sessionId === "") throw new Error("session creation response has no item.id");

  const sent = await fetch(`${endpoint}/sessions/${sessionId}/events`, {
    method: "POST",
    headers: { ...working, accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      events: [{ type: "user.message", content: [{ type: "text", text: "reply with OK" }] }],
    }),
  });
  console.log(`POST /sessions/{id}/events: HTTP ${sent.status}`);
  console.log((await sent.text()).slice(0, 2_000));

  const stream = await fetch(`${endpoint}/sessions/${sessionId}/events/stream`, {
    method: "GET",
    headers: { ...working, accept: "text/event-stream" },
  });
  console.log(`GET events/stream: HTTP ${stream.status}`);
  console.log(`  content-type: ${stream.headers.get("content-type") ?? "(none)"}`);
  await stream.body?.cancel();

  const listed = await fetch(
    `${endpoint}/sessions/${sessionId}/events?limit=100&order=asc`,
    { method: "GET", headers: { ...working, accept: "application/json" } },
  );
  console.log(`GET events: HTTP ${listed.status}`);
  console.log((await listed.text()).slice(0, 8_000));
  console.log(`\nprobe session: ${sessionId}`);
}

await main();
```

- [ ] **Step 2: Run the probe**

Run:
```bash
VOXLOOM_QCA_ENDPOINT='<base url>' \
VOXLOOM_QCA_PAT='<token>' \
VOXLOOM_QCA_PROBE_AGENT='agent_00o8tennlspa8gg24bn9' \
VOXLOOM_QCA_PROBE_ENV='env_00o8t90v62cxtaibrvv3' \
bun scripts/qca-probe.ts
```

Expected: one `auth ...: HTTP 200` line, a printed collection envelope, `HTTP 200`
or `201` from `POST /sessions`, and a printed event list ending in
`session.status_idle`.

If every candidate header returns 401, stop. The endpoint or the token is wrong,
and no later task can proceed. Report the statuses and bodies rather than
guessing another header.

- [ ] **Step 3: Record the findings in the spec**

Move each item from section 3.3 of
`docs/superpowers/specs/2026-09-03-voxloom-qca-remote-delegate-design.md` into
section 3.1, replacing the placeholder wording with the observed base URL shape,
the accepted header name, the envelope keys, and whether the stream returned
`text/event-stream`. If the stream is unavailable, state that the client polls.

- [ ] **Step 4: Commit**

```bash
git add scripts/qca-probe.ts docs/superpowers/specs/2026-09-03-voxloom-qca-remote-delegate-design.md
git commit -m "feat: add a QCA endpoint discovery probe and record its findings"
```

---

## Task 3: Wire contracts

The schemas below encode the resource model confirmed in spec sections 3.1 and
3.2. If Task 2 showed the REST envelope differs from the connector envelope,
adjust these schemas to match what Task 2 printed — that is a correction, not a
redesign, and it is confined to this one file.

**Files:**
- Create: `src/qca/wire.ts`
- Test: `tests/qca-wire.test.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/qca-wire.test.ts`:

```ts
import { describe, expect, test } from "bun:test";

import {
  isTerminalStatus,
  parseSessionEnvelope,
  parseSessionEventCollection,
  qcaAgentIdSchema,
  qcaEnvironmentIdSchema,
  qcaSessionIdSchema,
  readTextContent,
} from "../src/qca/wire.ts";

const PROBE_EVENTS = {
  items: [
    { id: "evt_1", type: "session.status_running", processed_at: "2026-09-03T04:25:56.961837293Z" },
    {
      id: "evt_2",
      type: "session.thread_status_running",
      processed_at: "2026-09-03T04:25:56.961837293Z",
      session_thread_id: "sthr_1",
    },
    {
      id: "evt_3",
      type: "user.message",
      processed_at: "2026-09-03T04:25:56.961837293Z",
      payload: { content: [{ type: "text", text: "probe" }] },
    },
    { id: "evt_4", type: "span.model_request_start", processed_at: "2026-09-03T04:25:57.003537451Z" },
    { id: "evt_5", type: "agent.thinking", processed_at: "2026-09-03T04:26:02.577419Z" },
    { id: "evt_6", type: "agent.tool_use", processed_at: "2026-09-03T04:26:02.643172Z" },
    {
      id: "evt_7",
      type: "agent.tool_result",
      processed_at: "2026-09-03T04:26:03.407818Z",
      payload: { content: [{ type: "text", text: "200" }], is_error: false, tool_use_id: "evt_6" },
    },
    {
      id: "evt_8",
      type: "agent.message",
      processed_at: "2026-09-03T04:26:10.115456Z",
      payload: { content: [{ type: "text", text: "final answer" }] },
    },
    { id: "evt_9", type: "session.thread_status_idle", processed_at: "2026-09-03T04:26:10.115456Z" },
    { id: "evt_10", type: "session.status_idle", processed_at: "2026-09-03T04:26:10.115456Z" },
  ],
  first_id: "evt_1",
  last_id: "evt_10",
  has_more: false,
};

describe("QCA wire contracts", () => {
  test("identifier schemas accept real prefixes and reject others", () => {
    expect(qcaAgentIdSchema.parse("agent_00o8tennlspa8gg24bn9")).toBe("agent_00o8tennlspa8gg24bn9");
    expect(qcaEnvironmentIdSchema.parse("env_00o8t90v62cxtaibrvv3")).toBe("env_00o8t90v62cxtaibrvv3");
    expect(qcaSessionIdSchema.parse("sess_00oavddqqlxq8xzqrxqx")).toBe("sess_00oavddqqlxq8xzqrxqx");
    expect(() => qcaSessionIdSchema.parse("agent_00o8tennlspa8gg24bn9")).toThrow();
  });

  test("a session envelope yields the identifier, status and pinned agent version", () => {
    const session = parseSessionEnvelope({
      item: {
        id: "sess_00oavddqqlxq8xzqrxqx",
        type: "session",
        status: "idle",
        environment_id: "env_00o8t90v62cxtaibrvv3",
        agent: { id: "agent_00o8tennlspa8gg24bn9", type: "agent", version: 1 },
        metadata: { voxloom_task_id: "task-1" },
      },
    });
    expect(session.id).toBe("sess_00oavddqqlxq8xzqrxqx");
    expect(session.status).toBe("idle");
    expect(session.agent.version).toBe(1);
    expect(session.metadata.voxloom_task_id).toBe("task-1");
  });

  test("the probe event sequence parses and preserves record order", () => {
    const collection = parseSessionEventCollection(PROBE_EVENTS);
    expect(collection.items).toHaveLength(10);
    expect(collection.items.map((item) => item.id)[0]).toBe("evt_1");
    expect(collection.lastId).toBe("evt_10");
    expect(collection.hasMore).toBe(false);
  });

  test("only session.status_idle and the failure statuses are terminal", () => {
    expect(isTerminalStatus("idle")).toBe(true);
    expect(isTerminalStatus("failed")).toBe(true);
    expect(isTerminalStatus("cancelled")).toBe(true);
    expect(isTerminalStatus("running")).toBe(false);
  });

  test("an event without a payload still parses", () => {
    const collection = parseSessionEventCollection({
      items: [{ id: "evt_1", type: "agent.thinking", processed_at: "2026-09-03T04:00:00Z" }],
      has_more: false,
    });
    expect(collection.items[0]?.payload).toEqual({});
  });

  test("text content is extracted from an agent.message payload", () => {
    const collection = parseSessionEventCollection(PROBE_EVENTS);
    const answer = collection.items.find((item) => item.type === "agent.message");
    expect(readTextContent(answer!.payload)).toBe("final answer");
  });

  test("text blocks are concatenated and non-text blocks are skipped", () => {
    expect(readTextContent({
      content: [
        { type: "text", text: "first " },
        { type: "image", source: { type: "url", url: "https://example.invalid/a.png" } },
        { type: "text", text: "second" },
      ],
    })).toBe("first second");
  });

  test("a payload with no usable content yields an empty string", () => {
    expect(readTextContent({})).toBe("");
    expect(readTextContent({ content: [] })).toBe("");
    expect(readTextContent({ content: "not an array" })).toBe("");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/qca-wire.test.ts`
Expected: FAIL — cannot resolve module `../src/qca/wire.ts`.

- [ ] **Step 3: Write the contracts**

Create `src/qca/wire.ts`:

```ts
import { z } from "zod";

const prefixedId = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[A-Za-z0-9_-]{1,120}$`, "u"));

export const qcaAgentIdSchema = prefixedId("agent");
export const qcaEnvironmentIdSchema = prefixedId("env");
export const qcaSessionIdSchema = prefixedId("sess");
export const qcaThreadIdSchema = prefixedId("sthr");

export const QCA_TERMINAL_STATUSES = new Set(["idle", "failed", "cancelled", "expired"]);

export function isTerminalStatus(status: string): boolean {
  return QCA_TERMINAL_STATUSES.has(status);
}

const textBlockSchema = z.object({ type: z.literal("text"), text: z.string() });

const contentSchema = z.array(z.unknown()).default([]);

const sessionAgentSchema = z.object({
  id: qcaAgentIdSchema,
  version: z.number().int().min(1),
});

const sessionItemSchema = z.object({
  id: qcaSessionIdSchema,
  status: z.string().min(1),
  environment_id: qcaEnvironmentIdSchema,
  agent: sessionAgentSchema,
  metadata: z.record(z.string()).default({}),
});

const sessionEnvelopeSchema = z.object({ item: sessionItemSchema });

export interface QcaSession {
  id: string;
  status: string;
  environmentId: string;
  agent: { id: string; version: number };
  metadata: Record<string, string>;
}

export function parseSessionEnvelope(input: unknown): QcaSession {
  const parsed = sessionEnvelopeSchema.parse(input).item;
  return {
    id: parsed.id,
    status: parsed.status,
    environmentId: parsed.environment_id,
    agent: { id: parsed.agent.id, version: parsed.agent.version },
    metadata: parsed.metadata,
  };
}

const sessionEventSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  processed_at: z.string().min(1),
  payload: z.record(z.unknown()).default({}),
  session_thread_id: qcaThreadIdSchema.optional(),
});

const sessionEventCollectionSchema = z.object({
  items: z.array(sessionEventSchema).default([]),
  last_id: z.string().min(1).optional(),
  has_more: z.boolean().default(false),
});

export interface QcaSessionEvent {
  id: string;
  type: string;
  processedAt: string;
  payload: Record<string, unknown>;
  threadId: string;
}

export interface QcaSessionEventPage {
  items: QcaSessionEvent[];
  lastId: string;
  hasMore: boolean;
}

export function parseSessionEventCollection(input: unknown): QcaSessionEventPage {
  const parsed = sessionEventCollectionSchema.parse(input);
  return {
    items: parsed.items.map((item) => ({
      id: item.id,
      type: item.type,
      processedAt: item.processed_at,
      payload: item.payload,
      threadId: item.session_thread_id ?? "",
    })),
    lastId: parsed.last_id ?? parsed.items.at(-1)?.id ?? "",
    hasMore: parsed.has_more,
  };
}

/**
 * The platform carries the final answer on `agent.message`. `assistant.message`
 * is not emitted; reading it would silently return nothing.
 */
export function readTextContent(payload: Record<string, unknown>): string {
  const blocks = contentSchema.safeParse(payload["content"]);
  if (!blocks.success) return "";
  return blocks.data
    .flatMap((block) => {
      const text = textBlockSchema.safeParse(block);
      return text.success ? [text.data.text] : [];
    })
    .join("")
    .trim();
}

const environmentCollectionSchema = z.object({
  items: z.array(z.object({ id: qcaEnvironmentIdSchema, name: z.string().default("") })).default([]),
});

const agentCollectionSchema = z.object({
  items: z.array(
    z.object({
      id: qcaAgentIdSchema,
      name: z.string().default(""),
      description: z.string().default(""),
      version: z.number().int().min(1),
    }),
  ).default([]),
});

export interface QcaEnvironmentSummary {
  id: string;
  name: string;
}

export interface QcaAgentSummary {
  id: string;
  name: string;
  description: string;
  version: number;
}

export function parseEnvironmentCollection(input: unknown): QcaEnvironmentSummary[] {
  return environmentCollectionSchema.parse(input).items;
}

export function parseAgentCollection(input: unknown): QcaAgentSummary[] {
  return agentCollectionSchema.parse(input).items;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test tests/qca-wire.test.ts`
Expected: PASS, 8 tests.

- [ ] **Step 5: Commit**

```bash
git add src/qca/wire.ts tests/qca-wire.test.ts
git commit -m "feat: contract the Qoder Cloud Agents session and event payloads"
```

---

## Task 4: HTTP port

**Files:**
- Create: `src/qca/http-port.ts`

- [ ] **Step 1: Write the port and its fetch implementation**

Create `src/qca/http-port.ts`:

```ts
export interface QcaHttpRequest {
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  timeoutMs: number;
}

export interface QcaHttpResponse {
  status: number;
  body: string;
}

export interface QcaHttpPort {
  send(request: QcaHttpRequest): Promise<QcaHttpResponse>;
}

export class FetchQcaHttpPort implements QcaHttpPort {
  readonly #endpoint: string;
  readonly #token: string;

  constructor(options: { endpoint: string; token: string }) {
    if (!options.endpoint.startsWith("https://")) {
      throw new Error("QCA endpoint must be an https URL");
    }
    if (options.token.trim() === "") throw new Error("QCA token is required");
    this.#endpoint = options.endpoint.replace(/\/+$/u, "");
    this.#token = options.token.trim();
  }

  async send(request: QcaHttpRequest): Promise<QcaHttpResponse> {
    const url = new URL(`${this.#endpoint}${request.path}`);
    for (const [key, value] of Object.entries(request.query ?? {})) {
      url.searchParams.set(key, value);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), request.timeoutMs);
    timer.unref?.();
    try {
      const response = await fetch(url, {
        method: request.method,
        signal: controller.signal,
        headers: {
          authorization: `Bearer ${this.#token}`,
          accept: "application/json",
          ...(request.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      });
      return { status: response.status, body: await response.text() };
    } finally {
      clearTimeout(timer);
    }
  }
}
```

If Task 2 showed a header other than `authorization: Bearer <token>`, change it
here. This is the only place the header appears.

The constructor's `https://` guard is a defensive check for a class that can be
constructed with any string. It is not the primary endpoint validation — Task 1's
`normalizeQcaEndpoint` already guarantees `paths.qcaEndpoint` is either empty or a
canonically serialized https URL, so this guard only fires for a caller that
bypasses config.

- [ ] **Step 2: Run typecheck**

Run: `bun run typecheck`
Expected: exit 0.

- [ ] **Step 3: Commit**

```bash
git add src/qca/http-port.ts
git commit -m "feat: add an injectable HTTP port for Qoder Cloud Agents"
```

---

## Task 5: Client operations and retry classification

**Files:**
- Create: `src/qca/qca-client.ts`
- Test: `tests/qca-client.test.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/qca-client.test.ts`:

```ts
import { describe, expect, test } from "bun:test";

import { QcaClient, QcaRequestError } from "../src/qca/qca-client.ts";
import type { QcaHttpPort, QcaHttpRequest, QcaHttpResponse } from "../src/qca/http-port.ts";

class FakePort implements QcaHttpPort {
  readonly requests: QcaHttpRequest[] = [];
  #responses: QcaHttpResponse[];

  constructor(responses: QcaHttpResponse[]) {
    this.#responses = [...responses];
  }

  async send(request: QcaHttpRequest): Promise<QcaHttpResponse> {
    this.requests.push(request);
    const next = this.#responses.shift();
    if (next === undefined) throw new Error("fake port ran out of responses");
    return next;
  }
}

function sessionBody(status: string): string {
  return JSON.stringify({
    item: {
      id: "sess_00oavddqqlxq8xzqrxqx",
      type: "session",
      status,
      environment_id: "env_00o8t90v62cxtaibrvv3",
      agent: { id: "agent_00o8tennlspa8gg24bn9", type: "agent", version: 3 },
      metadata: { voxloom_task_id: "task-1" },
    },
  });
}

describe("QcaClient", () => {
  test("session creation pins the agent version and carries metadata", async () => {
    const port = new FakePort([{ status: 200, body: sessionBody("idle") }]);
    const session = await new QcaClient({ port }).createSession({
      agentId: "agent_00o8tennlspa8gg24bn9",
      agentVersion: 3,
      environmentId: "env_00o8t90v62cxtaibrvv3",
      title: "voxloom task",
      metadata: { voxloom_task_id: "task-1" },
    });
    expect(session.id).toBe("sess_00oavddqqlxq8xzqrxqx");
    const request = port.requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.path).toBe("/sessions");
    expect(request.body).toEqual({
      agent: { id: "agent_00o8tennlspa8gg24bn9", type: "agent", version: 3 },
      environment_id: "env_00o8t90v62cxtaibrvv3",
      metadata: { voxloom_task_id: "task-1" },
      title: "voxloom task",
    });
  });

  test("a zero agent version is refused so a task cannot drift onto latest", async () => {
    const client = new QcaClient({ port: new FakePort([]) });
    await expect(
      client.createSession({
        agentId: "agent_00o8tennlspa8gg24bn9",
        agentVersion: 0,
        environmentId: "env_00o8t90v62cxtaibrvv3",
        title: "t",
        metadata: {},
      }),
    ).rejects.toThrow("QCA agent version must be pinned");
  });

  test("a user message is sent as a text content block", async () => {
    const port = new FakePort([{ status: 200, body: JSON.stringify({ items: [] }) }]);
    await new QcaClient({ port }).sendUserMessage({
      sessionId: "sess_00oavddqqlxq8xzqrxqx",
      text: "analyse this",
    });
    expect(port.requests[0]!.body).toEqual({
      events: [{ type: "user.message", content: [{ type: "text", text: "analyse this" }] }],
    });
  });

  test("an empty message is refused before it reaches the platform", async () => {
    const client = new QcaClient({ port: new FakePort([]) });
    await expect(
      client.sendUserMessage({ sessionId: "sess_00oavddqqlxq8xzqrxqx", text: "   " }),
    ).rejects.toThrow("QCA user message must not be empty");
  });

  test("events are listed forward from a record cursor", async () => {
    const port = new FakePort([{
      status: 200,
      body: JSON.stringify({
        items: [{ id: "evt_2", type: "agent.message", processed_at: "2026-09-03T04:00:00Z" }],
        last_id: "evt_2",
        has_more: false,
      }),
    }]);
    const page = await new QcaClient({ port }).listEvents({
      sessionId: "sess_00oavddqqlxq8xzqrxqx",
      afterId: "evt_1",
    });
    expect(page.lastId).toBe("evt_2");
    expect(port.requests[0]!.query).toEqual({ limit: "100", order: "asc", after_id: "evt_1" });
  });

  test("the cursor is omitted on the first page", async () => {
    const port = new FakePort([{ status: 200, body: JSON.stringify({ items: [] }) }]);
    await new QcaClient({ port }).listEvents({
      sessionId: "sess_00oavddqqlxq8xzqrxqx",
      afterId: "",
    });
    expect(port.requests[0]!.query).toEqual({ limit: "100", order: "asc" });
  });

  test("429 and 5xx are retryable while other 4xx are terminal", async () => {
    for (const status of [429, 500, 502, 503]) {
      const client = new QcaClient({ port: new FakePort([{ status, body: "busy" }]) });
      const error = await client
        .getSession("sess_00oavddqqlxq8xzqrxqx")
        .catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(QcaRequestError);
      expect((error as QcaRequestError).retryable).toBe(true);
    }
    for (const status of [400, 401, 403, 404, 422]) {
      const client = new QcaClient({ port: new FakePort([{ status, body: "no" }]) });
      const error = await client
        .getSession("sess_00oavddqqlxq8xzqrxqx")
        .catch((thrown: unknown) => thrown);
      expect((error as QcaRequestError).retryable).toBe(false);
    }
  });

  test("a transport failure is retryable", async () => {
    const port: QcaHttpPort = {
      async send() {
        throw new Error("connection reset");
      },
    };
    const error = await new QcaClient({ port })
      .getSession("sess_00oavddqqlxq8xzqrxqx")
      .catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(QcaRequestError);
    expect((error as QcaRequestError).retryable).toBe(true);
  });

  test("an unparsable success body is terminal, not retryable", async () => {
    const client = new QcaClient({ port: new FakePort([{ status: 200, body: "not json" }]) });
    const error = await client
      .getSession("sess_00oavddqqlxq8xzqrxqx")
      .catch((thrown: unknown) => thrown);
    expect((error as QcaRequestError).retryable).toBe(false);
  });

  test("cancelling a session posts to the cancel path", async () => {
    const port = new FakePort([{ status: 200, body: sessionBody("cancelled") }]);
    await new QcaClient({ port }).cancelSession("sess_00oavddqqlxq8xzqrxqx");
    expect(port.requests[0]!.method).toBe("POST");
    expect(port.requests[0]!.path).toBe("/sessions/sess_00oavddqqlxq8xzqrxqx/cancel");
  });

  test("the token never appears in an error message", async () => {
    const client = new QcaClient({ port: new FakePort([{ status: 401, body: "Bearer pt-secret rejected" }]) });
    const error = await client
      .getSession("sess_00oavddqqlxq8xzqrxqx")
      .catch((thrown: unknown) => thrown);
    expect((error as Error).message).not.toContain("pt-secret");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/qca-client.test.ts`
Expected: FAIL — cannot resolve module `../src/qca/qca-client.ts`.

- [ ] **Step 3: Write the client**

Create `src/qca/qca-client.ts`:

```ts
import type { QcaHttpPort, QcaHttpRequest } from "./http-port.ts";
import {
  parseAgentCollection,
  parseEnvironmentCollection,
  parseSessionEnvelope,
  parseSessionEventCollection,
  qcaAgentIdSchema,
  qcaEnvironmentIdSchema,
  qcaSessionIdSchema,
  type QcaAgentSummary,
  type QcaEnvironmentSummary,
  type QcaSession,
  type QcaSessionEventPage,
} from "./wire.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const EVENT_PAGE_LIMIT = 100;

export class QcaRequestError extends Error {
  readonly name = "QcaRequestError";

  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface QcaClientOptions {
  port: QcaHttpPort;
  timeoutMs?: number;
}

export class QcaClient {
  readonly #port: QcaHttpPort;
  readonly #timeoutMs: number;

  constructor(options: QcaClientOptions) {
    this.#port = options.port;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async createSession(input: {
    agentId: string;
    agentVersion: number;
    environmentId: string;
    title: string;
    metadata: Record<string, string>;
  }): Promise<QcaSession> {
    qcaAgentIdSchema.parse(input.agentId);
    qcaEnvironmentIdSchema.parse(input.environmentId);
    if (!Number.isSafeInteger(input.agentVersion) || input.agentVersion < 1) {
      throw new Error("QCA agent version must be pinned to a concrete version");
    }
    const body = await this.#request({
      method: "POST",
      path: "/sessions",
      timeoutMs: this.#timeoutMs,
      body: {
        agent: { id: input.agentId, type: "agent", version: input.agentVersion },
        environment_id: input.environmentId,
        metadata: input.metadata,
        title: input.title,
      },
    });
    return this.#decode(body, parseSessionEnvelope);
  }

  async getSession(sessionId: string): Promise<QcaSession> {
    qcaSessionIdSchema.parse(sessionId);
    const body = await this.#request({
      method: "GET",
      path: `/sessions/${sessionId}`,
      timeoutMs: this.#timeoutMs,
    });
    return this.#decode(body, parseSessionEnvelope);
  }

  async sendUserMessage(input: { sessionId: string; text: string }): Promise<void> {
    qcaSessionIdSchema.parse(input.sessionId);
    const text = input.text.trim();
    if (text === "") throw new Error("QCA user message must not be empty");
    await this.#request({
      method: "POST",
      path: `/sessions/${input.sessionId}/events`,
      timeoutMs: this.#timeoutMs,
      body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
    });
  }

  async listEvents(input: {
    sessionId: string;
    afterId: string;
  }): Promise<QcaSessionEventPage> {
    qcaSessionIdSchema.parse(input.sessionId);
    const body = await this.#request({
      method: "GET",
      path: `/sessions/${input.sessionId}/events`,
      timeoutMs: this.#timeoutMs,
      query: {
        limit: String(EVENT_PAGE_LIMIT),
        order: "asc",
        ...(input.afterId === "" ? {} : { after_id: input.afterId }),
      },
    });
    return this.#decode(body, parseSessionEventCollection);
  }

  async cancelSession(sessionId: string): Promise<void> {
    qcaSessionIdSchema.parse(sessionId);
    await this.#request({
      method: "POST",
      path: `/sessions/${sessionId}/cancel`,
      timeoutMs: this.#timeoutMs,
    });
  }

  async listEnvironments(): Promise<QcaEnvironmentSummary[]> {
    const body = await this.#request({
      method: "GET",
      path: "/environments",
      timeoutMs: this.#timeoutMs,
    });
    return this.#decode(body, parseEnvironmentCollection);
  }

  async listAgents(): Promise<QcaAgentSummary[]> {
    const body = await this.#request({
      method: "GET",
      path: "/agents",
      timeoutMs: this.#timeoutMs,
    });
    return this.#decode(body, parseAgentCollection);
  }

  async #request(request: QcaHttpRequest): Promise<string> {
    let status = 0;
    let body = "";
    try {
      const response = await this.#port.send(request);
      status = response.status;
      body = response.body;
    } catch (error) {
      throw new QcaRequestError(
        `QCA request to ${request.path} could not be delivered: ${
          error instanceof Error ? error.name : "transport failure"
        }`,
        true,
        0,
      );
    }
    if (status >= 200 && status < 300) return body;
    // The response body may echo the token back; only the status is safe.
    throw new QcaRequestError(
      `QCA request to ${request.path} failed with HTTP ${status}`,
      status === 429 || status >= 500,
      status,
    );
  }

  #decode<T>(body: string, parse: (input: unknown) => T): T {
    try {
      return parse(JSON.parse(body));
    } catch (error) {
      throw new QcaRequestError(
        `QCA response did not match the expected contract: ${
          error instanceof Error ? error.name : "parse failure"
        }`,
        false,
        200,
      );
    }
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test tests/qca-client.test.ts`
Expected: PASS, 11 tests.

- [ ] **Step 5: Run typecheck**

Run: `bun run typecheck`
Expected: exit 0.

- [ ] **Step 6: Commit**

```bash
git add src/qca/qca-client.ts tests/qca-client.test.ts
git commit -m "feat: add a Qoder Cloud Agents client with retry classification"
```

---

## Task 6: Readiness probe

The report mirrors `AerieReadinessReport` (`src/aerie/readiness.ts:17-33`) so
`doctor.ts` renders it the same way: a `status` of `unused` when the plane is not
configured, `failed` with `issues` when it is configured but broken.

**Files:**
- Create: `src/qca/readiness.ts`
- Test: `tests/qca-readiness.test.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/qca-readiness.test.ts`:

```ts
import { describe, expect, test } from "bun:test";

import { inspectQcaReadiness } from "../src/qca/readiness.ts";
import { QcaRequestError } from "../src/qca/qca-client.ts";
import type { QcaHttpPort, QcaHttpRequest, QcaHttpResponse } from "../src/qca/http-port.ts";

function portFor(handler: (request: QcaHttpRequest) => QcaHttpResponse): QcaHttpPort {
  return { async send(request) { return handler(request); } };
}

const AGENTS_BODY = JSON.stringify({
  items: [{
    id: "agent_00o8tennlspa8gg24bn9",
    name: "flymj",
    description: "PTX expert",
    version: 1,
  }],
});

const ENVIRONMENTS_BODY = JSON.stringify({
  items: [{ id: "env_00o8t90v62cxtaibrvv3", name: "Default" }],
});

describe("inspectQcaReadiness", () => {
  test("an unconfigured endpoint is unused rather than failed", async () => {
    const report = await inspectQcaReadiness({ endpoint: "", token: "pt-x" });
    expect(report.status).toBe("unused");
    expect(report.issues).toEqual([]);
  });

  test("a configured endpoint without a token fails with an actionable issue", async () => {
    const report = await inspectQcaReadiness({
      endpoint: "https://example.invalid",
      token: "",
    });
    expect(report.status).toBe("failed");
    expect(report.issues).toEqual([
      "QCA endpoint is configured but VOXLOOM_QCA_PAT is not set",
    ]);
  });

  test("a reachable endpoint reports the visible agents and environments", async () => {
    const report = await inspectQcaReadiness({
      endpoint: "https://example.invalid",
      token: "pt-x",
      port: portFor((request) => ({
        status: 200,
        body: request.path === "/agents" ? AGENTS_BODY : ENVIRONMENTS_BODY,
      })),
    });
    expect(report.status).toBe("ready");
    expect(report.environmentCount).toBe(1);
    expect(report.agents).toEqual([
      { id: "agent_00o8tennlspa8gg24bn9", name: "flymj", version: 1 },
    ]);
    expect(report.issues).toEqual([]);
  });

  test("a rejected token fails without leaking the token", async () => {
    const report = await inspectQcaReadiness({
      endpoint: "https://example.invalid",
      token: "pt-secret",
      port: portFor(() => ({ status: 401, body: "Bearer pt-secret rejected" })),
    });
    expect(report.status).toBe("failed");
    expect(report.issues[0]).toContain("HTTP 401");
    expect(JSON.stringify(report)).not.toContain("pt-secret");
  });

  test("an environment with no agents is ready but reports the gap", async () => {
    const report = await inspectQcaReadiness({
      endpoint: "https://example.invalid",
      token: "pt-x",
      port: portFor((request) => ({
        status: 200,
        body: request.path === "/agents"
          ? JSON.stringify({ items: [] })
          : ENVIRONMENTS_BODY,
      })),
    });
    expect(report.status).toBe("ready");
    expect(report.issues).toEqual([
      "QCA is reachable but no remote agent is visible to this token",
    ]);
  });

  test("a retryable transport failure is still reported as failed", async () => {
    const report = await inspectQcaReadiness({
      endpoint: "https://example.invalid",
      token: "pt-x",
      port: { async send() { throw new QcaRequestError("gone", true, 0); } },
    });
    expect(report.status).toBe("failed");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/qca-readiness.test.ts`
Expected: FAIL — cannot resolve module `../src/qca/readiness.ts`.

- [ ] **Step 3: Write the readiness probe**

Create `src/qca/readiness.ts`:

```ts
import { FetchQcaHttpPort, type QcaHttpPort } from "./http-port.ts";
import { QcaClient, QcaRequestError } from "./qca-client.ts";

const PROBE_TIMEOUT_MS = 8_000;

export interface QcaReadinessReport {
  kind: "qca";
  status: "ready" | "unused" | "failed";
  endpointConfigured: boolean;
  tokenConfigured: boolean;
  environmentCount: number;
  agents: Array<{ id: string; name: string; version: number }>;
  issues: string[];
}

function unused(endpointConfigured: boolean, tokenConfigured: boolean): QcaReadinessReport {
  return {
    kind: "qca",
    status: "unused",
    endpointConfigured,
    tokenConfigured,
    environmentCount: 0,
    agents: [],
    issues: [],
  };
}

export async function inspectQcaReadiness(input: {
  endpoint: string;
  token: string;
  port?: QcaHttpPort;
}): Promise<QcaReadinessReport> {
  const endpoint = input.endpoint.trim();
  const token = input.token.trim();
  if (endpoint === "") return unused(false, token !== "");
  if (token === "") {
    return {
      kind: "qca",
      status: "failed",
      endpointConfigured: true,
      tokenConfigured: false,
      environmentCount: 0,
      agents: [],
      issues: ["QCA endpoint is configured but VOXLOOM_QCA_PAT is not set"],
    };
  }
  try {
    const port = input.port ?? new FetchQcaHttpPort({ endpoint, token });
    const client = new QcaClient({ port, timeoutMs: PROBE_TIMEOUT_MS });
    const [environments, agents] = await Promise.all([
      client.listEnvironments(),
      client.listAgents(),
    ]);
    return {
      kind: "qca",
      status: "ready",
      endpointConfigured: true,
      tokenConfigured: true,
      environmentCount: environments.length,
      agents: agents.map((agent) => ({
        id: agent.id,
        name: agent.name,
        version: agent.version,
      })),
      issues: [
        ...(environments.length === 0
          ? ["QCA is reachable but no environment is visible to this token"]
          : []),
        ...(agents.length === 0
          ? ["QCA is reachable but no remote agent is visible to this token"]
          : []),
      ],
    };
  } catch (error) {
    return {
      kind: "qca",
      status: "failed",
      endpointConfigured: true,
      tokenConfigured: true,
      environmentCount: 0,
      agents: [],
      issues: [
        error instanceof QcaRequestError
          ? `QCA readiness probe failed: ${error.message}`
          : "QCA readiness probe failed",
      ],
    };
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test tests/qca-readiness.test.ts`
Expected: PASS, 6 tests.

- [ ] **Step 5: Commit**

```bash
git add src/qca/readiness.ts tests/qca-readiness.test.ts
git commit -m "feat: probe Qoder Cloud Agents readiness"
```

---

## Task 7: Surface readiness through doctor

**Files:**
- Modify: `src/doctor.ts:126-156` (the `DoctorReport` interface) and `src/doctor.ts:2073-2078` (`runDoctor`)
- Test: `tests/qca-doctor.test.ts` (create)

- [ ] **Step 1: Write the failing test**

Create `tests/qca-doctor.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { runDoctor } from "../src/doctor.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";

describe("doctor reports the QCA plane", () => {
  test("an unconfigured endpoint is reported as unused without adding an issue", async () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-qca-doctor-"));
    try {
      const paths = resolvePaths(root, { VOXLOOM_CODING_EXECUTOR: "runtime" });
      const registry = Registry.open(paths.registryDb);
      try {
        const report = await runDoctor(
          paths,
          registry,
          CredentialStore.open(paths.credentialsFile),
          false,
        );
        expect(report.qca.kind).toBe("qca");
        expect(report.qca.status).toBe("unused");
        expect(report.issues).not.toContain("QCA endpoint is configured but VOXLOOM_QCA_PAT is not set");
      } finally {
        registry.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/qca-doctor.test.ts`
Expected: FAIL — `report.qca` does not exist on `DoctorReport`.

If it instead fails because `registry.close()` is not a method, check
`src/storage/registry.ts` for the actual disposal method name and use that.

- [ ] **Step 3: Add the field to `DoctorReport`**

In `src/doctor.ts`, add the import near the other readiness import (line 17):

```ts
import { inspectQcaReadiness, type QcaReadinessReport } from "./qca/readiness.ts";
```

Add the field to `DoctorReport` immediately after `codingExecutor` (line 141):

```ts
  codingExecutor: AerieReadinessReport;
  qca: QcaReadinessReport;
```

- [ ] **Step 4: Populate it in `runDoctor`**

In `src/doctor.ts`, inside `runDoctor`, add after the coding protocol inspection
(around line 2085):

```ts
  const qca = await inspectQcaReadiness({
    endpoint: paths.qcaEndpoint,
    token: readInjectedQcaPat() ?? "",
  });
  issues.push(...qca.issues);
```

Add `readInjectedQcaPat` to the existing `credential-store.ts` import block
(line 56-59):

```ts
import {
  readInjectedQcaPat,
  redact,
  type CredentialStore,
} from "./secrets/credential-store.ts";
```

Add `qca,` to the object returned by `runDoctor`, next to `codingExecutor`.

- [ ] **Step 5: Run the test to verify it passes**

Run: `bun test tests/qca-doctor.test.ts`
Expected: PASS, 1 test.

- [ ] **Step 6: Run the full suite and typecheck**

Run: `bun test && bun run typecheck`
Expected: exit 0 for both. `runDoctor` is asserted in other tests; if one fails
on a missing `qca` key, add the expected value there rather than loosening the
new field.

- [ ] **Step 7: Commit**

```bash
git add src/doctor.ts tests/qca-doctor.test.ts
git commit -m "feat: report Qoder Cloud Agents readiness in doctor"
```

---

## Task 8: Full verification

- [ ] **Step 1: Run the complete gate**

Run: `bun run verify`
Expected: exit 0. This runs `bun test`, `bun run typecheck`, `bun run compile`,
and `bun run smoke:compiled`.

- [ ] **Step 2: Confirm the plane is inert when unconfigured**

Run: `bun src/main.ts doctor`
Expected: the report includes a `qca` section with `"status": "unused"` and the
overall `ok` is unchanged from before this plan.

- [ ] **Step 3: Confirm the plane reports ready when configured**

Run:
```bash
VOXLOOM_QCA_ENDPOINT='<base url>' VOXLOOM_QCA_PAT='<token>' bun src/main.ts doctor
```
Expected: `qca.status` is `ready`, `qca.environmentCount` is at least 1, and
`qca.agents` lists at least one agent with a concrete `version`. Confirm the
token does not appear anywhere in the output.

- [ ] **Step 4: Commit any fixes**

```bash
git add -A
git commit -m "fix: settle QCA readiness verification findings"
```

Skip this step if there is nothing to commit.

---

## Self-review notes

**Spec coverage for Plan 1's scope.** Section 3.3 is resolved by Task 2. Section
5's `qca-client.ts` is Task 5, `readiness.ts` is Task 6, and the retry
classification requirement is Task 5 Step 3. Section 10's transport error
classification is Task 5. Section 11's two environment variables are Task 1,
including the `knownSecrets` registration.

**Deferred to Plans 2 and 3, deliberately.** Section 6's data model, section 7's
intake contract and the 7.1 asymmetry, section 8's attribution and trace, section
9's execution flow, `qca-event-mapping.ts`, `remote-agent.ts`,
`qca-task-executor.ts`, and the `gate:qca:live` end-to-end gate. `readTextContent`
is written in Task 3 because it belongs with the contract, and Plan 2 consumes it.

**Known soft spot.** Tasks 3, 4 and 5 encode a REST shape that Task 2 verifies
rather than one already proven. If Task 2 reveals a different envelope, header, or
path scheme, the correction is confined to `wire.ts`, `http-port.ts`, and the
path strings in `qca-client.ts`. Do not start Task 3 before Task 2 has printed a
successful round-trip.
