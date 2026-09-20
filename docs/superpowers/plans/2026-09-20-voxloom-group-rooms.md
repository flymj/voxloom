# Shared Room Implementation Plan

> **For agentic workers:** Use test-driven implementation with independent ownership and a whole-change review.

**Goal:** Create mixed human/Agent rooms in pzone-chat with shared history and bounded automatic @ replies.

**Architecture:** VoxLoom stores canonical history, membership, authorization sponsors and durable reply chains. Workers receive immutable history snapshots; pzone-chat consumes the same room API.

**Tech Stack:** TypeScript, Bun, SQLite, Solid/OpenTUI.

**Spec:** ../specs/2026-09-20-voxloom-group-rooms-design.md

## Global constraints

- Preserve existing direct rooms, account authentication and Ctrl+Q logout behavior.
- Groups contain public Agents; execution is tools-free and room isolated.
- Complete published history through trigger, maximum 256 KiB; never silently truncate.
- Maximum 12 runs per chain, 3 per Agent, no self-trigger, durable stop.
- Preserve unrelated dirty files; VoxLoom uses two unrelated publication histories.

## Review focus

- Multiple Agents owned by one account must not collide in inbox deduplication.
- Removed humans/Agents must not retain access through in-flight runs or client caches.
- Replayed requests keep their first target selection even after membership changes.
- Oversized history and exhausted budgets must end predictably without retry loops.
- Human-only room messages and another Agent's replies must be present in model input.

## Task 1: Canonical room storage

Files: src/chat/model.ts, store.ts, mentions.ts, tests/chat-store.test.ts and new group tests.

Interface: createGroup(user,{title,humans,agents}); renameRoom; addMembers; removeMember; stop; admitMessage(user,roomId,body,key,targets); pendingRelays; relay; runAllowed. ChatRun adds context, chainId and initiatorUserId; ChatRoom adds ownerActorId.

- [x] Add failing migration, aliases, membership, fanout, complete-context and durable chain tests.
- [x] Implement migrations and transactional admission/routing, preserving direct admission.
- [x] Run `bun test tests/chat-store.test.ts tests/chat-group-store.test.ts` and inspect failures.

## Task 2: HTTP admission and coordinator

Files: src/chat/http.ts, coordinator.ts, src/channels/workbench/adapter.ts, tests/chat-http.test.ts, tests/chat-coordinator.test.ts.

- [x] Add HTTP tests creating a mixed room, human-only posts, mention fan-out, creator-only membership edits and member stop.
- [x] Resolve exact human usernames through AccountStore; Agent IDs through current public directory. Reauthenticate after body reads.
- [x] Route published outputs through store.relay; enforce store authorization plus current publication before/after worker I/O.
- [x] Test in-flight target removal, Agent-authored relays, sponsor revocation, stop and replay.
- [x] Run `bun test tests/chat-http.test.ts tests/chat-coordinator.test.ts`.

## Task 3: Worker context and deduplication

Files: src/channels/chat/adapter.ts, src/dispatch/dispatcher.ts, focused context helper and adapter/runtime tests.

- [x] Add failing same-owner fan-out and immutable shared-context tests.
- [x] Expand strict run validation; derive internal transport IDs from message plus target; preserve old run replay.
- [x] Render canonical room transcript as conversation data and disable partial workspace recent context for canonical runs.
- [x] Test actual Agent sender, private/public authorization, complete unmentioned history and direct isolation.
- [x] Run focused adapter/dispatcher/runtime tests and typecheck.

## Task 4: pzone-chat rooms

Files: PZone tui/src/voxloom-api.ts, types.ts, api.ts, store.ts, components/dialogs.tsx, composer.tsx, sidebar.tsx, screens/chat.tsx and tests.

- [x] Add failing API and UI tests for create/invite/remove/rename/stop with VoxLoom capabilities.
- [x] Select Agents by actor ID, invite humans by username, display stable room handles and complete mentions from room members.
- [x] Clear removed-room cache on membership refresh; retain legacy PZone behavior and logout fixes.
- [x] Run TUI tests, typecheck and build, then repository verify.

## Task 5: Integrate and deliver

- [x] Review complete diff against the spec and fix proven defects with regression tests.
- [ ] Run frozen dependency install and full test/typecheck; commit clean source then run VoxLoom verify with clean runtime provenance.
- [ ] Commit PZone, cherry-pick VoxLoom change onto public history, and push explicit refs to all required remotes.
- [ ] Install verified binaries atomically; restart local VoxLoom services for new API and confirm authenticated capabilities without printing credentials.

## Execution record

Existing isolated worktrees are reused. Store, worker and TUI tasks execute concurrently with separate file ownership; root owns HTTP/coordinator and integration. The user has already authorized building and trying the feature, so implementation continues without repeated approval prompts.

Cross-review findings fixed: the worker HTTP body cap now admits canonical snapshots; malformed empty snapshots return validation errors; publication order prevents losing human messages interleaved with an Agent reply. TUI unknown-member errors preserve the current room. PZone full verify passed (210 core, 115 TUI tests).
