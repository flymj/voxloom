# Task-focused Console and Personal Tools Implementation Plan

> **For agentic workers:** Use `superpowers:subagent-driven-development` for bounded, non-overlapping implementation tasks. Apply TDD, independent review, and evidence-based completion. No agent may commit, push, mutate another agent's files, change global authentication, or run shared-tree mutations.

**Goal:** Complete the approved one-stop Agent/task workflows with real caller-owned a1/acode/DWS authorization and execution.

**Architecture:** Trusted platform control owns personal admissions, credentials and approval evidence. Each admission gets a dedicated uncredentialed personal Runtime process with a governed personal backend; fixed CLI processes execute only in the trusted parent under mandatory isolation. The UI composes owner-scoped editors without unloading a task and aggregates existing execution facts rather than adding another scheduler.

**Tech Stack:** TypeScript, Bun, SQLite, existing console DOM components, embedded Flyclaw Runtime, macOS Seatbelt and Linux Bubblewrap, pinned local a1/acode/DWS CLI adapters.

**Status:** In progress. Design revisions 3–5 and the scoped task/per-call, provider coordination, guardian, broker and Runtime recovery amendments have actual Grok review records. Scoped implementations have individual review/test evidence below; this is not integrated release approval. Parent supervision qualification, live authentication, broker/IPC wiring and end-to-end acceptance remain incomplete.

**Design:** `docs/superpowers/specs/2026-10-03-task-focused-console-personal-tools-design.md` (revision 5, including sections 5.2.1–5.2.2).

---

## Execution and ownership rules

- Preserve the existing uncommitted DingTalk binding implementation and unrelated sibling Runtime files. Record file ownership before dispatching implementation agents. Only the coordinating agent integrates and eventually commits.
- Do not change global CLI authentication/configuration, AGENTS.md, or live permission settings as a side effect. Feature activation requirements must be explicit and testable.
- Secrets remain outside all tool-readable user roots, Git workspaces, task requests, browser storage, arguments, and logs.
- Every code task follows RED -> GREEN -> focused regression. RED must be a meaningful missing-behavior failure, not a typo/import error. Test real SQLite and real subprocess isolation where relevant; provider/network effects use controlled fixtures until the person completes live authorization.
- Internal slices are implementation milestones only. Do not declare the feature complete until the complete account-to-task workflow and release requirements are checked.

## Cross-component contracts

The exact exported names below establish coordination boundaries. A change to them requires updating all consumers in the same integration step; do not leave compatibility branches with different meanings.

```ts
export type PersonalProvider = "a1" | "dws";
export type PersonalActionId =
  | "a1.workitem.get"
  | "a1.ci.run.get"
  | "acode.project.get"
  | "dws.doc.search"
  | "dws.doc.fetch"
  | "dws.todo.self.create";

export interface PersonalExternalIdentity {
  subjectId: string;
  displayName: string;
  organizationId: string | null;
}

export interface PersonalAccountView {
  provider: PersonalProvider;
  generation: number;
  state: "not_connected" | "connected" | "expired" | "revoking" | "unsupported";
  identity: PersonalExternalIdentity | null;
  checkedAt: number | null;
  capabilities: Array<{ id: "a1" | "acode" | "dws"; ready: boolean; reason: string | null }>;
}

export interface PersonalRuntimeBinding {
  admissionRef: string;
}

// Parent ledger only; never serialize this tuple as the model-side binding.
export interface PersonalRuntimeAssignment {
  runtimeRunId: string;
  executionRunId: string;
  processGeneration: number;
}

// Available before the broker claims a tool attempt. Never fabricate a lease here.
export interface PersonalAuthorizationContext {
  runtimeRunId: string;
  executionRunId: string;
  callId: string;
  /** Unix milliseconds, clamped once at admission and preserved across waits. */
  deadlineAt: number | null;
  signal: AbortSignal;
}

// Dispatch-only fields exist after the broker claims the canonical tool attempt.
export interface PersonalInvocationContext extends PersonalAuthorizationContext {
  attemptId: string;
  leaseGeneration: number;
  cancellationRevision: number;
}

export type PersonalAuthorityDecision =
  | { status: "allow"; proofDigest: string }
  | { status: "wait"; reason: "account" | "approval"; waitRef: string }
  | { status: "deny"; code: string };
```

`runtimeRunId` and `executionRunId` are different Runtime identities. Never substitute the coding task ID for the outer run ID. The IPC connection and its process generation are captured by the parent, not supplied as mutable model/worker arguments. No contract above carries credential values or auth filesystem paths.

## Task 1: Parent-private control store and action catalog

**Files**
- Create `src/accounts/personal-tools/model.ts`, `control-store.ts`, `actions.ts`.
- Create `tests/personal-control-store.test.ts`, `tests/personal-actions.test.ts`.
- Do not add personal account/task factories to worker `AccountStore` or `Registry.accounts()`.

