# VoxLoom Phase 1 foundation handoff

**Date:** 2026-08-24

**Status:** Implementation present in the working tree; targeted verification passed; repository-wide acceptance partially blocked by pre-existing sibling Runtime changes

**Primary design:** `docs/superpowers/specs/2026-08-24-voxloom-phase-1-foundation-design.md`

## 1. Outcome

This slice establishes the CLI-first foundation for running VoxLoom with or without DingTalk:

- `voxloom serve` keeps the existing Channel/Dispatcher/coding loops and the new automation scheduler alive in one process.
- `voxloom tick --until-idle` provides a bounded wake-up mode suitable for cron or a systemd timer.
- Execution nodes, authorized workspace pools, interval routines, durable automation jobs, and workspace leases persist in Registry schema 14.
- `init`, `serve`, and `tick` ensure a default local node and managed workspace pool under `<data-dir>/resource-workspaces`.
- The CLI can configure the new foundation as well as settings, providers, models, skill roots, and DingTalk secret rotation.
- The current operator surface is reflected in `skills/voxloom`.
- Existing DingTalk Channel behavior is preserved. The UI/dashboard is intentionally unchanged.

This is the delivered first vertical slice, not the completion of the target identity architecture. `AgentDefinition` and `ConversationInstallation` still exist. Bot, Team, Template, Thread, SurfaceBinding, Experience, product Run, and Checkpoint are specified in the design document but are not yet persisted as separate aggregates.

## 2. Working-tree changes

No commit was created. All changes remain in the user's working tree.

### Modified files

| File | Purpose |
| --- | --- |
| `README.md` | Describes Channel-less operation, routines, jobs, resources, and the operator Skill. |
| `src/admin/admin-service.ts` | Adds revision-checked administration for nodes, pools, routines, jobs, and leases. Exact job reads expose details; list reads omit message/result/error bodies. |
| `src/app.ts` | Starts/stops `AutomationScheduler` with the existing long-lived services and bootstraps local automation resources. |
| `src/cli.ts` | Adds the configuration/resource/routine/job/tick commands and safe DingTalk secret rotation. |
| `src/config/paths.ts` | Adds the managed `resourceWorkspacesDir`. |
| `src/runtime/runtime-host.ts` | Allows a pre-authorized `workspaceRoot` on bounded read-only generic runs. Foreground Channel and coding-write rules remain unchanged. |
| `src/storage/registry.ts` | Migrates schema 13 → 14 and implements durable node, pool, routine, job, and lease storage/lifecycle operations. |

### New files

| File | Purpose |
| --- | --- |
| `src/automation/model.ts` | Domain schemas and types for the resource and automation entities. |
| `src/automation/scheduler.ts` | Due-work materialization, placement, claims, leases, execution, heartbeat, release, expiry, cancel, and retry. |
| `src/automation/tick-host.ts` | Channel-less bounded scheduler host. |
| `tests/automation.test.ts` | Targeted persistence, CLI, placement, execution, lease, retry/cancel, and secret-safety coverage. |
| `skills/voxloom/SKILL.md` | Operator Skill routing and safety contract. |
| `skills/voxloom/references/cli.md` | Current CLI command map and subsystem boundaries. |
| `docs/superpowers/specs/2026-08-24-voxloom-phase-1-foundation-design.md` | Delivered-boundary and target-architecture design. |
| `docs/handoffs/2026-08-24-voxloom-phase-1-foundation-handoff.md` | This handoff. |

## 3. Delivered model and invariants

### Long-running behavior

The long-lived component is the process-level supervisor/scheduler, not an unbounded model call. Every routine job invokes one finite `RuntimeHost.run` operation and reaches a terminal job state. `serve` polls continuously; `tick --until-idle` uses the same durable state and exits after the queue is idle or the maximum job count is reached.

### Durable entities

Registry schema 14 adds:

- `ExecutionNode`: an enabled/disabled local execution-capacity record with labels, heartbeat, revision, and concurrency limit.
- `WorkspacePool`: an operator-authorized root on a node with labels and lease capacity.
- `Routine`: an enabled/disabled interval definition bound to an Agent revision at job admission.
- `AutomationJob`: the durable queue/execution record with claim lease, attempt count, terminal result, and optimistic revision.
- `ResourceLease`: the allocation of one unique task directory to one claimed job.

`AutomationJob` currently combines product Job and execution-attempt state. Do not treat the schema as the final Job/Run/Checkpoint split.

### Resource assignment

- VoxLoom never scans the machine for candidate directories.
- Assignment is restricted to enabled, registered WorkspacePools.
- A run directory is created below the chosen pool as `run-<uuid>`.
- Node and pool capacity must both be available before a claim succeeds.
- A lease is heartbeated while work runs, released after a terminal result, and reclaimable after expiry.
- Workspace allocation does not grant credentials, tools, or coding-write authority.
- The initial implementation executes one automation job at a time per scheduler process even if modeled node capacity is higher.

