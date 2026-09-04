# QCA Remote Delegate Conversational Entry Point Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A DingTalk or Feishu group message addressed to a facade Agent can be routed to a pre-provisioned Qoder Cloud Agent, and the group sees an acknowledgement that names the delegate and a completion signed by it.

**Architecture:** Plan 1 built the QCA REST client and readiness probe; Plan 2 built the `qca` executor binding, the `CodingTaskDelegate` freeze, and `CodingTaskService.admitDelegated`. Nothing yet *chooses* delegation. This plan adds the choice at the unified intake decision (a third route, `remote_delegate`, offered only when a roster of enabled `kind: "qca"` Agents exists), connects that choice to the already-built admission path, and makes the delegate's identity visible in the three places a user reads: the acknowledgement, the completion message, and the card footer.

**Tech Stack:** Bun 1.3.14, TypeScript 5.8.3 with `exactOptionalPropertyTypes: true`, `bun:test`, zod 3.25.76, `bun:sqlite`.

---

## Design decisions

These settle every fork the spec left open. Each one states the evidence, because a reviewer should be able to disagree with a decision without re-deriving it.

### D1 — `remote_delegate` gets a v2 schema only, no v1 variant

`unifiedIntakeDecisionSchema` (`src/intake/intake-model.ts:94-101`) is a union of six members: v1 and v2 variants of `sync_answer`, `coding_task`, and `clarification_required`. The v1 members exist so decisions persisted before the v2 migration still replay through `recordedPayload` (`src/intake/intake-events.ts:118`). A route introduced now has no v1-era records, so a v1 variant would be schema surface that can never match anything real.

### D2 — `EffectiveIntakeHandling` reuses `async_coding`; it does not gain a fifth member

`admitDelegated` hardcodes `executionMode: "background"` (`src/coding/task-service.ts:577`), so a delegated task is always a background coding task. Adding a `remote_delegate` handling would require touching the `EffectiveIntakeHandling` union, the `HANDLINGS` replay guard (`src/intake/intake-events.ts:76-81`), and `IntakeRoutingTelemetry` — whose `schemaVersion` is `voxloom.intake-routing-telemetry.v1` (`src/intake/intake-telemetry.ts:9`), so a new counter changes a versioned shape and every assertion on it. The delegation distinction is already persisted where it is authoritative: `CodingTaskRecord.executorKind === "qca"` and `CodingTaskRecord.delegate`.

What *does* change is `effectiveIntakeHandling`, which today falls through to `codingExecutionMode === "background" ? "async_coding" : "foreground_coding"`. A facade Agent configured `codingExecutionMode: "foreground"` must not turn a delegation into `foreground_coding` — there is no foreground delegation path. Task 1 adds an explicit branch.

### D3 — `IntakeRoute` reuses `kind: "coding"`; it does not gain a variant

**This deviates from the spec.** §7 says "`IntakeRoute` in `src/dispatch/intake-router.ts` gains a matching variant." Task 9 amends the spec. Three reasons:

1. The `coding` variant already carries `task: CodingTaskRecord` (`src/dispatch/intake-router.ts:145-156`), and `CodingTaskRecord.delegate` is exactly the new information. The dispatcher needs zero new plumbing to know a route was delegated.
2. `route.kind` is read at five dispatcher sites — `src/dispatch/dispatcher.ts:669` (an *inverted* `!== "assistant"` guard), `:671`, `:676`, `:679`, `:823`. A new variant passes the inverted guard at `:669`, fails the `=== "coding"` test at `:679`, and falls through to the clarification/refusal streaming path at `:803-832`, which would try to stream a delegated acknowledgement as if it were an assistant answer. Every site would need widening.
3. `route.kind` is persisted verbatim as `conversation_messages.message_type` (`src/dispatch/dispatcher.ts:676` → `src/workspaces/workspace-store.ts:1729`). A new variant invents a new stored value for no behavioural gain.

### D4 — The roster is a pure registry read; the version pin is one probe at delegation time

Spec §9.3 says "Admission rejects the task if the referenced remote agent or environment failed its readiness probe." There is no mechanism to lean on: `inspectQcaReadiness` (`src/qca/readiness.ts:30`) computes its report on demand, its only consumer is `src/doctor.ts:2114`, and `readiness` appears nowhere in `src/storage/registry.ts`. Nothing is persisted.

Two facts shape the answer. `admitDelegated` already throws unless `delegate.qcaAgentVersion` is a safe integer `>= 1` (`src/coding/task-service.ts:486-491`) — a pin that can only come from the platform. And `QcaClient.listAgents()` returns `QcaAgentSummary` with a concrete `version` (`src/qca/wire.ts:72-77`), while `listEnvironments()` returns ids (`:67-70`) — `inspectQcaReadiness` reports only `environmentCount`, so it cannot verify a *specific* `qcaEnvironmentId` and is not reusable here.

So: the roster is built from the registry alone, adding no network latency to the intake path of every inbound message. When — and only when — the model actually returns `remote_delegate`, the router runs one `listAgents()` + `listEnvironments()` probe that resolves the pin and confirms the environment is visible. Probe failure, an absent agent, or an absent environment yields `null` and the router degrades per §7 guard 1. §9.3's "admission rejects" is discharged by `admitDelegated`'s existing pin guard; the router degrades *before* reaching it, which is what guard 1's "a hallucinated delegate identifier never fails a user request" requires. The two statements hold at their own layer.

### D5 — An empty roster degrades in the router, not in the zod schema

Spec §7 says "the decision schema rejects `remote_delegate`" when the roster is empty. `parseUnifiedIntakeDecision` takes only the payload — it has no roster to consult. Making it roster-aware would mean a rejection inside `DurableIntakeService.resolve`, which classifies a zod failure as `invalid_contract` (`src/intake/intake-service.ts:121-123`) and records a terminal `IntakeDecisionFailed` event — punishing a user for a deployment configuration. The router degrade is the same observable behaviour with no failure record, and it is literally §7 guard 1 applied to the case where every name is unknown. Task 9 amends the spec.

### D6 — The durable completion renderers get the delegate as a new input field, not through `LogicalCodingTask`

Both completion families fire for a delegated task, and whichever delivers first wins: `admitDelegated` sets `completionDelivery: "proactive_required"` (`src/coding/task-service.ts:583`) and is not event-sourced, so the coordinator materializes legacy effects at `src/coding/task-execution-coordinator.ts:720-726`; `persistDurableAttemptOutcome` also builds durable deliveries at `:923` and `:971`; and `src/coding/notification-service.ts:791-795` short-circuits the durable delivery when the legacy effect is already delivered. **Attribution must therefore be identical in both families**, or whether the group sees a signed completion depends on a race.

The runtime family (`groupCompletionContent`, `directCompletionContent`) already takes the full `CodingTaskRecord`, which has `delegate`. The durable family takes `LogicalCodingTask`, which does not (`src/coding/task-attempt-model.ts:6-24`) — and `LogicalCodingTask` is a projection shape constructed literally at `src/coding/coding-event-import.ts:349-367`, so widening it reaches into the projector and the legacy importer. But `persistDurableAttemptOutcome` already receives `legacyTask: CodingTaskRecord` alongside `logicalTask` (`src/coding/task-execution-coordinator.ts:855-856`) and reads `legacyTask.agentSnapshot.displayName` at `:940`. So `buildCodingAttemptCompletionDeliveries` gains an optional `delegate` input fed from `input.legacyTask.delegate`. Strictly local, no projection change.

### D7 — Only `renderCodingTaskAcknowledgement` gains a delegate parameter

`src/dispatch/task-admission-service.ts:61-89` holds three derivative renderers that call the base and then `.replace("好，我去处理：", …)`. They are `renderCodingTaskDeferredAcknowledgement`, `renderCodingTaskRecoveryAcknowledgement`, and `renderCodingTaskStreamingUnavailableAcknowledgement`, and all three describe a *foreground-to-background* transition. A delegated task has no foreground path: `admitDelegated` has no `scheduleClaim`-driven foreground disposition, and the router only defers when `admitted.disposition === "foreground_deferred"`, which comes from `admitForIntake` (`src/dispatch/intake-router.ts:355-368`). So the derivatives stay untouched and keep producing local wording — correct, because they are unreachable with a delegate.

One call site *is* reachable and must change: `src/dispatch/intake-router.ts:236-239`, where a re-delivered acknowledgement for an *existing* task is rendered. An existing delegated task has `executionMode: "background"`, so `ownership` is `background_queued` (`:221-223`) and line 236 fires. Without the delegate it would lose attribution on every retry.

### D8 — Roster entries are sanitized and truncated; no cap, no id-pattern filter

`displayName` is sanitized and clipped to 120 characters (its schema maximum, `src/domain.ts:100`, and the precedent at `src/dispatch/intake-router.ts:260`). `summary` is the sanitized `instructions` clipped to 240 (the `boundedText(240)` budget used for brief steps, `src/intake/intake-model.ts:19`). Entries are sorted by `agentId` so the prompt is stable regardless of insertion order.

No id-pattern filter: `registry.createAgent` parses through `agentCreateSchema` (`src/storage/registry.ts:1866`), whose `superRefine(validateAgentKindIdentity)` (`src/domain.ts:153-156`) already rejects a `kind: "qca"` Agent whose `qcaAgentId` or `qcaEnvironmentId` fails its pattern. A persisted qca Agent cannot have a malformed id, so re-testing it in the roster builder is dead code.

No size cap: agents are admin-provisioned, `summary` is bounded at 240 characters, and there is no evidence of a deployment with enough remote agents to blow the prompt budget. A cap would be an arbitrary truncation rule solving an unobserved problem.

### D9 — `delegate.displayName` sanitization lands in one shared presentation helper

This was deferred out of Plan 2 to here, where the string first reaches a group. Eleven existing `sanitize()` call sites all apply to *content*, never to identity names, and `delegateDisplayName` had one producer and zero consumers in `src/`. It now has four call sites in three modules, so it gets one home: `src/presentation/delegate-attribution.ts`. They are `delegateSignature` in that same module, which both completion families call; `renderCodingTaskAcknowledgement` in `src/dispatch/task-admission-service.ts`; `codingTaskGenerationMeta` in `src/coding/notification-service.ts`; and the live gate in `scripts/live-qca-delegate-gate.ts`, which has to compare against the same string the renderers wrote or a delegate whose registry name contains an `@` reports a false failure.

### D10 — The facade Agent must grant the `coding` capability pack

`src/dispatch/intake-router.ts:244-246` returns `{ kind: "assistant" }` before the model is ever called when the Agent grants `assistant` but not `coding`. And `admitDelegated` throws `"Agent does not grant coding capability"` without it (`src/coding/task-service.ts:480-482`). So a facade that delegates must be configured `capabilityPacks: ["assistant", "coding"]`. The new router branch sits *after* the existing `if (!coding)` throw at `:312-318`, which therefore also guards delegation and needs no change.

The pair has a second invariant, already enforced in the registry: `assertConversationFacadeAgent` (`src/qca/remote-agent.ts:8-16`) throws for any `kind: "qca"` Agent that a write path would make a conversation facade, and `registry.bindGroup` calls it. So a remote Agent can never own a conversation and the facade is necessarily `kind: "local"` — which is why Task 4's fixture helper creates the delegate but never binds it. The mirror image is not enforced anywhere yet: the model names a delegate by `agentId`, and nothing stops it naming a *local* Agent. The router branch does check `delegateAgent.kind === "qca"` at `intake-router.ts:340`, but that check is redundant by construction rather than load-bearing. `src/domain.ts:137-143` refuses to persist a local Agent carrying a `qcaAgentId`, so a local Agent always reaches `pinRemoteDelegate` with `""`, and `src/qca/delegate-roster.ts:54-55` returns `null` there because no platform agent has that id. Both routes arrive at the same `delegate === null` degrade at `:344`. Dropping the guard is therefore an equivalent mutant: Task 4 Step 2's "degrades when the referenced Agent is local rather than remote" asserts only the degrade, not that the probe was skipped, and passes either way. What the guard buys is skipping two needless `listAgents` + `listEnvironments` round-trips when the model names a local Agent. Keep it for that, and do not record its mutation as killed.

---

## File structure

**Created:**

| Path | Responsibility |
| --- | --- |
| `src/presentation/delegate-attribution.ts` | Turn a `CodingTaskDelegate` into the name a user sees, and into the signature line appended to a completion. The single home for both, so the four consumers cannot drift. |
| `src/qca/delegate-roster.ts` | Two functions: `buildRemoteDelegateRoster` (registry → prompt roster, no network) and `pinRemoteDelegate` (one probe → a frozen `CodingTaskDelegate` or `null`). |
| `scripts/live-qca-delegate-gate.ts` | Observational gate over a real data dir after a real delegation. |
| `tests/qca-delegate-roster.test.ts` | Unit tests for both roster functions against a fake probe. |
| `tests/delegate-attribution.test.ts` | Unit tests for the name and signature helpers, including the control-character and empty-name cases. |
| `tests/intake-remote-delegate.test.ts` | Router-level tests: roster reaches the prompt, delegation admits, and every degrade path. |

**Modified:**

| Path | Change |
| --- | --- |
| `src/intake/intake-model.ts` | `remoteDelegateDecisionV2Schema` + union member; `RemoteDelegateRosterEntry`; `UnifiedIntakeInput.remoteDelegates`; `effectiveIntakeHandling` branch. |
| `src/runtime/runtime-host.ts` | Split `UNIFIED_INTAKE_INSTRUCTIONS` into head/rules/shapes/tail constants; export `unifiedIntakeInstructions(count)`; thread `remote_delegates` into the `resolveIntake` message JSON. |
| `src/dispatch/intake-router.ts` | Build and pass the roster; new `remote_delegate` branch; sixth constructor parameter. |
| `src/dispatch/task-admission-service.ts` | `renderCodingTaskAcknowledgement` gains an optional third parameter. |
| `src/dispatch/dispatcher.ts` | `DispatcherDependencies.qcaDelegateProbe`; forward to `IntakeRouter`; pass the delegate at the existing-task acknowledgement site. |
| `src/coding/notification-service.ts` | `delegateSignature` in both completion families; `buildCodingAttemptCompletionDeliveries` gains `delegate`; `codingTaskGenerationMeta` appends the delegate. |
| `src/coding/task-execution-coordinator.ts` | Feed `legacyTask.delegate` into both `buildCodingAttemptCompletionDeliveries` calls; use `codingTaskResultActor` for the retained result. |
| `src/coding/task-context.ts` | Export `codingTaskResultActor`. |
| `src/app.ts` | Export `qcaDelegateProbe`; thread it into the `Dispatcher`. |
| `tests/helpers/dispatch-fixture.ts` | `qcaDelegateProbe` option; `createQcaDelegateAgent` helper. |
| `tests/intake-model.test.ts` | New-route parse and handling cases. |
| `tests/runtime-host.test.ts` | Prompt asymmetry cases. |
| `package.json` | `gate:qca:live` script. |
| `docs/superpowers/specs/2026-09-03-voxloom-qca-remote-delegate-design.md` | Amend §7 for D3 and D5. |