- [ ] Write a real-SQLite fixture with two platform users and a private control path outside both user roots. Assert that opening the store with a user/chat root is rejected before schema creation.
- [ ] Write RED tests for account generation monotonicity, candidate activation, source-message idempotency, distinct Agent mentions, caller-private retrieval, cross-account denial, exact approval consumption, and revoke-before-delete state.
- [ ] Implement the parent-only store with bounded strict record validation and immediate transactions for mutation decisions. Preserve immutable source/caller/Agent references. Runtime execution status is a projection, not a second mutable task state.
- [ ] Separate task admission (input, frozen policy/catalog, provider identity pins, Runtime assignment) from per-call operations keyed by request and call ID. Cover a1 read then DWS approved todo within the same request; do not keep a single task-wide action/provider column.
- [ ] Add first-bind and same-identity-only revalidation CAS, provider-scoped revoke guards, exact per-operation approvals, and atomic one-shot release for reads and writes. Reject different identities, stale assignment/catalog, changed call arguments, duplicate release and consumed-approval revival. Release is an authority fence, never an execution outcome.
- [ ] Define the six reviewed action descriptors with strict business argument schemas and fixed argv builders. Disallow unknown flags, authentication/config/profile/executable/environment overrides and implicit files.
- [ ] Test all command arguments, including leading dashes, separators, control characters, excessive sizes, arbitrary URLs, unknown action IDs and unknown fields. Confirm that CLI exit zero alone is not treated as success.
- [ ] Run `bun test tests/personal-control-store.test.ts tests/personal-actions.test.ts` and the existing account binding tests.

A source replay must return the same request ID:

```ts
expect(second.requestId).toBe(first.requestId);
expect(second.inputDigest).toBe(first.inputDigest);
expect(store.requestsForSource(sourceKey)).toHaveLength(1);
expect(() => store.readRequest(otherUserId, first.requestId)).toThrow("not_found");
```

The test helpers are local fixtures, not production methods exposed for arbitrary database inspection.

## Task 2: Isolation and parent-owned process execution

**Files**
- Create `src/accounts/personal-tools/isolation.ts`, `process-host.ts`.
- Create `tests/personal-isolation.test.ts`, `tests/personal-process-host.test.ts`.
- Modify sibling `agent-core/src/agent-run/process-control.ts` only to support explicit full environment replacement and verified cleanup semantics needed by the personal path; preserve legacy defaults.
- Extend sibling `agent-core/src/agent-run/process-control.test.ts` or its current focused process-control test entry.

- [ ] Write RED tests with canary files in another user root, platform control root, fake machine-auth directories and an approved temporary directory. Verify expected allow/deny behavior in actual OS subprocesses, not only string comparison of sandbox profiles.
- [ ] Implement separate no-secret model-worker and credential-consumer sandbox profiles. Enforce exact executable and runtime mounts, reject symlink/hardlink/path substitution, and do not inherit parent IPC descriptors or ambient credential variables.
- [ ] Construct the complete child environment from a whitelist. Personal CLI cwd is a new empty private temporary directory; arbitrary caller cwd is rejected.
- [ ] Use Runtime process supervision for start/wait/terminate. Clamp deadlines, require foreground operation, and retain a credential lease until the entire owned process group is confirmed gone.
- [ ] Test stdout/stderr bounds, split secrets across chunks, startup failure, timeout, SIGTERM refusal, cancellation, lost parent connection and unknown cleanup. Do not label an unconfirmed cleanup as successful revocation.
- [ ] Add feature-readiness tests proving that same-UID unrestricted model shell prevents personal credential enrollment/use. Do not silently toggle the existing global sandbox option.
- [ ] Run the focused process/isolation tests on the available host; mark unsupported-platform checks explicitly instead of returning success.

## Task 3: a1/acode and DWS authorization adapters

**Files**
- Create `src/accounts/personal-tools/auth-sessions.ts`, `a1-auth.ts`, `dws-auth.ts`, `credential-files.ts`.
- Create `tests/personal-auth-sessions.test.ts`, `tests/personal-a1-auth.test.ts`, `tests/personal-dws-auth.test.ts`.

- [ ] Write RED protocol tests from observed pre-authorization output and safe fixtures: a1 PKCE loopback callback, DWS text device output, negative no-auth JSON, bounded unknown output.
- [ ] Implement one active candidate session per user/provider. Keep original a1 listener and PKCE process; callback acceptance validates exact owner, state, port/path, expiry and single consumption, then reconstructs the stored local request with redirect following disabled.
- [ ] Implement DWS device-session parsing and isolated configuration/file-DEK storage. Require an explicit unambiguous organization/profile before activation.
- [ ] Implement public identity validation, a1 and acode independent readiness checks, generation promotion, reconnect rollback, cross-process serialized refresh and durable revocation. Never import the operator's existing auth state.
- [ ] Test expired/stale/duplicate callback, same user reconnect, different external identity, concurrent refresh, cancelled session, process death, late results, code/token redaction and revoked generation reuse.
- [ ] Execute safe negative conformance with no personal credential. a1 machine-NCS fallback must be refused, and DWS `authenticated:false` must remain not connected even with exit code zero.
- [ ] After the UI exists, perform human-authorized live login/readiness/refresh checks. Keep connected adapters unavailable until their actual identity/result schema is verified; do not fabricate a provider response to satisfy this gate.

## Task 4: Personal Runtime profile, governed backend and approval waits

**Sibling Runtime files**
- Create `agent-core/src/in-process/personal-execution.ts` and focused interface tests.
- Create `agent-core/src/tool-execution/personal-backend.ts` and tests.
- Modify `agent-core/src/in-process/index.ts`, `src/agent-run/capability-profiles.ts`, `src/agent-run/governed-assembly.ts` and the specific profile/run-admission validators.
- Modify `src/tool-execution/broker.ts`, `governance.ts`, and cancellation/wait continuation integration only at personal-descriptor branches.
- Extend broker journal, process-control, run resume, and capability exposure tests.

