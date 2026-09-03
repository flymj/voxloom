# QCA Remote Delegate — Closeout and Remaining Plans

**Author:** VoxLoom engineering

**Date:** 2026-09-03

**Status:** Active

**Spec:** `docs/superpowers/specs/2026-09-03-voxloom-qca-remote-delegate-design.md`

This document closes out Plan 1 and sequences everything that remains. It exists
because the work fanned out across two repositories and three unverified platform
questions, and the sequencing — not the coding — is what needs deciding.

---

## 1. Where things actually stand

Evidence, not recollection. All figures observed on 2026-09-03.

| Claim | Evidence |
| --- | --- |
| VoxLoom tree is clean | `git status --porcelain` empty |
| 5 commits unpushed | `git rev-list --left-right --count origin/master...HEAD` → `0 5` (`44cfd5c`, `c4b5ed9`, `0131247`, `75e496a`, `6d5e71d`) |
| Test suite green | `bun test` → 712 pass, 0 fail, 75 files, 4007 assertions |
| Typecheck clean | `bun run typecheck` → 0 errors |
| `doctor` reports the plane | `bun src/main.ts doctor` → `qca.status: "unused"`, `issues: []` |
| Configured-but-tokenless is actionable | `VOXLOOM_QCA_ENDPOINT=… bun src/main.ts doctor` → `failed` + `QCA endpoint is configured but VOXLOOM_QCA_PAT is not set` |
| **`bun run verify` passes end to end** | exit 0; `smoke:compiled` → `{"status":"passed", …}` with `seededDurableRunRecovery: "passed"`, empty `forbiddenDescendants`, and the administration console asserted |

Plan 1 shipped as `src/qca/` (wire contracts, HTTP port, client, readiness) plus a
`doctor` field, across ten commits, with 120 QCA tests.

**Plan 1's Task 2 was superseded rather than executed.** Its purpose was to
discover the REST wire format by probing. The format was instead read from
`shared/ts/qcaClient.ts` in the `qca-workshop` repository, which is stronger
evidence than a probe. Three narrow questions survive; see section 4.

**Plan 1's own document is stale.** Tasks 3 to 5 carry a STOP banner because they
were written from MCP connector schemas that reshape payloads. The shipped code
follows spec section 3.2 instead. `docs/superpowers/plans/2026-09-03-qca-transport-and-readiness.md`
is therefore a record of intent plus a correction notice, not a description of
what exists. Do not read it as documentation.

---

## 2. The blocker, and how it cleared

`smoke:compiled` calls `assertCompiledProvenance`, which requires both
`voxloomSourceDirty === false` and `runtimeSourceDirty === false`. VoxLoom's tree
was clean throughout; `../flyclaw-runtime` was not. Clearing it took three
distinct steps, recorded because only the first was anticipated.

**1. The sibling feature was committed.** Eight uncommitted files in
`../flyclaw-runtime` were a checkpoint-admission feature: journal+db hosts now
admit `full_access` writes through `propose`/`consume`/`finish` instead of denying
them as `tool_approval_unavailable`. The operator committed it as `61ee750`,
which also carried the two `exactOptionalPropertyTypes` spread-guard fixes in
`agent-core/src/agent-run/checkpoint-port.ts` that VoxLoom's `tsc` had required.
`docs/reviews/run-20260828-205914/` proved unrelated — it touches four files that
do not appear in the working tree at all.

**2. The installed runtime package was stale.** With the source committed,
`bun run compile` began failing instead: `verifyInstalledRuntimePackage` hashes
every tracked file of the runtime package against the installed copy under
`node_modules/@aerie/agent-core`, and the newly added `checkpoint-port.ts` had no
counterpart there. A `file:` dependency is not live — `bun install` had to
re-materialize it. Worth knowing for any future runtime-side change: **committing
in the sibling repo is not enough; the dependency must be reinstalled.**

