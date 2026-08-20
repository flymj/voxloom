# VoxLoom Direct Conversation and Streaming Reply Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extend the compiled VoxLoom process so an eligible DingTalk direct
message auto-installs the connection's default Agent, receives a native `👀`
reaction, and is answered incrementally through one durable DingTalk AI card.

**Architecture:** Flyclaw Runtime adds an application-neutral durable projection
of presentation-safe output candidates. VoxLoom persists direct-conversation
installation and message-effect state, consumes only that public projection,
and drives a provider-neutral reaction/stream lifecycle implemented by the
DingTalk adapter. The final card is reconciled from the canonical Runtime result.

**Tech Stack:** Bun 1.3.14, TypeScript 5.8.3, Bun SQLite,
`@aerie/agent-core` from `../flyclaw-runtime/agent-core`,
`dingtalk-stream` 2.1.7-beta.1, `@alicloud/dingtalk` 2.2.46, Zod 3.25.76.

**Design spec:**
`docs/superpowers/specs/2026-08-21-voxloom-direct-streaming-design.md`

## Global Constraints

- Keep Runtime unaware of Agent, channel, DingTalk, conversation, card,
  installation, workspace, and knowledge concepts.
- Never render raw `model.content.delta`, reasoning, intent, coverage, tool
  protocol, credentials, or provider callback material.
- Use one stable Runtime run and one stable provider `outTrackId` per accepted
  inbox event. Describe provider delivery as at-least-once across ambiguous
  remote-success/local-crash windows.
- Preserve existing SQLite data through an explicit schema migration.
- Direct conversation identity is `(provider, connection_id, conversation_id)`;
  its installation, workspace, and Runtime session must be isolated.
- A default-Agent change applies only to new direct conversations. Groups remain
  manually bound and mention-gated.
- Missing reaction support degrades safely. Missing card configuration fails
  before Runtime admission; it must not silently fall back and claim streaming.
- The reaction is requested only after durable inbox acceptance and removed only
  after first visible card content, or on terminal failure.
- Final visible content comes from `runtime.coding.get_run`, never accumulated
  deltas alone.
- All implementation follows red-green-refactor: add one focused failing test,
  observe the intended failure, add the smallest implementation, then rerun the
  focused and relevant regression suites.
- The compiled executable remains a single process with no Python or sidecar.

## File Map

| Path | Responsibility |
|---|---|
| `../flyclaw-runtime/agent-core/src/agent-run/run-stream-event.ts` | Public output lifecycle event contract |
| `../flyclaw-runtime/agent-core/src/agent-run/harness/native-v2.ts` | Emit presentation-safe candidate lifecycle |
| `../flyclaw-runtime/agent-core/src/agent-run/harness/model-corpus-replay.test.ts` | Candidate replacement and internal-frame exclusion tests |
| `../flyclaw-runtime/agent-core/src/in-process/in-process.test.ts` | Durable cursor/replay contract tests |
| `src/domain.ts` | Connection configuration, conversation installation, effect state |
| `src/storage/registry.ts` | Schema v2 migration, direct auto-install transaction, durable effects |
| `src/runtime/runtime-host.ts` | Runtime projection adapter and canonical terminal result |
| `src/channels/contracts.ts` | Provider-neutral reaction and streamed-message capability port |
| `src/channels/dingtalk/openapi.ts` | DingTalk emotion, AI-card, and direct-message OpenAPI wrappers |
| `src/channels/dingtalk/adapter.ts` | Capability implementation, token reuse, safe errors |
| `src/dispatch/stream-delivery.ts` | Ordered/coalesced card effect coordinator |
| `src/dispatch/dispatcher.ts` | Direct auto-binding, preflight, Runtime and effect orchestration |
| `src/cli.ts`, `src/doctor.ts` | Revision-checked connection configuration and diagnostics |
| `assets/dingtalk/voxloom-ai-card-template.json` | Original importable minimal card template |
| `scripts/live-dingtalk-gate.ts` | Direct/reaction/card/replay live acceptance evidence |

---

### Task 1: Add the Runtime public-output lifecycle