- [ ] Register a host-owned `personalExecution` port with `bindRun`, `authorize` and async execution-event methods. The dispatch binding contains only `admissionRef`; parent transport owns connection/process identity.
- [ ] Write RED tests where the model tries to supply a user, credentials, another admission, another run or a reused call ID with different arguments. All must reject before spawn.
- [ ] Add the narrow personal profile and catalog. Do not call ordinary file/shell/skill/plugin registration and do not expose child profiles or inherited grants.
- [ ] Route execution through the governed backend, not `extra_handler`. Add personal authorization checks before every generic read/none/host-user/session-grant/full-access/checkpoint-auto shortcut. The parent revalidates the same exact operation immediately before spawn.
- [ ] Add purpose-bound pending account/approval lifecycle events and same-call resume semantics. Do not reuse repository `ApprovalContinuationStore` or double-finish a call in control projection and broker. A `wait` returned by the backend's final pre-effect authority check also needs a native, nonterminal broker path: it must not become a fake failed business outcome. `executeBackendAsync` preserves `ToolExecutionError` subclasses before any terminal event; a narrowly branded pre-effect wait can use that seam. The broker must retire only the unstarted attempt without incrementing user cancellation, retain the original call/arguments, and resume under fresh authority. This integration is still pending and must be reviewed before enabling execution.
- [ ] Preserve outer-run and execution-task identity distinctions. Connect cancellation signals to parent IPC and process supervision. Keep one canonical journal/terminal state and a truthful unknown outcome when external completion cannot be confirmed. `BackendToolRequest.binding` contains the suffix after the backend namespace (`personal_tools.execute`), while descriptor `backend_binding` contains the full `personal-execution:personal_tools.execute`; do not conflate them.
- [ ] Test authorization before replay disclosure, input-digest conflict, duplicate approved execution, cancelled/revoked waits, restart reconciliation, unconfirmed cleanup and secrets absent from prepared calls/journal/events.
- [ ] Run focused Runtime tests plus `bun run typecheck`; run Aerie wire-contract verification for modified shared interfaces when its checkout is available.

## Task 5: Platform-only service/API and dedicated Runtime worker

**Files**
- Create `src/accounts/personal-tools/service.ts`, `http.ts`, `runtime-worker.ts`, `runtime-manager.ts`, `ipc.ts`.
- Modify `src/admin/console-server.ts` to mount personal routes in the trusted platform host before both `accounts.auth.handle(request)` and tenant proxying. The existing `AccountHttp.handle` owns all `/api/auth/v1/*` paths and otherwise returns 404, so mounting only before the proxy is too late.
- Add the fixed personal-worker CLI entry in the existing command/worker entry layer.
- Create `tests/personal-http.test.ts`, `tests/personal-runtime-ipc.test.ts`, `tests/personal-runtime-integration.test.ts`.

- [ ] Write RED HTTP tests for the section 8.1 routes, cookie/Origin/account epoch, operator/chat bearer rejection, caller-private request reads and generic missing/foreign errors.
- [ ] Compose one parent authority/credential owner. Do not instantiate personal services in arbitrary tenant consoles or derive their database from worker `Registry.accounts()`.
- [ ] Bind one active admission to one personal Runtime process/IPC generation. Reject another run on that connection, old process responses, arbitrary message methods and caller-selected owner/path fields.
- [ ] Wire fixed operation events to the Runtime host port. Only the trusted parent sees CLI auth files and private environment. Keep parent runtime and CLI process cleanup bounded.
- [ ] Route model requests through the dedicated worker's parent IPC-backed `ModelGateway.astream`, not a local network exception or model API key in the worker. `InProcessRuntimeOptions.modelGateway` is the existing injection seam; one Runtime host per dedicated process avoids its process-wide gateway seam crossing callers. Parent policy pins the model binding and strips unsupported request options.
- [ ] Implement idempotent create/resume/cancel and exact caller approval endpoints. GET account status is cached public metadata; explicit check performs refresh-sensitive work.
- [ ] Test same-Agent A/B concurrent requests all the way through Runtime and distinct synthetic credential-consuming subprocesses. Verify the returned identities differ as expected and are not copied into the wrong task.
- [ ] Keep live external authentication/result tests separately identified; a synthetic identity test must not be described as a real a1/DWS account check.

## Task 6: Trusted DingTalk intake and group-facing task facade

**Files**
- Create `src/accounts/personal-tools/dingtalk-intake.ts` and source-admission coordinator.
- Modify `src/app.ts`, `src/channels/dingtalk/adapter.ts`, `src/chat/http.ts`, `src/chat/store.ts`, `src/channels/chat/run-context.ts`, `src/dispatch/dispatcher.ts` at the reviewed source-routing boundaries.
- Create `tests/personal-source-admission.test.ts`, `tests/personal-group-audience.test.ts`.

