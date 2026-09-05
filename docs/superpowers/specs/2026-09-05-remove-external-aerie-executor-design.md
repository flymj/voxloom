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
2. **Its startup probe is a crash-loop generator.** `src/app.ts:481-493` makes
   the strict Aerie probe mandatory whenever any enabled Agent carries the
   `coding` pack, and throws at startup when the probe is not ready. On
   2026-09-04 that restarted the local serve 24 times. The predicate was fixed
   to exclude remote Agents (`394a7e3`, `22baa2d`), which removed the trigger
   that fired — but the mechanism, a hard startup throw gated on an external
   binary answering three probes, is still there and still fires for any
   installation with a local coding Agent and no working `aerie`.
3. **Both local deployments already run `"runtime"`.** The launchd plists set
   `VOXLOOM_CODING_EXECUTOR=runtime`, so the aerie arm is dead code in
   production and only alive in tests.

Deleting it removes roughly 2,000 lines of source, 1,300 lines of tests, a
startup failure mode, and a second answer to "how does a coding task run".

---

## 2. Decisions

**D1 — Delete the executor, keep the `executor_kind` value.** The
`"aerie"` arm of `CodingTaskExecutorRouter` goes, and so does everything that
builds it. But `"aerie"` stays a legal value of
`CodingTaskRecord["executorKind"]`, and the router keeps an explicit
`case "aerie":` that throws. Rationale in §6: this is forced by the type, not a
choice, once D8 is settled.

**D2 — No schema migration.** `WORKSPACE_SCHEMA_VERSION` stays 17. The five
`executor_kind` CHECK constraints keep admitting `'aerie'`. Rationale in §9.

**D3 — Delete `AerieCodingResultV1` and everything typed by it.** No surviving
path populates `CodingTaskExecutionOutcome.codingResult`, so the field, the
mapper, the contract module, the JSON schema and doctor's digest gate all go.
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
rewrite and no compatibility shim. Rationale and the exact path in §10.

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

**Tests (1,267 lines):**

| file | lines |
|---|---|
| `tests/aerie-coding-runtime.test.ts` | 711 |
| `tests/aerie-cli-protocol.test.ts` | 249 |
| `tests/aerie-process-port.test.ts` | 161 |
| `tests/aerie-coding-result-contract.test.ts` | 66 — deleted under D3 |
| `tests/aerie-result-mapper.test.ts` | 65 |
| `tests/fixtures/aerie-lease-worker.ts` | 15 |

`tests/aerie-readiness.test.ts` (157) is **edited**, not deleted: two of its
three cases already assert the `runtime` branch and survive.

---

## 5. Surgery inventory: partial edits

Line numbers verified at `56ec200`. Each entry is a site that a mechanical
"delete `src/aerie/`" would leave behind as an orphan — code that still compiles
and never fires.

**`src/app.ts`** (794 lines, 44 `erie` hits)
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
- `:481-493` the startup block: `codingConfigured` stays (D7 narrows its use),
  `unfinishedAerieTasks` / `aerieRequired` / `shouldCreateAerie` /
  `inspectAerieReadiness(…, {requireAerie: true})` / the `throw` all go.
- `:494-503` `aerieRuntime` / `aerieIdentity` / `executorIdentity` — collapse to
  the runtime identity.
- `:507-511` `readiness.codingExecutor` — keep, simplified per §7.
- `:543-553` the router construction loses its `aerie` binding.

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
defined in this keeper file and imported by `task-service.ts:39`, but its only
*producers* are `aerie-coding-runtime.ts:319` and `:333`, which set it as an
`errorText`. With both deleted and the consumer gone, the constant has no
producer and no consumer: delete it. **This is the sharpest orphan in the
inventory** — it lives in a keeper file, is imported by a keeper file, and a
mechanical deletion of `src/aerie/` leaves it looking used.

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

**`deploy/launchd/install.sh`** — `CODING_EXECUTOR="${VOXLOOM_CODING_EXECUTOR:-aerie}"`
and its `aerie`/`runtime` validation, the `VOXLOOM_AERIE_BINARY` plist key, and
the `$(xml_escape "$CODING_EXECUTOR")` interpolation. **Note the default is still
`aerie`**, so a fresh install today selects the executor this design deletes.

**`scripts/deploy-remote.sh`** — the aerie build, stage, rollback and doctor
gates, and the assertions in `tests/deploy-script.test.ts:12-36` that pin them.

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
  tasks. Once no task can be recorded against that executor, it is permanently
  zero — the same dead weight as the nine empty fields above, and keeping it
  would leave doctor reporting a number that can never move.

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
true and the gate can never fire. `AERIE_CODING_RESULT_V1_DIGEST`'s import
(`:18`) and re-export (`:19`) go with it.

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

`executor_kind` carries a CHECK constraint in five places:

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

---

## 10. Failure handling

| situation | behaviour |
|---|---|
| a historical `aerie` row is claimed for execution | `executor-router.ts` throws `coding task <id> recorded the removed Aerie executor and cannot run`. `task-execution-coordinator.ts:472` catches it, `isRetryableExecutionError` returns false for a plain `Error` with no `code` and no `retryable` flag, and the task settles terminally as `failed`. **A failure path, not a resume path** — this is D8 and it is deliberate: the work was mid-flight on a binary that no longer exists, and inventing a continuation would attribute its result to an executor that did not produce it. |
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

**Deleted with their subjects:** the six test files in §4, plus the
`aerieRepositoryId` / `canonicalAerieDataDir` / `persistAerieKnowloomMcp` cases
in `tests/knowloom-runtime.test.ts`.

**Edited:** `tests/coding-task.test.ts` (roughly ten `executorKind: "aerie"`
fixtures, and `:4469` which uses `code: "aerie_retryable"` as a retryable-error
fixture — that fixture must switch to `retryable: true`, which is the clause
that survives), `tests/doctor.test.ts`, `tests/cli.test.ts`,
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
   second half is what stops the permanently-zero field from being left behind:
   it is a number that can never move again, and nothing else in the suite would
   notice it surviving.
4. `codingInstructions` produces the limit-aware instruction set for a `runtime`
   task, asserted on the constraints it emits, so deleting the aerie branch
   cannot silently flatten them.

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
- **Renaming anything** (D5).
- **Deleting `~/.voxloom/aerie/`** from any user's data directory.
- **Narrowing the CHECK constraints** (§9).
- **`src/knowledge/knowloom-runtime.ts`'s surviving helpers**, the four
  `runtime-host.ts` imports, which are unrelated to the executor.
- **The `aerie-tui` binary itself**, which is installed outside this repository
  and is not this design's business once nothing invokes it.
