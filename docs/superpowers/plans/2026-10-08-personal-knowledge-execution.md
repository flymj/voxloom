# Personal knowledge integration — execution record

Implementation base: VoxLoom `e1494c3`; Runtime `c2b4989`. Implements the
[approved plan](2026-10-07-personal-agent-knowledge.md). Memory review is a
separate assessment, not a claim that personal long-term memory is implemented.

## Credential lifetime

The user's KnowLoom credentials and account permissions remain long-lived,
account-owned resources. Users do not log in or approve knowledge access per
task. Every task automatically obtains a revocable executor credential for
the intersection of its Agent bindings and the initiating user's access.
The parent proxy uses the user's upstream credentials; the executor never
receives those credentials. A follow-up task automatically obtains a fresh
credential while the bindings and user permissions remain valid. Retiring an
old task credential does not unlink the account or remove Agent bindings.

## Implementation and review

- M1: reuse the existing scope proxy and source resolver; resolve owner-local
  bindings against the caller's existing provisioned access, never the owner's
  bearer. Recheck live Agent access, membership, binding and source identity.
- M2: authenticated executor dispatch carries the scoped MCP grant separately
  from model-controlled input. Native Runtime MCP inventory/scope supplies
  tools, parameters and results. Replies retain their original grant;
  subsequent tasks automatically resolve current permissions again.
- M3: protect channel output before knowledge content enters model context;
  persist request protection so session reset and restart cannot declassify a
  queued result. Retire proxy access on completion, cancellation and link loss;
  clear the executor MCP bearer without affecting another active grant.
- Independent review caught and fixed missing live shared-Agent revocation
  and a reset-before-delivery disclosure path. Compatibility diagnostics and
  cleanup-error retirement were also reviewed. No actual channel messages sent.

RED evidence: the original service silently completed tasks after dropping KB
bindings; `protectKnowledge` and executor preparation did not exist. Regressions
were run against those paths before implementation. Real executor tests use a
real child process, Runtime and native MCP transport, with local fixture LLM and
KnowLoom upstreams; they do not represent acceptance against a user's live KB.

## Remaining limits

- In-flight authorization fencing conservatively fingerprints registry/WAL
  generations. An unrelated registry write during an upstream request can
  reject that response. A later MCP call can retry; do not weaken this to a
  value-only snapshot, which misses remove/restore changes. A dedicated
  authorization generation is a later improvement.
- Executor restart does not restore an old task grant. The task fails closed;
  a new task resolves the user's persistent credentials and bindings again.
- A user-selected live KB/question is still required for real-content acceptance.
  No KnowLoom service was started or external memory product installed here.

## Validation (2026-10-08)

- Frozen dependency install: passed.
- Parent grants + executor validation/persisted cleanup: **42 passed**.
- Real executor knowledge cases after final service changes: **8 passed**,
  including web/channel entry, native search/read/citation, automatic access on
  the next task, removing bindings, reply, cancellation, cleanup failure and
  execution-boundary loss.
- Channel coordinator/ledger/delivery privacy: **111 passed**, including reset,
  restart, inherited context and a reset racing task admission.
- Executor link compatibility: **40 passed**; channel error copy: **7 passed**.
- Existing scope/federation/provisioner regressions and Runtime scope checks
  passed in the combined focused run. That run initially had two failures
  (historical slot-count assertion and inherited context protection); both
  were corrected and independently rerun in the suites above.
- Server and console typechecks and `git diff --check`: passed.
- Compilation passed. **Compiled smoke did not pass**: a fresh executable
  failed before application startup. A sampled child remained at `_dyld_start`;
  a separate one-line Bun-compiled probe also failed, despite a valid signature,
  while the existing main-checkout binary ran. This isolates a fresh-artifact
  startup problem from knowledge logic, but does not establish its OS cause.
- Full `bun run verify` was attempted: **2,998 tests passed and 80 failed before
  the test process was killed (exit 137)**. Failures included process-supervision
  and publish fixtures, compiled startup, and cascading active-Runtime conflicts;
  it also loaded intermediate versions of two newly added tests that were later
  fixed and rerun above. This is not a green full-suite result. Compile/typecheck
  were run separately because `verify` could not advance past tests.

Logs were captured under `/private/tmp/kb-*` and
`/private/tmp/voxloom-privacy-complete-final.log`; they are local diagnostic
artifacts, not repository fixtures. Current running services were not replaced
with the unverified compiled artifact. Live-content acceptance remains pending.
