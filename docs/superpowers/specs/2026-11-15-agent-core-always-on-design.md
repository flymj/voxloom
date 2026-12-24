# One Agent core that stays alive — design

Date: 2026-11-15. Status: accepted (owner decision delegated), slices below.

## 1. Goal

A VoxLoom Agent is reached through several form factors: the digital twin, a DingTalk agent, Flybots and Aerie TUI
(both through the Agent API and `@voxloom/agent-client`), plus A2A, the task connector, schedules and continuous tasks.
They should share one core whose tasks survive waiting, restarts and hand-offs, so that a reliability or behaviour
improvement is made once and every form factor gets it.

"Always-on" here means: a task may live for days as a chain of short runs; waiting is a durable state, not a live call
stack; and "done", "handed to the channel" and "accepted by the channel" are separate recorded facts.

## 2. Where we are (2026-11-15, `50153e5f`)

**One admission funnel already exists.** `PersonalToolsService.#admitAndStart` → `#scheduleExecution` in
`src/accounts/personal-tools/service.ts` is entered by `createTask` (Console, MCP, Agent API and therefore the SDK),
`admitDigitalTwinTask`, `admitDigitalTwinInstanceTask`, `admitChannelTask` (DingTalk private tasks, Workbench),
`admitA2aTask`, `admitConnectorTask`, `admitPersonalLoopCycle` and `admitScheduledTask`. This is the Agent core.

**What is not shared:**

| Area | Today |
|---|---|
| Live task state | The in-memory `Tracked` record holds the parked question, its click token, the reply count and the deadline. A restart loses it; the task is failed (`console_restarted`) the next time its status is read. |
| Waiting | Questions end the run and resume the same Runtime run, but only while the process lives. Tool approvals hold a Promise inside the authorize call (`parent-port.ts`). Runtime-side waits the host cannot answer are failed as `unanswerable_wait_*`. |
| Outcome | Only the digital twin can finish silently (`NO_REPLY`) or hold a result for approval. Every other completion is delivered. |
| Delivery | Twin drafts, the channel-ledger outbox, task cards (stream pump) and Agent API events each have their own retry and "uncertain send" rules. The long-answer tail is sent from memory. |
| Continuous tasks | `agent_loops` is durable and well fenced, but `blocked` has no exit other than stop. |
| A second engine | `Dispatcher.#processInbox` runs DingTalk group/direct conversation installations and the chat provider straight on the Runtime, with its own inbox, outbox and cards. Its inbox terminal updates carry no lease fence. |

**The Runtime already supports durable suspension.** Run statuses `waiting_user`, `waiting_approval`, `waiting_process`,
`waiting_review`; pending tool calls stored in the transcript snapshot and re-dispatched under their original request
ids on resume; a journal-backed approval continuation store with a resume lease; `reply_question` re-queues the same
run. Startup recovery leaves parked runs alone. VoxLoom uses this only for questions and creates sessions with
`approval_mode: "full_access"`. The gap is on the host side.

## 3. Decisions

1. **The task service is the one Agent core.** Form factors are adapters with three jobs: turn their input into an
   admission, present run events, and deliver the outcome or collect an answer. No adapter keeps its own notion of
   waiting or of "what happened to this task".
2. **The dispatcher stays a short-answer lane.** It is not migrated into the core now. Its runs are expected to end
   within one turn; anything that waits or lives long goes through the core. It gets the inbox lease fence and nothing
   else from this program. Folding it in is a separate decision.
