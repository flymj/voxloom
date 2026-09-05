# Remove the external Aerie coding executor — design

**Date:** 2026-09-05
**Status:** proposed
**Scope:** VoxLoom only. No changes to `../flyclaw-runtime`. The `../aerie`
repository is not touched by this design; the coding-pack dependency it also
provides is handled by a separate spec (§13).

---

## 1. Goal and why now

VoxLoom can run a coding task through one of two local executors, chosen by the
config key `codingExecutor` (`src/config/paths.ts:13`, type
`"aerie" | "runtime"`, default `"runtime"`):

- `"runtime"` — in-process, through the vendored `@aerie/agent-core` package
  (`package.json:27`, `file:../flyclaw-runtime/agent-core`) driven by
  `src/runtime/runtime-host.ts`. This is the builtin path and it is the keeper.
- `"aerie"` — an external `aerie` CLI binary, integrated through `src/aerie/`.

This design deletes the second one entirely.

Three reasons it is now cost rather than optionality:

1. **It is already broken where it matters.** The installed binary is
   `aerie-tui 0.3.1`, whose coding-result contract digest does not match
   `AERIE_CODING_RESULT_V1_DIGEST`, so doctor's `aerieContractCompatible` gate
   (`src/doctor.ts:2106-2113`) already reports the executor unusable. There is
   nothing to roll forward to.
2. **Its startup probe is a crash-loop generator, conditionally.** The strict
   probe at `src/app.ts:487` and the throw at `:489-493` are gated on
   `aerieRequired`, which `:484-485` computes as
   `unfinishedAerieTasks || (paths.codingExecutor === "aerie" && codingConfigured)`.
   So it does **not** fire for every installation with a coding Agent — only when
   the aerie executor is actually selected, or when an aerie task is unfinished.
   That condition is still a live hazard rather than a historical one, because
   `deploy/launchd/install.sh` defaults `VOXLOOM_CODING_EXECUTOR` to `aerie`: a
   fresh install with a local coding Agent and no working aerie binary starts
   with the executor selected, the probe fails, and `AppHost.start` throws. That
   is what restarted the local serve 24 times on 2026-09-04. The predicate was
   since fixed to exclude remote Agents (`394a7e3`, `22baa2d`), which removed the
   trigger that fired that day; the mechanism is untouched, and both local
   installations only avoid it because their plists explicitly override the
   default to `runtime`.
3. **Both local deployments already run `"runtime"`.** The launchd plists set
   `VOXLOOM_CODING_EXECUTOR=runtime`, so the aerie arm is dead code in
   production and only alive in tests.

Deleting it removes roughly 2,000 lines of source, 1,347 lines of tests and
fixtures, a startup failure mode, and a second answer to "how does a coding task
run".

**Provenance of the operational claims above.** Four facts in this section are
dated observations of one machine, not conclusions from source inspection, and
they are not re-derivable from the repository: the installed binary being
`aerie-tui 0.3.1` with a contract-digest mismatch (observed 2026-09-04), the
24-restart crash loop (observed 2026-09-04 in the launchd log), both deployed
plists setting `VOXLOOM_CODING_EXECUTOR=runtime` (observed 2026-09-05), and the
live registry holding two coding tasks, both `executor_kind = 'qca'`, and zero
`'aerie'` rows (queried read-only 2026-09-05). They motivate the change and they
were true when written. They can drift, and an implementer must not treat them as
standing facts: re-check the plist values and the row counts before relying on
either, since D2's safety argument and §10's "this is a hypothetical" both rest
on the row count.

---

## 2. Decisions

**D1 — Delete the executor, keep the `executor_kind` value.** The
`"aerie"` arm of `CodingTaskExecutorRouter` goes, and so does everything that
builds it. But `"aerie"` stays a legal value of
`CodingTaskRecord["executorKind"]`, and the router keeps an explicit
`case "aerie":` that throws. Rationale in §6: this is forced by the type, not a
choice, once D8 is settled.

**D2 — No schema migration.** `WORKSPACE_SCHEMA_VERSION` stays 17. The six
`executor_kind` CHECK constraints keep admitting `'aerie'`. Rationale in §9.

**D3 — Delete `AerieCodingResultV1` and everything typed by it, but relocate
`CodingTerminalDecision` first.** No surviving path populates
`CodingTaskExecutionOutcome.codingResult`, so the field, the contract module, the
JSON schema and doctor's digest gate all go. The mapper module cannot simply be
deleted with them: `src/coding/aerie-result-mapper.ts:8` also defines
`CodingTerminalDecision`, which is executor-independent and is imported by two
keepers — `src/coding/task-execution-coordinator.ts:32` (used at `:748`, `:784`)
and `src/coding/coding-command-service.ts:29` (used at `:54`, `:792`) — because
the runtime and QCA terminal paths still construct that decision type through
their own `canonicalDigest` fallbacks. So `CodingTerminalDecision` moves to a
keeper module (`src/coding/task-scheduler.ts`, which already owns the outcome
type it describes) and only then does `mapAerieCodingResult` and its module go.
Rationale in §7.

**D4 — Shrink `AerieReadinessReport` to the fields that can vary.** Nothing
outside `src/doctor.ts` reads it, and nine of its fourteen fields are already
permanently empty in the `runtime` branch. Rationale in §7.

**D5 — Keep the aerie *names*.** `src/aerie/readiness.ts`,
`inspectAerieReadiness`, `AerieReadinessReport`, `AERIE_CODING_PACK_ASSETS` and
`CODING_PACK_DIR = "aerie.coding"` are not renamed in this change. Two of them
are not ours to rename: `aerie.coding` is the pack id agent-core reports back
from its in-process probe, and `flyclaw.coding.v3`
(`sessionManager.AGENT_RUN_CODING_CONTRACT_VERSION`) is agent-core's contract
constant. Renaming the rest is a separate, purely mechanical change with a large
diff and no behavioural content, and bundling it here would make this review
impossible. **Cost:** after this change `src/aerie/` holds exactly one file,
`readiness.ts`, which reports on the runtime executor and is named after a
deleted one — and `AerieReadinessReport`, per §7, describes an executor whose
`kind` can only be `"runtime"`. That is real and it is accepted, on the
understanding that the rename is the next change rather than a vague later one.

**D6 — Delete the `codingExecutor` config key and its three environment
variables.** `VOXLOOM_CODING_EXECUTOR`, `VOXLOOM_AERIE_BINARY` and
`VOXLOOM_AERIE_DATA_DIR` stop being read. `resolvePaths` must not throw when
they are present: an existing plist or shell profile carrying a now-meaningless
variable should not stop the service from starting. They are ignored silently.

