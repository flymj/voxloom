# VoxLoom Console V2 Delivery Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans for an approved, bounded work package. This is the program-level work breakdown; the first slice with concrete code/test instructions is linked below. The snippets are proposals, not applied changes. Do not turn unverified downstream contracts into implementation guesses.

**Goal:** Deliver the approved Agent-centered Console, persistent identity, truthful telemetry and KB-owned document/source synchronization without losing existing management functions or weakening authorization.

**Architecture:** Keep the single Bun executable and same-origin administrative boundary. Move browser code into typed feature controllers bundled at build time; reuse Runtime journals and KnowLoom's existing control/job machinery behind explicit tenant authorization and provenance contracts.

**Tech Stack:** TypeScript 5.8.3, Bun 1.3.14, native DOM/CSS, bun:sqlite, embedded browser assets, existing Flyclaw Runtime and KnowLoom Python services. No runtime frontend framework or CDN dependency is introduced by this plan.

**Status:** A0/A1 were committed locally at the user's request: design/prototype commit `9d70362` and code commit `9c81da6` on `console-v2-foundation`. Clean `bun run verify` passed at `9c81da6`, including official compiled smoke (2,284 passed, 1 skipped, zero failures). A2.1 request core is now locally implemented and reviewed but not committed; session/editor/router/UI migration remains open. The production asset facade has not switched to V2. Push, deployment and real external-service operations are not authorized.

**Design:** [Console V2 design](../specs/2026-09-28-console-v2-design.md)

**Executable first slice:** [Persistent-login and authority restoration](2026-09-28-console-v2-auth-foundation.md)

## 1. Why this is several delivery units

The prototypes cover three different kinds of work:

1. Existing backend functions needing a better UI and reliable session restoration.
2. Existing Runtime facts needing safe projection and new account-scoped telemetry APIs.
3. New multi-user knowledge/source management requiring changes in both VoxLoom and KnowLoom.

Plugin installation/evolution beyond current Agent Skill operations is a fourth, explicitly reserved initiative. It must not be silently treated as implemented by a navigation item.

A complete program is not a single cosmetic release. Ship usable units, report their boundaries, and keep the original self-service knowledge/source goals in the completion criteria.

## 2. Inspected baseline and working rules

| Repository | Inspected revision | Qualification |
| --- | --- | --- |
| VoxLoom | `e052ca818d968eadb9b68a788db3c656b430b82a` | Application source unchanged during planning; unrelated untracked files preserved |
| Flyclaw Runtime | `b489e6a2a0d5677cd3021d9dcfe8e3f539c72855` | Clean during inspection |
| KnowLoom | `d6bf1eeadfee41d2cc9027e90e2c8dbed155d88e` | Version/CHANGELOG files were dirty; do not include or overwrite them |

- Re-read actual HEAD/status before each work package; this table is not a lock on another session's work.
- Implementation starts in an isolated worktree with required sibling repositories reachable. Never mutate `node_modules` to probe a file dependency; it may contain links into a sibling checkout.
- Preserve unrelated files. Do not stage an entire repository.
- Do not relax build provenance, disable signing/hooks, force-push, reset other work, or change `AGENTS.md`/service permissions to make a gate pass.
- Commits, dual-remote submission and deployment require explicit user authorization. Plan text is not that authorization.
- Allocate migrations from the actual next schema version on the execution branch. The parallel installation-experience plan reserves future work but is not implemented; reconcile numbering and semantics at integration, not by assuming its schema already exists.

## 3. Dependency graph

```text
P0: approved prototypes + baseline + capability inventory
 ├─ A0: explicit login restoration / no credential fallback
 └─ A1: browser module/build/test spine
      └─ A2–A6: feature ports + parity + compiled release gate → Release A

Runtime contract fixtures
 └─ B0: usage facts + durable ID mappings
      └─ B1: tenant projection/read APIs + retained-event backfill
           └─ B2: completion-only instrumentation + telemetry UI/coverage → Release B

KnowLoom authorization/write/provenance contract gates
 └─ C0: reviewed tenant/read/source/publish/retention/DWS contracts
      └─ C1: KB ownership + source identity/content versions
           └─ C2: self-service local-document/ZIP workflow
                └─ C3: account-scoped DWS authorization + directory sync/plans
                     └─ C4: source-management UI + migration/restore/live proof → Release C

Existing Agent Skill parity is in Release A.
New plugin/evolution backend: separate approved X work package after its contract review.
```