- [ ] Keep authenticated personal-task source collection outside the model-bearing worker. Write RED tests showing a forged worker-local connection or initiator record cannot create a parent admission.
- [ ] Resolve exact DingTalk source identity from the trusted configured application and callback namespace, or retain an expiring unclaimed source until the same person verifies their identity. Never substitute Agent/connection owner.
- [ ] Enforce source-message plus Agent uniqueness and canonical input digest. Redelivery and lease recovery reuse the same request; multiple explicitly mentioned Agents get separate scoped admissions.
- [ ] Validate proposed personal actions against the parent catalog and policy. Once routed, do not also launch the broad group-facing tool run. Ordinary unrelated conversation keeps its existing behavior and `chatIsolation` constraints.
- [ ] Send safe host status/private links only. Personal document/body results never enter the group model prompt, shared room message, memory, notification body or Agent-owner registry.
- [ ] Test unbound sender, identity claim race, disabled user, Agent rebind, forged action/approval, duplicate messages, stale grants, private-link access by another group member, and normal conversation regression.
- [ ] Resolve the separately tracked live DingTalk transport failure before the real group acceptance scenario; do not bypass it with a fixture and report success.

## Task 7: Contextual editors and My account / private task UI

**Files**
- Create `src/admin/console/client/core/workflow.ts`, `ui/contextual-editor.ts`.
- Create `features/personal-account/index.ts`, `features/personal-tasks/index.ts` and focused view/model modules.
- Reuse the existing DingTalk identity-binding panel through a shared account-bound component.
- Modify `src/admin/console/client/app.ts`, route handling and feature context only for explicit workflow/deep-link support.
- Create corresponding `tests/console-client/` workflow, account, task, and routing tests.

- [ ] Write RED tests for always-visible My account entry, operator-mode explanation, real personal binding states, private task deep-link reload and same-account authorization return.
- [ ] Implement the shared overlay host without disposing the owning task/Agent feature. It returns cancelled or a public resource ID/revision, not credentials. Preserve normal form dirty/busy and unknown-outcome protections.
- [ ] Render actual not-connected/awaiting-user/verifying/connected/expired/revoking/unsupported states with clear recovery. a1 callback input and DWS device details stay owner-only and never enter local/session storage or navigation URLs.
- [ ] In task detail show the authenticated caller, selected external identity, required account, exact approval, progress and business receipt separately. A POST started is not a completed write.
- [ ] Test stale buttons, late results, back/forward, account switch, lost transport, cancelled dialogs, post-auth account generation changes and preserving unrelated drafts.
- [ ] Render the UI in a real browser at desktop and narrow widths using explicitly synthetic fixtures; test actual private HTTP separately. Live credentials must be entered only by the person, never browser automation.

## Task 8: One-stop Agent setup, resource reuse and navigation convergence

**Files**
- Create focused Agent workspace/setup modules under `features/agents/`.
- Extract reusable connection/destination/repository/knowledge/model editors from existing feature modules without duplicating mutation logic.
- Modify the existing shell's navigation and explicit old-route mapping.
- Add `tests/console-client/agent-workspace.test.ts`, setup-flow and route-migration coverage.

- [ ] Write RED tests for one host workflow from Agent -> permitted inbound robot -> health -> discovered destination -> scoped setup -> explicit real Agent test -> use.
- [ ] Use human labels and supplementary IDs; preserve personal ownership and distinguish inbound applications from outbound webhook robots. Duplicate application handling offers only permitted reuse/administration, never automatic cross-owner disable.
- [ ] Keep knowledge references Agent-wide and source management library-owned. Destination settings affect only the selected destination's supported scope. Missing resources are registered in an overlay and returned to the same task.
- [ ] Keep successful earlier steps when a later write/send fails. Re-read exact target revisions; never auto-replay an uncertain external send.
- [ ] Migrate every route in the design table, keep aggregate diagnostics subordinate, and show a recoverable unknown-route page rather than falling back to an Agent list.
- [ ] Test one-stop completion, partial failures at each write boundary, no cross-account draft recovery, and existing resource/Agent editor behavior.

## Task 9: Recurring personal reads and safe result projection

**Files**
- Modify `src/automation/scheduler.ts`, `src/automation/effects.ts`, routine storage/schema and console schedule editor through a distinct personal-read mode.
- Add `tests/personal-routines.test.ts` and console conversion tests.

- [ ] Add an explicit authenticated schedule-owner recurring-read descriptor. The descriptor contains reviewed action/resource scope, expected account identity and private audience, not credentials or an inherited write approval.
- [ ] Each new occurrence creates one fresh personal admission. A reclaimed lease or retry of that occurrence reuses its original key. Recheck current user/binding/identity and stop on revoke/change.
- [ ] Reject any external write action in scheduled mode even with old approvals/full access. Preserve legacy routine behavior outside the new mode.
- [ ] Provide task-result conversion with a review screen and prefilled context. Hide/disable conversion until the supported mode is actually available; never save an incapable mock schedule.
- [ ] Deliver private results only to the caller; optional group destinations receive safe status and a protected link.
- [ ] Test revoked/deleted users, refresh races, repeated occurrence delivery, lost acknowledgments and no content leakage through existing `resultText` effects.

## Task 10: External review, final validation and dual publication

