# Durable CodingTask attempts automated verification receipt

**Date:** 2026-08-30 (Asia/Shanghai)

**Focused implementation gate:** PASS

**Complete compiled/provenance gate:** PENDING Task 9

This receipt covers the durable logical-task, immutable-attempt/result,
reference, authority, waiting, delivery, feedback, migration, and diagnostic
implementation. It does not claim a real DingTalk or Feishu provider run.

## Model and migration evidence

- Logical tasks own conversation lineage; explicit retry/continue creates a new
  immutable attempt. Ordinary follow-ups are new tasks and may carry bounded
  immutable result references.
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
  Commit or PR. Delivery retry/dead-letter state cannot mutate the result.
- Feedback is linked to delivery, attempt, and result. Only positive feedback
  on an immutable result creates a pending knowledge hint.

## Focused automated evidence

```text
bun test tests/dispatcher.test.ts tests/doctor.test.ts tests/domain.test.ts
73 passed, 0 failed, 314 expectations, 3 files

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

## Pending final evidence

Task 9 must record fresh results for:

```text
bun test
bun run typecheck
bun run compile
bun run smoke:compiled
git diff --check
```

The compiled provenance smoke is expected to fail closed if the separately
linked Flyclaw Runtime source remains dirty. That external condition must be
reported separately and must not be hidden by modifying unrelated Runtime
files.

No push, merge, deployment, or real-provider acceptance is claimed by this
intermediate receipt.
