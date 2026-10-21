# Local continuation of legacy monitor and personal schedules

Scope: local validation only. Production services, schedules, grants, Skills, workspaces and memory are unchanged. This follows the paused workspace rollout, not a new production cutover.

## Explicit platform Agent grants

Root cause: existing task-page schedules referenced a platform Agent. `PersonalScheduleHost` correctly required personal authorization, but `AgentCatalog` excluded the platform pseudo-owner even when an operator issued an explicit group grant. A grant could therefore never become effective.

The operator catalog now includes sanitized platform Agent summaries and can validate a platform grant through the existing group administration API. Personal visibility still requires an enabled caller and an explicit group grant; neither PZone publication nor a channel binding grants personal access. Revocation and Agent disablement remain live checks. No automatic grant or fake platform user is created.

The local repair grants only the intended user and existing Agent in an isolated fixture. It leaves schedule IDs, owner references, destinations, past skipped occurrences and workspace scope identities unchanged. Two daily schedules then enter the real personal task admission service; replay is idempotent, and revoking the grant skips the next occurrence. This proves task admission, not production model/provider credential readiness. The audit found no successful executions or proven incremental cursor for these two daily schedules; the repair must not invent one or replay historical skips.

## Explicit recovery of an external monitor project

The legacy monitor's script and state exist together, but its account Skill contains a missing path from the user's former computer. The script derives its state and pending files from its own directory.

`scripts/lib/legacy-project-recovery.ts` is an offline operator helper, not a runtime path alias or user API. Dry-run verifies an explicit source file manifest and Skill digest. Apply requires stopped services, preserves source files, copies verified project bytes into a chosen isolated workspace, and stages a Skill with the evidenced project reference replaced by a workspace-relative path. Executable scripts retain an owner-only execution bit; only complete literal path references are replaced. An exact retry is accepted; differing target state, unexpected files, omitted pending records, traversal and symlinks are refused. If an I/O failure interrupts copying, the partial destination is left intact and a retry refuses it; the operator must inspect it before deliberate cleanup. This fail-closed limitation does not alter the source. It does not install the Skill or create account grants automatically. The operator must bind the workspace and install the staged Skill through the existing account SkillLibrary API.

Private local rehearsal uses a read-only snapshot of the actual monitor script and state, outside the repository. Only the local copy is executed. Its Aone command function is replaced by a bounded in-memory data source, and no real external command or DingTalk delivery runs. The observed baseline has three bugs: an unchanged poll creates no initial baseline or notification; one synthetic new bug produces one pending notification; retry retains its token and UUID; an invalid commit preserves state; a valid local commit advances the cursor; the next poll produces no duplicate. Original snapshot bytes remain unchanged. Future production application needs a fresh consistent snapshot during the approved maintenance window; today's copy must never overwrite newer live progress.

## Memory and isolation

No memory namespace, account association, Agent owner or legacy conversation ID is rewritten. Existing shared group stores remain shared resources, rather than private copies. Production-shaped regression cases also cover the linked-source account, lifecycle/tombstone state, exhausted once schedules, deleted plans and original delivery receipts.

## Verification evidence

- Red-first platform grant reproduction: personal resolver returns null despite an explicit grant; green after catalog fix.
- Red-first project recovery tests, including refusal before writes and preservation of newer target progress.
- Seven focused test files: 51 passed, 0 failed, 362 assertions.
- Actual private monitor offline rehearsal: passed, zero production writes and external commands.
- Full verification and local binary installation are recorded in the private audit directory after completion; they are not implied by the focused results above.
