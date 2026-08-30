# Aerie coding executor operations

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

All repository-aware questions and changes become durable coding tasks. The
Agent's `codingExecutionMode` selects presentation:

- `background`: acknowledge the intention and task breakdown, release the
  conversation, then notify on attention or completion;
- `foreground`: use the same durable Aerie task but keep the source card open
  until it reaches completion or an attention state.

Ordinary knowledge questions remain immediate main-Agent answers. Read-only
coding work receives no write authority; implementation work uses Aerie's
controlled-write workflow.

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
3. Deploy VoxLoom and run doctor while coding admission is paused.
4. Enable Aerie for new tasks only after readiness is green.
5. Exercise one read-only task, one controlled-write task, waiting/resume,
   cancellation, restart recovery, and a path-leak canary.

Workspace schema 11 migrates legacy `partial` rows deterministically: useful
public output becomes `completed/with_gaps`, empty output becomes `failed`, and
the old evidence remains auditable. Registry schema 22 converts the legacy
schedule projection and removes `partial` from its CHECK constraint.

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
