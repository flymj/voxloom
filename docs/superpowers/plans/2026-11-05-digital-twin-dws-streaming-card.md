# Digital Twin DWS Streaming Card Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give every admitted digital-twin group task one DWS streaming card that appears immediately, shows safe progress, then collapses to the final answer.

**Architecture:** TwinHost.tick owns the lifecycle. A private `twin-cards.sqlite` ledger stores task-to-`bizId`; a pure projection maps run events to trace text; `ManagedTwinDwsPort` executes host-built DWS card commands; the existing TwinDelivery state machine supplies the final answer and text fallback.

**Tech Stack:** TypeScript, Bun test, DWS managed CLI, SQLite (bun:sqlite), existing digital-twin run-event log and delivery ledger.

---

## File structure

- Create `src/accounts/personal-tools/digital-twin/card-store.ts`
  - Private card ledger, state transitions and durable `bizId` mapping.
- Create `src/accounts/personal-tools/digital-twin/card-projection.ts`
  - Pure run-event to card snapshot projection.
- Modify `src/accounts/personal-tools/digital-twin/dws-port.ts`
  - Card command input/receipt types.
- Modify `src/accounts/personal-tools/digital-twin/managed-port.ts`
  - DWS card create/update execution with strict output parsing.
- Modify `src/accounts/personal-tools/control-store.ts`
  - Twin card operation claim/arm support reusing the managed DWS operation fence.
- Modify `src/accounts/personal-tools/digital-twin/composition.ts`
  - Tick-driven create/update, final integration and fallback wiring.
- Modify `src/accounts/personal-tools/digital-twin/delivery.ts`
  - Final card delivery through the task's card mapping; text fallback.
- Modify `src/accounts/personal-tools/service.ts`
  - Expose existing run-event page to TwinHost through the trusted service port.
- Tests:
  - Create `tests/personal-digital-twin-card-projection.test.ts`
  - Create `tests/personal-digital-twin-card-store.test.ts`
  - Modify `tests/personal-digital-twin-delivery.test.ts`
  - Create `tests/personal-digital-twin-card-port.test.ts`
  - Modify `tests/personal-digital-twin-composition.test.ts`
- Docs:
  - Modify `docs/operators/personal-digital-twin.md`
  - Modify `docs/operators/dingtalk-streaming-card.md`

## Task 1: Pure card projection

**Files:**
- Create: `src/accounts/personal-tools/digital-twin/card-projection.ts`
- Test: `tests/personal-digital-twin-card-projection.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { expect, test } from "bun:test";
import { projectTwinCard } from "../src/accounts/personal-tools/digital-twin/card-projection.ts";

test("projects stage and progress events into bounded trace and final answer", () => {
  const events = [
    { readSeq: 1, at: 1, source: { taskId: "t", runRound: 1, sourceSeq: 1 }, event: { kind: "status", code: "received" } },
    { readSeq: 2, at: 2, source: { taskId: "t", runRound: 1, sourceSeq: 2 }, event: { kind: "stage", code: "run_started" } },
    { readSeq: 3, at: 3, source: { taskId: "t", runRound: 1, sourceSeq: 3 }, event: { kind: "body.commit", outputId: "p1", purpose: "progress", text: "查询仓库" } },
    { readSeq: 4, at: 4, source: { taskId: "t", runRound: 1, sourceSeq: 4 }, event: { kind: "stage", code: "tool_batch" } },
    { readSeq: 5, at: 5, source: { taskId: "t", runRound: 1, sourceSeq: 5 }, event: { kind: "terminal", code: "completed", resultOutputId: "out" } },
  ] as never;
  expect(projectTwinCard({ events, lastSeq: 0, finalText: "最终答案", failed: false })).toMatchObject({
    flowStatus: 3,
    title: "任务已完成",
    content: "最终答案",
    lastSeq: 5,
  });
});

test("a running card keeps only the latest eight safe trace lines", () => {
  const events = Array.from({ length: 20 }, (_, i) => ({
    readSeq: i + 1, at: i + 1, source: { taskId: "t", runRound: 1, sourceSeq: i + 1 },
    event: { kind: "body.commit", outputId: `p${i}`, purpose: "progress", text: `步骤 ${i} sk-${"x".repeat(80)}` },
  })) as never;
  const result = projectTwinCard({ events, lastSeq: 0, finalText: null, failed: false });
  expect(result.flowStatus).toBe(4);
  expect(result.content.split("\n").length).toBeLessThanOrEqual(9);
  expect(result.content).toContain("已收到，正在处理");
  expect(result.content).not.toContain("sk-");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/personal-digital-twin-card-projection.test.ts`
Expected: FAIL because `card-projection.ts` does not exist.

- [ ] **Step 3: Implement minimal projection**

