# Native CLI long content repair

> **For agentic workers:** Use superpowers:executing-plans for this bounded repair.

**Goal:** Accept command arguments through 8192 UTF-8 bytes and explain size refusals without implying missing authorization.

**Architecture:** Keep the shared native CLI contract as the single byte-limit authority. Validate size at the forwarder before dispatch and in the native host; retain argument count, total-byte, control-character and authorization checks. Return a stable `native_cli_arg_too_large` reason plus argument index, actual bytes, limit and a non-retry instruction without echoing content.

**Spec:** User request of 2026-10-30: raise 4096 to 8192, improve errors, verify, publish both unrelated histories and deploy 30.21.200.104. Investigate duplicate SAIL sends separately; do not send test messages.

## Constraints and review focus

- Count UTF-8 bytes, including Chinese and emoji; exactly 8192 passes, 8193 fails.
- Preserve stdin support and total argv ceiling of 65536 bytes.
- No truncation, silent fallback, account switching, or automatic message replay.
- Size diagnostics must not disclose argument contents or mislabel authorization refusals.
- Preserve unrelated working files; deploy a verified binary with known Runtime provenance.

## Task 1: Command boundary and regression coverage

- [x] Add failing real forwarder tests for Chinese multiline content above 4096, exact 8192 and rejected 8193; prove no dispatch on rejection and preserve authorization errors.
- [x] Add native host coverage so the long argument survives adapter and process launch, with an informative over-limit outcome.
- [x] Raise the shared limit and add content-free size diagnostics to the forwarder and native host. Publish the limit and error guidance in native CLI instructions.
- [ ] Run focused tests, then `bun install --frozen-lockfile` and `bun run verify`; review independently before submitting.

## Task 2: Duplicate-send investigation

- [x] Compare primary and watchdog executions, document locations, receipts and current prompts.
- [x] Prepare precise corrections for document destination and cross-task delivery deduplication; update live task prompts only with authorization.

## Task 3: Publication and deployment

- [ ] Commit only this repair; push with `HEAD:master` to alibaba and cherry-pick onto origin/main's independent history, then push `HEAD:main`.
- [ ] Build and validate Linux candidate with pinned Runtime; back up and restart the actual serve, console and executor services.
- [ ] Verify deployed revision, health and offline 8192/8193 behaviour; report duplicate-send evidence and remaining limitations.

## Evidence before publication

- The October 30 primary run passed 4225 UTF-8 bytes in one argument; the deployed 4096-byte boundary refused it before dispatch. October 29 used 3849 bytes and succeeded. Offline reproduction used a fake Unix socket, without sending any external messages.
- The October 29 primary sent successfully at 09:11:37, but created its morning document in the default directory. The watchdog inspected a different, fixed directory, concluded the document was absent, and sent again at 10:02:50. The watchdog's send omitted the primary's idempotency key. Independent schedule workspaces also mean a missing local receipt cannot establish another task's delivery state.
- After explicit user authorization, the primary prompt advanced from revision 15 to 16 and the watchdog from 2 to 3. Both now specify fixed document directories, inspect existing same-day documents and group delivery, stop on successful/pending/unknown sends, share one daily group UUID, and retry only an explicitly failed recoverable operation. The schedule store's compare-and-swap API preserved schedule, identity, destination, enablement and next occurrence. Before/after records are in the production operator backup `sail-prompts-20261030`.
- The new boundary tests were observed failing before the change. Focused validation passed 42 tests; an independent reviewer passed all three changed suites (65 tests) and reported no actionable findings. Typechecking passed after resolving test-worktree dependency paths. Full release verification remains required before pushing.
- Production binary baseline is `0eb8fe9a13e46f811d129edf42b2d365f15dc84c`, with Runtime `9720a6f92a0824b65efe383f8615e6b7b7f093e5`. Deployment will cherry-pick this repair onto that baseline to avoid shipping unrelated changes from the newer publishing branches. Production Runtime and separate services remain unchanged.
