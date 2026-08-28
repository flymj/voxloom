# Coding task admission and execution modes automated receipt

**Date:** 2026-08-28

**Automated status:** PASS

**Real DingTalk provider status:** NOT RUN

This receipt covers the committed implementation through
`b00c09eb81b21f01e76fb332b5758d6f7070772f`. It does not treat mocks,
the compiled smoke, or an interactive runner as real-provider evidence.

## Frozen identities

- VoxLoom revision: `b00c09eb81b21f01e76fb332b5758d6f7070772f`
- TypeScript Runtime revision: `452015d20811a2adbb91d47990983f97d9889180`
- Compiled executable SHA-256:
  `40402e987c1a50b9aae7dfed8cb403a906d7c1539f47dae3ec3cfa5e6fba58b1`
- Bun: `1.3.14`
- `dingtalk-stream`: `2.1.7-beta.1`

The primary checkout's first compiled smoke correctly refused clean-provenance
status because the adjacent Runtime checkout contained pre-existing tracked
`.archaeon/*` changes. Those files were not modified or hidden. The same
VoxLoom and Runtime revisions were then checked out as clean sibling copies in
a temporary local verification directory, their dependencies were installed,
and the complete gate was rerun there. Both source status counts were zero.

## Commands and results

```text
bun test
275 passed, 0 failed, 1315 expectations, 31 files

bun run typecheck
passed

bun run compile
passed; one Bun executable produced

bun run smoke:compiled
passed
process-tree samples: 96
forbidden Python/sidecar descendants: 0
persistent descendants: 0

git diff --check
passed
```

The compiled smoke ran the executable from a source-free working directory and
proved:

- Registry schema 17 and empty stranded-task/effect diagnostics;
- foreground lease expiry recovery into proactive completion delivery;
- unchanged protocol-v1 task notification recovery;
- stable Runtime submission recovery across compiled-process restarts;
- administration-console creation in `foreground` mode and revision update to
  `background`; and
- no persistent Python or sidecar descendant.

## Product behavior covered

Automated tests prove that only write-required coding intent becomes a durable
task. Knowledge answers, plans, reviews, diagnosis, and read-only code questions
remain in the current conversation. A background task persists a bounded
intention, two-to-five preliminary steps, expected deliverables, an ordered
acceptance effect, and independent group-summary/direct-detail completion
effects. The source conversation is released after durable acceptance.

Foreground mode persists the same task but lets the Dispatcher own its live
lease and stream only public Runtime output. Capacity exhaustion or loss of the
foreground owner visibly degrades to scheduled background execution without
duplicating an accepted Runtime submission. Existing protocol-v1 tasks are not
re-announced or rewritten.

The Doctor diagnostics expose schema versions plus counts and IDs for missing
task schedules, missing workspace tasks, missing message effects/schedules, and
completion messages stranded behind a terminal acceptance. They do not expose
task requests, result text, actor data, or provider content.

## External boundary

No real DingTalk callback, message, reaction, group summary, direct completion,
commit, pull request, callback replay, or provider reconnect was performed.
That separate status is recorded in
`2026-08-28-coding-task-admission-live-receipt.md`.
