# Agent Backup Model Implementation Plan

**Goal:** Configure one backup for each Agent and continue its existing task automatically after primary failure.

**Architecture:** VoxLoom owns revisioned Agent configuration, model access and user-facing status. Runtime owns the once-only switch inside the existing execution loop, before terminal settlement. Shared interface: optional `backup_model_id` on `runtime.coding.submit_run`; host field `backupModelId: string | null`; durable model failover event carries primary, backup and safe reason.

**Tech stack:** TypeScript, Bun, existing registry migrations, Console DOM forms and embedded Runtime.

## Constraints

- Preserve original repository dirty work; operate in the isolated worktrees.
- Add project text with apply_patch. Stage only task files.
- No duplicate tool effects, replayed approvals, authority widening, cancellation bypass, provider cursor reuse or infinite model loops.
- Keep default behavior unchanged for Agents without a backup.
- Publish landing commits to both independent histories in each affected repository.

## Tasks

- [x] Runtime worker: add failing scripted-gateway cases, pinned submission contract, bounded in-loop failover in general and coding execution paths; expose durable switch event. Inspect strict request ownership before implementation.
- [x] VoxLoom worker: add failing storage/UI/dispatch regressions, nullable Agent field and revision migration, editor selection, host access validation, pinned dispatch plumbing, reference/deletion and export/import handling.
- [x] Coordinator: review both tasks and run integrated real embedded-Runtime fixtures; show a meaningful switch status without publishing an early failure.
- [ ] Run focused tests, typechecks, full default validation and compiled smoke using matching deployed dependency sources. Record environmental failures separately and run the failed cases with the required fixtures when possible.
- [ ] Review changes, submit equivalent changes to both histories, build a clean candidate, deploy and check the expected revisions without sending test messages to groups.

## Verified evidence

- Runtime focused execution/continuation/approval/provider tests: 208 pass, 1529 assertions; optional completion stop metadata and observation compatibility: 31 pass, 259 assertions. Runtime typecheck and Aerie contract verification pass.
- Runtime Origin publication line: 116 focused tests pass and typecheck passes.
- VoxLoom worker focused batch: 402 pass, 2386 assertions. Latest chat/registry/API cases: 26 pass. Coordinator integrated selection/dispatch/UI/projection batch: 219 pass, 1238 assertions. Real private-backup executor lifecycle and shared-primary-to-private-backup failover pass.
- Server and Console typechecks pass. Independent review findings for sealed tool requests, upstream aliases, successor selection and completion-only chat were fixed and reviewed again.
- Existing broad verification remains non-green: the preceding VoxLoom baseline run had 12552 pass, 25 skip and four failures (KB fixture source, builtin package refs, legacy schedule fixture, host Git filters). With the required source/interpreter, KB E2E reruns pass. Runtime broad run hit a hook cancellation watchdog; isolated hook tests pass, while unchanged memory reference hydration still fails separately. These failures are not hidden or rewritten as feature passes.