- [ ] Re-read design coverage against implemented modules and tests. Record any unsupported CLI/host/live condition accurately; do not call a partial slice complete.
- [ ] Launch multiple actual Grok CLI reviewers in one parallel batch: caller/credential security, execution/lifecycle/replay, UI/workflow/ownership, and tests/release/migration. Provide exact scopes and evidence; no write access to the shared tree.
- [ ] Reproduce findings before fixing. Add regressions, run affected tests, and have the reviewer recheck the changed surface until no known blocking findings remain.
- [ ] Perform isolated-copy mutation checks for caller binding, generation revocation, approval bypass, private audience and unsafe environment inheritance. Verify unique mutation anchors, real behavior failures and restored positive controls. Never mutate the shared working tree during another test run.
- [ ] Run `bun install --frozen-lockfile`, `bun test`, `bun run typecheck`, `bun run console:check`, `bun run compile`, and `git diff --check`. Run Runtime's own focused/full checks for its changes.
- [ ] Stage only this feature and its already-related DingTalk binding changes after checking current status; preserve unrelated sibling/user changes. Create new commits, never amend or bypass hooks.
- [ ] Rebuild from the committed revisions and run `bun run verify`, including provenance-aware compiled smoke. Fix failures in new commits before publication; never bypass a dirty-source gate.
- [ ] Follow each repository's dual-remote instructions. For VoxLoom, push the master-line commit with explicit `HEAD:master`, cherry-pick the feature commits onto the separate Origin line, and push `HEAD:main`. Do not merge unrelated histories or publish one SHA to both lines. Use clean publication worktrees to avoid disturbing another session's changes.
- [ ] Verify both remotes contain the intended content. If Runtime publication requires another owner's rights, report the exact remaining gate and do not claim a complete dual submission.
- [ ] Only after permitted local deployment, verify actual served assets, API readiness, service process revision and human external-account acceptance. Restarting a binary is not the same as proving two real callers use their own provider identities.

## Implementation checkpoints (not release completion)

- Action preparation: six fixed business actions, 39 focused tests, independent specification and quality review passed. No provider output/identity conformance is claimed.
- Private control store v2 checkpoint: coordinator verified 104 focused tests including the action suite after the quality repairs. Actual Grok specification review `01a0ff55-23c9-7be3-bf3e-47bcde494fc7` passed, and quality reviewer `01a0ff61-dd35-7160-a909-ae5a3fe081b0` returned `QUALITY_PASS` after the defensive candidate-cancellation guard and consumed-approval coverage repairs. Isolated-copy task/provider deletion mutations each failed for the missing consumed row; restored positive controls passed and all five original file hashes were unchanged. Subsequent v3 provider-claim work is a new, not-yet-reviewed change and must not inherit this pass.
- Runtime process supervision: explicit replacement environment preserves legacy defaults; coordinator verified 48 focused process tests and Runtime typecheck. Both scoped review gates passed. Implemented in Runtime worktree `personal-process-isolation-20261003` on baseline `0c5e8ba8`; VoxLoom's isolated installed dependency is linked there for integration, with the prior installation retained. Release provenance must still resolve to the final committed sibling source before building. For this isolated layout, the existing `scripts/build.ts:58` supports the explicit `VOXLOOM_RUNTIME_SOURCE_ROOT=/Users/flymj/workspace/code-base/fly-family/flyclaw-runtime/.worktrees/personal-process-isolation-20261003` override, which still validates the Git root and installed/source file hashes; it does not bypass dirty-source smoke checks.
- Isolation preparation: an initial 18-test checkpoint passed both review gates, but subsequent native canaries demonstrated forked children could leave the owned process group. Both personal profiles now deny child creation; coordinator verified 21 tests including fork/vfork/posix_spawn/posix_spawnp EPERM with unsandboxed positive controls, detached leader identity and normal I/O. Fresh specification and quality reviews passed this no-fork slice. Linux still rejects before filesystem work. Reverse containment and provider compatibility remain unverified. Exact numeric loopback is unsupported; localhost listener tests permit callbacks but also wildcard binds, so strict listener containment is not certified. Parent-death supervision is being designed against actual Bun FD/exec probes and is not yet implemented.
- Contextual editor: coordinator verified 26 focused tests plus 35 existing form tests, and both scoped review gates passed. Actual in-app browser DOM checks covered native modal/dirty confirmation/save/reset, retained-node scrubbing and mounted parent drafts at 622x742, plus a 380x640 same-origin frame with no horizontal overflow. Screenshot capture failed because the browser surface was hidden; no visual screenshot approval is claimed. The temporary synthetic server was stopped. Shell/My account/task integration is still pending.
- Authorization protocol parsing: observed pre-login text and strict callback validation implemented, including DWS's two terminal line feeds. The malformed-row backtracking defect was repaired with linear ASCII-padding/delimiter parsing; independent specification and quality rechecks passed, with 40 focused tests and bounded adversarial probes. Success/identity/refresh responses remain unknown.
- Whole-tree regression: typecheck and console generation check passed. First full run reported 5054 pass / 9 fail; missing local `.qoder`, explicit KnowLoom source selection and stale generated CSS explained seven failures and were repaired/verified. The second full run, with `VOXLOOM_TEST_KNOWLOOM_SOURCE=/Users/flymj/workspace/code-base/fly-family/knowloom`, reported 5064 pass / 1 fail / 2 skip / 5 todo. The remaining existing skill-catalog aggregate-budget test reports source_changed only in the full suite; repeated standalone and predecessor-subset runs pass. Its root cause is under isolated-copy investigation, and security identity checks have not been weakened.
- Personal Runtime binding validation passed both review gates and 27 personal/remote focused tests. Adding the real personal ProfileId surfaced two legacy rank-map type errors; these are fixed by explicit generic min/max/floor rejection and legacy-only rank types, with 17 valid-fixture boundary tests and both review gates passed. The coordinator verified 54 combined personal binding/profile/boundary tests and Runtime typecheck at that checkpoint. A separate profile specification review found loss of own `__proto__` fields through the shared digest normalizer; a personal-only strict/lossless validation repair is in progress. Do not change legacy profile digests to fix that gap.
- Cross-process claim/start/revoke contracts received actual Grok `COORDINATION_PASS` in session `01a0ff63-c0b9-79f0-94cc-387bedbfe5da`. Store schema v3 and opaque claim/intent APIs are implemented. Coordinator independently verified the initial 140 tests, found disabled-candidate cleanup, unrelated-provider revision coupling, and first-start approval expiry gaps, then verified the repaired 149-test suite. Actual Grok v3 specification review is in progress; the prior v2 pass does not cover these changes. ProcessHost supervision/FD/positive-cleanup integration remains pending.
- My account is now a topbar-only route in both modes, owning the existing DingTalk/QCA/Exa/Brave controls. Settings retains models/runtime with a guarded account link; operator account view performs no personal reads. Coordinator independently verified 243 related tests after repairing stale Settings dialog rejection and rebuilt console assets. Specification review passed; quality review is in progress. Actual a1/DWS API-backed cards are not yet implemented, and no fake connected state was added.
- Fixed provider environment mapping is implemented with 22 tests and both scoped review gates passed. It sets a1 config/BUC selection, separately aligns acode's auth reader and a1 writer, and maps both DWS configuration and file-DEK roots. This is static binary/source conformance only, not a verified live login/refresh.
- DingTalk pre-connect diagnostics and truthful connected-state health are implemented using public SDK hooks only. Coordinator independently verified 96 diagnostic/binding tests; specification review passed and quality review is pending. No service was restarted or reconfigured; post-open errors and the actual live reconnect cause remain unverified.

