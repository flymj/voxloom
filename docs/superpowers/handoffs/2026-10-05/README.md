# Console / personal-tools handoff — 2026-10-05

The user stopped development and requested a commit/push handoff. This is a WIP checkpoint, not release acceptance. No new implementation agent is running.

## Completed and preserved

- Console UI/store slice c9b2328: service-profile persistence, owner personal views, three final prototype extensions 08/09/10; original approved visual direction retained.
- General-agent amendment ad97fb9 and implementation plan 07d9ec9: user approved both design and plan. General agents must retain ordinary file/process/skill/plugin capabilities while personal operations use separate identity/approval/credential boundaries.
- Runtime native supervision, personal admission/backend assembly, wait/continuation, budget, model variant, starter and duplex transport slices are saved in the paired Runtime WIP checkpoint. Scope reviews and historical checks are in progress.md.
- Vox fixed-worker integration is partial and inactive. Current source retains known failing tests for the unapplied FIX2 proposal.

## Next work

Tasks 1–4 of ../../plans/2026-10-05-general-agent-personal-tools-composition.md are implemented and reviewed on Runtime branch `feat/general-personal-tools` (local commits only); see composition-progress.md for commits, validation and open items. Next: the plan's dependent projects 1–5.

Do not apply task5-fix2-proposed-production.patch: it is an UNAPPLIED historical proposal rejected by automatic approval review and superseded by the general-agent architecture. Do not loosen machine isolation to make library tests pass.

Real source/final-signed compiled entry and positive closure, host containment preserving general capabilities, durable auth/provider driver, private business result/model continuation, two real users, group continuation, recurring personal reads, full final acceptance and deployment remain OPEN. No live provider/login or service activation was performed.

## Validation limitations

Historical whole Vox verify passed only on c9b2328 + Runtime 171e7225; it is not validation of this WIP checkpoint. Later focused slice checks and reviews are recorded in progress.md. Known FIX2 RED and actual entry failures are preserved, not repaired for this handoff. New handoff check outcomes are recorded in VALIDATION.md.

## Working copies

- Original Vox master: /Users/flymj/workspace/code-base/fly-family/voxloom. Its pre-existing dirty prototype manifest and 08/09/10 pages are preserved in stash dd7a3a96c4791a6e127bc41728376797303b3420; master now contains the reviewed versions.
- Vox implementation checkout: /Users/flymj/.codex/worktrees/console-final-wiring/voxloom.
- Paired Runtime checkout: /private/tmp/voxloom-console-runtime-20261004-tjzf54ky/flyclaw-runtime. The canonical code is agent-core/src; the Vox sibling dependency points here.
- Original Runtime master has unrelated dirty files and must not be reset or overwritten. Its branch may need a normal fast-forward after those changes are secured.

progress.md is historical evidence copied from the old plan workspace. It is not the ledger for the new composition plan. Task drafts and diagnostic artifacts are references, not independent deployment authorization.
