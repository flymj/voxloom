# VoxLoom QCA remote delegate

**Author:** VoxLoom engineering

**Date:** 2026-09-03

**Status:** Proposed design

**Scope:** A third coding executor plane that delegates a durable task to a
pre-provisioned Qoder Cloud Agent, with conversation-visible attribution and a
durable delegation trace

This specification adds an executor plane. It does not change the approved
Agent-level foreground/background behavior from
`2026-08-27-coding-task-admission-and-execution-mode-design.md`, the Aerie
delivery contract from `2026-08-29-voxloom-aerie-coding-executor-design.md`, or
the public-path privacy rule that a local absolute path is never public content.

It does change the unified intake decision contract established in
`2026-08-30-unified-llm-intake-design.md`. That is the highest-risk element of
this design and is called out in section 10.

## 1. Summary

A VoxLoom Agent is the facade. It answers the user directly, or it delegates the
whole request to one other agent and reports that agent's answer back with
attribution. The set of possible delegates includes agents that do not run
locally: a `kind: "qca"` Agent is a local reference to a pre-provisioned Qoder
Cloud Agent that executes in a managed cloud sandbox.

A Qoder Cloud Agent has no channel of its own. It cannot be bound to a DingTalk
or Feishu conversation and it never speaks to a user directly. VoxLoom is the
transport, the authorization boundary, the task ledger, and the presentation
layer. This is the same relationship VoxLoom already has with Aerie, moved from
a local subprocess to a remote control plane.

Delegation is handoff, not fan-out. The facade Agent decides once, hands the
whole request over, and the delegate's result returns to the originating
conversation carrying the delegate's name.

## 2. Decisions

1. A delegate is selected per Agent, not per deployment. `VOXLOOM_CODING_EXECUTOR`
   remains a deployment-wide default for local execution; remote delegation is
   expressed on the Agent definition.
2. VoxLoom references pre-provisioned Qoder Cloud Agents. It never creates,
   updates, or archives a remote Agent, Environment, Skill, Memory Store, or
   Vault. Qoder Cloud Agents is the sole control plane for those resources.
3. A remote delegate task carries no repository. Repository materialization —
   Git reference, snapshot upload, or working-tree transfer — is out of scope.
4. A remote delegate task is an ordinary durable coding task. It reuses the
   existing lease, attempt lifecycle, cancellation, notification delivery, and
   public projection machinery without a parallel scheduler.
5. `QcaTaskExecutor` implements `CodingTaskExecutor` directly. It does not
   implement `CodingRuntimePort` and does not reuse `TaskRunner`.
6. Delegation is triggered by the existing unified intake decision. There is no
   second routing model call.
7. Remote delegation is available on every channel. Local Agent-to-Agent handoff
   remains Workbench-only and is untouched.
8. The delegate's identity is public content. The acknowledgement names it, the
   completion message is signed by it, and the generation metadata records it.
9. VoxLoom talks to Qoder Cloud Agents over HTTPS REST with a Personal Access
   Token. It does not proxy through the Qoder desktop MCP connector.
10. The remote agent version is pinned at admission, consistent with how VoxLoom
    freezes `agentRevision` and `agentSnapshotDigest` for local execution.

## 3. Platform facts and their evidence

Three tiers of evidence back this design. The distinction matters because the
executor is specified against direct REST, while the strongest evidence available
so far came through the Qoder desktop MCP connector.

### 3.1 Confirmed by a live session round-trip

Probe run 2026-09-03 against agent `agent_00o8tennlspa8gg24bn9` version 1 in
environment `env_00o8t90v62cxtaibrvv3`, session `sess_00oavddqqlxq8xzqrxqx`.

- The terminal state of one turn is `session.status_idle`, immediately preceded by
  `session.thread_status_idle` for the active thread.
- The final answer is carried by `agent.message`. `assistant.message` did not
  appear at all.
- The full event vocabulary observed for a two-tool turn:
  `session.status_running`, `session.thread_status_running`, `user.message`,
  `span.model_request_start`, `agent.thinking`, `agent.tool_use`,
  `span.model_request_end`, `agent.tool_result`, `agent.message`,
  `session.thread_status_idle`, `session.status_idle`.
