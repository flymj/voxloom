# VoxLoom Aerie Coding Agent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep conversation memory in VoxLoom's main Agent while delegating every repository-aware read/write task to the unified Aerie Coding Agent without exposing local code paths.

**Architecture:** VoxLoom retains its in-process RuntimeHost for ordinary conversation, intent, and knowledge observation, but gives it a stable conversation session identity across configuration revisions. CodingTask execution uses an `AerieCodingRuntime` subprocess adapter with explicit session creation, idempotent run submission, resume, and cancellation. Only a stateful sanitized public projection returns to Channels and main-Agent memory; Aerie session history remains task-local.

**Tech Stack:** Bun 1.3.14, TypeScript 5.8, Zod 3.25, Bun SQLite, Aerie CLI JSON/JSONL, DingTalk/Feishu adapters, Bun test runner.

**Spec:** `docs/superpowers/specs/2026-08-29-voxloom-aerie-coding-executor-design.md`

## Global Constraints

- VoxLoom is the only long-term conversation and user-memory authority.
- An Aerie session belongs to one CodingTask; only sanitized status/summary/deliverables return to main-Agent context.
- Knowledge questions remain immediate foreground answers; every repository-aware read or write request becomes a CodingTask.
- Agent `codingExecutionMode` still selects foreground or background delivery.
- VoxLoom never passes a repository root in argv or adds it to the prompt; Aerie receives it only as child-process cwd.
- No Channel-visible assistant or coding content may contain a registered repository/worktree absolute path.
- Aerie prompts travel on stdin; stdout must be strict bounded `aerie.cli.event.v1`/`aerie.cli.output.v1` JSONL.
- Session ID is persisted before Run submission. Uncertain submission reuses the same session and client request ID.
- Waiting and partial are durable resumable states, not generic failure.
- One Aerie process per configured Runtime data identity is active in the first release.
- Existing tasks snapshot `runtime`; new tasks snapshot the configured executor and never switch during retry.

---

## File map

| File | Responsibility |
|---|---|
| `src/runtime/runtime-host.ts` | Stable main-Agent Runtime session reuse across instruction revisions |
| `src/storage/registry.ts` | Registry migration and stable Runtime session identity |
| `src/aerie/cli-protocol.ts` | Strict bounded Aerie JSON/JSONL parsing and status mapping |
| `src/aerie/process-port.ts` | Injectable subprocess contract and Bun implementation |
| `src/aerie/aerie-coding-runtime.ts` | Session/create/run/resume/cancel CodingRuntimePort adapter |
| `src/aerie/execution-lease.ts` | One active Aerie process per data identity |
| `src/presentation/public-path-policy.ts` | Root-aware text and structured output sanitization |
| `src/presentation/public-stream-projector.ts` | Split-safe streaming projection |
| `src/runtime/coding-task-runtime.ts` | Executor-neutral lifecycle/result interface |
| `src/coding/task-model.ts` | Executor snapshot, Aerie IDs, waiting/partial status, public projection |
| `src/coding/task-runner.ts` | Existing-ID recovery, status preservation, Aerie integration receipt |
| `src/coding/task-service.ts` | Persistence transitions and terminal public context |
| `src/coding/notification-service.ts` | Public-only completion rendering |
| `src/dispatch/intake-router.ts` | Route read-only repository work to CodingTask |
| `src/dispatch/dispatcher.ts` | Stable main session, Aerie task admission, assistant path firewall |
| `src/dispatch/stream-delivery.ts` | Stateful public stream projection |
| `src/workspaces/workspace-store.ts` | Idempotent acceptance/terminal main-Agent context records |
| `src/app.ts` | RuntimeHost/Aerie executor wiring and readiness |

---

### Task 1: Preserve main-Agent memory across configuration revisions

**Files:**
- Modify: `src/storage/registry.ts`
- Modify: `src/runtime/runtime-host.ts`
- Modify: `src/dispatch/dispatcher.ts`
- Modify: `tests/registry.test.ts`
- Modify: `tests/runtime-host.test.ts`
- Modify: `tests/dispatcher.test.ts`