Additional active checkpoints:

- Navigation convergence passed both review gates after correcting secondary-tab focus restoration and replacing a malformed delayed Routine fixture with a valid fixture plus positive control. Coordinator verified 183 focused navigation/account tests. Primary navigation is now Agents / Tasks / Resources with separate operator administration and topbar My account. Typed private task links still show an explicit unavailable placeholder; replacing that placeholder with the real parent-authorized task view is required before release.
- Native personal catalog/backend implementation is present. Coordinator verified 102 focused tests plus Runtime typecheck after correcting the actual broker binding suffix, privately branded pre-effect waits, terminal-less EOF cancellation/unknown handling, separate intent-envelope limits, and immutable error-code provenance. Specification recheck passed; quality review found iterator-result accessor handling outside the port-error boundary, and that repair is in progress. Broker pre-replay authorization, same-call wait/resume and native-personal receipt preservation remain unwired.
- Runtime's bounded `onOutput` observer is implemented and specification-reviewed for login challenge streaming. Coordinator's 61-test process run passed all 13 new tests but hit one existing 500 ms startup/readiness timeout in the reaping test; that test passed independently. Quality review and final combined rerun remain pending.
- Attempt status `not_executed` is added only to attempt parsing/terminal sets, not ToolResult/ToolCall terminals or generic status mappings. Coordinator verified 15 focused tests. Canonical evidence-based attempt retirement and broker wiring are not implemented yet.
- Parent-death guardian source probes verified direct FD0/FD3 reads/writes, same-group guardian inheritance, explicit dup2/closure, execve preserving PID/PGID/SID and excluding channel identities from the consumer, deliberate parent-channel EOF TERM/KILL, and normal exit. Actual Grok review `01a0ffde-16a4-7773-952c-7def434daafa` returned `GUARDIAN_PLAN_PASS` after clarifying minimal module graphs, atomic native/CLOEXEC handoff, continuous-clock deadlines and compiled canaries. Role modules and their dedicated package export are now being implemented; ProcessControl/Vox entry wiring and abrupt parent-death/compiled FD guarantees remain unverified.
- Actual Grok broker contract review `01a0ffe3-1466-7770-aa22-131d09b2b4b6` returned `BROKER_PLAN_PASS` after requiring explicit same-call resume CAS, attempt-only not_executed retirement and private receipt-disclosure guards in the same Runtime journal. Native evidence/governance code is implemented and independently tested, but its specification reviewer found stale same-context evidence and inherited backend identity classification gaps; repairs are in progress. Broker/harness/assembly/disclosure wiring remains absent.
- Parent HTTP controller and strict DTO contracts are implemented but unmounted, with mandatory service injection. Total static-error classification now rejects Proxy/code-accessor exceptions without reflecting or serializing them; specification recheck passed with 39 tests. Quality review found one capability-extra fixture already invalid by cardinality; its positive-control repair is in progress. This is not a real provider service.
- PersonalProcessHost now uses Runtime supervision with positive-wait-only cleanup, per-intent duplicate prevention and independent-provider concurrency. Coordinator verified 72 focused tests after fixing async termination rejection, malformed handle proof and lost cleanup proof under Runtime cache eviction. Both review gates passed that checkpoint. A host-only output-observer bridge for auth challenge parsing is being added as a separate change. Production readiness is still deliberately unimplemented; no credential execution is enabled.
- Feature-page contextual-editor host wiring is implemented and coordinator-verified after factory-failure and leave/open race repairs (138 focused tests, console checks). Both scoped review gates passed; captured open ports cannot survive failed construction or open a new editor during a leave transaction. Shared inbound connection editing passed both review gates after restoring live Workbench singleton validation across Resources refresh. Creation copy now matches the existing enabled-by-default backend without adding an enable/smoke call. Shared installation-editor extraction and Agent-flow wiring remain in progress.
- DWS negative conformance was rerun with the installed binary under a fresh empty auth generation, explicit config/keychain/file-DEK roots, no-fork Seatbelt and all network allows removed. `auth status --format json` exited 0 with `authenticated:false` and no stderr. No old credentials or login were used; this is negative startup evidence only.

