# DingTalk Generation Metadata Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show the actual model, generation duration, character throughput, and completion time on completed VoxLoom DingTalk answer cards while preserving every existing card behavior.

**Architecture:** Derive one provider-neutral `generationMeta` string from runtime facts at the delivery boundary. Carry that field through foreground streaming, background coding delivery, and DingTalk card payloads. The DingTalk template only renders the already-formatted line in its completed state, so feedback, copy, streaming, and failure behavior remain unchanged.

**Tech Stack:** Bun, TypeScript, DingTalk interactive cards, `bun:test`

**Spec:** In-chat design approved 2026-08-31

---

### Task 1: Add deterministic generation metadata formatting

**Files:**
- Create: `src/presentation/generation-metadata.ts`
- Create: `tests/generation-metadata.test.ts`

- [x] Write tests that independently assert Unicode character counting, duration formatting, speed calculation, completion time, and safe handling of zero duration.
- [x] Run `bun test tests/generation-metadata.test.ts` and confirm it fails because the formatter does not exist.
- [x] Implement the smallest pure formatter that returns `<model> · <duration> · <speed> 字/秒 · 生成于 <HH:mm>`.
- [x] Run the focused test and confirm it passes.

### Task 2: Carry metadata through streaming and finalized delivery

**Files:**
- Modify: `src/channels/contracts.ts`
- Modify: `src/channels/dingtalk/openapi.ts`
- Modify: `src/channels/dingtalk/adapter.ts`
- Modify: `src/dispatch/stream-delivery.ts`
- Modify: `src/dispatch/dispatcher.ts`
- Modify: `src/coding/delivery-presentation.ts`
- Modify: `src/coding/notification-service.ts`
- Modify: `tests/dingtalk.test.ts`
- Modify: `tests/stream-delivery.test.ts`
- Modify the closest coding-delivery test that observes the final card payload.

- [x] Add failing tests showing an empty metadata field at stream creation and the computed metadata field at completion/finalized delivery.
- [x] Run the focused tests and confirm the new assertions fail for the intended missing-field behavior.
- [x] Extend provider-neutral contracts and populate metadata from the actual model ID, runtime output start, completion time, and final visible content.
- [x] Keep metadata absent from pending/writing/error presentation and preserve feedback/copy behavior.
- [x] Run all affected tests and confirm they pass.

### Task 2B: Split question and coding card templates without breaking existing connections

**Files:**
- Modify: `src/domain.ts`
- Modify: `src/storage/registry.ts`
- Modify: `src/admin/admin-service.ts`
- Modify: `src/admin/console-server.ts`
- Modify: `src/admin/console-assets.ts`
- Modify: `src/cli.ts`
- Modify: `src/channels/dingtalk/adapter.ts`
- Modify: `src/dispatch/dispatcher.ts`
- Modify: `src/coding/notification-service.ts`
- Modify the focused registry, CLI, admin, channel, dispatch, and coding tests.

- [ ] Add failing tests for a nullable `codingCardTemplateId`, configuration round trips, coding-template delivery, and fallback to the question template.
- [ ] Add a registry schema migration that preserves existing connection data and defaults the new field to null.
- [ ] Expose the optional coding template through CLI and the admin console.
- [x] Route general assistant streams only to `streamingCardTemplateId`; route coding streams and finalized coding results to `codingCardTemplateId ?? streamingCardTemplateId`.
- [ ] Permit DingTalk delivery through either configured template while rejecting unrelated template IDs.
- [ ] Run all affected tests and confirm compatibility fallback and explicit split routing pass.

### Task 3: Update, publish, and synchronize both DingTalk card templates

**Files:**
- Modify: `assets/dingtalk/voxloom-ai-card-template.json`
- Create: `assets/dingtalk/voxloom-coding-card-template.json`

- [ ] Finish the question template's `generationMeta` row in the completed state only.
- [ ] Create a separate coding template with coding-specific pending, result, partial/waiting, and failure language while retaining feedback and copy controls.
- [ ] Preview pending, completed, failed, light, and dark states for both templates.
- [ ] Save and publish both templates with the user's confirmed authorization.
- [ ] Export both published templates and synchronize the repository assets.
- [ ] Run the complete test suite and type/build checks, then inspect the final diff for unrelated changes.