**D7 — No startup throw for coding readiness.** With one local executor that is
created unconditionally, there is nothing to probe and nothing to fail. The
`aerieRequired` / `shouldCreateAerie` / strict-probe / `throw` block at
`src/app.ts:481-493` is deleted, not replaced. `requiresLocalCodingExecutor`
survives with a narrower job (§6).

**D8 — A historical `aerie` row fails, it does not resume.** There is no
rewrite and no compatibility shim. It fails on the first attempt when the task is
not cancelling. A cancelling task either settles as `cancelled` before the router
is reached, when it has no parent run id, or requeues until the attempt threshold
— which is a lifetime total, not five fresh attempts. A row left in `waiting` is
untouched until an operator claims it. Rationale and the exact paths in §10.

**D9 — Delete the KnowLoom disk-injection shim.** `aerieRepositoryId`,
`canonicalAerieDataDir` and `persistAerieKnowloomMcp` exist only to write MCP
configuration into an *external process's* data directory. The builtin path
never needed them: `runtime-host.ts` registers the MCP server in-process through
agent-core's `upsert_mcp`. **Cost:** the tests covering them in
`tests/knowloom-runtime.test.ts` are deleted with them, which is a real reduction
in coverage of that file. Accepted, because the code they cover no longer exists.

---

## 3. What remains

Coding execution has two arms after this change:

| `executorKind` | executor | where |
|---|---|---|
| `"runtime"` | in-process agent-core run | `TaskRunner` (`src/coding/task-runner.ts:34`), constructed at `src/app.ts:518` and bound as the router's `runtime` arm at `:544`, driving `src/runtime/runtime-host.ts` |
| `"qca"` | remote delegation to the QCA platform | `QcaTaskExecutor` (`src/qca/qca-task-executor.ts:67`), bound through `qcaExecutorBinding` at `src/app.ts:548-552` |
| `"aerie"` | none — historical value only | router throws (§6) |

`CodingTaskExecutorRouter` keeps its shape: a `#runtime` binding that is always
present, an optional `#qca` binding, and a `switch` over `task.executorKind`
whose `default` still uses `satisfies never`.

Startup keeps one question — "does anything on this machine need a local coding
executor?" — answered by `src/coding/local-executor.ts`, which is unchanged.

---

## 4. Deletion inventory: whole files

Verified by `wc -l` at `56ec200`.

**Source (1,350 lines):**

| file | lines |
|---|---|
| `src/aerie/aerie-coding-runtime.ts` | 537 |
| `src/aerie/cli-protocol.ts` | 466 |
| `src/aerie/process-port.ts` | 252 |
| `src/aerie/execution-lease.ts` | 95 |

**Contracts and docs (286 lines):**

| file | lines |
|---|---|
| `docs/operators/aerie-coding-agent.md` | 192 |
| `contracts/aerie-coding-result-v1.schema.json` | 94 |

`src/aerie/coding-result-contract.ts` and `src/coding/aerie-result-mapper.ts` are
deleted under D3 rather than as executor files; measured separately because they
are typed into shared interfaces and their removal is surgery, not a file drop:

| file | lines |
|---|---|
| `src/aerie/coding-result-contract.ts` | 123 |
| `src/coding/aerie-result-mapper.ts` | 87 |

**Tests and fixtures (1,347 lines):**

| file | lines |
|---|---|
| `tests/aerie-coding-runtime.test.ts` | 711 |
| `tests/aerie-cli-protocol.test.ts` | 249 |
| `tests/aerie-process-port.test.ts` | 161 |
| `tests/aerie-coding-result-contract.test.ts` | 66 — deleted under D3 |
| `tests/aerie-result-mapper.test.ts` | 65 |
| `tests/fixtures/aerie-readiness-blocking.ts` | 24 — its only consumer is `tests/doctor.test.ts:188` |
| `tests/fixtures/aerie-lease-worker.ts` | 15 |
| `tests/fixtures/aerie/coding-result-v1/completed.json` | 14 |
| `tests/fixtures/aerie/coding-result-v1/failed.json` | 14 |
| `tests/fixtures/aerie/coding-result-v1/waiting-user.json` | 14 |
| `tests/fixtures/aerie/coding-result-v1/with-gaps.json` | 14 — the four JSON files' sole loader is `tests/aerie-coding-result-contract.test.ts:8-16` |

`tests/aerie-readiness.test.ts` (157) is **edited**, not deleted: two of its
three cases already assert the `runtime` branch and survive.

---

## 5. Surgery inventory: partial edits

Line numbers verified at `56ec200`. Each entry is a site that a mechanical
"delete `src/aerie/`" would leave behind as an orphan — code that still compiles
and never fires.

**`src/app.ts`** (794 lines, 44 `erie` hits)
- `:28-31` four imports from `src/aerie/`. **All four die in this file**, not
  three: `AerieCodingRuntime`, `AerieExecutionLease` and `BunAerieProcessPort` go
  with the executor, and `inspectAerieReadiness` loses its only `app.ts` call
  site when `:487` is deleted. The exported function itself survives — `doctor.ts`
  imports it at `:55`, calls it at `:2104` and re-exports it at `:19` — so this
  is an `app.ts` import deletion, not a module deletion.
- `:326-333` the `AppReadiness` interface types `codingExecutor.kind` as
  `"aerie" | "runtime"`. Narrow it to the literal `"runtime"`. This is a second,
  separate report shape from `AerieReadinessReport` — `AppReadiness` is what
  `AppHost.readiness` exposes and what `tests/cli.test.ts` asserts on — and both
  carry the union, so narrowing one without the other leaves a type that can
  describe a deleted executor.
- `:53-58` `resolveAerieBinary` — delete.
- `:69-85` `createAerieRuntime` — delete.
- `:103-121` `hasUnfinishedAerieTasks` — delete. Its only callers are the two
  lines below.
- `:444-447` the early `readiness.codingExecutor` initialisation reads
  `kind: paths.codingExecutor`. Becomes the literal `"runtime"`; it already sets
  `status: "unused"` and `identity: ""`, which is the shape §7 keeps.
- `:481-493` the startup block: `codingConfigured` stays (D7 narrows its use),
  `unfinishedAerieTasks` / `aerieRequired` / `shouldCreateAerie` /
  `inspectAerieReadiness(…, {requireAerie: true})` / the `throw` all go.
- `:494-503` `aerieRuntime` and `aerieIdentity` — delete both. `:498`'s
  `dataIdentity` fallback interpolates `paths.aerieDataDir`, which D6 deletes, so
  this block cannot be left dangling: it references a `paths` key that stops
  existing, and `tsc` will say so.