3. **Three kinds of waiting, three carriers, one host record.**
   - Waiting for time or the next check: the continuous-task store (`agent_loops`).
   - Waiting mid-run for a person: the Runtime's parked run.
   - Waiting to release a finished result: a held outcome (today's twin draft).
   The host keeps one durable record of "this task is parked, on what, who may answer, until when" for the second
   kind, instead of fields on `Tracked`. It does not re-implement the Runtime's continuation.
4. **Every non-terminal state has an exit, and every wait has an expiry.** No state may be reachable from which the
   only move is to abandon the task.
5. **A restart never decides a task's fate by itself.** A parked task stays parked. A task that was executing becomes
   "interrupted, needs reconciliation", which the owner (or, where provably safe, the host) can continue.
6. **Outcomes are typed.** Every run ends as one of: `notify` (there is something worth the person's attention),
   `silent` (done, nothing worth interrupting for), `needs_decision` (question or held result), `failed` or
   `uncertain` (must be checked, never reported as silent success). Adapters map these to their channel; the twin's
   `NO_REPLY` and draft approval become instances.
7. **Delivery records what the channel can prove:** queued, accepted, uncertain. No "read" state without a receipt.
   A send that may have happened is not blindly repeated when a repeat could mislead; a labelled continuation chunk is
   the one place a duplicate is preferred to a hole.
8. **Fences follow the existing house pattern** (owner or generation on every terminal write), as in
   `ChannelTaskLedger.settleIntake`, `LoopStore.settle` and the twin draft's revision + digest.

## 4. Invariants (the shared contract)

1. An upstream stage finishes its hand-off only after the downstream stage holds a durable, queryable receipt.
2. A worker that lost its lease cannot change state owned by its successor.
3. A retry distinguishes "certainly not executed" from "possibly executed".
4. "Event consumed", "task finished" and "result accepted by the channel" are recorded separately.
5. Every non-terminal state has an exit.
6. A wait can be answered by a process that did not create it.
7. An answer is re-authorized when it arrives; an old approval never revives a revoked permission.

## 5. Slices

Step 1 is local repairs that hold regardless of the later shape. Step 2 is the core lifecycle. Step 3 depends on
Runtime answers and is specified when those are in.

### Step 1 — reliability repairs

- **R1 Long-answer tail is durable.** The continuation of an answer that does not fit the card is recorded before the
  terminal card is considered delivered, sent chunk by chunk with retry, and resumed after a restart from the first
  chunk not accepted. The visibility re-check stays at send time. A chunk whose send outcome is unknown is sent again
  (decision 7). The plain-message fallback stops resending chunks that were already accepted.
- **R2 Continuous tasks can leave `blocked`.** The owner can continue a blocked task; it returns to `waiting` with its
  checkpoint, and the next cycle is told that the previous one ended without a confirmed outcome and why, so it checks
  before repeating anything. No automatic replay.
- **R3 Inbox terminal writes are fenced.** `complete`, `retry` and `dead` succeed only for the current lease
  (`lease_owner` + `attempt_count`). A stale holder's write is a no-op that it can detect. Unleased callers get a
  separate, explicit entry point.
- **R4 A failed private-task hand-off is retried.** Submission is idempotent on the message identity, so "unknown" and
  "transient" are handled the same way: retry with backoff up to the attempt limit, then tell the person. Only invalid
  input ends the hand-off immediately.

### Step 2 — core lifecycle

- **C1 Parked tasks survive a restart.** Reading the code for this showed that a park is destroyed in three places
  before the lazy "interrupted" check is ever reached, so C1 is four sub-slices that only pay off together:
  - **C1a Stop destroying parks.** A graceful Console stop finishes every tracked task as failed
    (`executor_disconnected` when the link stops first, `service_stopped` at shutdown); a link drop does the same while
    the Console stays up; and the executor, on losing its link, cancels every Runtime run it knows, parked ones
    included. Parked tasks are exempted on all three paths. A run that may park must use a durable session scope
    (today a task without a session key gets a scope derived from its per-connection run reference, which no later
    process can find); otherwise the park is refused explicitly.
  - **C1b A durable park record, and reads that honour it.** Identity (task, account, Runtime run, executor target,
    session key, slot generation), the question (text, click token, choices, event sequence), counters (replies, run
    round), deadlines (wall-clock policy, chain cap, parked-at, expiry) and a frozen copy of the run input, so a resume
    does not re-derive the input from Agent, skill or policy state that changed meanwhile. Status reads return
    `waiting_for_input` from the record instead of failing the task; the places that treat "not tracked" as dead
    (artifact retention, detached-call reconciliation, the revoked branch) check it first.
  - **C1c A park closes the execution round; a reply starts a new one.** The runtime slot is owned by a per-process
    nonce and has no adoption path by design, so that no second process acts on a run its old owner may still be
    executing. We keep that rule. Instead of re-owning a slot, the original owner closes the round when the run parks:
    the executor releases its run record without cancelling the Runtime run (new link method), the parent ends the
    round's admission and closes the slot through the existing owner-only path. The task stays non-final, represented
    by the park record. A reply, in the same process or after a restart, reserves the next slot generation and sends
    a fresh dispatch on the same durable session; the Runtime's `reply_question` continues the same run and the store
    already accepts a new generation binding the same logical ids. There is one path, not a normal one and a restart
    one. Requirements that follow from the code:
    - The dispatch carries the run's original correlation id and instruction revision, so the new executor record is
      registered under the client request id the Runtime run was created with. Without it the resumed run silently
      loses personal tools and capability bindings.
    - Every run that may park has a durable session key. Where the admission supplies none, a per-task key is derived
      and sent on the wire only.
    - Round state on the task (claim, connection, binding, hook, admission ref, run ref) is reset per round; the
      Runtime run id, round counter and reply count are kept. Operations and approvals become per round.
    - The round counter and already-shown output ids are restored from the run-event log, whose dedupe is keyed by
      round.
    - A missing base id, a missing session, or a rotated session fails the reply loudly. It must never fall through
      to a brand-new run.
    - Known limit of the first version: knowledge scopes and MCP mounts are prepared once per run and referenced by
      name from the Runtime run. They are kept across a park in the same process. After a restart they are gone, so a
      parked task that holds them ends with a clear reason instead of continuing. Making those scopes re-preparable
      is a follow-up slice (C1e).
  - **C1c status (2026-11-15).** The link groundwork is in: `run.release`, `run.parkSupport`, `continuation` on
    `run.dispatch`, and `requireQuestionContinuation` in the Runtime host. Nothing uses it yet. Points the service
    slice must settle, found while building it:
    - Several executor identities derive from the per-dispatch run reference, not from the client request id: the
      private model registration (`private:<runRef>`, frozen in the Runtime run as its model id), the session scope
      of a task without a session key (`executor:<runRef>`), and plugin client revocation at prune. The simplest
      rule that covers all of them is that a continuation dispatch reuses the original run reference, kept in the
      park record, instead of minting a new one. Evaluate that first; it may also remove the need for a derived
      per-task session key.
    - Releasing a record forgets the continuous-task run control for its client ids; a parked cycle must keep it.
    - Cancelling a parked task can no longer go through a run reference, because the executor holds no record.
      Cancel by Runtime run id therefore belongs to this slice, not to C1d.
    - Knowledge and MCP scopes are not released by `run.release`; they must be released when the task ends.
  - **C1e status (2026-11-16).** Continuation after an executor restart works for keyed and keyless tasks, with or
    without a knowledge scope or MCP mount: the executor's park file keeps the run's scoped server names and, for a
    keyless task, its Runtime session record; the Runtime host re-registers the grants the parent re-sends under
    current authority and requires every run-scoped name the run froze to come back (`park_scope_revoked` otherwise).
    Continuation after a Console restart while a scope or mount is held was blocked in the Runtime: it pinned each
    run-scoped server by a digest covering URL and bearer, which are new after a restart. Runtime `5f8d16dc` relaxes
    that pin for servers admitted as run-scoped (identity and tool surface stay pinned; public servers and runs
    admitted earlier keep the full pin).
  - **C1e-2 status (2026-11-16).** Done: a task parked on a question while holding a knowledge scope or MCP mount
    continues after a Console restart. Names are derived from the task id, never stored with a secret: the knowledge
    scope server id (`knowloom-scope-<36 hex>`, `stableScopeServerId`) and the MCP grant's `mount` key (24 hex,
    `stableMountKey`, which names the Runtime server `mcp-mount-<key>`; its tool prefix is the same for every task). The park record keeps only
    those names (`scope_names_json`); listener URL, bearer and grant are rebuilt fresh on the reply. The reply resolves
    what the Agent, installation and shares grant NOW with the same function the first start used
    (`#runScopeSelection`, shared by twin, delegated and plain tasks), re-prepares only the scopes the run froze, and
    sends the grants like a first dispatch; the Runtime host then requires every frozen name to come back. A grant that
    is gone (KB unbound or unshared, MCP server removed, source or entitlement changed, share withdrawn) ends the task
    `park_scope_revoked` (new link code `executor_park_scope_revoked`, and `failureCode` on `run.await` for a
    continuation the Runtime fails after it started, e.g. a changed tool surface) with the person told the access was
    withdrawn; scopes re-prepared for a continuation are released with the task by the existing single close path.
    The MCP `mount` key is sent only to an executor that advertises `stableScopes` on `run.parkSupport`. Still cannot
    continue after a Console restart (`park_scope_lost`): a park recorded before names were kept, a park whose MCP
    mount was made on an executor without `stableScopes`. A run admitted by a Runtime older than `5f8d16dc` (its pins
    lack `run_scoped`, so a moved transport would fail `mcp_scope_invalid`) is now detected and named: before anything
    is prepared or dispatched, the Runtime host reads the run's admission pins (the `agent_run` delivery-state
    projection in the coding store, read-only; the pins are not in the public run) and refuses the continuation
    `park_scope_pinned_before_upgrade` (link code `executor_park_scope_pinned_before_upgrade`) when a frozen run-scoped
    server's pin lacks `run_scoped`. The task ends failed with that reason, the parked run is cancelled by id, scopes are
    released once, and the person is told the task was waiting from before an upgrade and must be started again.
    A genuinely changed tool surface still ends `park_scope_revoked`.
  - **C1d Expiry and cancel.** A sweep ends a parked task whose expiry passed or whose Runtime run is no longer
    parked, through a new link method that cancels by Runtime run id, and closes the slot. Card clicks and channel
    replies that arrive between restart and rehydration are held, not rejected for good.
  - Compatibility: the executor is a separately refreshed binary. Park survival is on only when the connected executor
    advertises it; with an older executor the behaviour is today's.
