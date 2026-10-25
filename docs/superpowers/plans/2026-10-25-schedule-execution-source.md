# Schedule Execution Source Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Preserve the confirmed execution conversation when scheduled delivery changes, then restore and verify the two production daily reports.

**Architecture:** Persist execution source and delivery independently, snapshot both per occurrence, and derive old execution sources only from authenticated creation provenance. Admit tasks using execution context and address stream cards using delivery context. Keep existing live authority and privacy fences.

**Tech Stack:** TypeScript, Bun, SQLite, embedded Flyclaw Runtime, DingTalk AI cards.

**Spec:** `docs/superpowers/specs/2026-10-25-schedule-execution-source-design.md`

## Global Constraints

- Preserve unrelated dirty files and live schedules; retain schedule IDs and historical receipts.
- Never replace a shared identity with a personal identity merely to make a run pass.
- No dependency or Runtime upgrade; production Runtime is `9720a6f92a0824b65efe383f8615e6b7b7f093e5`.
- Push distinct commits to `alibaba` with `HEAD:master` and `origin` with `HEAD:main`.

## Review Focus

- A destination edit from another Agent must not alter execution authority or workspace.
- A group-created task privately delivered to its initiator must execute as the authorized group identity.
- Lost or contradictory legacy provenance must fail before any model or external action.
- Revocation after enqueue or while a card send is awaiting must prevent unauthorized execution/publication.
- Retries, migration and restart must preserve occurrence identity and previously delivered results.

### Task 1: Source persistence and provenance

**Files:** `schedule-store.ts`, `control-store.ts`, new source helper if needed; store and migration tests.

**Interfaces:** Produces typed immutable schedule execution source, occurrence source snapshots and authenticated legacy recovery. Consumes original request/Agent and matching channel intake.

- [x] Write store/migration tests for immutable source, source snapshots, cross-Agent update and missing legacy provenance; run and observe failures.
- [x] Add source schema and transactional migration/recovery without rewriting delivery or history.
- [x] Run focused store/migration tests; commit source persistence.

### Task 2: Independent admission, workspace and delivery

**Files:** `self-schedule.ts`, `schedule-conversation.ts`, `schedule-host.ts`, `service.ts`, `channel-coordinator.ts`, stream visibility/send adapters as needed; schedule integration tests.

**Interfaces:** Consumes Task 1 execution source; produces source-based channel admission and destination-based stream records. Live authority must independently validate both.

- [x] Write failing cross-conversation, private group, source revocation, restart and workspace-continuity regressions.
- [x] Capture source at creation; use the occurrence's source for task context and independent destination for every send.
- [x] Run focused integration tests and typecheck; commit behavior fix.

### Task 3: Review, submit, recover and verify production

**Files:** bounded operator recovery helper/tests if needed; verification receipt.

**Interfaces:** Consumes verified source model and original production creation records; produces backed-up corrected records and verified private deliveries.

- [ ] Run `bun run verify`; review the whole change and address material findings with regression tests.
- [ ] Submit both remote histories and build/deploy the verified revision with the existing Runtime.
- [ ] Back up stores, restore the two plans' proven flymj execution source and private recipient; preserve timing and history.
- [ ] Trigger one bounded occurrence per plan and verify runtime completion, correct source/workspace and private DingTalk receipt.
- [ ] Record final evidence and report any remaining limitation.
