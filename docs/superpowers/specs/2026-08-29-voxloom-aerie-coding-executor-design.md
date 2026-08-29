# VoxLoom Aerie coding executor and public-path privacy

**Author:** VoxLoom engineering

**Date:** 2026-08-29

**Status:** Approved design

**Scope:** Unified Aerie CLI delivery, repository-aware task delegation,
durable task lifecycle, and prevention of local code-path disclosure

This specification supersedes the routing rule in
`2026-08-27-coding-task-admission-and-execution-mode-design.md` that kept
read-only repository planning, review, and diagnosis in the ordinary assistant
lane. The approved Agent-level foreground/background execution behavior from
that design remains unchanged.

## 1. Summary

VoxLoom will stop executing repository-aware work through its embedded
`agent-core` adapter. Every request that requires inspecting, explaining,
reviewing, planning, changing, testing, committing, or otherwise operating on
a registered codebase will be delegated to Aerie through a portable unified
`aerie` executable and its versioned JSONL contract.

Ordinary knowledge questions remain foreground VoxLoom answers. Repository-
aware work becomes a durable `CodingTask`; the Agent's existing
`codingExecutionMode` still decides whether VoxLoom waits in the source
conversation or acknowledges the task and finishes it in the background.
Read-only coding tasks use Aerie's read-only authority. Write-required tasks
use controlled write authority and a Runtime-managed worktree.

The repository root is private execution authority. It may be supplied as the
child process working directory, but it must never enter a Channel message.
Task acknowledgements, live progress, completions, errors, and conversation
memory use a separate public projection containing only the configured project
display name, relative paths, durable task identifiers, and sanitized results.

## 2. Decisions

1. VoxLoom invokes Aerie as a subprocess; it does not link Aerie's Runtime
   Client or `agent-core` into the service process.
2. `aerie` is one compiled executable with the TypeScript Runtime and
   `aerie.coding` pack statically linked. The bundled transport defaults to
   in-process.
3. `aerie/cli` gains authoritative `bun run build` and
   `bun run install:local` commands. Local installation produces
   `~/.local/bin/aerie` unless an explicit destination is supplied.
4. VoxLoom sends prompts on standard input and consumes only the documented
   JSONL output contract. Prompts, credentials, repository roots, and other
   sensitive inputs are not placed in process arguments.
5. Aerie owns all repository reads and writes. VoxLoom owns admission,
   scheduling, Channel delivery, public presentation, and conversation-memory
   projection.
6. A local absolute path is never public task content, even if it appears in
   the user's original request, an Aerie event, a model answer, a tool error,
   an artifact, or a worktree receipt.
7. Existing embedded Runtime execution remains only as an operator-selected
   rollback backend. A task snapshots its executor kind and never changes
   executor during retry or resume.
8. VoxLoom is the only long-term conversation and user-memory authority. An
   Aerie session belongs to one CodingTask and contributes only a sanitized
   terminal context record back to the main Agent; Aerie transcripts and
   implicit session history are never treated as user memory.

Consequently, the foreground assistant no longer performs a separate
repository `codeEvidence` read through its embedded RuntimeHost. If answering
requires repository inspection, the request is a CodingTask and Aerie performs
that inspection. RuntimeHost remains the main Agent's conversation, intent,
and knowledge-observation engine.

## 3. Current state and gaps

### 3.1 Aerie

The repository already contains the important implementation seams:

- `scripts/build-cli-unified.mjs` compiles `cli/src/main.tsx` and the Runtime
  worker into one executable and stamps the in-process transport;
- `aerie run` and `aerie resume` share the same Runtime, Task Pack, durable
  sessions, checkpoints, completion gates, worktrees, and evidence model as
  `aerie-tui`;
- `aerie run --jsonl` emits versioned events and one terminal result; and
- the CLI contract distinguishes completed, waiting, partial, failed,
  unavailable, path-blocked, and cancelled outcomes with stable exit codes.

The existing unified CLI build is still a development seam. `cli/package.json`
does not expose it as `build`, there is no CLI `install:local`, the TUI smoke
cannot validate a CLI artifact, cancellation has no headless command, and the
headless run command does not expose a caller-owned submission identity.

### 3.2 VoxLoom

VoxLoom already has durable CodingTask admission, leases, foreground and
background execution, cancellation, terminal notification effects, and Agent-
level execution mode. Its current runner calls `agent-core` directly and then
maps every non-completed Runtime result to failure.

That boundary causes four product problems:

- VoxLoom duplicates Aerie's coding host responsibilities and can drift from
  Aerie's intent, completion, evidence, and recovery behavior;