B and the C contract investigation can proceed independently of UI ports, but production controls are enabled only when their backend gate is complete. The compiled application must not ship prototype simulation behavior as a substitute.

## 4. Requirements-to-delivery traceability

| Requirement | Work package | Required proof |
| --- | --- | --- |
| Dense Agent-centered navigation and contextual detail | A1–A4 | Real browser viewport/focus/list-return tests |
| Full configuration, explicit save and draft protection | A2–A4 | Account switch, stale response, conflict and dirty-navigation tests |
| Remember operator login without personal-cookie escalation | A0 | Stored mode, legacy cache, explicit invalid Bearer, logout and storage-failure tests |
| Personal account remains a complete independent console | A0, A4 | Real gateway/worker isolation and shared-provider masking |
| Existing channels/PZone/QCA/broadcasts/Skills/provisions retained | A2–A5 | Route/action parity matrix, not merely menu screenshots |
| Once/interval/daily/weekly routines and full history | A3 | Preview expiry, timestamp precision, owner/target checks, no overlap, tombstones |
| Global → Agent → run → stage telemetry | B0–B2 | Durable replay, ID mapping, availability, normalization and scope tests |
| KB create/import/build/update and Agent use | C0–C2, C4 | Account-owned write contract and a complete user workflow |
| DWS personal authorization, server execution and reauthorization | C0, C3–C4 | Same-account/profile, cancellation/expiry, vault isolation and explicit live authorization |
| Full directory import and periodic synchronization | C3 | Multi-page/subdirectory traversal, checkpoints, no duplicate work, partial scan semantics |
| Documents and original links belong to KB | C0–C4 | Stable IDs across rename; source manifest/content version export/restore |
| Source deletion disables default retrieval but keeps controlled history | C3–C4 | Explicit-deletion fixture; incomplete/failed scan negative fixtures |
| Revocation blocks retrieval and stale publication | C0–C1, C3–C4 | Per-document/connection generation fences, retained-copy and cache tests |
| Agent may create/install/distill its private Skills | A4 parity; X design | Existing host-skill grants retained; new authority/evolution not falsely advertised |
| Plugin/shared/private extension management | A4 reservation; X | No broken existing Skill install; explicit capability flags for unimplemented operations |

## 5. P0 — Freeze references and protect the scope

**Outputs:** this design/program plan, an executable first slice, and the [prototype manifest](../prototypes/console-v2/manifest.json).

- [x] Archive all eight approved HTML references and the two retained state-test suites outside the ignored `.qoder` directory.
- [x] Record checksums; verify copies match the approved originals.
- [x] Re-run the archived routine/account tests: 64 passed.
- [x] Confirm the current group-memory plan explicitly says not implemented.
- [x] Verify Runtime usage persistence and KnowLoom control REST exist; correct the earlier overly broad “missing backend” assumptions in the design.
- [x] Obtain review of the design and program scope before implementation. User approved starting on 2026-09-28; A0 begins first.

Prototype deviations explicitly not ported:

- Mock role/account selectors, localStorage job registries and fake identity callbacks.
- Fixed clocks, simulation controls, synthetic DWS IDs, sample original URLs and seeded metrics.
- A universal cache-subset arithmetic rule.
- Disabled prototype forms being mistaken for actual backend capabilities.

## 6. Release A — Existing capabilities, coherent UI and persistent login

### A0. Explicit session restoration

Execute [the bounded first slice](2026-09-28-console-v2-auth-foundation.md). It preserves cookie-first legacy behavior, adds explicit remembered modes, rejects invalid explicit Bearer fallback and makes persistence uncertainty visible.

**Existing files:** `src/admin/console-assets.ts`, `src/admin/console-server.ts`, `tests/account-ui.test.ts`, `tests/account-console.test.ts`.