```ts
import type { LoggedEvent } from "../run-events/model.ts";
import { redactSensitiveText } from "../../../observability/redaction.ts";

export interface TwinCardProjectionInput {
  events: readonly LoggedEvent[];
  lastSeq: number;
  finalText: string | null;
  failed: boolean;
}
export interface TwinCardSnapshot {
  title: string;
  content: string;
  flowStatus: 1 | 2 | 3 | 4 | 5;
  lastSeq: number;
}
const MAX_LINES = 8;
const MAX_BYTES = 6 * 1024;

export function projectTwinCard(input: TwinCardProjectionInput): TwinCardSnapshot {
  const fresh = input.events.filter(event => event.readSeq > input.lastSeq);
  const lastSeq = fresh.reduce((max, event) => Math.max(max, event.readSeq), input.lastSeq);
  if (input.finalText !== null && !input.failed) {
    return { title: "任务已完成", content: input.finalText, flowStatus: 3, lastSeq };
  }
  if (input.failed) {
    return { title: "任务未完成", content: "本次任务未完成，详情可在 Console 查看。", flowStatus: 5, lastSeq };
  }
  const trace: string[] = ["已收到，正在处理…"];
  let flowStatus: 1 | 2 | 4 = 1;
  for (const logged of fresh) {
    const event = logged.event;
    if (event.kind === "stage") {
      if (event.code === "tool_batch") { trace.push("正在执行下一步…"); flowStatus = 4; }
      if (event.code === "reply_started") { trace.push("正在生成回复…"); flowStatus = 2; }
    }
    if (event.kind === "body.commit" && event.purpose === "progress") {
      const line = redactSensitiveText(event.text, []).replace(/\s+/g, " ").trim().slice(0, 240);
      if (line) trace.push(line);
    }
  }
  while (trace.length > MAX_LINES) trace.shift();
  let content = trace.join("\n");
  while (Buffer.byteLength(content, "utf8") > MAX_BYTES) content = content.slice(0, -1);
  return { title: "思考中", content, flowStatus, lastSeq };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/personal-digital-twin-card-projection.test.ts`
Expected: PASS, 2 tests.

- [ ] **Step 5: Commit**

Do not commit unless the user asks for commits. Keep the working tree changes together with the approved design.

## Task 2: Private card ledger

**Files:**
- Create: `src/accounts/personal-tools/digital-twin/card-store.ts`
- Test: `tests/personal-digital-twin-card-store.test.ts`

- [ ] **Step 1: Write failing tests for lifecycle and restart**

Test insert `creating`, set `active` with a `bizId`, update digest/seq, restart-open, list active, mark `final`, and reject a second `bizId`. Test `markUnknown` blocks retry and `fallback` is terminal.

Use a temp platform root and assert the database file mode is `0600`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/personal-digital-twin-card-store.test.ts`
Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement ledger**

`TwinCardStore.open(platformRoot)`:
- require the existing private platform root;
- create `control/twin-cards.sqlite` with mode `0600`, `journal_mode=DELETE`, `synchronous=FULL`;
- create/validate the `twin_cards` table from the spec;
- expose `begin(task)`, `created(taskId,bizId)`, `unknown(taskId,reason)`, `fallback(taskId,reason)`, `progress(taskId,digest,lastSeq,now)`, `finish(taskId,state,reason,now)`, `forTask(taskId)`, `active(owner)`, `close()`.

Every state change is a single transaction guarded by the current state and exact task id. `created` requires `creating`; `progress` requires `active`; terminal states cannot transition. Never allocate a second `bizId`.

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/personal-digital-twin-card-store.test.ts`
Expected: PASS.

## Task 3: DWS card commands

**Files:**
- Modify: `src/accounts/personal-tools/digital-twin/dws-port.ts`
- Modify: `src/accounts/personal-tools/digital-twin/managed-port.ts`
- Modify: `src/accounts/personal-tools/control-store.ts`
- Test: `tests/personal-digital-twin-card-port.test.ts`

- [ ] **Step 1: Write failing port tests**

Use the managed-host fixture pattern:
- create runs `chat +messages-send-card --group <cid> --content <body> --flow-status 1 --format=json` and parses `bizId` from the documented output;
- update runs `chat +messages-update-card --biz-id <id> --content <body> --flow-status <n> --format=json`;
- malformed/absent `bizId` produces `{ok:false, reason:"card_create_unknown"}`, not a fabricated id;
- update failure preserves `bizId` and returns a retryable/unknown receipt.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/personal-digital-twin-card-port.test.ts`
Expected: FAIL because card methods are absent.

- [ ] **Step 3: Add types and host implementation**

Add to `TwinDwsPort`:

```ts
createCard(identity: TwinIdentity, input: { conversationId: string; triggerMessageId: string;
  title: string; content: string; flowStatus: 1 | 2 | 3 | 4 | 5; idempotencyKey: string },
  signal: AbortSignal): Promise<{ status: "created"; bizId: string } | { status: "failed" | "unknown"; reason: string }>;
