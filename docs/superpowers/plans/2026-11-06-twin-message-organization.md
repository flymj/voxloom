# Twin message organization implementation plan

> **For agentic workers:** Use superpowers:executing-plans for inline implementation. Steps use checkbox syntax.

**Goal:** Collect recovered group messages before execution, consolidate one requester's pending requests into one immutable task, and ask the Agent to enumerate meaningful items before answering.

**Architecture:** Keep the existing per-instance/per-conversation active lock and original requester. A bounded batch claim waits for the catchup watermark and a short settling interval, leases compatible pending messages atomically, and consumes them only when the task admission commits. Store batch message IDs in the trusted source metadata; preserve full request text through the existing private task attachment path when the 64 KiB input budget would be exceeded.

**Tech Stack:** TypeScript, Bun, existing SQLite control store, embedded Flyclaw Runtime.

**Spec:** The accepted chat request: collect missed text, consolidate repeated/related questions into items, then answer. Implementation decisions: 2-second settling interval, at most 32 messages / 4 MiB per batch, partition by requester and frozen authority. Same instance + group executes one batch; different groups/instances retain existing concurrency limits. Arrivals after claim remain queued. No new account permissions or cross-requester approvals.

## Constraints and review focus

- Read completeness and catchup watermark must precede batch admission; one lagging group must not block another.
- Original messages, authors, identity generation, Agent/config/group revisions and shared-scope fingerprint remain authoritative.
- Admission failure releases the whole lease; ACK loss, restart and overlapping reads never repeat consumed messages.
- Claim/admit cannot absorb a later arrival or a message with different requester/authority.
- All original batch IDs map to the one task in telemetry; public output stays in the original group/card.
- Full source text remains available. Use existing immutable private attachments for large payloads; do not increase the global task-input limit.

## Task 1: Transactional batch claims

- [x] Add failing tests for burst grouping, requester/group partitioning, watermark readiness, immutable cutoff, byte/count bounds and release/restart behavior.
- [x] Add bounded batch selection to `digital-twin/receipts.ts`, preserve normal `claimNext` behavior, validate all batch members before consuming them.
- [x] Extend trusted `PersonalRequestSource.digitalTwin` metadata with original batch message IDs and attribute each member to the task in telemetry.
- [x] Run receipts, instance admission, routing and catchup tests.

## Task 2: Full-text organizer input

- [x] Add a pure `digital-twin/batch-input.ts` builder and tests for exact duplicate grouping, original-ID attribution, ordinary context and large text.
- [x] Read claimed records authoritatively in `admitDigitalTwinInstanceTask`; build an immutable request set and use `storeTaskFiles` for large input.
- [x] Tell the Agent to list deduplicated semantic items before execution and answer each one; quoted context cannot add execution authority.
- [x] Test immutable replay, multi-message admission and attachment propagation using the existing service/executor fixtures.

## Task 3: Composition, validation and local delivery

- [x] Enable batching for the live instance consumer. Keep incoming messages available while the current batch runs and preserve cross-group parallelism.
- [x] Document the collection delay, requester boundaries and next-batch behavior.
- [x] Run scoped tests, typecheck, default/all builds, compiled smoke, and the repository verify command. Record existing baseline failures accurately.
- [x] Submit both history lines with explicit refspecs, back up and update the local services, then verify source revision, listener and catchup health.

## Execution notes

- Reused the suitable current checkout on `codex/twin-message-organization`, preserving unrelated source trees and the existing publication worktree. This follows the desktop workspace preference for reuse rather than creating another worktree.
- A fresh read-only review found that long source IDs could overflow a large-input manifest. The manifest is now constant-size; full IDs stay in the immutable payload and trusted source metadata.
- Existing executor attachments expose metadata only, so group tasks cannot open their host paths. Large batch payloads are persisted privately, verified (size, permissions, SHA-256, UTF-8, format), then restored by the host into the Runtime message before reservation. The global admission input limit remains unchanged.
- Fresh-service recovery is exercised before any runtime slot exists: the executor receives the original full text and a second resume never dispatches twice. Pre-batch requests without batch metadata also replay their original input.
- Stream-only integration fixtures now explicitly supply a completed history coverage fact; real history completeness and authority remain covered by the catchup tests. This preserves the new production gate instead of bypassing it.
- Collection waits for the next successful 30-second history poll as well as the 2-second settling point. This operational latency is documented.

## Validation record

- Frozen install, all four typecheck targets, default/all-feature compilation and compiled smoke passed for the initial clean release. The 43-file related suite passed 427 tests; 15 root/end-to-end cases passed. Failed-dispatch closure and unavailable-executor original-group notices also passed targeted reruns after their stream-only fixtures supplied completed history coverage.
- The full `bun run verify` attempt finished with 12,651 passed, 25 skipped, 4 failed and 1 associated error across 842 files. Its two old stream-only timing/coverage expectations were fixed and individually rerun successfully. The 64 MiB scanner timed out and then touched its closed fixture DB; its isolated rerun passed in 424 ms. The account-worker Agent-create test still returns authorization denied (400 instead of 201), exactly as reproduced on the pre-change baseline. No unrelated authorization or scanner behavior was changed.
- Final review strengthened snapshot immutability: recompute the canonical twin task key and bind the snapshot's file identity to the trusted inbox ID before reading bytes or reserving a runtime slot. A regression rewrites both blob and manifest SHA: it failed before the guard and now stays unreserved. The four-file focused suite passed 60 tests, typecheck passed, and independent review reran the two fresh-service cases successfully.
- After that guard, the related 43-file suite passed 428 tests. Default compilation, compiled smoke (including fresh-process durable recovery), and all-feature compilation passed again. Together with the 15 end-to-end cases and the two targeted closure/unavailable-executor cases, 445 relevant checks passed; the full-attempt baseline limitations above remain explicit.

## Local release evidence

- Product revision: GitLab `b14e4cc3bffdaa7f9dd9b59d4fb9f935a5c67d70`; public-history equivalent `50551a8826cc949c4136eeab8c09ad654f74bd54`. All 16 changed files have matching content across the independent histories; both remote heads were verified after explicit-refspec pushes.
- Installed binary: `~/.local/bin/voxloom`, byte-identical to the validated default build, SHA-256 `f04bf5eed08375b4b096d5f5bc06bbf268b7cf73a3c96d89fd74ef643f026d93`. Doctor reports the product revision above and clean Runtime `ce8b50afb9f35cf3620e73f7496facab72adacb0`.
- Consistent backup: `~/.voxloom/backups/group-batch-20261106-094550`. The first installation attempt rolled back safely while launchd was still unloading; the installer now waits and retries bootstrap. Final console/serve/executor jobs have live PIDs, both HTTP surfaces return 200, two real stream subscriptions are live, and the active catchup cursor advanced without a recorded error. No active group task was interrupted and schema remains 36.
- This closing record changes documentation only; the installed product binary remains the clean, verified product revision above. KnowLoom and the remote server deployment were outside this local batching change.