**3. Untracked scratch was making the tree dirty.** `sourceDirty` in
`scripts/build.ts` tolerates exactly three untracked patterns — `*.bun-build`,
`receipts/`, and dated verification receipts — so three artifact directories left
`runtimeSourceDirty: true` while `voxloomSourceDirty: false`:
`.archaeon/history/` (1.3M), `docs/reviews/` (20K), `vibe_images/` (148K). None is
source and none was from this work. They were gitignored in `../flyclaw-runtime`
as `b0b44b2`, scoped so that `.archaeon/` itself — 81 tracked model files — stays
tracked. Widening VoxLoom's own allowlist was rejected as the alternative: it
would weaken the provenance gate to accommodate another repository's scratch, and
would need extending again for every new tool.

With all three done, `bun run verify` exits 0. **Task 8 is passed.** No VoxLoom
code changed to achieve it.

### 2.1 The dangling-checkpoint question, resolved

Reading that sibling diff raised one question this document owns, because it
concerns a runtime seam VoxLoom's local executor path sits on top of.

`_abort_admission` (`agent-core/src/tool-execution/broker.ts:1112-1122`) calls
`finish` inside `try { } catch { }` with the comment "Coordinator finish is
best-effort on the abort path", where the success path
(`broker.ts:2119`) converts a failed `finish` into `reconciliation_required`. So
if `finish` throws while aborting, the checkpoint projection is left in
`consumed` — a non-terminal status, since the terminal set is
`["completed", "failed", "reconciliation_required", "cancelled", "conflict"]`
(`rpc-server/checkpoints.ts:1238`).

**Nothing sweeps it, and that is deliberate.** `consumed` is instead treated as an
*ambiguous effect* by three independent fail-closed gates:

| Gate | Behavior |
| --- | --- |
| `rpc-server/run-lifecycle.ts:906-921` | resend refuses with `effect_reconciliation_required` |
| `rpc-server/run-lifecycle.ts:1624-1640` | resuming a `reconciliation_required` run refuses the same way |
| `rpc-server/approvals.ts:760-777` | `effectApprovalDispatchIsAmbiguous` returns true, routing to `markAbandonedEffectApprovalReconciliation` |

Recovery is operator-triggered, not scheduled: `CodingCheckpointCoordinator.resume`
(`checkpoints.ts:1194`) moves `recovery_pending → authorized`, driven from
`approvals.ts:1429`. So the answer is neither of the two alternatives originally
posed — the record is not swept, and the abort is not considered self-explanatory.
It wedges the affected run until a human reconciles it. For a system that has
already applied a side effect it cannot prove it finished, refusing to move is the
correct choice.

**Impact on VoxLoom today: none, and it is worth knowing why.** VoxLoom never
resumes or resends a runtime run — no call site matches `.resume` or `.resend`
against a run anywhere in `src/`. Each attempt is one run, driven to a terminal
state. The gate is therefore unreachable through VoxLoom's current call pattern.
Its retry classification is delivery-side only
(`src/coding/delivery-command-service.ts:192-216`), covering channel sends rather
than run execution.

**Forward constraint.** If VoxLoom ever adds run resumption or attempt retry
against the runtime, `effect_reconciliation_required` must be classified as
terminal-until-human, never as transient. Retrying it cannot succeed — the gate is
a projection scan, not a race — and a retry loop would convert one wedged run into
an indefinite one. No code in `src/` recognizes that error code today. This is a
precondition on any future retry work, not on Plan 2 or Plan 3, neither of which
adds a resume path.

---

## 3. Immediate closeout — executable now, no credentials needed

Three items. None depends on the blocker or on a token.

- [x] **C1. Mark Plan 1's document superseded.** Done in `75e496a`.
  `docs/superpowers/plans/2026-09-03-qca-transport-and-readiness.md` now carries a
  per-task STATUS header and a STOP banner: Tasks 1 and 6 to 8 describe shipped
  code, Tasks 3 to 5 are superseded by spec section 3.2 with the five wrong
  contracts listed verbatim, and Task 2 was replaced by reading the workshop client.