---

## Task 1: The `remote_delegate` decision schema

**Files:**
- Modify: `src/intake/intake-model.ts:69-101`, `:234-243`
- Test: `tests/intake-model.test.ts`

- [ ] **Step 1: Write the failing tests**

Append inside the existing `describe("unified intake model", …)` block in `tests/intake-model.test.ts`. `codingDecision` is already declared at `:10-26`; reuse its `brief`.

```ts
  const remoteDelegateDecision = {
    schemaVersion: "voxloom.intake-decision.v2",
    status: "ready",
    route: "remote_delegate",
    confidence: 0.94,
    requiresWrite: false,
    delegateAgentId: "3f2b1c9d-6a4e-4b7f-9c1a-8d5e2f0b7a63",
    brief: codingDecision.brief,
    source: "model",
  } as const;

  test("parses a remote_delegate decision from clean, fenced, and chatty output", () => {
    const expected = {
      route: "remote_delegate",
      delegateAgentId: "3f2b1c9d-6a4e-4b7f-9c1a-8d5e2f0b7a63",
    };
    expect(parseUnifiedIntakeDecision(remoteDelegateDecision)).toMatchObject(expected);
    expect(parseUnifiedIntakeDecision(
      "```json\n" + JSON.stringify(remoteDelegateDecision) + "\n```",
    )).toMatchObject(expected);
    expect(parseUnifiedIntakeDecision(
      `我判断这件事应该交给远端执行者。${JSON.stringify(remoteDelegateDecision)} 以上就是我的判断。`,
    )).toMatchObject(expected);
  });

  test("keeps requiresWrite on a remote_delegate decision so a model copying the coding_task shape still parses", () => {
    expect(parseUnifiedIntakeDecision({
      ...remoteDelegateDecision,
      requiresWrite: true,
    })).toMatchObject({ route: "remote_delegate", requiresWrite: true });
  });

  test("rejects a v1 remote_delegate decision because the route has no v1 history", () => {
    expect(() => parseUnifiedIntakeDecision({
      ...remoteDelegateDecision,
      schemaVersion: "voxloom.intake-decision.v1",
    })).toThrow();
  });

  test("rejects a remote_delegate decision with no delegateAgentId", () => {
    const { delegateAgentId: _omitted, ...rest } = remoteDelegateDecision;
    expect(() => parseUnifiedIntakeDecision(rest)).toThrow();
  });

  test("rejects a remote_delegate decision carrying an extra field", () => {
    expect(() => parseUnifiedIntakeDecision({
      ...remoteDelegateDecision,
      delegateAgentVersion: 3,
    })).toThrow();
  });

  test("a remote_delegate decision is always background handling, whatever the facade's own mode says", () => {
    const decision = parseUnifiedIntakeDecision(remoteDelegateDecision);
    expect(effectiveIntakeHandling(decision, "foreground")).toBe("async_coding");
    expect(effectiveIntakeHandling(decision, "background")).toBe("async_coding");
  });
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test ./tests/intake-model.test.ts`
Expected: FAIL. The five parse tests fail with a `ZodError` (no union member matches `route: "remote_delegate"`). The handling test fails with the same `ZodError` at `parseUnifiedIntakeDecision`.

- [ ] **Step 3: Add the schema**

In `src/intake/intake-model.ts`, insert after `codingTaskDecisionV2Schema` (which ends at `:79`) and before `clarificationDecisionV1Schema`:

```ts
const remoteDelegateDecisionV2Schema = z
  .object({
    schemaVersion: z.literal("voxloom.intake-decision.v2"),
    status: z.literal("ready"),
    route: z.literal("remote_delegate"),
    confidence: z.number().min(0).max(1),
    // Carried so a model that copies the coding_task shape still parses. The
    // router ignores the value: admitDelegated records requiresWrite false
    // because a remote delegate has no repository to write to.
    requiresWrite: z.boolean(),
    delegateAgentId: boundedText(200),
    brief: codingTaskBriefV2Schema,
    source: z.literal("model"),
  })
  .strict();
```

Then add it to the union at `:94-101`, after `codingTaskDecisionV2Schema`:

```ts
const unifiedIntakeDecisionSchema = z.union([
  syncAnswerDecisionV1Schema,
  codingTaskDecisionV1Schema,
  clarificationDecisionV1Schema,
  syncAnswerDecisionV2Schema,
  codingTaskDecisionV2Schema,
  remoteDelegateDecisionV2Schema,
  clarificationDecisionV2Schema,
]);
```

- [ ] **Step 4: Add the handling branch**

Replace `effectiveIntakeHandling` at `:234-243`:

```ts
export function effectiveIntakeHandling(
  decision: UnifiedIntakeDecision,
  codingExecutionMode: CodingExecutionMode,
): EffectiveIntakeHandling {
  if (decision.status === "clarification_required") return "clarification";
  if (decision.route === "sync_answer") return "sync_answer";
  // A delegation always runs in the background on the platform. Reading the
  // facade's own codingExecutionMode here would report foreground_coding for a
  // route that has no foreground path.
  if (decision.route === "remote_delegate") return "async_coding";
  return codingExecutionMode === "background"
    ? "async_coding"
    : "foreground_coding";
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `bun test ./tests/intake-model.test.ts`
Expected: PASS, all cases.

- [ ] **Step 6: Run the whole suite to catch replay and telemetry regressions**

Run: `bun test ./tests/intake-events.test.ts ./tests/intake-service.test.ts ./tests/coding-telemetry.test.ts`
Expected: PASS. A `remote_delegate` decision now records `effectiveHandling: "async_coding"`, which `HANDLINGS` (`src/intake/intake-events.ts:76-81`) already accepts and `rebuildIntakeTelemetry` already counts as `asyncCodingCount`.

- [ ] **Step 7: Commit**

```bash
git status
git add src/intake/intake-model.ts tests/intake-model.test.ts
git commit -m "feat(intake): add the remote_delegate decision route

A delegation always runs in the background on the platform, so it reports
async_coding handling rather than reading the facade's own execution mode."
```

---

## Task 2: The delegate roster on the intake input, and the prompt asymmetry

**Files:**
- Modify: `src/intake/intake-model.ts:117-132`
- Modify: `src/runtime/runtime-host.ts:43-76`, `:515-545`
- Test: `tests/runtime-host.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `tests/runtime-host.test.ts`. The harness pattern is copied from the existing test at `:67-133`.

```ts
const intakeInput = {
  correlationId: "intake:inbox-1",
  sessionScopeId: "intake:inbox-1",
  workspaceId: "workspace-1",
  instructionRevision: 2,
  modelId: "fixture:model",
  message: "帮我确认这个开源库的许可证是否允许商用",
  capabilityPacks: ["assistant", "coding"] as Array<"assistant" | "coding">,
  codingWorkspace: { available: true, displayName: "VoxLoom" },
};

function intakeHostWith(calls: GenericRunInput[]): RuntimeHost {
  const host = Object.create(RuntimeHost.prototype) as RuntimeHost;
  Object.defineProperty(host, "run", {
    value: async (input: GenericRunInput) => {
      calls.push(input);
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "session-intake",
        runtimeRunId: "run-intake",
        status: "completed" as const,
        resultText: JSON.stringify({
          schemaVersion: "voxloom.intake-decision.v2",
          status: "ready",
          route: "sync_answer",
          confidence: 0.95,
          source: "model",
        }),
        errorText: "",
      };
    },
  });
  return host;
}

test("the intake prompt says nothing about delegation when no remote delegate exists", async () => {
  const calls: GenericRunInput[] = [];
  await intakeHostWith(calls).resolveIntake(intakeInput);
  const instructions = calls[0]!.instructions.join("\n");
  expect(instructions).toContain("三种结构之一");
  expect(instructions).toContain("不得输出绝对路径");
  expect(instructions).not.toContain("remote_delegate");
  expect(instructions).not.toContain("remote_delegates");
  expect(instructions).not.toContain("远程委派");
  expect(JSON.parse(calls[0]!.message)).not.toHaveProperty("remote_delegates");
});

test("the intake prompt offers remote_delegate and warns it has no team knowledge when a roster exists", async () => {
  const calls: GenericRunInput[] = [];
  await intakeHostWith(calls).resolveIntake({
    ...intakeInput,
    remoteDelegates: [
      {
        agentId: "3f2b1c9d-6a4e-4b7f-9c1a-8d5e2f0b7a63",
        displayName: "远端专家",
        summary: "在云端沙箱里执行独立的调研与验证任务。",
      },
      {
        agentId: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
        displayName: "许可证审查",
        summary: "核对开源许可证条款。",
      },
    ],
  });
  const instructions = calls[0]!.instructions.join("\n");
  expect(instructions).toContain("四种结构之一");
  expect(instructions).toContain('"route":"remote_delegate"');
  expect(instructions).toContain('"delegateAgentId"');
  expect(instructions).toContain("不得输出绝对路径");
  // Section 7.1: a delegate is a different venue, not a better assistant.
  expect(instructions).toContain("读不到本会话绑定的任何团队知识库");
  expect(instructions).toContain("不是更强的助手");
  expect(instructions).toContain("正确选择是本地路由");
  expect(instructions).toContain("逐字取自");
  expect(JSON.parse(calls[0]!.message)).toMatchObject({
    remote_delegates: [
      {
        agent_id: "3f2b1c9d-6a4e-4b7f-9c1a-8d5e2f0b7a63",
        display_name: "远端专家",
        summary: "在云端沙箱里执行独立的调研与验证任务。",
      },
      {
        agent_id: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
        display_name: "许可证审查",
        summary: "核对开源许可证条款。",
      },
    ],
  });
});

test("an empty delegate roster is indistinguishable from no roster at all", async () => {
  const calls: GenericRunInput[] = [];
  await intakeHostWith(calls).resolveIntake({ ...intakeInput, remoteDelegates: [] });
  const instructions = calls[0]!.instructions.join("\n");
  expect(instructions).toContain("三种结构之一");
  expect(instructions).not.toContain("remote_delegate");
  expect(JSON.parse(calls[0]!.message)).not.toHaveProperty("remote_delegates");
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test ./tests/runtime-host.test.ts`
Expected: FAIL. The first test passes already (it asserts current behaviour) — that is intended, it is the regression pin. The second fails on `toContain("四种结构之一")`. The third fails only if the first two changed behaviour; verify it passes and note that it pins the empty-roster case against a naive `remoteDelegates !== undefined` check.

- [ ] **Step 3: Add the roster entry type and input field**

In `src/intake/intake-model.ts`, insert before `UnifiedIntakeInput` (`:117`):

```ts
export interface RemoteDelegateRosterEntry {
  agentId: string;
  displayName: string;
  summary: string;
}
```

Then add the field to `UnifiedIntakeInput`, after `conversationContext`:

```ts
  remoteDelegates?: readonly RemoteDelegateRosterEntry[];
```

- [ ] **Step 4: Split the intake instructions**

In `src/runtime/runtime-host.ts`, replace the single `UNIFIED_INTAKE_INSTRUCTIONS` constant at `:43-76` with the following. The head, the three existing shapes, and the tail are **moved verbatim** — only the surrounding constant boundaries are new.

```ts
const UNIFIED_INTAKE_INSTRUCTIONS_HEAD = `你是 VoxLoom 的入站任务判断器。你只负责理解意图、采用安全的默认假设并选择处理方式；不回答用户问题，不读取代码，不调用工具，不改变或继承权限。

核心原则是“少问、多做、把假设说清楚”：
- 对低风险、可撤销、只读任务中的歧义，采用合理默认值继续执行，并把假设写入 brief.assumptions。
- 只有缺失信息会实质改变目标、写入范围、目标环境、外部影响或不可逆结果时，才选择 clarification_required。
- 不得仅因为 confidence 为中等置信度而澄清或拒绝。只要已形成安全、有效的 route，就返回 ready，并把不确定项写入 assumptions。
- clarification_required 每次只能提出一个具体问题；问题应包含推荐选择和选择不同答案的影响。不得使用“我不太确定”“请说具体一点”“请重新发送”这类泛化话术。

路由规则：
- 只凭一般知识和现有会话即可回答，选择 sync_answer。闲聊、元问题、对机器人能力或失败现象的追问也选择 sync_answer。
- 回答需要查看、搜索、追踪或验证已绑定编程空间中的源码、配置、日志、版本、Git 历史或实现事实，选择 coding_task。读取架构、实现关系和 release notes 都是只读 coding_task。
- 用户说“先解释”“看一下”“理解实现”或“解释完如果有问题再改”时，requiresWrite 必须为 false；后续修改应作为新任务重新判断权限。
- 只有用户明确要求修改代码或工程文件时，requiresWrite 才能为 true。提交、推送、部署、删除、force push、生产配置和对外发布不得由只读任务自动升级或继承。
- 已绑定编程空间的只读任务不得追问“是否允许访问仓库”。

默认范围：
- “最近”“最新版本”“近期变化”先检查最近 7 天的 release、tag 和有效变更；没有则回退到最近一次正式版本。
- 最近正式版本超过 90 天时，在 assumptions 中说明仓库较静默并按最近正式版本整理。
- 未指定版本时，优先当前绑定工作区的当前检出，其次默认分支。只有用户明确询问“线上”或“当前部署”时才使用部署版本，并写入 assumptions。
- 未指定读者时，默认输出适合产品和研发共同阅读的简洁版本。

