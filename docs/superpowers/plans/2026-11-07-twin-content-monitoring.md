# Digital Twin Content Monitoring Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an opt-in per-group capability that evaluates every eligible ordinary message with a tool-less lightweight model, creates an existing full Agent task only for `act` results, and enforces owner/group/prompt-selected actions with durable deduplication and delivery evidence.

**Architecture:** Extend schema 36 to 37 with monitor configuration, evaluation records, and monitor trigger metadata. A `TwinMonitorStore` owns the unique state machine, `TwinMonitorRunner` performs bounded completion-only evaluations after `receipts.ingest`, and the existing instance consumer/admission/delivery path executes matched tasks. The original @/alias path remains separate and authoritative for those messages.

**Tech Stack:** Bun, TypeScript, SQLite strict migrations, Zod, Runtime `completePrompt` with an empty tool surface, existing digital-twin admission/delivery/owner-message host, Happy DOM Console tests, controlled model and DWS fixtures.

**Design reference:** `docs/superpowers/specs/2026-11-07-twin-content-monitoring-design.md`.

**Boundaries:** Do not create a personal schedule, do not let the lightweight evaluator call tools or deliver messages, do not rescan history after prompt edits, and do not contact real providers or real groups during automated tests. Preserve unrelated dirty files and commit only files named by each task.

---

## File map

- `src/accounts/personal-tools/digital-twin/monitor-model.ts`: monitor actions, evaluation identity, strict decision parsing, completion port.
- `src/accounts/personal-tools/digital-twin/monitor-store.ts`: schema-backed unique evaluation state machine, retry and telemetry reads.
- `src/accounts/personal-tools/digital-twin/monitor-runner.ts`: per-owner bounded evaluation lifecycle and abort/retry handling.
- `src/accounts/personal-tools/digital-twin/multi-migration.ts`, `control-store.ts`, `offline-upgrade-gate.ts`: schema 36 → 37 migration and version gates.
- `src/accounts/personal-tools/digital-twin/model.ts`, `instances.ts`, `http.ts`, `instance-http.ts`, `instance-service.ts`: configuration and monitor DTOs.
- `src/accounts/personal-tools/digital-twin/receipts.ts`, `composition.ts`, `service.ts`, `delivery.ts`, `model.ts`: intake hook, authority propagation, action enforcement.
- `src/accounts/personal-tools/owner-message.ts`: read-only owner-message receipt lookup.
- `src/admin/console/client/features/personal-account/digital-twin.ts`, `styles/account.css`, `console/generated.ts`: configuration, state badges, and manual retry.
- Tests: shared `tests/helpers/twin-monitor.ts` plus focused monitor, migration, delivery, instance, and Console suites.

### Task 1: Schema 37 and persistent monitor configuration

**Files:**
- Modify: `src/accounts/personal-tools/digital-twin/multi-migration.ts`
- Modify: `src/accounts/personal-tools/control-store.ts`
- Modify: `src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts`
- Modify: `src/accounts/personal-tools/digital-twin/runtime-quarantine-validation.ts`
- Modify: `src/accounts/personal-tools/digital-twin/runtime-quarantine-producer.ts`
- Create: `src/accounts/personal-tools/digital-twin/monitor-model.ts`
- Modify: `src/accounts/personal-tools/digital-twin/model.ts`
- Modify: `src/accounts/personal-tools/digital-twin/instances.ts`
- Modify: `src/accounts/personal-tools/digital-twin/store.ts`
- Modify: `src/accounts/personal-tools/digital-twin/http.ts`
- Modify: `src/accounts/personal-tools/digital-twin/instance-http.ts`
- Modify: `src/accounts/personal-tools/digital-twin/instance-service.ts`
- Modify: `src/accounts/personal-tools/digital-twin/composition.ts`
- Test: `tests/personal-digital-twin-multi-migration.test.ts`
- Test: `tests/personal-digital-twin-instance-service.test.ts`
- Test: `tests/personal-schedule-store.test.ts`
- Test: `tests/personal-runtime-quarantine-validation.test.ts`
- Test: `tests/personal-runtime-quarantine-producer.test.ts`

- [ ] **Step 1: Write failing migration and configuration tests**

Add a migration test that starts from a real schema36 database, runs `migrateTwins36To37`, and asserts version 37, defaults, and the evaluation unique key:

```ts
const version = db.query<{user_version:number},[]>("PRAGMA user_version").get()!.user_version;
expect(version).toBe(37);
expect(db.query("SELECT monitor_enabled,monitor_action FROM twin_groups WHERE id=?").get(groupId)).toEqual({ monitor_enabled: 0, monitor_action: "prompt" });
expect(db.query("SELECT sql FROM sqlite_master WHERE name='twin_monitor_evaluations'").get().sql).toContain("UNIQUE(twin_id,identity_json,conversation_id,message_id)");
```

Extend the existing instance-service instructions test with:

```ts
const monitored = await f.service.updateGroup(owner, a.id, g!.id, {
  expectedRevision: 3, monitorEnabled: true, monitorAction: "owner", instructions: "关注事故和发布",
});
expect(monitored).toMatchObject({ monitorEnabled: true, monitorAction: "owner", instructions: "关注事故和发布", revision: 4 });
await expect(f.service.updateGroup(owner, a.id, g!.id, { expectedRevision: 4, monitorEnabled: true, instructions: "" })).rejects.toThrow();
await expect(f.service.updateGroup(owner, a.id, g!.id, { expectedRevision: 4, monitorAction: "invalid" as never })).rejects.toThrow();
```

- [ ] **Step 2: Run tests and confirm missing schema/fields**

