# Tech debt register

Known, accepted gaps in the shipped product. Each entry states what is missing,
how the released build behaves instead, and the concrete next step. Entries are
added when a limitation is discovered and removed only when the next step lands.

Format: what is missing → what the shipped build does today → next step.

## Remote read-only operation surface (`read` / `collect`) and the `restricted_ro` attestation probe

The approved design
(`docs/superpowers/specs/2026-09-29-unified-execution-capability-remote-ops-design.md`,
lines 37, 131, 134, 191) puts `read` and `collect` in the first-phase tool
surface, and makes read-only smoothness depend on an attested `restricted_ro`
target: a probe vector of canary writes over every `pathScopes` root plus a
configuration digest, recorded through `TargetRegistry.recordAttestation`.

Neither half is implemented. The embedded Runtime registers exactly one remote
tool, `remote.exec`
(`flyclaw-runtime/agent-core/src/tool-execution/remote-exec-tools.ts:8,28,33,38-41`,
which also forbids any other remote descriptor), and preflight denies every call
whose grant ceiling is not `mutating`
(`.../remote-exec-preflight.ts:247`). `recordAttestation`
(`src/ops/target-registry.ts:163`) has no production caller at all — no HTTP
route, no CLI, no probe runner — so a `restricted_ro` target stays
`attestation_missing` forever and can never be selected for a grant.

Shipped behaviour: `OpsAdmin.choiceScope` refuses `read_only` and enumerates only
`exec` plus the host-side human actions, so no grant claims an operation nothing
can perform. The console dropped the read-only choice from both grant selects,
defaults new targets to `supervised`, and labels the `restricted_ro` option as
having no attestation channel in this release. Stored `read_only` choices still
parse, so a pending grant action written by an earlier build is refused when
answered rather than corrupting the row. Narrowing an existing grant still works
and still stops future calls, because it removes `exec`/`handle_cancel` and
lowers the ceiling.

Next step: implement `read` and `collect` with per-read backend containment;
implement the restricted-identity probe runner (canary write matrix plus config
digest) and mount `recordAttestation` on the ops API and a periodic schedule;
only then restore the read-only grant choice.

## An unconfirmed terminal does not revoke the grant

When the owner cancels a submission whose acceptance was never observed, the task
settles as `unconfirmed_execution` → `unknown_outcome`
(`src/ops/task-worker.ts`, `#endUnconfirmed`). The grant stays active until its
own expiry. If the Runtime accepts that submission late, the run can still
execute remotely inside the grant while the board no longer tracks it; the worker
reports `late_submission_untracked` instead of dropping the fact silently, but it
cannot bind or cancel the run because the reservation fence is closed.

Next step: give the worker a grant issuer (`operatorId` plus a surface that does
not claim to be the console) and revoke the task's grant inside the same
transaction that writes the unconfirmed terminal, with a grant audit record.

## One append-boundary window for credentials rotated mid-run

`RunLogStore` reads its secret set live — at run open, on every appended event,
and for metadata redaction (`src/runtime/run-log-store.ts`, `currentSecrets`).
The streaming redactor still covers only the set the run was opened with, because
it carries cross-chunk partial-prefix state and cannot be extended without losing
it; credentials added while a run is recording are masked by a stateless pass
over each drained chunk.

Residual: a NEW secret split across the exact append boundary where it was added
can leak its earlier bytes, which were written before that credential existed in
this process.

Next step: either let `RunLogRedactor` extend its literal set without discarding
partial-prefix state, or mask the whole current chunk conservatively when the set
grows and record that fact in the capture manifest.

## Read-only coding sessions still request write capability

`src/runtime/runtime-host.ts` (`codingTaskRequestedCapabilities`) requests
`["read","write"]` unconditionally, including for `requiresWrite=false` coding
tasks. The file carries a `KNOWN ACCEPTED LIMITATION (audit 2026-10-01)` comment:
there is no Plan-approval host, and `unattended_read_only` requires a bound
workspace, so tightening this parks read-only tasks instead of running them.

Next step: wire `execution_contract=unattended_read_only` for bound read-only
coding tasks, then request `["read"]` when `requiresWrite` is false.

## Gate B's refusal arm has no direct test

`run-advance.ts:2120` and `governed-assembly.ts:1736` throw the same message,
`remote execution admission changed or is unavailable`. The assembly arm (gate C)
is now pinned directly, including a foreign-task binding, a deleted binding,
`allow_delegation`, and missing host services
(`flyclaw-runtime/agent-core/src/rpc-server/host-capability-providers.test.ts`).
The advance arm (gate B) is only covered indirectly: a divergence would surface
as a pinned-catalog `tool_definition_mismatch`, not as its own assertion.

Next step: add one advance-side test that corrupts the persisted admission
binding with a raw `UPDATE journal_projections` (precedent:
`.../src/persistence/event-journal.test.ts:603`) and asserts gate B's own throw,
so the two gates are proven to fail independently.

## The two Runtime release lines drift and the shared origin worktree is often left dirty

`alibaba/master` and `origin/main` do not share history; commits reach the public
line by cherry-pick. Cherry-picks across the drift auto-merge into code that is
not byte-identical to the internal line (this happened in `governed-assembly.ts`
while publishing the gate C tests), and the long-lived `origin-publish` worktree
is frequently left with staged, uncommitted duplicates by concurrent sessions —
during this cycle it held a staged copy of a reading fix that `origin/main`
already carried as `621463fa`.

Next step: publish the Runtime to `origin` from a clean worktree created from
`origin/main` each time, verify with `typecheck` plus the touched test files in
that worktree, and remove it after the push. Periodically diff the two lines'
`agent-core/src` to catch un-published commits such as `57416c9e` /
`10fd4389` (`requiresPlanArtifact`), which spent time on only one line.
