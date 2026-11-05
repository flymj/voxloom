# Authoritative Provider Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Remove upstream-missing provider models after explicitly replacing affected Agent model references.

**Architecture:** Extend the provisions-backed discovery/apply workflow with a stale-safe reference plan. Keep replacement selection and the missing-model list in the existing provider detail preview. Apply safe Agent replacements before the existing fenced catalog removal.

**Tech Stack:** TypeScript, Bun, SQLite Registry, existing DOM Console.

## Global Constraints

- Reuse the clean active checkout at `a87288cc`; preserve unrelated source work elsewhere.
- Do not rewrite active Run snapshots or immutable Agent revisions. Do not widen sharing.
- Replacement targets are already registered surviving models; failed deletion retains old models and reports the outcome.
- No production model selection or group test messages. Dual remote publication is required for landing changes.

### Task 1: Discovery and safe replacement application

**Files:** `src/admin/platform-provider-models.ts`, a focused provider replacement helper, `src/admin/admin-service.ts`, `src/admin/console-server.ts`, relevant model reference helper, `tests/platform-provisions-api.test.ts` and a dedicated replacement test file.

**Interfaces:** `previewPlatformProviderModels` returns existing provider/revision/models/missingModels plus `syncToken` and `usages: Array<{modelId,upstreamModel,globalDefault?,needsDefaultReplacement?,agents:Array<{agentId,displayName,fields:string[]}>}>`. Apply accepts `{revision,models,syncToken,replacements:Array<{fromModelId,toModelId,agentId?:string}>}`. Scoped choices replace that Agent's explicit fields; unscoped choices cover session/platform defaults. The token binds upstream and affected reference state. Existing manual add/delete requests without a token retain their explicit behavior.

- [ ] RED: exercise an old primary, backup and memory reference; applying without a selection is rejected without writes, applying an explicit surviving selection updates references and deletes the old source and Runtime catalog entry.
- [ ] RED: stale Agent revisions, invalid/deleted replacement, primary/backup alias collision, active Run reference, disabled Agent and failed discovery leave the catalog intact.
- [ ] GREEN: implement read-only usage collection, token validation, atomic revisioned replacement writes and existing guarded source synchronization. Preserve share/default behavior and report partial outcomes explicitly.
- [ ] Verify: `bun test tests/platform-provisions-api.test.ts tests/platform-model-sync.test.ts tests/provider-model-replacements.test.ts` and server typecheck.

### Task 2: Preview controls

**Files:** `src/admin/console/client/features/settings/platform-models.ts`, `tests/console-client/platform-models.test.ts`, generated Console bundle.

- [ ] RED: missing old model is visibly scheduled for deletion and absent from selected models; application waits for every required replacement; payload captures the exact token and replacement IDs.
- [ ] GREEN: show removal rows, affected Agent names/roles, accessible replacement selectors, stale/partial outcome messages, and explicit confirmation. Existing catalog and plan state control candidate availability.
- [ ] Verify: `bun test tests/console-client/platform-models.test.ts tests/console-client/settings.test.ts` and Console typecheck; regenerate the bundle only after tests pass.

### Task 3: Review and release

- [ ] Obtain one whole-change review, fix important findings with failing regressions first.
- [ ] Run frozen install, focused integration tests, full verification (record existing baseline failures), matched server typechecks, both builds and compiled smoke.
- [ ] Publish equivalent commits to GitLab master and Origin main, deploy the validated binary, verify read-only live health and assets. Preserve backups and unrelated work.

## Review Focus

Concurrent new references, private/shared identity collisions, pinned historical Agent revisions, platform defaults, explicit empty upstream lists, and failed writes must not produce dangling selections or silently broaden authority. The broad suite already has builtin digest/legacy fixture/Git filter failures and timing-sensitive Console command fixtures; keep raw outcomes distinct from isolated reruns.