**Interfaces:**
- Consumes: existing per-Run `instructions` and `modelId`
- Produces: `getRuntimeSession(sessionScopeId)`, `replaceRuntimeSession(record, expectedGeneration)`, stable foreground/knowledge scopes, schema version 18

- [ ] **Step 1: Write failing registry tests for one session per durable scope**

Create a session at instruction revision 2, then record/retrieve it while the current Agent revision is 3. Require one row and retain the original revision only as audit metadata:

```ts
expect(registry.getRuntimeSession("installation-1:foreground")).toMatchObject({
  sessionScopeId: "installation-1:foreground",
  createdInstructionRevision: 2,
  generation: 1,
})
expect(registry.count("runtime_sessions")).toBe(1)
```

Add a second test that changes the authority root/capability digest and requires
an explicit generation-checked replacement rather than permanent
`Runtime session authority mismatch` failure.

- [ ] **Step 2: Write failing Dispatcher regression tests**

Send one message, update the installation/Agent instructions to a new revision, send “what did we just discuss?”, and assert both Runtime calls use `installationId:foreground` and one Runtime session. Add the same stable-scope assertion for the knowledge observer.

- [ ] **Step 3: Verify RED**

Run: `bun test tests/registry.test.ts tests/runtime-host.test.ts tests/dispatcher.test.ts -t "stable Runtime session|configuration revision memory"`

Expected: FAIL because scope and primary key include revisions.

- [ ] **Step 4: Migrate `runtime_sessions` to a stable primary key**

Bump registry schema to 18. Rebuild the table with:

```sql
CREATE TABLE runtime_sessions(
  session_scope_id TEXT PRIMARY KEY,
  created_instruction_revision INTEGER NOT NULL,
  repository_id TEXT NOT NULL,
  runtime_session_id TEXT NOT NULL,
  requested_capabilities_digest TEXT NOT NULL,
  repository_root_digest TEXT NOT NULL,
  generation INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
```

Copy old rows using their existing distinct scopes. Rename the TypeScript field to `createdInstructionRevision`; retrieval keys only by scope.
Expose compare-and-swap replacement keyed by `session_scope_id` and
`generation`; a stale replacement attempt must fail without overwriting the
newer authority mapping.

- [ ] **Step 5: Reuse sessions while applying new instructions per Run**

Change `RuntimeHost.#ensureSession` to ignore instruction revision for lookup.
When root/capability authority is unchanged, reuse the session. When authority
changes, create a new Runtime session and replace the stable mapping with an
expected-generation compare-and-swap; never widen an existing session in
place. Keep `input.instructions`, `input.modelId`, and the current revision on
each submission/audit path; do not mutate old Run receipts.

- [ ] **Step 6: Stabilize foreground and observer scope strings**

Use exactly:

```ts
`${installation.installationId}:foreground`
`${installation.installationId}:knowledge-observer`
```

Task-preparation and CodingTask scopes remain task/inbox isolated.

- [ ] **Step 7: Run memory regressions and commit**

Run: `bun test tests/registry.test.ts tests/runtime-host.test.ts tests/dispatcher.test.ts`

Expected: PASS.

```bash
git add src/storage/registry.ts src/runtime/runtime-host.ts src/dispatch/dispatcher.ts tests/registry.test.ts tests/runtime-host.test.ts tests/dispatcher.test.ts
git commit -m "fix(memory): keep main agent session across revisions"
```

### Task 2: Implement a strict Aerie CLI protocol and subprocess boundary

**Files:**
- Create: `src/aerie/cli-protocol.ts`
- Create: `src/aerie/process-port.ts`
- Create: `tests/aerie-cli-protocol.test.ts`
- Create: `tests/aerie-process-port.test.ts`

**Interfaces:**
- Produces: `parseAerieJsonLine`, `AerieRunTerminal`, `AerieProcessPort.execute(input)`, `BunAerieProcessPort`
- Consumes: Aerie `aerie.cli.event.v1` and `aerie.cli.output.v1`

- [ ] **Step 1: Write failing protocol tests**

Cover valid `session.created`, `run.accepted`, `run.result`, `resume.result`, and `cancel.result`. Reject unknown schema, two terminal envelopes, non-JSON stdout, more than 1MiB output, overlong lines, missing durable IDs, and output after terminal.

