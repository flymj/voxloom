# Origin / GitLab reconciliation — 2026-10-20

The user explicitly requested checking both repositories, completing integration, synchronizing both publication branches, and updating the local and 30.21.200.104 installations.

## Inputs and review

- GitLab `master`: `05846b065b8729f04b4d71307842c3333aa6059c`.
- Cursor `main`: `b3e361b55bc9927e901abec7526a18c072810243`.
- Cursor `master`: `eb2d64b61aca82365df6c9333ba52000f049469c`, an October 8 ancestor already contained in GitLab. Cursor publishes on `main`; the historical `master` is not the update source.
- Workbench IME source Aerie: `e62a750f5f32acb0a4ab257cdb83308d7a7b6d32` (only bundling input; external Aerie is not deployed).
- Embedded Runtime: `ebaf70d9156812d069117378c64f29aec076fe06`.

GitLab has no commits after the GitLab checkpoint in `origin-gitlab-baseline.json`. Origin already adapted that checkpoint's shared-only group routing in `ede9c98a` and recorded the reviewed comparison in `46842720`. There is no subsequent GitLab-only increment to port.

For this reverse integration, retain Origin's current product architecture: sender-based group routing, the unified share-source and capability-grant model, general Runtime execution, workspace directories in place of repository bindings, personal-memory governance, per-Run context manifests, and real channel progress traces. Do not resurrect the superseded GitLab intent classifier or retired configuration fields. Group results continue to use the original group and the authorized shared identity, with no silent private-account fallback.

The reviewed initial tree delta contains 808 files (232 additions, 29 deletions, 547 modifications), including the previously retained Origin architecture and its regression suites. This is the first complete reverse reconciliation, not merely the commits after the October 18 comparison anchor.

## Publication and validation

Keep independent publication histories: materialize the integrated product tree as a new commit descending from GitLab master, then use explicit `HEAD:master` / `HEAD:main` pushes. Never merge the unrelated roots or force-push. The resulting publication tips must have identical Git trees even though their commit IDs differ.

Refresh the generated Console and Workbench IME bundles with Bun 1.3.14 against the current sibling Aerie source before verification. Run frozen dependency installation and `bun run verify` (tests, all typechecks, compiled build and smoke, all-feature build). Re-run compiled smoke against the exact final committed source revisions and require clean VoxLoom and Runtime build provenance.

Deployment retains existing configuration and credentials, backs up SQLite state before migration, updates the embedded Runtime source to the verified revision, and restarts serve, Console and the local executor together. The independent PZone installation and optional external Aerie installation are outside this update. Verify binary provenance, service health and registry continuity after replacement. Preserve unrelated local and remote source changes.

The October 18 document and JSON are historical evidence of that narrower request; their lack of reverse-integration authorization is superseded by the user's explicit October 20 request recorded here.

## Verification repairs

The first macOS full-suite run exposed stale test assumptions in the new schedule-conversation fixtures and the event-sender process test. Schedule fixtures now resolve the temporary directory with `realpathSync` before opening the strict personal storage root (macOS `/var` aliases `/private/var`); production path validation remains unchanged. The retransmission test now includes the confirmed `run.started` progress event added by the current host projection while retaining its identical-batch retry and ordered-sequence assertions. Both failures were reproduced in isolation before the test-only corrections.

The complete run also exposed a production regression in A2A: host progress commits were exported as result artifacts. The projector now publishes those commits as WORKING status messages, while committed answers remain artifacts. A focused failing assertion pins progress visibility as status and the existing end-to-end tests pin exactly one final result. A direct-channel fallback regression was independently reproduced: progress-only history prevented the coordinator from persisting the authoritative result text. Progress commits are now excluded from final-result selection, with a progress-only/fallback regression test.
