# Unified Execution Capability (Remote Ops) Implementation Plan

**Status:** Draft for review, revision 3 (2026-09-29, revised per Codex round-2 review F1–F4 / P1–P2; see the design spec's review-response log). Design: [2026-09-29-unified-execution-capability-remote-ops-design.md](../specs/2026-09-29-unified-execution-capability-remote-ops-design.md). No code changes in this step. Implementation method (TDD vs direct) is confirmed at kickoff; runtime-semantics slices are test-first per round-1 review recommendation.

> **For agentic workers:** Implement slice by slice, test-first unless the owner confirms direct implementation at kickoff. Each slice ends with `bun run typecheck` and the slice's tests green. The full `bun test` runs at the end and is compared against the pre-change baseline. Do not commit or push. The owner reviews the change first and then submits it to both remotes per `AGENTS.md`.

**Goal:** Deliver the design: a repository-free VoxLoom Agent completes evidenced diagnosis on explicitly authorized SSH targets, governed solely by flyclaw-runtime.

**Architecture:**

| Concern | Where |
|---|---|
| Target registry, bindings, grants, console, approvals, notifications | VoxLoom `src/ops/` (new) + existing registry/credential store |
| Ops task admission without writable repo | VoxLoom `src/dispatch/intake-router.ts` (capabilityPacks routing, :270-275), `src/runtime/` |
| Authorization check, process ownership, timeouts, cancellation, terminal states, journal | flyclaw-runtime `agent-core/src/tool-execution/` |
| SSH execution | new `RemoteExecBackend` implementing `ToolExecutionBackend` (backend.ts:88) |
| Investigation method | skill (`scripts/` pinned collectors + references), no permission grant |

**Dependency:** `../flyclaw-runtime/agent-core` in the owner's working tree (Host Capability Providers, broker journal). OpenSSH client on the host; dedicated execution identity recommended; a local sshd (or container) for M4 integration tests.

## Global constraints

- Single execution authority: VoxLoom never spawns, approves, owns processes or records terminal states itself; everything goes through the Runtime broker/journal chain.
- Credentials exist only in the 0600 credential store; never in registry rows, agent revisions, events, logs, API responses or tool results.
- Nothing about targets or grants enters `agents` / `agent_revisions`.
- Terminal-state vocabulary extends `progress|completed|failed|cancelled` with `unknown_outcome`, frozen consistently across backend → broker → journal → run → VoxLoom display; unknown is never reported as success/failure/cancelled, never auto-replays side-effecting commands, and is never reduced to `failed` by the lifecycle-contracts.ts:51-67 mapping (that mapping point becomes explicit mapping + `policy_error` on unknown input in M0/M1). The vocabulary extension lands in the Python canonical (`runtime/tools/events.py` / `contracts.py`) first; the TS translation follows in the same change (round-2 P1). The attempt→call mapping table is frozen (`lost→unknown_outcome`), terminal slots are single-writer first-write-wins, and the startup reconciler writes `lost`/`unknown_outcome` exactly once per unconfirmed running item (round-2 F4).
- Reconcile is append-only: timeout, cancel and reconcile never rewrite or delete written events; corrections are appended annotation events referencing original event digests.
- Journal is non-null and fail-closed on the new execution path: missing journal wiring or empty event parameters refuse execution; audit outputs are projections of the canonical journal only (no VoxLoom-side fact table).
- Side-effect class is decided by operation kind + target enforcement profile, never by command text: free-form `exec` is always `mutating`; `read`/pinned `collect` are `read_only` only on `restricted_ro` targets with a fresh enforcement attestation (canary write-probe + config digest; missing/stale/failed attestation downgrades the target to `unverified` and refuses read_only classification). No command regex/allowlist downgrade path exists. Phase 1 ships no structured remote write/upload operation; remote mutation can only arise from free-form `exec` on `supervised` targets under a mutating grant (round-2 P1 wording).
- `TaskGrant` carries verifiable identity and version keys: `grantId`, monotonic `revision`, `supersedes`, `taskId`, `grantee {installationId, operatorId, agentId}`, `issuer {operatorId, surface, sourceEventId}`, scope, expiry. Grants are re-checked per tool call; revocation blocks new calls from the next check; in-flight background runs are not auto-terminated by revocation (explicit cancel decision, journaled).
- Grant-issuing events are fail-closed on `senderKind === "human"`; undefined senderKind is refused. Because dingtalk/feishu/workbench adapters currently do not fill `senderKind` (only pzone and chat do), the M2 prerequisite slice lands adapter population first (per-provider platform-identity mapping at each adapter's event construction), then flips fail-closed, with a five-provider × {human, bot, missing} regression matrix (round-2 F3).
- Process handles and grants are scoped to task + installation + grantee; cross-installation/member/task borrowing is refused.
- Per-item approval exceptions are `approvalException {approvalId, grantId@revision, callDigest, operatorId, issuedAt, expiresAt}` records appended to the grant lineage; governance pre-admission (governance.ts:447-458) stays upstream of approval, so approval never raises the execution-authority ceiling; grant supersede/revoke invalidates exceptions not re-anchored to the new revision (round-2 F2).
- Enablement order: M1 backend/registry code lands disabled (intake `exec` branch off, exec/read/collect tools unregistered); enablement flips only after M2 grant re-check and senderKind population are live (round-2 P1).
- Ops durable tasks reuse the existing durable task store (per-installation workspace-store task records + registry schedule records) with `taskKind = ops` and nullable repository fields; the storage migration ships with M1 (round-2 P1).
- Child agents, Routine, observer and dream runs never receive execution grants.
- Registry migrations are forward-only; historical steps are not edited. `agentCapabilitiesSchema` `.max(2)` → `.max(3)` ships in the same migration as the `exec` enum value.
- No remote write/upload in phase 1; remote file access is read-only.

## Slice M0: contract freeze (docs only)

Files: this plan, the design spec, flyclaw-runtime contract note (new doc under `flyclaw-runtime/docs/` or `contracts/`).

- [x] Open items resolved in revision 2 (owner to re-confirm at sign-off): capability naming = `exec` (`ops` = preset family, `remote` = transport family); `hostKeyPolicy` default = `strict` with per-target known_hosts/fingerprints; runtime-semantics slices test-first.
- [ ] Runtime contract note: `ToolExecutionBackend` extension sketch for remote targets; cross-layer terminal-state diagram (backend/broker/journal/run/VoxLoom) incl. `unknown_outcome` and the append-only reconcile rule; the lifecycle-contracts.ts:51-67 reduction-point change scope, coordinated with the flyclaw-runtime owner (Python canonical contract twin); `TaskGrant` schema with identity/version keys; operation-classification contract (`exec` = mutating, `read`/pinned `collect` = read_only on attested `restricted_ro` only); handle lifecycle; restart/reconcile semantics; journal non-null fail-closed contract. Plus (round-2 closures): frozen attempt→call mapping table (`lost→unknown_outcome`) with single-writer/first-write-wins terminal rule and one-time startup-reconciler write; Python-canonical-first change order (events.py/contracts.py then TS translation); `approvalException` schema and lineage invalidation rule; `enforcementAttestation` schema with probe cadence and `unverified` downgrade; senderKind population matrix; ops task storage (taskKind=ops) contract.
- [ ] Acceptance scenario list (six rows from the spec) mapped to slice tests below, including which rows require real OpenSSH.

Exit: owner sign-off; no code.

## Slice M1: target registry, credentials and remote-exec backend skeleton

Files: VoxLoom `src/storage/registry.ts` migration + `src/ops/target-registry.ts` (new), credential store wiring; flyclaw-runtime `agent-core/src/tool-execution/remote-exec-backend.ts` (new), `remote-target-resolution.ts` (new), tests beside them. (Registry/credentials moved ahead of the backend per round-1 dependency-inversion finding.)

- [ ] `ExecutionTarget` registry schema incl. `enforcement` (`restricted_ro` | `supervised`), `hostKeyPolicy` default `strict`, `knownHostsRef`/`hostKeyFingerprints`; forward-only migration; credential store integration (0600, generation, fingerprint).
- [ ] Target resolution from trusted config only; model-supplied control parameters (raw ssh strings, user@host) are refused.
- [ ] One-shot exec: exit status, bounded + redacted output, timeout enforced by Runtime.
- [ ] Background exec: Runtime-owned handle; incremental output, wait, cancel, final-state confirmation.
- [ ] `unknown_outcome` on connection loss without remote confirmation; no-replay rule enforced at the broker; lifecycle reduction point no longer maps unknown to `failed`.
- [ ] Journal events wired through the existing broker journal chain with non-null parameters; missing wiring refuses execution.
- [ ] Ops task storage: taskKind=ops rows in the durable task store (workspace-store) + registry schedule records; repository nullable; forward-only migration with the registry.
- [ ] Enforcement attestation: canary write-probe + config digest at bind time and on cadence/config change; stale/failed probe downgrades the target to `unverified` (unit + sshd integration).
- [ ] Enablement flag: M1 lands with the intake `exec` branch off and exec/read/collect tools unregistered; tests drive the backend directly.
- [ ] Tests: fake ssh backend matrix (success, failure, timeout, cancel, connection-loss→unknown); registry migration and credential-ref hygiene tests.

## Slice M2: grants, approval and isolation (prereq fix + runtime + VoxLoom grant issuance)

Files: VoxLoom `src/runtime/host-grant.ts` (fix), `src/ops/grant-service.ts` (new), runtime approval wiring, tests.

- [ ] Prerequisite (a): dingtalk/feishu/workbench adapters populate `senderKind` at event construction (platform-identity mapping; workbench keeps the operator check); (b) then `humanTriggeredEvent` (host-grant.ts:9-13) fail-closed on missing `senderKind`; regression matrix five providers × {human, bot, missing} incl. existing host_skills/robot_push paths.
- [ ] `TaskGrant` schema per design: grantId/revision/supersedes, taskId, grantee, issuer, scope (targets, operationKinds, sideEffectCeiling, pathScopes), expiry; issued only by trusted operator paths (human conversation turn with verified senderKind / owner workbench).
- [ ] Continuation re-check per tool call against the grant store's latest revision; expiry, revocation and narrowing re-evaluated, never cached as a permanent flag; revocation effective point and in-flight cancel decision journaled.
- [ ] Side-effect enforcement: free-form `exec` requires `sideEffectCeiling = mutating` and target enumeration (or per-item approval); `read`/`collect` smooth only on `restricted_ro` targets; skill demands never widen the grant.
- [ ] Cross-installation, cross-member, cross-agent and cross-task borrowing of handles/grants refused (tests, incl. undefined-senderKind group-chat cases).
- [ ] `approvalException` records appended to grant lineage; supersede/revoke invalidates un-re-anchored exceptions; tests assert approval cannot raise the governance effect ceiling (governance.ts:447-458).
- [ ] Approval events and outcomes recorded in the canonical journal.
- [ ] Enablement gate: flip the intake `exec` branch and tool registration on only after grant re-check + senderKind population are live; gate covered by an admission test.

## Slice M3: VoxLoom surface

Files: `src/domain.ts`, `src/ops/` (registry, bindings, presets), `src/storage/registry.ts` migration, `src/dispatch/intake-router.ts`, `src/cli.ts`, console assets, notifications.

- [ ] Schema: `exec` capability with `.max(2)` → `.max(3)` in the same migration; `AgentTargetBinding`; console preset templates (ops family, creation-time only).
- [ ] Intake: `exec` admission branch at the capabilityPacks routing (intake-router.ts:270-275); ops task admission without writable repository; continuation re-check; background mode releases the conversation and notifies on completion.
- [ ] Console: target CRUD with `strict` default and explicit per-target confirmation for `accept-new`, binding UI, approval cards, progress/result notifications; audit view rendered as a canonical-journal projection.
- [ ] CLI/console capability validation updated for the third enum value.
- [ ] Tests: admission matrix (assistant/coding/exec × grant present/absent × repo present/absent); preset does not affect runtime authorization.

## Slice M4: skill sample and end-to-end acceptance

Files: sample skill `serving-diagnosis` (SKILL.md + `scripts/`), collector pinning flow, `docs/verification/2026-09-29-remote-ops-*-receipt.md`.

- [ ] Skill follows the spec structure; stable collectors in `scripts/` pinned by digest into the target's collector set; hard constraints enforced by policy, not prompt.
- [ ] Acceptance scenario 1: repository-free multi-round investigation adjusting branches by evidence — unit (fake ssh) plus one full chain on real OpenSSH (local sshd or container).
- [ ] Acceptance scenario 2: long sampling command returns a handle; output/wait/cancel without blocking messaging (fake ssh unit + real sshd sampling).
- [ ] Acceptance scenario 3: restart/config-change request outside grant stops and asks for authorization (grant ceiling × operationKind matrix).
- [ ] Acceptance scenario 4: SSH drop / Runtime restart keeps task facts; unconfirmed remote state marked unknown; no blind replay (fake ssh unit + real sshd drop/kill + runtime restart receipt).
- [ ] Acceptance scenario 5: unauthorized group member / other installation cannot borrow grants or handles (identity matrix tests).
- [ ] Acceptance scenario 6: final report distinguishes evidenced conclusion from "commands finished"; unresolved stated explicitly (manual receipt + report structure assertions).
- [ ] `restricted_ro` integration check: the restricted identity provably cannot write on the test sshd.
- [ ] Attestation scenario: probe failure/expiry downgrades the target to `unverified`; `read`/`collect` refused or escalated to mutating-level approval; console shows attestation state (fake probe unit + sshd restricted-identity check).

## Verification

- Per slice: `bun test` (slice tests), `bun run typecheck`; flyclaw-runtime suite for M1/M2 (incl. Python-canonical twin tests for the vocabulary extension).
- End: `bun test` baseline comparison, `bun run typecheck`, `bun run verify` (binary-affecting).
- M4 gate: real OpenSSH integration (local sshd or container) mandatory for at least scenarios 1 and 4; fake ssh never substitutes for it. Live gate optional per owner.
- M2 gate: five-provider senderKind regression matrix; attestation probe tests (fake + sshd); enablement-gate admission test.

## Open questions

- Resolved in revision 2: capability naming = `exec`; `hostKeyPolicy` default = `strict`; runtime-semantics slices test-first.
- Resolved in revision 3: enablement order (M1 lands disabled, M2 gate flips on); ops durable task storage (taskKind=ops in existing store); canonical change order (Python first, TS translation follows); "no remote write" wording scoped to structured operations.
- Remaining: remote read path scope in phase 1 (per-target `pathScopes` allowlist vs whole-target read-only under `restricted_ro`).
- Remaining: approval UX: DingTalk card vs console-only for M3.
- Remaining: lifecycle-contracts reduction-point change coordination with the Python canonical contract owner (M0).
- Remaining (new): enforcement attestation probe cadence default (7 days proposed) to be confirmed by owner at M0.