**Done:** closing/reopening after a verified operator login does not require retyping; an expired personal login cannot restore a cached operator identity; cross-tab logout fences pending restoration and re-persistence; a failed logout has a safe in-veil retry that cannot target a later account. Existing worker/account isolation tests remain green. Clean compiled provenance is a separate gate and cannot be waived for uncommitted source.

### A1. Browser build and test spine

**Create:**

- `scripts/lib/console-bundle.ts`: in-memory Bun browser build, CSS composition, deterministic generated-module serialization.
- `scripts/build-console.ts`: explicit write mode and non-writing `--check` mode.
- `src/admin/console/client/entry.ts`, `index.html`, `styles/tokens.css`, `styles/layout.css`, `styles/components.css`.
- `src/admin/console/generated.ts`: deterministic tracked string exports.
- `tsconfig.console.json`, `tests/console-client/build.test.ts`.

**Modify:** `package.json`, `tsconfig.json`, `scripts/build.ts`, `src/admin/console-assets.ts` only at the final cutover.

**Exact implementation rules:**

1. Browser target, IIFE format, no source map URLs/private paths, one JS output; CSS uses an explicit deterministic file order. Built-in instructions/defaults enter through build-time constants, not server modules or credentials in the browser graph.
2. The generated module exports the existing three public constant names. Keep the facade path so server routing and compiled embedding do not change unnecessarily.
3. Generation has no timestamp or environment-dependent content. The release path checks generated parity but does not rewrite tracked files.
4. Add separate browser type checking with DOM/DOM.Iterable. Exclude browser source/tests from the server TS project and include them in `tsconfig.console.json`; retain existing strict options.
5. Reject production bundles containing known prototype storage prefixes or simulation entry points. Preserve CSP and origin/header behavior.

**Proof:** deterministic rebuild, stale-generated failure without writes, browser graph rejects server-only imports, JS parses under CSP-compatible script loading, compiled binary serves assets with source tree unavailable. Bun 1.3.14's in-memory IIFE shape was inspected; do not replace it with a runtime bundler.

**Execution split:**

- A1.1: `buildConsoleBundle(projectRoot)` reads the fixed client HTML/CSS/entry graph and returns `{ html, css, js }` without writes. `serializeConsoleBundle(bundle)` emits deterministic `CONSOLE_HTML/CSS/JS` exports. A minimal DOM entry verifies the graph, not a simulated replacement console. Tests cover different checkout roots, fixed CSS order, serialization, illegal dependency edges and known demo markers.
- A1.2: `build-console --write` explicitly regenerates; `--check` compares bytes without creating directories or rewriting the artifact. Wire default type checking to both strict projects; browser source has DOM libraries and no Bun/Node ambient globals. Build-tool tests stay in the server/Bun project. Add the parity check before existing binary compilation without changing provenance rules.
- A1.3: run focused and full regression, independent specification then quality review, and a temporary compiled fixture importing the generated strings. Remove only that fixture's source directory before execution to prove embedding. This focused embedding proof is not a replacement for official clean-provenance smoke. Verify the generated HTML/CSS/JS in a temporary same-origin browser fixture under CSP, with no actual accounts or backend operations.

A0's four source/test files are frozen during A1. The production facade continues to serve the existing Console until A6; no new public V2 route or permanent UI switch is introduced. The existing eight groups of script-string/function-slicing tests remain intact until direct controller tests replace their behavior during the later feature ports.

**A1 local execution receipt (2026-09-28):**