- **Event order is record order, not timestamp order.** Many events in one turn
  share an identical `processed_at`, and `session.status_running` was listed
  before the `user.message` that caused it despite sharing a timestamp. Consuming
  by timestamp would reorder and duplicate. The `after_id` record cursor is
  mandatory, not a preference.
- `agent.tool_result.tool_use_id` references the `id` of the corresponding
  `agent.tool_use` event, so tool pairing is by event identifier. (Corrected
  2026-09-04: this field is flat on REST. The nested `payload.tool_use_id` form
  recorded here earlier is an artifact of the desktop MCP connector, which
  reshapes events; a side-by-side capture of one session through REST and
  through the connector settled it. See §3.3.)
- Session `metadata` round-trips unchanged through creation and through
  `get_session`, so it is a usable correlation channel for the VoxLoom `taskId`.
- The session record embeds a full snapshot of the agent it was created with —
  `version`, `system`, `model`, `tools`, `skills`, `mcp_servers`. (Corrected
  2026-09-04: this snapshot is *not* available to admission, which runs before
  `createSession` and therefore before any session exists. The authority digest
  records the pin admission does hold — remote agent id, pinned version, and
  environment — not an enumerated remote tool catalog.)
- `get_session` reports `usage.total_credits` and
  `stats.active_seconds` / `duration_seconds`. A trivial two-tool turn cost 6.93
  credits over 13.1 active seconds. Delegation has a directly measurable price.
- Outbound HTTPS works from the `Default` environment even though its networking
  is `{ type: "limited", allowed_hosts: [], allow_mcp_servers: false }`. Two
  independent external hosts returned 200 from `curl`. An empty `allowed_hosts`
  under `limited` is therefore not a deny-all, and no environment change is
  required for research-shaped delegation.
- The delegate's available tools include `WebSearch` and `WebFetch` alongside
  `Read`, `Grep`, `Glob`, `Write`, `Edit`, `Bash`, `browser_*`, and
  `DeliverArtifacts`. `allow_mcp_servers: false` removes MCP, not web access.

### 3.2 Read from the REST client source

Read 2026-09-03 from `shared/ts/qcaClient.ts` on `cloud-agents/qca-workshop`
master (`6de3244a`). This is the interface VoxLoom will speak, so it outranks the
connector schemas wherever the two disagree.

- **Base URL is `https://api.qoder.com/api/v1/cloud`**, overridable by
  `QODER_CLOUD_BASE_URL`. Authentication is `Authorization: Bearer <pat>` with
  `Content-Type: application/json`. A 401 means the token is expired or revoked.
- **Collection responses are `{ data: [...] }`.** The connector's
  `{ items, first_id, last_id, has_more }` is a reshaping and does not exist on
  REST. Any contract written against `items` is wrong.
- **Error responses are `{ request_id, error: { type, message } }`.** Both the
  message and the request id are server-generated and safe to surface; they are
  what an operator needs to file a report.
- `POST /sessions` takes `agent` as a **plain agent id string**, plus optional
  `environment_id`, `title`, `resources`, `vault_ids`. The field is `agent`, not
  `agent_id`.
- `POST /sessions/{id}/events` takes
  `{ events: [{ type: "user.message", content: [{ type: "text", text }] }] }`.
  A bare string is rejected with 400.
- `GET /sessions/{id}/events` takes `limit`, `order` (`asc` by default) and
  `after_id`. `GET /sessions/{id}/events/stream` is the SSE form.
- `POST /sessions/{id}/cancel` cancels. `/archive` and `DELETE` also exist.
- `GET /environments` and `GET /models` exist and are cheap readiness probes.
- A session is created `idle`; it does nothing until a `user.message` arrives.
- **A turn ends on any of three event names**, not one:
  `session.status_idle`, `session.status_terminated`, `session.error`.
- **SSE framing requires deliberate handling.** Every event carries an `event:`
  name, so a generic `onmessage` receives nothing. Lines beginning with `:` are
  comments used for keep-alive. A blank line terminates an event. Multiple
  `data:` lines join with a newline. `event: heartbeat` with `data: {}` is
  emitted as a real event and the consumer must ignore it. When `event:` is
  absent, fall back to `data.type`.
- Agent updates are `POST /agents/{id}` carrying the current `version`, and a
  stale version returns 409.

### 3.3 Corrections this forced