**Files:**
- Modify: `../flyclaw-runtime/agent-core/src/agent-run/run-stream-event.ts`
- Modify: `../flyclaw-runtime/agent-core/src/agent-run/harness/native-v2.ts`
- Modify: `../flyclaw-runtime/agent-core/src/agent-run/harness/model-corpus-replay.test.ts`

**Contract:**

```ts
type RunOutputEventKind =
  | "run.output.started"
  | "run.output.delta"
  | "run.output.discarded"
  | "run.output.accepted";
```

Every event carries an opaque `output_id`. Delta carries `delta`; discarded
carries a bounded `reason_code`. No event contains application identity or
internal model frames.

- [ ] Add a failing conversation-mode test whose first answer candidate is
  rejected and whose second candidate is accepted. Assert ordered
  started/delta/discarded/started/delta/accepted events and that output IDs
  differ.
- [ ] Run
  `bun test agent-core/src/agent-run/harness/model-corpus-replay.test.ts`
  from `flyclaw-runtime`; confirm the new event expectations fail.
- [ ] Add the four event kinds to the closed Runtime event contract and emit
  lifecycle events around presentation-eligible completion candidates only.
  A candidate that becomes a tool call, invalid protocol response, or rejected
  completion must be discarded; only the candidate backing the canonical
  result is accepted.
- [ ] Add a failing exclusion test showing intent/coverage/tool frames never
  produce `run.output.delta`, then make it pass without filtering in VoxLoom.
- [ ] Run the focused test, Runtime typecheck, and contract verifier.
- [ ] Commit in `flyclaw-runtime`: `feat: expose durable public run output`.

### Task 2: Prove Runtime output replay and cursor semantics

**Files:**
- Modify: `../flyclaw-runtime/agent-core/src/in-process/in-process.test.ts`
- Modify only if required: Runtime durable event read/follow implementation

- [ ] Add a failing in-process test that starts a run, follows from sequence
  zero, records output lifecycle sequences, reconnects after a saved cursor,
  and asserts the suffix is replayed once in increasing order.
- [ ] Run `bun test agent-core/src/in-process/in-process.test.ts`; observe the
  precise cursor/replay failure or missing assertion support.
- [ ] Make the smallest generic Runtime change needed for durable replay. Do not
  add consumer acknowledgements or provider concepts.
- [ ] Rerun the focused test plus `bun run typecheck` and
  `bun run verify:contracts`.
- [ ] Amend the Task 1 Runtime commit when it remains one coherent public API
  change; otherwise commit `test: prove public output replay`.

### Task 3: Project Runtime output through VoxLoom's RuntimeHost

**Files:**
- Modify: `src/runtime/runtime-host.ts`
- Modify: `tests/runtime-host.test.ts`

**Interface:**

```ts
type RuntimeOutputEvent =
  | { sequence: number; kind: "started"; outputId: string }
  | { sequence: number; kind: "delta"; outputId: string; delta: string }
  | { sequence: number; kind: "discarded"; outputId: string; reasonCode: string }
  | { sequence: number; kind: "accepted"; outputId: string };

interface RuntimeRunOptions {
  afterSequence?: number;
  onOutput?: (event: RuntimeOutputEvent) => Promise<void>;
}
```

- [ ] Add a failing host test with mixed raw/internal and public events. Assert
  only the four projected kinds reach `onOutput`, the supplied cursor is used,
  and the returned text is still read from canonical `get_run`.
- [ ] Run `bun test tests/runtime-host.test.ts`; observe RED.
- [ ] Extend `RuntimeHost.run(input, options?)` with the closed projection,
  strict payload validation, monotonic sequence checks, and canonical result
  retrieval.
- [ ] Rerun the focused test and `bun run typecheck`.
- [ ] Commit in VoxLoom: `feat: consume public runtime output`.

### Task 4: Migrate registry state and auto-install direct conversations

**Files:**
- Modify: `src/domain.ts`
- Modify: `src/storage/registry.ts`
- Modify: `tests/registry.test.ts`