- **C2 Typed outcomes with silence.** The outcome kinds of decision 6 on the core's result path. Schedules and
  continuous tasks may end `silent`. A recurring task's next run receives a short record of what was last delivered,
  derived from delivery records, so it can report only what changed.
  Closed 2026-11-16 (two gaps the first slice left): (1) a twin task whose result is a draft in `awaiting_approval` reports
  `needs_decision` (the `held` input of `decideOutcomeKind`, derived by `twinOutcomeHint` from `twin_drafts`, read only and only for
  `digital_twin` sources); `notify` once sent or accepted; `silent` for rejected, cancelled, expired drafts and the
  `observed_without_reply` fact, matching the twin delivery adapter's `suppressed`. The Agent API view and `delivery` use the same
  `outcomeKind`. A draft whose send `failed` (or a failed result fact) reads `failed` and one that ended `unknown` reads `uncertain` (`refineTwinOutcome`), matching the adapter's failed and uncertain; neither is ever `notify` or `silent`.
  (2) A continuous task's silent waiting cycle now updates the DingTalk loop card in place to the loop's current waiting state
  (status, next check, summary) and posts no message. Evidence that an update does not notify: it is `PUT /v1.0/card/streaming` on the
  existing `outTrackId` with no recipient or alert field (only the card creation and delivery call addresses a person), and the same
  call already carries every progress chunk and every non-silent waiting cycle without being treated as a notification. This is a code
  reading, not a device observation. A stream with no card content yet (target version 0) gets nothing from a silent cycle.
