# VoxLoom Slice 4 live DingTalk receipt

**Date:** 2026-08-21

**Status:** NOT RUN

No real DingTalk direct/group callback, card, reaction, coding task, proactive
direct completion notification, or fallback observation was executed for this
revision. Automated tests and compiled smoke evidence are recorded separately
in `2026-08-21-slice-4-automated-receipt.md` and must not be interpreted as
provider acceptance.

The interactive `voxloom.dingtalk-live.v3` runner is prepared at
`scripts/live-dingtalk-gate.ts`. It requires a published AI card, protected
DingTalk and Runtime configuration, a disposable coding repository, a dedicated
test group, callback replay access, and operator-visible observations. When it
is run, review the generated owner-only JSON for sensitive data before any
explicit commit.

The textual group fallback is not a documented native DingTalk mention. Its
provider status remains separately `not_run` unless a safe, supported mechanism
is implemented and exercised.