```ts
expect(parseAerieJsonLine(validAccepted)).toEqual({
  kind: "accepted",
  runId: "run-1",
  sessionId: "session-1",
  taskId: "task-1",
  clientRequestId: "voxloom:task-1:g0",
})
```

- [ ] **Step 2: Verify protocol tests fail**

Run: `bun test tests/aerie-cli-protocol.test.ts`

Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement strict Zod schemas and exit mapping**

Map exit/result to `completed|waiting|partial|failed|cancelled|temporary|unavailable`. Preserve private structured data internally, but expose no renderer from this module.

- [ ] **Step 4: Write failing process tests**

Use a temporary executable fixture that records argv/cwd/stdin and emits controlled JSONL. Assert prompt text exists only on stdin, cwd holds the root, environment carries the private Aerie data dir, timeout sends termination, and stderr is bounded/private.

- [ ] **Step 5: Implement `BunAerieProcessPort`**

Use `Bun.spawn` with explicit argv, cwd, env, stdin pipe, stdout/stderr pipes, byte ceilings, and an AbortSignal. Return parsed records plus exit code; never log child output.

- [ ] **Step 6: Run protocol/process tests and commit**

Run: `bun test tests/aerie-cli-protocol.test.ts tests/aerie-process-port.test.ts`

Expected: PASS.

```bash
git add src/aerie/cli-protocol.ts src/aerie/process-port.ts tests/aerie-cli-protocol.test.ts tests/aerie-process-port.test.ts
git commit -m "feat(coding): add strict Aerie process boundary"
```

### Task 3: Add task-local Aerie execution with durable recovery

**Files:**
- Create: `src/aerie/execution-lease.ts`
- Create: `src/aerie/aerie-coding-runtime.ts`
- Modify: `src/runtime/coding-task-runtime.ts`
- Modify: `tests/coding-task.test.ts`
- Create: `tests/aerie-coding-runtime.test.ts`

**Interfaces:**
- Consumes: `AerieProcessPort`, `CodingRuntimeTaskInput`
- Produces: `AerieCodingRuntime implements CodingRuntimePort`, `AerieExecutionLease`

- [ ] **Step 1: Write failing lease tests**

Assert one active operation per `dataIdentity`, FIFO acquisition, release after success/error/abort, and no hot polling.

- [ ] **Step 2: Write failing new-task execution test**

Require the exact two-stage command sequence:

```text
aerie session create --model MODEL --approval-mode request_approval --json
aerie run --session SESSION --approval-mode request_approval --client-request-id voxloom:TASK:g0 --jsonl
```

For write tasks require `full_access` and `--worktree=auto` on session creation,
and pass the same `full_access` mode to `run`. Assert the task callback persists
session ID before the run command is issued.

- [ ] **Step 3: Write failing uncertain/restart recovery tests**

Cover:

- session stored, no run stored: rerun with the same session/request ID;
- run stored: call `aerie resume RUN --jsonl --no-tui` without resubmission;
- waiting/partial: preserve `resumeId`;
- cancel: call `aerie cancel RUN --json` and do not equate process kill with cancellation.

- [ ] **Step 4: Verify RED**

Run: `bun test tests/aerie-coding-runtime.test.ts`

Expected: FAIL because the adapter/lease do not exist.

- [ ] **Step 5: Extend the executor-neutral Runtime port**

Add prior identity input and staged callbacks:

```ts
interface CodingRuntimeTaskInput {
  existingSessionId?: string;
  existingRunId?: string;
  onSessionPrepared?: (sessionId: string) => Promise<void>;
  onStarted?: (input: { runtimeSessionId: string; runtimeRunId: string }) => Promise<void>;
}

type CodingRuntimeTaskState = "completed" | "waiting" | "partial" | "failed" | "cancelled";
```

- [ ] **Step 6: Implement the minimal adapter**

Build prompts from the original request plus a bounded main-Agent task-context packet. Do not request or mutate VoxLoom memory. Translate Aerie terminal output, store private text separately from public projection inputs, and return empty legacy child-run integration when Aerie owns its worktree/commit receipt.

- [ ] **Step 7: Run adapter tests and commit**

Run: `bun test tests/aerie-coding-runtime.test.ts tests/coding-task.test.ts`

