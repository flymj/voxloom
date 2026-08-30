# Durable CodingTask attempts automated verification receipt

**Date:** 2026-08-30 (Asia/Shanghai)

**Functional implementation gate:** PASS

**Compiled provenance gate:** BLOCKED by pre-existing external Runtime changes

**Verified implementation commit:** `297bc1d5498b1ab2006b1375dd7989207d7759b0`

This receipt covers the durable logical-task, immutable-attempt/result,
reference, authority, waiting, delivery, feedback, migration, and diagnostic
implementation. It does not claim a real DingTalk or Feishu provider run.

## Model and migration evidence

- Logical tasks own conversation lineage; explicit retry/continue creates a new
  immutable attempt. Ordinary follow-ups are new tasks and may carry bounded
  immutable result references. An explicit prior-result phrase selects the
  latest completed result; topic similarity alone creates no reference or
  continuation.
- Every attempt owns a fresh frozen permission snapshot and TaskSpec. Aerie
  receives the TaskSpec, references, and append-only waiting inputs rather than
  the raw conversation.
- Executor `partial` is reduced at the boundary: useful output becomes
  `completed/with_gaps`; empty output becomes `failed`. It is absent from fresh
  and migrated CodingTask, attempt, and schedule CHECK constraints.
- Workspace schema `11` migrates legacy task rows while preserving useful
  incomplete answers as `with_gaps`. Registry schema `22` retires the legacy
  schedule state.
- Attempt and delivery schedules are reconstructed idempotently from workspace
  outbox intents. Global rows contain identities and lease/timing state, not
  prompts, results, paths, or authority bodies.
- Waiting replies require the active signed attempt/revision/authority anchor;
  expiry cancels the attempt. Retry snapshots authority again and preserves all
  previous attempts and run generations.
- Completion deliveries carry immutable result quality, gaps, evidence, and
  artifacts. Read-only work closes with Comments; controlled writes close with
  Commit or PR. Missing write artifacts or structured verification evidence are
  explicit `with_gaps` result gaps. Delivery retry/dead-letter state cannot
  mutate the result.
- Feedback is linked to delivery, attempt, and result. Only positive feedback
  on an immutable result creates a pending knowledge hint.

## Focused automated evidence

```text
bun test tests/coding-task.test.ts tests/task-admission.test.ts tests/dispatcher.test.ts
117 passed, 0 failed, 572 expectations, 3 files

bun run typecheck
passed
```

Migration and durable-store focus also passed:

```text
bun test tests/coding-task-v2-store.test.ts tests/registry.test.ts
22 passed, 0 failed, 122 expectations, 2 files
```

The source scan for `status.*partial`, `partial.*status`, and
`resumable.*partial` found only backward-compatible executor/foreground run
translation and legacy schema migration code. No current CodingTask status
union or SQL CHECK contains `partial`.

Doctor exposes only counts and opaque IDs for:

- attempts without schedules;
- authority/spec mismatches;
- completed attempts without results;
- pending attempt/delivery outbox intents; and
- dead-letter deliveries.

Tests verify that diagnostic serialization excludes task requests, result/card
content, actor labels, provider identifiers, credentials, and local paths.

## Complete automated evidence

```text
bun test
389 passed, 0 failed, 2563 expectations, 42 files

bun run typecheck
passed

bun run compile
passed; 635 modules bundled; dist/voxloom compiled; 1 private build path neutralized

bun run smoke:compiled
blocked: compiled provenance is dirty

git diff --check
passed
```

The compiled binary was rebuilt after commit `297bc1d` while the VoxLoom source
tree was clean. The smoke then passed revision matching and failed only the
source-cleanliness assertion. The separately linked Flyclaw Runtime was at
commit `d092eefab56531853c665a8a955766ca24d2d40b` with pre-existing modified
architecture-model files and untracked build/review assets. Those unrelated
Runtime files were not changed or cleaned by this work.

No push, merge, deployment, or real-provider acceptance is claimed by this
automated receipt.