```bash
bun test tests/personal-digital-twin-multi-migration.test.ts tests/personal-digital-twin-instance-service.test.ts tests/personal-schedule-store.test.ts tests/personal-runtime-quarantine-validation.test.ts tests/personal-runtime-quarantine-producer.test.ts
```

Expected: FAIL because `migrateTwins36To37`, `monitorEnabled`, and `monitorAction` do not exist.

- [ ] **Step 3: Implement the migration and configuration contract**

Export this migration SQL from `multi-migration.ts` and run it in a transaction in `migrateTwins36To37`:

```ts
export const TWIN_MONITOR_SCHEMA = `
ALTER TABLE twin_groups ADD COLUMN monitor_enabled INTEGER NOT NULL DEFAULT 0 CHECK(monitor_enabled IN (0,1));
ALTER TABLE twin_groups ADD COLUMN monitor_action TEXT NOT NULL DEFAULT 'prompt' CHECK(monitor_action IN ('owner','group','prompt'));
ALTER TABLE twin_instance_triggers ADD COLUMN trigger_reason TEXT NOT NULL DEFAULT 'platform_mention' CHECK(trigger_reason IN ('platform_mention','text_alias','content_monitor'));
ALTER TABLE twin_instance_triggers ADD COLUMN evaluation_id TEXT;
ALTER TABLE twin_instance_triggers ADD COLUMN monitor_action TEXT NOT NULL DEFAULT 'prompt' CHECK(monitor_action IN ('owner','group','prompt'));
CREATE UNIQUE INDEX twin_monitor_trigger_evaluation ON twin_instance_triggers(twin_id,evaluation_id) WHERE evaluation_id IS NOT NULL;
CREATE TABLE twin_monitor_evaluations(
  evaluation_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  twin_id TEXT NOT NULL REFERENCES twin_instances(id),
  group_id TEXT NOT NULL REFERENCES twin_groups(id),
  identity_json TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  group_revision INTEGER NOT NULL,
  scope_fingerprint TEXT NOT NULL,
  monitor_action TEXT NOT NULL CHECK(monitor_action IN ('owner','group','prompt')),
  state TEXT NOT NULL CHECK(state IN ('pending','ignored','skipped_triggered','skipped_stale','matched','queued','failed','overflow')),
  reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER,
  task_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(twin_id,identity_json,conversation_id,message_id)
);
CREATE INDEX twin_monitor_pending ON twin_monitor_evaluations(owner,twin_id,group_id,state,next_attempt_at);
PRAGMA user_version=37;
`;

export function migrateTwins36To37(db: Database): void {
  const version = db.query<{user_version:number},[]>("PRAGMA user_version").get()!.user_version;
  if (version === 37) return;
  if (version !== 36 || !db.inTransaction) throw Error("twin_upgrade_invalid_schema");
  db.exec(TWIN_MONITOR_SCHEMA);
}
```

Update every current-version gate to 37: fresh open, current-open checks, migration-required checks, `personalTwinQuarantineMigration.targetVersion`, `runtime-quarantine-validation.validPlan`, and the offline header `readUInt32BE`. `migratePersonalControlToCurrent` returns immediately only at 37, allows version 36 through `migrateTwins35To36`, then calls `migrateTwins36To37`. Append `[36,37,{migration:migrateTwins36To37.toString()}]` to the policy matrix and include 37 in accepted source versions. In `runtime-quarantine-producer`, permit the schema36 `twin_id` effect columns when `version >= 36`; no new monitor table is silently added to the audited effect closure. Do not relax quiescence checks or delete historical objects.

Add to `TwinGroup` and the instance patch contracts:

```ts
import type { TwinMonitorAction } from "./monitor-model.ts";
// TwinGroup: monitorEnabled: boolean; monitorAction: TwinMonitorAction
// TwinGroupPatch and twinInstanceGroupPatch: monitorEnabled?: boolean; monitorAction?: TwinMonitorAction
```

Create `monitor-model.ts` with the shared action type and identity helper used by the store and evaluator:

```ts
import { createHash } from "node:crypto";
export type TwinMonitorAction = "owner" | "group" | "prompt";
export function monitorEvaluationId(twinId: string, identityJson: string, conversationId: string, messageId: string): string {
  return createHash("sha256").update(JSON.stringify([twinId, identityJson, conversationId, messageId])).digest("hex").slice(0, 32);
}
```

`bindingView` reads `monitor_enabled` and `monitor_action`. `updateGroupRouting` accepts those keys, rejects an enabled monitor with blank instructions, writes both columns, and increments `revision` exactly once for the whole patch. Existing groups default to disabled/prompt. `groupView` in `instance-service.ts` emits both fields, and both group view schemas require them. `composition.groupView` also emits them so the legacy route cannot fail the stricter schema. Legacy `store.updateGroup` accepts the same patch keys, forwards them to `updateGroupRouting` in multi-instance mode, updates both columns in legacy mode, and keeps its existing revision rules. `twinGroupPatch.refine` accepts a monitor-only edit as a real patch.

- [ ] **Step 4: Run migration and configuration regressions**

```bash
bun test tests/personal-digital-twin-multi-migration.test.ts tests/personal-digital-twin-instance-service.test.ts tests/personal-digital-twin-instance-http.test.ts tests/personal-schedule-store.test.ts
```

Expected: PASS. Existing groups remain disabled, instructions still round-trip, and stale revision behavior is unchanged.