updateCard(identity: TwinIdentity, input: { bizId: string; content: string;
  flowStatus: 1 | 2 | 3 | 4 | 5; idempotencyKey: string },
  signal: AbortSignal): Promise<{ status: "updated" } | { status: "failed" | "unknown"; reason: string }>;
```

Add `claimTwinCard`/`armTwinCard` in control-store under the existing trusted operation claim fence. Validate identity, enabled twin/group, exact argv, and store only a hash/snapshot; do not accept caller/model-supplied argv.

`ManagedTwinDwsPort` builds argv itself. It must not accept `--client-secret`, `--profile`, URLs or arbitrary flags. Strictly parse the JSON result for a bounded `bizId`.

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/personal-digital-twin-card-port.test.ts`
Expected: PASS.

## Task 4: Host tick and final delivery

**Files:**
- Modify: `src/accounts/personal-tools/digital-twin/composition.ts`
- Modify: `src/accounts/personal-tools/digital-twin/delivery.ts`
- Modify: `src/accounts/personal-tools/digital-twin/card-store.ts`
- Modify: `src/accounts/personal-tools/service.ts`
- Test: `tests/personal-digital-twin-composition.test.ts`
- Test: `tests/personal-digital-twin-delivery.test.ts`

- [ ] **Step 1: Write failing integration tests**

Test with fake DWS card port and fake event pages:
1. `consumeNext` returns task `t`; tick immediately creates exactly one card and stores `bizId`.
2. tick with new progress events updates the card; second tick with the same digest does not update.
3. completed result updates the card once with final content and `flowStatus=3`, then records terminal card state.
4. automatic mode sends no separate text reply when the card final succeeds.
5. approval mode does not expose the final answer before approval.
6. card create failure sends the existing text reply at final; card update failure after success also falls back to text without creating a second card.
7. revoked task marks card failed and the group lock is released by the Task 11 fix.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test tests/personal-digital-twin-composition.test.ts tests/personal-digital-twin-delivery.test.ts`
Expected: FAIL on missing card behavior.

- [ ] **Step 3: Wire the host**

In `composition.ts`:
- construct the card store and a `TwinCardController` per host;
- capture the accepted task from `instanceConsumer.consumeNext()`, call `begin` then `createCard` immediately;
- add a `cardProjection` service port based on `service.taskEventsPage(taskId, after, limit)`;
- in tick, for each active card call `projectTwinCard`, compare digest, throttle to 2 s, update and persist;
- on terminal result, call the card path before/inside the existing delivery path and persist `final`/`failed`;
- on crash/restart, resume `active` cards, but never retry `creating`/`unknown`.

In `delivery.ts`:
- final `send` first resolves `cardStore.forTask(taskId)`;
- usable `active` card: call `updateCard` with the final text and `flowStatus=3`; do not call `messages-reply`;
- card absent/fallback/unknown: use the existing text sender;
- card final update failure: one fallback text send through the existing permit and receipt path, then mark the card `fallback`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test tests/personal-digital-twin-composition.test.ts tests/personal-digital-twin-delivery.test.ts`
Expected: PASS.

## Task 5: Docs, full verification, live acceptance

**Files:**
- Modify: `docs/operators/personal-digital-twin.md`
- Modify: `docs/operators/dingtalk-streaming-card.md`
- Test: all digital-twin suites plus typecheck and compiled acceptance.

- [ ] **Step 1: Update operator docs**

Document the immediate card, 2 s trace throttle, flow statuses, auto-collapse limitation, approval behavior, fallback, private ledger backup and the fact that no robot is added.

- [ ] **Step 2: Run focused verification**

```bash
LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 bun test tests/personal-digital-twin-*.test.ts tests/console-client/twin-instances.test.ts
LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 bun run typecheck
```
Expected: all pass.

- [ ] **Step 3: Run build and smoke**

```bash
bun run compile
bun run smoke:compiled
```
Expected: clean provenance gate only when the commit is clean; otherwise record that smoke is blocked by the dirty working tree.

- [ ] **Step 4: Deploy and live-test**

Build, install `~/.local/bin/voxloom`, restart `com.voxloom.console` and `com.voxloom.local-executor`, then send a new `@kafe` request in `flyclaw通信群`.

Acceptance evidence:
- a card appears immediately with `flowStatus=1`;
- at least one progress update is visible;
- final card contains only the final answer and `flowStatus=3`;
- task telemetry shows completed, listener ready, active/pending zero;
- forcing a card failure produces the text fallback.