Three earlier claims in this document came from the connector and are wrong for
REST. They are recorded rather than deleted so the reasoning stays auditable.

- The collection envelope. See above.
- **The nested event `payload`.** REST puts every content-bearing field flat
  beside a four-key envelope (`id`, `type`, `processed_at`,
  `session_thread_id`); only the desktop MCP connector gathers them under
  `payload`. This one cost real debugging time: `src/qca/wire.ts` parsed the
  connector shape and its test fakes were written from the same wrong
  assumption, so the whole suite stayed green while a live delegated turn
  returned an empty answer. Fixed in `0908a59` against verbatim captured
  bodies from both REST and the SSE stream.
- **Agent version pinning: downgraded, then restored by the live probe.** Section 2
  decision 10 and section 6.2 assume a session can be pinned to a concrete agent
  version. Because the REST client in the workshop repository sends `agent` as a
  plain string, this document briefly downgraded the guarantee to post-hoc
  detection. **That downgrade was wrong and is withdrawn** — see section 3.4, where
  a live request establishes that REST accepts the object form and enforces the
  version. `QcaClient.createSession` currently implements the weaker detection
  form; Plan 2 replaces it with a real pin.

### 3.4 The three gating questions, answered live

Observed 2026-09-03 against `https://api.qoder.com/api/v1/cloud` with a real PAT,
using `scripts/qca-probe.ts`. These were the questions blocking Plan 2.

**V1 — the object form of `agent` is accepted and its `version` is enforced.**
`POST /sessions` with `agent: { id, type: "agent", version: 1 }` returned `200`
and echoed `agent.version: 1`. Acceptance alone proves nothing, since sending the
current version is indistinguishable from the field being ignored, so the same
request was repeated with `version: 99999`. It returned `404`:

```json
{"error":{"message":"Agent 'agent_00o8tennlspa8gg24bn9' was not found.",
  "type":"not_found_error"},"request_id":"…","type":"error"}
```

The version participates in agent resolution — a wrong version means the pair does
not exist. **Pinning is real.** Decision 10 stands as originally written, and this
also confirms the error envelope shape `{ request_id, error: { type, message } }`.

**V2 — `metadata` is accepted and survives a read-back.** A session created with
`metadata: { voxloom_task_id: "vox-probe-…" }` returned that object on create and
on both `GET /sessions/{id}` and the collection listing. Correlation from a remote
session back to a local task can therefore ride `metadata`, and does not need to
fall back to the session `title`.

**V3 — there is no cursor resume; the stream is live-only.** Reopening
`GET /sessions/{id}/events/stream?after_id=…` on a session whose turn had finished
delivered zero bytes until the idle timeout fired. A control run without
`after_id` behaved identically, so the parameter is not the cause: the endpoint
replays nothing and emits no keep-alive once a session is idle. **Recovery after a
disconnect must poll `GET /sessions/{id}/events?after_id=`**, which is verified
working (8 events read back from a completed turn).

Two incidental findings, both load-bearing:

- **SSE frames carry no `event:` name.** Every frame in a live turn arrived with
  the field absent, so the fallback to `data.type` is not defensive — it is the
  only way the frames parse at all.
- **The subscribe-then-send order is mandatory.** Subscribing first and then
  posting the message delivered all 8 events including the turn-end
  `session.status_idle` in 3.8s. Because the stream is live-only, sending first and
  subscribing after races the turn and can miss it entirely. `QcaTaskExecutor`
  must open the stream before posting.

## 4. Architecture

Remote delegation adds an executor plane. It adds no channel, no scheduler, and
no conversation subject.

```
DingTalk / Feishu / Workbench
        |
        v
    Dispatcher --> IntakeRouter --> unified intake decision
                                      |-- sync_answer      --> assistant
                                      |-- coding           --> runtime | aerie
                                      '-- remote_delegate  --> qca
                                                                |
                                                                v
                                                    CodingTaskScheduler
                                                                |
                                                                v
                                                  CodingTaskExecutorRouter
                                                                |
                                                                v
                                                      QcaTaskExecutor
                                                                |
                                                       HTTPS REST + PAT
                                                                |
                                                                v
                                                   Qoder Cloud Agents
```