- [ ] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/digital-twin/multi-migration.ts src/accounts/personal-tools/control-store.ts src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts src/accounts/personal-tools/digital-twin/runtime-quarantine-validation.ts src/accounts/personal-tools/digital-twin/runtime-quarantine-producer.ts src/accounts/personal-tools/digital-twin/monitor-model.ts src/accounts/personal-tools/digital-twin/model.ts src/accounts/personal-tools/digital-twin/instances.ts src/accounts/personal-tools/digital-twin/store.ts src/accounts/personal-tools/digital-twin/http.ts src/accounts/personal-tools/digital-twin/instance-http.ts src/accounts/personal-tools/digital-twin/instance-service.ts src/accounts/personal-tools/digital-twin/composition.ts tests/personal-digital-twin-multi-migration.test.ts tests/personal-digital-twin-instance-service.test.ts tests/personal-digital-twin-instance-http.test.ts tests/personal-schedule-store.test.ts tests/personal-runtime-quarantine-validation.test.ts tests/personal-runtime-quarantine-producer.test.ts
git commit -m "feat(twin): persist per-group content monitoring configuration"
```

### Task 2: Unique evaluation state machine and shared fixture

**Files:**
- Create: `src/accounts/personal-tools/digital-twin/monitor-store.ts`
- Create: `tests/helpers/twin-monitor.ts`
- Create: `tests/personal-digital-twin-monitor-store.test.ts`

- [ ] **Step 1: Write failing state-machine tests and the real fixture**

Create `tests/helpers/twin-monitor.ts` with a real schema37 database, one `TwinInstances` instance/group, and one ordinary text event. The helper uses `TwinInstances.create`, `saveCandidates`, `selectGroups`, then `updateGroupRouting` with monitoring enabled, custom instructions, and `monitorAction: "prompt"`. It returns `db`, `instance`, `group`, `identity`, `event`, and `close()`; no minimal hand-written table substitute. It also exports `actEvaluator = { evaluate: async () => ({ decision: "act" as const, reason: "release incident" }) }` and an equivalent `ignoreEvaluator` for runner tests.

Write these tests in `monitor-store.test.ts`:

```ts
test("one message has one durable evaluation across duplicate intake", () => {
  const f = monitorFixture(), store = new TwinMonitorStore(f.db, () => 1);
  const first = store.enqueue(f.group, f.event, 1_000);
  const second = store.enqueue(f.group, f.event, 1_100);
  expect(second.evaluationId).toBe(first.evaluationId);
  expect(store.countPending(f.group.twinId, f.group.id)).toBe(1);
  expect(first.evaluationId).toMatch(/^[a-f0-9]{32}$/);
  f.close();
});

test("matched handoff inserts one existing trigger with monitor authority", () => {
  const f = monitorFixture(), store = new TwinMonitorStore(f.db, () => 1);
  const evaluation = store.enqueue(f.group, f.event, 1_000);
  const lease = store.claimNext(f.group.twinId, f.group.id, 2_000, "worker-a", 5_000)!;
  expect(lease.evaluationId).toBe(evaluation.evaluationId);
  store.queueMatched(lease.evaluationId, "worker-a", "release incident", 2_100);
  expect(store.get(evaluation.evaluationId)).toMatchObject({ state: "queued" });
  const trigger = f.db.query("SELECT trigger_reason,evaluation_id,monitor_action FROM twin_instance_triggers WHERE twin_id=? AND evaluation_id=?")
    .get(f.instance.id, evaluation.evaluationId)!;
  expect(trigger).toEqual({ trigger_reason: "content_monitor", evaluation_id: evaluation.evaluationId, monitor_action: "prompt" });
  f.close();
});
```

Add retry cases: only `failed`/`overflow` may reset to `pending`; `matched`, `queued`, `ignored`, and stale records reject retry. A changed group revision makes retry return `skipped_stale` instead of evaluating under the new prompt.

- [ ] **Step 2: Run the tests and confirm the module is absent**

Run: `bun test tests/personal-digital-twin-monitor-store.test.ts`
Expected: FAIL because `monitor-store.ts` and the helper do not exist.

- [ ] **Step 3: Implement the state machine**

Export this API. `TwinMonitorGroup` is the existing `TwinInstanceGroup`.

```ts
export type MonitorState = "pending" | "ignored" | "skipped_triggered" | "skipped_stale" | "matched" | "queued" | "failed" | "overflow";
export interface MonitorEvaluation {
  evaluationId: string; owner: string; twinId: string; groupId: string; identityJson: string;
  conversationId: string; messageId: string; groupRevision: number; scopeFingerprint: string;
  monitorAction: "owner" | "group" | "prompt"; state: MonitorState; reason: string | null;
  attempts: number; nextAttemptAt: number; leaseOwner: string | null; leaseUntil: number | null;
  taskId: string | null; createdAt: number; updatedAt: number;
}
export class TwinMonitorStore {
  constructor(readonly db: Database, readonly agentRevision: (owner: string, agentId: string) => number | null) {}
  enqueue(group: TwinInstanceGroup, event: TwinMessage, now: number): MonitorEvaluation;
  skip(group: TwinInstanceGroup, event: TwinMessage, state: "ignored" | "skipped_triggered" | "skipped_stale" | "overflow", reason: string, now: number): void;
  claimNext(twinId: string, groupId: string, now: number, leaseOwner: string, leaseMs: number): MonitorEvaluation | null;
  recordFailure(evaluationId: string, leaseOwner: string, reason: string, now: number): MonitorEvaluation;
  ignore(evaluationId: string, leaseOwner: string, reason: string, now: number): void;
  queueMatched(evaluationId: string, leaseOwner: string, reason: string, now: number): void;
  markStale(evaluationId: string, now: number): void;
  retry(evaluationId: string, now: number): MonitorEvaluation;
  get(evaluationId: string): MonitorEvaluation | null;
  countPending(twinId: string, groupId: string): number;
  list(twinId: string, limit: number): MonitorEvaluation[];
}
```

Required invariants:

- `evaluationId` is lowercase SHA-256 of `[twinId, identityJson, conversationId, messageId]`, truncated to 32 hex characters.
- `enqueue` uses `INSERT OR IGNORE` and then reads the existing row. More than 500 pending records per group becomes `overflow`; records older than 24 hours are finalized with the same explicit state.
- `claimNext` selects the oldest due `pending` row for the group, updates its lease atomically, and refuses to reclaim a live lease. It rechecks current group revision, monitor enablement, scope, identity, and archive state before returning.
- `recordFailure` increments `attempts`, schedules retry 30 seconds after attempt 1 and 120 seconds after attempt 2, and sets `failed` after attempt 3.
- `queueMatched` verifies the lease, current revision/configuration, then in one transaction sets `queued` and inserts `twin_instance_triggers` with `content_monitor`, evaluation ID, monitorAction, the decision reason, current instance/config revision, current Agent ID/revision from the injected resolver, and a 24-hour expiry. Any existing trigger for that message leaves exactly one.
- `retry` accepts only terminal `failed`/`overflow`, requires the current revision and identity to match, clears lease/attempts, and resets `pending`. Any other state or changed revision rejects or becomes `skipped_stale`.
- `list` joins evaluation state to existing task/message telemetry without returning prompt text.

- [ ] **Step 4: Run state and migration tests**

```bash
bun test tests/personal-digital-twin-monitor-store.test.ts tests/personal-digital-twin-multi-migration.test.ts
```

Expected: PASS, including duplicates, lease recovery, three-attempt exhaustion, revision staleness, overflow, and retry restrictions.

- [ ] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/digital-twin/monitor-store.ts tests/helpers/twin-monitor.ts tests/personal-digital-twin-monitor-store.test.ts
git commit -m "feat(twin): add durable content evaluation state"
```