Expected: PASS.

```bash
git add src/aerie/execution-lease.ts src/aerie/aerie-coding-runtime.ts src/runtime/coding-task-runtime.ts tests/aerie-coding-runtime.test.ts tests/coding-task.test.ts
git commit -m "feat(coding): execute tasks through Aerie"
```

### Task 4: Persist executor identity and resumable task states

**Files:**
- Modify: `src/coding/task-model.ts`
- Modify: `src/coding/task-service.ts`
- Modify: `src/coding/task-runner.ts`
- Modify: `src/coding/task-scheduler.ts`
- Modify: `src/workspaces/workspace-store.ts`
- Modify: `src/storage/registry.ts`
- Modify: `tests/workspace-store.test.ts`
- Modify: `tests/registry.test.ts`
- Modify: `tests/coding-task.test.ts`

**Interfaces:**
- Consumes: `AerieCodingRuntime` lifecycle callbacks/results
- Produces: task `executorKind`, Aerie IDs, `waiting|partial`, public projection slots

- [ ] **Step 1: Write failing migration and round-trip tests**

New tasks must round-trip:

```ts
{
  executorKind: "aerie",
  executorIdentity: "sha256:...",
  runtimeSessionId: "session-1",
  parentRuntimeRunId: "run-1",
  resumeId: "run-1",
  status: "partial",
}
```

Existing rows migrate to `executorKind="runtime"` with empty Aerie fields.

- [ ] **Step 2: Write failing scheduler state tests**

Assert waiting/partial release leases, are not auto-claimed in a loop, retain explicit resume eligibility, and do not materialize generic failure completion effects.

- [ ] **Step 3: Verify RED**

Run: `bun test tests/workspace-store.test.ts tests/registry.test.ts tests/coding-task.test.ts -t "executor identity|waiting task|partial task"`

Expected: FAIL on schema/status checks.

- [ ] **Step 4: Add workspace/global migrations**

Add explicit columns/check constraints for executor, identity, resume ID, public projection JSON/digest, and waiting/partial. Rebuild SQLite tables where CHECK constraints cannot be altered. Keep legacy task data byte-for-byte where possible.

- [ ] **Step 5: Persist staged Aerie identities before advancing**

`TaskRunner` passes existing IDs to the adapter, records `onSessionPrepared`, then records `onStarted`. Retry generation changes only after an explicit operator retry; uncertain transport replay uses the same generation.

- [ ] **Step 6: Preserve resumable outcomes**

Map completed/failed/cancelled normally. Persist waiting/partial with resume ID and attention state; do not call `IntegrationCoordinator` until completed.

- [ ] **Step 7: Run persistence/scheduler tests and commit**

Run: `bun test tests/workspace-store.test.ts tests/registry.test.ts tests/coding-task.test.ts`

Expected: PASS.

```bash
git add src/coding/task-model.ts src/coding/task-service.ts src/coding/task-runner.ts src/coding/task-scheduler.ts src/workspaces/workspace-store.ts src/storage/registry.ts tests/workspace-store.test.ts tests/registry.test.ts tests/coding-task.test.ts
git commit -m "feat(coding): persist Aerie task lifecycle"
```

### Task 5: Build the absolute-path privacy firewall

**Files:**
- Create: `src/presentation/public-path-policy.ts`
- Create: `src/presentation/public-stream-projector.ts`
- Create: `tests/public-path-policy.test.ts`
- Modify: `src/dispatch/task-admission-service.ts`
- Modify: `src/dispatch/stream-delivery.ts`
- Modify: `tests/task-admission.test.ts`
- Modify: `tests/stream-delivery.test.ts`

**Interfaces:**
- Produces: `PublicPathPolicy.sanitize(text)`, `sanitizeValue(value)`, `assertSafe(text)`, `PublicStreamProjector.push/finish`
- Consumes: canonical repository/worktree/service roots and project display name

- [ ] **Step 1: Write adversarial path tests**

Cover Unix/macOS, Windows drive, UNC, `file://`, Markdown links, JSON, quotes, stack traces, user-supplied paths, and safe HTTP(S) URLs. Known root descendants become normalized relative paths; unrelated absolute paths become `[本地路径已隐藏]`.