`TaskRunner` is not on this path. Its first hundred lines exist to prove that
local repository authority has not changed since admission: it re-resolves
`workspace.rootPath` through `realpathSync`, compares the digest against the
frozen `codingWorkspaceRootDigest`, and validates the frozen
`CodingPermissionSnapshot` and `CodingTaskSpec`. None of that has meaning for a
task that carries no repository.

Aerie was correctly introduced as a `CodingRuntimePort` because Aerie, like the
embedded Runtime, executes inside a local repository and needs exactly those
guarantees. A remote delegate does not, so it attaches one seam higher, at
`CodingTaskExecutor`. Forcing it into `TaskRunner` would require either relaxing
the local authority checks — unacceptable, because it weakens local tasks — or
threading `executorKind === "qca"` branches through a file that is already 767
lines long.

## 5. Components

New directory `src/qca/`:

| File | Responsibility |
| --- | --- |
| `qca-client.ts` | HTTPS transport. Create session, send events, read the event stream or poll by cursor, cancel session, probe agent and environment. Knows nothing about VoxLoom. |
| `qca-event-mapping.ts` | Maps platform session events to `RuntimeOutputEvent`, extracts the final `agent.message` text, and classifies terminal state. |
| `qca-task-executor.ts` | `implements CodingTaskExecutor`. Creates or resumes a session, records the delegate identity, submits the request, consumes events, produces `CodingTaskExecutionOutcome`, and cancels on request. |
| `remote-agent.ts` | Validation rules for `kind: "qca"` Agents. |
| `readiness.ts` | Strict readiness probe used by `voxloom doctor` and by service startup. |

`qca-client.ts` owns retry classification and nothing else about policy. It
raises a typed error carrying `retryable: boolean`; the executor maps that onto
the scheduler's existing lease and `attemptCount` behavior.

## 6. Data model changes

### 6.1 Agent definition

`agentCreateObjectSchema` in `src/domain.ts` gains:

- `kind: "local" | "qca"`, defaulting to `"local"`.
- `qcaAgentId: string`, required and matching `^agent_[A-Za-z0-9_-]{1,120}$` when
  `kind` is `"qca"`, otherwise the empty string.
- `qcaEnvironmentId: string`, required and matching `^env_[A-Za-z0-9_-]{1,120}$`
  when `kind` is `"qca"`, otherwise the empty string.

A `kind: "qca"` Agent must satisfy two additional rules enforced in
`remote-agent.ts` and applied at the registry boundary:

- It cannot be the `agentId` of a `ConversationInstallation`, and it cannot be a
  connection's `defaultAgentId`. A remote agent has no channel and must never
  become a conversation's facade.
- Its `capabilityPacks`, `codingExecutionMode`, `knowloomKbs`, and `dreamTime`
  are inert. Instructions and model are owned by the remote platform, so
  `instructions` and `modelId` are recorded for display and roster purposes only
  and are never sent to the platform.

### 6.2 Task record

`CodingTaskRecord` in `src/coding/task-model.ts`:

- `executorKind` becomes `"runtime" | "aerie" | "qca"`.
- New field `delegate: CodingTaskDelegate | null`.

```ts
export interface CodingTaskDelegate {
  agentId: string;          // the VoxLoom kind:"qca" Agent
  displayName: string;      // public attribution
  agentRevision: number;    // VoxLoom-side revision, frozen at admission
  qcaAgentId: string;       // agent_*
  qcaAgentVersion: number;  // pinned; 0 is not accepted
  qcaEnvironmentId: string; // env_*
  qcaSessionId: string;     // sess_*, empty until the session exists
}
```

`qcaAgentVersion` is a concrete version number, never zero. The platform treats
an omitted or zero version as "latest active", which would let a remote Agent
change underneath a running task — the exact drift VoxLoom prevents locally by
freezing `agentRevision` and `agentSnapshotDigest`. Admission therefore resolves
the current active version from the readiness probe's agent lookup and records
it. A task pinned to a version that the platform later archives fails its
attempt with a terminal error rather than silently running a different agent.

`delegate` is added to `CodingTaskMutablePatch`, but the transition is
constrained: the patch is accepted only when it changes `qcaSessionId` from the
empty string to a `sess_*` identifier and leaves every other field byte-identical
to the admitted value. Any other delegate patch is rejected. This keeps the
delegate identity as frozen as the rest of the authority snapshot while still
allowing the one field that cannot be known until the remote session exists.