### Latest integration checkpoint (supersedes earlier in-progress slice notes)

- Provider store v3 completed actual Grok specification and quality review. Schema v4 adds reserved Runtime ownership and verified-replacement CAS without changing logical run IDs or released operations; the coordinator verified 288 related tests at that checkpoint, and both scoped v4 reviews passed. This does not authorize crash recovery without authentic closure proof.
- Personal backend/governance, immutable evidence supersession/capacity/deadline handling, and exact late-wait attempt identity completed both review gates; the coordinator verified 157 related tests. The synchronous broker gate also completed both reviews after custom batch iteration, malformed identity values and callable-container repairs; the final reviewer ran 162 targeted tests. It rejects before replay, writes, hooks or any mixed-batch sibling effects. Canonical lifecycle review found mutable replay identity, a callback-after-final-pin-check race, and post-COMMIT observer semantics. The first two are fixed; a shared privately branded journal commit-outcome helper passed both reviews and 30 coordinator-run journal tests, and lifecycle post-notification state rechecks are being wired. Async broker/harness/assembly/IPC integration remains outstanding.
- ProcessHost's synchronous-void output bridge passed both scoped reviews and 114 coordinator-run tests. The HTTP controller passed both reviews and 39 focused tests but remains unmounted without a real service. Neither is a production credential readiness implementation.
- Guardian role-only implementation passed both reviews and 55 coordinator-run source/compiled/parent-death tests. Parent integration subsequently failed qualification: a 900 ms consumer sometimes returned cancelled early, and the GC test also observed early exit. A first 27-attempt helper probe did not reproduce it. A second 36-launch paired probe isolated the trigger in all three pairs: releasing previously joined child/helper graphs and forcing GC caused the current guardian's FD3 heartbeat write to fail with EPIPE, before any host termination request; retain-old controls reached their deadline. The coordinator read the persisted event sequence. The exact native close/finalizer mechanism is still unproven. A test-only explicit-descriptor transport experiment is next; permanently retaining old objects is not a fix. Bun 1.3.14 supervision remains rejected before spawn, and 26 skipped qualification tests are not successes.
- VoxLoom's minimal entry now dispatches reserved process roles before dynamically importing ordinary CLI/config/plugin code. Import/call failures and unexpected returns fail closed without error disclosure. Both scoped reviews passed; the coordinator verified ten entry-sentinel tests, server/console typecheck and console generation check. A prior 40-test run also included the existing CLI suite. Sentinel tests are loader-order evidence, not actual C/W or compiled-binary acceptance.
- The native FD3 paired probe removed the premature-teardown symptom: a parent-owned `pipe2(O_CLOEXEC|O_NONBLOCK)` control pipe passed as a numeric stdio descriptor, with no Node Readable wrapper, survived old-object release plus GC, while the Node-Readable arm reproduced FD3 EPIPE. SDK inspection established at-birth CLOEXEC facts, dup/dup2 CLOEXEC clearing, absent SOCK_CLOEXEC, macOS 27+ pipe2 availability and distinct Darwin pipe-end inodes. Residual gaps are explicit: FD0 remains a Node stdin writer with the same hazard class, compiled/parent-death requalification is pending, and the exact Node-arm finalizer mechanism is still unproven. A production transport slice implementing this behind fail-closed availability checks is in progress; it is not enabled or qualified yet.
- Commit closure order is now partly executed. Runtime branch `feat/personal-process-isolation-20261003` holds reviewed slices `5abcbc5a` (supervision roles/host/guard), `283e1d10` (journal committed-notification provenance), `a66d7eab` (personal profile/backend/governance core), `18422485` (canonical wait/retirement/committed-recovery lifecycle) and `de555b8c` (sync gate plus async broker admission/wait/resume/replay). VoxLoom branch `feat/personal-tools-20261003` holds `acd3d27` (role entry), `ae89f30` (design/plan docs), `7e7dafb` (DingTalk identity binding and diagnostics), `e0b3515` (console convergence), `a1197f4` (parent-private personal tool admissions/isolation prep) and `276ba04` (plan update). The native FD3 control transport passed specification review with quality repairs in progress; personal receipt disclosure guards passed implementation with a specification re-review in progress after F1-F4 fixes (classifier row-level facts only, emission/transcript redaction before write, run-store/wait_set coverage). Two disclosure seams remain deferred and documented: the document-domain agent loop has no journal resolver seam and is not a personal execution path, and run-advance consumes already-redacted harness events. No push has occurred: VoxLoom dual publication waits for the final integration gate, and Runtime's origin line remains owner-gated.
- The loopback communication probe disproved strict containment for both exact-port and dynamic-port Seatbelt localhost bind/inbound grants: a sandboxed wildcard listener acknowledged the same host's selected nonloopback IPv4 as well as loopback. Deny-default/bind-only and unsandboxed controls behaved as expected. Actual loopback-bound listeners worked, but that does not constrain a wildcard-binding CLI. No real OAuth, other host, or IPv6 nonloopback test occurred; the isolation builder was not broadened.
- My account, native profile corrections, DingTalk diagnostics and shared connection editing completed both scoped reviews. Agent workspace and shared installation editing also completed both review gates after invalid-Agent parent-control rendering and detached option/label scrubbing repairs. The coordinator verified 116 workspace/route tests and 120 installation/contextual tests, then regenerated console assets. External Chrome verification used only a read-only synthetic server: owned fixed targets, dirty Stay, denied-save preservation, no second binding request on retry, explicit fresh-state acceptance, capability switching, and a 1374px layout without horizontal overflow. The captured screenshot contains synthetic data only. The tab was closed and server stopped; fixture logout remained server-unconfirmed because all non-GET requests were deliberately rejected. No real credential, provider, Agent task or destination execution was performed. The complete console suite then reported 1715 pass / 8 fail; those failures are stale Settings/Library navigation actions and hash assertions, being migrated without weakening draft/upload/identity fences. Mobile and successful real-save acceptance remain outstanding.
- The full-suite skill-catalog budget failure is still unproven: a frozen diagnostic prefix of 135 files passed 2071 tests with one existing skip, including the budget test. No security guard was weakened. A failing instrumented run is still required before attributing a root cause.

