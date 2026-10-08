# DingTalk Robot Notify Push Implementation Plan

> **已被取代，勿按本计划实施。** 设计已改为“群机器人作为广播投递对端 + Agent 显式绑定 + Agent 感知推送”，见
> [`docs/superpowers/specs/2026-09-27-robot-delivery-targets-design.md`](../specs/2026-09-27-robot-delivery-targets-design.md)。
> 本文件仅保留协议事实与评审背景。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let each Agent push outbound-only notifications to a DingTalk custom-robot webhook group, exposed to the Runtime as one MCP tool and rate-limited below DingTalk's throttle cliff.

**Architecture:** A new `src/notify/` module owns the protocol (HMAC signature, payload builders, `errcode` classification) and a token bucket. A single loopback MCP server (`startNotifyPushServer`) exposes exactly one tool, `dingtalk_push`, and is the enforcement point: it maps a per-Agent bearer token back to that Agent's resolved webhook targets, so an Agent can only push to groups its own definition names. Per-Agent target *metadata* lives in the registry next to `skills_json`; the access token and signing secret live only in the 0600 `credentials.json` via `CredentialStore`, split exactly like `ChannelConnection.secretRef` / `secretGeneration`.

**Tech Stack:** Bun, TypeScript (`.ts` import specifiers), `node:crypto` HMAC, `bun:test`, zod 3.25, `Bun.serve` MCP over JSON-RPC 2.0, SQLite via `bun:sqlite`.

---

## Why this is not a channel

`providerSchema` (`src/domain.ts:4`) is a closed enum of five **bidirectional** providers, and `ChannelAdapter` (`src/channels/contracts.ts:143-155`) requires `connect`, `disconnect`, `send`, `sendFinalized`, `health`, `capabilities`, `react`, `removeReaction`, `startStream`, `updateStream`. A custom-robot webhook has no inbound frame, no `conversationId`, no `senderId`, no `inboundTransportEventId`, and `channelEventSchema` (`src/domain.ts:243-264`) is `.strict()` with `senderId` at `.min(1)`. Modelling it as a Provider would force eight no-op methods and synthetic identity fields. It is a **sink**, and it lives in its own module.

## Verified protocol facts

Established empirically against a live robot on 2026-09-26, not inferred from documentation:

- Endpoint `POST https://oapi.dingtalk.com/robot/send`, `Content-Type: application/json`.
- **DingTalk answers HTTP 200 for business failures.** `errcode` in the JSON body is the only trustworthy signal. A bare `response.ok` check silently swallows every failure.
- 加签 signature: `stringToSign = \`${timestamp}\n${secret}\``, HMAC-SHA256 **keyed by the secret itself**, raw bytes → Base64 → URLEncode. Query becomes `?access_token=X&timestamp=T&sign=S`. Timestamp must be within one hour of the server clock.
- Rate limit: **20 messages per minute per robot; exceeding it bans delivery for 10 minutes** (`errcode 410100`). The bucket therefore defaults to 15/min, leaving 25% headroom.
- `actionCard.btns[].actionURL` and `singleURL` are plain external HTTPS links. Custom robots have **no callback channel**, so buttons cannot approve/reject anything inside VoxLoom. Feedback loops stay on the existing `dingtalk-stream` connection. Do not advertise interactive buttons to Agents.
- Message types: `text`, `link`, `markdown`, `actionCard`, `feedCard`. Only `text` and `markdown` are exposed; the rest are presentation VoxLoom should compose itself, not delegate to a model.

### Independently verified signature vector

Computed with `openssl dgst -sha256 -hmac` and cross-checked against the TypeScript implementation — both agree byte for byte. Task 1 asserts this vector, so a regression in the signing path fails loudly.

```
secret    = SECtestvector0123456789
timestamp = 1700000000000
base64    = XDxGQOlNuakTwJ7JWSFS77MJWmx2VwXeQGLfS3dI5ho=
urlencode = XDxGQOlNuakTwJ7JWSFS77MJWmx2VwXeQGLfS3dI5ho%3D
```

## Known constraint to preserve

MCP servers are registered per `repository_id` (`src/runtime/runtime-host.ts:1337`). `runtimeRoot` derives from `installation.codingWorkspaceId` → `codingWorkspace.rootPath` (`src/dispatch/dispatcher.ts:1039-1041,1068-1069`), and an installation binds exactly one Agent, so a repository is effectively single-Agent. **If two Agents with different notify targets are ever bound to one shared coding workspace, the binding resolves last-writer-wins.** This is pre-existing behaviour shared with `webAccessEnabled`; Task 9 includes it in the per-repository cache key so a change re-upserts rather than silently sticking.

## File structure

New:

| File | Responsibility |
|---|---|
| `src/notify/dingtalk-robot.ts` | Protocol only: signature, signed URL, payload types, `errcode` classification, one `sendRobotMessage` with injected fetch. No config, no storage. |
| `src/notify/token-bucket.ts` | Clock-injectable token bucket. No DingTalk knowledge. |
| `src/notify/push-config.ts` | Mirror of `src/web/access-config.ts`: server name, tool prefix, MCP config builder, prompt instruction text. |
| `src/notify/target-store.ts` | Joins registry metadata with `CredentialStore` secrets into resolved targets; enforces `secretGeneration` match. |
| `src/notify/push-server.ts` | Loopback MCP server, bearer-token → Agent binding, tool dispatch, per-target bucket. |
| `scripts/live-notify-gate.ts` | Opt-in live send against a real robot, mirroring `scripts/live-dingtalk-gate.ts`. |
| `tests/notify-dingtalk-robot.test.ts` | Protocol + vector + classification. |
| `tests/notify-token-bucket.test.ts` | Refill, burst, starvation. |
| `tests/notify-target-store.test.ts` | Resolution, generation mismatch, malformed secret document. |
| `tests/notify-push-server.test.ts` | Auth, binding scope, throttle, error mapping. |

Modified:

| File | Change |
|---|---|
| `src/domain.ts` | `agentNotifyTargetSchema`, `agentNotifyTargetsSchema`, field on `agentCreateObjectSchema`. |
| `src/storage/registry.ts` | `notify_targets_json` column on `agents` + `agent_revisions`, `REGISTRY_SCHEMA_VERSION` 42 → 43, parse and persist. |
| `src/dispatch/dispatcher.ts` | Pass `notifyTargets: agent.notifyTargets` beside `knowloomKbs` (line ~1093). |
| `src/runtime/runtime-host.ts` | `notifyTargets` run-input field + `#ensureNotifyPushMcp`. |
| `src/app.ts` | Start the push server, expose the binding to the runtime host. |
| `src/cli.ts` | `voxloom notify set\|list\|remove\|test`. |
| `package.json` | `gate:notify:live` script. |
| `CHANGELOG.md` | Entry. |

Deliberately **not** touched: `providerSchema`, `ChannelAdapter`, `ChannelRouter`, `ChannelSupervisor`, `notification-service.ts`. Console UI is out of scope for this plan; the CLI is the configuration surface. A later plan can add the agent-editor section once the capability has proven useful.

---

### Task 1: Protocol layer

**Files:**
- Create: `src/notify/dingtalk-robot.ts`
- Test: `tests/notify-dingtalk-robot.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, test } from "bun:test";

import {
  classifyRobotErrcode,
  robotMarkdown,
  robotSendUrl,
  robotText,
  RobotSendError,
  sendRobotMessage,
  signRobotRequest,
} from "../src/notify/dingtalk-robot.ts";

// Independently computed with:
//   printf '1700000000000\nSECtestvector0123456789' \
//     | openssl dgst -sha256 -hmac 'SECtestvector0123456789' -binary | base64
const VECTOR_SECRET = "SECtestvector0123456789";
const VECTOR_TIMESTAMP = 1_700_000_000_000;
const VECTOR_BASE64 = "XDxGQOlNuakTwJ7JWSFS77MJWmx2VwXeQGLfS3dI5ho=";
const VECTOR_ENCODED = "XDxGQOlNuakTwJ7JWSFS77MJWmx2VwXeQGLfS3dI5ho%3D";

describe("signRobotRequest", () => {
  test("matches the openssl reference vector", () => {
    expect(signRobotRequest(VECTOR_TIMESTAMP, VECTOR_SECRET)).toBe(VECTOR_ENCODED);
  });

  test("is URL-safe and never emits a raw base64 padding character", () => {
    const signature = signRobotRequest(VECTOR_TIMESTAMP, VECTOR_SECRET);
    expect(signature).not.toContain("=");
    expect(signature).not.toContain("+");
    expect(signature).not.toContain("/");
    expect(VECTOR_BASE64).toContain("=");
  });

  test("changes when the timestamp changes", () => {
    expect(signRobotRequest(VECTOR_TIMESTAMP + 1, VECTOR_SECRET))
      .not.toBe(signRobotRequest(VECTOR_TIMESTAMP, VECTOR_SECRET));
  });
});

describe("robotSendUrl", () => {
  test("carries access_token, timestamp and sign as query parameters", () => {
    const url = new URL(robotSendUrl({
      accessToken: "tok",
      secret: VECTOR_SECRET,
      timestamp: VECTOR_TIMESTAMP,
    }));
    expect(url.origin + url.pathname).toBe("https://oapi.dingtalk.com/robot/send");
    expect(url.searchParams.get("access_token")).toBe("tok");
    expect(url.searchParams.get("timestamp")).toBe(String(VECTOR_TIMESTAMP));
    expect(url.searchParams.get("sign")).toBe(VECTOR_ENCODED);
  });
});

describe("payload builders", () => {
  test("robotText emits a text msgtype", () => {
    expect(robotText("hello")).toEqual({ msgtype: "text", text: { content: "hello" } });
  });

  test("robotMarkdown requires a non-empty title", () => {
    expect(robotMarkdown("T", "body")).toEqual({
      msgtype: "markdown",
      markdown: { title: "T", text: "body" },
    });
    expect(() => robotMarkdown("   ", "body")).toThrow("title");
  });

  test("truncates bodies that exceed the provider limit", () => {
    const long = "x".repeat(30_000);
    expect(robotText(long).text.content.length).toBeLessThanOrEqual(20_000);
  });
});

describe("classifyRobotErrcode", () => {
  test("maps the throttle cliff to throttled", () => {
    expect(classifyRobotErrcode(410100)).toBe("throttled");
  });

  test("maps service-busy to transient", () => {
    expect(classifyRobotErrcode(-1)).toBe("transient");
  });

  test("maps every security and configuration failure to permanent", () => {
    for (const errcode of [310000, 40035, 43004, 400013, 400101, 400102, 400105, 400106, 430101]) {
      expect(classifyRobotErrcode(errcode)).toBe("permanent");
    }
  });
});

describe("sendRobotMessage", () => {
  function fakeFetch(status: number, body: string) {
    const calls: { url: string; init: RequestInit }[] = [];
    const impl = async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(body, { status, headers: { "content-type": "application/json" } });
    };
    return { impl: impl as unknown as typeof fetch, calls };
  }

  test("resolves on errcode 0 even though the transport said nothing", async () => {
    const { impl, calls } = fakeFetch(200, '{"errcode":0,"errmsg":"ok"}');
    await sendRobotMessage({
      accessToken: "tok",
      secret: VECTOR_SECRET,
      payload: robotText("hi"),
      fetchImpl: impl,
      now: () => VECTOR_TIMESTAMP,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain(`timestamp=${VECTOR_TIMESTAMP}`);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      msgtype: "text",
      text: { content: "hi" },
    });
  });

  test("throws on errcode 0-shaped success hidden behind HTTP 200", async () => {
    const { impl } = fakeFetch(200, '{"errcode":310000,"errmsg":"签名不匹配"}');
    await expect(sendRobotMessage({
      accessToken: "tok",
      secret: VECTOR_SECRET,
      payload: robotText("hi"),
      fetchImpl: impl,
      now: () => VECTOR_TIMESTAMP,
    })).rejects.toMatchObject({ errcode: 310000, classification: "permanent" });
  });

  test("classifies a non-JSON body as transient and keeps the raw text", async () => {
    const { impl } = fakeFetch(502, "<html>bad gateway</html>");
    const error = await sendRobotMessage({
      accessToken: "tok",
      secret: VECTOR_SECRET,
      payload: robotText("hi"),
      fetchImpl: impl,
      now: () => VECTOR_TIMESTAMP,
    }).then(() => null, (cause: unknown) => cause as RobotSendError);
    expect(error).toBeInstanceOf(RobotSendError);
    expect(error.classification).toBe("transient");
    expect(error.message).toContain("bad gateway");
  });

  test("never leaks the access token or secret into the error message", async () => {
    const { impl } = fakeFetch(200, '{"errcode":310000,"errmsg":"tok SECtestvector0123456789"}');
    const error = await sendRobotMessage({
      accessToken: "tok",
      secret: VECTOR_SECRET,
      payload: robotText("hi"),
      fetchImpl: impl,
      now: () => VECTOR_TIMESTAMP,
    }).then(() => null, (cause: unknown) => cause as RobotSendError);
    expect(error.message).not.toContain(VECTOR_SECRET);
    expect(error.message).toContain("[REDACTED]");
  });

  test("propagates a transport failure as transient", async () => {
    const impl = (async () => { throw new Error("ECONNRESET"); }) as unknown as typeof fetch;
    await expect(sendRobotMessage({
      accessToken: "tok",
      secret: VECTOR_SECRET,
      payload: robotText("hi"),
      fetchImpl: impl,
      now: () => VECTOR_TIMESTAMP,
    })).rejects.toMatchObject({ classification: "transient" });
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test tests/notify-dingtalk-robot.test.ts`
Expected: FAIL — cannot resolve `../src/notify/dingtalk-robot.ts`.