- [x] A1.1 implemented and reviewed: 80 build tests cover deterministic virtual-namespace IIFE output, fixed CSS order, source boundaries, pure-type versus runtime imports (including class heritage), static assets, serialization and actual fake-DOM execution. This is a trusted static-source build contract, not a JavaScript security sandbox. CSS asset loading and package runtime imports are intentionally unsupported in this initial graph.
- [x] A1.2 implemented and reviewed: 25 command/type tests cover read-only checks including bytes/mtime/directories, explicit atomic replacement and failure cleanup, CLI argument/root handling, actual binary-build preflight, two real TypeScript domains and compiled-string embedding after deletion of temporary sources.
- [x] Two-stage review completed for each package. The type-node false positives and class-heritage omission found during A1.1 review were reproduced with failing tests and corrected; the final focused suite passed 105 tests with 359 assertions.
- [x] Real Chrome initialized and reloaded the generated assets under `script-src 'self'; style-src 'self'; connect-src 'none'`; only local HTML/CSS/JS were requested. The temporary page and server were closed. Generated artifact SHA-256: `c9e670f331685d798238e60763287a51878690f11aea688d22fb06d704e16dc5`.
- [x] Independent-copy mutation checks proved that removing stale-byte comparison or the binary-build preflight makes the intended target assertion fail; restored controls pass. Shared source hashes did not change.
- [x] `bun install --frozen-lockfile`, `bun run console:check`, both type checks and compilation passed. Refreshing the declared file dependency resolved a missing newly added Runtime file; no sibling source or lockfile was changed. Runtime was `9efdbdf24f237ba2d48e47385dbcfb5a46eb3e1e`, Aerie `e2550a70faa1ee23915500d452a5b5c338eb3bee` at final inspection.
- [x] Final full test phase: **2,220 passed, 1 skipped, 0 failed**, across 177 files. A0's four file hashes exactly match its prior acceptance record.
- [x] Official clean-provenance smoke: after the user explicitly authorized committing A0/A1, `bun run verify` passed at `9c81da6199e0717b3ec6c2818c6226c655b891ad`. The clean run included the archived prototype suites: 2,284 passed, 1 skipped, zero failures across 179 files, both type checks, compilation and official smoke. No gate was bypassed; no remote publication, deployment or production UI cutover occurred.

Run the new tools from the execution worktree `/Users/flymj/workspace/code-base/fly-family/voxloom/.qoder/worktrees/agent-general-purpose-0483b683`: `bun run console:build` explicitly regenerates; `bun run console:check` only verifies; `bun run typecheck` checks server then browser. The main checkout still contains the design documents, not these production/build changes.

### A2. Core application/session/editor controllers

**Current slice:** [A2.1 request core](2026-09-28-console-v2-a2-request-core.md) is locally implemented in `core/errors.ts`, `core/scope.ts` and `core/api.ts`. These modules capture immutable request context, recheck lifetime across fetch/JSON continuations, retain the original logout account header, and keep unsafe error text out of presentation. They do not yet replace the production script or implement the complete session controller.

**A2.1 verification:** 80 focused tests, two-stage review, real A1 browser-graph execution and two isolated guard mutations passed. The full regression passed 2,364 tests with one skip across 180 files; both type checks, generated parity and compilation passed. A0 files plus `client/entry.ts` and `generated.ts` stayed byte-identical. These subsequent A2 changes are uncommitted; the earlier clean release proof applies specifically to `9c81da6`.

**Create under `src/admin/console/client/`:**

- `core/api.ts`: same-origin transport, typed errors, account header, response generation fence.
- `core/errors.ts`: shared typed transport/application error discriminators and safe presentation messages.
- `core/session.ts`: explicit identity lifecycle, A0 restoration, logout uncertainty and storage failures.
- `core/scope.ts`: immutable request scope snapshots and invalidation.
- `core/router.ts`: list/detail/full-editor routes with return-state restoration.
- `core/editor.ts`: object ID/revision/draft/dirty/validation/save/conflict lifecycle.
- `ui/dialog.ts`, `ui/fields.ts`, `ui/list-detail.ts`, `ui/dom.ts`, `ui/markdown.ts`.

**New tests:** corresponding files in `tests/console-client/`; move the *console* behavior from existing mixed workbench/console tests, preserving test cases and leaving workbench coverage intact.

**Proof:** late success and late failure cannot affect the next account/editor; stale confirmation cannot mutate the next object; asynchronous close cannot clear a newly opened dialog; dirty navigation preserves or explicitly discards data; secrets never enter durable domain stores. Transport rejection and application-level unknown outcome are different branches.

