# Aerie coding executor operations

> Optional: everything on this page belongs to the `coding-pipeline` feature,
> which is off in the default binary (set `VOXLOOM_FEATURES`, e.g. `all` or a
> list including `coding-pipeline`, or use `dist/voxloom-all`). A general Agent
> codes in its own workspace with the embedded Runtime and needs none of this;
> see [repositories in the Agent workspace](multi-repository-tasks.md).

VoxLoom owns Channels, task admission, the main Agent conversation, and durable
conversation memory. Aerie is a task-local coding executor. It may inspect or
change only the operator-authorized repository for one `CodingTask`; it never
sends Channel messages and its raw transcript never becomes main-Agent memory.

## 1. Install the unified Aerie binary

From an Aerie source checkout, build and atomically install the self-contained
CLI:

```bash
cd cli
bun run install:local
aerie version --json
```

The installed binary contains its Runtime and coding pack. A target machine
does not need the Aerie source checkout. For a service deployment, copy the
verified binary to the service binary directory, keep it executable, and
record its SHA-256 before changing VoxLoom.

## 2. Use a private Aerie data identity

VoxLoom passes Aerie a separate private Runtime data directory. Configure it
alongside the executor binary:

```bash
export VOXLOOM_CODING_EXECUTOR=aerie
export VOXLOOM_AERIE_BINARY=/path/to/aerie
export VOXLOOM_AERIE_DATA_DIR=/path/to/private-aerie-data
```

Do not share this directory between unrelated VoxLoom deployments. The first
release admits one active Aerie process per data identity; Aerie may still use
governed child agents inside that process. Repository roots are passed as the
child process working directory, never as command arguments or public prompts.

## 3. Configure the provider and model

Use the same private data identity while configuring Aerie. Supply API keys on
standard input, never in command arguments:

```bash
export VIBE_CODING_RUNTIME_DATA_DIR="$VOXLOOM_AERIE_DATA_DIR"
printf '%s' "$MODEL_API_KEY" | aerie config provider PROVIDER_ID \
  --base-url PROVIDER_BASE_URL --api-key-stdin --json
aerie config model MODEL_ID --provider PROVIDER_ID \
  --upstream-model UPSTREAM_MODEL --json
aerie config show --json
```

Every enabled coding Agent's model ID must exist in this Aerie catalog. Run the
safe readiness check before serving traffic:

```bash
voxloom doctor --json
```

`codingExecutor.status` must be `ready`, `modelStatus` must be `ready`, and
`pathFirewall` must be `passed`. The report contains non-secret digests and
counts, not executable, data, repository, or worktree paths.

## 4. Route and control work