- [ ] **Step 3: Write the implementation**

```ts
import { createHmac } from "node:crypto";

/**
 * DingTalk custom-robot webhook protocol.
 *
 * This is an outbound-only sink, deliberately NOT a channel Provider:
 * providerSchema (src/domain.ts) and ChannelAdapter (src/channels/contracts.ts)
 * describe bidirectional conversations, and a webhook has no inbound frame, no
 * conversationId and no senderId to offer them.
 */
export const ROBOT_SEND_URL = "https://oapi.dingtalk.com/robot/send";

/**
 * DingTalk allows 20 messages per minute per robot and bans delivery for ten
 * minutes past that (errcode 410100). Callers should stay below this; the
 * token bucket defaults to 15/min to keep headroom.
 */
export const ROBOT_MINUTE_LIMIT = 20;

/** Provider-side body ceiling. Bodies past this are truncated, not rejected. */
const MAX_CONTENT_LENGTH = 20_000;

export interface RobotAt {
  atMobiles?: readonly string[];
  atUserIds?: readonly string[];
  isAtAll?: boolean;
}

export type RobotPayload =
  | { msgtype: "text"; text: { content: string }; at?: RobotAt }
  | { msgtype: "markdown"; markdown: { title: string; text: string }; at?: RobotAt };

export type RobotFailureClass = "transient" | "throttled" | "permanent";

export class RobotSendError extends Error {
  constructor(
    readonly classification: RobotFailureClass,
    readonly errcode: number,
    message: string,
  ) {
    super(message);
    this.name = "RobotSendError";
  }
}

function clampContent(value: string): string {
  const text = value.trim();
  return text.length <= MAX_CONTENT_LENGTH ? text : `${text.slice(0, MAX_CONTENT_LENGTH - 1)}…`;
}

export function robotText(content: string, at?: RobotAt): RobotPayload {
  const body = clampContent(content);
  if (body === "") throw new Error("robot text content must not be empty");
  return { msgtype: "text", text: { content: body }, ...(at === undefined ? {} : { at }) };
}

export function robotMarkdown(title: string, text: string, at?: RobotAt): RobotPayload {
  const heading = title.trim();
  if (heading === "") throw new Error("robot markdown title must not be empty");
  const body = clampContent(text);
  if (body === "") throw new Error("robot markdown text must not be empty");
  return {
    msgtype: "markdown",
    markdown: { title: heading.slice(0, 120), text: body },
    ...(at === undefined ? {} : { at }),
  };
}

/**
 * DingTalk 加签. The secret is its own HMAC key, and the signed string is
 * `${timestamp}\n${secret}` with no trailing newline. Raw bytes go to Base64
 * and then URLEncode; the timestamp must land within one hour of the server.
 */
export function signRobotRequest(timestamp: number, secret: string): string {
  const digest = createHmac("sha256", secret)
    .update(`${timestamp}\n${secret}`, "utf8")
    .digest("base64");
  return encodeURIComponent(digest);
}

export function robotSendUrl(input: {
  accessToken: string;
  secret: string;
  timestamp: number;
}): string {
  const url = new URL(ROBOT_SEND_URL);
  url.searchParams.set("access_token", input.accessToken);
  url.searchParams.set("timestamp", String(input.timestamp));
  url.searchParams.set("sign", signRobotRequest(input.timestamp, input.secret));
  return url.toString();
}

/**
 * 410100 is the ten-minute ban and is deliberately NOT transient: retrying
 * inside the ban wastes attempts and extends it. Callers back off on their own
 * schedule instead.
 */
export function classifyRobotErrcode(errcode: number): RobotFailureClass {
  if (errcode === 410100) return "throttled";
  if (errcode === -1) return "transient";
  return "permanent";
}

function redact(text: string, secrets: readonly string[]): string {
  return secrets
    .filter((secret) => secret !== "")
    .reduce((value, secret) => value.split(secret).join("[REDACTED]"), text)
    .replace(/access_token=[^&\s]+/gu, "access_token=[REDACTED]")
    .replace(/sign=[^&\s]+/gu, "sign=[REDACTED]");
}

export interface SendRobotMessageInput {
  accessToken: string;
  secret: string;
  payload: RobotPayload;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

/**
 * DingTalk answers HTTP 200 for business failures, so errcode in the body is
 * the only trustworthy signal. A non-JSON body is treated as transient because
 * it almost always means an intercepting proxy rather than a rejected message.
 */
export async function sendRobotMessage(input: SendRobotMessageInput): Promise<void> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? Date.now;
  const timeoutMs = input.timeoutMs ?? 10_000;
  const secrets = [input.accessToken, input.secret];
  const url = robotSendUrl({
    accessToken: input.accessToken,
    secret: input.secret,
    timestamp: now(),
  });

  let status: number;
  let raw: string;
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input.payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    status = response.status;
    raw = await response.text();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new RobotSendError("transient", -1, redact(`robot transport failed: ${detail}`, secrets));
  }

  let errcode = -1;
  let errmsg = raw;
  try {
    const parsed = JSON.parse(raw) as { errcode?: unknown; errmsg?: unknown };
    if (typeof parsed.errcode === "number") errcode = parsed.errcode;
    if (typeof parsed.errmsg === "string") errmsg = parsed.errmsg;
  } catch {
    throw new RobotSendError(
      "transient",
      -1,
      redact(`robot answered http ${status} with a non-JSON body: ${raw.slice(0, 300)}`, secrets),
    );
  }

  if (status === 200 && errcode === 0) return;
  throw new RobotSendError(
    classifyRobotErrcode(errcode),
    errcode,
    redact(`robot rejected the message (http ${status}, errcode ${errcode}): ${errmsg}`, secrets),
  );
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `bun test tests/notify-dingtalk-robot.test.ts`
Expected: PASS, all cases green.

- [ ] **Step 5: Commit**

```bash
git status --short
git add src/notify/dingtalk-robot.ts tests/notify-dingtalk-robot.test.ts
git commit -m "feat(notify): add DingTalk custom-robot webhook protocol layer"
```

---

### Task 2: Token bucket

**Files:**
- Create: `src/notify/token-bucket.ts`
- Test: `tests/notify-token-bucket.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, test } from "bun:test";

import { TokenBucket } from "../src/notify/token-bucket.ts";