- **C3 Interrupted is not failed.** A task that was executing at restart becomes `interrupted` with the Runtime's
  reconciliation state surfaced; the owner can continue or end it.

### Step 3 — waiting for approval without a live call

Answers from reading the Runtime (2026-11-15), which settle the design:

- VoxLoom personal tasks run the coding program, not `agent_loop`. It saves a snapshot with the pending tool calls
  before every tool batch, so an approval park never loses the call.
- The Runtime has two mechanisms. Its own approval continuation (`decide_checkpoint`, `resume_run`) is built for
  workspace effects under a `host_user` boundary and gives the host no authorize callback before the effect. The
  personal-authority wait is the right base: the host's execution port may answer `wait`, the call is suspended as
  `personal_authority` with a durable wait row and sealed request, and a resume re-runs `pre` and `post` through the
  host port before the call executes, so revocation and grants are re-checked at that moment.
- What is missing is in the Runtime: the only resume entry (`resumePersonalCall`) is reachable from the dedicated
  personal assembly's in-memory controller, not from a general run, and `waiting_personal_authority` is not surfaced
  to VoxLoom. A host-callable durable resume and cancel for general runs is a moderate change in a heavily fenced
  area.
- Upgrades: a run's `activation_id` is build-derived. `submit_run` replays and `resume_run` refuse a run created by
  another build. `reply_question` has no such check, so a question park is expected to survive an upgrade (not
  confirmed end to end). Approvals routed through `resume_run` would not.