### Runtime authority

Routine v1 is deliberately narrow:

- execution kind is `assistant`;
- the run is bounded and read-only;
- `workspaceRoot` is passed only after scheduler placement under a registered pool;
- no coding session, repository mutation, automatic Channel send, or credential expansion is implied;
- the Agent revision is pinned onto the job at admission, so later Agent edits do not alter queued work.

### DingTalk compatibility

- Existing Channel, Dispatcher, conversation binding, streaming-card, and coding-task paths remain separate from automation jobs.
- `channel rotate-secret` accepts the new value from `VOXLOOM_DINGTALK_CLIENT_SECRET` or a masked interactive prompt. A `--client-secret` command-line value is explicitly rejected.
- Local regression coverage passed, but a real DingTalk send/receive acceptance run was not performed for this slice.
- `ConversationInstallation` still fuses Thread-like state and DingTalk binding. SurfaceBinding extraction is future work.

## 4. Operator quick start

Use a disposable data directory first:

```bash
DATA_DIR="$(mktemp -d)"
bun run src/cli.ts --data-dir "$DATA_DIR" init --json
bun run src/cli.ts --data-dir "$DATA_DIR" node list --json
bun run src/cli.ts --data-dir "$DATA_DIR" workspace-pool list --json
```

After configuring a provider/model and creating an assistant-capable Agent, create a routine using the IDs returned by the CLI:

```bash
bun run src/cli.ts --data-dir "$DATA_DIR" routine add \
  --name "periodic-review" \
  --agent <agent-id> \
  --message "Review the assigned workspace and report important changes." \
  --every-seconds 3600 \
  --first-run-at 0 \
  --json

bun run src/cli.ts --data-dir "$DATA_DIR" routine run-now \
  --routine <routine-id> \
  --json

bun run src/cli.ts --data-dir "$DATA_DIR" job list --json
bun run src/cli.ts --data-dir "$DATA_DIR" job plan --job <job-id> --json
bun run src/cli.ts --data-dir "$DATA_DIR" tick --until-idle --json
bun run src/cli.ts --data-dir "$DATA_DIR" job show --job <job-id> --json
bun run src/cli.ts --data-dir "$DATA_DIR" lease list --job <job-id> --json
```

For a long-running instance:

```bash
bun run src/cli.ts --data-dir <data-dir> serve
```

Use `dist/voxloom` instead after `bun run compile`. Configuration/state changes and job cancel/retry operations require the current `--expected-revision`; read the record first and do not retry a conflict blindly. `routine run-now` is an idempotent enqueue command for a new occurrence and does not take a revision flag.

## 5. CLI surface added or completed

```text
node list|show|configure|enable|disable
workspace-pool add|list|show|configure|enable|disable
routine add|list|show|update|enable|disable|run-now
job list|show|plan|cancel|retry
lease list
tick [--until-idle] [--max-jobs N]

skill-root list|add|sync|refresh
config show|set
provider list|upsert|delete|discover|import
model list|upsert|delete|test
channel rotate-secret
```

Prefer `--json` for automation and Skill-driven operation. `job list` is a safe summary interface; use `job show` only when the job's message/result/error content is intentionally requested.

## 6. Verification record

These results were collected from the current dirty working tree before this handoff was written:

| Check | Result | Notes |
| --- | --- | --- |
| Dependency install | **PASS** | `bun install --frozen-lockfile` restored the local file dependency. |
| Automation slice | **PASS** | `bun test tests/automation.test.ts`: 4 passed, 0 failed, 23 expectations. |
| Full test suite | **PARTIAL** | 193 passed, 1 failed, 925 expectations across 194 tests. The sole failure is the RuntimeHost generic-scope test described below. |
| Typecheck | **BLOCKED OUTSIDE THIS SLICE** | Three `exactOptionalPropertyTypes` failures come from the dirty sibling `../flyclaw-runtime/agent-core`; no VoxLoom-owned TypeScript error remained. |
| Compile | **PASS** | `bun run compile` bundled 559 modules and produced `dist/voxloom`. |
| Compiled CLI sanity | **PASS** | Compiled `init --json`, `node list --json`, and `tick --until-idle --json` completed against a temporary data directory. |
| Compiled provenance smoke | **BLOCKED BY DIRTY WORKTREES** | The smoke gate intentionally refuses a binary built from dirty VoxLoom and sibling Runtime trees. |
| Skill validation | **PASS** | The skill creator `quick_validate.py` reported `Skill is valid!`. |
| Whitespace/conflict markers | **PASS** | `git diff --check` passed. |
| Real DingTalk acceptance | **NOT RUN** | Do not describe DingTalk provider acceptance as passing. |

### Known external test failure

`tests/runtime-host.test.ts` → “runs two generic scopes without leaking application identities” expects the historical delta `你好，我是 VoxLoom。`. The current dirty sibling Runtime instead returns a JSON `flyclaw.intent.model-decision.v1` delta. That Runtime behavior was already modified outside this VoxLoom slice; this work did not revert or edit those user-owned changes.