**Schema v2 additions:** connection `default_agent_id`,
`streaming_card_template_id`, `streaming_card_content_key`; one
`message_effects` row per inbox event containing reaction/card/output/cursor
state and redacted bounded errors.

- [ ] Add a migration test that creates a schema-v1 database, opens it with the
  new Registry, and asserts all old rows and identities remain intact.
- [ ] Add failing direct auto-install tests: concurrent/redelivered first events
  create one installation/workspace; two conversations remain isolated; a
  default-Agent change does not rebind an existing conversation; a disabled or
  missing default produces no installation.
- [ ] Add failing effect-state tests for monotonic cursor updates, stable
  `outTrackId`, candidate reset, finalization, and bounded/redacted errors.
- [ ] Run `bun test tests/registry.test.ts`; observe RED for each behavior before
  implementing it.
- [ ] Implement explicit `1 -> 2` migration and transactional APIs. Introduce
  `ConversationInstallation`, retaining `GroupInstallation` and `bindGroup` as
  compatibility aliases.
- [ ] Rerun registry tests, the full VoxLoom test suite, and typecheck.
- [ ] Commit: `feat: persist direct conversation effects`.

### Task 5: Configure default Agent and card template from the CLI

**Files:**
- Modify: `src/cli.ts`
- Modify: `tests/cli.test.ts`
- Modify: `scripts/live-dingtalk-gate.ts`

- [ ] Add failing CLI tests for revision-checked connection configuration of
  default Agent, template ID, and content key; reject unknown/disabled Agents
  and stale revisions. Verify secret-safe JSON/text output.
- [ ] Add provider-neutral `conversation list|bind|unbind` names while proving
  existing `group` commands remain aliases.
- [ ] Run `bun test tests/cli.test.ts`; observe RED.
- [ ] Implement the commands and update the live gate so Agent creation precedes
  connection default-Agent configuration.
- [ ] Rerun CLI tests and typecheck.
- [ ] Commit: `feat: configure direct conversation defaults`.

### Task 6: Implement the provider-neutral message lifecycle and DingTalk APIs

**Files:**
- Modify: `src/channels/contracts.ts`
- Modify: `src/channels/dingtalk/openapi.ts`
- Modify: `src/channels/dingtalk/adapter.ts`
- Modify: `tests/dingtalk.test.ts`

**Interface:**

```ts
interface MessageTarget {
  connectionId: string;
  conversationId: string;
  conversationKind: "group" | "direct";
  senderId: string;
  inboundTransportEventId: string;
}

interface StreamedMessagePort {
  react(target: MessageTarget, reaction: "👀"): Promise<void>;
  removeReaction(target: MessageTarget, reaction: "👀"): Promise<void>;
  startStream(input: StreamStart): Promise<void>;
  updateStream(input: StreamUpdate): Promise<void>;
}
```

- [ ] Add failing wrapper tests for `robotReplyEmotion`,
  `robotRecallEmotion`, AI-card create/deliver, streaming update, and direct
  targeting. Assert documented DingTalk fields and stable internal operation
  IDs; never treat webhook token fields as idempotency keys.
- [ ] Add failing adapter tests for capability advertisement, shared access-token
  cache, safe errors, group/direct open-space addressing, and log redaction.
- [ ] Run `bun test tests/dingtalk.test.ts`; observe RED.
- [ ] Implement the provider-neutral port. Keep all SDK types below the adapter
  boundary and use the official request models.
- [ ] Rerun focused tests, full tests, and typecheck.
- [ ] Commit: `feat: add DingTalk reaction and card streaming`.

### Task 7: Orchestrate durable direct and group streaming delivery

**Files:**
- Create: `src/dispatch/stream-delivery.ts`
- Modify: `src/dispatch/dispatcher.ts`
- Modify: `tests/dispatcher.test.ts`
- Create: `tests/stream-delivery.test.ts`

**Flush policy:** keep one provider update in flight; flush after 250 ms or 256
new characters; make time injectable in tests. Candidate replacement resets
visible content to a neutral processing message. Finalization waits for prior
updates and sends the complete canonical answer.