`CodingTaskAttempt.executorKind` in `src/coding/task-attempt-model.ts` widens the
same way.

For a `qca` task, `codingWorkspaceId`, `codingWorkspaceRevision`, and
`codingWorkspaceRootDigest` are the empty string, zero, and the empty string.
The declared types do not change. This is a deliberately weak constraint:
passing a workspace to a remote task is silently ignored rather than rejected at
compile time. Tightening it into a discriminated union
(`{ kind: "local", ... } | { kind: "remote" }`) would require a storage-layer
migration across every existing local read and write path, and is recorded here
as a follow-up to revisit when a second repository-less executor appears.

### 6.3 Domain event

`CodingDomainEvent` in `src/coding/coding-events.ts` gains
`CodingTaskDelegated`:

```ts
export interface CodingTaskDelegatedV1 {
  taskId: string;
  attemptId: string;
  delegateAgentId: string;
  delegateDisplayName: string;
  qcaAgentId: string;
  qcaAgentVersion: number;
  qcaEnvironmentId: string;
  qcaSessionId: string;
  delegatedAt: number;
}
```

The event type is added to `CODING_EVENT_TYPES`.

## 7. Intake decision contract

`UnifiedIntakeDecision` gains a third route, `remote_delegate`, carrying the
target Agent identifier and the existing task brief. `UnifiedIntakeInput` gains a
roster of eligible delegates:

```ts
remoteDelegates?: ReadonlyArray<{
  agentId: string;
  displayName: string;
  summary: string;   // sanitized, truncated instructions
}>;
```

The roster is built from enabled `kind: "qca"` Agents. When it is empty the field
is omitted, the prompt says nothing about delegation, and the router degrades a
`remote_delegate` decision exactly as it degrades one naming an unknown Agent.
The rejection is not in the zod schema: `parseUnifiedIntakeDecision` has no
roster to consult, and a rejection inside `DurableIntakeService.resolve` would
classify as `invalid_contract` and record a terminal `IntakeDecisionFailed`
event, punishing a user for a deployment configuration. A deployment with no
remote agents therefore sees no behavioral change beyond a schema widening.

`IntakeRoute` in `src/dispatch/intake-router.ts` does **not** gain a variant. A
delegated route returns the existing `coding` variant, whose `task` is a
`CodingTaskRecord` and therefore already carries `delegate`. Three reasons:
`route.kind` is read at five dispatcher sites (`dispatcher.ts:672`, `:674`,
`:679`, `:682`, `:826`), all inside the inverted `!== "assistant"` guard opened
at `:672`, so a new variant falls through to the clarification/refusal streaming
path at `:826` unless every one of them is widened; `route.kind` is persisted
verbatim as `conversation_messages.message_type` at `:679`, so a new variant also
invents a stored value; and the dispatcher needs no new plumbing to know a route
was delegated, because it can read `route.task.delegate`. Two guards apply:

- A `remote_delegate` decision naming an unknown, disabled, or non-`qca` Agent
  degrades to the route the decision would otherwise have taken — `assistant`
  when the facade Agent grants the assistant pack, otherwise a clarification.
  A hallucinated delegate identifier never fails a user request.
- `requiresWrite` is forced to `false`. A remote delegate has no repository, so
  write authority is meaningless and must not be recorded as granted.

Existing tolerance for fenced and conversational model output (commit `28563c3`)
covers the new route without change.

### 7.1 Capability asymmetry the router must respect

Commit `eb11421` gave both local executors a KnowLoom tool surface —
`knowloomMcpUrl` is threaded into `src/runtime/runtime-host.ts` and
`src/aerie/aerie-coding-runtime.ts`. A remote delegate has no equivalent: the
probe in section 3.1 confirmed the environment runs with
`allow_mcp_servers: false`, and VoxLoom does not manage remote environments.

So delegation is not a neutral change of venue. It trades the team knowledge base
for a cloud sandbox. A delegate can read the public web and run shell commands
but cannot consult anything VoxLoom knows. A question answerable from the bound
knowledge bases is answered better locally, and delegating it is a downgrade
dressed as scale.

The intake prompt must therefore describe a delegate as remote execution without
access to team knowledge, not as a more capable assistant. When a request needs
both bound knowledge and remote execution, the correct decision is the local
route; splitting the work across both is fan-out and is out of scope.