### Task 3: Strict tool-less model evaluator

**Files:**
- Create: `src/accounts/personal-tools/digital-twin/monitor-model.ts`
- Create: `tests/personal-digital-twin-monitor-model.test.ts`

- [ ] **Step 1: Write failing parser and completion-boundary tests**

Use a fake completion callback and assert `act`, `ignore`, malformed JSON, oversized reason, and thrown transport errors:

```ts
test("evaluator accepts only strict act or ignore JSON and never creates a session", async () => {
  const f = monitorFixture(), calls: Array<{requestId:string}> = [];
  const evaluator = new RuntimeMonitorEvaluator({ complete: async input => {
    calls.push({ requestId: input.requestId });
    return JSON.stringify({ decision: "act", reason: "release incident" });
  } });
  await expect(evaluator.evaluate(f.group, f.event, new AbortController().signal))
    .resolves.toEqual({ decision: "act", reason: "release incident" });
  expect(calls).toHaveLength(1);
  f.close();
});
```

For invalid JSON, expect `MonitorEvaluationError` with code `monitor_invalid_result`. For a thrown completion, expect `monitor_completion_failed`. Assert the input includes `requireComplete: true`, the evaluation ID, and no tools or session/workspace options.

- [ ] **Step 2: Run evaluator tests**

Run: `bun test tests/personal-digital-twin-monitor-model.test.ts`
Expected: FAIL because the evaluator is absent.

- [ ] **Step 3: Implement strict decision parsing and the Runtime port**

Implement exactly:

```ts
export class MonitorEvaluationError extends Error {
  constructor(readonly code: "monitor_invalid_result" | "monitor_completion_failed") { super(code); }
}
export type MonitorDecision = { decision: "act" | "ignore"; reason: string };
export function parseMonitorDecision(raw: string): MonitorDecision {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new MonitorEvaluationError("monitor_invalid_result"); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new MonitorEvaluationError("monitor_invalid_result");
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== 2 || (row.decision !== "act" && row.decision !== "ignore") || typeof row.reason !== "string") {
    throw new MonitorEvaluationError("monitor_invalid_result");
  }
  const reason = row.reason.trim();
  if (!reason || reason.length > 160 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(reason)) {
    throw new MonitorEvaluationError("monitor_invalid_result");
  }
  return { decision: row.decision, reason };
}

```

`RuntimeMonitorEvaluator` takes a completion callback with the same shape as `RuntimeHost.completePrompt`. It resolves the current Agent model through a supplied `resolveModel(group)` callback and calls it with the evaluation ID, telemetry source `agent_assistant`, correlation ID, Agent ID/revision, `requireComplete: true`, and a system prompt that treats messages as untrusted data. No tool, session, repository, workspace, or execution capability is passed. The evaluator reuses `monitorEvaluationId` from Task 1 rather than implementing a second hash.

The user message contains the original event and context under the existing twin batch bounds. Only `parseMonitorDecision` determines the result; markdown fences, extra keys, and empty reasons are rejected.

- [ ] **Step 4: Run evaluator and existing completion regressions**

```bash
bun test tests/personal-digital-twin-monitor-model.test.ts tests/model-response-body.test.ts
```

Expected: PASS. The test proves no session/tool path exists and malformed results cannot become `act`.