No new personal-tool feature commit, dual publication, deployment, or live external-account completion has occurred. The original working tree and its services are separate from these isolated implementation changes.

### 2026-10-04 Console wiring checkpoint

This checkpoint connects supported persistence and owner views from the final prototype extension. It does not complete the personal execution workflow.

- The current prototype extension consists of `08-quick-start.html`, `09-participant.html` and `10-admin.html`. Original approved 01–07/05B files and their manifest fingerprints remain unchanged. The three additions retain the original typography, colors, panel/row density and action placement; their manifest status remains draft/synthetic rather than production acceptance.
- Task8a adds validated service portraits and public introduction fields to Agent creation/editing, schema 55→56 current/revision persistence and safe directory projections. Real browser acceptance saved portrait/tagline at mobile width, advanced v1→v2 and confirmed both after a full reload. Workspace content uses the existing padded editor panels (20px/22px/24px desktop; 16px mobile). This does not grant directory/group access or start an Agent.
- Task5a mounts the actual private service only in the parent Console before the account-auth catch-all. Enabled-account/owner checks, exact accessible Agent revision, host-derived source keys, immutable admissions and default missing-policy refusal remain enforced. Cached account/task reads and cancellation fences use the real private SQLite store. Runtime facts are absent, so task status remains unavailable. Host-configured root aliases are canonicalized only after the platform root is opened; direct Service/Store aliases and unsupported schemas still refuse.
- Task7a consumes the actual cached a1/acode/DWS states and owner task list/detail APIs. My tasks is the default task view while diagnostic aliases remain. Keys use the existing fixed 14-day chat-only issuance/list/revocation contract, with one-time display and uncertain-outcome locks. Account refreshes preserve integration drafts; stale/disposed/changed-account controls are scrubbed. Provider connection/verification, approval decisions and task execution remain visibly unavailable.
- Independent task reviews passed for all three slices; the workspace-padding and trusted-root regression fixes passed scoped re-review. Final source integration review found no actionable Critical/Important/Minor findings. Focused evidence: Task8a 173 passing tests; Task5a 212; Task7a 605; root regression 118 affected tests. Counts overlap and must not be added as a whole-suite total.
- Actual browser checks used temporary real account/tenant/private databases and localhost APIs. They covered saved profile reload, Key creation/close/revocation, working-account refresh with an unsaved integration draft, owner task deep-link reload and confirmed logout. Account/task document widths equal 1280/768/390 viewports; profile/workspace mobile checks also passed. These are synthetic-identity integration checks, not live provider login, task execution or business receipt evidence.
- The isolated VoxLoom checkout now installs a clean committed Runtime at `171e7225c42bc02b7aa9c71ab428cf73f761aa2e`; all 948 tracked package files match the installed dependency. Its temporary source checkout resolves the same locked dependency graph. This supersedes the earlier installed-link checkpoint. Original sibling Runtime changes and main Console prototype edits remain preserved.
- The first clean whole-tree run reported 5716 pass / 20 fail / 2 skip / 5 todo. Twelve stale current-schema assertions and one stale task-default assertion were reproduced, corrected without changing historical inputs or behavioral guards, and verified with 107 passing focused tests. The other seven environment failures were corrected by providing the existing test fixture directory, selecting the existing Python interpreter explicitly, and using the normal Runtime package dependency layout; all 21 affected real integration/deployment-fixture tests then passed. A fresh `bun run verify` remains required against a clean local VoxLoom snapshot; no dirty-source bypass, remote publication or deployment is claimed.

Remaining release gates include qualified ProcessHost parent supervision/whole-host isolation; observed live a1/acode/DWS identity/refresh contracts; supported Runtime assembly/broker/IPC and business results; trusted intake and retained group-request continuation; actual participant chat/group grants, preferences/Skill execution context; recurring personal read mode; live two-caller acceptance; and both-history submission. Completing these three prototype pages is not equivalent to completing Tasks 5–10.

## Final evidence record

The implementation report must distinguish: design reviewed; code implemented; synthetic integration verified; real external identity/refresh verified; real group intake verified; committed; pushed to both histories; and deployed. The number of tests is supporting evidence, not a substitute for the user's actual end-to-end outcome.