- [x] **C2. Record the two accepted trade-offs in the spec.** Done in `75e496a`,
  as spec section 11.1. Both were decided during implementation and had existed
  only in commit messages:
  - Routing QCA client error text through the shared `redactSensitiveText` closes
    a bare-token leak but costs one word of diagnostic text: the common 401
    message `personal access token is invalid` renders as
    `personal access token [REDACTED]`. Fixing that belongs in
    `redactSensitiveText`, which also serves DingTalk, Feishu, announcements and
    public-path callers — out of scope for a QCA change.
  - `doctor`'s `redact` net is seeded only from `connectionReadiness.redactionValues`
    and does not include the QCA PAT. The token stays out of `doctor` output
    purely because `QcaReadinessReport` accepts only booleans, counts, agent
    summaries and already-redacted issue strings. Adding
    `credentials.redactionSecrets()` to `diagnosticSecrets` would give a second
    line of defence.

- [ ] **C3. Push the five local commits** once the operator confirms. `44cfd5c`
  (security fix), `c4b5ed9` (readiness), `0131247` (doctor), `75e496a` (Plan 1
  closeout), `6d5e71d` (the section 2.1 finding). Not done unilaterally. The
  sibling repo also holds `b0b44b2`, which is the operator's to push.

---

## 4. The verification gate — everything below it is blocked on this

Plan 1's Tasks 3 to 5 had to be halted mid-flight because they encoded a contract
that turned out to be wrong. **Do not repeat that.** Plans 2 and 3 both depend on
platform behavior that has no evidence yet, so verification comes before code.

Three questions, all needing one live session with a real PAT:

- [ ] **V1. Does `POST /sessions` accept the object form of `agent` with a
  `version`?** The workshop client sends a plain string. The MCP connector accepts
  `{ id, type: "agent", version }`. If REST rejects the object form, agent version
  pinning does not exist on REST and spec decision 10 stays downgraded to the
  detection already implemented in `QcaClient.createSession`. If it accepts it,
  pinning becomes real and the delegate contract can promise it.

- [ ] **V2. Does `POST /sessions` accept `metadata`?** The connector schema allows
  16 keys; the workshop client never sends any. Plan 2's design carries the VoxLoom
  `taskId` in `metadata` to correlate a remote session back to a local task. If
  metadata is rejected or silently dropped, correlation must move to the session
  `title` or to a local-only mapping, and the `CodingTaskDelegated` event becomes
  the sole correlation record.

- [ ] **V3. Can the SSE stream resume from a record cursor after a disconnect?**
  Polling `GET /sessions/{id}/events?after_id=` is known to work, so recovery has a
  floor either way. This only decides whether `QcaTaskExecutor` reconnects the
  stream or falls back to polling after an interruption.

The probe: set `VOXLOOM_QCA_ENDPOINT=https://api.qoder.com/api/v1/cloud` and
`VOXLOOM_QCA_PAT` in a shell, then exercise `QcaClient` directly against agent
`agent_00o8tennlspa8gg24bn9` and environment `env_00o8t90v62cxtaibrvv3`. The client
already exists, so this is a script, not new production code. One session costs
roughly 7 credits based on the earlier probe (`sess_00oavddqqlxq8xzqrxqx`,
6.93 credits, 13.1 active seconds).

**The token must not be pasted into a conversation.** It is read from the
environment by `readInjectedQcaPat()` and is already in `redactionSecrets()`.

---

## 5. Plan 2 — the remote task executor

**Deliverable:** a hand-created `executorKind: "qca"` task runs end to end and
returns an answer, with no conversational entry point yet.

Blocked on: V1 and V2. V1 decides whether `delegate.qcaAgentVersion` is a pin or a
post-hoc check; V2 decides how a remote session is correlated to a local task.
Both are recorded in the task record, so getting them wrong means a storage
migration later.

