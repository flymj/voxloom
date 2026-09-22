# Multi-repository and Agent Skills verification — 2026-09-22

## Delivered behavior

Conversations bind up to 16 registered repositories with one default and a
read/write ceiling for each member. Intake chooses an explicit task subset;
immutable V2 task snapshots retain membership, revisions, canonical roots and
modes. One embedded Runtime parent Run routes supported tools to those roots
and returns durable results for each repository. Legacy singleton input and V1
snapshot digests remain compatible. CLI, authenticated console APIs and the
binding editor support the collection.

Agent-owned installed Skill directories and explicit version selections work
alongside the repository scope. A real consumer test loads selected instructions
and resources, reads both repositories, and verifies one parent Run with only
repository-local operations counted in each repository receipt.

Waiting and cancellation retain their lifecycle while repository work is
incomplete. A repeated reply resumes its original parent and cannot rotate into
a wider repository scope. Legacy and V2 writers share leases keyed by canonical
Git common-directory identity, held through integration; ownership loss cancels
the active parent. Partial/failed required-member evidence prevents completion.

## Final verification

- **`bun install --frozen-lockfile` and exact `bun run verify`: PASS**, in the
  clean paired snapshots below. **1675 pass, 1 skip, 0 fail**, 11479 expectations,
  152 files, 208.37 seconds for tests. The skipped test concerns credential-mutex
  recovery across separate PID namespaces.
- Typecheck, compile and source-free compiled smoke all passed. Compiled deep
  doctor, two-process durable restart, console authentication, Agent Skill
  install/select/readback and two-repository CLI binding/API readback passed.
- Actual Runtime consumer tests: **4 pass, 0 fail, 40 expectations**. They cover
  two-root reads and restart replay, selected Skill resources plus two roots,
  writes in both roots followed by a real sibling-import validation command,
  and question/reply continuation with changed-scope replay rejected.
- Runtime final repository/Skill scopes: **50 pass, 0 fail, 188 expectations**
  (30 repository tests and 20 Skill tests), plus Runtime typecheck. Related
  broker/lifecycle/workspace/submission regressions: **378 pass, 0 fail**.
  These are targeted suites, not a claim that the whole Runtime suite ran.
- Independent source review found management/replay and orchestration defects;
  these were fixed and independently reprobed. Provider review identified two
  path-boundary defects. Root reran the original independent probes after the
  fixes: **2 pass, 0 fail**; dangling native writes are denied and filesystem-root
  overlap is rejected. The author's four focused tests additionally cover
  dangling directory components and registration revocation by another writer.
- Browser interaction passed at desktop and mobile sizes: select modes/default,
  save and reopen; no page errors. Agent Skill installation/selection browser
  evidence is retained in the separate Agent Skills receipt.

The first full consumer run had seven stale mocked lookup responses lacking
`run`; test fixtures were corrected to match the real provider, without relaxing
production scope validation. The complete clean rerun above includes that fix.
An earlier Runtime combined suite had one existing two-second process-wait test
time out under concurrent load (72 pass / 1 fail); its unchanged isolated pair
passed. The final 50-test scope suite is a separate passing gate.

## Limits

Registered directories are used directly and preserve their sibling layout.
There is no automatic isolated multi-repository checkout or atomic Git
transaction. Completed work is retained on failure/cancellation. New explicit
operator retries are new attempts, not a promise of exactly-once shell effects.

Any readonly member disables command processes. All-writable scopes retain
existing host command semantics and are not an OS filesystem sandbox.
Unsupported scoped children, hooks, repository-bound MCP/LSP/resource adapters
and managed wrappers fail explicitly. External Aerie executors do not yet support
these explicit scopes; use the embedded Runtime executor.

Model gateways are deterministic local fixtures. No live external model,
DingTalk conversation, remote deployment, DWS collection or KnowLoom publication
was exercised. Agent self-installation and scheduled knowledge refresh remain
future slices; installing/enabling a Skill does not grant new execution rights.

## Exact source and artifact identity

- VoxLoom snapshot: `0e57515b64a9455c32edf7a9ad8c28645a2be88b`;
  tree `7e725f7b41b0a645988d52e1a1bac76ee8aae308`;
  base `aa855222b1ed83b9ff4b0b433c09ffdffa134372`.
- Runtime snapshot: `27da8cd4d16e89420634cfff13a8773161b3f74d`;
  tree `7b569fd44002971a4471d60d276e7d47811f0b7d`;
  base `36e62fe0552cd066a9e11fcb9712938104d12205`.
- Clean consumer checkout: `/var/folders/q9/_hrs1g6x5837f47g855_7kyw0000gn/T/voxloom-multi-repo-verify-18dlhbqp/voxloom`.
- Verified binary: `/var/folders/q9/_hrs1g6x5837f47g855_7kyw0000gn/T/voxloom-multi-repo-verify-18dlhbqp/voxloom/dist/voxloom`.

These detached local-only snapshot commits satisfy strict binary provenance;
they are validation artifacts, not feature publication commits. Development
branches remain uncommitted in the paired worktrees under
`/Users/flymj/.codex/worktrees/voxloom-agent-skills`. Only operator/README text and
this receipt were updated after the validated source snapshot. No merge, push,
service restart or deployment occurred. Both repositories are needed to build.
Any later publication must respect each repository's dual-remote history rules.

## Local evidence and usage

- [Agent Skills usage](../operators/agent-skills.md).
- [Multi-repository usage](../operators/multi-repository-tasks.md).
- Full gate: `/tmp/voxloom-multi-clean-verify.log`.
- Initial failed fixture gate: `/tmp/voxloom-multi-clean-verify-initial.log`.
- Snapshot metadata: `/tmp/voxloom-multi-repo-snapshot.json`.
- Consumer tests: `/tmp/voxloom-multi-runtime-final.log`.
- Runtime suites: `/tmp/runtime-multi-repo-final-scopes.log`,
  `/tmp/runtime-multi-repo-regression.log`.
- Reviews: `/tmp/voxloom-multi-root-review.md`,
  `/tmp/runtime-multi-repo-review.md`; root reprobe:
  `/tmp/runtime-multi-review-reprobe.log`.
- Browser: `/tmp/voxloom-multi-visual.log`,
  `/tmp/voxloom-multi-repo-desktop.png`, `/tmp/voxloom-multi-repo-mobile.png`.