- `:525-538` `aerieExecutor` — a **second** `TaskRunner` and a **second**
  `IntegrationCoordinator`, both built around `aerieRuntime`, with
  ``workerId: `voxloom-integration:aerie:${process.pid}` ``. This is the source
  of the router's `aerie` binding and the largest single deletion in the file.
  The keeper twins at `:512` (`runtimeIntegration`) and `:518`
  (`runtimeExecutor`) are separate constructions and stay untouched, which is
  why this cannot be folded into the router entry below.
- `:504-506` `executorIdentity` is currently
  `paths.codingExecutor === "runtime" ? "runtime" : aerieIdentity`. **Do not
  collapse this to the literal `"runtime"`.** It must become
  `codingConfigured ? "runtime" : ""`, because `tests/cli.test.ts`'s remote-only
  startup test asserts `readiness.codingExecutor.identity === ""` and that
  assertion is correct: reporting an identity for an executor nothing will use is
  a claim about a configuration that is not there, and it would sit next to
  `status: "unused"` contradicting it.
- `:507-511` `readiness.codingExecutor` — keep, simplified per §7.
- `:543-553` the router construction loses its `aerie` binding.
- `:570` `codingExecutorKind: paths.codingExecutor` passed to `Dispatcher`.
  **Omit the property**: `dispatcher.ts:228` reads
  `dependencies.codingExecutorKind ?? "runtime"`, a property-level nullish
  default inside the consumer, so the default genuinely applies and the literal
  exists in one place instead of two.
- `:588` `executorKind: paths.codingExecutor` passed to `new CodingTaskService`.
  **Do not omit this one — pass the literal `"runtime"` explicitly.** The two
  sites look alike and are not. `task-service.ts:191-199` puts its default on the
  *entire* third constructor parameter
  (`= { executorKind: "runtime", executorIdentity: "" }`), and `app.ts:587-591`
  passes an object literal, so that default never runs; within the parameter's
  type, `executorKind` is required, with no `?`. Omitting it is therefore a
  typecheck error, and if it were bypassed `task-service.ts:375` would read
  `undefined` and write it into `executor_kind` on every new coding task. This is
  the most consequential site in the inventory precisely because it is a **write**
  site and because the shape of the bug — a missing property silently covered by
  what looks like a default — is the kind that survives review. Restructuring the
  constructor to normalise per-property is a deliberate alternative and is out of
  scope here.

**`src/coding/task-runner.ts`** — a keeper file with three orphans, all of the
same shape: live code whose only producer is deleted.
- `:19` imports `ACTIVATION_RESEND_REQUIRED`. This is the second consumer, and
  the one that makes deleting the constant non-mechanical: `:396-400` computes
  `activationAttention` from `result.errorText === ACTIVATION_RESEND_REQUIRED`
  and uses it to suppress receipt recording, and `:491` emits
  `attention: "activation_resend_required"`. With aerie gone nothing ever sets
  that `errorText`, so `activationAttention` is permanently false and the
  suppression branch at `:400` never fires. Delete the import, the binding, the
  branch and the emitted field together — deleting only `task-service.ts`'s
  consumer, as an earlier draft of this section said, leaves a broken import and
  dead behaviour behind.
- `:441-443` `...(result.terminalDigest === undefined ? {} : { terminalDigest: … })`.
  `CodingRuntimeTaskResult.terminalDigest`'s only producer is
  `aerie-coding-runtime.ts:446`, so this spread is permanently `{}`.
- `:502-507` `executorTerminal` reads `result.codingResult` and builds
  `{codingResult, terminalDigest}`, with `canonicalDigest(result.codingResult)`
  as the digest fallback. It is then spread at **six** sites — `:517`, `:529`,
  `:542`, `:555`, `:586` and the final success return at `:605` — every one of
  which becomes a spread of `{}`. Delete the binding and all six spreads; D3 does
  not typecheck otherwise, because `result.codingResult` stops existing.
- `:301` passes `{ allowActivationResend: true }`, and `:265-267` computes it.
  See the next block.
- `:206-227` emit durable `commandId` strings of the form
  `` `aerie-terminal:${attempt.attemptId}:${durableRecord.runId}:${terminalDigest}` ``.
  These are **not** kind-gated and the runtime path emits them today. They stay,
  and §13 records why they can never be renamed.

**`src/runtime/coding-task-runtime.ts`** — a keeper file whose interface carries
fields only the deleted executor ever read or wrote.
- `:45` `allowActivationResend?: boolean` is read only by
  `aerie-coding-runtime.ts:309` and written only by `task-runner.ts:301`. With
  the reader gone the field is inert and both ends delete.
- `:68` `codingResult?: AerieCodingResultV1` and `:69` `terminalDigest?: string`
  are deleted under D3. **`terminalDigest` the concept survives** — it is
  required in the event payload at `coding-events.ts:81`, projected at
  `coding-projection.ts:656`, and consumed by `coding-command-service.ts:600-601`
  — and every consumer already has a `?? canonicalDigest({…})` fallback
  (`task-execution-coordinator.ts:339`, `:828`) that runtime tasks have always
  taken. What dies is only the executor-supplied route to it.
- `:32`, `:36-44`, `:46` declare `taskBrief`, the attempt/spec/digest/input
  metadata, the existing session/run/child ids, and `onSessionPrepared`.
  `TaskRunner` supplies all of them (`:282`, `:285-299` and its callback) and
  `RuntimeHost.runCodingTask` (`:670-722`) ignores every one; their only real
  consumers are in the deleted `aerie-coding-runtime.ts:43-108`, `:195-222`,
  `:261-270`. This is pre-existing behaviour, not a loss this design causes.
  **Settled decision: delete the unused call properties and the
  `onSessionPrepared` callback, and the `TaskRunner` code that builds them — but
  not everything in that neighbourhood.** Two things nearby are load-bearing and
  must survive: `task-runner.ts:110-118` computes `effectiveInputDigest`, which
  is still persisted into `CodingExecutionRun` at `:181`, and `:82-108` is the
  authority and spec validation that guards every task regardless of executor.
  "Delete the TaskRunner code that builds them" is too broad a instruction on its
  own and would take both with it. `tests/coding-task.test.ts:2071-2080`
  explicitly asserts the removed interface surface and must be updated
  deliberately rather than deleted.
- **Replacement lineage, which an earlier draft of this section did not address
  at all.** `coding-task-runtime.ts:50-53` and `:70-73`, with
  `task-runner.ts:319-361` and `:411-439`, describe an executor-produced
  replacement lineage whose only producer is the deleted runtime. Separately,
  removing the `terminalDigest` forwarding strands `recordDurableRun`'s optional
  `terminalDigest` parameter (`task-runner.ts:127`), the `replayedTerminal`
  branch (`:142-152`) and the override halves at `:206` and `:219`. These
  simplify rather than vanish: canonical receipt digests, persisted lineage and
  replay support, and the `aerie-terminal:` command ids all stay, and what goes
  is only the route by which an external executor supplied values for them.