- read-only repository work may remain in the ordinary assistant lane instead
  of using Aerie's repository tools;
- a background task's state is not projected back into the foreground
  conversation, so follow-ups such as “why did it fail?” lack the referent; and
- raw task results and errors can be rendered directly into group or direct
  messages, exposing repository roots and other local paths.

## 4. Goals

- Give VoxLoom the same repository-aware capability as Aerie without embedding
  Aerie internals in VoxLoom.
- Delegate code reading, search, explanation, review, planning, implementation,
  debugging, verification, commit, and integration operations to Aerie.
- Preserve the existing knowledge-question foreground experience.
- Preserve Agent-level foreground/background coding execution.
- Make submission, restart recovery, resume, cancellation, and result delivery
  idempotent across VoxLoom and child-process failures.
- Preserve Aerie's waiting and partial states instead of reporting them as
  generic failures.
- Ensure no Channel-visible assistant or coding content contains a registered
  repository or worktree absolute path.
- Make the completed task visible to later conversation turns through a compact
  sanitized context record.
- Produce a locally installable unified CLI with an isolated Runtime smoke test.

## 5. Non-goals

- Replacing VoxLoom's Channel adapters, scheduler, or Agent configuration model.
- Letting Aerie send DingTalk or Feishu messages directly.
- Exposing Aerie tool logs, private reasoning, credentials, Runtime capability
  tokens, or raw filesystem receipts to users.
- Making arbitrary non-coding work asynchronous.
- Allowing a task retry to switch from Aerie to the legacy Runtime executor.
- Disclosing absolute paths merely because the requester supplied one first.
- Hiding repository roots from trusted operators, local diagnostics, or the
  process working-directory mechanism. The boundary is public conversation
  content, not internal execution authority.

## 6. Product routing

VoxLoom keeps one intake distinction: ordinary knowledge versus repository-
aware coding work.

```text
inbound message
  |
  +-- ordinary knowledge / conversation
  |     -> VoxLoom foreground assistant
  |
  +-- repository-aware request
        -> durable CodingTask
        -> Aerie executor
             |
             +-- read-only: inspect / explain / review / plan
             |
             +-- controlled write: implement / debug / simplify / commit
```

A coding intent no longer requires `requiresWrite=true` to enter CodingTask
admission. `requiresWrite` selects Aerie authority and worktree behavior:

| Intent result | Executor behavior |
|---|---|
| assistant / knowledge | Existing VoxLoom foreground answer |
| coding + read-only | Aerie read-only task, no write enablement or worktree |
| coding + write-required | Aerie controlled-write task in an isolated worktree |

Intent resolution must use the current model-backed/pack-backed contract. The
legacy keyword classifier is not an admission authority. A low-confidence or
ambiguous result asks one clarification question rather than guessing a
repository or widening authority.

## 7. Unified Aerie CLI delivery

### 7.1 Commands

`aerie/cli/package.json` exposes:

```json
{
  "scripts": {
    "build": "bun ../scripts/build-cli-unified.mjs dist/aerie",
    "build:unified": "bun ../scripts/build-cli-unified.mjs dist/aerie",
    "install:local": "bun run build && bun run install-local.ts"
  }
}
```

The installer:

1. requires the pinned Bun version;
2. builds `cli/dist/aerie` with the in-process Runtime stamp;
3. copies the candidate atomically to `~/.local/bin/aerie` or an explicit
   `--bin`/`AERIE_CLI_INSTALL_PATH` destination;
4. preserves executable permissions and performs platform signature checks;
5. runs the CLI-specific unified smoke against the installed candidate; and
6. leaves the previous installed binary intact if any verification fails.

`install:local` is local-only. Family-channel publication remains a separate,
explicit release operation rather than a side effect of a developer install.

### 7.2 Unified smoke

The CLI smoke copies the candidate to a fresh temporary directory, clears
external Runtime and Pack escape hatches, uses a fresh Runtime data directory,
and checks:

- the executable starts without Bun, source checkout, or existing daemon
  discovery;
- transport is `in-process`;
- Runtime version/build identity, coding contract, `aerie.coding` pack ID, and
  pack digest are valid;
- the same candidate and data directory produce stable non-secret activation
  and data identities;
- `version --json`, presentation smoke, and an empty `session list --json`
  satisfy their schemas; and
- output does not contain credentials, capability tokens, the source checkout,
  or the temporary repository root.

### 7.3 Machine bridge additions

The headless CLI adds only the surfaces required for a reliable host:

- `aerie session create --model ID --approval-mode MODE [--worktree=auto]
  --json` creates an isolated session and returns its durable session ID;
- `aerie run --session SESSION_ID --client-request-id ID` forwards a
  caller-owned idempotency key inside that already-persisted session;
- `aerie run --new-session` remains a human convenience that prevents implicit
  reuse of another matching repository/model session, but durable hosts use the
  explicit two-command session-create/run sequence;
- after durable Runtime acceptance, JSONL emits `run.accepted` containing
  `run_id`, `session_id`, `task_id`, and `client_request_id` before waiting;
- `aerie cancel RUN_ID --json` performs idempotent cancellation by durable Run
  ID; and
- `aerie resume RUN_ID --jsonl --no-tui` remains the recovery path for waiting,
  partial, or interrupted runs.

Every non-interactive command that opens the in-process Runtime closes its
connection in `finally`. Emitting a valid terminal envelope is insufficient if
the worker keeps the process alive; the unified smoke requires bounded clean
exit for session create/list, run, resume, cancel, and version surfaces.

The existing `aerie.cli.event.v1` and `aerie.cli.output.v1` envelopes remain
the protocol. New event types are additive. Aerie never reports waiting or
partial as success.

## 8. VoxLoom executor boundary

### 8.1 Port

The scheduler continues to depend on a narrow coding port. The Aerie adapter
implements it with child processes and translates the CLI contract into a
VoxLoom result without exposing CLI records to Channel code.

```ts
type CodingExecutionState =
  | "completed"
  | "waiting"
  | "partial"
  | "failed"
  | "cancelled";

interface CodingExecutorResult {
  executor: "aerie";
  clientRequestId: string;
  sessionId: string;
  runId: string;
  runtimeTaskId: string;
  state: CodingExecutionState;
  privateResultText: string;
  privateErrorText: string;
  publicResultText: string;
  publicErrorText: string;
  resumeId: string;
  integrationReceipt: Record<string, unknown>;
}
```

Raw CLI envelopes are validated strictly and bounded before being stored.
Unknown schema versions, duplicate terminal records, non-monotonic event
sequences, excessive output, or stdout text outside the JSONL contract fail
closed as an executor protocol error.

### 8.2 Invocation

VoxLoom first launches `aerie session create` for the already-authorized
repository and persists the returned Aerie session ID in the CodingTask. A
write-required task asks session creation for an automatic worktree; a
read-only task creates a session on the registered repository. If session
creation succeeds but its response is lost, retry may leave an unused session,
but no Run or code effect exists and no duplicate task can be created.

VoxLoom then launches `aerie run` with:

- `cwd` set to the already-authorized canonical repository root;
- the original request and bounded sanitized conversation context on stdin;
- `--jsonl`, the persisted `--session`, and a stable
  `--client-request-id voxloom:<task-id>:<attempt-generation>`;
- the task's model and Runtime limits;
- read-only authority for read tasks; or
- controlled-write authority using the already worktree-bound session for
  write tasks.

The repository root is never an argument and VoxLoom never adds it to the
prompt. If the inbound user supplied a root explicitly, it remains private
execution input and is still removed from every public projection. The prompt
otherwise refers to the configured project display name and asks Aerie to use
relative paths in public explanations.

VoxLoom persists the Aerie session before submission and persists
`run.accepted` before acknowledging execution ownership. If the process exits
or VoxLoom restarts after acceptance, the scheduler invokes `aerie resume`
with the stored run ID. If acceptance is uncertain, it reruns the original
command with the same persisted session and client request ID; Aerie resolves
the durable submission instead of creating a duplicate run. A retry must never
combine the same request ID with a newly created session.

### 8.3 State mapping

| Aerie exit/result | VoxLoom task state | Delivery |
|---|---|---|
| 0 / completed | completed | sanitized completion |
| 3 / waiting | waiting | attention-required notice with resume ID |
| 4 / partial | partial | partial result plus resumable notice |
| 5 / failed | failed | sanitized failure |
| 69 / unavailable | retryable executor failure | bounded retry, then operator notice |
| 75 / temporary | queued for retry | no resubmission with a new identity |
| 77 / path blocked | waiting | sanitized authorization notice, no target paths |
| 130 / cancelled | cancelled | cancellation confirmation |

`waiting` and `partial` are durable task states, not spellings of `failed`.
Their stored `resumeId` is required for retry. The scheduler never reconstructs
and resubmits the original prompt when a resumable identity exists.

### 8.4 Cancellation and integration

Cancellation uses the stored Aerie run ID and is idempotent at that identity.
Killing the child process is only a timeout failsafe and does not constitute
durable cancellation.