Do not remove old safety tests before their replacements test the same behavior. Keep the old asset facade serving the current UI until the complete V2 graph passes its cutover gate; do not introduce a permanent production V1/V2 mode switch.

### A3. Agent, connection, routine and run-record ports

| New feature directory | Existing implementation to port/retain | Required tests |
| --- | --- | --- |
| `features/agents/` | Local/QCA forms, supported model effort, capability packs, limits, disclosure, PZone visibility, dream defaults | Existing `account-ui`, `admin-service`, `console-config-routes` cases plus real full-form validation |
| `features/connections/` | DingTalk/Feishu/workbench/PZone fields, presentation, discovery, default Agent, installation state/rebind/reply/web access | `console-server`, `account-console`, `multi-repository-admin`, channel-specific forms |
| `features/connections/robots.ts` | Metadata, credential rotation, impact, binding revision, quotas, test send and unknown result | `robot-console-ui`, `notify-robot-surfaces`, `notify-robot-push-runtime` |
| `features/routines/` | Existing RoutineService/Broker/Provider contract; server-only schedule preview | `routine-console-ui`, `routine-admin-api`, `routine-control`, `routine-control-runtime` |
| `features/runs/` | Existing coding task lineage/results/waits/cancel/retry/receipts | Existing task/admin protocol tests; do not substitute telemetry records for task authority |

**Behavioral requirements:**

- Time-only changes require fresh server preview; unchanged schedules retain full precision and old start anchors.
- Changing Agent clears invalid targets; never choose the first robot/conversation implicitly.
- Immediate run is not redelivery. Unknown delivery requires review; one-shot completed reuse/no-overlap behavior follows the service.
- Robot `always` means confirm every send, not send unconditionally. Binding impact includes applicable future auto-bound conversations.
- Default channel Agent changes are separate from connection credentials and existing installation rebinds.
- QCA/PZone receive their own real fields and failures, not generic local/DingTalk placeholders.

### A4. Knowledge/resources, settings and existing Skill operations

**Create:** `features/knowledge/`, `features/workspaces/`, `features/settings/`, and the existing-skill portion of `features/extensions/`.

**Retain real operations:** KB catalog/search/query and release listing; installation-local candidate edit/confirm/reject; static bundle import/disable; coding workspace registration/enablement; repository binding modes/default; model provider/catalog operations; personal integrations; operator users/invites/provisions; current Agent Skill list/install/remove/enable/select.

**Do not falsely enable:** self-service KB writes through a process-wide token, DWS login, source sync, active-experience editing/forgetting, full plugin install, or private Skill generation before their backend contracts pass. Capability presentation must come from the authenticated server; no URL/localStorage role selectors.

Add a versioned capability response only if necessary for this distinction. Its operator-only flags must use gateway/account-worker context, not the worker transport Bearer (the internal token is not platform authority).

**Proof:** personal accounts cannot mutate platform-managed providers/provisions; unsupported actions are clearly unavailable, not silently mocked; KB selection is not presented as an enforced ACL until the corresponding read enforcement is proven; no source/Skill scope leakage.

### A5. Broadcast and platform-management parity

**Create:** `features/announcements/`; complete operator management within settings.

**Retain:** announcement target resolution, drafts, edits, explicit confirmations, per-target receipts, retries, and human creator restrictions. Retain invitation create/list/revoke and user enable/disable/reset-password, plus provider/channel provisioning and shared-resource masking.

**Proof:** every old route/action has a V2 entry or a deliberate documented replacement. `agent_request` proposals cannot be approved by an operator impersonating the creator. Neither HTTP 200 nor “draft saved” is shown as delivery success.

### A6. Cutover and Release A gate

- [ ] Complete the old→new route/action matrix against the actual current checkout.
- [ ] Port all behavioral assertions; remove old raw-function slicing only after direct-controller tests replace it.
- [ ] Switch the asset facade once, remove the obsolete giant browser implementation, and leave no permanent dual-UI branch.
- [ ] Run unit/API tests and both TS configurations.
- [ ] Run real-browser desktop and 390/768 checks: native form validity, focus, selectors, close/reopen, route return state, stale account/editor operations, CSP and blocked external requests.
- [ ] Run compiled smoke from clean pinned source; reject source-file runtime reads and prototype strings/state.
- [ ] Review current limitations explicitly: telemetry/source-sync write controls remain gated until Releases B/C; this is not completion of the full program.

