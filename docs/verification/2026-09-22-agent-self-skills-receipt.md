# Agent Skill self-management verification — 2026-09-22

## Delivered behavior

Eligible local-Agent embedded Runtime Runs receive their own installed and
source directories in the Host instructions, plus native
`host_skills.info/list/install/enable` tools. The Host binds Agent identity;
model arguments cannot choose another Agent or destination. Ordinary assistant
Runs can manage packages without repository write or shell access.

Installation accepts an existing local package or an HTTPS/SSH Git repository,
optionally selecting a subdirectory and ref. Git exports regular files from an
evidenced commit without a worktree checkout. Package validation, cancellation,
download monitoring and cleanup apply. Local account sources are limited to
account projects or the Agent's own source directory.

Installation alone updates the private installed catalog. Enabling creates an
Agent revision with immutable selected digests; current Runs retain their frozen
contents. Follow-latest conversations use the enabled selection on the next Run;
pinned revisions remain pinned. Management does not grant shell, general network,
repository or knowledge-publication authority. Local source packages must already
exist; these tools do not author files.

Registry schema 40 journals mutation identity and prepared package contents.
Duplicate requests return retained results, changed arguments conflict, interrupted
selection updates recover without another revision, and old prepared replacements
cannot overwrite a newer installation. Revoked Agents cannot resume a mutation.
An installation followed by a selection conflict remains installed and reports
the partial outcome explicitly.

Runtime retains provider and subject identity across replay/restart, binds native
control receipts to canonical arguments, and exposes retained Run identity for
consumer checks. A different Agent cannot replay the Run. Same-Agent revision
drift returns the original frozen Run without new grants. Legacy unbound Runs
remain readable. Child Runs receive no implicit Skill-management grant.

## Verification

- **`bun install --frozen-lockfile` and exact `bun run verify`: PASS**, using
  the clean paired snapshots below. **1689 pass, 1 skip, 0 fail**, 11556
  expectations across 155 files; tests took 188.47 seconds. The existing skipped
  test requires separate PID namespaces for shared credential-mutex recovery.
- Typecheck, compile and compiled smoke passed. The compiled deep doctor,
  two-process durable restart, authenticated console, Agent Skill installation
  and selection, and multi-repository bindings passed. These binary checks do
  not claim a live model's self-installation exchange.
- The full source gate includes the actual Runtime consumer test: a readonly
  Agent learns its directories, installs/enables a package, retains the old
  current-Run selection, then loads the package on its next Run. It checks
  another Agent's isolation, rejected cross-Agent/unbound replay, same-Agent
  revision drift and terminal restart replay. The combined selected-Skill and
  two-repository consumer also invokes management in that same parent Run.

- Runtime bounded regression: **216 pass, 0 fail**, 2042 expectations across six
  files, plus typecheck. This covers admission, tool execution, identity forgery,
  persistence, resend/replay, provider mismatch, original Host policy identity,
  control receipts, and actual child exclusion. It is not the full Runtime suite.
- Manager focused regression: **9 pass**, 41 expectations, including durable
  mutation replay, authorization revocation and newer-install protection.
- Git source resolver focused regression: **4 pass, 0 fail**, 19 expectations.
  It uses real Git with a disposable local transport fixture, checks exact-commit
  export, rejected links/source paths, oversized downloads and cleanup.
- Independent review of the resolver/Host and documentation, plus provider/manager
  review, closed the identified implementation and documentation findings.

The first clean full run had **1687 pass, 1 skip, 2 fail**. Both failures were
diagnostic test expectations retaining Registry version 39 while the migration
correctly reported 40. Only those two expectations changed; their focused rerun
passed **2 tests, 34 expectations** before the final clean full rerun.

## Exact source identity

- VoxLoom validation snapshot: `d3291ed8fea7cb5bccff120bb274cb8baa2a3074`;
  tree `42e7183a318dece9457edbbea68737b8f5e0aa45`;
  base `aa855222b1ed83b9ff4b0b433c09ffdffa134372`.
- Runtime validation snapshot: `e20bbb24c65199747b63db553df5e07c229ae527`;
  tree `368f50baeb656cbbb53d699e6cd88a193e2e5794`;
  base `36e62fe0552cd066a9e11fcb9712938104d12205`.
- Clean paired checkouts:
  `/var/folders/q9/_hrs1g6x5837f47g855_7kyw0000gn/T/voxloom-self-skills-verify-pf56t6ke`.
- Verified executable: `voxloom/dist/voxloom` under that paired directory.

These detached local snapshot commits are validation artifacts. Development
branches remain uncommitted under
`/Users/flymj/.codex/worktrees/voxloom-agent-skills`. Complete Git-tree comparison
confirmed that source and tests match the validated snapshots; only this receipt
and plan status changed afterward. Both repositories are required to
build. No feature merge, push, service restart or deployment occurred.

## Evidence boundaries and local logs

Model gateways are deterministic local fixtures. No live external model,
external Git service credentials, DingTalk conversation or production deployment
was exercised. Periodic curl/DWS collection and KnowLoom publication remain a
separate slice. The earlier Skills and multi-repository receipts describe their
own historical snapshots; this receipt supersedes their self-installation deferral.

- [Operator usage](../operators/agent-skills.md).
- Full consumer gate: `/tmp/vox-self-skills-clean-verify.log`.
- Initial failed gate: `/tmp/vox-self-skills-clean-verify-initial.log`;
  corrected diagnostic assertions: `/tmp/vox-self-skills-schema-fix.log`.
- Snapshot metadata: `/tmp/voxloom-self-skills-snapshot.json`.
- Source parity: `/tmp/vox-self-skills-source-parity.json`.
- Runtime regression: `/tmp/runtime-host-skills-regression.log`.
- Git source regression: `/tmp/vox-self-skills-source-final.log`.
- Root consumer probe: `/tmp/vox-self-skills-runtime-final.log`.
- Source/Host review: `/tmp/vox-self-skills-root-review.md`.
- Provider/manager review: `/tmp/vox-self-skills-provider-manager-review.md`.
- Documentation audit: `/tmp/vox-agent-skills-doc-audit.md`.