## 8. Attribution and trace

Both the storage for attribution and the storage for trace already exist. This
design connects identity to them; it adds no new table.

**Attribution** lands in three places:

1. The acknowledgement. `renderCodingTaskAcknowledgement` in
   `src/dispatch/task-admission-service.ts` currently emits the first person:
   `好，我去处理：…`. When a task has a delegate, that sentence is false. A
   delegated task instead says who was asked, naming the delegate.
2. The completion message. `groupCompletionContent` and
   `directCompletionContent` in `src/coding/notification-service.ts` currently
   name only the requester. A delegated task's completion names the delegate as
   the source of the answer.
3. The card metadata. `codingTaskGenerationMeta` currently reports model and
   elapsed time. For a delegated task it also reports the delegate. This footer
   already answers "where did this content come from", which is exactly the
   question attribution answers.

`executorKind` and `executorIdentity` are not used for attribution. They are
technical identifiers — the literal `"runtime"`, or an Aerie data-directory
identity hash — and neither is fit to show a user.

**Trace** lands in two places:

1. Conversation messages. `conversation_messages` already carries `actorId` and
   `actorDisplayName`, and `retainAnnouncementMessage` already uses them to
   record an Agent identity. The acknowledgement is retained under the facade
   Agent's identity; the result is retained under the delegate's identity. The
   conversation history therefore carries both identities for one task, readable
   by `conversationContext` and by the dream distillation pass without any new
   query.

   Two corrections to the shape of that chain, established by observing a real
   delegated run during implementation. The retained rows are three
   `coding_context` entries — accepted under the facade, terminal under the
   facade, result under the delegate — not a facade → delegate → facade
   alternation. And the terminal and result rows share a `recordedAt`, so they
   tie-break on a random `message_id` and their relative order is not stable
   across two runs of the same healthy task. The accepted row is written at
   admission and so is genuinely first, but `gate:qca:live` proves less than
   that: it compares first-occurrence actor ids, `indexOf(facade) <
   indexOf(delegate)`. Both the accepted and the terminal row carry the facade's
   actor id, so the check also passes on a chain ordered terminal → accepted →
   delegate. It establishes that the facade appears before the delegate, not
   that any particular facade row is earliest. A reader of the chain must scope
   it to one task's rows:
   `listConversationMessages` is workspace-wide, so on any installation that has
   run a coding task before, unrelated rows alone would otherwise show both
   identities in a plausible order.
2. The domain event ledger. `CodingTaskDelegated` records the remote session
   identifier, so a task can be correlated back to the platform side. The
   platform side is correlated forward through session `metadata`, which carries
   the VoxLoom `taskId`, `installationId`, and `attemptId`.

   **Open gap, not closed by this design's implementation.** The shipped executor
   writes one of the three:

   ```ts
   metadata: { voxloom_task_id: task.taskId },
   ```

   at `src/qca/qca-task-executor.ts:141`. Widening it is a change to the executor
   surface that an earlier phase built and reviewed, not to the conversational
   entry point, so it is recorded here rather than fixed in passing. Until it
   lands, a platform-side session can be correlated to a VoxLoom task but not to
   a specific attempt or installation.

Intermediate remote progress is not broadcast. The group sees the
acknowledgement and the signed result. Relaying remote tool activity would add a
new disclosure surface — remote tool arguments would have to pass
`PublicPathPolicy` — for a channel whose purpose is conclusions rather than logs.

The `coding_task` event stream has no read path outside the process today, and
this design does not add one.

## 9. Execution flow

1. A user addresses the facade Agent in a group.
2. `IntakeRouter.route` calls the unified intake decision with the remote
   delegate roster and receives `remote_delegate` with a target and a brief.
3. `CodingTaskService` admits a task with `executorKind: "qca"`, a fully frozen
   `delegate` except `qcaSessionId`, empty workspace fields, and
   `requiresWrite: false`. The version pin comes from
   one `listAgents` + `listEnvironments` probe the router runs only when the
   model actually delegates, so no probe latency lands on the intake path of
   every inbound message. A probe that fails, or that does not list the
   referenced agent or environment, degrades per section 7's first guard rather
   than reaching admission at all.