Scope, in dependency order:

1. `kind: "local" | "qca"` on the Agent definition, with `qcaAgentId` and
   `qcaEnvironmentId`, plus registry-level rules that a `kind: "qca"` Agent cannot
   be an installation's `agentId` nor a connection's `defaultAgentId`. Spec 6.1.
2. Registry schema migration. Current version is 28; the established idiom is
   `addColumnIfMissing` on both `agents` and `agent_revisions`.
3. Workspace schema migration for the task record: widen `executor_kind` to admit
   `qca` and add the `delegate` column. The `executor_kind` CHECK constraint means
   SQLite cannot relax it in place — the table must be rebuilt, following the v18
   and v21 precedents in `registry.ts`. Current workspace version is 16.
4. `CodingTaskDelegated` domain event plus its `CODING_EVENT_TYPES` entry.
5. `CodingTaskExecutorRouter` from two-way to three-way. Today anything that is
   not `"runtime"` falls through to the Aerie binding, so an unrecognized kind
   must start throwing — that is new behavior and needs its own test.
6. `QcaTaskExecutor implements CodingTaskExecutor`, consuming the existing
   `QcaClient`. Not a `CodingRuntimePort`: spec section 4 explains why, and the
   reason is that a remote task carries no repository.
7. Admission path: `executorKind: "qca"`, frozen `delegate`, empty workspace
   fields, `requiresWrite: false`.

Risk to watch: step 3 rebuilds a table that every local coding task depends on. It
is the only step in Plan 2 that can lose data.

---

## 6. Plan 3 — the conversational entry point

**Deliverable:** a group message produces a delegated answer signed by the remote
agent, with a facade → delegate → facade attribution chain in the conversation
history.

Blocked on: Plan 2.

Scope:

1. `UnifiedIntakeDecision` gains a `remote_delegate` route plus a roster of
   eligible delegates on the input. **This is the highest-risk change in the whole
   design** — it is the main path for every message in every conversation, it was
   completed recently, and it has already needed three follow-up fixes
   (`28563c3`, `79ea66a`, `d0a7f20`). The mitigation is that an empty roster makes
   the route unreachable, so a deployment with no remote agents sees a schema
   widening and nothing else.
2. Two intake guards: a decision naming an unknown, disabled or non-`qca` Agent
   degrades to the route it would otherwise have taken rather than failing the
   request; `requiresWrite` is forced false because a remote delegate has no
   repository.
3. The section 7.1 asymmetry must reach the prompt. Local executors have a
   KnowLoom tool surface; a remote delegate does not, because the environment runs
   with `allow_mcp_servers: false`. Delegation trades team knowledge for a cloud
   sandbox, and the prompt must not present a delegate as the more capable option.
4. Attribution in three places: the acknowledgement stops saying "I will handle
   this" and names the delegate; the completion message is signed by the delegate;
   the card's generation metadata records it. `executorKind` and `executorIdentity`
   are technical identifiers and are not fit for display.
5. Trace via `retainAssistantMessage` actor identity — facade on the
   acknowledgement, delegate on the result — which `conversationContext` and the
   dream pass already read.
6. `gate:qca:live`, following `scripts/live-coding-protocol-gate.ts`. Not part of
   `bun run verify`; it consumes real quota.

---

## 7. Out of scope, deliberately

Recorded so a future reader does not mistake absence for oversight.

- Repository materialization. Session resources do support a repository mount, but
  the checkout selector accepts a branch name only, not a commit — so a Git
  reference phase cannot pin an immutable revision through that field and needs
  its own design.
- Fan-out and aggregation; multi-level delegation; local Agent-to-Agent handoff on
  DingTalk and Feishu; provisioning remote resources from VoxLoom; webhooks;
  remote progress relay; a read path for the `coding_task` event stream.
- Tightening the workspace fields into a discriminated union. Recorded in spec
  6.2 as a follow-up, triggered when a second repository-less executor appears.