Slices, in order:

1. Runtime: host-only resume and cancel for general runs — DONE, Runtime `c14ac6aa` (`personal_authority_waits`,
   `resume_personal_authority`, `cancel_personal_authority`; plain `cancel_run` ends a parked run without re-binding).
2. VoxLoom: park records of kind approval and account, status reads, `waiting_personal_authority` surfaced instead of
   failed as unanswerable — DONE (e835fbd4).
3. VoxLoom: `pre()` answers `wait` instead of holding, behind an executor capability; today's hold stays as the
   fallback — DONE (e835fbd4). Gate decision (2026-11-16): `run.authoritySupport` answers true whenever the Runtime
   advertises `personal_authority_resume` (Runtime 8f2b4972 keeps the wait proof through irrevocable final delivery, so
   streamed executor runs park). `VOXLOOM_PERSONAL_AUTHORITY_PARK=0` on the executor is an opt-out kill switch; a Runtime
   without the capability keeps the hold path.
4. VoxLoom: a decision on a parked approval triggers the resume dispatch; expiry, revoke and cancel end it — DONE
   (e835fbd4), proven with the real executor child and real Runtime (approve, reject, Console restart between park and
   approve). A real-stack run found that the link schema rejected the Runtime's call ids (`native:<run>:...`) in the park
   result and the continuation, which failed every real park with `executor_call_failed`; fixed. A pending approval
   that an account disconnect or re-validation deletes while parked now ends through the deny path at the next sweep
   (`authority_changed`) instead of waiting for the park window.
5. VoxLoom: the account-wait variant, with its own expiry — DONE (slice C1). The earlier decision (2026-11-16, deny a missing or
   disconnected account and let the owner start a fresh task) is REVERSED. Its condition for revisiting was "re-freezing the snapshot on
   reconnect"; the snapshot row stays immutable (trigger), so the re-binding is recorded beside it instead.
   - Rule, "the same account": the request's pin names (provider, subjectId, organizationId, generation); an account row carries
     `identity_json` (`validateIdentity`: subjectId, displayName, organizationId) and a generation that every connect mints anew.
     A reconnect is the same account when `subjectId` and `organizationId` equal the pin's (`samePrincipal`, the same comparison
     `revalidateRequestAccount` already used); the display name is not identity and a new generation is expected. A different principal
     never inherits the task's authority: the call ends as denied with `personal_account_identity_changed` (model-facing code
     `account_identity_changed`) and the run goes on. A request admitted with no account pinned (generation null) never waits: nothing
     says whose account it would be, so it is denied as before.
   - Park path order in `preWait`: revoked, `assertRunActionGrant`; when that refuses, `accountParkState` decides (read-only): `wait` only
     if the request is live, the installation grant holds, the pin descends from the frozen snapshot and the pinned account is
     disconnected or is the same principal under a newer generation; `identity_changed` for a connected other principal; every other
     refusal stays `deny personal_authority_changed`. The HOLD path (`pre`) is unchanged.
   - Re-pin on continuation, not on read: `resumeAfterConnect` / owner `resumeTask` on an account park call `repinParkedAccount`, ONE
     store transaction with the request-revision CAS that (a) checks live request, same principal, connected newer generation, (b) writes
     the snapshot's re-binding (`personal_snapshot_account_repins`: frozen generation as anchor, effective generation, written only by
     `PluginSnapshotStore.repinAccount`, CAS from the effective generation, installation grant re-asserted), (c) moves the request pin and
     its unreleased operations (`#updatePin`, which also clears approvals of that provider). `PluginSnapshotStore.get` overlays the row
     (honoured only while its anchor equals the frozen generation), so every reader of a run's snapshot sees one effective generation; a run
     with no row reads byte-identically to before and `assertRunActionGrant` itself is unchanged. Nothing is granted by the re-pin: the
     Runtime re-runs `pre`/`post` through the port, which re-checks revocation, grant, pin, capability and approval against the new pin.
   - Expiry, owner cancel and revoke are the park machinery's own (`account_wait_expired`, sweep). The person is told by the existing
     `waiting_for_account` status, which the connect card (`account_needed`, once per task, `connect:<provider>`) is keyed on; the park
     path reports the same status and `connectionNeeded` answers for a park record.
   Boundaries: a reconnect to another principal is denied, not re-asked; the snapshot's frozen JSON is not rewritten.