The sibling Runtime typecheck errors observed were:

- `../flyclaw-runtime/agent-core/src/agent-run/governed-assembly.ts` around lines 459 and 469;
- `../flyclaw-runtime/agent-core/src/rpc-server/run-advance.ts` around line 168.

Before merging, reconcile the intended sibling Runtime behavior, then rerun:

```bash
bun test
bun run typecheck
bun run compile
bun run smoke:compiled
git diff --check
python3 /Users/flymj/.codex/skills/.system/skill-creator/scripts/quick_validate.py skills/voxloom
```

The real DingTalk gate must also be run in an environment with valid provider credentials before claiming end-to-end Channel acceptance.

## 7. Persistence and rollout notes

- Opening a schema 13 registry with this working tree migrates it forward to schema 14. Project migrations are forward-only; take a backup of `registry.sqlite` before first production use.
- Do not run an older schema-13 binary against a data directory after migration unless compatibility has been explicitly verified.
- `init`, `serve`, and `tick` bootstrap one local node and a default managed pool idempotently.
- The managed resource directory is separate from conversation workspaces and authorized coding repositories.
- Run the first `tick --until-idle` on a disposable data directory, then on a copied production data directory, before enabling a periodic timer.
- No systemd timer unit was added in this slice. The CLI wake-up primitive exists; deployment packaging remains follow-up work.

## 8. Known limitations

1. Routines support fixed intervals only; there is no cron, event, calendar, or webhook trigger model.
2. Only the local node executes. Remote worker registration/transport is not implemented.
3. The scheduler currently executes one automation job at a time per process.
4. `AutomationJob` owns both queue and attempt state; there is no distinct Run or Checkpoint table.
5. Automation results persist on the job but are not proactively delivered to DingTalk/Web/API surfaces.
6. Existing coding tasks and new automation jobs remain separate durable queues and schedulers.
7. WorkspacePool root paths are immutable in this slice; display metadata, labels, capacity, and enablement are configurable.
8. Automatic workspace selection considers registered local pool availability; the full Task → Bot → Team → Template policy merge is not implemented.
9. No UI changes were made. The existing console does not manage these new entities.

## 9. Recommended next slice

Keep the next change vertical and compatibility-first:

1. Introduce `AgentTemplate → Bot → Team → Thread → SurfaceBinding` as separate registry concepts without removing the existing Agent/Installation views.
2. Backfill existing DingTalk installations into Thread + SurfaceBinding and dual-read/dual-write during the transition.
3. Define resource policy on Template, Team, Bot, and Task layers; merge by intersection/minimum so children can only tighten authority.
4. Split automation Job from execution Run and add Checkpoint/recovery semantics before converging the coding queue.
5. Add result delivery as a separate SurfaceBinding concern; do not put Channel credentials or send logic into the Runtime or workspace planner.
6. Extend the CLI and `skills/voxloom` in the same PR as every new operator-visible capability.
7. Keep UI work frozen until the CLI and persistence contracts stabilize.

The intended experience-growth ownership is:

| Layer | Owns |
| --- | --- |
| Thread | Raw interaction evidence and local context |
| Bot | Identity-specific memory and learned preferences |
| Team | Coordination norms and shared operating conventions |
| Skill | Reusable, executable procedure with validation |
| Template | Governed distribution of approved defaults and capabilities |

Promotion should be explicit and reviewable: evidence → candidate experience → validated Skill or policy change → approved Template revision. Do not mutate Templates automatically from one Thread's observations.

## 10. Guardrails for the next engineer

- Do not modify `src/admin/console-assets.ts` or expand the dashboard in this phase.
- Do not collapse Thread identity into DingTalk or any other SurfaceBinding.
- Do not scan arbitrary machine directories or allocate outside registered WorkspacePools.
- Do not let a workspace assignment imply Runtime tools, credentials, network access, or coding-write permission.
- Do not put secret values on command lines, JSON output, logs, or persisted routine/job message fields.
- Do not overwrite or revert dirty changes in `../flyclaw-runtime`; first establish their owner and intended behavior.
- Do not claim repository-wide green status, clean compiled provenance, or live DingTalk acceptance until the blocked gates are rerun successfully.
- Do not merge without reviewing the schema 14 migration and taking an operational backup plan into account.

## 11. Handoff completion checklist

- [x] Delivered/future boundary is explicit in the design.
- [x] New CLI and scheduler/resource behavior is documented.
- [x] Security and authority invariants are recorded.
- [x] Changed files and operational commands are listed.
- [x] Verification results and external blockers are preserved without being overstated.
- [x] Next-slice order and UI freeze are explicit.
- [ ] Reconcile sibling Runtime behavior and rerun all repository-wide gates.
- [ ] Run the real DingTalk acceptance gate with valid credentials.
- [ ] Review and commit the working tree.