- [ ] **Step 2: Write split-stream tests**

Push `/Us`, then `ers/name/project/src/a.ts`, then newline. Assert neither partial update leaks an absolute prefix and the finalized public line contains only `src/a.ts` or the hidden-path marker.

- [ ] **Step 3: Verify RED**

Run: `bun test tests/public-path-policy.test.ts`

Expected: FAIL because policy/projector do not exist.

- [ ] **Step 4: Implement root-aware sanitizer**

Normalize known roots longest-first, preserve relative paths and safe web URLs, remove terminal controls, invoke existing credential redaction, recursively sanitize structured values, and bound after redaction.

- [ ] **Step 5: Implement line-buffered stream projection**

Buffer the incomplete final line across JSONL deltas. Emit only complete sanitized lines; `finish()` sanitizes and emits the remaining line. This prevents paths split across events or provider flush thresholds from bypassing the policy.

- [ ] **Step 6: Sanitize fallback briefs and StreamDelivery**

Inject the policy into task-admission rendering and StreamDelivery. Store/send only projected card content; keep private execution records outside Channel message effects.

- [ ] **Step 7: Run privacy tests and commit**

Run: `bun test tests/public-path-policy.test.ts tests/task-admission.test.ts tests/stream-delivery.test.ts`

Expected: PASS.

```bash
git add src/presentation/public-path-policy.ts src/presentation/public-stream-projector.ts src/dispatch/task-admission-service.ts src/dispatch/stream-delivery.ts tests/public-path-policy.test.ts tests/task-admission.test.ts tests/stream-delivery.test.ts
git commit -m "fix(privacy): hide local code paths from messages"
```

### Task 6: Route all repository-aware work to Aerie and wire the executor

**Files:**
- Modify: `src/dispatch/intake-router.ts`
- Modify: `src/dispatch/dispatcher.ts`
- Modify: `src/app.ts`
- Modify: `src/config/paths.ts`
- Modify: `src/cli.ts`
- Modify: `tests/dispatcher.test.ts`
- Modify: `tests/cli.test.ts`
- Modify: `tests/admin-service.test.ts`

**Interfaces:**
- Consumes: `IntentPreview.selectedCapability`, `requiresWrite`, `AerieCodingRuntime`
- Produces: executor config/readiness, read-only CodingTask admission, runtime rollback

- [ ] **Step 1: Write failing routing tests**

Assert:

- assistant/knowledge remains foreground RuntimeHost;
- coding + `requiresWrite=false` creates an Aerie CodingTask with read-only authority;
- coding + `requiresWrite=true` creates controlled-write Aerie task;
- the foreground assistant never invokes RuntimeHost with a coding repository
  root to collect `codeEvidence`;
- Agent foreground/background mode is preserved; and
- low-confidence ambiguous intent asks one question without authority widening.

- [ ] **Step 2: Write failing app/config tests**

Cover `VOXLOOM_CODING_EXECUTOR=aerie|runtime`, explicit Aerie binary/data paths, missing/non-executable binary readiness failure, and task snapshot immutability after config changes.

- [ ] **Step 3: Verify RED**

Run: `bun test tests/dispatcher.test.ts tests/cli.test.ts tests/admin-service.test.ts -t "Aerie executor|read-only coding task"`

Expected: FAIL because read-only coding returns assistant and AppHost passes RuntimeHost as the coding executor.

- [ ] **Step 4: Admit every coding intent**

Change IntakeRouter's authority gate from “coding and write” to “coding”, while storing `requiresWrite` in the immutable task authority snapshot. Keep knowledge/assistant routing unchanged and use the current pack/model-backed intent mode rather than the legacy keyword classifier.

Remove Dispatcher’s direct repository `codeEvidence` Runtime call. Repository
inspection must enter the Aerie CodingTask lane; the main RuntimeHost remains
conversation/knowledge-only and receives no coding workspace root.

- [ ] **Step 5: Wire separate main and coding runtimes**

`AppHost` creates RuntimeHost for conversation/intent/knowledge and independently creates the configured CodingRuntimePort. Pass Aerie to TaskRunner only. The runtime rollback value preserves current behavior for new tasks when explicitly configured.