## 7. Release B — Truthful telemetry

### B0. Freeze facts and mappings

**Existing source seams:** Runtime `llm-gateway/provider-events.ts`, `persistence/event-journal.ts`, `rpc-server/run-reads.ts`, `rpc-server/session-lifecycle.ts`, `tool-execution/tool-lifecycle.ts`; VoxLoom `runtime/runtime-host.ts`, `coding/coding-telemetry.ts`, `admin/admin-service.ts`.

**New proposed module:** `src/telemetry/{model,normalize,store,collector,query}.ts` and tenant-scoped read routes in `console-server.ts`.

Before schema changes, save offline fixtures representing actual returned event envelopes, including the distinction between public coding run IDs and raw AgentRun/task stream IDs. Include one observed and one missing-usage case per supported provider/API path. Do not infer fields from enums or comments.

The model must carry availability, cache semantics, cost provenance, cursor identity and account/Agent/installation attribution. No prompts, reasoning, tool bodies or credentials by default.

### B1. Persistence and read APIs

Implement an append/dedup/advance transaction for the projection's own cursor. Its deduplication key is tenant, Runtime data identity, raw stream run ID and sequence. Retain contract version in the compared record, not as a way to admit a second copy at the same stream position. Reject conflicting duplicate content or contract versions. Cursor advancement occurs only after accepted projection, independently of response delivery.

Expose bounded, paged query results for overview, Agent comparison, runs and one run's stages. Compute time windows and denominators on the server. Keep raw known quantities and normalized presentation quantities distinct. Use a specific unavailable/partial state instead of zero.

Backfill retained streams; record source retention boundaries and purge gaps. Add scope tests for two tenants and multiple Agents sharing a provider/request ID. No raw-stream passthrough endpoint to the browser.

### B2. Completion-only coverage and frontend integration

Runtime's `modelCompletePrompt()` path needs an additive, versioned usage observation seam for isolated chat/intake; do not claim coverage from the coding stream alone. Preserve existing completion return behavior and test callers.

Wire the approved telemetry views to real query results. Pricing remains unavailable unless an authoritative currency/price source is configured. Reservation cost is never labelled actual spend. Cache-subset and cache-additional providers receive different arithmetic; context-pressure rows are not summed as token spend.

**Required negative fixtures:** repeated stream page; restart after insert/before cursor acknowledgment; successor/resume; model retry; cancellation; missing usage; unknown cache; absent cost; purged details; overlapping request IDs; late output after scope invalidation.

**Release B acceptance:** an actual controlled read-only run can be traced from Console to durable model/tool/delivery facts, correct totals survive restart/replay, and unknown/purged paths remain visible. Real model invocation/cost requires separate user authorization.

## 8. Release C — Self-service KBs and durable DWS sources

### C0. Contract and authorization gates — blocking production writes

| Gate | Required output and closing condition |
| --- | --- |
| K-AUTH | One supported tenant write transport, authenticated owner/delegate semantics, filtered catalog, bounded imports and denial fixtures. Do not reuse process token bootstrap as user authorization |
| K-READ | Agent/installation KB selection enforcement tested at the actual tool call. Existing unused scope-proxy code is not proof of enforcement |
| K-ID | Stable external source/document IDs, source memberships, canonical original links, version/fingerprint rules and chunk lineage recorded in a reviewed contract |
| K-PUBLISH | Staging/validation/publication protocol, raw-version retention and rollback rules; partial downloads never become the authoritative refresh tree |
| K-RETENTION | Explicit handling for deleted source versus revoked permission, stale copied content, historical-body access and cleanup. Legacy artifacts without document lineage must be quarantined or rebuilt before selective revocation can be claimed. No rollout until the retention policy is reviewable and accepted |
| D-AUTH | DWS device authorization orchestration, per-account configuration **and credential backend** isolation, fixed profile, expiry/cancel/late result handling; no token export/copy from operator sessions |