brief 约束：
- intention 是对用户说的一句短复述，像人口语，不要写成调查提纲。
- spoken 可选，更口语，不超过 240 字；有则用于对用户说话，没有则用 intention。
- steps、assumptions、deliverables 只给后台执行用，用户默认看不到，不要写成“定位/沿链路检查/输出结论”这种 SOP。
- userVisibleScope 是内部执行边界，不用于向用户暴露路径、权限细节或系统标识。
- 不得输出绝对路径、内部 task id、模型路由名、工具名或机器主机名。`;

// Section 7.1 of the design: delegation trades the team knowledge base for a
// cloud sandbox. Presenting a delegate as a more capable assistant would make
// the model delegate questions the bound knowledge bases answer better.
const UNIFIED_INTAKE_DELEGATION_RULES = `
远程委派规则：
- remote_delegates 列出可以委派的远端执行者。远端执行者跑在云端沙箱里，能访问公网、能执行命令，但读不到本会话绑定的任何团队知识库，也读不到本地代码仓。
- 它不是更强的助手，只是换一个没有团队知识的执行场地。
- 只有当请求需要一段独立的远端执行，并且结论不依赖已绑定的知识库或本地代码仓时，才选择 remote_delegate。
- 当请求同时需要绑定知识和远端执行时，正确选择是本地路由（sync_answer 或 coding_task）；不要把一件事拆给两边。
- delegateAgentId 必须逐字取自 remote_delegates 中的 agent_id，不得改写、缩写或编造。`;

const UNIFIED_INTAKE_SHAPE_SYNC_ANSWER =
  `1. {"schemaVersion":"voxloom.intake-decision.v2","status":"ready","route":"sync_answer","confidence":0.0,"source":"model"}`;

const UNIFIED_INTAKE_SHAPE_CODING_TASK =
  `2. {"schemaVersion":"voxloom.intake-decision.v2","status":"ready","route":"coding_task","confidence":0.0,"requiresWrite":false,"brief":{"schemaVersion":"voxloom.coding-task-brief.v2","intention":"...","steps":["...","..."],"deliverables":[],"assumptions":[],"userVisibleScope":"...","source":"model"},"source":"model"}`;

const UNIFIED_INTAKE_SHAPE_CLARIFICATION =
  `3. {"schemaVersion":"voxloom.intake-decision.v2","status":"clarification_required","question":"...","source":"model"}`;

const UNIFIED_INTAKE_SHAPE_REMOTE_DELEGATE =
  `4. {"schemaVersion":"voxloom.intake-decision.v2","status":"ready","route":"remote_delegate","confidence":0.0,"requiresWrite":false,"delegateAgentId":"...","brief":{"schemaVersion":"voxloom.coding-task-brief.v2","intention":"...","steps":["...","..."],"deliverables":[],"assumptions":[],"userVisibleScope":"...","source":"model"},"source":"model"}`;

const UNIFIED_INTAKE_INSTRUCTIONS_TAIL =
  `confidence 必须在 0 到 1；intention 和 userVisibleScope 不超过 500 字；steps、assumptions 每项不超过 240 字；deliverables 每项不超过 200 字；question 不超过 500 字。不要输出额外字段、Markdown 或 JSON 以外的文字。`;

export function unifiedIntakeInstructions(remoteDelegateCount: number): string {
  const delegated = remoteDelegateCount > 0;
  return [
    UNIFIED_INTAKE_INSTRUCTIONS_HEAD,
    ...(delegated ? [UNIFIED_INTAKE_DELEGATION_RULES] : []),
    "",
    `只返回一个 JSON 对象，严格选择以下${delegated ? "四" : "三"}种结构之一：`,
    UNIFIED_INTAKE_SHAPE_SYNC_ANSWER,
    UNIFIED_INTAKE_SHAPE_CODING_TASK,
    UNIFIED_INTAKE_SHAPE_CLARIFICATION,
    ...(delegated ? [UNIFIED_INTAKE_SHAPE_REMOTE_DELEGATE] : []),
    "",
    UNIFIED_INTAKE_INSTRUCTIONS_TAIL,
  ].join("\n");
}
```

`UNIFIED_INTAKE_DELEGATION_RULES` deliberately starts with a newline: it is joined with `\n`, and the leading newline reproduces the blank line that separates every other section of the prompt.

- [ ] **Step 5: Verify the split is byte-identical for the no-delegate case**

Read the pre-change constant from `HEAD` rather than stashing the working tree — other sessions edit this branch, and a bare `git stash` would sweep up work that is not yours. This only works before Step 8 commits, so run it now.

```bash
git show HEAD:src/runtime/runtime-host.ts > /tmp/runtime-host-before.ts
bun -e 'const source = await Bun.file("/tmp/runtime-host-before.ts").text();
const match = /const UNIFIED_INTAKE_INSTRUCTIONS = `([\s\S]*?)`;\n\nlet activeHost/u.exec(source);
if (match === null) throw new Error("constant not found");
await Bun.write("/tmp/intake-before.txt", match[1]);'
bun -e 'const { unifiedIntakeInstructions } = await import("./src/runtime/runtime-host.ts");
await Bun.write("/tmp/intake-after.txt", unifiedIntakeInstructions(0));'
diff /tmp/intake-before.txt /tmp/intake-after.txt && echo IDENTICAL
rm -f /tmp/runtime-host-before.ts /tmp/intake-before.txt /tmp/intake-after.txt
```

Expected: `IDENTICAL` with no diff output. The join reproduces the original exactly: `HEAD` ends at `…机器主机名。` (source line 69), the `""` entry supplies the blank line 70, the three shape constants are source lines 72–74, the second `""` is the blank line 75, and `TAIL` is line 76. If the diff is non-empty, the split changed the wording — fix the constants until it is empty. This is the byte-identity pin that spec §12 requires and that no substring assertion can provide.

- [ ] **Step 6: Thread the roster into `resolveIntake`**

In `src/runtime/runtime-host.ts`, replace the `instructions` and `message` fields of the `this.run({...})` call at `:528-545`:

```ts
        instructions: [unifiedIntakeInstructions(input.remoteDelegates?.length ?? 0)],
        modelId: input.modelId,
        message: JSON.stringify({
          request: input.message,
          ...(input.currentTime === undefined
            ? {}
            : { current_time: new Date(input.currentTime).toISOString() }),
          routing_defaults: {
            recent_window_days: 7,
            silent_repository_days: 90,
          },
          recent_conversation: input.conversationContext ?? [],
          capabilities: input.capabilityPacks,
          coding_workspace: {
            available: input.codingWorkspace.available,
            display_name: input.codingWorkspace.displayName,
          },
          ...(input.remoteDelegates === undefined || input.remoteDelegates.length === 0
            ? {}
            : {
                remote_delegates: input.remoteDelegates.map((delegate) => ({
                  agent_id: delegate.agentId,
                  display_name: delegate.displayName,
                  summary: delegate.summary,
                })),
              }),
        }),
```

- [ ] **Step 7: Run the tests to verify they pass**

Run: `bun test ./tests/runtime-host.test.ts`
Expected: PASS, including the three new cases and every pre-existing case (the `:130-132` substring assertions on `低风险`, `最近 7 天`, `中等置信度` all live in the head, which moved verbatim).

- [ ] **Step 8: Commit**

```bash
git status
git add src/intake/intake-model.ts src/runtime/runtime-host.ts tests/runtime-host.test.ts
git commit -m "feat(intake): offer remote delegation in the prompt only when a roster exists

A delegate runs in a cloud sandbox with no access to the bound knowledge
bases, so the prompt describes it as a change of venue rather than a more
capable assistant, and stays byte-identical when there is nothing to offer."
```

---

## Task 3: The delegate roster builder and the version pin

**Files:**
- Create: `src/presentation/delegate-attribution.ts`
- Create: `src/qca/delegate-roster.ts`
- Test: `tests/delegate-attribution.test.ts`
- Test: `tests/qca-delegate-roster.test.ts`

- [ ] **Step 1: Write the failing attribution tests**

Create `tests/delegate-attribution.test.ts`:

```ts
import { describe, expect, test } from "bun:test";

import {
  delegateAttributionName,
  delegateSignature,
} from "../src/presentation/delegate-attribution.ts";
import type { CodingTaskDelegate } from "../src/coding/task-model.ts";

function delegate(displayName: string): CodingTaskDelegate {
  return {
    agentId: "3f2b1c9d-6a4e-4b7f-9c1a-8d5e2f0b7a63",
    displayName,
    agentRevision: 4,
    qcaAgentId: "agent_00o8tennlspa8gg24bn9",
    qcaAgentVersion: 7,
    qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
    qcaSessionId: "",
  };
}

describe("delegate attribution", () => {
  test("names the delegate verbatim when the name is already safe", () => {
    expect(delegateAttributionName(delegate("远端专家"))).toBe("远端专家");
  });

  test("strips control characters, @ and collapsed whitespace from a delegate name", () => {
    expect(delegateAttributionName(delegate("远端\n专\t家 @ops"))).toBe("远端 专 家 ops");
  });

  test("falls back to a generic name when a delegate name sanitizes to nothing", () => {
    expect(delegateAttributionName(delegate("@@@"))).toBe("远端执行者");
    expect(delegateAttributionName(delegate("   "))).toBe("远端执行者");
  });

  test("signs a completion with the delegate name", () => {
    expect(delegateSignature(delegate("远端专家"))).toBe("\n\n由 远端专家 执行并回复。");
  });

  test("adds nothing to a completion that has no delegate", () => {
    expect(delegateSignature(null)).toBe("");
  });
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `bun test ./tests/delegate-attribution.test.ts`
Expected: FAIL — `Cannot find module '../src/presentation/delegate-attribution.ts'`.

- [ ] **Step 3: Create the attribution module**

Create `src/presentation/delegate-attribution.ts`:

```ts
import type { CodingTaskDelegate } from "../coding/task-model.ts";

const FALLBACK_DELEGATE_NAME = "远端执行者";

// A delegate display name is an identity, not content, so it never passes
// PublicPathPolicy. It is admin-authored but still reaches a group verbatim,
// and the @ and control-character scrubbing here is the same one the runtime
// completion renderer already applies to a requester's name.
export function delegateAttributionName(delegate: CodingTaskDelegate): string {
  const normalized = delegate.displayName
    .replace(/[\u0000-\u001f\u007f@]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return normalized === "" ? FALLBACK_DELEGATE_NAME : normalized;
}

export function delegateSignature(delegate: CodingTaskDelegate | null): string {
  return delegate === null
    ? ""
    : `\n\n由 ${delegateAttributionName(delegate)} 执行并回复。`;
}
```

- [ ] **Step 4: Run to verify they pass**

Run: `bun test ./tests/delegate-attribution.test.ts`
Expected: PASS, 5 tests.

- [ ] **Step 5: Write the failing roster tests**

Create `tests/qca-delegate-roster.test.ts`. `Registry.open` on a temp file is the pattern used by `tests/coding-task-delegated.test.ts`.

```ts
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildRemoteDelegateRoster,
  pinRemoteDelegate,
  type QcaDelegateProbe,
} from "../src/qca/delegate-roster.ts";
import { DEFAULT_PUBLIC_PATH_POLICY } from "../src/presentation/public-path-policy.ts";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];
const registries: Registry[] = [];

function openRegistry(): Registry {
  const root = mkdtempSync(join(tmpdir(), "voxloom-roster-"));
  roots.push(root);
  const registry = Registry.open(join(root, "registry.sqlite"));
  registries.push(registry);
  return registry;
}