**`src/coding/executor-router.ts`** — the `#aerie` field, the constructor
parameter, and the `case "aerie":` body are replaced by a single throw (§6). The
arm is *not* removed from the switch.

**`src/coding/task-runner.ts:715-727`** — `codingInstructions`'s aerie branch
returns a two-element instruction set; the other branch builds limit-aware
constraints from `authoritySnapshot.limits`. Delete the aerie branch and the
`if`, keeping the limit-aware path as the only one.

**`src/coding/task-service.ts:1736-1739`** — `activationResend` requires
`current.executorKind === "aerie"`, so it becomes constantly false. Delete the
binding and its use.

**`src/runtime/coding-task-runtime.ts:10`** — `ACTIVATION_RESEND_REQUIRED` is
defined in this keeper file and imported by **two** keepers, `task-service.ts:39`
and `task-runner.ts:19`, while its only *producers* are
`aerie-coding-runtime.ts:319` and `:333`, which set it as an `errorText`. With
both producers deleted the constant has no source, so it deletes — but only after
both consumers are handled, and they are not symmetric: `task-service.ts:1736-1739`
merely compares it, while `task-runner.ts:396-400` and `:491` build behaviour on
it. **This is the sharpest orphan in the inventory** — it lives in a keeper file,
is imported by two keeper files, and a mechanical deletion of `src/aerie/` leaves
it looking used.

**`src/coding/task-execution-coordinator.ts`**
- `:736-740` `isRetryableExecutionError` returns true for
  `value.code === "aerie_retryable" || value.retryable === true`. The only
  producer of that code is `aerie-coding-runtime.ts:25`. Drop the first clause,
  keep `value.retryable === true`.
- `:747-751` `terminalDecisionFromOutcome` opens with
  `if (outcome.codingResult !== undefined) return mapAerieCodingResult(…)`.
  Deleted under D3, along with the `codingResult` field it tests.

**`src/coding/task-scheduler.ts`** — `CodingTaskExecutionOutcome.codingResult`
and its `AerieCodingResultV1` import (D3).

**`src/runtime/coding-task-runtime.ts`** — `CodingRuntimeTaskResult.codingResult`
and its import (D3). Verified never populated: `RuntimeHost.runCodingTask`
returns no `codingResult`, and `src/qca/qca-task-executor.ts` has zero hits for
the name.

**`src/aerie/coding-result-contract.ts`** (123) and
**`src/coding/aerie-result-mapper.ts`** — deleted whole under D3.

**`src/knowledge/knowloom-runtime.ts`** — delete `aerieRepositoryId` (`:88`),
`canonicalAerieDataDir` (`:97`, whose only caller is `:203`) and
`persistAerieKnowloomMcp` (`:193`). Their only external consumer is
`aerie-coding-runtime.ts:10,12,522,524`. `runtime-host.ts:15-20` imports four
*different* names from this file — `appendKnowloomInstruction`,
`knowloomMcpServerConfig`, `shouldReuseKnowloomProbe`, `warnKnowloomMcp` — and
those stay (D9).

**`src/aerie/readiness.ts`** (500) — see §7. Roughly 400 lines go; the file
survives as a much smaller runtime-executor report.

**`src/doctor.ts`** — see §7.

**`src/config/paths.ts`** — `:13` `codingExecutor`, `:27-31` the
`aerieBinary`/`aerieDataDir` keys, `:43-47` their env parsing and validation.
Deleted per D6, with the "ignore, do not throw" rule.

**`deploy/launchd/install.sh`** — four sites, not just the plist interpolation:
the `:21` usage comment documenting `VOXLOOM_AERIE_BINARY`, the `:47`
`AERIE_BIN="${VOXLOOM_AERIE_BINARY:-}"` initialisation, the `:59-60` PATH
auto-discovery (`command -v aerie`), and the `:115` conditional plist key. Plus
`CODING_EXECUTOR="${VOXLOOM_CODING_EXECUTOR:-aerie}"`, its `aerie`/`runtime`
validation and the `$(xml_escape "$CODING_EXECUTOR")` interpolation. **Note the
default is still `aerie`**, so a fresh install today selects the executor this
design deletes.

**`scripts/deploy-remote.sh`** — `:36-38` builds the aerie CLI
(`cd "${REMOTE_AERIE_DIR}/cli"`, `install --frozen-lockfile`,
`install-local.ts --bin`) and goes, along with the stage, rollback and doctor
gates and the assertions in `tests/deploy-script.test.ts:12-36` that pin them.
**But `:29` stays.** That loop requires each of `REMOTE_RUNTIME_DIR`,
`REMOTE_AERIE_DIR` and `REMOTE_DIR` to be clean and pulls it, and
`REMOTE_AERIE_DIR` is still needed at build time because §13 defers the
coding-pack dependency — `bun run compile` reads those eight files out of that
checkout. Removing `:29`'s aerie entry here would let a remote build compile
against a dirty or stale pack. **This is a real coupling between this spec and
the next one, and it is the reason (A) landing does not end the `../aerie`
relationship**; the entry goes when the pack spec lands, not before.

**`docs/operators/dingtalk.md`** — edited, not deleted. It describes external
Aerie execution at `:43` (repository-aware work "delegated to Aerie"), `:69` and
`:73` (what Aerie receives and what must not be copied out of its transcripts),
`:222` (terminal and attention notifications relative to Aerie execution) and
`:261` (doctor reporting the Aerie executable digest and CLI/Runtime contract).
All five passages describe a path that no longer exists.

**`README.md:16-17,125`** and **`CHANGELOG.md`** — the two-executor description.

---

## 6. The `executorKind` type consequence

This is the one place where a deletion decision forces a code shape rather than
permitting one.

`executorKind` is `"runtime" | "aerie" | "qca"` in three places:
`src/coding/task-model.ts:115`, `src/coding/task-attempt-model.ts:42` and
`src/workspaces/coding-task-v2-schema.ts:39`. The router's `switch` ends in

```ts
default:
  throw new Error(
    `coding task executor kind ${task.executorKind satisfies never as string} is unrecognized`,
  );
```

`satisfies never` only compiles when every member of the union has a `case`. So:

- **Removing `case "aerie":` while keeping the union does not compile.**
- **Narrowing the union to `"runtime" | "qca"` compiles, and is unsound.** D2
  leaves `'aerie'` admissible in the CHECK constraint and leaves historical rows
  untouched, so the database can still hand the router a row whose
  `executorKind` is `"aerie"`. TypeScript would then assert that value is
  impossible, and the `default` branch that actually catches it would be typed
  as unreachable.

