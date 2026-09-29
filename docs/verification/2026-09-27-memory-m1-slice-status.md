# M1 slice status — 2026-09-27

Plan: installation experience/group memory 2.10.2. No plan edits, commit, push, upstream edits or release-pass claim.

## Implemented scope

| Slice | Status and evidence |
|---|---|
| M1-a | Implemented: persistent chunk identity, attempts, prepared-output reuse, atomic entries/commit/cursor/journal, expiry diagnostics, journal rebuilding. `memory-dream-ledger` and `dream-service` regressions pass. |
| M1-b | Implemented: automatic normalized-body duplicate suppression includes rejected entries; manual requests remain distinct. `memory-deduplication` passes. |
| M1-c | Implemented: persistent scoped short codes, exact target, ambiguity and collision handling. `memory-short-code` passes. |
| M1-d | Implemented: human-only controls and observer triggers. `memory-control-authority` passes. |
| M1-e | Admission freeze/replay, legacy receipt/grant compatibility, binding epoch and A→B→A session fencing implemented; admission/binding/Skill/robot regressions pass. **Q4 conditional Runtime question cancellation remains a qualification**, described below. |
| M1-f | Completed: actual DreamService and observer Runtime executions refuse host Skills and robot push; operators and knowledge documentation corrected. |

M1-f uses an eligible Agent with a robot binding and hostile transcript text. Both actual model tool calls fail, no robot grants/announcements are created, no host Skill directory is injected and Agent revision remains unchanged. Positive foreground-authority tests run alongside it. Documentation describes current Dream auto-activation, exact deduplication, journal `partial` and retry behavior, rebind/session/question fences, and the separation between retained-message TTL and Runtime history.

## Fresh verification

| Command | Result |
|---|---|
| M1 regression suite, including embedded Runtime and local ports | **65 pass, 0 fail**, 376 assertions, 10 files |
| `bun run verify` outside sandbox | **2104 pass, 9 TODO, 1 fail**, 2114 tests / 182 files; stops at `bun test` |
| `bun run typecheck` separately | Pass |
| `bun run compile` separately | Pass |
| `bun run smoke:compiled` separately | Blocked: `compiled provenance is dirty` |
| `git diff --check` | Pass |

The sole full-suite failure is the previously recorded `skill CLI > install, list and remove round-trip a skill through a registered root`: absent auto-discovered global Skill roots conflict with its `missing_roots=[]` expectation. This is recorded rather than silently waived or fixed outside scope. Nine TODOs belong to future memory milestones. Dirty-provenance smoke is the accepted stage limitation; it does not make release verification green. No macOS receipt was requested or fabricated.

Detailed outputs/hashes are captured in [evidence](2026-09-27-memory-m1f-m0a-evidence.json). Earlier implementation reasoning remains in [M1-e/a evidence](2026-09-27-memory-m1-ea-implementation.md) and [M1-b/c evidence](2026-09-27-memory-m1-bc-implementation.md).

## Serial continuation: M0-a

The actual Runtime probe confirms shared principal/profile reads, startup and failed-tool Experience injection, terminal queue writes, and durable same-session history across host restart. See [Q1–Q5 assessment](../superpowers/specs/2026-09-27-runtime-memory-adaptation-assessment.md).

That assessment distinguishes `reject_question` (resumes the old run) from `cancel_run` (cancels a broader logical turn). Current M1-e makes old questions unreachable through VoxLoom; it does not physically settle them. Therefore M1-f is complete and a–e implemented regression cases pass, but **do not label the entire M1 plan unconditionally closed until the Q4 cancellation condition is resolved**. The assessment records this as an owner-confirmation item rather than silently changing accepted-run recovery semantics.

M0-a ownership confirmation and M1R remain open. No M2 work or dependency release is claimed.

## Update 2026-09-28: Q4 owner decision

The owner decided Q4: **keep only the local invalidation fence**. M1-e's current behavior is therefore the accepted behavior, not a qualification. Old pending questions stay unreachable through VoxLoom, accepted runs are preserved, and no Runtime `reject_question` or `cancel_run` call is added. With this decision the Q4 condition above no longer blocks labelling M1-a through M1-f implemented. Release still requires the macOS verification receipt and a green release gate (see the plan's verification section); this note does not claim either.