The gate artifacts are contract documents and offline request/response fixtures in the owning repositories, reviewed together. A proposed VoxLoom port is not evidence that an external endpoint already accepts its payload. Gate failures block writes; they do not authorize widening filesystem roots, suppressing origin checks, or starting KnowLoom from VoxLoom.

### C1. KnowLoom-owned sources and content versions

**KnowLoom change areas:** `core/control/catalog.py`, source import/normalization/parser/ingest, build snapshot/lifecycle, control routes, and new source/provenance/eligibility modules.

**VoxLoom change areas:** `knowledge/` control adapter and authorized management service, `admin/admin-service.ts`, `console-server.ts`, and corresponding client features.

Required changes:

- Add explicit ownership/adoption and source identity; preserve existing CLI workspaces without automatically assigning them to a tenant.
- Keep original bytes/version content and stable original URLs in the KB ownership boundary; extend export/restore manifests accordingly.
- Separate source membership from document identity so overlapping directory/document sources deduplicate correctly.
- Preserve stable document identity through rename and normalization; stop deriving external identity solely from a flattened Markdown path.
- Add independent retrieval eligibility/tombstones; enforce them for new queries, retained releases/static copies, cache and publication paths rather than only hiding a Console row.
- Keep current control REST/job machinery where compatible. Harden all exposed mutation paths consistently before placing them behind account management.

### C2. Complete local-document/ZIP user workflow

Implement account-authorized create → stage documents → validate/import → build → review result → activate version → associate Agent.

ZIP handling rejects traversal, symlink escapes, path collisions and resource bombs; enforce compressed/uncompressed/file-count/depth budgets before processing. Report individual unsupported or failed items. Activation of a partial result requires explicit acknowledgment of the omitted set. Retry does not duplicate successful documents.

The existing REST job `sources` field represents server-local paths, not uploaded blobs. Add an authorized upload/staging contract or approved transfer adapter rather than pretending those APIs are interchangeable. A KB is not usable merely because a directory or job record was created.

### C3. DWS connector and synchronization lifecycle

**VoxLoom proposed paths:**

```text
src/connectors/dws/{model,process,authorization,profile,documents}.ts
src/knowledge/sources/{model,service,scope}.ts
src/knowledge/sync/{model,scheduler,worker,checkpoint,ledger}.ts
```

These names define responsibilities; exact external payloads are frozen at C0, not guessed here. The process adapter uses argv and scoped environment, never shell-interpolated commands or model-selected `--profile` values. Machine-readable device output must be proven before UI integration; if the CLI lacks the necessary structured authorization envelope, obtain a supported contract instead of screen-scraping a terminal login.

Implement:

1. First confirmed source scope binds KB, account connector, organization/profile, root resource ID, recursion/types/exclusions, deletion policy and logical schedule.
2. Console and Agent host capabilities call the same service. Scheduled execution uses that standing grant; browser/Agent session lifetime is not task lifetime.
3. Persist directory queue, visited IDs, pagination cursor and completeness. `--page-all` exhaustion/budget signals are handled explicitly. Resume under changed scope or authorization requires revalidation.
4. Read content by confirmed resource type; preserve unsupported/excluded ledger entries. Do not follow external shortcuts outside the scope.
5. Compare stable IDs and verified revision/fingerprint metadata. Preserve old successful versions on read/parse failures; rename/move updates metadata without duplication.
6. Reconcile absence only after authoritative completeness and deletion classification. A retry subset cannot retire other documents.
7. Fence final publication by scope revision, authorization generation and latest document eligibility. Explicit revocation disables retrieval immediately; late snapshots cannot reactivate it.
8. Same-source jobs do not overlap. Retry/resume and schedule occurrence keys prevent duplicates; pause does not delete KB content; missed intervals do not create a replay storm.
9. Capture immutable job commit revision and per-attempt outcomes. Display counts as unevaluated until assessed, not zero changes.

### C4. User-visible source management and release proof