Both halves were **verified empirically**, not reasoned about, because this is
the load-bearing argument in the document. A standalone `tsc --strict` probe
reproducing the switch shape gave:

- wide union, `case "aerie":` removed → `error TS1360: Type '"aerie"' does not
  satisfy the expected type 'never'`, at the `satisfies never` in the `default`
  branch;
- narrowed union, `case "aerie":` removed → **zero errors**.

That second result is the point. The unsound shape is not merely permitted, it
is silent, so nothing in the toolchain objects to it and §12 pins it with a test
on the thrown message instead.

The same asymmetry that shaped `runsCodingLocally` in `src/qca/remote-agent.ts`
applies: a fail-closed exhaustive switch is only honest if the compiler agrees
about what is possible. So D1 keeps the union member and keeps an explicit arm:

```ts
case "aerie":
  throw new Error(
    `coding task ${task.taskId} recorded the removed Aerie executor and cannot run`,
  );
```

The message names the task and says the executor was *removed*, not
"unavailable" — the old wording implied a configuration problem the operator
could fix, and there is no configuration that fixes this one.

**Consequence for the just-landed S3 test.** `tests/cli.test.ts`'s
`a remote-only installation does not make the Aerie executor mandatory` asserts a
behaviour that stops existing: there is no Aerie and nothing is mandatory. The
test is rewritten, not deleted. Its second half already carries the surviving
invariant — `readiness.codingExecutor.status === "unused"` and `identity === ""`
for a remote-only installation — and that becomes the whole test, under a name
about the local executor rather than about Aerie. Its first half (that startup
succeeds at all) stays, because after D7 there is no startup throw to survive,
and a test that startup succeeds with only a remote Agent is still the guard
against reintroducing one.

**`requiresLocalCodingExecutor` survives with a narrower job.** After D7 nothing
asks "must we demand an external probe". What remains is doctor's question,
"does this installation use a local coding executor at all", which
`readiness.codingExecutor.status` answers from the same predicate. The leaf
module `src/coding/local-executor.ts` is unchanged. Its
`configuredModelIds` consumer — the one site the mutation table recorded as an
expected survivor, because reaching it needs an Aerie binary answering three
probes plus an execution lease — disappears with `readiness.ts`'s aerie half, so
that open item closes by deletion rather than by coverage.

---

## 7. The readiness report collapses

`AerieReadinessReport` has fourteen fields. The `runtime` branch
(`src/aerie/readiness.ts:63-81`) fills nine of them with `""` or
`"not_applicable"`:

`version`, `runtimeContract`, `runtimeBuildId`, `agentPackDigest`,
`codingResultContractDigest`, `transport`, `dataIdentity` are always `""`;
`modelStatus` and `leasePolicy` are always `"not_applicable"`. And after D6,
`kind` can only ever be `"runtime"`.

Verified consumers: `grep` for those field names across `src/` outside
`src/aerie/` returns only `src/doctor.ts`. Neither `src/admin/` nor `src/cli.ts`
reads `codingExecutor` at all. `scripts/smoke-compiled.ts` does not assert on
any of them — its only related content is the string
`"covered by the compiled deep doctor process"`. So shrinking the interface
changes doctor's JSON output and nothing else, and gate 4 is unaffected.

After this change the report is:

```ts
export interface AerieReadinessReport {
  kind: "runtime";
  status: "ready" | "unused";
  identity: string;
  pathFirewall: "passed" | "failed";
  issues: string[];
}
```

- `status` loses `"failed"`: the runtime branch could only ever return `ready`
  or `unused`, and there is no probe left to fail.
- `kind` is kept as the literal `"runtime"` rather than dropped, because
  `DoctorReport.codingExecutor` is embedded in doctor's JSON and a consumer
  reading `kind` should keep getting one.
- `identity` must follow `status`, and this unifies two report shapes that the
  revision had left disagreeing. `readiness.ts:66-67` currently returns
  `identity: "runtime"` unconditionally in the runtime branch, including when
  `status` is `"unused"`, while §5 requires `AppHost`'s separate
  `AppReadiness.codingExecutor` to report `""` in exactly that case. Two shapes
  describing the same installation must not mean different things by the same
  field name, so `readiness.ts` becomes `identity: configured ? "runtime" : ""`
  to match. Verified against the tests rather than assumed: both runtime-branch
  cases in `tests/aerie-readiness.test.ts` assert only `report.kind` and
  `report.status`, never `identity`, so unifying the rule breaks neither. The
  coverage is **added** — an identity assertion on each branch — not repaired,
  which also closes the gap that let the two shapes drift apart unnoticed in the
  first place.
- `issues` is kept as an always-empty array for the same reason. The runtime
  branch already hardcodes `issues: []`, so `doctor.ts:2105`'s
  `issues.push(...codingExecutor.issues)` becomes a no-op and is deleted.
- `pathFirewall` stays. Verified genuinely executor-independent:
  `readiness.ts:438-443` builds a canary path under `paths.root` and asks
  `PublicPathPolicy` to sanitize it, touching nothing this design deletes.
- `resumableTaskCount` goes, and this is a correction to an earlier draft of this
  section which claimed it was executor-independent. It is not:
  `inspectAerieTaskRequirements:458` continues unless
  `task.executorKind === "aerie"`, so the field counts only unfinished **Aerie**
  tasks.

  A second draft then claimed the field becomes "permanently zero", and that is
  also false: `:456-465` counts any historical row still in `waiting`, and §10
  explicitly leaves waiting rows untouched rather than failing them. The honest
  statement is that this is **an intentionally removed historical diagnostic**.
  No new row can ever be recorded against the deleted executor, so the only value
  the field could still report describes a database that predates the upgrade —
  which is a migration concern, not a standing readiness signal, and §10's
  per-task failure message names the specific task when one is eventually
  claimed. The live registry holds zero `aerie` rows (§9), so this is a
  hypothetical either way.

  The rejected alternative was redefining it as an upgrade diagnostic — "how many
  historical Aerie rows are still mid-flight and will now fail". Three reasons it
  loses: its present definition counts only `status === "waiting"`, so it would
  undercount rows in `queued` or `running` and would have to be redefined anyway;
  a standing field whose only possible content describes a pre-upgrade database
  is a compatibility shim in a report that otherwise describes the present; and
  §10's failure path already names the specific task and says the executor was
  removed, which is more actionable than a count. The live registry holds zero
  `aerie` rows (§9), so this is a hypothetical. **If a real installation turns
  out to have such rows, the right response is a one-time migration written
  against that data, not a permanent report field guessing at it.**