- [ ] **Step 6: Apply the path firewall to ordinary assistant delivery**

Construct one policy from the installation's registered workspace and bind it to all plain/stream assistant renderers. The final assertion returns generic safe content and records a private diagnostic if a known root survives.

- [ ] **Step 7: Run routing/app tests and commit**

Run: `bun test tests/dispatcher.test.ts tests/cli.test.ts tests/admin-service.test.ts`

Expected: PASS.

```bash
git add src/dispatch/intake-router.ts src/dispatch/dispatcher.ts src/app.ts src/config/paths.ts src/cli.ts tests/dispatcher.test.ts tests/cli.test.ts tests/admin-service.test.ts
git commit -m "feat(coding): delegate repository work to Aerie"
```

### Task 7: Return sanitized CodingTask context to main-Agent memory

**Files:**
- Modify: `src/workspaces/workspace-store.ts`
- Modify: `src/coding/task-service.ts`
- Modify: `src/coding/notification-service.ts`
- Modify: `src/dispatch/dispatcher.ts`
- Modify: `tests/message-retention.test.ts`
- Modify: `tests/coding-task.test.ts`
- Modify: `tests/dispatcher.test.ts`

**Interfaces:**
- Produces: `retainAssistantContextOnce(key, input)`, acceptance/terminal context record
- Consumes: `CodingPublicProjection` only

- [ ] **Step 1: Write failing idempotent context tests**

Retaining the same `coding-task:TASK:accepted` or `coding-task:TASK:terminal` key twice must produce one message. The terminal record contains task ID, status, public summary, verification/integration state, safe commit/PR links, and resumability—never private result/path fields.

- [ ] **Step 2: Write failing follow-up regression**

Complete a background task, then dispatch “这是为什么 fail 啊”. Assert the main Runtime input context contains the sanitized terminal CodingTask record and can identify the latest task. Also assert Aerie session transcript is absent.

- [ ] **Step 3: Verify RED**

Run: `bun test tests/message-retention.test.ts tests/coding-task.test.ts tests/dispatcher.test.ts -t "CodingTask context|why did it fail"`

Expected: FAIL because proactive terminal delivery does not retain an idempotent main-context record.

- [ ] **Step 4: Add deterministic retained-message keys**

Extend conversation-message persistence with a nullable unique
`retention_key`, add `listRecentCodingContexts(limit)`, and retain with:

```ts
retainAssistantContextOnce({
  retentionKey: `coding-task:${task.taskId}:terminal`,
  runtimeRunId: task.parentRuntimeRunId || task.taskId,
  messageType: "coding_context",
  text: task.publicProjection.summary,
  ...
})
```

Use `INSERT ... ON CONFLICT(retention_key) DO NOTHING` so scheduler and notification replay are idempotent.

- [ ] **Step 5: Retain acceptance and terminal public context**

Admission retains the public intention/status. Terminal settlement retains the public projection before notification scheduling. Direct/group notification success is not required for memory retention.

- [ ] **Step 6: Feed bounded context to the main Agent**

Keep existing recent-message ordering and bounds. Build one bounded
`MAIN_AGENT_CODING_CONTEXT` instruction from `listRecentCodingContexts` and
append it to the foreground Runtime instructions on every turn. Include the
task's originating inbound summary plus acceptance/terminal `coding_context`
records, but never raw Aerie output or private task fields. This explicit
projection is required because background Aerie Runs do not enter the main
Runtime session history automatically.

- [ ] **Step 7: Run memory/context tests and commit**

Run: `bun test tests/message-retention.test.ts tests/coding-task.test.ts tests/dispatcher.test.ts`

Expected: PASS.

```bash
git add src/workspaces/workspace-store.ts src/coding/task-service.ts src/coding/notification-service.ts src/dispatch/dispatcher.ts tests/message-retention.test.ts tests/coding-task.test.ts tests/dispatcher.test.ts
git commit -m "fix(memory): retain coding outcomes in main agent context"
```

### Task 8: Render only public task projections and support attention states

**Files:**
- Modify: `src/coding/notification-service.ts`
- Modify: `src/dispatch/dispatcher.ts`
- Modify: `src/admin/console-assets.ts`
- Modify: `tests/coding-task.test.ts`
- Modify: `tests/dispatcher.test.ts`
- Modify: `tests/console-server.test.ts`