Port 05/05B to real capabilities. KB details expose documents, original links, source paths/versions, source scope, schedule and synchronization ledger. Account settings expose fixed external identity, status, expiry and explicit disconnection. Ordinary Console logout does not revoke that grant or stop approved tasks.

**Offline acceptance fixtures:** nested and multi-page directory; cursor invalidation; rename; overlapping sources; unsupported type; source removed from scope versus globally deleted; explicit permission denial; token expiry/rebind; stale job publish; parser failure; partial scan; retry subset; process crash/restart; source/KB deletion; scoped export/restore without credentials. Include a legacy static release without document lineage: revoking an associated source must quarantine the unprovable artifact, not merely hide the source row or use title/URL matching to claim removal. A verified independent artifact remains available.

**Live gate (requires separate authorization):** dedicated test identity and test directory, known-safe documents, controlled changes, source deletion/permission revocation, service restart and two-account denial proof. Never use a user's complete production directory merely as a test fixture.

**Release C acceptance:** a user creates a personal KB, imports authorized local/DWS documents, sees results and original links, binds an Agent, updates the source on a schedule, recovers interruption, and verifies deletion/revocation behavior. Library documents remain intact when an Agent is removed/replaced. Without this end-to-end proof, the original knowledge goal remains open.

## 9. X — Extension/private Skill follow-up boundary

Current Agent Skill installation and digest selection remain functional in Release A. The broad extension center is not implemented by adding a disabled install button.

For new plugin packages or self-grown Skill production support, produce a separate reviewed contract against Aerie and current host-skill management. It must cover private/shared ownership, permitted generation/installation, evidence and source provenance, version activation/rollback, dependency and permission review, update/uninstall impact, and conversation-origin privacy. Do not make the account catalog the sole origin of Skills.

Do not silently add this backend work to Release A or claim it has shipped. The user requested that its UI and ownership model be reserved now; enabling new executable authority needs its own approved slice.

## 10. Shared test and release gates

For every bounded implementation task:

1. Add a failing behavioral test for the intended invariant.
2. Observe the failure and attribute it to the missing behavior, not environment or stale fixtures.
3. Implement the minimum change; keep unrelated dirty work untouched.
4. Run the focused suite, then the affected integration suite.
5. Perform independent specification and quality review. Mutation/reproduction tests run in an isolated copy, not by temporarily reverting shared source.

For a shipped binary:

```bash
bun install --frozen-lockfile
bun test
bun run typecheck
bun run verify
```

Use a clean worktree with exact Runtime/Aerie dependencies. Generated frontend checks must not dirty it. Do not infer `verify` completion from unit/type checks alone. If a sibling package changes, refresh the declared dependency and reverify the exact revision rather than altering provenance rules.

Before deployment: complete reviewed backups and rollback of data **and** binaries, respect effective executor configuration, verify service/console Registry identity, version provenance and account isolation. Existing historical dead letters are not permission to resend them. Production DWS login, test sends and model invocations require separate explicit authorization.

When submission is explicitly requested, land equivalent commits on both independent remote histories using the repository protocol and explicit refspecs. No force push, root-snapshot cherry-pick, history merge or automatic publication during planning.

## 11. Completion checklist

- [ ] All existing management routes/actions have an accessible, verified V2 path.
- [ ] Remembered login restores the intended identity; explicit logout and storage failures are truthful.
- [ ] Compiled assets are self-contained, deterministic and CSP-compatible.
- [ ] Telemetry displays real facts with correct provider semantics and coverage.
- [ ] Personal KB creation/import/update is usable, not merely catalog allocation.
- [ ] DWS directory synchronization is complete/recoverable and tied to KB ownership.
- [ ] Documents and stable original links survive KB export/restore without credentials.
- [ ] Deletion/revocation, retained copies and stale workers obey the agreed policy.
- [ ] Current Skills work; future plugin/evolution reservations are honestly labelled.
- [ ] Parallel installation-experience work has compatible lineage/forgetting rules and non-conflicting migrations.
- [ ] Full source, compiled and authorized live gates passed for the exact release.

Until all required program items are closed, report the completed release unit and remaining gaps—not “Console V2 is done.”