- [ ] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/digital-twin/monitor-model.ts tests/personal-digital-twin-monitor-model.test.ts
git commit -m "feat(twin): add strict tool-less content evaluation"
```

### Task 4: Bounded runner and ordinary-message ingest hook

**Files:**
- Create: `src/accounts/personal-tools/digital-twin/monitor-runner.ts`
- Modify: `src/accounts/personal-tools/digital-twin/receipts.ts`
- Modify: `src/accounts/personal-tools/digital-twin/composition.ts`
- Modify: `src/accounts/personal-tools/service.ts`
- Modify: `src/admin/console-server.ts`
- Create: `tests/personal-digital-twin-monitor-runner.test.ts`

- [ ] **Step 1: Write failing runner tests**

Use the shared schema37 fixture and fake evaluator. Cover:

```ts
test("ordinary ignore creates no trigger and act creates exactly one", async () => {
  const f = monitorFixture(), runner = new TwinMonitorRunner(f.db, { evaluator: actEvaluator, maxConcurrentInbox: 2, now: () => 1_000 });
  runner.observe(f.identity, f.event, { state: "pending_mention", recipients: [], expiresAt: 2_000 }, "self");
  runner.observe(f.identity, f.event, { state: "pending_mention", recipients: [], expiresAt: 2_000 }, "self");
  await runner.drain();
  expect(f.db.query("SELECT count(*) AS n FROM twin_instance_triggers").get().n).toBe(1);
  await runner.stop();
});

test("an original alias recipient is skipped rather than evaluated twice", async () => {
  const f = monitorFixture(), runner = new TwinMonitorRunner(f.db, { evaluator: actEvaluator, maxConcurrentInbox: 1, now: () => 1_000 });
  runner.observe(f.identity, f.event, { state: "routed_alias", recipients: [{ twinId: f.instance.id, groupId: f.group.id }], expiresAt: 2_000 }, "self");
  await runner.drain();
  expect(f.db.query("SELECT state FROM twin_monitor_evaluations").get().state).toBe("skipped_triggered");
  expect(f.db.query("SELECT count(*) AS n FROM twin_instance_triggers").get().n).toBe(0);
  await runner.stop();
});
```

Add three-failure retry tests with controllable time, malformed-result failure, stale revision on prompt edit, and a stop/restart lease-recovery test.

- [ ] **Step 2: Run runner tests and confirm the missing hook**

Run: `bun test tests/personal-digital-twin-monitor-runner.test.ts`
Expected: FAIL because `TwinMonitorRunner` and `observe` do not exist.

- [ ] **Step 3: Implement bounded execution and hook composition**

`TwinMonitorRunner` accepts `new TwinMonitorStore(db, agentRevision)`, the evaluator, clock, and `maxConcurrentInbox`. It provides:

```ts
observe(identity: TwinIdentity, event: TwinMessage, routed: TwinRouteResult, selfOpenDingTalkId: string): void;
async drain(): Promise<void>;
async stop(): Promise<void>;
retry(evaluationId: string): void;
```

`observe` performs only synchronous persistence and schedules work. Alias/mention recipients become `skipped_triggered`; expired, known echo, nontext, and self messages disallowed by `selfTriggerEnabled` become `ignored`; every other ordinary text message becomes one `pending` record even when the original route state is `pending_mention` or `suppressed` (those states do not prove an AI echo). No model call runs inline in the DWS listener callback. An `inflight: Set<string>` of evaluation IDs suppresses duplicate jobs when the same message is observed again before the first job starts or finishes.

The runner claims one due evaluation per group at a time, allows at most `maxConcurrentInbox` active evaluations across groups, calls the evaluator with an abort signal, and records `ignore`, `recordFailure`, or `queueMatched`. `stop` aborts current calls, awaits all jobs, and releases only leases it owns; an abort caused by stop/reconfigure never increments attempts and never calls `queueMatched`. A restarted runner may recover only expired/unowned pending work. Retry is accepted only through `store.retry`.

Change the shared-listener callback to capture the route result and call the runner after `queue.ingest` commits:

```ts
const routed = queue.ingest(identity, event, self, Date.now());
state.monitor.observe(identity, event, routed, self);
```

Add `monitor: TwinMonitorRunner` to the owner state and stop/recreate it in the same `reconfigure` block as the listener. Never create a second runner per message or per group.

Expose a completion factory from `PersonalToolsService.createTwinHost` and pass it from `console-server.ts`:

```ts
complete: async input => await (await ensureRuntime()).completePrompt(input)
```

The TwinHost converts that callback into `RuntimeMonitorEvaluator`; model resolution uses the existing Agent/model resolver, not an upstream URL or a new provider.

- [ ] **Step 4: Run runner and existing ingest/catchup tests**

```bash
bun test tests/personal-digital-twin-monitor-runner.test.ts tests/personal-digital-twin-instance-catchup.test.ts tests/personal-digital-twin-e2e.test.ts
```

Expected: PASS. Ordinary messages are evaluated only after durable ingest, aliases do not double-run, retries are bounded, and listener/catchup lifecycles remain intact.

- [ ] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/digital-twin/monitor-runner.ts src/accounts/personal-tools/digital-twin/receipts.ts src/accounts/personal-tools/digital-twin/composition.ts src/accounts/personal-tools/service.ts src/admin/console-server.ts tests/personal-digital-twin-monitor-runner.test.ts
git commit -m "feat(twin): evaluate ordinary messages after durable ingest"
```

### Task 5: Authority propagation and action-specific delivery

**Files:**
- Modify: `src/accounts/personal-tools/model.ts`
- Modify: `src/accounts/personal-tools/digital-twin/model.ts`
- Modify: `src/accounts/personal-tools/digital-twin/receipts.ts`
- Modify: `src/accounts/personal-tools/service.ts`
- Modify: `src/accounts/personal-tools/digital-twin/store.ts`
- Modify: `src/accounts/personal-tools/digital-twin/batch-input.ts`
- Modify: `src/accounts/personal-tools/digital-twin/delivery.ts`
- Modify: `src/accounts/personal-tools/owner-message.ts`
- Test: `tests/personal-digital-twin-batch-input.test.ts`
- Test: `tests/personal-digital-twin-delivery.test.ts`