- [ ] Add failing coordinator tests for ordered coalescing, first-card delivery,
  reaction removal only after delivery, candidate discard/reset/replacement,
  canonical final content, restart from persisted cursor/card ID, and failures.
- [ ] Run `bun test tests/stream-delivery.test.ts`; observe RED.
- [ ] Implement the coordinator as a state machine over Registry effects and the
  Channel lifecycle port; do not hold a SQLite transaction across network I/O.
- [ ] Add failing dispatcher tests for direct auto-install/run, no-default polite
  response, card-preflight rejection before Runtime, unchanged group mention
  gate, duplicate callback single run/card, and direct isolation.
- [ ] Run `bun test tests/dispatcher.test.ts`; observe RED.
- [ ] Integrate the coordinator and RuntimeHost. Discover all authenticated
  conversations; auto-install direct only; keep group manual and mention-only.
- [ ] Rerun both focused suites, full tests, and typecheck.
- [ ] Commit: `feat: stream direct and group replies`.

### Task 8: Ship operator diagnostics and the original card template

**Files:**
- Modify: `src/doctor.ts`
- Modify: `tests/doctor.test.ts`
- Create: `assets/dingtalk/voxloom-ai-card-template.json`
- Create: `docs/operators/dingtalk-streaming-card.md`

- [ ] Validate the exact DingTalk template schema against the current official
  card-console/SDK contract before creating the artifact; record the source and
  avoid guessed fields.
- [ ] Add failing doctor tests for default-Agent validity, missing template
  configuration, projected Runtime output support, fake lifecycle ordering, and
  redacted diagnostics.
- [ ] Run `bun test tests/doctor.test.ts`; observe RED.
- [ ] Implement deep diagnostics and add the minimal original card template plus
  import/configuration instructions. Embed no app key, secret, IDs, or callback
  material.
- [ ] Rerun doctor tests, full tests, and typecheck.
- [ ] Commit: `feat: diagnose DingTalk streaming setup`.

### Task 9: Extend automated and live acceptance evidence

**Files:**
- Modify: `scripts/smoke-compiled.ts`
- Modify: `scripts/live-dingtalk-gate.ts`
- Modify: `docs/verification/live-dingtalk-gate.md`
- Create: `docs/verification/2026-08-21-slice-1-1-automated-receipt.md`
- Create after a real run: live receipt under `docs/verification/`

- [ ] Add failing compiled-smoke assertions for direct auto-binding, isolated
  workspace/session identities, public output streaming, one logical card,
  canonical final content, and restart without Runtime rerun.
- [ ] Run `bun run compile && bun run smoke:compiled`; observe the new assertions
  fail before extending the smoke fixture.
- [ ] Extend the fake platform and live gate. Live evidence must distinguish
  automated facts from operator-observed reaction/card behavior and record
  durable callback/attempt counters rather than self-attestation alone.
- [ ] Run current verification in both repositories:
  - Runtime: focused tests, full `bun test`, `bun run typecheck`,
    `bun run verify:contracts`.
  - VoxLoom: `bun test`, `bun run typecheck`, `bun run compile`,
    `bun run smoke:compiled`, `git diff --check`.
- [ ] Sample the compiled binary's process tree and prove no Python or sidecar.
- [ ] Regenerate automated evidence from the exact final VoxLoom and Runtime
  SHAs and executable digest; do not reuse the stale Slice 1 receipt.
- [ ] Run the real direct-message gate with rotated/operator-supplied credentials
  only through non-echoing input. Record `NOT RUN` for any unperformed group,
  duplicate, restart, reaction, or streaming observation.
- [ ] Request code review and resolve all correctness findings.
- [ ] Commit: `test: verify direct streaming lifecycle`.

## Completion Boundary

Task 9 completes implementation and automated evidence. Slice 1.1 is not
reported complete until the real DingTalk receipt proves the visible reaction,
reaction removal, incremental single-card updates, canonical terminal content,
and duplicate/restart behavior. Runtime and VoxLoom publication remain separate,
explicitly authorized actions.