`inspectAerieReadiness` collapses accordingly. The `paths.codingExecutor ===
"runtime" && options.requireAerie !== true` early return becomes unconditional,
everything below it — `resolveAerieExecutable`, the three probes,
`aerieExecutionCompatibilityIdentity`, the `AerieExecutionLease` construction —
is deleted, and the `options` parameter disappears with `requireAerie`.
`inspectAerieTaskRequirements` is deleted outright, not simplified. Both of its
outputs are gone: `resumableTaskCount` counted only unfinished Aerie tasks
(`:458`), and `modelIds` existed only to feed `configuredModelIds` for the Aerie
model probe. With no caller and no surviving product it is dead code, and leaving
it would keep a `WorkspaceManager` open-and-close cycle in the readiness path for
a number nothing reads.

**Doctor.** `aerieContractCompatible` (`src/doctor.ts:116`, `:473`,
`:2106-2113`, `:2276`) is deleted: it compares
`codingExecutor.codingResultContractDigest` against
`AERIE_CODING_RESULT_V1_DIGEST`, and D3 deletes both sides. Since
`codingExecutor.kind` can no longer be `"aerie"`, the expression is constantly
true and the gate can never fire. **Only the import at `:18` goes.** An earlier
draft of this section said the re-export at `:19` went with it, and that would
have been a breaking edit: `:19` is
`export { inspectAerieReadiness } from "./aerie/readiness.ts"`, not a digest
re-export, and `tests/doctor.test.ts:18` imports `inspectAerieReadiness` through
it. It is preserved.

---

## 8. Config, environment, deployment

Per D6 the three environment variables stop being read. Two rules matter:

1. **Presence must not throw.** Today `resolvePaths` throws
   `"VOXLOOM_CODING_EXECUTOR must be aerie or runtime"` on any other value.
   After the key is gone, an existing plist or shell profile that still sets it
   must not stop the service from starting. The variable is ignored. A test pins
   this, because the failure it prevents is a service that will not boot after an
   upgrade — the same class as the crash loop this design removes.
2. **`deploy/launchd/install.sh` must stop writing it.** Its default is still
   `aerie`, so leaving the script alone would keep emitting a plist key nothing
   reads, and a fresh install would record a preference for a deleted executor.
   The `CODING_EXECUTOR` assignment, its validation block and the
   `VOXLOOM_AERIE_BINARY` plist key are all removed. Existing installed plists
   keep the dead keys until reinstalled, which is harmless under rule 1.

`~/.voxloom/aerie/.voxloom-executor-lease.sqlite` becomes an orphan. It is not
deleted by this change — removing files from a user's data directory is not a
build step — and it is inert. `paths.aerieDataDir` goes, so nothing looks there.

`scripts/build.ts` and `scripts/smoke-compiled.ts` mention only
`@aerie/agent-core`, which is the keeper. Neither changes.

---

## 9. Persisted state: why there is no migration

`executor_kind` carries a CHECK constraint in six places — four in
`workspace-store.ts` and two in `coding-task-v2-schema.ts`, verified by counting
`executor_kind TEXT` occurrences:

| location | constraint |
|---|---|
| `src/workspaces/workspace-store.ts:163` | fresh-install `coding_tasks` |
| `src/workspaces/workspace-store.ts:804` | fresh-install rebuild |
| `src/workspaces/workspace-store.ts:1058` | **historical migration** (`schema_version < 6`), `('runtime','aerie')` |
| `src/workspaces/workspace-store.ts:1287` | the `< 17` table rebuild, `('runtime','aerie','qca')` |
| `src/workspaces/coding-task-v2-schema.ts:94`, `:311` | v2 task and attempt tables |

`WORKSPACE_SCHEMA_VERSION` is 17 (`:47`) and the accepted-version list is
`[1..16, 17]` (`:955`).

Narrowing the constraint to `('runtime','qca')` would require a v18 migration
rebuilding two tables, because SQLite cannot alter a CHECK constraint in place.
It could not touch `:1058` at all: that is a historical migration and editing it
would change what an old database replays. And the rebuild's `INSERT … SELECT`
would fail on any existing `'aerie'` row unless the migration first rewrote it —
to what? There is no honest target. `'runtime'` would claim a task ran on an
executor it did not; `'qca'` would claim a delegation that never happened.

The live registry settles the practical question: queried read-only at
`56ec200`, the one workspace database holds **two coding tasks, both
`executor_kind = 'qca'`, and zero `'aerie'` rows**. `coding_tasks_v2` has no
executor column at all.

So D2: leave the constraints, leave the rows, leave the version at 17. A value
nothing can produce any more is harmless in a CHECK constraint, and rewriting
history to make the schema tidier would turn a truthful record into a false one.

One enumeration risk was checked and is absent: nothing in `src/` validates
`executor_kind` through a zod enum or a lookup table, so there is no schema
validator, picker, or projection map that would reject or silently mishandle a
value the code no longer produces. The only enumerations are the TypeScript
unions, which §6 handles explicitly, and the SQL constraints above.

---

## 10. Failure handling

| situation | behaviour |
|---|---|
| a historical `aerie` row is claimed for execution, task **not** cancelling | `executor-router.ts` throws `coding task <id> recorded the removed Aerie executor and cannot run`. `task-execution-coordinator.ts:472` catches it; `isRetryableExecutionError` returns false for a plain `Error` with no `code` and no `retryable` flag, so `(!cancelling && !retryable)` at `:502` holds and the task settles terminally as `failed` on the first attempt. **A failure path, not a resume path** — this is D8 and it is deliberate: the work was mid-flight on a binary that no longer exists, and inventing a continuation would attribute its result to an executor that did not produce it. |
| the same row, but the task **is** cancelling | It does not settle on the first attempt — **provided it reaches the router at all**, which three earlier exits may prevent: a `cancel_requested` task with no `parentRuntimeRunId` settles as `cancelled` before execution is attempted (`task-execution-coordinator.ts:110-126`), the catch block carries the same exception at `:481-499`, and recovery of an already failed or cancelled run can exit earlier still at `:86-108`. When it does reach the router: `router.cancel` throws too, because `executor-router.ts:33` routes through the same `#binding`, and `observeCancellation` swallows it with a bare `catch { return false; }` at `:245-254`. The `execute` throw then reaches `:501` with `cancelling` true, so `(!cancelling && !retryable)` is false and the only remaining exit is `owned.attemptCount >= MAX_EXECUTION_ATTEMPTS`, which is 5 (`:36`). **That 5 is a total across the task's whole life, not five fresh post-upgrade attempts**: `registry.ts:4142` increments an already-persisted durable counter, so a task that had consumed attempts before the upgrade needs correspondingly fewer afterwards, and one already at the threshold fails immediately. The task requeues at `:520` with backoff until the threshold. **Accepted as-is, with no special-case removal-error policy:** the router rejects before invoking any executor, so a retry cannot repeat external work or create a remote session; the bound is real and small; the terminal state is `failed` either way; the live registry holds zero such rows (§9); and a branch recognising "this error means the executor was removed" would put a permanent special case in the coordinator's retry logic for a database state that can only predate the upgrade. The cost — up to four wasted attempts with backoff — is recorded here rather than hidden. |
| a historical `aerie` row sitting in `waiting` | Nothing fails it. Registry `waiting` schedules are not runnable and the coordinator returns early for `waiting_user` attempts (`:191-194`), so old waiting work is neither resumed nor failed by this change; it stays where it is until an operator cancels or retries it, at which point one of the two rows above applies. **D8 is therefore conditional on execution actually being claimed**, and §12's test must claim it rather than assume it. |
| persisted `operator.activation_resend` events from before the upgrade | Replay and projection semantics are preserved. `src/coding/coding-event-repair.ts:291` filters those events and `:355` carries a legacy-audit recovery path. Neither is a producer, so deleting the aerie runtime removes the ability to *create* such events without touching the ability to *read* historical ones. That file is deliberately absent from the deletion inventory and must stay absent. |
| `VOXLOOM_CODING_EXECUTOR` is still set in a plist or profile | ignored, no throw (§8 rule 1) |
| `VOXLOOM_AERIE_BINARY` / `VOXLOOM_AERIE_DATA_DIR` still set | ignored, no throw |
| an operator runs `doctor` on an upgraded install | `codingExecutor.kind` is `"runtime"`, `status` is `"ready"` or `"unused"` per `requiresLocalCodingExecutor`, `aerieContractCompatible` is absent from the report, and no Aerie issue is pushed. An install that previously reported an Aerie contract incompatibility now reports clean, because the thing it was incompatible with is gone. |
| a task created before the upgrade with `executorKind` `"runtime"` | unaffected; the runtime arm is unchanged |
| `~/.voxloom/aerie/` still on disk | inert orphan, nothing reads it (§8) |

