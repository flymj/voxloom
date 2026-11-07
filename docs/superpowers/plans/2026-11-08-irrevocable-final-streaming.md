# Irrevocable Final Streaming Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Finish necessary checks before final delivery and never withdraw final streaming for quality review.

**Architecture:** Opt-in `final_delivery_policy=irrevocable_v1` wraps the canonical Runtime kernel. Existing harness loops produce internal candidates and retain their gates. After canonical completion admission, a separate tool-free delivery request streams the checked task result; no completion gate runs after delivery starts. Execution attestation and delivered text remain distinct.

**Tech Stack:** TypeScript, Bun, embedded Flyclaw Runtime, VoxLoom.

**Spec:** ../specs/2026-11-08-irrevocable-final-streaming-design.md

## Global Constraints

- Quality review must not withdraw or retry final delivery.
- Cancellation, permission and safety controls remain effective.
- Transport interruption retains permissible delivered text and reports interruption.
- Legacy Runtime must not claim the new policy; explicit versioned opt-in is required.
- Both repositories publish to both independent histories; preserve unrelated work.

## Review Focus

- Tool turns and rejected drafts must never appear as final delivery.
- Provider failures after the first final token must retain the delivered prefix without retry.
- User cancellation still terminates; no fabricated completed delivery.
- Completion evidence covers the checked task candidate, not a newly generated delivery wording.
- Shared model limits still apply to final generation, and exhaustion must be explicit.

### Task 1: Runtime final-delivery boundary

**Files:** create `agent-core/src/agent-run/harness/final-delivery.ts` and `.test.ts`; modify `kernel.ts` and `native-v2.ts` feature advertisement.

**Interfaces:** `streamFinalDelivery(input, services, checkedEvents): AsyncGenerator<HarnessEventModel>` wraps the existing kernel stream; metadata `final_delivery_policy: "irrevocable_v1"` enables it.

- [ ] Write tests asserting rejected/tool candidates have no public output, admission precedes final request, final tokens arrive before model stop, no post-delivery gate/retry, interruption preserves prefix, cancellation and model budgets remain effective, legacy path unchanged.
- [ ] Run focused tests and observe failure.
- [ ] Implement candidate quarantine and tool-free real-time final generation. Preserve the attested task answer separately from delivery text; interrupted delivery ends partial, without fabricated task failure or text acceptance.
- [ ] Run focused tests, Runtime typecheck and full suite; review contract changes.
- [ ] Commit Runtime changes and publish both histories.

### Task 2: VoxLoom integration and retention

**Files:** Runtime request construction in `src/accounts/personal-tools/service.ts` / executor adapter; `src/accounts/personal-tools/run-events/projection.ts`; focused integration tests; deployment pins and operator documentation.

**Interfaces:** opt in only against the embedded Runtime that advertises `irrevocable_final_delivery_v1`; consume existing `run.output.*` plus delivery phase metadata.

- [ ] Write failing integration tests for policy activation, no silent legacy guarantee, raw `termination_gate` compatibility mapping and interrupted final text.
- [ ] Run tests and observe failure, then implement the smallest integration.
- [ ] Run focused regression tests, typecheck, compile and compiled smoke with pinned Bun/Runtime.
- [ ] Perform fresh whole-change review and fix material findings with regression tests.
- [ ] Commit and publish both histories.

### Task 3: Deployment and verification

- [ ] Back up current binaries, deploy the verified build locally and build/deploy on 30.21.200.104 with updated Runtime pin and installed rg.
- [ ] Verify binary source provenance, service health and executor connectivity on both machines.
- [ ] Report deployed SHAs and any remaining validation limitation accurately.

## Execution ledger

Design approved by user 2026-11-08. Native execution follows existing authorization.
Pre-flight: Task 2 consumes Task 1 policy feature and events; additive opt-in keeps legacy consumers unchanged.

Task 1 implemented: Runtime GitLab e1c2f104 / Origin 81ec519c. Focused Runtime tests 164 passed; typecheck and Aerie contracts passed. Full suite qualification is recorded separately.
Task 2 implemented: focused VoxLoom regression 282 passed; all four typechecks passed.
Ruling: only streaming governed Generic runs opt in; the hardened isolated personal path retains its existing protocol because changing that assembly would require a separate authority/budget contract.
Ruling: candidate admission commits execution before a separate real-time final generation. Checked task answer and delivered wording are distinct; final generation counts against original turn/token/cost ceilings and cannot execute tools.
Review: fixed candidate fallback on empty/interrupted output, untrusted partial-candidate publication, thrown cancellation classification, actual native tool event detection, recovery status precedence and crash-prefix reconstruction. Regression tests observed RED then GREEN. VoxLoom marks interrupted delivery including terminal-only replay.
Compiled qualification found the deterministic doctor model needed a separate delivery script. Added that script without skipping the production delivery path. Broad Runtime tests exposed a legacy async-generator forwarding timing regression; direct delegation restores legacy timing. Final policy now additionally requires an explicit persisted per-run opt-in, including snapshots and successors. The focused policy suite passes 197 tests; app/domain regression 42 and capability compatibility 11 also pass. Three unrelated provider/config golden failures reproduce on an archived ce8b50af baseline.
