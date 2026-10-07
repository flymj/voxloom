# Streaming Default Readiness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the production streaming failures, enable streaming by default behind verified channel capabilities, and validate the complete flow before dual remote submission.

**Architecture:** Keep the parent event log authoritative. Separate worker delivery reliability, task lifecycle persistence, card delivery barriers, and connection-specific capability verification. Existing unsupported connections retain legacy delivery.

**Tech Stack:** TypeScript, Bun, SQLite ledger, parent/worker RPC, DingTalk task cards.

**Spec:** `docs/superpowers/specs/2026-10-06-agent-run-event-stream-evaluation.md`, acceptance E1–E17.

## Global Constraints

- 群里不流式展示正文，只展示状态与阶段。
- 调试轨迹与用户事件流分开存、分开读。
- 最终正文仅任务本人可读；保留 30 天且每用户最近 500 个任务，未终结任务不淘汰。
- 执行恢复不在范围内；已持久完成的结果继续投递。
- Use synthetic credentials, accounts and transports for verification; no real user secrets or external messages.
- Preserve explicit streaming=false, capability gates and unrelated changes. Submit distinct commits to alibaba/master and origin/main.

## Review Focus

- Resumed execution reuses batch sequence 1: new round output must survive.
- Interrupted interim card update: final delivery must remain possible and durable.
- Worker retries fail repeatedly: an unacknowledged chunk must never be replaced by another chunk at the same sequence.
- Verdict from another connection/template: that connection must retain legacy delivery.
- Long result or restart after completion: full final text remains readable, with exactly one terminal.

### Task 1: Reliable worker batches

**Files:** `src/executor/executor-main.ts`, a focused sender helper if needed, transport regression tests.
**Interfaces:** Preserve the existing events RPC `{runRound,batchSeq,events}`. Unknown-method remains explicit old-parent compatibility; other failures keep the original batch for retransmission.

- [x] Write and run failing tests for repeated failures followed by recovery and ordered subsequent batches.
- [x] Implement bounded ordered acknowledgement/retry handling without reused sequence payloads.
- [x] Run sender and executor compatibility tests; review permanent failure behavior.

### Task 2: Connection capability and diagnostics

**Files:** `e0-verdict.ts`, `channel-streaming-ports.ts`, DingTalk adapter, `app.ts`, corresponding tests.
**Interfaces:** Resolve verified policy against the actual connection ID and effective task-card template; persist fixed diagnostic codes through existing task trace storage.

- [x] Add failing identity-mismatch and production trace wiring tests.
- [x] Bind capability checks to the requested connection/template and wire safe delivery diagnostics.
- [x] Run channel mode, rollout, adapter and production wiring tests.

### Task 3: Preserve long event bodies

**Files:** `run-events/producer.ts`, console personal-task event parser, their regression tests.
**Interfaces:** Keep existing event page shape; preserve full admitted body text and align parser bounds with producer/checkpoint behavior.

- [x] Reproduce 70,000-character accumulated and direct commits, including tail markers.
- [x] Remove silent truncation and align validation with an explicit resource bound.
- [x] Verify full text replay and parser acceptance after log reopen.

### Task 4: Durable task and card lifecycle

**Files:** `personal-tools/service.ts`, `run-events/parent-sink.ts`, `dispatch/stream-pump.ts`, actual-ledger and service integration tests.
**Interfaces:** Parent sink owns serialized result/terminal persistence; coordinator can idempotently observe existing terminal. Delivery barriers become final only after actual terminal publication.

- [x] Add failing real-service tests for resumed-round sequence 1 and finished task log/reopen.
- [x] Fix per-round deduplication, drain/persist before retirement, and recovered final status/result.
- [x] Add actual-ledger timeout, fallback restart and terminal-first-card tests.
- [x] Keep interim timeout from consuming final fallback identity; acknowledge successful fallback durably; finalize terminal-first cards.
- [x] Run event, coordinator, ledger and private-task regressions.

### Task 5: Enable and validate

**Files:** `src/config/settings.ts`, settings regression tests, rollout documentation, generated console bundle.

- [x] Add absent-setting/explicit-false regression tests; enable default only after Tasks 1–4 pass.
- [x] Regenerate console bundle and run dependency install, complete tests, typecheck, compile and compiled smoke, using clean source fixtures where provenance checks require them.
- [x] Independently review integrated diff and address findings.
- [x] Commit streaming fixes, validate both independent histories, cherry-pick and push with explicit dual refspecs.

## Validation outcome

GitLab: 405/405 files covered, 6,942 pass and four retained Task5 qualification failures. Origin: 415/415 files covered, 7,027 pass and the same four qualification failures. Full account flow, new streaming regressions, typechecks, compile and standard compiled smoke pass on both histories. The four existing isolation gates remain visible and unweakened; the full suite is not claimed green. See `docs/verification/2026-10-07-streaming-default-receipt.md` for exact limits, source commits and receipts.
