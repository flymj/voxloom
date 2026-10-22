# Workbench Group sharing and discussion verification — 2026-10-22

Scope: Group-scoped Agent consent, selected owner plugin accounts, isolated single chat, and Workbench discussions containing humans and Agents. Source branch: `codex/workbench-group-agent-sharing`, based on `05846b065b8729f04b4d71307842c3333aa6059c`.

## Verified behavior

- Owner controls visible Groups and connected account selection independently of ordinary Agent grants.
- Authenticated members discover shared Agents and invoke the original owner identity with only selected accounts.
- Workbench discussions support shared human history, explicit @Agent calls, creator-managed membership and Group-specific consent. Single chat remains separate.
- Raw addressed messages drive cancellation, new-session and short replies; bounded group context is supplied only for new model tasks.
- Revocation is rechecked at route, admission, coordination and tool execution boundaries. No implicit owner MCP, knowledge, full account skill library or machine access.

## Evidence

- `bun install --frozen-lockfile`: passed.
- Final related regression: **241 passed, 0 failed, 1628 assertions, 11 files**. Includes sharing, rooms, real HTTP/SQLite/service/delivery integration, owner execution, selected account isolation, commands and revocation. An earlier broader related run passed 268 tests before the final input/UI fixes.
- All Workbench tests: **169 passed, 2 failed, 1427 assertions, 15 files**. Both failures are existing input-method behavior/artifact mismatches (`Ctrl+Space` Wubi behavior and committed IME bundle parity); unchanged HEAD reproduces both (38 passed, 2 failed in the two affected suites).
- Independent final review: no remaining P1/P2 findings; reviewer reran 26 tests, 225 assertions, all passed.
- Browser verification using installed Chrome/Playwright: sharing settings, Group/account selection, creating a discussion with humans and Agent, @ insertion, participant removal, own message display, single-chat controls and browser JavaScript all passed. Browser used mocked API responses; real server boundaries were covered separately by integration tests. Screenshots: `/tmp/voxloom-sharing-dialog.png`, `/tmp/voxloom-room-discussion.png`.
- Two previously timing-out process tests were rerun isolated with their suites: **35 passed, 0 failed, 227 assertions**.
- `bun run typecheck:console`, `bun run typecheck:workbench-ime`, `git diff --check`: passed.

## Full-repository limits

The full repository is **not green**. A four-process complete test sweep before the discussion extension ran 608 files: 9651 passed, 9 failed, 4 skipped, 5 todo, one reported error. The malformed empty capability-source regression found there was fixed (empty sources are permitted only for Workbench) and the relevant ledger regression passed. Two process timeout failures passed in isolated reruns. Remaining failures involved the managed knowledge workflow, shared skill installation, Wubi behavior and stale Console/IME generated artifacts; this report does not claim that every remaining failure was independently proven baseline-equivalent.

Final `bun run typecheck` stops with four existing Runtime errors: missing `TerminationSurvey.objective` in sibling/package copies of `termination-gate.ts`, and missing `effects_view.json` / `readonly_view.json` migration fixtures. An archive of unchanged HEAD with the same installed dependencies reproduces all four. No errors in changed sources were reported.

Final `bun run compile` stops because checked-in `src/admin/console/generated.ts` is stale. Unchanged HEAD reproduces that failure. A temporary regeneration also exposed the existing IME bundle mismatch; unrelated generated output was restored. A fresh compiled binary and compiled smoke were therefore not validated. The aggregate `bun run verify` cannot be reported as passed.

At the initial implementation handoff, no live provider calls, external account writes, deployment, commit or push had been performed. The integration executor was a recording stub; current packaged/running services were not updated.

## Requested dual-remote publication

The user subsequently requested commit and push to both default branches. Fresh remote heads had advanced to `alibaba/master` `279be77c` and `origin/main` `8e24fc3a`; their trees were identical. The feature was rebased onto the current GitLab line, preserving upstream DingTalk auto-provisioning, schedules and per-tool capability sharing. Workbench retains its explicitly selected owner-account execution as a separate path, without restoring the removed global delegation authority.

Conflict integration also added coverage for empty-plugin shares across SQLite reopen/idempotent replay, legacy DingTalk capability-source rejection, and withdrawal during actual native CLI execution through both plugin and legacy entry points. Workbench commands now recheck live authorization at process launch and suppress returned output after withdrawal.

Post-rebase regression before the final native-CLI race fix: **418 passed, 1 failed, 19 files, 2913 assertions**. The sole failure is the pre-existing committed IME bundle mismatch. The browser sharing/discussion/member/single-chat checks passed again. `bun install --frozen-lockfile` passed. Current compilation stops at stale Workbench IME generated content; no fresh compiled smoke is claimed. Linked Runtime migration JSON fixtures remain unavailable to the server typecheck. Earlier missing-objective and Console bundle issues have been superseded by current upstream updates; the historical results above describe the earlier base.

After the final native-CLI race fix, **177 tests passed, 0 failed, 1127 assertions, 7 files**, including the full account-share suite and real Workbench integration. Final server typecheck reports only the two linked Runtime missing JSON fixtures; no changed-source/test type errors remain.

Publication uses independent commits on the two unrelated histories, explicit `HEAD:master` / `HEAD:main` refspecs and no force push. A final fresh fetch, remote-head equality and matching published trees/patches are required before reporting both pushes complete. Running services are not redeployed.
