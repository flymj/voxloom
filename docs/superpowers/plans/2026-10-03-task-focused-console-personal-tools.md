# Task-focused Console and Personal Tools Implementation Plan

> **For agentic workers:** Use `superpowers:subagent-driven-development` for bounded, non-overlapping implementation tasks. Apply TDD, independent review, and evidence-based completion. No agent may commit, push, mutate another agent's files, change global authentication, or run shared-tree mutations.

**Goal:** Complete the approved one-stop Agent/task workflows with real caller-owned a1/acode/DWS authorization and execution.

**Architecture:** Trusted platform control owns personal admissions, credentials and approval evidence. Each admission gets a dedicated uncredentialed personal Runtime process with a governed personal backend; fixed CLI processes execute only in the trusted parent under mandatory isolation. The UI composes owner-scoped editors without unloading a task and aggregates existing execution facts rather than adding another scheduler.

**Tech Stack:** TypeScript, Bun, SQLite, existing console DOM components, embedded Flyclaw Runtime, macOS Seatbelt and Linux Bubblewrap, pinned local a1/acode/DWS CLI adapters.

**Status:** Ready for execution. Both actual Grok reviewers returned READY_FOR_IMPLEMENTATION for design revision 3. Live authentication and transport acceptance remain explicit gates, not completed checks.

**Design:** `docs/superpowers/specs/2026-10-03-task-focused-console-personal-tools-design.md`.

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

export interface PersonalInvocationContext {
  runtimeRunId: string;
  executionRunId: string;
  callId: string;
  attemptId: string;
  leaseGeneration: number;
  cancellationRevision: number;
  deadlineAt: number | null;
  signal: AbortSignal;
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
- [ ] Add purpose-bound pending account/approval lifecycle events and same-call resume semantics. Do not reuse repository `ApprovalContinuationStore` or double-finish a call in control projection and broker.
- [ ] Preserve outer-run and execution-task identity distinctions. Connect cancellation signals to parent IPC and process supervision. Keep one canonical journal/terminal state and a truthful unknown outcome when external completion cannot be confirmed.
- [ ] Test authorization before replay disclosure, input-digest conflict, duplicate approved execution, cancelled/revoked waits, restart reconciliation, unconfirmed cleanup and secrets absent from prepared calls/journal/events.
- [ ] Run focused Runtime tests plus `bun run typecheck`; run Aerie wire-contract verification for modified shared interfaces when its checkout is available.

## Task 5: Platform-only service/API and dedicated Runtime worker

**Files**
- Create `src/accounts/personal-tools/service.ts`, `http.ts`, `runtime-worker.ts`, `runtime-manager.ts`, `ipc.ts`.
- Modify `src/admin/console-server.ts` to mount personal routes before account proxying, only in the trusted platform host.
- Add the fixed personal-worker CLI entry in the existing command/worker entry layer.
- Create `tests/personal-http.test.ts`, `tests/personal-runtime-ipc.test.ts`, `tests/personal-runtime-integration.test.ts`.

- [ ] Write RED HTTP tests for the section 8.1 routes, cookie/Origin/account epoch, operator/chat bearer rejection, caller-private request reads and generic missing/foreign errors.
- [ ] Compose one parent authority/credential owner. Do not instantiate personal services in arbitrary tenant consoles or derive their database from worker `Registry.accounts()`.
- [ ] Bind one active admission to one personal Runtime process/IPC generation. Reject another run on that connection, old process responses, arbitrary message methods and caller-selected owner/path fields.
- [ ] Wire fixed operation events to the Runtime host port. Only the trusted parent sees CLI auth files and private environment. Keep parent runtime and CLI process cleanup bounded.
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

## Final evidence record

The implementation report must distinguish: design reviewed; code implemented; synthetic integration verified; real external identity/refresh verified; real group intake verified; committed; pushed to both histories; and deployed. The number of tests is supporting evidence, not a substitute for the user's actual end-to-end outcome.