Aerie owns repository integration operations. VoxLoom may invoke Aerie's
worktree merge or consume a commit/PR receipt, but it does not inspect or edit
the worktree itself. Public delivery includes commit hashes, branch names, and
HTTP(S) pull-request links when present; local worktree locations remain
private.

### 8.5 Persistence

New CodingTasks snapshot `executorKind`, the verified Aerie executable
identity, and their requested read/write authority. The workspace task record
also gains nullable Aerie lifecycle fields:

```ts
interface AerieTaskState {
  clientRequestId: string;
  sessionId: string;
  runId: string;
  runtimeTaskId: string;
  resumeId: string;
  lastEventSequence: number;
  publicProjection?: CodingPublicProjection;
}
```

Task status adds `waiting` and `partial`. Both release the execution lease but
retain the Aerie process identity needed by an explicit resume. Scheduler
records distinguish a runnable retry from a user/operator-attention state, so
neither status is claimed in a hot loop.

Existing tasks migrate with `executorKind="runtime"` and empty Aerie fields.
New tasks use the configured executor at admission. Task retries and restart
reconciliation use the snapshotted value; changing service configuration never
migrates an in-flight task across executors.

## 9. Public-path privacy boundary

### 9.1 Private and public fields

Execution records retain private result and error text for trusted diagnostics.
Channel rendering never reads those fields directly. At settlement, one
`CodingPublicProjection` is derived and persisted:

```ts
interface CodingPublicProjection {
  schemaVersion: "voxloom.coding-public-projection.v1";
  projectDisplayName: string;
  resultText: string;
  errorText: string;
  summary: string;
  relativeArtifacts: Array<{
    label: string;
    relativePath?: string;
    url?: string;
  }>;
  sourceDigest: string;
}
```

Acceptances, foreground streams, group summaries, direct completions,
recovery notices, and conversation-memory entries may use only this public
projection or other separately sanitized public text. The same workspace-path
firewall is also applied to ordinary assistant responses for an installation
with a registered coding workspace, so a routing mistake cannot reintroduce
the original foreground leak.

### 9.2 Sanitization rules

The public projector receives the canonical repository root, any Aerie
worktree roots, the Runtime data root, the service data root, and the configured
project display name as private context. It processes every string recursively:

1. strip terminal controls and unsafe Unicode controls;
2. redact known credentials and capability-shaped values;
3. turn descendants of an authorized repository/worktree root into normalized
   relative paths;
4. replace the root itself with the project display name;
5. replace remaining POSIX, Windows, UNC, and `file://` absolute paths with
   `[本地路径已隐藏]`;
6. preserve explicit relative paths, commit hashes, branch names, and safe
   `http://` or `https://` links; and
7. apply output-size bounds after redaction so truncation cannot reveal a
   partial prefix.

The policy applies even when the absolute path came from the inbound user
message. Fallback task briefs therefore sanitize the original request before
restating it.

### 9.3 Defense in depth

- Aerie receives an instruction to use relative paths in public prose.
- VoxLoom sanitizes the accumulated stream before every persisted or provider
  update. It never filters independent deltas without look-behind, because an
  absolute path split across two JSONL events must be treated as one value.
- Terminal message effects are created from the persisted public projection,
  never from raw `resultText`/`errorText`.
- A final Channel-message assertion rejects any known private root that
  survives projection in either assistant or coding content; rejection creates
  a generic safe message and a private operator diagnostic. Streaming delivery
  binds the installation's private-root policy to the stream ID at creation so
  later updates cannot lose that context.
- Tests inject paths in Unix, macOS, Windows, URI, quoted, Markdown, JSON,
  stack-trace, and split-stream forms.

The admin console may expose private execution details only to an authenticated
operator. It must label them as private and must not reuse a Channel renderer.

## 10. Conversation context bridge

The original inbound request remains a user message in the foreground
conversation. Coding admission adds a compact assistant context entry with the
task ID, public intention, execution mode, and status. Terminal settlement
updates or appends a second assistant entry containing:

- task ID and final state;
- public summary;
- verification and integration status;
- safe commit/PR references; and
- whether the task can be resumed.

The foreground assistant receives these compact records in later turns. It
does not receive Aerie's raw tool transcript, private result, repository root,
or worktree location. A later question such as “why did it fail?” can therefore
resolve the latest task and explain its public failure without querying an
unrelated Aerie session.

Task sessions are isolated by explicit creation and persistence before Run
submission. `resume` continues only the same durable task. Cross-task learning
is provided through VoxLoom's bounded public context and approved memory, not
through implicit repository/model session matching.