- [ ] **Step 1: Write failing authority and owner-action tests**

Extend the batch-input test to require `monitorAction` and `evaluationId` in the trusted group metadata and to require exact owner-key guidance. Extend the existing delivery fixture options with `monitorAction?: string`, `evaluationId?: string`, and `resultText?: string`; inject an `ownerReceipts` map and record `ownerReceiptReads` so these are real constructor-bound assertions, not undeclared globals. Add delivery cases:

```ts
test("owner monitoring requires accepted owner evidence and never creates a group draft", async () => {
  const f = fixture("approval", { monitorAction: "owner", evaluationId: "a".repeat(32) });
  f.ownerReceipts.set("a".repeat(32), { status: "accepted" });
  const draft = await f.delivery.reconcileTask("task");
  expect(draft).toBeNull();
  expect(f.store.deliveryForTask("task")).toBeNull();
  expect(f.ownerReceiptReads).toEqual([{ taskId: "task", key: "a".repeat(32) }]);
});

test("missing owner acceptance fails closed without a group draft", async () => {
  const f = fixture("approval", { monitorAction: "owner", evaluationId: "a".repeat(32) });
  expect(await f.delivery.reconcileTask("task")).toBeNull();
  expect(f.store.deliveryResultFacts("task")).toContainEqual({ status: "failed", reason: "owner_message_unconfirmed" });
  expect(f.store.deliveryForTask("task")).toBeNull();
});

test("owner action rejects NO_REPLY even when an owner receipt exists", async () => {
  const f = fixture("approval", { monitorAction: "owner", evaluationId: "a".repeat(32), resultText: "NO_REPLY" });
  f.ownerReceipts.set("a".repeat(32), { status: "accepted" });
  expect(await f.delivery.reconcileTask("task")).toBeNull();
  expect(f.store.deliveryResultFacts("task")).toContainEqual({ status: "failed", reason: "empty_result" });
  expect(f.store.deliveryForTask("task")).toBeNull();
});
```

Keep existing tests for `NO_REPLY`, normal approval/automatic delivery, and prompt-selected actions unchanged.

- [ ] **Step 2: Run delivery and batch tests**

```bash
bun test tests/personal-digital-twin-delivery.test.ts tests/personal-digital-twin-batch-input.test.ts
```

Expected: FAIL because monitor authority and owner receipt reads are absent.

- [ ] **Step 3: Implement trusted metadata and action enforcement**

Add `triggerReason: "content_monitor"` to the claim union, `monitorAction` and optional `evaluationId` to `TwinInstanceTriggerClaim`, `PersonalRequestSource.digitalTwin`, and `TwinDeliveryAuthority`. `claimNext` reads `trigger_reason`, `evaluation_id`, and `monitor_action` from the trigger row and preserves them through admission and `deliveryAuthorityFromAdmission`; monitor metadata comes from the claim, not from a possibly edited current group.

`admitDigitalTwinInstanceTask` includes them in the trusted source metadata and in the group metadata passed to `buildTwinBatchInput`. For `content_monitor`, `check()` additionally requires the current group to have `revision === claim.groupRevision`, `monitorAction === claim.monitorAction`, and `monitorEnabled === true`; otherwise it fails `CONFLICT` without creating a task. Extend `TwinBatchGroup` with optional `monitorAction` and `evaluationId`, and add this exact guidance:

```ts
const MONITOR_OWNER_GUIDANCE = "若 group.monitorAction=owner，必须先调用 agent_self.send_owner_message，idempotency_key 必须等于 group.evaluationId；正文包含群名与命中消息摘要，最终返回可投递给 owner 的摘要正文，不创建群回复，不输出 NO_REPLY。group.monitorAction=group 时按原群回复模式处理，monitorAction=prompt 时由任务自行选择合法动作。";
```

`OwnerMessageLedger` gains a read-only lookup:

```ts
read(owner: string, task: string, key: string): Receipt | null {
  const row = this.#db.query<{result:string},[string,string,string]>("SELECT result FROM messages WHERE owner=? AND task=? AND key=?")
    .get(owner, task, key);
  return row ? JSON.parse(row.result) as Receipt : null;
}
```

`OwnerMessageHost.receipt(userId, requestId, key)` delegates to it, and `PersonalToolsService.ownerMessageReceipt` exposes the scoped read to `TwinDelivery` without creating a second host. `TwinDelivery` accepts an `ownerReceipt(userId, taskId, key): Receipt | null` constructor callback; `composition` supplies that service method when constructing the delivery.

In `TwinDelivery.processResult`, before ordinary silent/group-draft handling:

```ts
if (capture.monitorAction === "owner") {
  const evaluationId = capture.evaluationId ?? "";
  if (isTwinSilentResult(actual.text) || actual.text.trim() === "") {
    this.store.recordTwinResult(taskId, "failed", "empty_result", this.now());
    await this.consumer.complete(active.conversationId, taskId, "failed");
    return null;
  }
  const accepted = this.authority.isCurrent(taskId) && this.authority.isResultCurrent(taskId, hash(actual.text))
    && evaluationId.length === 32 && this.ownerReceipt(capture.identity.ownerAccountId, taskId, evaluationId)?.status === "accepted";
  if (!accepted) {
    this.store.recordTwinResult(taskId, "failed", "owner_message_unconfirmed", this.now());
    await this.consumer.complete(active.conversationId, taskId, "failed");
    return null;
  }
  this.store.recordTwinResult(taskId, "completed", null, this.now());
  await this.consumer.complete(active.conversationId, taskId, "completed");
  return null;
}
```