All repository-aware questions and changes become durable coding tasks. A
knowledge-only question remains foreground; the presence of a bound coding
workspace (the pipeline's own record, not an Agent setting) does not by itself change that classification. Once the answer needs
repository inspection, the coding pipeline's execution mode (no longer an Agent setting; background unless a pipeline integration selects otherwise) selects presentation:

- `background`: acknowledge the intention and task breakdown, release the
  conversation, then notify on attention or completion;
- `foreground`: use the same durable Aerie task but keep the source card open
  until it reaches completion or an attention state.

Ordinary knowledge questions remain immediate main-Agent answers. Read-only
coding work receives no write authority; implementation work uses Aerie's
controlled-write workflow.

Intake classification uses a tool-free model completion, so it cannot submit
plans, request a Plan-to-Build approval, or start repository work. Authorized
coding work proceeds autonomously using the shared VoxLoom delivery policy:

- Behavioral changes use TDD: run a test that fails for the intended missing
  behavior, implement the smallest passing change, then refactor while keeping
  tests green. Environment failures are not Red evidence. Changes without
  executable behavior explain why TDD does not apply and record their actual
  alternative verification.
- Before creating or updating an MR/PR, the Agent reviews the final diff for
  requirement coverage, correctness, edge cases, regressions, permissions,
  sensitive data, and test coverage. It fixes necessary findings, reruns the
  relevant tests and repository-required checks, and reviews the final diff
  again. Necessary fixes and required verification must be complete before
  MR/PR submission; external review does not replace this self-review.
- Delegated tasks inherit the same requirements. The parent verifies their
  evidence and still reviews the combined result before delivery.
- The requested MR/PR records Red/Green evidence, self-review findings and
  fixes, and final verification commands and results. These steps require no
  extra process approval, and the Agent never merges the MR/PR automatically.
  Blockers are reported honestly instead of being presented as completion.

This policy is injected by VoxLoom into authorized foreground repository runs
and both Runtime and Aerie task instructions; it does not alter agent-core or
grant write authority to read-only work.

Conversation runs receive bounded recent messages from the same installation
to resolve references across group members. If essential information is still
missing, a Runtime question is shown in the conversation and releases the
message lane; the same sender's next reply resumes that question. Unexpected
approval waits are surfaced as blockers rather than silently approved.
Question replies currently accept text only. The suspended Run retains its
original images; a new image reply is rejected with a visible text-reply hint
without consuming the question.

The main Agent owns a logical task and its conversation lineage. Every run is
an immutable attempt with a fresh permission snapshot and frozen TaskSpec.
Aerie receives that TaskSpec plus bounded result references, never the raw
conversation. A completed attempt owns an immutable result; delivery retries
and card feedback refer to the result without reopening the attempt.

Inspect exact private task detail only through authenticated operator tools.
`task show` includes the attempt timeline, run generations, result quality,
waiting prompt, and delivery states:

```bash
voxloom task show --task TASK_ID --json
voxloom task retry --task TASK_ID --expected-revision REVISION \
  --attempt ATTEMPT_ID --expected-attempt-revision ATTEMPT_REVISION --json
voxloom task cancel --task TASK_ID --expected-revision REVISION \
  --attempt ATTEMPT_ID --expected-attempt-revision ATTEMPT_REVISION --json
```

Only `waiting_user` is resumable, and only a reply carrying the active signed
waiting anchor resumes that attempt. The anchor expires after seven days and
then cancels the attempt. A completion-gate rejection with useful output is
stored as `completed` with result quality `with_gaps`; unusable output is
`failed`. No persisted task, attempt, or schedule status is `partial`.

Ordinary follow-up questions create a new logical task and may reference prior
immutable results. Only an explicit retry/continue action creates a new attempt
on the same logical task. It snapshots authority again; neither references nor
continuation inherit a prior permission grant. Cancellation targets the active
Aerie run and is idempotent.

Explicit phrases such as “基于刚才的结果” select the latest completed result as
a reference while still creating a new logical task. Topic similarity alone does
not create a reference or continue an earlier attempt.

Delivery is independently retryable. A direct result card carries its own
delivery response ID, links feedback to the exact attempt/result, and may enter
`dead_letter` without changing a completed result. Positive feedback becomes a
pending knowledge hint only when the card has an immutable result; failure-card
feedback is retained but never promoted as a solution.

`voxloom doctor --json` reports opaque IDs and counts for attempts without
schedules, authority mismatches, completed attempts without results, pending
outbox intents, and dead-letter deliveries. Pending workspace outbox records
are repaired idempotently during admission, execution, and startup
reconciliation; do not repair them by copying request or result content into
the global Registry.

## 5. Service isolation

Give the VoxLoom service read/write access to its VoxLoom and Aerie data
directories. Mount authorized repositories outside protected home directories,
or explicitly allow only those roots in the service sandbox. Do not broadly
disable filesystem hardening. A typical systemd override contains:

```ini
[Service]
Environment=VOXLOOM_CODING_EXECUTOR=aerie
Environment=VOXLOOM_AERIE_BINARY=/usr/local/bin/aerie
Environment=VOXLOOM_AERIE_DATA_DIR=/var/lib/voxloom/aerie
ReadWritePaths=/var/lib/voxloom
# Add one operator-approved repository parent when controlled writes are used.
# ReadWritePaths=/srv/voxloom-repositories
```

Reload the unit, restart VoxLoom, then run `voxloom doctor --json`. Keep the
old VoxLoom and Aerie binaries until all in-flight tasks have settled.

## 6. Rollout and rollback

1. Install and hash Aerie.
2. Configure its provider/model in the private data directory.
3. Back up the data directory, run the idempotent legacy event import, and
   compare the live projection with a replay from position zero.
4. Deploy VoxLoom and run doctor while coding admission is paused.
5. Enable protocol v3 for one canary Agent only after readiness is green.
6. Exercise one read-only task, one controlled-write task, waiting/resume,
   cancellation, restart recovery, and a path-leak canary.
7. Collect `voxloom.coding-protocol-live.v1` receipts for DingTalk and Feishu,
   then observe the canary for 24 hours with no unexplained lag, duplicates,
   stranded attempts, or delivery dead letters before staged rollout.

Workspace schema 14 migrates legacy `partial` rows deterministically: useful
public output becomes `completed/with_gaps`, empty output becomes `failed`, and
the old evidence remains auditable. Registry schema 23 converts the legacy
schedule projection and removes `partial` from its CHECK constraint. The event
import uses `legacy-import:<taskId>` and deterministic attempt/result/delivery
IDs; it preserves legacy rows and provider receipts.

Before replacement, run:

```bash
bun run coding:projection:verify -- --data-dir /path/to/voxloom-data --json
voxloom --data-dir /path/to/voxloom-data doctor --json
```

The projection gate must report `matches: true` with zero lag. Doctor must
report compatible Aerie result contract, supported event schemas, zero
projection divergence, `disabled_for_protocol_v3` legacy sender state, and a
verified provider presentation capability. Restore the previous VoxLoom and
Aerie binaries and the pre-import backup if a mandatory gate fails.

Each attempt snapshots its executor kind and binary identity. Changing
`VOXLOOM_CODING_EXECUTOR=runtime` rolls back new admission only; existing Aerie
attempts still require their matching Aerie binary until they settle. Likewise,
legacy Runtime tasks continue through Runtime after Aerie becomes the default.
Do not replace the Aerie binary while a resumable task still references its old
identity.

If readiness fails, pause coding admission, keep ordinary conversation online,
restore the previous matching binary/configuration, and rerun doctor. Never
repair a failure by copying raw Aerie output or absolute paths into a Channel
message.