VoxLoom may include a bounded task-context packet when it delegates a new
CodingTask, but that packet is a projection owned by the main Agent. Aerie does
not query, mutate, consolidate, or forget VoxLoom user memory. Its own Runtime
session history exists only to resume the same CodingTask and may be retired
after the task's retention window expires.

The main Agent's foreground Runtime session identity is stable across
installation and Agent-definition revisions. Its scope is the installation's
durable conversation identity, not `installation.revision` or
`agent.revision`. Updated instructions and model selection are supplied on each
new Run and recorded with that Run; they do not create a blank conversation
session. A Runtime session is replaced only when its authority boundary changes
(for example, workspace/root or requested capabilities), never merely because
configuration was edited.

Knowledge-observer scopes follow the same stable-identity rule. CodingTask
execution remains task-scoped and isolated, while its acceptance and terminal
public projection are retained in the main conversation. This preserves the
referent for follow-ups such as “why did it fail?” without treating the Aerie
transcript as main-Agent memory.

## 11. Configuration and rollout

Service configuration adds:

```text
VOXLOOM_CODING_EXECUTOR=aerie|runtime
VOXLOOM_AERIE_BIN=/path/to/aerie
VOXLOOM_AERIE_DATA_DIR=<private service state>
```

`aerie` is the default for new coding tasks after readiness checks pass.
`runtime` is an explicit rollback value. The selected executor and executable
identity are copied into each task snapshot.

VoxLoom maps `VOXLOOM_AERIE_DATA_DIR` to Aerie's Runtime data-directory
environment variable for the child process. Provider credentials, model
configuration, approved skills, and repository registrations live in that
private Aerie data identity and are configured by an operator before rollout;
they are not copied into each prompt, argument list, task row, or Channel
message. Readiness fails closed when the task's snapshotted model is not
available in Aerie.

The first release permits one active Aerie CLI process per configured Aerie
Runtime data identity. VoxLoom queues additional CodingTasks while that lease
is held. Aerie may still use its own governed child runs inside the task.
Multi-process access to one in-process Runtime data directory is not enabled
until an explicit cross-process conformance test proves submission, recovery,
and task advancement are safe.

Startup readiness verifies the executable's version contract and unified
Runtime smoke identity without changing active tasks. Deployment then proceeds
in stages:

1. build and install unified Aerie locally;
2. validate read-only and write tasks against a disposable repository;
3. enable Aerie executor on one test installation;
4. verify restart, cancel, waiting, partial, completion, and path-redaction
   behavior through the real Channel;
5. deploy the same verified binary and VoxLoom build to the target host; and
6. switch new tasks to Aerie while allowing legacy tasks to finish on their
   snapshotted executor.

## 12. Verification matrix

### Aerie CLI

- unified compile and copied-artifact smoke;
- local installer atomicity and rollback;
- stable JSON/JSONL schemas and exit codes;
- caller-owned request ID replay in the persisted session without duplicate
  Run creation;
- explicit task-session isolation, including crash windows between session
  creation and Run acceptance;
- run acceptance emitted before progress;
- cancel and resume idempotency;
- one active child-process lease per configured data identity, including crash
  release and restart recovery; and
- no checkout/data path in public-mode smoke output.

### VoxLoom

- knowledge questions remain immediate foreground answers;
- read-only code questions become Aerie CodingTasks without write authority;
- write tasks use controlled write and isolated worktrees;
- background acknowledgement releases the conversation lane;
- foreground mode uses the same Aerie task lifecycle;
- process crash after submission resumes the existing Run;
- waiting and partial remain resumable states;
- cancellation survives child-process failure;
- assistant, group, direct, stream, fallback, recovery, and error messages
  contain no absolute repository path;
- split JSONL chunks cannot bypass path redaction;
- completion context makes “why did it fail?” answerable; and
- legacy tasks retain their original executor.

## 13. Acceptance criteria

The design is complete when:

1. `cd aerie/cli && bun run install:local` installs one verified `aerie`
   executable that can run with only its embedded Runtime and Pack;
2. VoxLoom delegates every repository-aware read or write request to Aerie;
3. ordinary knowledge questions are still answered immediately by VoxLoom;
4. retries, restart recovery, cancellation, waiting, and partial results reuse
   durable Aerie identities;
5. no Channel-visible assistant or coding message reveals a repository or
   worktree absolute path, including adversarially injected output; and
6. later foreground conversation can reference the latest coding task through
   a sanitized retained context entry.