This branch returns no group draft in either case. `group` follows the original draft path; `prompt` follows the original `NO_REPLY` / owner-tool / group path. Extend `store.deliveryCurrent` so monitor-backed drafts additionally require the current group revision and monitorAction to match the authority and the evaluation to exist with the same evaluationId in `queued` state. A prompt/action edit, disable, archive, or changed identity therefore cannot reuse an old result. Legacy drafts without monitor metadata keep the existing checks.

- [ ] **Step 4: Run all delivery and admission regressions**

```bash
bun test tests/personal-digital-twin-delivery.test.ts tests/personal-digital-twin-batch-input.test.ts tests/personal-digital-twin-e2e.test.ts
```

Expected: PASS. Owner mode requires accepted evidence, group/prompt behavior is unchanged, and legacy drafts without monitor metadata remain valid.

- [ ] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/model.ts src/accounts/personal-tools/digital-twin/model.ts src/accounts/personal-tools/digital-twin/receipts.ts src/accounts/personal-tools/service.ts src/accounts/personal-tools/digital-twin/store.ts src/accounts/personal-tools/digital-twin/batch-input.ts src/accounts/personal-tools/digital-twin/delivery.ts src/accounts/personal-tools/owner-message.ts tests/personal-digital-twin-delivery.test.ts tests/personal-digital-twin-batch-input.test.ts
git commit -m "feat(twin): enforce monitor actions with delivery evidence"
```

### Task 6: Console monitor controls, state badges, and manual retry

**Files:**
- Modify: `src/admin/console/client/features/personal-account/digital-twin.ts`
- Modify: `src/accounts/personal-tools/digital-twin/instance-http.ts`
- Modify: `src/accounts/personal-tools/digital-twin/instance-service.ts`
- Modify: `src/accounts/personal-tools/digital-twin/composition.ts`
- Modify: `src/accounts/personal-tools/digital-twin/receipts.ts`
- Modify: `src/admin/console/client/styles/account.css`
- Test: `tests/console-client/twin-instances.test.ts`
- Test: `tests/personal-digital-twin-instance-http.test.ts`
- Test: `tests/personal-digital-twin-instance-service.test.ts`

- [ ] **Step 1: Write failing Console and retry-route tests**

Add UI assertions that the monitor toggle, action selector, and instructions are independent of observer role and persist in one update:

```ts
expect(h.byId("twin-monitor-enabled-" + group.id).checked).toBe(true);
h.byId("twin-monitor-action-" + group.id).value = "owner";
h.byId("twin-monitor-action-" + group.id).dispatch("change");
await click(h, "保存运行配置");
expect(h.calls.at(-1).options.body).toMatchObject({ monitorEnabled: true, monitorAction: "owner", instructions: expect.any(String) });
expect(h.page.node.textContent).toContain("观察者");
```

Add a history test showing `failed` with a retry button and `pending` without one. Add HTTP tests for `POST /api/auth/v1/personal-digital-twins/:id/monitor-evaluations/:eid/retry`: failed/overflow returns pending, queued returns 409, and a stale revision returns `skipped_stale`.

- [ ] **Step 2: Run Console and instance HTTP tests**

```bash
bun test tests/console-client/twin-instances.test.ts tests/personal-digital-twin-instance-http.test.ts tests/personal-digital-twin-instance-service.test.ts
```

Expected: FAIL because the controls and retry route do not exist.

- [ ] **Step 3: Implement the controls and retry path**

Extend the Console `Group` type and editor with:

```ts
const enabled = check("twin-monitor-enabled-" + group.id, "启用后逐条评估普通消息", draft.monitorEnabled, yes => {
  groupDraft(group).monitorEnabled = yes;
});
const action = select("twin-monitor-action-" + group.id, [["owner", "私信 owner"], ["group", "回复原群"], ["prompt", "prompt 决定动作"]], draft.monitorAction);
```

Keep those controls in a separate “内容监测” section; observer role and reply mode remain independent. The instructions textarea remains the single prompt used by both evaluation and full tasks. Saving sends `monitorEnabled`, `monitorAction`, and `instructions` with `expectedRevision`.

Extend `TwinTelemetryMessage` with optional `evaluationId`, `monitorState`, and `monitorReason`; `receipts.telemetry` joins those fields from `TwinMonitorStore.list`. Do not expose prompt text in telemetry.

Add the retry route to `instance-http.ts` with empty-object body validation. `composition` implements `instanceMonitorRetry` by owner serialization and `TwinMonitorRunner.retry`; `TwinInstanceService` forwards it after checking instance ownership/current identity. The returned evaluation uses the same strict monitor DTO.

Console history renders monitor state/reason and calls retry only for `failed` or `overflow`, then refreshes telemetry. Pending/matched/queued/ignored/skipped states have no retry action.

- [ ] **Step 4: Run Console and service regressions**

```bash
bun test tests/console-client/twin-instances.test.ts tests/personal-digital-twin-instance-http.test.ts tests/personal-digital-twin-instance-service.test.ts tests/personal-digital-twin-monitor-store.test.ts
```

Expected: PASS. Configuration persists, retry is restricted, and no prompt text appears in telemetry.

- [ ] **Step 5: Commit**

```bash
git add src/admin/console/client/features/personal-account/digital-twin.ts src/accounts/personal-tools/digital-twin/instance-http.ts src/accounts/personal-tools/digital-twin/instance-service.ts src/accounts/personal-tools/digital-twin/composition.ts src/accounts/personal-tools/digital-twin/receipts.ts src/admin/console/client/styles/account.css tests/console-client/twin-instances.test.ts tests/personal-digital-twin-instance-http.test.ts tests/personal-digital-twin-instance-service.test.ts
git commit -m "feat(twin): configure monitoring and retry failed evaluations"
```

### Task 7: End-to-end matrix and schema-gate verification

**Files:**
- Create: `tests/personal-digital-twin-monitor-integration.test.ts`
- Modify: `tests/personal-digital-twin-multi-migration.test.ts`
- Modify: `tests/personal-schedule-store.test.ts`
- Regenerate: `src/admin/console/generated.ts`

- [ ] **Step 1: Add the real integration matrix**

Use the shared schema37 fixture, actual `receipts.ingest`, `TwinMonitorStore`, `TwinMonitorRunner`, actual instance claim/admission metadata, `TwinDelivery`, controlled evaluator, and controlled owner/group delivery evidence. Cover these assertions:

```ts
expect(ignoreRun.fullTasks).toHaveLength(0);
expect(ignoreRun.ownerMessages).toHaveLength(0);
expect(ignoreRun.groupDrafts).toHaveLength(0);