---

## 11. Interaction with work that just landed

Three things from `0b65bbc..56ec200` touch this design and must be handled
deliberately rather than overwritten:

1. **`src/app.ts:481` is now covered.** `tests/cli.test.ts`'s remote-only
   startup test pins that a `kind: "qca"` coding Agent does not make an external
   probe mandatory. This design deletes the probe. The test is rewritten per §6,
   and the rewrite must keep asserting that startup succeeds — that half is the
   guard against reintroducing a hard startup throw.
2. **`src/coding/local-executor.ts` is unchanged.** Both of its exports survive;
   only the set of callers shrinks. The *assertions* in its two
   mutation-verified tests (`requiresLocalCodingExecutor ignores remote Agents`,
   `localCodingAgents keeps a remote Agent's modelId out of the local set`) must
   still pass unmodified, and that is a gate on this design: if either needs
   changing, the leaf has been altered and §3 is wrong.

   Their **rationale comments do not survive**. `tests/app-qca-composition.test.ts:160-163`
   justifies asserting on the returned list rather than the boolean by pointing at
   `src/aerie/readiness.ts`'s `configuredModelIds` and the Aerie model probe —
   both deleted here. Left alone, the comment would explain a live assertion by a
   mechanism that no longer exists, which is worse than no comment: the next
   reader would go looking for it. The surviving reason is narrower and still
   true — the list is what doctor's `configured` is computed from, and a boolean
   would leave any second caller to reinvent the filter. `:95` cites
   `aerieRequired`, which also goes.
3. **`src/aerie/readiness.ts` was edited by `22baa2d`** to route two sites
   through the leaf. One of those sites (`configured`) survives into the
   collapsed report; the other (`configuredModelIds`) is deleted. The mutation
   table's single expected survivor, M4e, was `configuredModelIds` — it closes by
   deletion.

---

## 12. Testing

Strict TDD: every behaviour change gets an observed RED before its GREEN.
Deletions are verified by the suite staying green plus the four gates.

**Rewritten:**
- `tests/cli.test.ts` — the remote-only startup test, per §6.
- `tests/aerie-readiness.test.ts` — keep the two `runtime`-branch cases, delete
  the identity case, and add assertions for the shrunken report shape.

**Deleted with their subjects:** the eleven test and fixture files in §4, plus
the `aerieRepositoryId` / `canonicalAerieDataDir` / `persistAerieKnowloomMcp`
cases in `tests/knowloom-runtime.test.ts`, and `tests/doctor.test.ts:188` which
loads `tests/fixtures/aerie-readiness-blocking.ts`.

**Edited:** `tests/coding-task.test.ts` (roughly ten `executorKind: "aerie"`
fixtures, and `:4469` which uses `code: "aerie_retryable"` as a retryable-error
fixture — that fixture must switch to `retryable: true`, which is the clause
that survives). Two of its cases need more than a kind swap: `:1514` and `:5030`
inject a structured `codingResult` object, which D3 deletes, so they cannot be
repaired by changing the executor kind. They need deliberate replacement
coverage that drives the same terminal outcome through the runtime path's
`canonicalDigest` fallback — the one at `task-execution-coordinator.ts:339` and
`:828` — and asserts the persisted terminal digest and content id survive the
change. Substituting the kind and deleting the assertions would leave the
terminal-publication path uncovered exactly where this design touches it.
`tests/doctor.test.ts`, `tests/cli.test.ts`,
`tests/coding-command-service.test.ts`, `tests/dispatcher.test.ts`,
`tests/coding-protocol-recovery.test.ts`, `tests/coding-task-v2-store.test.ts`,
`tests/deploy-script.test.ts`, `tests/coding-event-projection.test.ts`,
`tests/coding-delivery-command-service.test.ts`,
`tests/message-retention.test.ts`, `tests/coding-task-outbox.test.ts`,
`tests/coding-event-import.test.ts`.

**Comments only:** `tests/app-qca-composition.test.ts`. Its assertions are the
gate described in §11 item 2 and must not change; two rationale comments cite
mechanisms this design deletes and must be rewritten.

`tests/runtime-host.test.ts` needs no edits: its five `aerie` mentions are
comments and strings about the keeper package.

**New tests, each with an observed RED:**
1. A task row with `executorKind: "aerie"` reaches the router and throws a message
   naming the removal, and the coordinator settles it terminally as `failed`
   rather than retrying. **The message text is part of the assertion, not just the
   throw.** The unsound alternative §6 rejects — narrow the union, delete the arm
   — still throws: the row falls into `default` and produces
   `coding task executor kind aerie is unrecognized`. An assertion that something
   throws passes either way, so only the wording distinguishes a deliberate
   removal from a value the type system has been told is impossible. This is D8
   and it is the only thing standing between a historical row and a silent hang.
2. `resolvePaths` ignores `VOXLOOM_CODING_EXECUTOR=aerie` without throwing (§8
   rule 1).
