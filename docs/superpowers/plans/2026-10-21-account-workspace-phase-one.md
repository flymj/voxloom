# Account, Agent and Conversation Workspace Phase One

> **For agentic workers:** Use test-driven implementation and one independent whole-change review. The user has authorized implementation, deployment, and dual-remote submission.

**Goal:** Stable account/Agent/conversation file scopes with explicit adoption of existing repositories and schedule state, preserving memory stores.
**Architecture:** A trusted dispatch workspace scope is independent of Runtime session identity. Executor-local persistent bindings allocate isolated scope roots or adopt verified existing directories in place. Existing account/Agent personal memory identities stay fixed; rebinding an installation to a different Agent isolates future group memory without deleting the prior store.
**Tech Stack:** TypeScript, Bun SQLite, authenticated executor link.
**Spec:** docs/superpowers/specs/2026-10-21-account-workspace-path-boundary-design.md

## Global Constraints

- Preserve all existing user data; never clone, reset or clean existing repositories during migration.
- Baselines are arbitrary existing files, not schedule table fields; inventory and verify before enabling new bindings.
- Personal memory UUID namespace and existing database paths remain unchanged.
- Workspace scope comes from trusted admission, never model input; no parent-provided host root in normal dispatch.
- Separate group contexts and Agent instances; keep original-group delivery and existing permission checks.
- Phase one provides directory/context isolation, not the full OS isolation and public-path overhaul in the broader spec.
- Preserve unrelated dirty files; stage only task files; submit separate-history cherry-picks to both remotes.

## Review Focus

- Old session reset must not reassign a file root to another account or group.
- Old schedules must not silently bootstrap missing baseline state.
- Adoption must reject ambiguous ownership and symlink escapes.
- Changing Agent binding must preserve old memory while withholding it from the new Agent.
- Runtime conversation transcripts must not be merged by stable file roots.

## Task 1: Inventory and migration evidence

- [x] Inspect production registry/control/executor metadata read-only; enumerate repositories and state without credentials.
- [x] Add operator inventory/adoption utility with explicit manifests, hashes and no user payload output by default.
- [x] Test legacy repository/baseline continuity and ambiguous mapping refusal using fixtures.

## Task 2: Executor workspace bindings

Files: src/executor/workspace-bindings.ts, src/executor/link-server.ts, src/executor/executor-main.ts; corresponding tests.
Interface: trusted versioned workspace {accountId,agentOwnerId,agentId,contextKey}; executor-owned binding registry maps it to a root.
- [x] Fail-first tests: stable roots, account/Agent/group separation, in-place legacy adoption, conflicts and symlinks rejected.
- [x] Implement persistent bindings and strict dispatch schema; preserve unscoped legacy behavior and runtime sessions.
- [x] Verify artifact root and write authorization use selected binding.

## Task 3: Trusted parent scopes and memory continuity

Files: src/accounts/personal-tools/workspace-scope.ts, service.ts, tests; registry.ts and rebind tests.
- [x] Fail-first tests for personal vs group vs schedule scope selection and Agent/account separation.
- [x] Dispatch stable file scope independently of conversation session; scheduled occurrences retain original idempotency/session semantics.
- [x] Preserve personal memory stores and isolate future group Agent rebindings without deleting historical stores.

## Task 4: Validate, migrate and release

- [x] Review integrated diff and fix actionable findings.
- [ ] bun install --frozen-lockfile; bun run verify, with outputs retained outside repository.
- [ ] Capture consistent production pre-cutover evidence and backups; adopt only proven legacy roots; unresolved schedules explicitly gated.
- [ ] Build pinned clean sources, deploy candidate, restart all affected services and verify revision/health/data continuity.
- [ ] Commit task changes, push alibaba HEAD:master; cherry-pick onto origin-publish and push origin HEAD:main; verify both remote tips.

## Implementation decisions from inventory/review

- Workspace file identity does not change for a generic bindingEpoch revision: actual principal/Agent/scene and shared-identity partition define ownership. Rechecking authorization remains mandatory. This preserves migrated roots across same-Agent rebinds.
- Legacy schedules have independent state in separate occurrence directories. Persist a separate schedule state scope nested in the original account/Agent/scene, retaining occurrence-specific Runtime sessions. Do not merge arbitrary state from different plans. A manual execution of the same plan uses the same schedule scope. Operator adoption/block manifests must cover every pre-existing active plan before rollout.

- Active file execution holds the workspace lease; an idle, fully settled question releases it and resume reacquires it. Per-run temporary MCP mounts have grant-unique prefixes while retaining explicit run-only server selections.
- Validation uses clean Runtime c5b427c4, compatible KnowLoom 01b5f301 (managed-build.v1 contract), and Aerie IME source 5f08318 (byte-identical committed bundle). Unrelated working changes in sibling repositories and generated IME remain excluded.

- Fresh file-dependency installs require the existing Runtime fixture layout: `node_modules/@aerie/migration_fixtures` points to the pinned Runtime migration_fixtures directory. This is dependency setup, not a product source change.
- A dispatch start timeout retains the workspace fence and private model registration until actual Runtime settlement; late starts cancel the exact original run.

## Local-only continuity follow-up

- The production rollout is paused at the user's request. Keep production services on their original binary. Collect source evidence read-only; install and test follow-up changes on the local machine only.
- Rebuild migration decisions from the alias-only production fixtures. Do not reuse the initial operator cutover proposal: creator reports and repository caches are not proof of a valid monitor cursor, and a valid external state file is not proof that an installed Skill points to it.
- Preserve exhausted once schedules, deleted schedules, occurrence keys, delivery receipts, revisions and destinations exactly. `enabled` alone does not mean a schedule has a future occurrence; migration must never resume exhausted schedules.
- Preserve shared group memory as one installation-owned resource. Participation and nullable historical Agent provenance do not establish personal ownership. Retain pending, active, forgotten, rejected, expiration and tombstone state without cloning a shared group into private stores.
- Retain linked-source ownership; history visibility does not move old requests, credentials or file roots into the canonical account's namespace.
- Before adopting a legacy directory, verify the effective Runtime root and session. A legacy read-only allocation used its `runtime-root` child; adopting its parent loses relative file and transcript visibility even when the bytes still exist. Use the host-persisted session digest to adopt the exact existing child and refuse contradictory bindings.
- Admission authority needs an independent check. A platform Agent reachable through a channel binding is not automatically granted to personal task-page schedules. File migration must not invent such a grant.
- Synthetic local cases cover observed schedule shapes, cursor schemas, shared memory lifecycle, linking history and the read/write upgrade boundary. They contain no real identity IDs, private paths, prompts or memory bodies. Private operator reports remain outside this repository.