describe("TokenBucket", () => {
  test("starts full and refuses past capacity", () => {
    let clock = 0;
    const bucket = new TokenBucket({ capacity: 3, refillPerMinute: 3, now: () => clock });
    expect(bucket.tryTake()).toBe(true);
    expect(bucket.tryTake()).toBe(true);
    expect(bucket.tryTake()).toBe(true);
    expect(bucket.tryTake()).toBe(false);
    expect(bucket.available()).toBe(0);
  });

  test("refills proportionally to elapsed time", () => {
    let clock = 0;
    const bucket = new TokenBucket({ capacity: 15, refillPerMinute: 15, now: () => clock });
    for (let index = 0; index < 15; index += 1) bucket.tryTake();
    expect(bucket.tryTake()).toBe(false);
    clock += 4_000; // one token per 4s at 15/min
    expect(bucket.tryTake()).toBe(true);
    expect(bucket.tryTake()).toBe(false);
  });

  test("never exceeds capacity after a long idle period", () => {
    let clock = 0;
    const bucket = new TokenBucket({ capacity: 15, refillPerMinute: 15, now: () => clock });
    for (let index = 0; index < 15; index += 1) bucket.tryTake();
    clock += 60 * 60 * 1000;
    expect(bucket.available()).toBe(15);
  });

  test("reports how long until the next token", () => {
    let clock = 0;
    const bucket = new TokenBucket({ capacity: 15, refillPerMinute: 15, now: () => clock });
    expect(bucket.retryAfterMs()).toBe(0);
    for (let index = 0; index < 15; index += 1) bucket.tryTake();
    expect(bucket.retryAfterMs()).toBe(4_000);
    clock += 2_000;
    expect(bucket.retryAfterMs()).toBe(2_000);
  });

  test("ignores a clock that moves backwards", () => {
    let clock = 10_000;
    const bucket = new TokenBucket({ capacity: 2, refillPerMinute: 2, now: () => clock });
    bucket.tryTake();
    bucket.tryTake();
    clock = 0;
    expect(bucket.available()).toBe(0);
    expect(bucket.tryTake()).toBe(false);
  });

  test("rejects a non-positive configuration", () => {
    expect(() => new TokenBucket({ capacity: 0, refillPerMinute: 1 })).toThrow("capacity");
    expect(() => new TokenBucket({ capacity: 1, refillPerMinute: 0 })).toThrow("refillPerMinute");
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test tests/notify-token-bucket.test.ts`
Expected: FAIL — cannot resolve `../src/notify/token-bucket.ts`.

- [ ] **Step 3: Write the implementation**

```ts
export interface TokenBucketOptions {
  capacity: number;
  refillPerMinute: number;
  now?: () => number;
}

/**
 * Lazy-refill token bucket. Refill is computed on read rather than on a timer
 * so an idle process holds no interval and cannot drift.
 */
export class TokenBucket {
  readonly #capacity: number;
  readonly #refillPerMinute: number;
  readonly #now: () => number;
  #tokens: number;
  #updatedAt: number;

  constructor(options: TokenBucketOptions) {
    if (!Number.isFinite(options.capacity) || options.capacity <= 0) {
      throw new Error("TokenBucket capacity must be a positive number");
    }
    if (!Number.isFinite(options.refillPerMinute) || options.refillPerMinute <= 0) {
      throw new Error("TokenBucket refillPerMinute must be a positive number");
    }
    this.#capacity = options.capacity;
    this.#refillPerMinute = options.refillPerMinute;
    this.#now = options.now ?? Date.now;
    this.#tokens = options.capacity;
    this.#updatedAt = this.#now();
  }

  #refill(): void {
    const now = this.#now();
    // A clock that moves backwards must never mint tokens.
    if (now <= this.#updatedAt) return;
    const earned = ((now - this.#updatedAt) / 60_000) * this.#refillPerMinute;
    this.#tokens = Math.min(this.#capacity, this.#tokens + earned);
    this.#updatedAt = now;
  }

  tryTake(count = 1): boolean {
    this.#refill();
    if (this.#tokens < count) return false;
    this.#tokens -= count;
    return true;
  }

  available(): number {
    this.#refill();
    return Math.floor(this.#tokens);
  }

  /** Milliseconds until at least one token exists; 0 when takeable now. */
  retryAfterMs(): number {
    this.#refill();
    if (this.#tokens >= 1) return 0;
    const missing = 1 - this.#tokens;
    return Math.ceil((missing / this.#refillPerMinute) * 60_000);
  }
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `bun test tests/notify-token-bucket.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/notify/token-bucket.ts tests/notify-token-bucket.test.ts
git commit -m "feat(notify): add clock-injectable token bucket for robot rate limits"
```

---

### Task 3: Notify target schema

**Files:**
- Modify: `src/domain.ts` (add after `agentSkillsSchema`, line ~123; add field to `agentCreateObjectSchema` at line ~146)
- Test: `tests/notify-target-schema.test.ts` (create)

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, test } from "bun:test";

import { agentCreateSchema, agentNotifyTargetsSchema } from "../src/domain.ts";

const BASE_AGENT = {
  displayName: "Release Bot",
  capabilityPacks: ["assistant"],
  modelId: "m",
  limits: {},
};

describe("agentNotifyTargetsSchema", () => {
  test("defaults to an empty list", () => {
    expect(agentNotifyTargetsSchema.parse(undefined)).toEqual([]);
  });

  test("accepts a canonical target", () => {
    expect(agentNotifyTargetsSchema.parse([{
      name: "ops-group",
      displayName: "运维群",
      secretRef: "notify-robot:agent-1:ops-group",
      secretGeneration: 3,
    }])).toHaveLength(1);
  });

  test("rejects a non-kebab-case name", () => {
    expect(() => agentNotifyTargetsSchema.parse([{
      name: "Ops Group",
      displayName: "运维群",
      secretRef: "r",
      secretGeneration: 1,
    }])).toThrow();
  });

  test("rejects duplicate names", () => {
    const target = { name: "ops", displayName: "d", secretRef: "r", secretGeneration: 1 };
    expect(() => agentNotifyTargetsSchema.parse([target, target])).toThrow("unique");
  });

  test("rejects a non-positive secret generation", () => {
    expect(() => agentNotifyTargetsSchema.parse([{
      name: "ops",
      displayName: "d",
      secretRef: "r",
      secretGeneration: 0,
    }])).toThrow();
  });

  test("rejects more than eight targets", () => {
    const targets = Array.from({ length: 9 }, (_, index) => ({
      name: `t${index}`,
      displayName: `d${index}`,
      secretRef: `r${index}`,
      secretGeneration: 1,
    }));
    expect(() => agentNotifyTargetsSchema.parse(targets)).toThrow();
  });

  test("rejects unknown keys", () => {
    expect(() => agentNotifyTargetsSchema.parse([{
      name: "ops",
      displayName: "d",
      secretRef: "r",
      secretGeneration: 1,
      accessToken: "leaked",
    }])).toThrow();
  });
});

describe("agentCreateSchema", () => {
  test("defaults notifyTargets to empty so existing agents keep parsing", () => {
    const parsed = agentCreateSchema.parse(BASE_AGENT);
    expect(parsed.notifyTargets).toEqual([]);
  });

  test("round-trips a configured target", () => {
    const parsed = agentCreateSchema.parse({
      ...BASE_AGENT,
      notifyTargets: [{
        name: "ops-group",
        displayName: "运维群",
        secretRef: "notify-robot:agent-1:ops-group",
        secretGeneration: 1,
      }],
    });
    expect(parsed.notifyTargets[0]!.name).toBe("ops-group");
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test tests/notify-target-schema.test.ts`
Expected: FAIL — `agentNotifyTargetsSchema` is not exported, and `notifyTargets` is an unrecognized key on the `.strict()` agent schema.

- [ ] **Step 3: Write the implementation**

In `src/domain.ts`, immediately after `agentSkillsSchema` (which ends at line ~123), insert:

```ts
// Outbound-only DingTalk custom-robot webhook targets. Metadata lives here and
// in the registry; the access token and signing secret live only in the 0600
// credential store, addressed by secretRef. This mirrors the split
// ChannelConnection already uses (secretRef + secretGeneration).
export const agentNotifyTargetSchema = z
  .object({
    name: z.string().regex(
      /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
      "Notify target name must be canonical lowercase kebab-case",
    ).max(64),
    displayName: z.string().trim().min(1).max(120),
    secretRef: z.string().trim().min(1).max(512),
    secretGeneration: z.number().int().min(1),
  })
  .strict();

export const agentNotifyTargetsSchema = z
  .array(agentNotifyTargetSchema)
  .max(8)
  .refine((items) => new Set(items.map((item) => item.name)).size === items.length, {
    message: "Notify target names must be unique",
  })
  .default([]);

export type AgentNotifyTarget = z.infer<typeof agentNotifyTargetSchema>;
```

Then in `agentCreateObjectSchema`, add the field directly after `skills: agentSkillsSchema,` (line ~146):

```ts
    skills: agentSkillsSchema,
    notifyTargets: agentNotifyTargetsSchema,
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `bun test tests/notify-target-schema.test.ts`
Expected: PASS.

- [ ] **Step 5: Run the full suite to catch strict-schema fallout**

Run: `bun test`
Expected: PASS. Any failure here is a test fixture constructing an Agent literal that `.strict()` now rejects for a *different* reason — inspect before editing, because `notifyTargets` has a `.default([])` and should not need to be supplied.

- [ ] **Step 6: Commit**

```bash
git add src/domain.ts tests/notify-target-schema.test.ts
git commit -m "feat(notify): add per-agent DingTalk robot target schema"
```

---

### Task 4: Registry persistence

**Files:**
- Modify: `src/storage/registry.ts` — `REGISTRY_SCHEMA_VERSION` (line 51), `agents` table DDL (near line 77), `agent_revisions` DDL (near line 102), the row interface (near line 772), the row→domain mapper (near line 1102), a new migration step, and the two table-rebuild column lists (near lines 2387 and 2425)
- Test: `tests/notify-target-registry.test.ts` (create)

- [ ] **Step 1: Write the failing test**

```ts
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { REGISTRY_SCHEMA_VERSION, Registry } from "../src/storage/registry.ts";

const roots: string[] = [];
const registries: Registry[] = [];

afterEach(() => {
  for (const registry of registries.splice(0)) registry.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// Same idiom as tests/agent-skills-registry.test.ts.
function registryAt(prefix: string): { registry: Registry; path: string } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  const path = join(root, "registry.sqlite");
  const registry = Registry.open(path);
  registries.push(registry);
  return { registry, path };
}

const TARGET = {
  name: "ops-group",
  displayName: "运维群",
  secretRef: "notify-robot:agent-1:ops-group",
  secretGeneration: 2,
};

function createAgent(registry: Registry, notifyTargets: unknown[] = []) {
  return registry.createAgent({
    displayName: "Release Bot",
    modelId: "fixture:model",
    ...(notifyTargets.length === 0 ? {} : { notifyTargets }),
  });
}

describe("agent notify target persistence", () => {
  test("defaults to an empty list", () => {
    const { registry } = registryAt("voxloom-notify-default-");
    const agent = createAgent(registry);
    expect(registry.getAgent(agent.agentId)!.notifyTargets).toEqual([]);
  });

  test("round-trips a configured target", () => {
    const { registry } = registryAt("voxloom-notify-roundtrip-");
    const agent = createAgent(registry, [TARGET]);
    expect(registry.getAgent(agent.agentId)!.notifyTargets).toEqual([TARGET]);
  });

  test("copies the target into the immutable agent revision", () => {
    const { registry } = registryAt("voxloom-notify-revision-");
    const agent = createAgent(registry, [TARGET]);
    expect(registry.getAgentRevision(agent.agentId, 1)?.notifyTargets).toEqual([TARGET]);
  });

  test("survives a reopen from disk", () => {
    const { registry, path } = registryAt("voxloom-notify-reopen-");
    const agent = createAgent(registry, [TARGET]);
    registry.close();
    const reopened = Registry.open(path);
    registries.push(reopened);
    expect(reopened.getAgent(agent.agentId)!.notifyTargets).toEqual([TARGET]);
  });

  test("degrades to an empty list when the column holds garbage", () => {
    const { registry, path } = registryAt("voxloom-notify-corrupt-");
    const agent = createAgent(registry);
    registry.close();
    const raw = new Database(path);
    raw.query("UPDATE agents SET notify_targets_json = ? WHERE agent_id = ?")
      .run("{not json", agent.agentId);
    raw.close();
    const reopened = Registry.open(path);
    registries.push(reopened);
    expect(reopened.getAgent(agent.agentId)!.notifyTargets).toEqual([]);
  });
});

describe("v42 to v43 migration", () => {
  test("restores the column on a registry that predates it", () => {
    const { registry, path } = registryAt("voxloom-notify-migrate-");
    const agent = createAgent(registry);
    registry.close();

    // Rewind to the pre-feature shape: drop the column and stamp the previous
    // version, so reopening runs exactly the `current < 43` block and nothing
    // earlier in the ladder.
    const legacy = new Database(path);
    legacy.exec("ALTER TABLE agents DROP COLUMN notify_targets_json");
    legacy.exec("ALTER TABLE agent_revisions DROP COLUMN notify_targets_json");
    legacy
      .query("UPDATE schema_meta SET version = ? WHERE singleton = 1")
      .run(REGISTRY_SCHEMA_VERSION - 1);
    legacy.close();

    const migrated = Registry.open(path);
    registries.push(migrated);
    expect(migrated.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(migrated.getAgent(agent.agentId)!.notifyTargets).toEqual([]);

    // The column must be writable after the migration, not merely present.
    migrated.updateAgentNotifyTargets(agent.agentId, [TARGET]);
    expect(migrated.getAgent(agent.agentId)!.notifyTargets).toEqual([TARGET]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test tests/notify-target-registry.test.ts`
Expected: FAIL — `notifyTargets` is undefined on the returned Agent.

- [ ] **Step 3: Add the column to both DDL blocks**

In `src/storage/registry.ts`, in the `agents` CREATE TABLE block, immediately after `skills_json TEXT NOT NULL DEFAULT '[]',` (line ~77), add:

```sql
  notify_targets_json TEXT NOT NULL DEFAULT '[]',
```

Repeat the identical line in the `agent_revisions` CREATE TABLE block, after its own `skills_json TEXT NOT NULL DEFAULT '[]',` (line ~102).

- [ ] **Step 4: Bump the schema version and add the migration**

At line 51 change:

```ts
export const REGISTRY_SCHEMA_VERSION = 43;
```

Then locate the migration ladder's final `if (current < 42)` block and add a sibling after it, following the exact idiom used for `skills_json` at lines 2326/2332:

```ts
        if (current < 43) {
          addColumnIfMissing(
            db,
            "agents",
            "notify_targets_json",
            "TEXT NOT NULL DEFAULT '[]'",
          );
          addColumnIfMissing(
            db,
            "agent_revisions",
            "notify_targets_json",
            "TEXT NOT NULL DEFAULT '[]'",
          );
        }
```

- [ ] **Step 5: Extend the row type, mapper, and writers**

In the agent row interface, after `skills_json: string;` (line ~772), add:

```ts
  notify_targets_json: string;
```

In the row→domain mapper, after `skills: JSON.parse(row.skills_json),` (line ~1102), add:

```ts
    notifyTargets: parsePersistedNotifyTargets(row.notify_targets_json),
```

Add the parse helper next to `parsePersistedKnowloomKbs`, so a corrupt column degrades to "no targets" instead of taking the registry down:

```ts
function parsePersistedNotifyTargets(value: string | null): AgentNotifyTarget[] {
  const raw = value?.trim() ?? "";
  if (raw === "") return [];
  const parsed = agentNotifyTargetsSchema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : [];
}
```

Import `agentNotifyTargetsSchema` and `type AgentNotifyTarget` from `../domain.ts` alongside the existing domain imports.

Then find every INSERT/UPDATE that writes `skills_json` for `agents` and `agent_revisions` (search `skills_json` — the table-rebuild column lists at lines ~2387 and ~2425 are included) and add `notify_targets_json` in the same position, serialising with `JSON.stringify(agent.notifyTargets ?? [])`.

- [ ] **Step 6: Run the test to verify it passes**

Run: `bun test tests/notify-target-registry.test.ts`
Expected: PASS.

- [ ] **Step 7: Run the full suite and typecheck**

Run: `bun test && bun run typecheck`
Expected: PASS. The table-rebuild migrations enumerate columns explicitly; a missed list shows up here as a column-count mismatch.

- [ ] **Step 8: Commit**

```bash
git add src/storage/registry.ts tests/notify-target-registry.test.ts
git commit -m "feat(notify): persist per-agent notify targets in the registry"
```

---

### Task 5: Target store

**Files:**
- Create: `src/notify/target-store.ts`
- Test: `tests/notify-target-store.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CredentialStore } from "../src/secrets/credential-store.ts";
import {
  notifyRobotSecretRef,
  parseRobotCredential,
  resolveNotifyTargets,
  robotCredentialDocument,
} from "../src/notify/target-store.ts";

const roots: string[] = [];

function openStore(): CredentialStore {
  const root = mkdtempSync(join(tmpdir(), "voxloom-notify-"));
  roots.push(root);
  return CredentialStore.open(join(root, "credentials.json"));
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const ACCESS_TOKEN = "112679bdcac3ad8e0eb8073035a2a7bb";
const SECRET = "SECc40147fdb1ea7808c620b50c15f10eaf";

describe("notifyRobotSecretRef", () => {
  test("is namespaced and deterministic", () => {
    expect(notifyRobotSecretRef("agent-1", "ops-group"))
      .toBe("notify-robot:agent-1:ops-group");
  });

  test("rejects a name that would break the namespace", () => {
    expect(() => notifyRobotSecretRef("agent-1", "ops:group")).toThrow();
  });
});

describe("robotCredentialDocument", () => {
  test("round-trips through parse", () => {
    const document = robotCredentialDocument(ACCESS_TOKEN, SECRET);
    expect(parseRobotCredential(document)).toEqual({
      accessToken: ACCESS_TOKEN,
      secret: SECRET,
    });
  });

  test("rejects a document holding the wrong shape", () => {
    expect(() => parseRobotCredential('{"schemaVersion":1,"accessToken":"a"}')).toThrow();
    expect(() => parseRobotCredential("not json")).toThrow();
    expect(() => parseRobotCredential('{"schemaVersion":2,"accessToken":"a","secret":"s"}'))
      .toThrow();
  });
});

describe("resolveNotifyTargets", () => {
  test("joins registry metadata with the credential store", () => {
    const store = openStore();
    const generation = store.putDingTalkSecret(
      notifyRobotSecretRef("agent-1", "ops-group"),
      robotCredentialDocument(ACCESS_TOKEN, SECRET),
    );
    const resolved = resolveNotifyTargets({
      credentials: store,
      agentId: "agent-1",
      targets: [{
        name: "ops-group",
        displayName: "运维群",
        secretRef: notifyRobotSecretRef("agent-1", "ops-group"),
        secretGeneration: generation,
      }],
    });
    expect(resolved).toEqual([{
      name: "ops-group",
      displayName: "运维群",
      accessToken: ACCESS_TOKEN,
      secret: SECRET,
    }]);
  });

  test("drops a target whose credential generation moved on", () => {
    const store = openStore();
    const ref = notifyRobotSecretRef("agent-1", "ops-group");
    store.putDingTalkSecret(ref, robotCredentialDocument(ACCESS_TOKEN, SECRET));
    const resolved = resolveNotifyTargets({
      credentials: store,
      agentId: "agent-1",
      targets: [{ name: "ops-group", displayName: "d", secretRef: ref, secretGeneration: 99 }],
    });
    expect(resolved).toEqual([]);
  });

  test("drops a target whose credential is missing rather than throwing", () => {
    const store = openStore();
    const resolved = resolveNotifyTargets({
      credentials: store,
      agentId: "agent-1",
      targets: [{
        name: "ops-group",
        displayName: "d",
        secretRef: notifyRobotSecretRef("agent-1", "ops-group"),
        secretGeneration: 1,
      }],
    });
    expect(resolved).toEqual([]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test tests/notify-target-store.test.ts`
Expected: FAIL — cannot resolve `../src/notify/target-store.ts`.

- [ ] **Step 3: Write the implementation**

```ts
import { z } from "zod";

import type { AgentNotifyTarget } from "../domain.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";

/**
 * Per-Agent DingTalk robot credentials.
 *
 * registry.sqlite is 0644 on disk, so the access token and signing secret must
 * never live in an agent row. Only the non-secret metadata does; the credential
 * document lives in the 0600 credentials.json behind a secretRef, exactly like
 * ChannelConnection.
 */
const REF_NAMESPACE = "notify-robot";
const SEGMENT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const robotCredentialSchema = z
  .object({
    schemaVersion: z.literal(1),
    accessToken: z.string().trim().min(1).max(512),
    secret: z.string().trim().min(1).max(512),
  })
  .strict();

export interface ResolvedNotifyTarget {
  name: string;
  displayName: string;
  accessToken: string;
  secret: string;
}

export function notifyRobotSecretRef(agentId: string, targetName: string): string {
  if (!SEGMENT.test(targetName)) {
    throw new Error(`notify target name ${targetName} is not canonical kebab-case`);
  }
  const scopedAgentId = agentId.trim();
  if (scopedAgentId === "" || scopedAgentId.includes(":")) {
    throw new Error("agent id must not be empty or contain a colon");
  }
  return `${REF_NAMESPACE}:${scopedAgentId}:${targetName}`;
}

export function robotCredentialDocument(accessToken: string, secret: string): string {
  const document = robotCredentialSchema.parse({
    schemaVersion: 1,
    accessToken: accessToken.trim(),
    secret: secret.trim(),
  });
  return JSON.stringify(document);
}

export function parseRobotCredential(value: string): { accessToken: string; secret: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("robot credential is not valid JSON");
  }
  const document = robotCredentialSchema.parse(parsed);
  return { accessToken: document.accessToken, secret: document.secret };
}

/**
 * Resolve an Agent's configured targets into sendable credentials. A target
 * whose secret is missing, malformed, or re-credentialed behind the agent row's
 * generation is dropped rather than thrown: one broken webhook must not stop the
 * Agent from pushing to its remaining targets, and the drop is visible in the
 * server's tool response.
 */
export function resolveNotifyTargets(input: {
  credentials: Pick<CredentialStore, "getDingTalkSecret">;
  agentId: string;
  targets: readonly AgentNotifyTarget[];
}): ResolvedNotifyTarget[] {
  const resolved: ResolvedNotifyTarget[] = [];
  for (const target of input.targets) {
    let credential: { value: string; generation: number };
    try {
      credential = input.credentials.getDingTalkSecret(target.secretRef);
    } catch {
      continue;
    }
    if (credential.generation !== target.secretGeneration) continue;
    let parsed: { accessToken: string; secret: string };
    try {
      parsed = parseRobotCredential(credential.value);
    } catch {
      continue;
    }
    resolved.push({
      name: target.name,
      displayName: target.displayName,
      accessToken: parsed.accessToken,
      secret: parsed.secret,
    });
  }
  return resolved;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `bun test tests/notify-target-store.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/notify/target-store.ts tests/notify-target-store.test.ts
git commit -m "feat(notify): resolve per-agent robot credentials from the 0600 store"
```

---

### Task 6: Push server config

**Files:**
- Create: `src/notify/push-config.ts`
- Test: `tests/notify-push-config.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, test } from "bun:test";

import {
  appendNotifyPushInstruction,
  NOTIFY_PUSH_SERVER_NAME,
  NOTIFY_PUSH_TOOL_PREFIX,
  notifyPushMcpServerConfig,
  notifyPushToolInstruction,
} from "../src/notify/push-config.ts";

const TARGETS = [{ name: "ops-group", displayName: "运维群" }];

describe("notifyPushMcpServerConfig", () => {
  test("mirrors the web access MCP config shape", () => {
    expect(notifyPushMcpServerConfig("http://127.0.0.1:9/mcp", "tok")).toEqual({
      type: "http",
      url: "http://127.0.0.1:9/mcp",
      enabled: true,
      timeout: 30,
      label: "VoxLoom Notify",
      tool_prefix: NOTIFY_PUSH_TOOL_PREFIX,
      headers: { authorization: "Bearer tok" },
    });
  });

  test("names the server distinctly from the web access server", () => {
    expect(NOTIFY_PUSH_SERVER_NAME).toBe("voxloom-notify");
    expect(NOTIFY_PUSH_TOOL_PREFIX).toBe("voxloom_notify");
  });
});

describe("notifyPushToolInstruction", () => {
  test("lists the target names the agent may push to", () => {
    const text = notifyPushToolInstruction(TARGETS);
    expect(text).toContain("dingtalk_push");
    expect(text).toContain("ops-group");
    expect(text).toContain("运维群");
  });

  test("states that the channel is outbound-only", () => {
    expect(notifyPushToolInstruction(TARGETS)).toContain("never");
  });

  test("warns about the per-minute ceiling", () => {
    expect(notifyPushToolInstruction(TARGETS)).toContain("15");
  });
});

describe("appendNotifyPushInstruction", () => {
  test("returns a copy untouched when there are no targets", () => {
    const instructions = ["base"];
    expect(appendNotifyPushInstruction(instructions, [])).toEqual(["base"]);
    expect(appendNotifyPushInstruction(instructions, [])).not.toBe(instructions);
  });

  test("appends when targets exist", () => {
    expect(appendNotifyPushInstruction(["base"], TARGETS)).toHaveLength(2);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test tests/notify-push-config.test.ts`
Expected: FAIL — cannot resolve `../src/notify/push-config.ts`.

- [ ] **Step 3: Write the implementation**

```ts
import { ROBOT_MINUTE_LIMIT } from "./dingtalk-robot.ts";

/**
 * Mirror of src/web/access-config.ts. The MCP server is registered per
 * repository_id by the runtime host; these helpers keep the naming and config
 * shape consistent with the web access server so the runtime treats both the
 * same way.
 */
export const NOTIFY_PUSH_SERVER_NAME = "voxloom-notify";
export const NOTIFY_PUSH_TOOL_PREFIX = "voxloom_notify";

/** Deliberately below ROBOT_MINUTE_LIMIT: crossing it bans delivery for 10 min. */
export const NOTIFY_PUSH_PER_MINUTE = Math.max(1, Math.floor(ROBOT_MINUTE_LIMIT * 0.75));

export interface NotifyPushTargetDescriptor {
  name: string;
  displayName: string;
}

export function notifyPushMcpServerConfig(
  url: string,
  token: string,
): Record<string, unknown> {
  return {
    type: "http",
    url,
    enabled: true,
    timeout: 30,
    label: "VoxLoom Notify",
    tool_prefix: NOTIFY_PUSH_TOOL_PREFIX,
    headers: { authorization: `Bearer ${token}` },
  };
}

export function notifyPushToolInstruction(
  targets: readonly NotifyPushTargetDescriptor[],
): string {
  const list = targets
    .map((target) => `- ${target.name} (${target.displayName})`)
    .join("\n");
  return [
    "DINGTALK NOTIFY PUSH",
    "One tool is available: dingtalk_push. It posts a message to a DingTalk group robot.",
    "Configured targets:",
    list,
    "Pass `target` only when more than one is configured; omit it for a single target.",
    "Provide `title` to send markdown, or omit it to send plain text.",
    "This channel is outbound-only: it can never read group history and never receives replies, so do not promise anyone that you will see a response.",
    `The robot is limited to ${NOTIFY_PUSH_PER_MINUTE} messages per minute; pushing more is refused locally, because DingTalk itself bans delivery for ten minutes past ${ROBOT_MINUTE_LIMIT}.`,
    "Push a completion summary once, when the work is actually finished. Do not narrate progress step by step.",
  ].join("\n");
}

export function appendNotifyPushInstruction(
  instructions: readonly string[],
  targets: readonly NotifyPushTargetDescriptor[],
): string[] {
  if (targets.length === 0) return [...instructions];
  return [...instructions, notifyPushToolInstruction(targets)];
}

export function warnNotifyPushMcp(message: string, detail = ""): void {
  const suffix = detail.trim() === "" ? "" : ` (${detail.trim().slice(0, 300)})`;
  process.stderr.write(`[voxloom] notify push mcp: ${message}${suffix}\n`);
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `bun test tests/notify-push-config.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/notify/push-config.ts tests/notify-push-config.test.ts
git commit -m "feat(notify): add MCP config and prompt instruction for robot push"
```

---

### Task 7: Push server

**Files:**
- Create: `src/notify/push-server.ts`
- Test: `tests/notify-push-server.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { afterEach, describe, expect, test } from "bun:test";

import { startNotifyPushServer, type NotifyPushServerHandle } from "../src/notify/push-server.ts";
import type { ResolvedNotifyTarget } from "../src/notify/target-store.ts";

const handles: NotifyPushServerHandle[] = [];

afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close();
});

const TARGET: ResolvedNotifyTarget = {
  name: "ops-group",
  displayName: "运维群",
  accessToken: "tok-abc",
  secret: "SECdeadbeef",
};

interface Options {
  targets?: Record<string, ResolvedNotifyTarget[]>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  perMinute?: number;
}

async function start(options: Options = {}) {
  const sent: { url: string; body: unknown }[] = [];
  const fetchImpl = options.fetchImpl ?? (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response('{"errcode":0,"errmsg":"ok"}', { status: 200 });
  }) as unknown as typeof fetch;

  const handle = await startNotifyPushServer({
    resolveTargets: async (agentId) => options.targets?.[agentId] ?? [],
    fetchImpl,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.perMinute === undefined ? {} : { perMinute: options.perMinute }),
    port: 0,
  });
  handles.push(handle);
  return { handle, sent };
}

async function rpc(handle: NotifyPushServerHandle, token: string, payload: unknown) {
  const response = await fetch(handle.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  return (await response.json()) as Record<string, unknown>;
}

function callTool(token: string, args: unknown) {
  return { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "dingtalk_push", arguments: args } };
}

describe("startNotifyPushServer", () => {
  test("rejects a missing bearer token", async () => {
    const { handle } = await start();
    const response = await fetch(handle.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(401);
  });

  test("lists exactly one tool", async () => {
    const { handle } = await start({ targets: { "agent-1": [TARGET] } });
    const token = handle.issueBinding("agent-1");
    const result = await rpc(handle, token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = (result.result as { tools: { name: string }[] }).tools;
    expect(tools.map((tool) => tool.name)).toEqual(["dingtalk_push"]);
  });

  test("issues a stable token per agent and distinct tokens across agents", async () => {
    const { handle } = await start({ targets: { "agent-1": [TARGET], "agent-2": [TARGET] } });
    expect(handle.issueBinding("agent-1")).toBe(handle.issueBinding("agent-1"));
    expect(handle.issueBinding("agent-1")).not.toBe(handle.issueBinding("agent-2"));
  });

  test("pushes markdown when a title is supplied", async () => {
    const { handle, sent } = await start({ targets: { "agent-1": [TARGET] } });
    const token = handle.issueBinding("agent-1");
    const result = await rpc(handle, token, callTool(token, { title: "完成", text: "**done**" }));
    expect((result.result as { isError: boolean }).isError).toBe(false);
    expect(sent[0]!.body).toEqual({
      msgtype: "markdown",
      markdown: { title: "完成", text: "**done**" },
    });
    expect(sent[0]!.url).toContain("access_token=tok-abc");
    expect(sent[0]!.url).toContain("sign=");
  });

  test("pushes plain text when no title is supplied", async () => {
    const { handle, sent } = await start({ targets: { "agent-1": [TARGET] } });
    const token = handle.issueBinding("agent-1");
    await rpc(handle, token, callTool(token, { text: "hello" }));
    expect(sent[0]!.body).toEqual({ msgtype: "text", text: { content: "hello" } });
  });

  test("refuses an agent that has no resolved targets", async () => {
    const { handle } = await start({ targets: {} });
    const token = handle.issueBinding("agent-none");
    const result = await rpc(handle, token, callTool(token, { text: "hello" }));
    expect((result.result as { isError: boolean }).isError).toBe(true);
    expect((result.result as { content: { text: string }[] }).content[0]!.text)
      .toContain("no notify target");
  });

  test("cannot push to another agent's target", async () => {
    const { handle, sent } = await start({
      targets: {
        "agent-1": [TARGET],
        "agent-2": [{ ...TARGET, name: "other-group" }],
      },
    });
    const token = handle.issueBinding("agent-2");
    const result = await rpc(handle, token, callTool(token, { target: "ops-group", text: "x" }));
    expect((result.result as { isError: boolean }).isError).toBe(true);
    expect(sent).toHaveLength(0);
  });

  test("requires an explicit target when more than one is configured", async () => {
    const { handle } = await start({
      targets: { "agent-1": [TARGET, { ...TARGET, name: "second" }] },
    });
    const token = handle.issueBinding("agent-1");
    const result = await rpc(handle, token, callTool(token, { text: "x" }));
    expect((result.result as { isError: boolean }).isError).toBe(true);
    expect((result.result as { content: { text: string }[] }).content[0]!.text)
      .toContain("ambiguous");
  });

  test("throttles at the per-minute ceiling and says when to retry", async () => {
    let clock = 0;
    const { handle, sent } = await start({
      targets: { "agent-1": [TARGET] },
      now: () => clock,
      perMinute: 2,
    });
    const token = handle.issueBinding("agent-1");
    expect(ok(await rpc(handle, token, callTool(token, { text: "1" })))).toBe(true);
    expect(ok(await rpc(handle, token, callTool(token, { text: "2" })))).toBe(true);
    const third = await rpc(handle, token, callTool(token, { text: "3" }));
    expect(ok(third)).toBe(false);
    expect(text(third)).toContain("rate limit");
    expect(sent).toHaveLength(2);
    clock += 60_000;
    expect(ok(await rpc(handle, token, callTool(token, { text: "4" })))).toBe(true);
  });

  test("surfaces a provider rejection without leaking the secret", async () => {
    const fetchImpl = (async () => new Response(
      '{"errcode":310000,"errmsg":"签名不匹配 SECdeadbeef"}',
      { status: 200 },
    )) as unknown as typeof fetch;
    const { handle } = await start({ targets: { "agent-1": [TARGET] }, fetchImpl });
    const token = handle.issueBinding("agent-1");
    const result = await rpc(handle, token, callTool(token, { text: "x" }));
    expect(ok(result)).toBe(false);
    expect(text(result)).toContain("310000");
    expect(text(result)).not.toContain("SECdeadbeef");
  });

  test("rejects an empty body", async () => {
    const { handle } = await start({ targets: { "agent-1": [TARGET] } });
    const token = handle.issueBinding("agent-1");
    const result = await rpc(handle, token, callTool(token, { text: "   " }));
    expect(ok(result)).toBe(false);
  });

  test("answers an unknown tool with a JSON-RPC error", async () => {
    const { handle } = await start({ targets: { "agent-1": [TARGET] } });
    const token = handle.issueBinding("agent-1");
    const result = await rpc(handle, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "shell", arguments: {} },
    });
    expect(result.error).toBeDefined();
  });
});

function ok(result: unknown): boolean {
  return (result as { result: { isError: boolean } }).result.isError === false;
}

function text(result: unknown): string {
  return (result as { result: { content: { text: string }[] } }).result.content[0]!.text;
}
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test tests/notify-push-server.test.ts`
Expected: FAIL — cannot resolve `../src/notify/push-server.ts`.

The `ok()` and `text()` helpers at the bottom of the file are function declarations, so they hoist and are usable inside the `describe` block above them.

- [ ] **Step 3: Write the implementation**

```ts
import { randomUUID } from "node:crypto";

import {
  robotMarkdown,
  robotText,
  RobotSendError,
  sendRobotMessage,
  type RobotPayload,
} from "./dingtalk-robot.ts";
import { NOTIFY_PUSH_PER_MINUTE } from "./push-config.ts";
import { TokenBucket } from "./token-bucket.ts";
import type { ResolvedNotifyTarget } from "./target-store.ts";

const PROTOCOL_VERSION = "2024-11-05";

export interface NotifyPushServerHandle {
  url: string;
  /** Binds a bearer token to one Agent. Stable per Agent for the process lifetime. */
  issueBinding(agentId: string): string;
  close(): Promise<void>;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

const TOOL_DESCRIPTORS = [
  {
    name: "dingtalk_push",
    description:
      "Post one outbound notification to a DingTalk group robot. Outbound-only: this can never read group history and never receives a reply. Supply `title` to send markdown, or omit it for plain text. Push a single completion summary, not a progress narration.",
    input_schema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Configured target name. Omit when exactly one target is configured.",
        },
        title: {
          type: "string",
          description: "Markdown card title. Omit to send plain text instead.",
        },
        text: { type: "string", description: "Message body. Markdown when a title is present." },
      },
      required: ["text"],
    },
  },
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function jsonBody(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function rpcError(id: unknown, code: number, message: string): Response {
  return jsonBody({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

function toolFailure(id: unknown, message: string): Response {
  return jsonBody({
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text: message }], isError: true },
  });
}

function toolText(id: unknown, text: string): Response {
  return jsonBody({
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text }], isError: false },
  });
}

export async function startNotifyPushServer(options: {
  resolveTargets: (agentId: string) => Promise<ResolvedNotifyTarget[]>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  perMinute?: number;
  port?: number;
}): Promise<NotifyPushServerHandle> {
  const bindings = new Map<string, string>();
  const agentTokens = new Map<string, string>();
  const buckets = new Map<string, TokenBucket>();
  const now = options.now ?? Date.now;
  const perMinute = options.perMinute ?? NOTIFY_PUSH_PER_MINUTE;

  function bucketFor(agentId: string, targetName: string): TokenBucket {
    const key = `${agentId}\u0000${targetName}`;
    const existing = buckets.get(key);
    if (existing !== undefined) return existing;
    const created = new TokenBucket({
      capacity: perMinute,
      refillPerMinute: perMinute,
      now,
    });
    buckets.set(key, created);
    return created;
  }

  const server = Bun.serve({
    port: options.port ?? 0,
    hostname: "127.0.0.1",
    fetch: async (request: Request): Promise<Response> => {
      if (request.method !== "POST") {
        return new Response(JSON.stringify({ error: "method not allowed" }), {
          status: 405,
          headers: { allow: "POST", "content-type": "application/json" },
        });
      }
      const authorization = request.headers.get("authorization") ?? "";
      const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
      const agentId = token === "" ? undefined : bindings.get(token);
      if (agentId === undefined) return jsonBody({ error: "unauthorized" }, 401);

      let parsed: JsonRpcRequest;
      try {
        parsed = (await request.json()) as JsonRpcRequest;
      } catch {
        return rpcError(null, -32700, "body is not valid JSON");
      }
      const id = parsed.id;
      const method = String(parsed.method ?? "");
      if (id === undefined) return new Response(null, { status: 202 });
      const params = record(parsed.params);

      switch (method) {
        case "initialize":
          return jsonBody({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion:
                typeof params.protocolVersion === "string"
                  ? params.protocolVersion
                  : PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: "voxloom-notify", version: "1.0.0" },
            },
          });
        case "ping":
          return jsonBody({ jsonrpc: "2.0", id, result: {} });
        case "tools/list":
          return jsonBody({ jsonrpc: "2.0", id, result: { tools: TOOL_DESCRIPTORS } });
        case "tools/call": {
          const name = String(params.name ?? "");
          if (name !== "dingtalk_push") return rpcError(id, -32602, `unknown tool ${name}`);
          const args = record(params.arguments);
          const body = String(args.text ?? "").trim();
          if (body === "") return toolFailure(id, "dingtalk_push requires a non-empty text");

          const targets = await options.resolveTargets(agentId);
          if (targets.length === 0) {
            return toolFailure(id, "this agent has no notify target with a usable credential");
          }
          const requested = typeof args.target === "string" ? args.target.trim() : "";
          const target = requested === ""
            ? targets.length === 1
              ? targets[0]!
              : undefined
            : targets.find((candidate) => candidate.name === requested);
          if (target === undefined) {
            const reason = requested === ""
              ? `target is ambiguous; choose one of ${targets.map((item) => item.name).join(", ")}`
              : `unknown notify target ${requested}`;
            return toolFailure(id, reason);
          }

          const bucket = bucketFor(agentId, target.name);
          if (!bucket.tryTake()) {
            const retrySeconds = Math.ceil(bucket.retryAfterMs() / 1000);
            return toolFailure(
              id,
              `notify rate limit reached for ${target.name}; retry in about ${retrySeconds}s. DingTalk bans delivery for ten minutes past ${perMinute * 2} per minute, so this guard is deliberate.`,
            );
          }

          const title = typeof args.title === "string" ? args.title.trim() : "";
          let payload: RobotPayload;
          try {
            payload = title === "" ? robotText(body) : robotMarkdown(title, body);
          } catch (error) {
            return toolFailure(id, `dingtalk_push payload rejected: ${(error as Error).message}`);
          }

          try {
            await sendRobotMessage({
              accessToken: target.accessToken,
              secret: target.secret,
              payload,
              ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
              now,
            });
          } catch (error) {
            const classification = error instanceof RobotSendError ? error.classification : "transient";
            const message = error instanceof Error ? error.message : String(error);
            return toolFailure(id, `dingtalk_push failed (${classification}): ${message}`);
          }
          return toolText(id, `pushed to ${target.name} (${target.displayName})`);
        }
        default:
          return rpcError(id, -32601, `unsupported method ${method}`);
      }
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    issueBinding(agentId: string): string {
      const existing = agentTokens.get(agentId);
      if (existing !== undefined) return existing;
      const issued = randomUUID().replaceAll("-", "");
      bindings.set(issued, agentId);
      agentTokens.set(agentId, issued);
      return issued;
    },
    close: async () => {
      await server.stop(true);
    },
  };
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `bun test tests/notify-push-server.test.ts`
Expected: PASS, all 12 cases green.

- [ ] **Step 5: Prove the throttle test is not vacuous (mutation check)**

Temporarily change `if (!bucket.tryTake())` to `if (false)` in `src/notify/push-server.ts`, re-run `bun test tests/notify-push-server.test.ts`, and confirm the throttle case FAILS. Restore the line and confirm green again. A test suite that survives that mutation is not testing anything.

- [ ] **Step 6: Commit**

```bash
git add src/notify/push-server.ts tests/notify-push-server.test.ts
git commit -m "feat(notify): add scoped MCP push server with per-target rate limiting"
```

---

### Task 8: Runtime wiring

**Files:**
- Modify: `src/app.ts` (near line 487 where `startWebAccessServer` is called, and near line 639 where the `Dispatcher` and runtime host options are built)
- Modify: `src/dispatch/dispatcher.ts` (line ~1093, beside `knowloomKbs`)
- Modify: `src/runtime/runtime-host.ts` (run-input type near line 181, `#ensureWebAccessMcp` call sites at lines 1316 and 1337, and a new sibling method after line 1761)
- Test: `tests/notify-push-wiring.test.ts` (create)

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, test } from "bun:test";

import { notifyPushBindingDigest } from "../src/runtime/notify-push-binding.ts";

describe("notifyPushBindingDigest", () => {
  test("is stable for an identical target list", () => {
    const targets = [{ name: "a", displayName: "A" }, { name: "b", displayName: "B" }];
    expect(notifyPushBindingDigest(targets)).toBe(notifyPushBindingDigest(targets));
  });

  test("changes when a target is added", () => {
    expect(notifyPushBindingDigest([{ name: "a", displayName: "A" }]))
      .not.toBe(notifyPushBindingDigest([{ name: "a", displayName: "A" }, { name: "b", displayName: "B" }]));
  });

  test("changes when only the display name changes", () => {
    expect(notifyPushBindingDigest([{ name: "a", displayName: "A" }]))
      .not.toBe(notifyPushBindingDigest([{ name: "a", displayName: "renamed" }]));
  });

  test("is order-insensitive so an unrelated reorder does not re-upsert", () => {
    const forward = [{ name: "a", displayName: "A" }, { name: "b", displayName: "B" }];
    const backward = [{ name: "b", displayName: "B" }, { name: "a", displayName: "A" }];
    expect(notifyPushBindingDigest(forward)).toBe(notifyPushBindingDigest(backward));
  });

  test("digests the empty list distinctly from a populated one", () => {
    expect(notifyPushBindingDigest([])).not.toBe(notifyPushBindingDigest([{ name: "a", displayName: "A" }]));
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test tests/notify-push-wiring.test.ts`
Expected: FAIL — cannot resolve `../src/runtime/notify-push-binding.ts`.

- [ ] **Step 3: Write the binding digest helper**

Create `src/runtime/notify-push-binding.ts`:

```ts
import { createHash } from "node:crypto";

export interface NotifyPushBindingTarget {
  name: string;
  displayName: string;
}

/**
 * The runtime registers MCP servers per repository_id, so the notify binding has
 * to be re-upserted whenever the set of targets an Agent may push to changes.
 * Sorting first makes the digest order-insensitive: an unrelated reorder of the
 * agent row must not churn the runtime's MCP registration.
 */
export function notifyPushBindingDigest(
  targets: readonly NotifyPushBindingTarget[],
): string {
  const canonical = targets
    .map((target) => ({ name: target.name, displayName: target.displayName }))
    .sort((left, right) => left.name.localeCompare(right.name));
  return createHash("sha256")
    .update(JSON.stringify(canonical))
    .digest("hex");
}
```

Run: `bun test tests/notify-push-wiring.test.ts`
Expected: PASS.

- [ ] **Step 4: Start the server in `src/app.ts`**

Beside the existing `webAccessServer = await startWebAccessServer({ config: webAccessConfig });` (line ~487), add:

```ts
      notifyPushServer = await startNotifyPushServer({
        resolveTargets: async (agentId) => {
          const agent = registry.getAgent(agentId);
          if (agent === null) return [];
          return resolveNotifyTargets({
            credentials,
            agentId,
            targets: agent.notifyTargets,
          });
        },
      });
```

Declare `notifyPushServer` next to the `webAccessServer` declaration, import `startNotifyPushServer` from `./notify/push-server.ts` and `resolveNotifyTargets` from `./notify/target-store.ts`, and close it in the same teardown block that closes `webAccessServer`.

Then pass the binding into the runtime host options next to the existing `webAccess` option:

```ts
        notifyPush: () => (notifyPushServer === null ? null : {
          url: notifyPushServer.url,
          issueBinding: (agentId: string) => notifyPushServer.issueBinding(agentId),
        }),
```

- [ ] **Step 5: Pass the agent's targets through the dispatcher**

In `src/dispatch/dispatcher.ts`, immediately after `knowloomKbs: agent.knowloomKbs,` (line ~1093), add:

```ts
            notifyTargets: agent.notifyTargets,
```

Search the file for every other place that builds the same run-input literal (there is more than one run path — coding tasks and assistant turns are built separately) and add the identical line to each. `grep -n "knowloomKbs:" src/dispatch/dispatcher.ts` lists them all.

- [ ] **Step 6: Add `#ensureNotifyPushMcp` to the runtime host**

In `src/runtime/runtime-host.ts`:

Add to the run-input interface near line 181, beside `webAccessEnabled?: boolean;`:

```ts
  notifyTargets?: AgentNotifyTarget[];
```

Add the host option beside `webAccess?: () => WebAccessBinding | null;` (line ~284):

```ts
  notifyPush?: () => { url: string; issueBinding(agentId: string): string } | null;
```

Add state beside `#webAccessMcpState` (line ~546):

```ts
  readonly #notifyPushMcpState = new Map<string, { digest: string; url: string; enabled: boolean }>();
```

Then add the method immediately after `#ensureWebAccessMcp` (which ends at line 1761):

```ts
  async #ensureNotifyPushMcp(
    repositoryId: string,
    agentId: string | undefined,
    targets: readonly AgentNotifyTarget[],
  ): Promise<void> {
    const binding = this.#notifyPush?.() ?? null;
    if (binding === null || agentId === undefined || targets.length === 0) return;
    const digest = notifyPushBindingDigest(targets);
    const previous = this.#notifyPushMcpState.get(repositoryId);
    // The token is part of the key: two Agents sharing one coding workspace
    // resolve last-writer-wins, and the digest change is what forces the
    // re-upsert instead of leaving a stale binding attached.
    if (previous !== undefined && previous.digest === digest && previous.url === binding.url) {
      return;
    }
    try {
      await this.#dispatchResult("runtime.coding.upsert_mcp", {
        repository_id: repositoryId,
        name: NOTIFY_PUSH_SERVER_NAME,
        config: notifyPushMcpServerConfig(binding.url, binding.issueBinding(agentId)),
      });
      this.#notifyPushMcpState.set(repositoryId, { digest, url: binding.url, enabled: true });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      warnNotifyPushMcp("runtime.coding.upsert_mcp failed", detail);
      this.#notifyPushMcpState.set(repositoryId, { digest, url: binding.url, enabled: false });
    }
  }
```

Call it at both sites where `#ensureWebAccessMcp` is called (lines 1316 and 1337), passing the agent id and `input.notifyTargets ?? []`. Import `NOTIFY_PUSH_SERVER_NAME`, `notifyPushMcpServerConfig`, `warnNotifyPushMcp` from `../notify/push-config.ts`, `notifyPushBindingDigest` from `./notify-push-binding.ts`, and `type AgentNotifyTarget` from `../domain.ts`.

- [ ] **Step 7: Append the tool instruction to the prompt**

Find where `appendWebAccessInstruction` is applied to the instruction list (`grep -n "appendWebAccessInstruction" src/`), and apply `appendNotifyPushInstruction` immediately after it, passing the same agent's resolved targets mapped to `{name, displayName}`.

- [ ] **Step 8: Run the suite and typecheck**

Run: `bun test && bun run typecheck`
Expected: PASS. A missing run-input literal from Step 5 shows up here as a typecheck error on `notifyTargets`.

- [ ] **Step 9: Commit**

```bash
git add src/runtime/notify-push-binding.ts src/runtime/runtime-host.ts src/dispatch/dispatcher.ts src/app.ts tests/notify-push-wiring.test.ts
git commit -m "feat(notify): wire per-agent robot push into runtime MCP registration"
```

---

### Task 9: CLI configuration surface

**Files:**
- Modify: `src/cli.ts` (usage text near line 93, dispatch near line 1302)
- Test: `tests/notify-cli.test.ts` (create)

- [ ] **Step 1: Write the failing test**

```ts
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runNotifyCommand } from "../src/notify/cli.ts";
import { Registry } from "../src/storage/registry.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";

const roots: string[] = [];
const registries: Registry[] = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-notify-cli-"));
  roots.push(root);
  const registry = Registry.open(join(root, "registry.sqlite"));
  registries.push(registry);
  const credentials = CredentialStore.open(join(root, "credentials.json"));
  const agent = registry.createAgent({
    displayName: "Release Bot",
    modelId: "fixture:model",
  });
  const tokenFile = join(root, "token");
  const secretFile = join(root, "secret");
  writeFileSync(tokenFile, "tok-abc\n", { mode: 0o600 });
  writeFileSync(secretFile, "SECdeadbeef\n", { mode: 0o600 });
  return { root, registry, credentials, agentId: agent.agentId, tokenFile, secretFile };
}

afterEach(() => {
  for (const registry of registries.splice(0)) registry.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("voxloom notify set", () => {
  test("stores the credential and records the target on the agent", () => {
    const context = fixture();
    runNotifyCommand(["set", "--agent", context.agentId, "--name", "ops-group",
      "--label", "运维群", "--token-file", context.tokenFile, "--secret-file", context.secretFile],
      { registry: context.registry, credentials: context.credentials, dataDir: context.root });

    const agent = context.registry.getAgent(context.agentId)!;
    expect(agent.notifyTargets).toHaveLength(1);
    expect(agent.notifyTargets[0]!.name).toBe("ops-group");
    expect(agent.notifyTargets[0]!.secretGeneration).toBe(1);

    const stored = context.credentials.getDingTalkSecret(agent.notifyTargets[0]!.secretRef);
    expect(stored.value).toContain("tok-abc");
    // The registry must never hold the credential itself.
    expect(JSON.stringify(agent.notifyTargets)).not.toContain("SECdeadbeef");
  });

  test("bumps the generation on a re-set so a stale binding is dropped", () => {
    const context = fixture();
    const args = ["set", "--agent", context.agentId, "--name", "ops-group",
      "--label", "运维群", "--token-file", context.tokenFile, "--secret-file", context.secretFile];
    const options = { registry: context.registry, credentials: context.credentials, dataDir: context.root };
    runNotifyCommand(args, options);
    runNotifyCommand(args, options);
    expect(context.registry.getAgent(context.agentId)!.notifyTargets[0]!.secretGeneration).toBe(2);
  });

  test("rejects a non-kebab-case name", () => {
    const context = fixture();
    expect(() => runNotifyCommand(
      ["set", "--agent", context.agentId, "--name", "Ops Group",
        "--token-file", context.tokenFile, "--secret-file", context.secretFile],
      { registry: context.registry, credentials: context.credentials, dataDir: context.root },
    )).toThrow();
  });

  test("refuses to read a secret from argv", () => {
    const context = fixture();
    expect(() => runNotifyCommand(
      ["set", "--agent", context.agentId, "--name", "ops-group", "--secret", "SECinline"],
      { registry: context.registry, credentials: context.credentials, dataDir: context.root },
    )).toThrow("file");
  });
});

describe("voxloom notify list / remove", () => {
  test("lists targets without revealing the credential", () => {
    const context = fixture();
    runNotifyCommand(["set", "--agent", context.agentId, "--name", "ops-group",
      "--label", "运维群", "--token-file", context.tokenFile, "--secret-file", context.secretFile],
      { registry: context.registry, credentials: context.credentials, dataDir: context.root });
    const printed: string[] = [];
    runNotifyCommand(["list", "--agent", context.agentId],
      { registry: context.registry, credentials: context.credentials, dataDir: context.root, out: (line) => printed.push(line) });
    const output = printed.join("\n");
    expect(output).toContain("ops-group");
    expect(output).not.toContain("SECdeadbeef");
    expect(output).not.toContain("tok-abc");
  });

  test("remove deletes both the row entry and the credential", () => {
    const context = fixture();
    runNotifyCommand(["set", "--agent", context.agentId, "--name", "ops-group",
      "--token-file", context.tokenFile, "--secret-file", context.secretFile],
      { registry: context.registry, credentials: context.credentials, dataDir: context.root });
    const ref = context.registry.getAgent(context.agentId)!.notifyTargets[0]!.secretRef;
    runNotifyCommand(["remove", "--agent", context.agentId, "--name", "ops-group"],
      { registry: context.registry, credentials: context.credentials, dataDir: context.root });
    expect(context.registry.getAgent(context.agentId)!.notifyTargets).toEqual([]);
    expect(() => context.credentials.getDingTalkSecret(ref)).toThrow();
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test tests/notify-cli.test.ts`
Expected: FAIL — cannot resolve `../src/notify/cli.ts`.

- [ ] **Step 3: Write the implementation**

Create `src/notify/cli.ts`:

```ts
import { readFileSync } from "node:fs";

import type { AgentNotifyTarget } from "../domain.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import { notifyRobotSecretRef, robotCredentialDocument } from "./target-store.ts";

export interface NotifyCommandContext {
  registry: {
    getAgent(agentId: string): { agentId: string; revision: number; notifyTargets: AgentNotifyTarget[] } | null;
    updateAgentNotifyTargets(agentId: string, targets: AgentNotifyTarget[]): void;
  };
  credentials: Pick<CredentialStore, "putDingTalkSecret" | "getDingTalkSecret" | "deleteDingTalkSecret">;
  dataDir: string;
  out?: (line: string) => void;
}

const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function readFlags(argv: readonly string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) continue;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`flag ${arg} requires a value`);
    }
    flags.set(arg.slice(2), value);
    index += 1;
  }
  return flags;
}

function required(flags: Map<string, string>, name: string): string {
  const value = flags.get(name)?.trim() ?? "";
  if (value === "") throw new Error(`--${name} is required`);
  return value;
}

/**
 * Credentials are read from files only. Accepting them as argv would expose
 * them in `ps` output and shell history for the lifetime of the process table.
 */
function readCredentialFile(flags: Map<string, string>, kind: "token" | "secret"): string {
  if (flags.has(kind)) {
    throw new Error(`--${kind} is not accepted; pass --${kind}-file instead so the value stays out of ps and shell history`);
  }
  const path = required(flags, `${kind}-file`);
  const value = readFileSync(path, "utf8").trim();
  if (value === "") throw new Error(`${kind} file ${path} is empty`);
  return value;
}

export function runNotifyCommand(argv: readonly string[], context: NotifyCommandContext): void {
  const command = argv[0] ?? "";
  const flags = readFlags(argv.slice(1));
  const emit = context.out ?? ((line: string) => process.stdout.write(`${line}\n`));

  switch (command) {
    case "set": {
      const agentId = required(flags, "agent");
      const name = required(flags, "name");
      if (!NAME_PATTERN.test(name)) {
        throw new Error(`notify target name ${name} must be lowercase kebab-case`);
      }
      const agent = context.registry.getAgent(agentId);
      if (agent === null) throw new Error(`agent ${agentId} does not exist`);

      const accessToken = readCredentialFile(flags, "token");
      const secret = readCredentialFile(flags, "secret");
      const secretRef = notifyRobotSecretRef(agentId, name);
      const generation = context.credentials.putDingTalkSecret(
        secretRef,
        robotCredentialDocument(accessToken, secret),
      );
      const label = flags.get("label")?.trim() || name;
      const remaining = agent.notifyTargets.filter((target) => target.name !== name);
      context.registry.updateAgentNotifyTargets(agentId, [
        ...remaining,
        { name, displayName: label, secretRef, secretGeneration: generation },
      ]);
      emit(`notify target ${name} set for agent ${agentId} (credential generation ${generation})`);
      return;
    }
    case "list": {
      const agentId = required(flags, "agent");
      const agent = context.registry.getAgent(agentId);
      if (agent === null) throw new Error(`agent ${agentId} does not exist`);
      if (agent.notifyTargets.length === 0) {
        emit(`agent ${agentId} has no notify target`);
        return;
      }
      for (const target of agent.notifyTargets) {
        emit(`${target.name}\t${target.displayName}\tgeneration=${target.secretGeneration}\tref=${target.secretRef}`);
      }
      return;
    }
    case "remove": {
      const agentId = required(flags, "agent");
      const name = required(flags, "name");
      const agent = context.registry.getAgent(agentId);
      if (agent === null) throw new Error(`agent ${agentId} does not exist`);
      const target = agent.notifyTargets.find((candidate) => candidate.name === name);
      if (target !== undefined) context.credentials.deleteDingTalkSecret(target.secretRef);
      context.registry.updateAgentNotifyTargets(
        agentId,
        agent.notifyTargets.filter((candidate) => candidate.name !== name),
      );
      emit(`notify target ${name} removed from agent ${agentId}`);
      return;
    }
    default:
      throw new Error(`unknown notify command ${command}; expected set|list|remove|test`);
  }
}
```

Then add `updateAgentNotifyTargets(agentId, targets)` to `src/storage/registry.ts`, following the exact shape of `setInstallationWebAccess` (line ~4095): an optimistic-concurrency UPDATE guarded by `expectedRevision`, bumping `revision` and `updated_at`. Wire the CLI subcommand into `src/cli.ts` beside the existing `config` dispatch (line ~1302) and add the usage line near line 93:

```
  voxloom [--data-dir PATH] notify set --agent ID --name NAME [--label TEXT] --token-file PATH --secret-file PATH
  voxloom [--data-dir PATH] notify list --agent ID
  voxloom [--data-dir PATH] notify remove --agent ID --name NAME
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `bun test tests/notify-cli.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/notify/cli.ts src/cli.ts src/storage/registry.ts tests/notify-cli.test.ts
git commit -m "feat(notify): add voxloom notify CLI for per-agent robot targets"
```

---

### Task 10: Live gate and docs

**Files:**
- Create: `scripts/live-notify-gate.ts`
- Modify: `package.json` (scripts block), `CHANGELOG.md`
- Modify: `AGENTS.md` (validation section)

- [ ] **Step 1: Write the live gate**

Model it on `scripts/live-dingtalk-gate.ts`. It must refuse to run unless explicitly opted in, and must never print a credential:

```ts
#!/usr/bin/env bun
/**
 * Opt-in live gate: really sends one message to a real DingTalk group robot.
 *
 *   VOXLOOM_NOTIFY_GATE=1 \
 *   VOXLOOM_NOTIFY_TOKEN_FILE=$HOME/.voxloom/dingtalk-robot-token \
 *   VOXLOOM_NOTIFY_SECRET_FILE=$HOME/.voxloom/dingtalk-robot-secret \
 *   bun scripts/live-notify-gate.ts
 *
 * Exits 0 only when the provider answers errcode 0. Skips with exit 0 when
 * VOXLOOM_NOTIFY_GATE is not exactly "1", so `bun run verify` never sends.
 */
import { readFileSync } from "node:fs";

import { robotMarkdown, RobotSendError, sendRobotMessage } from "../src/notify/dingtalk-robot.ts";

if (process.env.VOXLOOM_NOTIFY_GATE !== "1") {
  process.stdout.write("notify live gate skipped: set VOXLOOM_NOTIFY_GATE=1 to send a real message\n");
  process.exit(0);
}

const tokenFile = process.env.VOXLOOM_NOTIFY_TOKEN_FILE ?? "";
const secretFile = process.env.VOXLOOM_NOTIFY_SECRET_FILE ?? "";
if (tokenFile === "" || secretFile === "") {
  process.stderr.write("notify live gate requires VOXLOOM_NOTIFY_TOKEN_FILE and VOXLOOM_NOTIFY_SECRET_FILE\n");
  process.exit(2);
}

const accessToken = readFileSync(tokenFile, "utf8").trim();
const secret = readFileSync(secretFile, "utf8").trim();

try {
  await sendRobotMessage({
    accessToken,
    secret,
    payload: robotMarkdown(
      "VoxLoom notify gate",
      `### ✅ live gate passed\n\nThe outbound robot push path is wired end to end.\n\n<font color=#8c8c8c>${new Date().toISOString()}</font>`,
    ),
  });
  process.stdout.write("notify live gate passed: errcode 0\n");
  process.exit(0);
} catch (error) {
  if (error instanceof RobotSendError) {
    process.stderr.write(`notify live gate failed: errcode ${error.errcode} (${error.classification}) ${error.message}\n`);
  } else {
    process.stderr.write(`notify live gate failed: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  process.exit(1);
}
```

- [ ] **Step 2: Register the script**

In `package.json`, beside `"gate:dingtalk:legacy"`, add:

```json
    "gate:notify:live": "bun scripts/live-notify-gate.ts",
```

- [ ] **Step 3: Verify the gate skips by default**

Run: `bun run gate:notify:live`
Expected: `notify live gate skipped: ...` and exit 0. Nothing is sent.

- [ ] **Step 4: Run the gate for real**

Run:
```bash
VOXLOOM_NOTIFY_GATE=1 \
VOXLOOM_NOTIFY_TOKEN_FILE=$HOME/.voxloom/dingtalk-robot-token \
VOXLOOM_NOTIFY_SECRET_FILE=$HOME/.voxloom/dingtalk-robot-secret \
bun run gate:notify:live
```
Expected: `notify live gate passed: errcode 0`, and one markdown card appears in the group. Confirm whether `<font color=...>` rendered or leaked as a literal tag, and record the answer in the CHANGELOG entry — it decides whether the prompt instruction may allow colour markup.

- [ ] **Step 5: Update the docs**

Add a `CHANGELOG.md` entry describing the capability, the outbound-only constraint, the 15/min local guard against DingTalk's 20/min cliff, and the `<font>` rendering finding from Step 4.

In `AGENTS.md`, under "Default validation", note that `bun run verify` never sends a live notification and that `bun run gate:notify:live` requires explicit opt-in.

- [ ] **Step 6: Commit**

```bash
git add scripts/live-notify-gate.ts package.json CHANGELOG.md AGENTS.md
git commit -m "test(notify): add opt-in live gate for DingTalk robot push"
```

---

### Task 11: Verification and review

- [ ] **Step 1: Full local gate**

Run: `bun install --frozen-lockfile && bun run verify`
Expected: PASS. Note that `verify` is `bun test && bun run typecheck && bun run compile && bun run smoke:compiled`, and the first three gates depend on the sibling `../flyclaw-runtime` checkout being present and current. If a failure looks unrelated to `src/notify/`, attribute it by stage before changing anything.

- [ ] **Step 2: Prove the new tests are not vacuous**

For each mutation below, apply it, run `bun test tests/notify-*.test.ts`, confirm a FAIL, then revert and confirm green:

| Mutation | Must break |
|---|---|
| `signRobotRequest`: `.digest("base64")` → `.digest("hex")` | the openssl vector case |
| `signRobotRequest`: drop `encodeURIComponent` | the URL-safety case |
| `sendRobotMessage`: `status === 200 && errcode === 0` → `status === 200` | the errcode-310000-behind-HTTP-200 case |
| `classifyRobotErrcode`: `410100` → `"transient"` | the throttle classification case |
| `TokenBucket.#refill`: remove the backwards-clock guard | the clock-skew case |
| `push-server`: `if (!bucket.tryTake())` → `if (false)` | the throttle case |
| `push-server`: look up targets by name across all agents instead of the bound agent | the cross-agent isolation case |
| `target-store`: drop the `generation !== target.secretGeneration` check | the stale-generation case |

- [ ] **Step 3: Two-stage review**

Dispatch a reviewer subagent over the whole change with explicit instruction not to trust this plan or any prior report, and to read the diff and the tests independently. Require it to check specifically:

1. Does any code path write an access token or signing secret into `registry.sqlite` (0644), a log line, an error message, or an MCP tool response?
2. Can an Agent bound to `agent-A` push to a target configured only on `agent-B`?
3. Is the token bucket keyed so that two targets on one Agent do not share a budget, and two Agents on one target do not either?
4. Does `#ensureNotifyPushMcp` leave a stale binding attached when an Agent's targets are removed entirely? (The early return on `targets.length === 0` skips the upsert — confirm whether the previously registered MCP server must instead be disabled, mirroring `knowloomMcpServerConfig(..., { enabled: false })` at `runtime-host.ts:1696`.)
5. Does every run-input literal in `dispatcher.ts` carry `notifyTargets`, or only the first one found?

Item 4 is the most likely real defect in this plan. Resolve it before merging rather than deferring.

- [ ] **Step 4: Address review findings, then re-run verify**

Run: `bun run verify`
Expected: PASS after any fix.

- [ ] **Step 5: Dual remote submit**

Per `AGENTS.md`, a submit is incomplete until both remotes carry the change. Cherry-pick across the two unrelated histories; never merge them and never push the same SHA to both.

```bash
git push alibaba HEAD:master
git checkout origin-publish
git cherry-pick <each commit from this plan>
git push origin HEAD:main
git checkout master
```

---

## Out of scope

Recorded so they are not silently assumed:

- **Console UI.** No agent-editor section for notify targets; the CLI is the surface.
- **Inbound.** Custom robots have no callback channel. Anything interactive belongs on the existing `dingtalk-stream` connection.
- **`notification-service.ts` fan-out.** Task completion does not yet push automatically; the Agent decides to call the tool. If a guaranteed post-task push is later wanted, that is path B from the design discussion and is a separate plan.
- **Non-DingTalk sinks.** `src/notify/` is deliberately named for the concept, but only the DingTalk robot protocol is implemented.