Rules kept: no automatic re-execution after an unknown outcome; a resume may wait again, so the park record tracks the
wait revision.

### Pacing policy

Proactive work earns attention rather than claiming it (`attention-policy.ts`, `attention-store.ts`; pure `decide`, durable state in additive
control-database tables, no schema version move). It applies to a `notify` of a RECURRING schedule delivered to a conversation, at the stream
pump's schedule hold. Defaults: quiet hours off; repeat suppression on, 24 h (same text digest as the last CONFIRMED delivery for the same
schedule and destination); merge window on, 10 min (results for the same destination that are ready together, or while a sibling is still
running, go out as one host-written message headed `合并 N 条检查结果`, never model-summarised). Quiet hours (local `HH:MM`–`HH:MM` in the
schedule's timezone, start inclusive, end exclusive) hold a `notify` until the window ends. Settings layer default, then per Agent, then per
schedule. Deferral and merge are durable: the occurrence stays pending, its stream record and run log persist, the hold state lives in
`attention_items`, and a restart asks again; occurrences record `suppressed` or `merged:<lead scheduledFor>` (a waiting one reads as `deferred`).
A merged result becomes final only when the lead's send is confirmed; if it fails, members return to waiting. Exempt, never paced: `needs_decision`,
`failed`, `uncertain` (including the loop block notice), anything a person asked for (a one-shot schedule, `run_in_background`, every ordinary
task), and task-page destinations. Continuous-task cycles are quiet in place already and have no other notify, so they are untouched; the twin
keeps its own behaviour. Each decision writes `attention.deferred`, `attention.suppressed` or `attention.merged` to the request trace.

How it is set (slice B follow-up): storage is unchanged (the control database's `attention_policies`, no registry or Agent-definition field, no
schema bump). A layer's setting is a partial patch; quiet hours may carry their own IANA `timezone` (absent: the schedule's own). The control
tools `get_attention_policy` (resolved policy, the layer each field came from, each layer's revision) and `set_attention_policy` (per Agent via
`ref`/`agentId`, or per schedule via `scheduleId`; named fields replace, `inherit` returns fields to the layer below) are direct, owner-scoped
writes whose previous fields are written back by the Change receipt's undo, compared against the layer revision like the other revisioned
setters. They are chat/app/MCP tools only: scheduled, delegated and shared runs have no control plane, and the Agent's own self tools expose no
setter. Other doors: `voxloom agent attention get|set` (operator CLI, alias `agents attention`) and the Console's 通知节奏 section in the Agent
settings and the schedule detail, which write through the same Changes path. See `docs/operators/attention-policy.md`.

### Delivery port (slice C, `src/accounts/personal-tools/delivery-port.ts`)

One contract for every adapter, as a projection: each mechanism keeps its own durable record, retry rules and fences, and nothing
on any wire changed. `DeliveryIntent { kind: progress | outcome | decision_request | notice, outcomeKind?, audience, idempotencyKey,
body, urgency, route }`; `DeliveryReceipt { state, providerReceipt?, attempts, resentAfterUnknown, at, reason? }`; `DeliveryPort
{ present, deliver, receipt, collect }`. States record what the channel can prove: **queued** (held, in flight, deferred, awaiting a
decision), **accepted** (the send returned success; not "delivered", not "read"), **uncertain** (a send may have happened and its
result is lost), **failed** (given up, nothing known to have reached the channel), **suppressed** (the host chose to send nothing).
`planDelivery` holds the rule table once: `silent` sends nothing and is recorded `suppressed`; `failed`, `uncertain` and
`needs_decision` (a `decision_request`) bypass pacing whatever the caller asks; only a proactive, unrequested `notify` is paced.

