# M1-e / M1-a continuation evidence — 2026-09-27

Scope: finish M1-e admission/replay/old-authority isolation, then implement M1-a chunk ledger. Earlier M1-b, M1-c, M1-d and binding epoch work are preserved. No commit/push, no plan edits, no macOS receipt wait.

## M1-e

- Registry v46 adds durable inbox admissions. RuntimeHost freezes binding epoch, Agent revision, session and request identity before submitting; dispatcher resolves that identity before control/intake routing on replay. No raw prompt is copied into admissions.
- Accepted-but-unrecorded replay queries the frozen session, even after rebind, and resumes the old run. Never-accepted stale admissions are replaced using the current binding. Post-rebind request IDs carry the binding epoch to avoid reusing an old grant key.
- Question replies do not have normal submission receipts: recovery checks answered `reply_id` in the frozen session before treating a lookup miss as non-acceptance.
- Pre-admission running receipts recover their original run/session and Agent from Runtime bindings or durable host grants. Unrecoverable identity fails closed without submitting a replacement. Host-only Chat and synthetic unavailable receipts are excluded from coding recovery.
- Robot pushes and routine tools validate the originating admission, including successor origin IDs. Legacy grants additionally consult all binding-changing audit events. Host Skill operations check the old session fence both at invocation and after asynchronous source resolution, before mutation.
- Invalidated historical session IDs remain fenced after the current session mapping is replaced. The v45→v46 correction also covers historical `group.bind` / `installation.unbind` events.

## M1-a

- Workspace v20 adds persistent chunk identities and immutable `(recorded_at,message_id)` boundaries. Dream cursor scans use exactly that order; ordinary UI conversation ordering stays unchanged.
- New messages become later segments. Processing stops at the first failure. Attempt numbers persist before model calls, so failed attempts never reuse a failed submission key.
- Validated model output is durably prepared separately. One IMMEDIATE transaction then writes all entries, commits the segment, advances the cursor and rebuilds the journal. An interrupted commit reuses prepared output without another model call.
- Successful output is reduced to candidate IDs and content digests. Missing/expired source segments are marked expired and skipped, with journal diagnostics.
- Per-day horizon/error rows make journal rebuilding deterministic across retries and restarts. Legacy journal rows remain protected; current derived rows can coexist on the same day.
- `dream journal rebuild --installation ID` is implemented. M1-e/M1-a replay TODO markers were removed; future milestone TODOs remain.

## Decisions and limits

- Schema versions advance from the already implemented registry v45 / workspace v19. The plan's older version numbers were not edited.
- Session allocation is owned by RuntimeHost, so the admission transaction sits immediately before submission there; dispatcher performs early recovery and frozen Agent resolution.
- A separate output-prepare transaction is necessary to satisfy the plan's requirement to reuse successful output after the candidate transaction rolls back.
- Segment headers include the fixed sequence number, not a total that would change when new messages arrive.
- M2 forget epochs, source exclusion, observation-only/expiry policy, M1R Runtime memory isolation, and later lifecycle/profile features are outside this continuation. Reserved chunk columns do not imply these features are implemented.
- Exactly-once claims here concern Runtime submission/question-reply identity and atomic local chunk commits under the application's normal inbox ownership. They do not claim arbitrary external tool side effects are exactly-once.

## Verification

Final command outputs and hashes are recorded in the companion `2026-09-27-memory-m1-ea-evidence.json`.

Targeted final suite: **41 pass, 0 fail**, including accepted/unaccepted crash windows, real dispatcher recovery, question replies, legacy receipts, A→B→A broker/Skill isolation, asynchronous Skill resolution, chunk retries across reopen, transactional fault injection, tied timestamp ordering, expiry, and legacy journal coexistence.


| Final command | Result |
|---|---|
| `bun run verify` (outside sandbox; local ports enabled) | 2103 pass, 9 future-milestone TODO, 1 failure; later stages did not run |
| `bun install --frozen-lockfile` | Passed; lockfile/package manifest unchanged |
| `bun run typecheck` (separate) | Passed |
| `bun run compile` (separate) | Passed |
| `bun run smoke:compiled` (separate) | Failed: `compiled provenance is dirty` |
| `git diff --check` | Passed |

The one full-suite failure is the previously recorded Skill CLI baseline: its expectation of no missing roots conflicts with the absent auto-discovered global skill directories. The dirty-provenance smoke gate also existed in the preceding evidence. Neither is waived here; the release verification gate is **not green**. No commit or provenance bypass was used to obtain a pass.
