# Provider Manager Implementation Plan

> Execute inline with the approved sidebar/detail design; preserve unrelated working files.

**Goal:** Make platform provider management usable and repair synchronization and deletion.

**Architecture:** A focused platform-models feature embedded in managed operator settings; provisions remain the source of truth and Runtime supplies discovery/probe results. Revision checks and existing reference fences protect mutations.

**Tech Stack:** TypeScript, Bun, existing DOM components and CSS tokens.

## Global constraints

- Preserve unrelated changes and participant/shared-provider boundaries.
- Use apply_patch for project text edits.
- Preserve credential secrecy, metadata, existing model registrations and sharing by default.
- Do not send test messages to groups or delete production providers during validation.

## Tasks

- [x] Add failing API regressions in tests/platform-provisions-api.test.ts: preview-only discovery, revision-checked synchronization, unchanged sharing, failed discovery and reference-blocked deletion.
- [x] Implement src/admin/platform-provider-models.ts and provisions discovery/sync routes in src/admin/console-server.ts. Sync takes `{ revision, models }`, checks the revision inside mutateProvisionsRoot, preserves provider metadata, and intersects existing shares only with explicitly retained models.
- [x] Add frontend regressions for managed settings and the new platform-models feature: selection/search, preview/apply, correct deletion route, protected references and stale/disposed requests.
- [x] Implement sidebar/detail workspace in src/admin/console/client/features/settings/platform-models.ts, embed it in settings/index.ts, and style it in account.css. Retain manual model registration and model probes. The managed supply view now contains authorization counts and searchable grant selection instead of provider credentials and mutations.
- [ ] Run targeted tests, frozen install, bun test, typecheck, rebuild Console, compile/smoke as required; inspect wide and narrow layouts. Resolve failures caused by this change and distinguish baseline failures.
- [ ] Review diff and publish both histories if committing. Deploy only the verified candidate, preserving unrelated production work.

## Validation evidence

- Targeted regression: 115 pass, 0 fail, 779 assertions across settings, provisions, platform-models and platform-provisions-api.
- Full typecheck passes against clean Runtime 0713af1c01cfdf7f12572bf54ab4765c1d0534d2 (the deployed Runtime revision).
- Browser checks: desktop and 390px layouts, no document overflow or page errors; connection edit, manual registration and model synchronization exercised on a local fixture. No production configuration changed during testing.
- Independent review found no important correctness, security or usability regression.
- Release verification uses the deployed VoxLoom base 4ae2b9d9cecaf296322d22ca6b65d21080ef6ccf and Runtime 0713af1c01cfdf7f12572bf54ab4765c1d0534d2. Original workspace and Runtime uncommitted changes are preserved.