| Adapter | Mechanism projected | queued | uncertain | accepted | suppressed | failed |
|---|---|---|---|---|---|---|
| `channel` | ledger outbox row | queued, sending (fresh) | sending past the stale threshold; queued with `resent_after_unknown`; failed with `resent_after_unknown` | sent | (port keeps it) | failed |
| `group_reply` | registry `outbound` | pending, retry (never marked), processing (lease valid) | processing with an expired lease or `resent_after_unknown`; retry or dead with `resent_after_unknown` (a lost lease, or a send with no definite answer) | completed | (port keeps it) | dead |
| `task_card` | `stream_record` + `stream_tail` | no terminal yet, terminal unacked, fallback required, tail open | a terminal-version card send with no definite answer (`send_uncertain`, until a later send of that version is acknowledged), also while its fallback is pending or after the host gave up on the card; a tail or fallback chunk handed back after a crash or an unanswered send (`stream_tail.resent_after_unknown`) while open or failed | terminal acked and created, tail done, fallback sent (`resentAfterUnknown` when `unknown_sends` or a chunk marker is set) | not distinguishable (see below) | card not created, a failed tail chunk (neither marked unknown) |
| `schedule` | occurrence `delivery_outcome` | pending, deferred, send key set | `fallback:*send_uncertain*` | delivered | silent, suppressed, `merged:N` | other `fallback:*` |
| `twin` | `twin_drafts` + result facts | pending, awaiting_approval, sending | unknown | accepted, sent | rejected, cancelled, expired, `observed_without_reply` | failed, failed fact |
| `agent_api` | the task view | (no outcome yet: none) | none exists | any final or waiting status | outcomeKind `silent` | none exists |

`deliveryStatus(taskId, adapters)` is the one read-only answer to "did the result reach the channel": `suppressed` from any adapter wins
(the schedule and twin records know the host chose not to send; a card record cannot tell a silent end from a sent card), otherwise the
least proven state wins (uncertain, failed, queued, accepted). The Agent API run view carries it as the optional
`delivery: { state, resentAfterUnknown }` on a final or waiting run, only when the server wires the channel adapters.