4. The acknowledgement is delivered and retained under the facade Agent's
   identity.
5. `CodingTaskScheduler` claims the task and `CodingTaskExecutorRouter` selects
   the `qca` binding.
6. `QcaTaskExecutor` creates a session pinned to `qcaAgentVersion` in
   `qcaEnvironmentId`, with `metadata` carrying `taskId`, `installationId`, and
   `attemptId` — see the open gap in section 8: only `taskId` ships today. It
   patches `delegate.qcaSessionId` and appends
   `CodingTaskDelegated` before submitting any input, so a crash between session
   creation and input submission is recoverable rather than orphaning a sandbox.
7. It submits one `user.message` whose content is a single text block built from
   the task brief.
8. It consumes session events until a terminal state, forwarding mapped
   `RuntimeOutputEvent`s to `onPublicOutput`.
9. It returns an outcome. `integrationState` is `"completed"`: there is no local
   repository, so there is nothing to integrate. Evidence and artifacts come only
   from what the remote agent stated in its answer; nothing is synthesized.
10. The completion message is delivered with the delegate's signature. Retained
    history is a separate artefact: the result context row that
    `retainCodingTaskResultContext` writes, which `codingTaskResultActor`
    attributes to the delegate rather than to the facade.

## 10. Failure handling

**Transport and platform errors.** `qca-client.ts` classifies HTTP 429 and 5xx,
connection failures, and stream interruptions as retryable, and 4xx other than
429 as terminal. Retryable failures propagate to the scheduler, which already
owns lease expiry and `attemptCount`.

**Expired or revoked token.** Terminal for the attempt, and the readiness probe
reports it so `voxloom doctor` explains the cause rather than surfacing a bare
authorization failure.

**Interrupted event consumption.** The executor resumes from the last consumed
record cursor. It never resubmits the `user.message`; the persisted
`qcaSessionId` is the idempotency anchor.

**Process restart.** A claimed task whose `delegate.qcaSessionId` is non-empty
resumes by reading events. It does not create a second session. A claimed task
whose `qcaSessionId` is empty may safely create one, because step 6 orders
persistence before input submission.

**Cancellation.** `cancel` cancels the remote session, which stops the agent and
releases the sandbox. Because the platform guarantees this, VoxLoom reports
cancellation as cancellation and does not hedge.

**Missing remote resources.** A remote agent or environment that has been
archived on the platform fails the readiness probe. Affected `kind: "qca"`
Agents are reported as unavailable and admission refuses to delegate to them, so
no task is created that cannot run.

**Highest risk.** The unified intake decision is the main path for every message
in every conversation. It was completed recently and has needed three follow-up
fixes (`28563c3`, `79ea66a`, `d0a7f20`). Adding a route touches the prompt, the
schema, and the parser. The mitigation is that the roster is absent when no
remote agents exist, which keeps the new route unreachable for deployments that
do not use it; and that the full existing intake test suite must pass unchanged
before the new route is exercised.

## 11. Configuration

- `VOXLOOM_QCA_ENDPOINT` — REST base URL. Absent disables the plane. Validated at
  the config boundary: it must parse as an https URL with a host, and must carry
  no userinfo, query or fragment — it is a base that later code joins paths onto,
  and a password embedded in the URL would reach operator-visible output.
- `VOXLOOM_QCA_PAT` — Personal Access Token, read through
  `src/secrets/credential-store.ts` and included in `redactionSecrets()`, so
  exact-value redaction covers it wherever that list is consumed.

Absent configuration is not an error. A deployment with no remote agents and no
endpoint behaves exactly as it does today; the remote plane reports as unused,
contributes no issue, and leaves the `doctor` verdict unchanged.

### 11.1 Two redaction trade-offs accepted during implementation

Both were decided while building the client and would otherwise survive only in
commit messages.

**Diagnostic text is shortened in order to close a leak.** The client's error
detail passes through the shared `redactSensitiveText`. That closed a real leak: a
server message carrying the token with no `Bearer` prefix — for instance
`token pat_… is invalid` — previously reached `QcaClientError.message` verbatim.
The cost is that the shared function's label rule also consumes the word following
a sensitive label, so the most common 401 renders as
`personal access token [REDACTED]` instead of `… is invalid`. Recovering the full
sentence means changing `redactSensitiveText` itself, which also serves the
DingTalk, Feishu, announcement and public-path callers. A narrower regex local to
the QCA client is not the answer — that is exactly the weaker duplicate that
caused the leak.