3. Doctor's report has no `aerieContractCompatible` key, and `codingExecutor`
   carries neither `codingResultContractDigest` nor `resumableTaskCount`. The
   second half pins the retirement of a historical diagnostic: per §7 the field
   could still count a pre-upgrade row left in `waiting`, so it is not a number
   that can never move — it is one whose only possible movement describes a
   database that predates the change. Without the assertion nothing else in the
   suite would notice it surviving.
4. `codingInstructions` produces the limit-aware instruction set for a `runtime`
   task, asserted on the constraints it emits, so deleting the aerie branch
   cannot silently flatten them.
5. **The cancelling case from §10.** A historical `aerie` row whose task is
   cancelling does not settle on the first attempt: it requeues until the attempt
   threshold. This is the row an earlier draft of §10 got wrong by claiming an
   unconditional immediate failure, and without a test the corrected claim is
   just prose. The fixture must be built carefully or it tests the wrong path:
   it needs an existing `parentRuntimeRunId`, because without one the task
   settles as `cancelled` at `task-execution-coordinator.ts:110-126` before the
   router is ever reached, and it needs a stated starting attempt counter,
   because `MAX_EXECUTION_ATTEMPTS` is a lifetime total that `registry.ts:4142`
   increments rather than five fresh attempts. Assert the counter reaches the
   threshold and the terminal status is `failed`.
6. **The immediate-cancel case, as its own test.** The same historical row with
   no `parentRuntimeRunId` settles as `cancelled` without reaching the router.
   This is the path test 5's fixture deliberately avoids, and pinning it
   separately is what stops the two from being conflated — a fixture missing the
   parent run id passes test 6's assertion while silently never exercising
   test 5's.
7. **`CodingTerminalDecision` survives relocation.** Both keepers —
   `task-execution-coordinator.ts` and `coding-command-service.ts` — still
   compile and still construct a terminal decision through their
   `canonicalDigest` fallbacks for a runtime task. `bun run typecheck` carries
   most of this, but a runtime assertion that a completed runtime task still
   produces a terminal command with a digest is what stops the relocation from
   silently dropping the fallback.
8. **Receipt recording is unchanged for a runtime task.** Deleting
   `activationAttention` removes a suppression branch at `task-runner.ts:400`
   that could never fire; the test pins that a runtime task's receipt is still
   recorded, so the deletion cannot be "fixed" by removing the recording too.
9. **Identity follows status, in both report shapes.** A remote-only
   installation reports `codingExecutor.status === "unused"` **and**
   `identity === ""` — through `AppHost.readiness`, which the committed
   `tests/cli.test.ts` assertion already covers, and through
   `inspectAerieReadiness`, which §7 now unifies on the same rule instead of
   returning `"runtime"` unconditionally. It is listed here because §5
   explicitly forbids the shortcut that would break the first and §7 changes the
   second.

There is deliberately **no test** for the compiler half of §6's decision, and
writing one would be this spec's own version of a vacuous assertion. Narrowing
`CodingTaskRecord["executorKind"]` to `"runtime" | "qca"` *and* deleting the
`case "aerie":` arm typechecks cleanly, because `satisfies never` is satisfied
once the union no longer contains the value. Nothing observable distinguishes
that from the sound shape except the message a historical row produces, which is
what test 1 asserts.

**Mutation testing** after implementation, one row at a time, each restored with
`cp` and verified with `diff -q` and an empty `git status --porcelain`. At
minimum: restore the `case "aerie":` throw to the old "unavailable" wording and
confirm test 1 fails on the message; **narrow `executorKind` to
`"runtime" | "qca"` and delete the arm together, confirm `bun run typecheck`
passes** — that is the point of the row, since a clean typecheck here is what
makes test 1's message assertion load-bearing rather than decorative — and confirm
test 1 fails; re-add `value.code === "aerie_retryable"` and confirm nothing
catches it, which is the expected result and the reason the clause is deleted
rather than kept; and delete the `resolvePaths` ignore rule in favour of a throw
and confirm test 2 catches it.

**Gates:** `bun test`, `bun run typecheck`, `bun run compile`,
`bun run smoke:compiled`, then `./dist/voxloom --json version` reporting the
current HEAD with `sourceDirty` and `runtimeDirty` both false. Gate 4 needs both
this tree and `../flyclaw-runtime` clean; this design touches neither the sibling
nor `../aerie`.

---

## 13. Out of scope

- **The coding-pack dependency on `../aerie`.** `src/runtime/coding-pack-assets.ts`
  imports eight files (~21 KB) from `../aerie/agent-packs/aerie.coding/` with
  `with { type: "file" }`. They are embedded into the compiled binary — verified:
  `flyclaw.agent-pack.v1` and a distinctive `prompts/task.md` line are both
  present in `dist/voxloom` — so the runtime does not need the sibling, but
  `bun run compile` and `bun test` do. **This design does not remove that
  dependency, and after it lands VoxLoom still cannot build without `../aerie`
  present.** That is a separate spec.
- **Renaming anything** (D5). One case is a hard constraint rather than a
  preference: the `aerie-terminal:` prefix in the durable `commandId` strings at
  `src/coding/task-runner.ts:206-227` is a **persisted idempotency key**. The
  runtime path emits those ids today, they are stored against attempts, and
  renaming the prefix would break replay matching for every in-flight and
  historical attempt. It stays `aerie-terminal:` permanently, or it changes only
  as part of a migration that rewrites the stored ids — which is a different and
  much larger proposal than a rename.
- **Rewriting historical documents.** The specs, plans and verification receipts
  under `docs/superpowers/` and `docs/verification/` that describe the aerie
  executor — including
  `docs/superpowers/specs/2026-09-04-console-qca-agent-authoring-design.md:373`
  and its plan at `:424`, `:434`, `:439` — are evidence of what was true when
  they were written. They get marked superseded where a reader might mistake
  them for current implementation instructions; they are not edited to describe
  a present that never existed. The `docs/verification/` receipts in particular
  record agent-core inventory digests and executable hashes, not the coding-result
  contract digest, so nothing in them is invalidated by D3.
- **`src/coding/coding-event-repair.ts`.** It filters persisted
  `operator.activation_resend` events at `:291` and carries a legacy-audit
  recovery path at `:355`. It is a reader of history, not a producer, and §10
  depends on it staying.
- **Deleting `~/.voxloom/aerie/`** from any user's data directory.
- **Narrowing the CHECK constraints** (§9).
- **`src/knowledge/knowloom-runtime.ts`'s surviving helpers**, the four
  `runtime-host.ts` imports, which are unrelated to the executor.
- **The `aerie-tui` binary itself**, which is installed outside this repository
  and is not this design's business once nothing invokes it.