expect(actRun.fullTasks).toHaveLength(1);
expect(actRun.fullTasks[0]).toMatchObject({ triggerReason: "content_monitor", evaluationId: actRun.evaluationId });
expect(actRun.fullTasks[0].input).toContain(actRun.group.instructions);

expect(aliasRun.fullTasks).toHaveLength(1);
expect(aliasRun.fullTasks[0].triggerReason).not.toBe("content_monitor");
expect(aliasRun.monitorEvaluations[0].state).toBe("skipped_triggered");
```

Add restart/concurrent duplicate, prompt edit, disable/archive/identity change, three failed attempts, overflow, owner accepted/unconfirmed, group approval, and prompt `NO_REPLY` cases. Every case uses controlled completion and controlled DWS; no real network.

- [ ] **Step 2: Run integration and existing twin suites**

```bash
bun test tests/personal-digital-twin-monitor-integration.test.ts tests/personal-digital-twin-monitor-store.test.ts tests/personal-digital-twin-monitor-runner.test.ts tests/personal-digital-twin-delivery.test.ts tests/personal-digital-twin-e2e.test.ts tests/personal-digital-twin-multi-migration.test.ts tests/personal-schedule-store.test.ts
```

Expected: PASS, including schema37 migration, state uniqueness, stale revisions, action evidence, and original trigger behavior.

- [ ] **Step 3: Run mutation checks**

Use native Edit for each temporary change and restore it immediately afterward:

1. Change `INSERT OR IGNORE` to plain `INSERT` in `enqueue`. The duplicate-intake test must fail with the schema's uniqueness error, proving the assertion is non-empty.
2. Remove the current-revision check in `queueMatched`. The stale-prompt test must fail.
3. Replace the owner `accepted` requirement with unconditional success. The missing-owner-evidence test must fail.
4. Replace the malformed-result failure with `ignore`. The strict-parser test must fail.

Restore all four lines and rerun the corresponding tests. Do not commit mutations.

- [ ] **Step 4: Regenerate the Console and verify real layout**

```bash
bun run console:build
bun run console:check
```

Use `chrome-live-verify` on a personal test account. Verify the independent monitor toggle, action selector, 4000-character prompt, state badges, and retry button at desktop and narrow widths. Do not enable monitoring on a production group and do not retain private-message screenshots.

- [ ] **Step 5: Commit**

```bash
git add tests/personal-digital-twin-monitor-integration.test.ts tests/personal-digital-twin-multi-migration.test.ts tests/personal-schedule-store.test.ts src/admin/console/generated.ts
git commit -m "test(twin): verify monitoring lifecycle and schema upgrade"
```

### Task 8: Full verification and independent review

**Files:**
- Modify for review findings only: files from Tasks 1–7

- [ ] **Step 1: Run complete repository validation**

```bash
bun install --frozen-lockfile
bun test
bun run typecheck
bun run verify
```

Expected: all commands exit 0, including compiled and compiled-smoke checks and the schema37 upgrade fixtures. If shared Runtime changes from a parallel session cause unrelated failures, establish a clean baseline and report the exact scope rather than claiming a green result.

- [ ] **Step 2: Perform two actual-diff reviews**

Dispatch one reviewer for state-machine/deduplication/lifecycle and one for model/tool/delivery authorization. Require inspection of the real diff, schema37 migration, real producer fixtures, and mutation evidence, not just this plan. Resolve blocking and should-fix findings with focused regression tests.

- [ ] **Step 3: Check final repository state**

Run `git status --short --branch`. Confirm no temporary mutation, generated-file drift, or unrelated file was staged. Do not push, cherry-pick, deploy, restart launchd services, or enable monitoring in a real group. Any live private-group acceptance requires a separate user-approved test plan.

## Final acceptance evidence

- Existing groups migrate to schema37 with monitoring disabled and action `prompt`.
- Every eligible ordinary message has one durable evaluation lifecycle; `ignore` creates no full task, and `act` creates exactly one existing instance trigger with `content_monitor`.
- Original @/alias messages never create a second full task.
- Prompt/action edits, disable/archive, and identity changes make pending work stale without a historical rescan.
- Evaluation retries stop after the third failure; overflow and failures are visible and manually retryable only within the allowed states.
- Owner action has no group draft and requires a real `accepted` owner receipt. Group action uses existing approval/automatic delivery. Prompt-selected `NO_REPLY` stays silent and tools never exceed existing grants.
- All existing twin suites, migration/quarantine checks, full repository verification, real-DOM checks, mutation checks, and independent reviews pass without real-group or real-provider side effects.