Answers: `collect` is the single funnel for `reply`, `choice` and `decision`, returning `accepted | retry_later | conflict`. It adds no check:
token, revision and permission rules stay in the service entry points. A stale token or revision, a task not waiting, invalid input or
a missing task is a `conflict`; an unavailable service (the executor link not connected, the task not yet rehydrated) or an unknown failure is
`retry_later`. Wired through it today: the question-card consumer (choice), the channel answer path and the Workbench decision pass in the
coordinator, the A2A reply, and the Agent API reply and approval. Each keeps its own retry policy on `retry_later` (the consumer's bounded
window, the coordinator's five tries on `UNAVAILABLE`, the API's 503, A2A's "not accepting" status).

Edges that consult the rule table (`planResult` = `decideOutcomeKind` then `planDelivery`; behaviour and durable mechanisms unchanged, tests/delivery-rule-table.test.ts): the schedule hold in `stream-pump.ts` (`#scheduleHold`: silent, paced or send at once), the loop-cycle quiet branch in `channel-coordinator.ts`, the task-page schedule silent settle in `service.ts`, the twin's `NO_REPLY` branches in `digital-twin/delivery.ts`, and the pacing gate in `schedule-conversation.ts` (`pace` asks `planDelivery` before `decide`). `attention-policy.ts` `isAttentionExempt` is the pacing predicate `planDelivery` itself uses, so `decide` and the table cannot differ. The task view's `outcomeKind` uses the same vocabulary (`decideOutcomeKind`, `refineTwinOutcome`). `createDeliveryPort` itself is not wired at these edges: they are pulled by durable mechanisms (the pump tick, the dispatcher, `TwinDelivery`) that already own the record and the send, while `DeliveryPort.deliver` creates a new send through an adapter, and the twin and schedule adapters do not offer `deliver`. The port object remains the contract for adapters, receipts and `collect`; the decision is what is shared.

Still adapter-specific, by design: the retry and backoff rules of each mechanism; who sends (the pump, the dispatcher, `TwinDelivery`, the
client polling the view); `ack` and provider receipts the outbox does not store; and one gap stated rather than papered over. The Agent API view has no send to
lose, so `result.text` being process memory (lost on restart) is not a delivery state.

Unknown outcomes (slice C follow-up, ledger schema v23). A send "has no definite answer" when the request left the process and nothing
conclusive came back: DingTalk's OpenAPI client marks such an error (`outcomeUnknown`, copied onto `ChannelSendError`) for a transport
failure or timeout after dispatch, a 5xx, a 200 that cannot be read, and a message send answered 200 without a receipt. A call aborted before
dispatch (`DingTalkNotSentError`), a 429, a 4xx rejection and a permanent failure are definite and never marked. Policy unchanged: the send
is repeated (a lost answer is worse than a duplicate), but the fact is durable. Outbox: the row's `resent_after_unknown` is incremented by
the `retry` or final `failed` settle exactly as a stale release does, and the attempt record says `outcome_unknown` (the next attempt's detail
carries `resent_after_unknown_N`). Registry `outbound`: `retryOutbound` and `deadLetterOutbound` take the same flag. Task card: a
terminal-version send with no definite answer (including the pump's own send timeout) sets `stream_record.send_uncertain` and bumps
`unknown_sends`; a later acknowledged send of that version clears the flag; a tail or fallback chunk handed back after a crash or an unanswered
send raises `stream_tail.resent_after_unknown`, which survives the fallback's re-sync. Within one intake the
outbox keeps order, so a deferred row holds back later rows of that intake.

### Later

- (Done, see "Delivery port".) One delivery port shared by twin, channel, card and API adapters.
- Evidence for extracted memory facts: a quoted span that the host verifies is in the user's message.
- A minimal structure for the continuous-task checkpoint, aligned with the Runtime's existing summary slots.
- Prompt-cache measurement before any change to how instruction blocks are submitted.
- Digests or daily summaries of what pacing suppressed or merged (the first slice only suppresses, merges and defers; nothing summarises).
- Per-Agent pacing setting on the Agent definition itself (a registry column, revision snapshot, config CLI and control-tool field); it lives in `attention_policies` and is set through the pacing tools, CLI and Console (see Pacing policy).
- Pacing for the twin's own notices (they keep their trigger-message uniqueness) and for a continuous task's block notice if it ever becomes non-urgent.

## 6. Out of scope

- A generic `defer` protocol. The Runtime's wait model already covers more than it.
- Merging ledgers or adding a message broker.
- Extending the twin draft store into step continuation.
- "Delivered" and "read" delivery states.
- A separate "already told" system; it is derived from delivery records.

## 7. Acceptance scenarios

| Scenario | Must hold |
|---|---|
| Long answer, send fails or process exits mid-tail | Accepted chunks are known; the rest are sent after recovery; the answer is not resent whole |
| Continuous task, restart during a cycle | Task is blocked with a reason; the owner continues it from its checkpoint |
| Event loop stalls past the inbox lease | The re-claimed inbox produces no second visible effect; the stale completion is a no-op |
| Private-task ledger briefly unavailable | The message becomes a task once the ledger is back, exactly once |
| Question asked, overnight, restart in between | Task still waits; the answer continues the same run |
| Question never answered | Task ends at expiry with a clear reason |
| Recurring check, nothing changed | No message; when something changes, only the change is reported |
| Permission revoked while waiting | The answer is refused; the old approval grants nothing |
| A send whose result is lost, on any adapter that can lose one | Reported `uncertain`, never `accepted`; a later success is `accepted` with `resentAfterUnknown` (tests/delivery-adapters.test.ts: channel, group reply, twin, schedule) |
| A silent outcome | No send and a `suppressed` record, on every adapter (tests/delivery-port.test.ts, tests/delivery-adapters.test.ts) |
| An answer arrives while the task cannot be rehydrated yet | `retry_later`, not `conflict`; a bad token or revision is `conflict` (tests/delivery-port.test.ts) |