**Interfaces:**
- Consumes: persisted `CodingPublicProjection`, waiting/partial/resume state
- Produces: safe group/direct/foreground content and operator-only private detail separation

- [ ] **Step 1: Write failing renderer tests**

Inject absolute paths into private result/error, public summary source, blocked target arrays, and worktree receipts. Assert group/direct/foreground messages contain none. Waiting/partial messages state that work can resume without calling them failed and do not reveal blocked target paths.

- [ ] **Step 2: Verify RED**

Run: `bun test tests/coding-task.test.ts tests/dispatcher.test.ts -t "public projection|waiting completion|partial completion"`

Expected: FAIL because renderers read raw `resultText`/`errorText`.

- [ ] **Step 3: Switch Channel renderers to public fields only**

Delete raw-field reads from group/direct/foreground completion rendering. Add distinct attention content for waiting/partial and safe resume identifier presentation.

- [ ] **Step 4: Separate admin private detail**

Keep authenticated operator visibility but label private execution detail and ensure the console does not reuse Channel renderers or content.

- [ ] **Step 5: Run notification/console tests and commit**

Run: `bun test tests/coding-task.test.ts tests/dispatcher.test.ts tests/console-server.test.ts`

Expected: PASS.

```bash
git add src/coding/notification-service.ts src/dispatch/dispatcher.ts src/admin/console-assets.ts tests/coding-task.test.ts tests/dispatcher.test.ts tests/console-server.test.ts
git commit -m "fix(coding): publish only sanitized task projections"
```

### Task 9: End-to-end verification, operator docs, and deployment gate

**Files:**
- Modify: `src/doctor.ts`
- Modify: `tests/doctor.test.ts`
- Modify: `docs/operators/dingtalk.md`
- Create: `docs/operators/aerie-coding-agent.md`
- Create: `docs/verification/2026-08-29-aerie-coding-agent-automated-receipt.md`

**Interfaces:**
- Consumes: Tasks 1–8 and installed unified Aerie CLI
- Produces: readiness/doctor evidence and deployment runbook

- [ ] **Step 1: Write failing doctor tests**

Require doctor output for executable version/digest, Runtime/Pack contract, model availability, data-identity lease, executor default/rollback, resumable task count, and path-firewall canary. Do not output the executable, data, repository, or worktree absolute paths.

- [ ] **Step 2: Verify RED**

Run: `bun test tests/doctor.test.ts -t "Aerie coding executor"`

Expected: FAIL because doctor has no Aerie readiness section.

- [ ] **Step 3: Implement safe readiness diagnostics**

Probe Aerie version/identity with bounded commands, hash the executable privately, validate the configured model, and render only statuses/non-secret identities.

- [ ] **Step 4: Add operator runbook**

Document local/remote Aerie install, private Runtime data configuration, provider/model bootstrap, rollback, task resume/cancel, single-process lease, and the rule that VoxLoom—not Aerie—owns memory.

- [ ] **Step 5: Run the complete automated gate**

Run:

```bash
bun test
bun run typecheck
bun run compile
bun run smoke:compiled
```

Expected: PASS with no path or secret in public test fixtures/output.

- [ ] **Step 6: Run disposable repository integration**

Using the installed unified Aerie binary and an isolated VoxLoom/Aerie data directory, verify one knowledge answer, one read-only code task, one write task, restart after `run.accepted`, partial/resume, cancel, and an adversarial path-leak task. Record only sanitized receipts.

- [ ] **Step 7: Write the verification receipt and commit**

```bash
git add src/doctor.ts tests/doctor.test.ts docs/operators/dingtalk.md docs/operators/aerie-coding-agent.md docs/verification/2026-08-29-aerie-coding-agent-automated-receipt.md
git commit -m "docs(coding): add Aerie executor operations gate"
```

- [ ] **Step 8: Push both feature branches before deployment**

Push the Aerie unified CLI branch first, then VoxLoom. Deploy the exact verified Aerie binary and VoxLoom commit to the target host, leave existing tasks on their snapshotted executor, and enable Aerie only for new tasks after readiness is green.