**`doctor` has no second line of defence for this token.** `doctor`'s final
`redact` is seeded only from `connectionReadiness.redactionValues`, which does not
include the QCA PAT. The token stays out of `doctor` output purely because
`QcaReadinessReport` accepts nothing but booleans, counts, agent summaries and
already-redacted issue strings. That holds today and a test pins it, but if the
report ever gains a field that echoes request context, nothing else would catch
it. Adding `credentials.redactionSecrets()` — which already contains the PAT — to
`diagnosticSecrets` would close the gap.

## 12. Testing

Unit, against recorded platform payloads:

- `qca-event-mapping`, against the probe sequence from section 3.1 committed as a
  fixture: `session.status_idle` is the only terminal signal;
  `session.thread_status_idle`, `span.model_request_start`,
  `span.model_request_end`, and `agent.thinking` are consumed without being
  mistaken for output or termination; the final answer is taken from
  `agent.message` even when an `assistant.message` is also present; events sharing
  one `processed_at` retain record order; and `agent.tool_result` pairs to
  `agent.tool_use` by event identifier.
- `qca-client`: retry classification per status code, and cursor-resumed reads.
- `remote-agent`: a `kind: "qca"` Agent cannot be an installation's `agentId` or
  a connection's `defaultAgentId`; a `kind: "qca"` Agent without a valid
  `qcaAgentId` or `qcaEnvironmentId` is rejected.
- Delegate freezing: admission records a concrete non-zero `qcaAgentVersion`; the
  constrained `delegate` patch accepts filling `qcaSessionId` once and rejects a
  second write, a change to any other delegate field, and a reset to empty.
- `executor-router`: each of the three bindings resolves and validates identity,
  and an unrecognized `executorKind` throws. The last case is new behavior —
  today anything that is not `"runtime"` falls through to the Aerie binding.
- Intake: `remote_delegate` parses from clean, fenced, and conversational output;
  an unknown delegate degrades rather than failing; `requiresWrite` is forced
  false; an empty roster is indistinguishable from no roster at all and degrades
  at the router rather than being rejected in the schema.
- Presentation: acknowledgement and both completion renderers, with and without
  a delegate, asserting the delegate name is present when it should be and the
  existing local wording is byte-identical when it should not.

End to end, as a new `gate:qca:live` following the pattern in
`scripts/live-coding-protocol-gate.ts`. Against a real token and a real remote
agent it must observe: two conversation-visible messages, both actually
delivered rather than merely queued; the delegate named in the acknowledgement
and signing the completion; both identities present in the task's own retained
`coding_context` rows, scoped by `taskId` so unrelated history cannot satisfy the
check, with the facade's actor id appearing before the delegate's; a
`CodingTaskDelegated` event whose session identifier agrees with the persisted
record and carries a real `sess_*`; and a persisted `delegate.qcaSessionId`.

`bun run verify` must pass. The live gate is not part of `verify`, but not
because running it consumes platform quota — it makes no network call and reads
no credential, so running it is free. The quota is consumed in producing the
state it inspects: one delegated task has to have run to completion against a
real remote agent, and no test environment has a pre-provisioned agent to point
at. Operator instructions, including which receipt fields are informational
rather than independent evidence, are in
`docs/verification/live-qca-delegate-gate.md`. Running the gate against a real
token is a manual step and remains outstanding.

## 13. Out of scope

- Repository materialization. Session resources do support a repository mount,
  but the platform's checkout selector accepts a branch name only, not a commit
  identifier — so a future Git-reference phase cannot pin an immutable revision
  through that field and will need its own design.
- Fan-out and aggregation. One delegate per task.
- Multi-level delegation. A delegate does not re-delegate.
- Local Agent-to-Agent handoff on DingTalk and Feishu. It stays Workbench-only.
- Provisioning remote Agents, Environments, Skills, Memory Stores, or Vaults
  from VoxLoom.
- Webhook delivery. VoxLoom has no public ingress; it reads the event stream and
  resumes by cursor.
- Remote progress relay into the conversation.
- A read path for the `coding_task` event stream.
- Deployments, schedules, and batch execution on the platform.