afterEach(() => {
  while (registries.length > 0) registries.pop()?.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function qcaAgent(registry: Registry, displayName: string, instructions: string) {
  return registry.createAgent({
    displayName,
    instructions,
    modelId: "fixture:model",
    capabilityPacks: ["assistant", "coding"],
    kind: "qca",
    qcaAgentId: "agent_00o8tennlspa8gg24bn9",
    qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
  });
}

describe("buildRemoteDelegateRoster", () => {
  test("lists only enabled qca Agents, sorted by agentId", () => {
    const registry = openRegistry();
    const second = qcaAgent(registry, "乙", "第二个远端执行者。");
    const first = qcaAgent(registry, "甲", "第一个远端执行者。");
    registry.createAgent({
      displayName: "本地",
      instructions: "本地 Agent。",
      modelId: "fixture:model",
      capabilityPacks: ["assistant"],
    });
    const disabled = qcaAgent(registry, "停用", "已停用的远端执行者。");
    registry.setAgentEnabled(disabled.agentId, false, disabled.revision);

    const roster = buildRemoteDelegateRoster(registry, DEFAULT_PUBLIC_PATH_POLICY);
    expect(roster.map((entry) => entry.agentId)).toEqual(
      [first.agentId, second.agentId].sort((left, right) => left.localeCompare(right)),
    );
    expect(roster.map((entry) => entry.displayName)).toEqual(["甲", "乙"]);
  });

  test("truncates a long instruction set into a bounded summary", () => {
    const registry = openRegistry();
    qcaAgent(registry, "远端专家", "审".repeat(900));
    const roster = buildRemoteDelegateRoster(registry, DEFAULT_PUBLIC_PATH_POLICY);
    expect(Array.from(roster[0]!.summary)).toHaveLength(240);
  });

  test("returns nothing when no qca Agent exists", () => {
    const registry = openRegistry();
    registry.createAgent({
      displayName: "本地",
      instructions: "本地 Agent。",
      modelId: "fixture:model",
      capabilityPacks: ["assistant"],
    });
    expect(buildRemoteDelegateRoster(registry, DEFAULT_PUBLIC_PATH_POLICY)).toEqual([]);
  });
});

describe("pinRemoteDelegate", () => {
  const probeWith = (
    agents: Array<{ id: string; version: number }>,
    environments: string[],
  ): QcaDelegateProbe => ({
    listAgents: async () => agents.map((agent) => ({
      id: agent.id,
      name: "remote",
      description: "",
      version: agent.version,
    })),
    listEnvironments: async () => environments.map((id) => ({ id, name: "env" })),
  });

  test("freezes a delegate at the version the platform reports", async () => {
    const registry = openRegistry();
    const agent = qcaAgent(registry, "远端专家", "远端执行者。");
    const delegate = await pinRemoteDelegate({
      probe: probeWith(
        [{ id: "agent_00o8tennlspa8gg24bn9", version: 7 }],
        ["env_00o8t90v62cxtaibrvv3"],
      ),
      agent,
    });
    expect(delegate).toEqual({
      agentId: agent.agentId,
      displayName: "远端专家",
      agentRevision: agent.revision,
      qcaAgentId: "agent_00o8tennlspa8gg24bn9",
      qcaAgentVersion: 7,
      qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
      qcaSessionId: "",
    });
  });

  test("returns null when the platform does not list the referenced agent", async () => {
    const registry = openRegistry();
    const agent = qcaAgent(registry, "远端专家", "远端执行者。");
    expect(await pinRemoteDelegate({
      probe: probeWith([], ["env_00o8t90v62cxtaibrvv3"]),
      agent,
    })).toBeNull();
  });

  test("returns null when the platform does not list the referenced environment", async () => {
    const registry = openRegistry();
    const agent = qcaAgent(registry, "远端专家", "远端执行者。");
    expect(await pinRemoteDelegate({
      probe: probeWith([{ id: "agent_00o8tennlspa8gg24bn9", version: 7 }], []),
      agent,
    })).toBeNull();
  });
});
```

- [ ] **Step 6: Run to verify they fail**

Run: `bun test ./tests/qca-delegate-roster.test.ts`
Expected: FAIL — `Cannot find module '../src/qca/delegate-roster.ts'`.

- [ ] **Step 7: Create the roster module**

Create `src/qca/delegate-roster.ts`:

```ts
import type { CodingTaskDelegate } from "../coding/task-model.ts";
import type { AgentDefinition } from "../domain.ts";
import type { RemoteDelegateRosterEntry } from "../intake/intake-model.ts";
import type { PublicPathPolicy } from "../presentation/public-path-policy.ts";
import type { Registry } from "../storage/registry.ts";
import type { QcaAgentSummary, QcaEnvironmentSummary } from "./wire.ts";

const SUMMARY_MAXIMUM = 240;
const DISPLAY_NAME_MAXIMUM = 120;

// QcaClient satisfies this structurally: listAgents takes no argument and
// listEnvironments' only argument is optional.
export interface QcaDelegateProbe {
  listAgents(): Promise<QcaAgentSummary[]>;
  listEnvironments(): Promise<QcaEnvironmentSummary[]>;
}

function clip(value: string, maximum: number): string {
  return Array.from(value).slice(0, maximum).join("");
}

// No id-pattern filter here: registry.createAgent parses through
// agentCreateSchema, whose validateAgentKindIdentity already refuses to
// persist a qca Agent with a malformed qcaAgentId or qcaEnvironmentId.
export function buildRemoteDelegateRoster(
  registry: Registry,
  policy: PublicPathPolicy,
): RemoteDelegateRosterEntry[] {
  return registry
    .listAgents()
    .filter((agent) => agent.enabled && agent.kind === "qca")
    .sort((left, right) => left.agentId.localeCompare(right.agentId))
    .map((agent) => ({
      agentId: agent.agentId,
      displayName: clip(policy.sanitize(agent.displayName), DISPLAY_NAME_MAXIMUM),
      summary: clip(policy.sanitize(agent.instructions), SUMMARY_MAXIMUM),
    }));
}

/**
 * Resolve the concrete platform version admitDelegated requires, or null when
 * the referenced agent or environment is not visible to this token. Null means
 * degrade, never fail: the caller falls back to the route the decision would
 * otherwise have taken.
 */
export async function pinRemoteDelegate(input: {
  probe: QcaDelegateProbe;
  agent: AgentDefinition;
}): Promise<CodingTaskDelegate | null> {
  const [agents, environments] = await Promise.all([
    input.probe.listAgents(),
    input.probe.listEnvironments(),
  ]);
  const version = agents.find((agent) => agent.id === input.agent.qcaAgentId)?.version;
  if (version === undefined) return null;
  if (
    !environments.some((environment) => environment.id === input.agent.qcaEnvironmentId)
  ) {
    return null;
  }
  return {
    agentId: input.agent.agentId,
    displayName: input.agent.displayName,
    agentRevision: input.agent.revision,
    qcaAgentId: input.agent.qcaAgentId,
    qcaAgentVersion: version,
    qcaEnvironmentId: input.agent.qcaEnvironmentId,
    qcaSessionId: "",
  };
}
```

- [ ] **Step 8: Run to verify they pass**

Run: `bun test ./tests/qca-delegate-roster.test.ts`
Expected: PASS, 6 tests.

`registry.setAgentEnabled(agentId, enabled, expectedRevision)` returns an `AgentDefinition` and throws `RevisionConflictError` on a stale revision (`src/storage/registry.ts:1984-1998`), so passing `disabled.revision` is required and correct.

- [ ] **Step 9: Typecheck**

Run: `bun run typecheck`
Expected: no errors. This proves the module's own signatures agree — `buildRemoteDelegateRoster`'s `RemoteDelegateRosterEntry[]` matches the type Task 2 added to the intake input, and `pinRemoteDelegate`'s return matches `CodingTaskDelegate`. It does **not** prove `QcaClient` conforms to `QcaDelegateProbe`: the tests inject the `probeWith` fake, so all this step checks is that the fake satisfies the interface.

The real conformance is proved in Task 7 Step 3, where `qcaDelegateProbe` returns `new QcaClient({...})` typed as `QcaDelegateProbe | undefined`. It holds structurally — `listAgents()` takes no argument (`src/qca/qca-client.ts:219`) and `listEnvironments`'s only parameter is optional (`:205-207`), so both are assignable to the zero-argument members of `QcaDelegateProbe`. If Task 7's typecheck disagrees, fix `QcaDelegateProbe` there rather than wrapping the client.

- [ ] **Step 10: Commit**

```bash
git status
git add src/presentation/delegate-attribution.ts src/qca/delegate-roster.ts tests/delegate-attribution.test.ts tests/qca-delegate-roster.test.ts
git commit -m "feat(qca): build the delegate roster and pin its platform version

The roster is a pure registry read so no probe latency lands on the intake
path of every message. The version pin is resolved only when the model
actually delegates, and degrades to null rather than failing the request."
```

---

## Task 4: The router branch

**Files:**
- Modify: `src/dispatch/intake-router.ts:25-32`, `:160-186`, `:236-239`, `:252-291`, `:312-321`
- Modify: `tests/helpers/dispatch-fixture.ts:345-347`, `:397-412`
- Test: `tests/intake-remote-delegate.test.ts`

- [ ] **Step 1: Extend the dispatch fixture**

In `tests/helpers/dispatch-fixture.ts`, change the `makeDispatchFixture` signature at `:345-347`:

```ts
export function makeDispatchFixture(
  options: {
    failFirstSend?: boolean;
    runtimeFailures?: number;
    qcaDelegateProbe?: QcaDelegateProbe;
  } = {},
) {
```

Add the import at the top of the file, beside the other `src/` imports:

```ts
import type { QcaDelegateProbe } from "../../src/qca/delegate-roster.ts";
```

Add the field to the returned `dependencies` object at `:403-412`:

```ts
    dependencies: {
      registry,
      runtime,
      channels: channel,
      workerId: "fixture-worker",
      leaseMs: 100,
      maxAttempts: 3,
      workspaces: workspaceManager,
      codingExecutor,
      ...(options.qcaDelegateProbe === undefined
        ? {}
        : { qcaDelegateProbe: options.qcaDelegateProbe }),
    },
```

Add a delegate-creation helper to the returned object, next to `bind` (after `:465`):

```ts
    createQcaDelegateAgent(displayName = "远端专家") {
      return registry.createAgent({
        displayName,
        instructions: "在云端沙箱里执行独立的调研与验证任务。",
        modelId: "fixture:model",
        capabilityPacks: ["assistant", "coding"],
        kind: "qca",
        qcaAgentId: "agent_00o8tennlspa8gg24bn9",
        qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
      });
    },
```

- [ ] **Step 2: Write the failing router tests**

Create `tests/intake-remote-delegate.test.ts`. `FakeRuntime.intakeDecision` (`tests/helpers/dispatch-fixture.ts:90`) short-circuits `resolveIntake` and returns the decision verbatim, which is what drives the branch. The drive pattern is copied from `tests/dispatcher.test.ts:400-405`: `acceptText` then `dispatcher.tick(now)`.

```ts
import { describe, expect, test } from "bun:test";

import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import type { UnifiedIntakeDecision } from "../src/intake/intake-model.ts";
import type { QcaDelegateProbe } from "../src/qca/delegate-roster.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const QCA_AGENT_ID = "agent_00o8tennlspa8gg24bn9";
const QCA_ENVIRONMENT_ID = "env_00o8t90v62cxtaibrvv3";
const UNKNOWN_AGENT_ID = "00000000-0000-4000-8000-000000000000";

function delegateDecision(delegateAgentId: string, requiresWrite = false) {
  return {
    schemaVersion: "voxloom.intake-decision.v2",
    status: "ready",
    route: "remote_delegate",
    confidence: 0.93,
    requiresWrite,
    delegateAgentId,
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v2",
      intention: "核对这个开源库的许可证是否允许商用",
      spoken: "我去核对一下许可证。",
      steps: ["读取许可证全文", "对照商用条款给出结论"],
      deliverables: ["一条可执行的结论"],
      assumptions: ["以仓库当前版本的 LICENSE 为准"],
      userVisibleScope: "只读许可证核对",
      source: "model",
    },
    source: "model",
  } as const satisfies UnifiedIntakeDecision;
}

function probeWith(
  agents: Array<{ id: string; version: number }>,
  environments: string[],
): QcaDelegateProbe {
  return {
    listAgents: async () =>
      agents.map((agent) => ({
        id: agent.id,
        name: "remote",
        description: "",
        version: agent.version,
      })),
    listEnvironments: async () =>
      environments.map((id) => ({ id, name: "env" })),
  };
}

const healthyProbe = (): QcaDelegateProbe =>
  probeWith([{ id: QCA_AGENT_ID, version: 7 }], [QCA_ENVIRONMENT_ID]);

function harness(
  decision: (ids: { delegateAgentId: string; facadeAgentId: string }) => UnifiedIntakeDecision,
  probe: QcaDelegateProbe | undefined,
  options: { capabilityPacks?: Array<"assistant" | "coding"> } = {},
) {
  const fixture = makeDispatchFixture(
    probe === undefined ? {} : { qcaDelegateProbe: probe },
  );
  // bind() deliberately attaches no coding workspace. That is the local refusal
  // condition at intake-router.ts:319, which a delegation must never reach.
  const installation = fixture.bind("group-a", "门面", "你是团队门面。", {
    capabilityPacks: options.capabilityPacks ?? ["assistant", "coding"],
  });
  const delegate = fixture.createQcaDelegateAgent();
  fixture.runtime.intakeDecision = decision({
    delegateAgentId: delegate.agentId,
    facadeAgentId: installation.agentId,
  });
  return {
    fixture,
    installation,
    delegateAgentId: delegate.agentId,
    dispatcher: new Dispatcher({ ...fixture.dependencies }),
  };
}

type Harness = ReturnType<typeof harness>;

async function drive(context: Harness, transportEventId = "event-delegate") {
  context.fixture.acceptText("group-a", transportEventId, true, "帮我核对许可证");
  await context.dispatcher.tick(1_000);
}

function sentTexts(context: Harness): string[] {
  return context.fixture.channel.sent.map((item) => item.message.text);
}

function tasksOf(context: Harness) {
  return context.fixture.workspaceManager
    .open(context.installation)
    .listLogicalCodingTasks();
}

// The facade grants "assistant", so a degrade lands on the assistant route and
// the Runtime runs. Asserting only "no task was created" would also pass today,
// where the request is blanket-refused for having no coding workspace; the
// Runtime call is what distinguishes a targeted degrade from that refusal.
function expectDegradedToAssistant(context: Harness) {
  expect(tasksOf(context)).toHaveLength(0);
  expect(context.fixture.runtime.calls.length).toBeGreaterThan(0);
  expect(sentTexts(context).join("\n")).not.toContain("还没有绑定可用的代码工作区");
}

describe("remote delegate routing", () => {
  test("offers the roster to the intake model and admits a delegated task", async () => {
    const context = harness(({ delegateAgentId }) => delegateDecision(delegateAgentId), healthyProbe());
    await drive(context);

    // Without the roster the prompt has nothing to offer, so this is the edge
    // that makes delegation reachable at all.
    expect(context.fixture.runtime.intakeCalls[0]?.remoteDelegates).toEqual([
      {
        agentId: context.delegateAgentId,
        displayName: "远端专家",
        summary: "在云端沙箱里执行独立的调研与验证任务。",
      },
    ]);

    expect(sentTexts(context)[0]).toContain("好，我交给远端专家处理：");
    expect(sentTexts(context)[0]).toContain("完成后我会回复你最初的这条消息。");
    expect(tasksOf(context)).toHaveLength(1);
  });

  test("records the delegate freeze and forces requiresWrite false", async () => {
    const context = harness(
      ({ delegateAgentId }) => delegateDecision(delegateAgentId, true),
      healthyProbe(),
    );
    await drive(context);

    const store = context.fixture.workspaceManager.open(context.installation);
    const logical = store.listLogicalCodingTasks();
    expect(logical).toHaveLength(1);
    const record = store.getCodingTask(logical[0]!.taskId)!;
    expect(record.executorKind).toBe("qca");
    // The model asked for a write; admitDelegated records false regardless
    // because a remote delegate has no repository to write to.
    expect(record.authoritySnapshot.requiresWrite).toBe(false);
    expect(record.delegate).toEqual({
      agentId: context.delegateAgentId,
      displayName: "远端专家",
      agentRevision: 1,
      qcaAgentId: QCA_AGENT_ID,
      qcaAgentVersion: 7,
      qcaEnvironmentId: QCA_ENVIRONMENT_ID,
      qcaSessionId: "",
    });
    expect(record.codingWorkspaceId).toBe("");
    expect(record.executionMode).toBe("background");
    // An acknowledgement is what selects protocol v2 (task-service.ts:581-582),
    // which is what makes both completion families fire in Task 5.
    expect(record.messageProtocolVersion).toBe(2);
  });

  test("degrades to the assistant route when the delegate identifier is unknown", async () => {
    const context = harness(() => delegateDecision(UNKNOWN_AGENT_ID), healthyProbe());
    await drive(context);
    expectDegradedToAssistant(context);
  });

  test("degrades to a clarification when the facade grants no assistant pack", async () => {
    const context = harness(
      () => delegateDecision(UNKNOWN_AGENT_ID),
      healthyProbe(),
      { capabilityPacks: ["coding"] },
    );
    await drive(context);

    expect(sentTexts(context)[0]).toContain("无法确认它可用");
    expect(tasksOf(context)).toHaveLength(0);
  });

  test("degrades when the platform does not list the referenced remote agent", async () => {
    const context = harness(
      ({ delegateAgentId }) => delegateDecision(delegateAgentId),
      probeWith([], [QCA_ENVIRONMENT_ID]),
    );
    await drive(context);
    expectDegradedToAssistant(context);
  });

  test("degrades when the platform does not list the referenced environment", async () => {
    const context = harness(
      ({ delegateAgentId }) => delegateDecision(delegateAgentId),
      probeWith([{ id: QCA_AGENT_ID, version: 7 }], []),
    );
    await drive(context);
    expectDegradedToAssistant(context);
  });

  test("degrades when the probe throws instead of failing the request", async () => {
    const failing: QcaDelegateProbe = {
      listAgents: async () => {
        throw new Error("qca unreachable");
      },
      listEnvironments: async () => [],
    };
    const context = harness(({ delegateAgentId }) => delegateDecision(delegateAgentId), failing);
    await drive(context);
    expectDegradedToAssistant(context);
  });

  test("degrades when no probe is configured at all", async () => {
    const context = harness(({ delegateAgentId }) => delegateDecision(delegateAgentId), undefined);
    await drive(context);
    expectDegradedToAssistant(context);
  });

  test("degrades when the referenced remote Agent has been disabled", async () => {
    const context = harness(({ delegateAgentId }) => delegateDecision(delegateAgentId), healthyProbe());
    const delegate = context.fixture.registry.getAgent(context.delegateAgentId)!;
    context.fixture.registry.setAgentEnabled(
      delegate.agentId,
      false,
      delegate.revision,
    );
    await drive(context);
    expectDegradedToAssistant(context);
  });

  test("degrades when the referenced Agent is local rather than remote", async () => {
    // The bound facade is real and enabled, but kind "local": naming it must
    // not turn a local Agent into its own delegate.
    const context = harness(
      ({ facadeAgentId }) => delegateDecision(facadeAgentId),
      healthyProbe(),
    );
    await drive(context);
    expectDegradedToAssistant(context);
  });

  test("does not refuse a delegated task for having no coding workspace", async () => {
    const context = harness(({ delegateAgentId }) => delegateDecision(delegateAgentId), healthyProbe());
    await drive(context);
    expect(sentTexts(context).join("\n")).not.toContain("还没有绑定可用的代码工作区");
    expect(tasksOf(context)).toHaveLength(1);
  });

  test("keeps the delegate's name when an existing delegated task is re-acknowledged", async () => {
    const context = harness(({ delegateAgentId }) => delegateDecision(delegateAgentId), healthyProbe());
    await drive(context, "event-delegate-1");
    expect(sentTexts(context)[0]).toContain("好，我交给远端专家处理：");

    await drive(context, "event-delegate-2");

    // The existing-task path returns before the model is called, so intake ran
    // once across both ticks. If this is 2, the second tick re-admitted instead
    // and this test does not cover intake-router.ts:236 — say so rather than
    // weakening the assertion below.
    expect(context.fixture.runtime.intakeCalls).toHaveLength(1);
    expect(sentTexts(context).at(-1)).toContain("好，我交给远端专家处理：");
    expect(
      sentTexts(context).filter((text) => text.includes("好，我交给远端专家处理：")),
    ).toHaveLength(2);
    expect(tasksOf(context)).toHaveLength(1);
  });
});
```

Note the fixture registers its own module-level `afterEach` (`tests/helpers/dispatch-fixture.ts:54-60`) that closes every registry and workspace and removes the temp root, so this file needs no teardown of its own.

- [ ] **Step 3: Run the tests to verify they fail**

Run: `bun test ./tests/intake-remote-delegate.test.ts`
Expected: FAIL on behaviour, not on compile — all 12 tests. Tasks 1 and 3 must already be committed, otherwise `remote_delegate` does not parse and the file fails at the schema instead of at the router.

Today the router has no `remote_delegate` branch, so every one of these decisions falls through `intake-router.ts:312-321` to the coding-workspace refusal, because `bind()` attaches no workspace. That single fact fails all twelve: the four positive tests get a refusal instead of a delegated acknowledgement, and the eight degrade tests get a refusal instead of the assistant route, so `expectDegradedToAssistant`'s `not.toContain("还没有绑定可用的代码工作区")` and `runtime.calls.length` assertions both fail. The refusal is what the branch replaces.

- [ ] **Step 4: Add the router imports and clarification text**

In `src/dispatch/intake-router.ts`, extend the import block:

```ts
import type { CodingTaskDelegate } from "../coding/task-model.ts";
import {
  buildRemoteDelegateRoster,
  pinRemoteDelegate,
  type QcaDelegateProbe,
} from "../qca/delegate-roster.ts";
```

`CodingTaskRecord` is already imported at `:11`; add `CodingTaskDelegate` to that same import rather than creating a second one.

Add the degrade message beside the other constants at `:25-32`:

```ts
const DELEGATE_UNAVAILABLE_CLARIFICATION =
  "我判断这件事需要交给远端执行者，但现在无法确认它可用，因此还没有执行你的请求。请稍后重试；如果你更希望我在本地处理，请告诉我可以接受本地只读检查。";
```

- [ ] **Step 5: Add the sixth constructor parameter**

`src/dispatch/intake-router.ts:160-171` is the class header followed by the entire constructor. Replace both with:

```ts
export class IntakeRouter {
  private readonly delegateProbe: QcaDelegateProbe | undefined;

  constructor(
    private readonly registry: Registry,
    private readonly runtime: UnifiedIntakePort,
    private readonly codingTasks: CodingTaskService,
    private readonly worker: { workerId: string; leaseMs: number },
    private readonly briefBudget: {
      timeoutMs?: number;
      settlementMarginMs?: number;
      maxInboxAttempts?: number;
    } = {},
    delegateProbe?: QcaDelegateProbe,
  ) {
    this.delegateProbe = delegateProbe;
  }
```

- [ ] **Step 6: Build the roster and pass it into the intake call**

In `route()`, after the `conversationContext` block that ends at `:262`, add:

```ts
    const remoteDelegates = buildRemoteDelegateRoster(this.registry, pathPolicy);
```

Then add the field to the `.resolve({...})` input, after the `conversationContext` spread at `:286`:

```ts
      ...(remoteDelegates.length === 0 ? {} : { remoteDelegates }),
```

- [ ] **Step 7: Add the `remote_delegate` branch**

Insert between the `if (!coding)` throw that ends at `:318` and the `codingWorkspace` refusal at `:319`. Placement matters: after the throw, so a facade without the coding pack still raises the existing contract violation (D10); before the refusal, so a delegation is never refused for lacking a local workspace.

```ts
    if (decision.route === "remote_delegate") {
      const delegateAgent = this.registry.getAgent(decision.delegateAgentId);
      const probe = this.delegateProbe;
      const delegate: CodingTaskDelegate | null =
        delegateAgent === null ||
        !delegateAgent.enabled ||
        delegateAgent.kind !== "qca" ||
        probe === undefined
          ? null
          : await pinRemoteDelegate({ probe, agent: delegateAgent }).catch(() => null);
      if (delegate === null) {
        // A hallucinated, disabled, or unreachable delegate must never fail the
        // request. It falls back to the route this decision would otherwise
        // have taken, exactly as an unavailable coding workspace does not.
        return assistant
          ? { kind: "assistant" }
          : { kind: "clarification", message: DELEGATE_UNAVAILABLE_CLARIFICATION };
      }
      if (
        inbox.event.conversationKind !== "group" &&
        inbox.event.conversationKind !== "direct"
      ) {
        throw new Error("coding task source conversation is unsupported");
      }
      const acknowledgement = renderCodingTaskAcknowledgement(
        decision.brief,
        inbox.event.conversationKind,
        delegate,
      );
      const task = this.codingTasks.admitDelegated({
        installation,
        inbox,
        agent,
        delegate,
        brief: decision.brief,
        acknowledgement,
        admittedAt: now,
      });
      const schedule = this.registry.getCodingTaskSchedule(task.taskId);
      if (schedule === null) {
        throw new Error("delegated coding task has no schedule");
      }
      return {
        kind: "coding",
        task,
        schedule,
        ownership: "background_queued",
        message: acknowledgement,
      };
    }
```

- [ ] **Step 8: Pass the delegate at the existing-task acknowledgement site**

At `:236-239`, the re-delivered acknowledgement for a task that already exists:

```ts
          : renderCodingTaskAcknowledgement(
              existing.taskBrief,
              existing.conversationKind,
              existing.delegate,
            ),
```

`existing.delegate` is `CodingTaskDelegate | null`, which the optional third parameter accepts. A local task passes `null` and renders exactly as before.

- [ ] **Step 9: Add the delegate parameter to the acknowledgement renderer**

In `src/dispatch/task-admission-service.ts`, replace `renderCodingTaskAcknowledgement` at `:48-53` and add the import:

```ts
import type { CodingTaskDelegate } from "../coding/task-model.ts";
import { delegateAttributionName } from "../presentation/delegate-attribution.ts";
```

```ts
export function renderCodingTaskAcknowledgement(
  brief: CodingTaskBrief,
  _conversationKind: "group" | "direct",
  delegate?: CodingTaskDelegate | null,
): string {
  const spoken = spokenCodingTaskBrief(brief);
  // "我去处理" is false once the work runs on a remote delegate, so the
  // delegated wording names who was asked. The closing sentence is unchanged:
  // the facade still owns the channel the reply arrives on.
  const opening = delegate === undefined || delegate === null
    ? "好，我去处理："
    : `好，我交给${delegateAttributionName(delegate)}处理：`;
  return `${opening}${spoken}\n\n完成后我会回复你最初的这条消息。`;
}
```

The three derivative renderers at `:61-89` are deliberately untouched (D7).

- [ ] **Step 10: Run the tests to verify they pass**

Run: `bun test ./tests/intake-remote-delegate.test.ts`
Expected: PASS, 12 tests.

- [ ] **Step 11: Run the acknowledgement and dispatch regressions**

Run: `bun test ./tests/task-admission.test.ts ./tests/dispatcher.test.ts ./tests/demo-group-regressions.test.ts`
Expected: PASS. `tests/task-admission.test.ts:25` pins the exact local acknowledgement string and `tests/demo-group-regressions.test.ts:66` pins it again; both call the renderer without a delegate, so the optional parameter must leave them byte-identical.

- [ ] **Step 12: Typecheck and commit**

Run: `bun run typecheck`
Expected: no errors.

```bash
git status
git add src/dispatch/intake-router.ts src/dispatch/task-admission-service.ts tests/helpers/dispatch-fixture.ts tests/intake-remote-delegate.test.ts
git commit -m "feat(dispatch): route a remote_delegate decision to delegated admission

The branch sits after the coding-capability throw and before the local
workspace refusal, so a delegation is never refused for lacking a repository.
Every way the delegate can be missing degrades instead of failing."
```

---

## Task 5: Attribution in the completions and the card

**Files:**
- Modify: `src/coding/notification-service.ts:45-54`, `:1269-1277`, `:1321-1367`, `:1369-1442`
- Modify: `src/coding/task-execution-coordinator.ts:923-931`, `:971-980`
- Test: `tests/coding-task-delegated.test.ts`

- [ ] **Step 1: Write the failing tests**

`tests/coding-task-delegated.test.ts` already drives a delegated task end to end through `CodingTaskScheduler` (`:264-357`), and the scheduler owns a `CodingTaskExecutionCoordinator` (`src/coding/task-scheduler.ts:68`, `:95`) that calls `materializeCodingTaskCompletionEffects` at `:171`. So that drive reaches **both** completion families, which is exactly what D6 requires proving. Testing through it needs no synthetic renderer input.

First extract the harness so the new tests reuse it. Replace the body of the existing test at `:264-357` with a call to a new helper, and add the helper above it. The helper is the existing `:275-343` code moved verbatim, parameterized on the task record:

```ts
async function runDelegatedTurn(input: {
  value: ReturnType<typeof fixture>;
  taskId: string;
}): Promise<void> {
  let released: (() => void) | null = null;
  const turnGate = new Promise<void>((resolve) => {
    released = resolve;
  });
  const client: QcaSessionClientPort = {
    async createSession() {
      return {
        id: "sess_00oavddqqlxq8xzqrxqx",
        status: "running",
        environmentId: input.value.delegate.qcaEnvironmentId,
        agent: {
          id: input.value.delegate.qcaAgentId,
          version: input.value.delegate.qcaAgentVersion,
        },
      };
    },
    async sendUserMessage() {
      released?.();
    },
    async listEvents() {
      return [];
    },
    async cancelSession() {},
    async *streamTurnEvents(): AsyncGenerator<
      QcaSessionEvent,
      QcaTurnEndEventType | undefined
    > {
      await turnGate;
      yield {
        id: "evt_0001",
        type: "agent.message",
        processedAt: "2026-09-04T10:00:00.000Z",
        payload: { content: [{ type: "text", text: "远端答案：链路贯通。" }] },
      };
      yield {
        id: "evt_0002",
        type: "session.status_idle",
        processedAt: "2026-09-04T10:00:01.000Z",
      };
      return "session.status_idle";
    },
  };
  const router = new CodingTaskExecutorRouter({
    runtime: {
      identity: "runtime",
      executor: {
        execute: async () => {
          throw new Error("runtime executor must not run a qca task");
        },
      },
    },
    qca: {
      identity: "qca",
      executor: new QcaTaskExecutor({
        workspaces: input.value.workspaces,
        client,
        pollMs: 5,
      }),
    },
  });
  const scheduler = new CodingTaskScheduler({
    registry: input.value.registry,
    workspaces: input.value.workspaces,
    executor: router,
    workerId: "test-worker",
    leaseMs: 10_000,
    pollMs: 5,
  });
  const store = input.value.workspaces.open(input.value.installation);
  await scheduler.tick();
  await waitUntil(() => {
    const current = store.getCodingTask(input.taskId);
    return current !== null &&
      ["completed", "failed", "cancelled"].includes(current.status);
  });
  await scheduler.stop();
}
```

Then reduce the existing test to:

```ts
test("runs a delegated task end to end through the scheduler", async () => {
  const value = fixture("qca-group-c");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const record = service.admitDelegated({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.facade,
    delegate: value.delegate,
    admittedAt: Date.now(),
  });

  await runDelegatedTurn({ value, taskId: record.taskId });

  const store = value.workspaces.open(value.installation);
  const finished = store.getCodingTask(record.taskId)!;
  expect(finished.status).toBe("completed");
  expect(finished.resultText).toBe("远端答案：链路贯通。");
  expect(finished.delegate!.qcaSessionId).toBe("sess_00oavddqqlxq8xzqrxqx");
});
```

Run `bun test ./tests/coding-task-delegated.test.ts` and confirm it still passes — the extraction is a pure refactor and its three existing assertions are the pin.

Now append the new tests. Both admit **with an acknowledgement**, because `admitDelegated` derives `messageProtocolVersion` from it (`src/coding/task-service.ts:581-582`) and protocol v2 is what makes the coordinator materialize the legacy completion effect *alongside* the durable delivery. Without it only one family fires and D6's race is never exercised.

```ts
test("signs both completion families with the delegate", async () => {
  const value = fixture("qca-group-attribution");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const record = service.admitDelegated({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.facade,
    delegate: value.delegate,
    acknowledgement: "好，我交给远端专家处理：核对许可证。",
    admittedAt: Date.now(),
  });
  expect(record.messageProtocolVersion).toBe(2);

  await runDelegatedTurn({ value, taskId: record.taskId });

  const store = value.workspaces.open(value.installation);

  // Legacy family: materializeCodingTaskCompletionEffects.
  const effects = store.listCodingTaskMessageEffects(record.taskId);
  const legacyGroup = effects.find((effect) => effect.kind === "completion_group");
  expect(legacyGroup?.content).toContain("由 远端专家 执行并回复。");
  // Appending a signature must not move the first line, which
  // tests/coding-task.test.ts:859 pins for the local case.
  expect(legacyGroup?.content.split("\n")[0]).toBe(
    "User qca-group-attribution 发起的编程任务已完成。",
  );

  // Durable family: persistDurableAttemptOutcome. Whichever of the two lands
  // first wins, so the signature has to be identical in both.
  const attemptId = store.getLogicalCodingTask(record.taskId)!.latestAttemptId;
  const deliveries = store.listCodingTaskDeliveries(attemptId);
  expect(
    deliveries.find((item) => item.kind === "completion_group")?.content,
  ).toContain("由 远端专家 执行并回复。");
  expect(
    deliveries.find((item) => item.kind === "completion_direct")?.content,
  ).toContain("由 远端专家 执行并回复。");
});

test("appends the delegate to the card footer", async () => {
  const value = fixture("qca-group-card");
  const service = new CodingTaskService(value.registry, value.workspaces);
  const record = service.admitDelegated({
    installation: value.installation,
    inbox: value.inbox,
    agent: value.facade,
    delegate: value.delegate,
    acknowledgement: "好，我交给远端专家处理：核对许可证。",
    admittedAt: Date.now(),
  });

  await runDelegatedTurn({ value, taskId: record.taskId });

  const store = value.workspaces.open(value.installation);
  const finished = store.getCodingTask(record.taskId)!;
  expect(finished.status).toBe("completed");
  const generationMeta = codingTaskGenerationMeta(finished, "远端答案：链路贯通。");
  expect(generationMeta).toContain("由 远端专家 执行");
});
```

`codingTaskGenerationMeta` is module-private in `src/coding/notification-service.ts`. Export it as part of Step 6 so this test can call it; it is a pure function of the record and the content, so exporting it adds no coupling. Add it to the file's import from `../src/coding/notification-service.ts` (that import does not exist yet — add `import { codingTaskGenerationMeta } from "../src/coding/notification-service.ts";`).

There is deliberately **no** "byte-identical without a delegate" test here. That property is already pinned by the existing local-task assertions — `tests/coding-task.test.ts:630` and `:859` on the runtime family, and `tests/coding-task.test.ts:2341` plus `tests/app-feedback.test.ts:142` and `:289` on the durable family, all of which build tasks with `delegate: null` and assert exact content. Step 7 runs them.

- [ ] **Step 2: Run to verify they fail**

Run: `bun test ./tests/coding-task-delegated.test.ts`
Expected: FAIL — the two new tests fail while the five existing tests in the file keep passing, which is the refactor pin. `signs both completion families with the delegate` and the card-footer test fail because no signature is appended; the `delegate` key added in Step 4 is not yet in `buildCodingAttemptCompletionDeliveries`' input type, so `bun run typecheck` reports the excess property too. If the extraction of `runDelegatedTurn` broke `runs a delegated task end to end through the scheduler` instead, fix the extraction before continuing — that test is the baseline.

- [ ] **Step 3: Add the signature to the runtime family**

In `src/coding/notification-service.ts`, add the import beside `formatGenerationMetadata` at `:41`:

```ts
import { delegateSignature } from "../presentation/delegate-attribution.ts";
import type { CodingTaskDelegate } from "./task-model.ts";
```

`CodingTaskRecord` is already imported from `./task-model.ts` at `:22-27`; add `CodingTaskDelegate` to that import instead of creating a second one.

Rename `groupCompletionContent` (`:1321`) to `groupCompletionBody` and `directCompletionContent` (`:1342`) to `directCompletionBody`, leaving their bodies untouched, then add the two wrappers in their place:

```ts
function groupCompletionContent(task: CodingTaskRecord): string {
  return `${groupCompletionBody(task)}${delegateSignature(task.delegate)}`;
}

function directCompletionContent(task: CodingTaskRecord): string {
  return `${directCompletionBody(task)}${delegateSignature(task.delegate)}`;
}
```

- [ ] **Step 4: Add the signature to the durable family**

Add `delegate` to the input type of `buildCodingAttemptCompletionDeliveries` at `:45-54`, after `pathPolicy`:

```ts
  delegate?: CodingTaskDelegate | null;
```

Add it to both durable renderer signatures and append the signature. `durableGroupCompletionContent` (`:1369-1387`):

```ts
function durableGroupCompletionContent(input: {
  task: LogicalCodingTask;
  result: CodingTaskResult | null;
  terminalStatus: "completed" | "failed" | "cancelled";
  fallbackSummary?: string;
  delegate?: CodingTaskDelegate | null;
}): string {
  const name = input.task.actorDisplayName
    .replace(/[\u0000-\u001f\u007f@]/g, " ")
    .replace(/\s+/g, " ")
    .trim() || "任务发起人";
  const status = input.terminalStatus === "completed"
    ? input.result?.quality === "with_gaps" ? "已完成，但有已知缺口" : "已完成"
    : input.terminalStatus === "cancelled"
    ? "已取消"
    : "未顺利完成";
  const summary = input.result?.summary.trim() || input.fallbackSummary?.trim() ||
    "请查看单聊中的详细结果。";
  return `${name} 发起的编程任务${status}。\n\n${summary.slice(0, 500)}${
    delegateSignature(input.delegate ?? null)
  }`;
}
```

`durableDirectCompletionContent` (`:1389-1442`): add `delegate?: CodingTaskDelegate | null;` to the input type, rename the existing function to `durableDirectCompletionBody`, and wrap:

```ts
function durableDirectCompletionContent(input: {
  permission: CodingPermissionSnapshot;
  result: CodingTaskResult | null;
  terminalStatus: "completed" | "failed" | "cancelled";
  fallbackSummary?: string;
  delegate?: CodingTaskDelegate | null;
}): string {
  return `${durableDirectCompletionBody(input)}${
    delegateSignature(input.delegate ?? null)
  }`;
}
```

Then thread `input.delegate` through the two call sites inside `buildCodingAttemptCompletionDeliveries` at `:60-62`:

```ts
    const raw = kind === "completion_group"
      ? durableGroupCompletionContent(input)
      : durableDirectCompletionContent(input);
```

This already passes the whole `input`, so no change is needed at the call — only the two renderer signatures above. Verify by reading `:59-63` before editing.

- [ ] **Step 5: Feed the delegate from the coordinator**

In `src/coding/task-execution-coordinator.ts`, add `delegate: input.legacyTask.delegate,` to both `buildCodingAttemptCompletionDeliveries` calls — at `:923-931` after `pathPolicy: policy,` (`:930`) and at `:971-980` after `pathPolicy: policy,` (`:979`). Both are inside `persistDurableAttemptOutcome` (`:851-988`).

That is the right function, and it is worth knowing why before touching the neighbouring `persistEventSourcedAttemptOutcome` (`:777-849`) instead. The coordinator picks between them on `eventSourced` (`:405`, computed at `:77-80` and `:582-585`), which is true only when a `CodingTaskAdmitted` event exists on the `coding_task` aggregate. Exactly two places ever append that event — `src/coding/coding-command-service.ts:164` and `src/coding/coding-event-import.ts:591` — and neither is on the `admitDelegated` path, so a delegated task is never event-sourced and always reaches `persistDurableAttemptOutcome`.

`src/coding/coding-event-import.ts:596` is the third call site and stays as-is: it reconstructs deliveries for a protocol-v1 import, where `delegate` is always absent.

- [ ] **Step 6: Add the delegate to the card metadata**

Replace `codingTaskGenerationMeta` at `src/coding/notification-service.ts:1269-1277`. It is module-private today; add `export`, which Step 1's card-footer test needs:

```ts
export function codingTaskGenerationMeta(
  task: CodingTaskRecord,
  content: string,
): string {
  if (task.status !== "completed" || task.completedAt === null) return "";
  const generation = formatGenerationMetadata({
    modelId: task.agentSnapshot.modelId,
    startedAt: task.startedAt ?? task.admittedAt,
    completedAt: task.completedAt,
    content,
  });
  // The footer already answers "where did this content come from", which is the
  // question attribution answers.
  return task.delegate === null
    ? generation
    : `${generation} · 由 ${delegateAttributionName(task.delegate)} 执行`;
}
```

Add `delegateAttributionName` to the `delegate-attribution.ts` import from Step 3.

- [ ] **Step 7: Run to verify they pass**

Run: `bun test ./tests/coding-task-delegated.test.ts ./tests/coding-task.test.ts ./tests/app-feedback.test.ts ./tests/coding-delivery-command-service.test.ts ./tests/generation-metadata.test.ts`
Expected: PASS. `tests/app-feedback.test.ts:142` and `:289` call `buildCodingAttemptCompletionDeliveries` without a `delegate` key, which the optional field permits. `tests/generation-metadata.test.ts` tests `formatGenerationMetadata` directly and is untouched. `tests/coding-task.test.ts` builds every task with `delegate: null`, so it pins that a local completion is still byte-identical.

- [ ] **Step 8: Typecheck and commit**

Run: `bun run typecheck`
Expected: no errors.

```bash
git status
git add src/coding/notification-service.ts src/coding/task-execution-coordinator.ts tests/coding-task-delegated.test.ts
git commit -m "feat(coding): sign a delegated completion with the delegate in both delivery families

A delegated task materializes both a legacy effect and a durable delivery and
whichever lands first wins, so the signature has to be identical in both or
whether the group sees attribution depends on a race."
```

---

## Task 6: The retained result carries the delegate identity

**Files:**
- Modify: `src/coding/task-context.ts:1-49`
- Modify: `src/coding/task-execution-coordinator.ts:934-942`
- Test: `tests/coding-task-delegated.test.ts`

- [ ] **Step 1: Write the failing test**

Append a new `describe` block to `tests/coding-task-delegated.test.ts`. That file already imports `AgentDefinition` and `ConversationInstallation` from `../src/domain.ts` and has a `fixture(conversationId)` helper that creates both a facade and a `kind: "qca"` delegate.

```ts
describe("codingTaskResultActor", () => {
  test("attributes a delegated result to the delegate, not the facade", () => {
    const facadeId = "facade-agent";
    const task = {
      agentId: facadeId,
      agentSnapshot: { displayName: "门面" },
      delegate: {
        agentId: "delegate-agent",
        displayName: "远端专家",
        agentRevision: 1,
        qcaAgentId: "agent_00o8tennlspa8gg24bn9",
        qcaAgentVersion: 7,
        qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
        qcaSessionId: "sess_00o8tfake",
      },
    } as unknown as CodingTaskRecord;
    expect(codingTaskResultActor(task)).toEqual({
      actorId: "delegate-agent",
      actorDisplayName: "远端专家",
    });
  });

  test("attributes a local result to the Agent that owns the conversation", () => {
    const task = {
      agentId: "facade-agent",
      agentSnapshot: { displayName: "门面" },
      delegate: null,
    } as unknown as CodingTaskRecord;
    expect(codingTaskResultActor(task)).toEqual({
      actorId: "facade-agent",
      actorDisplayName: "门面",
    });
  });
});
```

Two import changes are needed, because the file does not currently have either. Widen the existing `bun:test` import at `:3` — `describe` is not there yet:

```ts
import { afterEach, describe, expect, test } from "bun:test";
```

And widen the existing `../src/coding/task-model.ts` import at `:10` rather than adding a second import from the same module:

```ts
import type { CodingTaskDelegate, CodingTaskRecord } from "../src/coding/task-model.ts";
```

plus a new import for the helper under test:

```ts
import { codingTaskResultActor } from "../src/coding/task-context.ts";
```

- [ ] **Step 2: Run to verify it fails**

Run: `bun test ./tests/coding-task-delegated.test.ts`
Expected: FAIL — `codingTaskResultActor` is not exported from `../src/coding/task-context.ts`.

- [ ] **Step 3: Add the helper**

In `src/coding/task-context.ts`, insert after the import block (before `retainCodingTaskResultContext` at `:9`):

```ts
/**
 * The identity a completed task's result is retained under. A delegated answer
 * came from the delegate, so the conversation history attributes it there; the
 * facade keeps the acknowledgement and the terminal context, which is what
 * makes the retained chain read facade, delegate, facade.
 */
export function codingTaskResultActor(task: CodingTaskRecord): {
  actorId: string;
  actorDisplayName: string;
} {
  return task.delegate === null
    ? {
        actorId: task.agentId,
        actorDisplayName: task.agentSnapshot.displayName,
      }
    : {
        actorId: task.delegate.agentId,
        actorDisplayName: task.delegate.displayName,
      };
}
```

`CodingTaskRecord` is already imported at `:7`.

Both branches read the delegate or the Agent, never `task.executorKind` or `task.executorIdentity`. Spec §8 rules those out for attribution on purpose: they are technical identifiers — the literal `"runtime"`, or an Aerie data-directory identity hash — and neither is fit to show a user. `executorIdentity` happens to be `"qca"` here, which would render as a protocol name instead of a person.

- [ ] **Step 4: Use it at the retention site**

In `src/coding/task-execution-coordinator.ts`, replace the `actorId` and `actorDisplayName` arguments at `:939-940`:

```ts
    retainCodingTaskResultContext({
      store: input.store,
      task: { ...input.logicalTask, status: "closed", closedAt: input.outcome.completedAt },
      attempt: completed,
      result,
      ...codingTaskResultActor(input.legacyTask),
      recordedAt: input.outcome.completedAt,
    });
```

Add `codingTaskResultActor` to the existing `./task-context.ts` import block at `src/coding/task-execution-coordinator.ts:14-17`.

Do **not** change `retainCodingTaskContext` (`src/coding/task-context.ts:51-100`). Its `phase === "terminal"` retention fires from two places — `settleTerminalExecution` at coordinator `:710` and the other drive at `:453` — and both run *after* the durable outcome is persisted. Keeping them on the facade identity is what closes the chain: `accepted` (facade, `src/coding/task-service.ts:637`) → result (delegate) → `terminal` (facade).

- [ ] **Step 5: Run to verify it passes**

Run: `bun test ./tests/coding-task-delegated.test.ts`
Expected: PASS, 9 tests — the 5 the file started with, the 2 Task 5 added, and these 2.

- [ ] **Step 6: Run the retention and coordinator regressions**

Run: `bun test ./tests/message-retention.test.ts ./tests/coding-task.test.ts ./tests/coding-protocol-recovery.test.ts ./tests/coding-event-projection.test.ts`
Expected: PASS. Every existing task has `delegate: null`, so `codingTaskResultActor` returns exactly the two values that were hardcoded before.

- [ ] **Step 7: Commit**

```bash
git status
git add src/coding/task-context.ts src/coding/task-execution-coordinator.ts tests/coding-task-delegated.test.ts
git commit -m "feat(coding): retain a delegated result under the delegate identity

The acknowledgement stays under the facade and the terminal context stays
under the facade, so the conversation history reads facade, delegate, facade
without any new query."
```

---

## Task 7: App and dispatcher wiring

**Files:**
- Modify: `src/dispatch/dispatcher.ts:237-256` and the `DispatcherDependencies` interface
- Modify: `src/app.ts:276-303`, `:533-559`
- Test: `tests/app-qca-composition.test.ts`

- [ ] **Step 1: Write the failing composition test**

Append to `tests/app-qca-composition.test.ts`, which already tests `qcaExecutorBinding`:

```ts
test("qcaDelegateProbe is undefined when the endpoint or token is missing", () => {
  expect(qcaDelegateProbe({ endpoint: "", token: "pat" })).toBeUndefined();
  expect(qcaDelegateProbe({ endpoint: "https://qca.example", token: "" })).toBeUndefined();
  expect(qcaDelegateProbe({ endpoint: "https://qca.example", token: "   " })).toBeUndefined();
});

test("qcaDelegateProbe is configured under exactly the same conditions as qcaExecutorBinding", () => {
  const manager = workspaces();
  const cases = [
    { endpoint: "", token: PAT },
    { endpoint: ENDPOINT, token: "" },
    { endpoint: ENDPOINT, token: "   " },
    { endpoint: ENDPOINT, token: PAT },
  ];
  for (const options of cases) {
    const probe = qcaDelegateProbe(options);
    const bound = qcaExecutorBinding({ ...options, workspaces: manager });
    // A deployment that can run a remote turn must also be able to pin its
    // version. If the two guards diverge, the roster offers a delegation that
    // admission cannot honour — and a whitespace-only token is exactly the
    // case that diverges if one guard trims and the other does not.
    expect(probe === undefined).toBe(bound.qca === undefined);
  }
});
```

Add `qcaDelegateProbe` to the file's `../src/app.ts` import at `:6`. `workspaces()`, `ENDPOINT`, and `PAT` are already defined at `:21`, `:10`, and `:11`.

No live HTTP assertion belongs here: `QcaClient` needs a reachable endpoint, and faking one would only test the fake. Task 8's gate is where a real `listAgents` + `listEnvironments` round trip is observed. What this test does pin is the guard parity — and it kills the mutation that loosens `options.token.trim() === ""` to `options.token === ""`, because the third case then reports the probe as configured while `qcaExecutorBinding` still reports unbound.

- [ ] **Step 2: Run to verify it fails**

Run: `bun test ./tests/app-qca-composition.test.ts`
Expected: FAIL — `qcaDelegateProbe` is not exported from `../src/app.ts`.

- [ ] **Step 3: Add the probe factory**

In `src/app.ts`, insert after `qcaExecutorBinding` (which ends at `:303`):

```ts
// Kept separate from qcaExecutorBinding rather than folded into its return
// value: that object is spread directly into the CodingTaskExecutorRouter
// constructor at line 526, and an extra key there is an excess property.
export function qcaDelegateProbe(options: {
  endpoint: string;
  token: string;
}): QcaDelegateProbe | undefined {
  if (options.endpoint === "" || options.token.trim() === "") return undefined;
  return new QcaClient({
    port: new FetchQcaHttpPort({
      endpoint: options.endpoint,
      token: options.token,
    }),
  });
}
```

Add the type import beside the existing `./qca/` imports at `:31-33`:

```ts
import type { QcaDelegateProbe } from "./qca/delegate-roster.ts";
```

`QcaClient` and `FetchQcaHttpPort` are already imported at `:31-32`.

- [ ] **Step 4: Thread it into the Dispatcher**

In `src/app.ts`, insert before `dispatcher = new Dispatcher({` at `:533`:

```ts
      const delegateProbe = qcaDelegateProbe({
        endpoint: paths.qcaEndpoint,
        token: readInjectedQcaPat() ?? "",
      });
```

Then add to the `new Dispatcher({...})` argument list, after `codingExecutorIdentity: executorIdentity,` at `:545`:

```ts
        ...(delegateProbe === undefined ? {} : { qcaDelegateProbe: delegateProbe }),
```

- [ ] **Step 5: Forward it through the Dispatcher**

In `src/dispatch/dispatcher.ts`, add the field to `DispatcherDependencies` (declared at `:120`), after `codingBriefSettlementMarginMs?: number;` at `:133`:

```ts
  qcaDelegateProbe?: QcaDelegateProbe;
```

with the import:

```ts
import type { QcaDelegateProbe } from "../qca/delegate-roster.ts";
```

Then add the sixth argument to the `new IntakeRouter(...)` call at `:239-256`, after the brief-budget object literal that ends at `:255`:

```ts
            dependencies.qcaDelegateProbe,
          );
```

- [ ] **Step 6: Run to verify it passes**

Run: `bun test ./tests/app-qca-composition.test.ts ./tests/dispatcher.test.ts ./tests/intake-remote-delegate.test.ts`
Expected: PASS. `tests/dispatcher.test.ts` constructs a `Dispatcher` without `qcaDelegateProbe`, which the optional field permits, and its facade Agents are all `kind: "local"` so the roster is empty and no branch changes.

- [ ] **Step 7: Prove the wiring is not dead**

Task 4's harness builds its `Dispatcher` from `{ ...fixture.dependencies }`, and the fixture puts `qcaDelegateProbe` there, so the `dependencies.qcaDelegateProbe` → `IntakeRouter` edge is live in those tests. Confirm it by mutation.

Temporarily change `src/dispatch/dispatcher.ts` to pass `undefined` instead of `dependencies.qcaDelegateProbe`, then run:

```bash
bun test ./tests/intake-remote-delegate.test.ts
```

Expected: FAIL — the router sees no probe, so all four positive tests degrade to the assistant route instead of admitting a delegated task: `offers the roster to the intake model and admits a delegated task`, `records the delegate freeze and forces requiresWrite false`, `does not refuse a delegated task for having no coding workspace`, and `keeps the delegate's name when an existing delegated task is re-acknowledged`. The eight degrade tests still pass, which is correct: they assert the no-probe behaviour and the mutation reproduces it exactly. Restore `dispatcher.ts` and confirm the restore is clean:

```bash
git diff src/dispatch/dispatcher.ts
bun test ./tests/intake-remote-delegate.test.ts ./tests/app-qca-composition.test.ts
```

Expected: an empty diff and all tests passing.

One edge stays uncovered, though not for the reason first written here. Step 4's insertion of `qcaDelegateProbe: delegateProbe` is at `src/app.ts:573`, inside `AppHost.start` (`:411`) — not inside `serve()`, and `AppHost.start` *is* called under `bun test`, at `tests/cli.test.ts:1378`, `:1387`, `:1409`, `:1424` and `:1435`. So the wiring line executes on every one of those tests. What it never does is get asserted: `AppHost.#dispatcher` is private and `Dispatcher` does not expose its dependencies (`dependencies.qcaDelegateProbe` is consumed at `dispatcher.ts:258` and passed onward), so a direct assertion would need test-only accessors reaching through two levels of private state, and a behavioural one would need a full channel integration harness. What *is* tested is the factory it feeds — Steps 1 and 2 pin that `qcaDelegateProbe` returns `undefined` exactly when `qcaExecutorBinding` does. Record this as an executed-but-unasserted gap in the commit message rather than adding a test that pretends to cover the injection.

- [ ] **Step 8: Typecheck and commit**

Run: `bun run typecheck`
Expected: no errors.

```bash
git status
git add src/app.ts src/dispatch/dispatcher.ts tests/app-qca-composition.test.ts
git commit -m "feat(app): wire the qca delegate probe into intake routing

Unconfigured endpoint or token yields no probe, so a deployment without
credentials never offers delegation it could not pin a version for."
```

---

## Task 8: The live delegation gate

**Files:**
- Create: `scripts/live-qca-delegate-gate.ts`
- Modify: `package.json:20-22`

This gate is observational, exactly like `scripts/live-coding-protocol-gate.ts`: it reads a data dir where a real delegation already happened and asserts what spec §12 requires. It does not drive the delegation — `scripts/qca-task-run.ts` does that. It is **not** part of `bun run verify` because it consumes real platform quota.

- [ ] **Step 1: Add the script entry**

In `package.json`, add after `"gate:coding:live"` at `:20`:

```json
    "gate:qca:live": "bun scripts/live-qca-delegate-gate.ts",
```

- [ ] **Step 2: Create the gate**

Create `scripts/live-qca-delegate-gate.ts`:

```ts
#!/usr/bin/env bun
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import type { CodingTaskDelegatedV1 } from "../src/coding/coding-events.ts";
import { delegateAttributionName } from "../src/presentation/delegate-attribution.ts";

interface QcaDelegateLiveReceipt {
  schemaVersion: "voxloom.qca-delegate-live.v1";
  installationId: string;
  taskId: string;
  attemptId: string;
  facadeAgentId: string;
  delegate: {
    agentId: string;
    displayName: string;
    qcaAgentId: string;
    qcaAgentVersion: number;
    qcaEnvironmentId: string;
    qcaSessionId: string;
  };
  conversationVisibleMessages: number;
  acknowledgement: { namedDelegate: boolean; retainedUnderFacade: boolean };
  completion: { signedByDelegate: boolean; retainedUnderDelegate: boolean };
  actorChain: string[];
  delegatedEvent: { present: boolean; sessionMatchesRecord: boolean };
  status: "passed" | "failed";
}

function option(name: string): string | null {
  const index = Bun.argv.indexOf(name);
  return index < 0 ? null : Bun.argv[index + 1]?.trim() || null;
}

const dataDir = option("--data-dir");
const installationId = option("--installation");
const requestedTaskId = option("--task");
if (dataDir === null || installationId === null) {
  throw new Error("--data-dir and --installation are required");
}

const paths = resolvePaths(dataDir);
const registry = Registry.open(paths.registryDb);
const workspaces = new WorkspaceManager(paths.workspacesDir);
try {
  const installation = registry.getInstallation(installationId);
  if (installation === null) throw new Error("installation is unavailable");
  const store = workspaces.open(installation);
  const delegated = store.listLogicalCodingTasks()
    .map((task) => store.getCodingTask(task.taskId))
    .filter((task): task is NonNullable<typeof task> => task !== null && task.delegate !== null);
  const task = requestedTaskId === null
    ? delegated.at(-1) ?? null
    : store.getCodingTask(requestedTaskId);
  if (task === null) throw new Error("no delegated coding task is available");
  if (task.delegate === null) throw new Error("the selected task has no delegate");
  // The renderers sign with the sanitized name, not the registry name, so the
  // gate has to compare against the same string or a delegate named "@ops"
  // reports a false failure.
  const attribution = delegateAttributionName(task.delegate);
  const attempt = store.getLogicalCodingTask(task.taskId)?.latestAttemptId ?? "";
  const deliveries = store.listCodingTaskDeliveries(attempt).filter(
    (delivery) => delivery.state === "delivered",
  );
  const effects = store.listCodingTaskMessageEffects(task.taskId).filter(
    (effect) => effect.kind !== "acceptance" && effect.state === "delivered",
  );
  const acceptance = store.getCodingTaskMessageEffect(task.taskId, "acceptance");
  const completionText = [
    ...deliveries.map((delivery) => delivery.content),
    ...effects.map((effect) => effect.content),
  ].join("\n");
  const signature = `由 ${attribution} 执行并回复。`;
  const messages = store.listConversationMessages();
  const facadeChain = messages
    .filter((message) => message.direction === "assistant")
    .map((message) => message.actorId);
  const delegatedEvent = store.domainEvents()
    .readAggregate("coding_task", task.taskId)
    .find((event) => event.eventType === "CodingTaskDelegated");
  const eventPayload = delegatedEvent?.payload as
    | Partial<CodingTaskDelegatedV1>
    | undefined;
  const conversationVisible = (acceptance === null ? 0 : 1) +
    (completionText.trim() === "" ? 0 : 1);
  const receipt: QcaDelegateLiveReceipt = {
    schemaVersion: "voxloom.qca-delegate-live.v1",
    installationId,
    taskId: task.taskId,
    attemptId: attempt,
    facadeAgentId: task.agentId,
    delegate: {
      agentId: task.delegate.agentId,
      displayName: task.delegate.displayName,
      qcaAgentId: task.delegate.qcaAgentId,
      qcaAgentVersion: task.delegate.qcaAgentVersion,
      qcaEnvironmentId: task.delegate.qcaEnvironmentId,
      qcaSessionId: task.delegate.qcaSessionId,
    },
    conversationVisibleMessages: conversationVisible,
    acknowledgement: {
      namedDelegate: (acceptance?.content ?? "").includes(attribution),
      retainedUnderFacade: facadeChain.includes(task.agentId),
    },
    completion: {
      signedByDelegate: completionText.includes(signature),
      retainedUnderDelegate: facadeChain.includes(task.delegate.agentId),
    },
    actorChain: facadeChain,
    delegatedEvent: {
      present: delegatedEvent !== undefined,
      sessionMatchesRecord:
        eventPayload?.qcaSessionId === task.delegate.qcaSessionId,
    },
    status: "failed",
  };
  const automated =
    receipt.conversationVisibleMessages === 2 &&
    receipt.acknowledgement.namedDelegate &&
    receipt.acknowledgement.retainedUnderFacade &&
    receipt.completion.signedByDelegate &&
    receipt.completion.retainedUnderDelegate &&
    receipt.delegatedEvent.present &&
    receipt.delegatedEvent.sessionMatchesRecord &&
    receipt.delegate.qcaSessionId.startsWith("sess_") &&
    receipt.delegate.qcaAgentVersion >= 1 &&
    receipt.actorChain.indexOf(task.agentId) <
      receipt.actorChain.indexOf(task.delegate.agentId);
  receipt.status = automated ? "passed" : "failed";
  mkdirSync(paths.receiptsDir, { recursive: true });
  const receiptPath = join(paths.receiptsDir, `qca-delegate-${Date.now()}.json`);
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), { mode: 0o600 });
  chmodSync(receiptPath, 0o600);
  process.stdout.write(`${JSON.stringify({ receiptPath, receipt })}\n`);
  if (receipt.status !== "passed") process.exitCode = 1;
} finally {
  workspaces.close();
  registry.close();
}
```

`receipts/live-*.json` is already gitignored (`.gitignore:11`), but this receipt is named `qca-delegate-*`. Either rename the pattern or the file — the plan chooses to widen `.gitignore` in Step 3 so the receipt name stays descriptive.

The `CodingTaskDelegated` payload is **flat**, not nested under a `delegate` key: `QcaTaskExecutor` appends a `CodingTaskDelegatedV1` with `qcaSessionId` at the top level (`src/qca/qca-task-executor.ts:249-276`, shape at `src/coding/coding-events.ts:161-171`), on the `coding_task` aggregate keyed by `taskId`. Reading `payload.delegate.qcaSessionId` would silently be `undefined` forever and `sessionMatchesRecord` would fail every run, so the gate imports the real type and `Partial<>`s it — a shape change then breaks typecheck instead of the receipt.

The `actorChain` ordering assertion is the facade → delegate → facade chain from spec §8: the facade's acknowledgement precedes the delegate's result. It asserts ordering, not the third element, because the terminal facade context is retained only when the task reaches a terminal state and the gate should not fail on an in-flight task it was pointed at.

- [ ] **Step 3: Widen the receipt ignore**

In `.gitignore`, replace line 11:

```
receipts/
```

This ignores every receipt rather than only `live-*`. `scripts/live-coding-protocol-gate.ts:150-154` writes `receipts/coding-protocol-<provider>-<ts>.json`, which did not match `live-*.json`, so such a receipt used to show up as untracked in `git status`. That was never a gate failure — `scripts/build.ts:41` already tolerates any untracked path under `receipts/` — so what the widening closes is only the chance of a broad `git add` sweeping a receipt into a commit. `scripts/live-dingtalk-gate.ts:1041` writes into `docs/verification/` instead and is unaffected. Nothing in the verify gates changes: `receipts/` is on `scripts/build.ts:41`'s dirty-tolerance list, which is why the receipt belongs there rather than in the source tree. Confirm with `git status` after a gate run that no receipt appears as untracked.

- [ ] **Step 4: Verify the script is typechecked and runs**

`tsconfig.json` includes `scripts/**/*.ts`, so:

Run: `bun run typecheck`
Expected: no errors. Every accessor the gate uses is confirmed against the source, so a typecheck error here means the call was mistyped while transcribing — correct the call, do not delete the observation:

- `resolvePaths` `src/config/paths.ts:19`, with `registryDb` `:6`, `workspacesDir` `:10`, `receiptsDir` `:12`
- `Registry.open` / `Registry.getInstallation(installationId): ConversationInstallation | null` `src/storage/registry.ts:3457` / `Registry.close` `:1842`
- `WorkspaceManager.open(identity)` `src/workspaces/workspace-manager.ts:20` / `.close` `:39`
- `store.listLogicalCodingTasks(): LogicalCodingTask[]` `src/workspaces/workspace-store.ts:2712`
- `store.getCodingTask(taskId): CodingTaskRecord | null` `:3471`
- `store.getLogicalCodingTask(taskId)` — returns the logical task with `latestAttemptId`
- `store.listCodingTaskDeliveries(attemptId): CodingTaskDelivery[]` `:3242`, whose `.state` is `CodingDeliveryState` (`src/coding/task-attempt-model.ts:176-181`, includes `"delivered"`) and whose `.content` is `:187`
- `store.listCodingTaskMessageEffects(taskId): CodingTaskMessageEffect[]` `:3802` and `store.getCodingTaskMessageEffect(taskId, kind)` `:3789-3792`, whose `.state` union includes `"delivered"` (`src/coding/task-model.ts:31`) and whose `kind` union includes `"acceptance"` (`:24`)
- `store.listConversationMessages(): ConversationMessageRecord[]` `:1800`, with `.direction: "inbound" | "assistant"` `:325` and `.actorId` `:327`
- `store.domainEvents()` `:1448` → `.readAggregate("coding_task", taskId): DomainEventEnvelope[]` `src/events/sqlite-event-store.ts:368-371`, with `.eventType: string` and `.payload: unknown` (`src/events/domain-event.ts:27`, `:36`), which is why the gate casts the payload
- `delegateAttributionName(delegate: CodingTaskDelegate): string` — `src/presentation/delegate-attribution.ts:9`, created by Task 3 Step 3. The gate has to derive both compared strings from it rather than from `task.delegate.displayName`, because that is what the renderers wrote.
- `resolvePaths(input?, environment = process.env)` `src/config/paths.ts:19-22`. The gate never reads `paths.qcaEndpoint`, and calling `resolvePaths` without a `VOXLOOM_QCA_ENDPOINT` in the environment is safe: `normalizeQcaEndpoint` returns `""` for an undefined or blank raw value (`:52-54`) rather than throwing.

Then confirm it fails loudly on an empty data dir rather than silently passing:

```bash
rm -rf /tmp/voxloom-gate-empty
bun scripts/live-qca-delegate-gate.ts --data-dir /tmp/voxloom-gate-empty --installation missing; echo "exit=$?"
rm -rf /tmp/voxloom-gate-empty
```

Expected: `exit=1` with `installation is unavailable`. `Registry.open` creates the missing parent directory and a fresh schema at the current version (`src/storage/registry.ts:1338-1351`), so `getInstallation("missing")` legitimately returns `null` rather than erroring on an absent database. The thrown error is uncaught at top level, which is what sets the exit code — the `finally` still closes the workspace manager and the registry first.

- [ ] **Step 5: Commit**

```bash
git status
git add scripts/live-qca-delegate-gate.ts package.json .gitignore
git commit -m "feat(gate): observe a real qca delegation end to end

Reads a data dir where delegation already happened and asserts the two
conversation-visible messages, the delegate signature, the facade-delegate
actor chain, and a real sess_ identifier on the CodingTaskDelegated event."
```

Running the gate against a real token and a real remote agent is a manual step, not part of this task, and is recorded in Task 9.

---

## Task 9: Spec amendment and full verification

**Files:**
- Modify: `docs/superpowers/specs/2026-09-03-voxloom-qca-remote-delegate-design.md:392-403`

- [ ] **Step 1: Amend §7 for D3 and D5**

Replace the sentence at `:392` — "`IntakeRoute` in `src/dispatch/intake-router.ts` gains a matching variant." — with:

```markdown
`IntakeRoute` in `src/dispatch/intake-router.ts` does **not** gain a variant.
A delegated route returns the existing `coding` variant, whose `task` is a
`CodingTaskRecord` and therefore already carries `delegate`. Three reasons:
`route.kind` is read at five dispatcher sites behind an inverted
`!== "assistant"` guard, so a new variant falls through to the
clarification/refusal streaming path unless all five are widened; `route.kind`
is persisted verbatim as `conversation_messages.message_type`, so a new variant
also invents a stored value; and the dispatcher needs no new plumbing to know a
route was delegated.
```

Then replace the phrase in §7's roster paragraph — "and the decision schema rejects `remote_delegate`" — with:

```markdown
and the router degrades a `remote_delegate` decision exactly as it degrades one
naming an unknown Agent. The rejection is not in the zod schema:
`parseUnifiedIntakeDecision` has no roster to consult, and a rejection inside
`DurableIntakeService.resolve` would classify as `invalid_contract` and record a
terminal `IntakeDecisionFailed` event, punishing a user for a deployment
configuration.
```

Add a sentence to §9 step 3 recording D4:

```markdown
The version pin comes from one `listAgents` + `listEnvironments` probe the
router runs only when the model actually delegates, so no probe latency lands on
the intake path of every inbound message. A probe that fails, or that does not
list the referenced agent or environment, degrades per section 7's first guard
rather than reaching admission at all.
```

- [ ] **Step 2: Run the four verify gates separately**

`bun run verify` short-circuits at the first failure. To report each stage's real result, run them individually and capture true exit codes (a pipe to `tail` reports `tail`'s status, not the command's):

```bash
bun test > /tmp/verify-test.log 2>&1; echo "test=$?"
bun run typecheck > /tmp/verify-typecheck.log 2>&1; echo "typecheck=$?"
bun run compile > /tmp/verify-compile.log 2>&1; echo "compile=$?"
bun run smoke:compiled > /tmp/verify-smoke.log 2>&1; echo "smoke=$?"
```

Expected: all four print `=0`.

If a stage fails, attribute it by layer before touching anything:

- `typecheck` errors whose paths start with `../flyclaw-runtime/` are the sibling repo, not this change. Errors on voxloom files that reference an `@aerie/agent-core` type are dependency drift — the fix lands in voxloom, with a RED test.
- `compile` failing with `ENOENT` or `installed Runtime package differs from source` means the `file:` dependency's per-file symlink farm is stale. Run `bun install`, then confirm `bun.lock` is unchanged.
- `smoke:compiled` failing with `compiled provenance is dirty` — check *both* trees with `git status --porcelain`. VoxLoom's own untracked tooling directories trip this too, and the fix is a `.gitignore` entry, never a wider `sourceDirty` whitelist.
- `smoke:compiled` failing inside the big assertion block at `scripts/smoke-compiled.ts:180-218` — read the whole block. The thrown message prints only `report`, and fields like `restartSeededDurableRunRecovery: "not_run"` are expected values, not the failure.

- [ ] **Step 3: Re-run verify on the final commit**

Provenance bakes the revision into the binary, so a green run on an earlier `HEAD` is not evidence for a later one. After the last commit:

```bash
bun run verify > /tmp/verify-final.log 2>&1; echo "verify=$?"
git rev-parse HEAD
```

Expected: `verify=0`, and the printed revision is the commit the claim refers to.

- [ ] **Step 4: Commit the spec amendment**

```bash
git status
git add docs/superpowers/specs/2026-09-03-voxloom-qca-remote-delegate-design.md
git commit -m "docs: record the two Plan 3 deviations from the intake route design

IntakeRoute reuses the coding variant, and an empty roster degrades in the
router rather than rejecting in the schema, because a schema rejection would
record an intake failure for a deployment configuration."
```

- [ ] **Step 5: Two-level review**

Dispatch an independent reviewer over the full range with instructions not to trust this plan's claims, and require mutation testing on the new guards. Per the standing rule, neither is skippable to save time.

```bash
git log --oneline origin/master..HEAD
```

The reviewer's scope: `BASE_SHA` = the commit before Task 1, `HEAD_SHA` = the Task 9 commit. Requirements are §7, §7.1, §8, §9, and §12 of the spec plus this plan's D1–D10.

Mutation targets. Every row names a test that already exists after Tasks 1–8; each mutation must produce a clean behavioural failure in that test, not a typecheck error.

| Mutation | Test that must catch it |
| --- | --- |
| Delete the `remote_delegate` branch in `effectiveIntakeHandling` | `tests/intake-model.test.ts` — "a remote_delegate decision is always background handling, whatever the facade's own mode says" |
| Change `remoteDelegates.length === 0` to `remoteDelegates === undefined` in `resolveIntake` | `tests/runtime-host.test.ts` — "an empty delegate roster is indistinguishable from no roster at all" |
| Drop the `delegateAgent.enabled` check in the router branch | `tests/intake-remote-delegate.test.ts` — "degrades when the referenced remote Agent has been disabled" |
| Drop the `delegateAgent.kind !== "qca"` check in the router branch | **Equivalent mutant — no test can catch it.** `domain.ts:137-143` makes a local Agent's `qcaAgentId` always `""`, so `delegate-roster.ts:54-55` returns `null` and the same degrade runs. See D10. |
| Drop `.catch(() => null)` on `pinRemoteDelegate` | `tests/intake-remote-delegate.test.ts` — "degrades when the probe throws instead of failing the request" |
| Delete the environment lookup in `pinRemoteDelegate` | `tests/intake-remote-delegate.test.ts` — "degrades when the platform does not list the referenced environment" |
| Move the router branch below the `codingWorkspace` refusal | `tests/intake-remote-delegate.test.ts` — "does not refuse a delegated task for having no coding workspace" |
| Pass `undefined` for the delegate at `intake-router.ts:236` | `tests/intake-remote-delegate.test.ts` — "keeps the delegate's name when an existing delegated task is re-acknowledged" |
| Return `""` from `delegateSignature` unconditionally | `tests/delegate-attribution.test.ts` — "signs a completion with the delegate name"; and `tests/coding-task-delegated.test.ts` — "signs both completion families with the delegate" |
| Pass `null` instead of `input.legacyTask.delegate` at either coordinator call site | `tests/coding-task-delegated.test.ts` — "signs both completion families with the delegate", on the durable-family assertions |
| Swap `codingTaskResultActor`'s two branches | `tests/coding-task-delegated.test.ts` — "attributes a delegated result to the delegate, not the facade" and "attributes a local result to the Agent that owns the conversation" |
| Pass `undefined` as `dependencies.qcaDelegateProbe` to `new IntakeRouter(...)` | the four positive tests in `tests/intake-remote-delegate.test.ts` — Task 7 Step 7 runs this one |
| Loosen `options.token.trim() === ""` to `options.token === ""` in `qcaDelegateProbe` | `tests/app-qca-composition.test.ts` — the `test.each` "qcaDelegateProbe agrees with qcaExecutorBinding for %j" (`:70-71`), on its whitespace-token case |
| Return `generation` unconditionally from `codingTaskGenerationMeta` | `tests/coding-task-delegated.test.ts` — "appends the delegate to the card footer" |

If a mutation does not fail its named test, the test is wrong, not the mutation. Fix the test before continuing — do not record the mutation as killed.

- [ ] **Step 6: Report remaining work**

State, with evidence: which of the four verify gates passed and on which revision; which mutations were killed and by which test; whether the live gate has been run against a real token (it will not have been, unless the operator ran it) and that this is the one §12 requirement still unmet.

Also name the pre-existing §8 gap this plan deliberately does not close, so it is not mistaken for a Plan 3 miss. §8's second trace item requires the platform session `metadata` to carry the VoxLoom `taskId`, `installationId`, **and** `attemptId`. The shipped executor writes one key:

```ts
        metadata: { voxloom_task_id: task.taskId },
```

at `src/qca/qca-task-executor.ts:141`. The other two are in scope for the executor, which Plan 2.6 built and reviewed; widening the metadata is a change to that reviewed surface, not to the conversational entry point, and it is outside the six items Plan 3 was scoped to. Record it as remaining work with that citation rather than fixing it here.

---

## Verification summary

| Requirement (spec §12) | Where it is proven |
| --- | --- |
| `remote_delegate` parses from clean, fenced, and conversational output | Task 1 Step 1 — "parses a remote_delegate decision from clean, fenced, and chatty output" |
| An unknown or unusable delegate degrades rather than failing the request | Task 4 Step 2 — the eight `degrades …` tests |
| `requiresWrite` is forced false on a delegated task | Task 4 Step 2 — "records the delegate freeze and forces requiresWrite false" |
| An empty roster is indistinguishable from no roster | Task 2 Step 1 — "an empty delegate roster is indistinguishable from no roster at all"; enforced at the router by Task 4's degrade tests (D5) |
| §9 version pin comes from the platform, not the registry | Task 3 Step 5 — "freezes a delegate at the version the platform reports", plus the two `returns null when the platform does not list …` tests |
| Acknowledgement renderer, with and without a delegate | Task 4 Step 2 — "offers the roster to the intake model and admits a delegated task"; byte-identity for the local case via Task 4 Step 11 |
| Both completion renderers, with and without a delegate | Task 5 Step 1 — "signs both completion families with the delegate" in `tests/coding-task-delegated.test.ts`, driven through the real scheduler |
| §8 result retained under the delegate identity, acknowledgement under the facade | Task 6 Step 1 — both `attributes a … result` tests in `tests/coding-task-delegated.test.ts` |
| Existing local wording byte-identical | Task 2 Step 5 (`diff` on the prompt), Task 4 Step 11, and Task 5 Step 7 (`tests/coding-task.test.ts` builds every task with `delegate: null`) |
| `gate:qca:live` observes two messages, the signature, the actor chain, a real `sess_*`, and a persisted `qcaSessionId` | Task 8 — script written and typechecked; running it against a real token is a manual operator step |
| `bun run verify` passes | Task 9 Steps 2–3 |
