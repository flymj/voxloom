# VoxLoom Console V2 Delivery Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans for an approved, bounded work package. This is the program-level work breakdown; the first slice with concrete code/test instructions is linked below. The snippets are proposals, not applied changes. Do not turn unverified downstream contracts into implementation guesses.

**Goal:** Deliver the approved Agent-centered Console, persistent identity, truthful telemetry and KB-owned document/source synchronization without losing existing management functions or weakening authorization.

**Architecture:** Keep the single Bun executable and same-origin administrative boundary. Move browser code into typed feature controllers bundled at build time; reuse Runtime journals and KnowLoom's existing control/job machinery behind explicit tenant authorization and provenance contracts.

**Tech Stack:** TypeScript 5.8.3, Bun 1.3.14, native DOM/CSS, bun:sqlite, embedded browser assets, existing Flyclaw Runtime and KnowLoom Python services. No runtime frontend framework or CDN dependency is introduced by this plan.

**Status (updated 2026-09-29):** the releasable line is code-complete and review-converged — Releases A and B plus the personal-KB import/build/activate/associate workflow are implemented, the production asset facade is cut over, and four adversarial review rounds ended at zero Critical and zero Important with every fix mutation-proven. Implementation is still NOT complete: the DWS source line, KB export/restore and the retention contract remain deferred by the user, and the compiled and live release gates have not passed. Nothing is committed, pushed or deployed; the whole program lives as 138 uncommitted entries on `console-v2-foundation` (base `bb14833`). See §11 for the item-by-item state and the receipts above for evidence.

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

**Request core:** [A2.1](2026-09-28-console-v2-a2-request-core.md) is committed at `bb14833`. These modules capture immutable request context, recheck lifetime across fetch/JSON continuations, retain the original logout account header, and keep unsafe error text out of presentation.

**Usability-first sequencing:** The user explicitly asked not to stop at internal slices. The next delivery therefore combines the necessary A2 session/editor/UI controllers with A3's first Agent-management workflow. `core/session.ts` and `session-storage.ts` port the reviewed A0 identity/storage protocol; `core/editor.ts` owns isolated drafts, CAS snapshots and dirty-leave decisions; `features/agents/model.ts` uses observed existing Agent/model APIs. The UI will offer list/detail, create/edit/enable/disable and full configuration, while other management functions remain accessible through the original Console.

A development-only `console:preview` command serves generated V2 assets and forwards account-scoped requests to the existing literal loopback Console (`http://127.0.0.1:47821` by default). It does not start or replace the real Console, introduce a permanent V1/V2 production switch, manufacture credentials, or publish a new remote service. Its own listener stays on loopback, validates mutation Origin/JSON, rejects upstream redirects and caps request/response bodies. Browser acceptance uses disposable accounts on a separate test hostname; it must not change the user's real Agents automatically.

**Internal Agent-workflow verification (2026-09-28; not delivery acceptance):**

- The session/storage port, draft editor, Agent adapter, development proxy and final UI each passed specification and quality review. The application uses real current APIs rather than prototype state or identity selectors. Existing Skill bindings are retained; installation and other management operations link to the original Console.
- Final full regression: **2,535 passed, 1 skipped, 0 failed**, across 185 files. Both TypeScript projects, generated-asset parity and compilation passed. The clean official smoke record still belongs to committed `9c81da6`; no claim is made that the subsequent uncommitted UI has a clean release provenance.
- A real disposable Console/account-worker fixture verified browser create (201), Chinese rename/PATCH (200), disable (200), enable (200), reload persistence, cross-section drafts, dirty-leave confirmation and Alice/Bob isolation. No real user's Agent was mutated during verification.
- History-stack review exposed cancellation and save-before-history-restore races. Both were reproduced and fixed. Real Chromium history traversal was then tested through isolated fixture controls invoking the browser's native `history.go()`: cancel Back, repeat Back and discard to the original list position, Forward, and Save-and-leave back to position 0. The connector's own Back command did not support same-document entries; its failure was not misreported as an application failure or a successful check.
- Desktop list/detail and complete configuration were inspected visually. Dedicated 390/768 CSS-pixel iframe renders used isolated Chrome profiles, not the user's profile. Excess mobile header height was found, corrected with explicit grid row tracks, and re-rendered successfully. Temporary fixture services, accounts and browser profiles were cleaned up.
- The local preview was started at `http://127.0.0.1:47825/`, connected to the already-running `http://127.0.0.1:47821/`. Public assets matched the generated module, unauthenticated session returned 401, and `/legacy` returned the fixed original Console URL. The preview service is intentionally left running for the user; its address/process is ephemeral, not a deployment guarantee. Restart with `bun run console:preview` from the execution worktree if needed.

The UI routing state currently lives in the app coordinator rather than a separately exported router module. This first workflow does not mark every A2 generic controller, every A3/A4 feature, or the A6 production cutover complete.

**A2.1 verification:** 80 focused tests, two-stage review, real A1 browser-graph execution and two isolated guard mutations passed. The full regression passed 2,364 tests with one skip across 180 files; both type checks, generated parity and compilation passed. A0 files plus `client/entry.ts` and `generated.ts` stayed byte-identical. This request-core slice was subsequently committed at `bb14833`; the earlier clean release proof applies specifically to `9c81da6`. New session/editor/Agent-page work remains uncommitted.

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

**Integration progress (2026-09-28; not release acceptance):** All existing management feature factories are now mounted by the V2 app: connections, installations, robots, routines, runs, announcements, knowledge, workspaces, existing Skills, settings, accounts and provisions. Account-only sessions cannot mount or fetch operator pages even through direct hash navigation. Independent reviews exposed and reproduced cross-form draft loss, navigation-triggered query execution, stale candidate editors, missing manual KB fallback, missing repin choice, unavailable-workspace mismatch and test-send authorization races. The corrected client paths retain explicit choices; test sends now carry a displayed revision and credential generation checked by the server. Further review of late send health and provider-error redaction remains in progress. The production asset facade has not switched.

Focused integration verification passed 109 app/connection/installation/robot tests, and 72 knowledge/workspace/Skill/shared-form/test-send API tests. These are scoped results, not a clean compiled release or a complete real-browser parity proof. The generic feature Save-and-leave/history-restoration race was reproduced and fixed; browser and server typechecking both passed after removing a test type-import that crossed the DOM boundary.

**Round-1 review fix receipt (2026-09-28; uncommitted):** five parallel read-only reviews (client core/session, facade/server, knowledge scope, telemetry, features/UI) returned 1 critical, 16 important and 24 minor findings; every critical/important item was reproduced before fixing. Fixed in the client: failed list reads no longer render as empty states (announcements and runs keep prior rows and say 尚未读取… on a first failure, mirroring routines); the stranded-navigation class is retired at the contract level (`FeaturePage.beforeLeave` now documents "a dead page holds nothing it can protect", all eleven features return true when not current, robots/connections/installations offer an explicit stay/leave choice when a fenced write's outcome is unknown, and the shell valves off a refusal from a detached page and publishes a notice for every legitimate refusal); wrong-password logins now show the server's credential copy because allowlisted 401 codes win over the generic unauthorized mapping while admin 401 bodies are still never awaited; run detail redacts transport diagnostics (task.errorText, deliveries/notification lastError) through a shared core/redact.ts helper while agent output stays verbatim; the managed-knowledge import table and the connections/installations discovery tables scroll instead of clipping; confirmations name their target and verb (routines, robots binding toggle, installations, runs retry/cancel) and robot enable/disable now confirms with binding count; telemetry's inline styles moved to CSS classes; historyMove gained a 1.5s watchdog with re-anchoring; the fragment token no longer outlives its restore closure. Fixed in knowledge: the connection version no longer fences live reads when sibling SQLite journals appear in the account root (root contributes identity only), a transient Registry read error denies one request instead of closing the coordinator forever (with a fixed-code warn), and private-shaped server ids are a local backstop against a mislabelling control bridge (mislabel as public fails closed; foreign run-scoped rows are never selected). Fixed in telemetry/aerie by two agents with red-green and mutation evidence: cursor pinning by uninterpretable rows, discovery-id pinning, collector retirement/negative caching/one-shot bound replay, diagnostic rate limiting, the legacy public KnowLoom bearer retirement through the trusted bridge, AerieProcessError codes surviving scoped execution, repositoryId argv grammar, and the compiled smoke now fetches both shell assets and gates on structural shell markers. **Open item, real-browser only — CLOSED in round 2:** a fragment-token boot in a real Chromium reached `/api/admin/v1/session` with 200 yet ended on the auth screen with only auth-mode and logout-epoch persisted, while the explicit operator login persisted all four keys and worked; the 134 session harness tests and 1202 console-client tests did not reproduce it, and it failed conservative (login screen, no partial authority). Root cause found in round 2: when the console document is already live at that origin the arrival is a *same-document* navigation, so `entry.ts` never re-runs and the not-ready route rewrote the fragment away before the credential could be consumed. `locationChanged` now consumes an incoming `#token=…` itself (shape-checked, closure-cleared), with a regression test, and the behaviour is re-verified in real Chromium — see the round-2 receipts below.

**Real-browser walkthrough receipt (2026-09-28; uncommitted):** driven against a source-mode console on a throwaway data dir seeded with one Agent, one signed robot plus binding, one daily routine and one coding workspace. All 16 routes mount and navigate with zero horizontal overflow at the 627px real viewport (the same `max-width: 800px` branch as 768px): single-column app, static top sidebar with wrapped nav, hidden workspace label. Zero console messages and zero CSP violations across the whole walk; the served document carries `default-src 'self'; script-src 'self'; style-src 'self'; …` with `no-store`, and the bundle contains no external URL, font, `@import` or inline handler (the only `https://` literal is the inert `https://console.invalid` parse base). Native validity, focus and route-return checks: the create/editor forms expose real `required` controls that report `checkValidity() === false` when empty; selecting a list row moves focus to the detail panel (`tabindex="-1"`) and writes `#agents?selected=…`; 完整配置 opens `#agents/<id>/edit` and 返回列表 restores the remembered selected route with the detail reopened; cancel discards the draft; logout from an open editor purges the form and returns to the auth screen. Two defects found and fixed: the operator navigation brick above, and a 9px document-level horizontal overflow on 设置/帐号管理/平台供给 where 620px-min tables lacked a scroll container (now wrapped in the existing `.table-scroll` pattern; measured 0 after). Known limits, stated plainly: opening an editor does not move keyboard focus into it (list→detail focus works); no viewport narrower than 627px was obtainable in this environment (popup blocked by the browser, iframe blocked by the app's own `frame-ancestors 'none'`, the external connector cannot resize), so the `max-width: 520px` branch is verified only by static rule review plus DOM-harness tests, and narrow-branch pixel capture is unavailable.

**Round-2 real-browser re-check (2026-09-29; uncommitted):** the walkthrough console was restarted from current source on a throwaway data dir (`--port 47912`) and driven in a real Chromium at the only obtainable viewport, 627x742. The round-1 open item is **closed**: after an explicit logout (auth screen shown, `voxloom.console.token` purged), a same-document `location.hash = "#token=…"` arrival — no reload, so `entry.ts` never re-runs — restores the operator session, re-persists the token, rewrites the URL to `#agents` and leaves no credential in the address bar. Zero console messages and zero CSP violations across the walk. Overflow re-measured after the new `tableScroll` wrappers: `documentElement` and `body` both 0px on 主动广播, 定时任务 and 运行记录; the 定时任务 list table (620px, the widest of the three) is inside a `.table-scroll` container. Stated limit: the walkthrough data dir holds no broadcast records and no coding tasks, so the 主动广播 and 运行记录 tables never rendered a row — their wrapping is verified by code (same `tableScroll` helper, asserted by the bundle tests) but not by pixel measurement, and no viewport narrower than 627px remains obtainable in this environment, so the merged `max-width: 520px` block is still verified by rule review and DOM-harness tests only.

**Round-2 review fix receipt (2026-09-29; uncommitted):** five read-only review agents plus a server-side deep review returned 1 critical, 5 important and 18 minor findings on the round-1 result; every important item was reproduced RED before fixing and mutation-checked after. Client: a same-document `#token=…` arrival is now consumed by `locationChanged` (the round-1 open item — the credential was being rewritten away when the console document was already live, so an open-URL login landed on the auth screen) with a ≥16-char shape check, closure clearing and a regression test; the history watchdog re-anchors to the browser's real entry and rewrites the URL to the route on screen instead of adopting an unrendered destination, then re-renders, so a stranded traversal recovers with its draft intact; every refused navigation now names its reason (shell action, busy page, pending history move, fenced traversal) and `renderRoute` clears refusal copy so it cannot sit on the next page — all three notices and the clearing are mutation-proven; `beforeLeave` checks `!current()` before `isBusy()` in all eleven features and `dispose()` resets `busy`/`form` in feature-form, robots, connections and installations; `boundedJson` bounds encoded bytes rather than decoded characters and honours the caller's abort signal; run detail redacts camelCase `reasonCode` as well as snake_case (`leaseOwner` deliberately stays readable: it is a `voxloom-<lane>:<pid>` worker label, not a diagnostic); the dream-journal failure leaf is redacted; announcements/routines/runs list tables scroll; runs clears rows when the selected scope disappears; routines resets `listLoaded` on dispose and imports `safeDiagnostic` from `core/redact`; the duplicate 520px media block is merged. One round-2 item was reverted after a mutation test survived: restoring the cursor on a REFUSED traversal is unreachable, because `saving()` already restores for a busy page and every refusal implies `dirty()` (robots/connections/installations define `isDirty` as `blocked || form.isDirty()`), so the traversal was always guarded; the notice is kept and is covered. Server: retention no longer un-retires settled runs — `settled()` treats a `pruned_before_*` range as permanent and `ingestPage` keeps that marker instead of relabelling our own pruning as `sequence_gap` (reproduced: gap flipped and polls went 1→5 per run forever); legacy public `knowloom` retirement is one-shot per repository (gated on `enabled === true`), degrades to one bounded diagnostic instead of stranding the run, and is now shared by BOTH executors — the embedded Runtime's own store (`<root>/runtime/coding/mcp-integrations.json`) held the same account-wide bearer and was previously never retired; a telemetry ledger failure no longer blocks message intake, run submission or prompt completion (the run proceeds unattributed and stays discoverable), while collector construction at startup stays fatal by explicit design; the per-request knowledge authority-read warn is rate-limited through a shared `src/observability/diagnostic-limiter.ts` (extracted from telemetry so knowledge/aerie need no telemetry import). Two minors were also fixed (whitespace-tolerant `json_extract` ban; `isScopeServerId` tied to 100 real mints). Deferred with reasons, not accepted as done: the reserved-name provenance gap needs a coordinated inventory-schema change (the trusted lane exposes only id/enabled/run_scoped/status/available); `source_history_lost` retirement would trade RPC churn for permanent evidence loss; `TelemetryOverview.sources` describes window contents, not liveness, and no client renders it; prune space reclamation and row budgeting; the submissions-ledger symlink guard belongs in the ledger's own opener, which is equally unvalidated, so a prune-only guard adds no boundary. Verification: `bun test` 3622 pass / 1 skip / 0 fail across 223 files (with `VOXLOOM_TEST_KNOWLOOM_SOURCE=.qoder/knowloom-console-v2`, the managed-capable KnowLoom pin the C2 receipt requires), console-client 1206/0 after rebuilding the bundle, telemetry 316/0, knowledge+aerie+runtime-host 194/0, both typechecks clean; `compile`/`smoke:compiled` remain gated on a clean committed tree by design. Round-3 review of exactly these fixes is in flight.

**Round-3 review fix receipt (2026-09-29; uncommitted):** an independent adversarial re-review of the round-2 server fixes returned no Critical, one Important and nine Minor findings, with six mutations of my own guards all killed and every file restored under `shasum -a 256 -c`. The Important finding was a defect I had introduced: `settled()` retired a run touched by retention **regardless of its state**, so a run that was still `running` (or merely behind) when the window moved was frozen forever — its remaining facts were never collected, and invisibly, because `coverage` reads `partial` and `pendingRunCount` does not count a run whose `sequence` and `latest_sequence` froze together. It is reachable at every host start, since retention runs when the writable store opens and the collector starts immediately after. Reproduced RED first (polls stayed at 1 while the source produced more; the reviewer's own driver showed a `running` run stuck at sequence 1 against a source high-water mark of 50), then fixed so a pruned prefix removes only the gap condition, not the terminal-and-caught-up requirement; the new test "a pruned run that has not finished keeps collecting its remaining facts" pins it and the earlier settled-run test still holds. Minors fixed: an unusable inventory no longer caches a repository as retired (it returns false and releases one bounded `inventory_unusable` diagnostic, so the next Run retries); the diagnostic limiter tolerates a backwards clock step instead of freezing a code for the size of the jump (tested, mutation-proven); the unbounded `warnKnowloomMcp` is no longer exported, leaving the bounded wrapper as the only path to stderr; `markGap`'s deliberate charset split from the retention marker is documented; both host degradation tests now assert the documented consequence rather than only survival — the run is still registered with `source: "unknown"`, null agent/installation and retained facts, and the completion path asserts it did **not** fail with `telemetry_completion_prepare_failed` alongside the transport code; and standalone non-Registry hosts retire the same legacy row from the inventory they already read (the deleted writer needed no Registry), tested and mutation-proven. Deferred with reasons: retention still recurs only when a writable store opens — the header comment now says exactly that instead of promising unbounded-growth protection, because recurring in-process pruning needs a bounded row budget and space reclamation first (a 200k-row pass costs ~0.6s synchronously and reclaims no file space), and those two are tracked together; and with the Important fix in place a `pruned_before_*` label can mask a genuine source `sequence_gap` on the same run — `gap` is a single slot, `coverage` still reports `partial`, and separating them means comparing the missing range against the cutoff encoded in the marker. Verification after these fixes: 514 pass / 0 fail across the 22 affected telemetry, knowledge, aerie and runtime-host files, both typechecks clean, and the whole-repo suite at **3624 pass / 1 skip / 0 fail** across 223 files (exit 0, with the C2 KnowLoom pin).

**Round-3 client review fix receipt (2026-09-29; uncommitted):** an independent adversarial re-review of the round-2 client fixes returned no Critical, four Important and five Minor findings, ran 15 mutations of my own guards, and separately **upheld the item I had reverted** — it walked every refusal path in all fifteen features and confirmed that `saving()` (which includes a busy page) restores the cursor early and that every remaining refusal implies `dirty()`, hence `guarded`, so an extra `moveHistory(source)` in the refusal branch is unreachable. Fixed: (1) five `beforeLeave` implementations still tested busy before currency (`ui/feature-form`, routines, knowledge/view, workspaces/view, extensions/view) — my round-2 batch had reordered the three index features correctly but inserted the currency check after the busy check in these five; all are currency-first now, and this one is labelled honestly as **latent, not test-detectable** (reverting the order trips only the two bundle-staleness guards) — it is contract conformance, safe today because every transition to a non-ready session runs `dispose()`, which now clears busy. (2) The watchdog's `renderRoute()` half was load-bearing with zero coverage: `traverse` leaves a feature and only then awaits the destination move, and `dispose()` in robots/connections/installations/managed-knowledge clears children but not the node, so a timed-out move left an inert husk whose handlers all no-op. A new test reaches exactly that path (source restore released by hand, destination move held, 1.7s watchdog) and asserts a rebuilt live page — a fresh `/models` read — plus the cancellation copy; deleting `renderRoute()` now fails it. (3) The three "history never came back" abandonments (navigate's position guard, traverse's source restore, traverse's destination move) now publish copy instead of returning silently. (4) `DIAGNOSTIC_KEY` only gated object leaves, so a diagnostic **array element** or a nested object one level deeper rendered verbatim; `metadata()` now threads a diagnostic flag through the whole subtree while agent output stays verbatim, and the end-to-end redaction test carries `lastErrors: [secret, benign]` plus `nested.lastError.detail`, asserting the secret never appears and the benign sibling stays readable (mutation-proven). Minors: a same-document `#token=` arrival stamped the new history entry with the **old** position, leaving two entries sharing one label so the next Back press was swallowed — now `position = at` before the rewrite (tested, mutation-proven); the ≥16 credential-shape bound is tested (a short fragment stays a route: nothing persisted, no bearer sent); `boundedJson`'s cap is tested with a body whose character count is under the cap but whose UTF-8 byte count is over it, which kills both the char-counting and the no-cap mutations; two round-2 changes are unobservable by construction and are kept as state hygiene rather than claimed as covered (`feature-form.dispose()` clearing busy, and runs clearing rows when the selected scope disappears — both render paths were already correct); and the library-leave header comment, which overstated which guard protects the operator leave, now names both guards and states that the suite pins the outcome. The reviewer also verified independently: no `innerHTML`/`eval`/external URL/`@import` anywhere in the client, exactly one `max-width: 520px` block per stylesheet with disjoint selector sets, bundle order producing the intended cascade, `console:build` a byte-identical no-op, and the new tests asserting product DOM/URL/history rather than mock internals. Verification: console-client **1210 pass / 0 fail**, both typechecks clean, and the whole-repo suite at **3627 pass / 1 skip / 0 fail** across 223 files (exit 0, with the C2 KnowLoom pin); the working tree stayed at 138 uncommitted entries throughout.

**Round-4 convergence review receipt (2026-09-29; uncommitted):** a fourth, delta-scoped adversarial review of the round-3 fixes returned **no Critical and no Important** findings, confirmed all ten delta items correct, ran nine mutations (five killed, four survivors that were coverage gaps rather than defects) and left the tree byte-identical. Six of its seven Minors are now fixed and mutation-proven. (1) `retireLegacyPublicKnowloom`'s unusable-inventory guard had zero coverage — a direct test now pins that a missing/non-array `servers` returns false, writes nothing, and leaves the next Run able to retire, that a live legacy row produces exactly one `{type:http, url:discard-port, enabled:false, headers:{}}` write, that an already-disabled row stops matching, and that a control-lane refusal returns false instead of throwing. (2) The navigate pointer-guard notice was **removed rather than tested**: that branch only runs when something else already moved the browser's pointer (a traversal or the watchdog re-anchor), and that path owns the outcome and has re-rendered, so copy there would be redundant or wrong; both traverse notices are now asserted instead (the watchdog test pins 本次返回已取消, the husk test pins 本次切换已取消). (3) The `if (valid())` guards are labelled in-code as belt-and-braces (moveHistory already returns false for an invalid waiter and `reset()` nulls `shellMessage`) rather than implied to be covered. (5) The redaction pattern was **tightened**: the loose `SEC[a-z0-9]` alternative under a case-insensitive flag matched any "sec" plus an alnum, so it hid ordinary operator-facing text — "retry in 5 seconds", "second attempt failed", "timeout after 30 seconds", "see section 3 of the runbook", "insecure channel" — and the new subtree threading widened that blast radius. It is now `\bSEC[0-9a-f]{8,}`, the real channel-secret shape, with the URL/access-token/secret/fingerprint/notify-robot alternatives unchanged; two fixtures that used a synthetic `SECprivate` stand-in were updated to a realistic `SEC0123456789abcdef`, and a unit case now pins both directions (a realistic secret is hidden, seven benign strings survive verbatim). (6) The unusable-inventory reason got its own limiter code so it can neither suppress nor be suppressed by a refused write. (7) The stale-notice class was fixed at its source: `toggle`'s `finally` clears the shell notice because the action reports its own outcome in the list, so a refusal notice cannot outlive the action it complained about — asserted in the navigate-refusal test. One Minor was **rejected with reasons**: the suggestion to stop `markGap` from ever superseding a retention marker. A later `not_found`/`stale_run_event_sequence` is the more actionable fact and it retires the run; preserving the retention marker there would keep polling a source that provably cannot answer, which is exactly the churn the round-2 fix removed, and the pruned range is not lost — it remains in `telemetry_retention` and the query layer still surfaces it through its own retention reason. The `markGap` comment now claims only what holds (no caller can forge a marker) and documents the intended supersession. Verification after these fixes: console-client **1210 pass / 0 fail**, **496 pass / 0 fail** across the 19 affected telemetry/knowledge/aerie/runtime-host files, both typechecks clean, `console:build` byte-identical, working tree still 138 uncommitted entries, and the whole-repo suite at **3628 pass / 1 skip / 0 fail** across 223 files (exit 0, with the C2 KnowLoom pin). This is the convergence point: four review rounds went 1 critical + 16 important, then 1 critical + 5 important, then 0 critical + 5 important, then 0 critical + 0 important with only polish items, all of which are now fixed or rejected with recorded reasons.

**Verify stage attribution (2026-09-29; uncommitted):** `bun run verify` was run end to end with the C2 KnowLoom pin (`VOXLOOM_TEST_KNOWLOOM_SOURCE=.qoder/knowloom-console-v2`). Stage 1 `bun test`: **3623 pass / 1 skip / 0 fail** across 223 files (the skip is the PID-namespace mutex recovery case; the previously red `managed-knowledge-e2e` file passes 2/2 with 536 assertions once the pin names the managed-capable KnowLoom branch — with the default `../knowloom` pin it fails loudly by design because master implements only `ensure`/`stop`/`reconcile`, so `POST /v1/tenants/{account}/management` returns 404 and the console reports 503 `managed_supervisor_unavailable`). Stage 2 `typecheck`: clean for both the server and `tsconfig.console.json`. Stage 3 `compile`: **red, cross-repository, not a VoxLoom defect** — `package.json` declares `@aerie/agent-core: file:../flyclaw-runtime/agent-core` (sibling master `431038b0`) while `node_modules/@aerie/agent-core` is symlinked to the unmerged Runtime candidate `.qoder/runtime-console-v2/agent-core` (`9efdbdf2`, dirty), and the provenance gate compares every tracked file of the declared source against the installed package; the first difference is `README.md`, with real divergence on both sides (`src/contracts/pty.ts` and `src/in-process/host-terminal.ts` exist only in master; the candidate carries the console-v2 MCP-scope work). Re-running compile with the supported override `VOXLOOM_RUNTIME_SOURCE_ROOT=.qoder/runtime-console-v2` succeeds (`dist/voxloom`, 1079 modules, 2 neutralized build paths), which isolates the dependency declaration as the only stage-3 blocker. Stage 4 `smoke:compiled`: **red at `compiled provenance has a stale Runtime revision`** for the same reason (the binary is stamped `9efdbdf2`, the expectation is derived from the declared sibling), and it would additionally fail `compiled provenance is dirty` while VoxLoom (`bb14833` + 138 uncommitted entries) and the Runtime candidate are uncommitted. Closing stages 3 and 4 therefore requires two authorized actions, in this order: merge or rebase the Runtime candidate into the sibling repository and refresh the declared dependency to that exact revision (never weaken the provenance rule), then commit the VoxLoom tree. No compiled binary is claimed as verified in this round.

**A6 cutover completion and real-browser findings (2026-09-28; uncommitted):** the production facade `src/admin/console-assets.ts` is now an 8-line re-export of `src/admin/console/generated.ts`; the 1799-line legacy browser implementation is deleted and no dual-UI branch remains. `scripts/smoke-compiled.ts` gates the compiled shell on the new markers (200, CSP `default-src 'self'`, `VoxLoom 控制台`, external `/assets/console.js` and `/assets/console.css`, no inline script, no `style=` attribute, token never reflected). Legacy `CONSOLE_*` assertions were retired only after direct-controller equivalents landed: robot-console-ui (28 declarations) into console-client robots/announcements/connections/request-core, routine-console-ui (34) into console-client routines/app, plus the single chat-publication, announcement-surfaces and admin-service console assertions; `tests/console-server.test.ts` now asserts the shell and its assets over real HTTP. The real-browser walkthrough then found a blocking defect the DOM harness had missed: 个人知识库 mounts for platform operators but its liveness predicate requires a personal session, and `discardDraft()` returned false for such a session, so `beforeLeave()` refused every later navigation and silently stranded the whole console on that page. Fixed by letting a scope that can never own personal knowledge leave unconditionally while in-flight uploads still block, and by hiding the empty work panels on the denied page; `tests/console-client/library-leave.test.ts` covers both halves and fails when the old guard is restored. The five B2 delivery hardening items were independently verified with ten caught mutations (closed reason-code enum, per-source association, realpath'd account root, cached sidecar DDL with a bounded busy budget, wired fixed-code diagnostic); four ranked follow-ups remain non-blocking. Separately, the isolated Runtime candidate still carries two regressions against its own base (`runtime.coding.resend_run` refusing predecessors without durable admission, and a first-goal worker deadline case); they block the Runtime merge gate, not this Console release line.

**A6 cutover progress (2026-09-28; uncommitted):** the transitional escape hatch is gone from the client — the sidebar no longer renders "其余页面正在迁移" or a `/legacy` link, `navigate()` lost its legacy branch, and the preview server now 404s `/legacy` instead of redirecting; 78 navigation/preview tests pass and the checked-in generated bundle was regenerated. A full old→new assertion inventory produced a per-case migration map for the seven legacy `CONSOLE_*` suites, which showed real gaps rather than mere duplication; the equivalent new-client cases for robot confirmation/binding, routine history and mutation matrices, Agent effort/provider option truthfulness and the remaining persistent-login re-entrancy branches are being added before any legacy assertion is retired. Two real defects surfaced from that work and were fixed: an unsupported `param_format` (for example `anthropic_thinking`) still offered OpenAI effort levels, and a failed routine list rendered as "暂无符合条件的定时任务", conflating a read failure with an empty result. The production facade `src/admin/console-assets.ts` still contains the legacy implementation; switching it to the generated reexports, updating `scripts/smoke-compiled.ts` and the production HTML assertions, and retiring the legacy suites remain open.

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

**Verified execution seams:** `runtime.coding.run_events` returns `{events,after_sequence,next_sequence,latest_sequence,has_more,run_status}`; each event contains `cursor,projection_position,run_id,sequence,contract_version,type,data,occurred_at`. The RPC argument is the public coding run ID, while each event's `run_id` is the raw AgentRun/task ID. `RuntimeHost.run()` obtains the public ID before `onStarted` and follows that exact public mapping. Global `runtime.coding.events` can discover `task.created` and attempt lifecycle events via `data.coding_run_id`; do not rely on internal `run_started/run_completed` emissions whose default emitter is empty. Its monitor cursor is in-memory only, so the new collector needs its own durable global/run cursors.

`TaskRunner.execute` already has installation/task/agent/attempt attribution and records accepted runtime IDs; pre-submit correlation and accepted-ID mapping must be persisted across the acceptance window. Isolated chat can pass its actual Agent/revision/scope context. Intake currently needs its already-known `agentId`/`inboxId` (and installation) promoted through the `UnifiedIntakeInput` type; do not infer a coding task or attempt before one exists. `modelCompletePrompt` currently discards usage; a versioned metadata seam is required without changing its tool-free contract. Collector initialization/drain belongs in RuntimeHost start/close, and administrative reads must not broaden its config-only dispatch facade.

**Current B implementation (2026-09-28; uncommitted):** `src/telemetry/{normalize,store,attribution,collector,runtime-telemetry,query}.ts` now implement sanitized facts, pre-submission metadata, independent bounded replay and typed bounded read projections. RuntimeHost and actual foreground/routine/dream/task call sites carry informational attribution independently of authority grants. The four foundation modules passed independent specification review with 144 tests; the first real embedded-host tests passed both ordinary completion and failed delivery callback. A regression that allowed telemetry preparation to hide Runtime's own Skill identity error was reproduced and fixed by moving preparation after authority validation, immediately before submission/reply mutation; exact replay preserves the original ledger rather than rewriting it from current inputs. Query and HTTP/UI work continue through review.

Companion source work is isolated at `.qoder/runtime-console-v2` (`console-v2-telemetry`, base `9efdbdf2`) and `.qoder/knowloom-console-v2` (`console-v2-managed-knowledge`, base `d6bf1ee`). Original sibling master checkouts and KnowLoom's unrelated version edits remain untouched. The Runtime candidate adds a separate versioned completion-observation journal/read API; its focused 26 tests and specification review passed. VoxLoom's development dependency temporarily uses a directory symlink at `node_modules/@aerie/agent-core` to this isolated Runtime's `agent-core` directory; package.json and bun.lock bytes are unchanged. Other packages were restored using ordinary frozen installation. Using Bun's symlink backend for every dependency caused TypeScript to lose Bun declarations; using copied Runtime sources lost its repository-level migration-fixture layout. The single directory link preserves both boundaries, and the prior generated package directory is retained at `.qoder/agent-core-before-console-telemetry`. No linked dependency source was edited. Ordinary frozen installation still resolves the declared original sibling, so final source integration and clean provenance validation remain open gates—not waived by this local development override.

**Runtime candidate regression receipt (2026-09-28; uncommitted):** a base-vs-candidate experiment (pristine `9efdbdf2` copy at /tmp/fcr-base-9efdbdf2: 115 pass / 0 fail on the two affected files; candidate: 2 fail) proved two candidate regressions rather than flakes. Both are now fixed in the candidate: `runtime.coding.resend_run` no longer refuses predecessors that lack durable admission when their retained catalog carries no MCP scope (`inheritedMcpSelection` in `agent-core/src/rpc-server/mcp-scope.ts:140-148` — missing predecessor or a scoped predecessor without admission still fails closed, and a caller-supplied scope on an unscoped predecessor is still refused), and the `firstGoal real worker: deadline:*` scenarios now set `FLYCLAW_HOOKS_COMPAT=none` inside the scenario harness because the developer machine's user-level Stop hook consumed ~0.6s of the two-second wall budget the scenarios assert on; the deadline assertions themselves are unchanged. The candidate's two affected files plus the mcp-scope suites return to green; the merge into the sibling repository remains a separate open gate.

### B1. Persistence and read APIs

Implement an append/dedup/advance transaction for the projection's own cursor. Its deduplication key is tenant, Runtime data identity, raw stream run ID and sequence. Retain contract version in the compared record, not as a way to admit a second copy at the same stream position. Reject conflicting duplicate content or contract versions. Cursor advancement occurs only after accepted projection, independently of response delivery.

Expose bounded, paged query results for overview, Agent comparison, runs and one run's stages. Compute time windows and denominators on the server. Keep raw known quantities and normalized presentation quantities distinct. Use a specific unavailable/partial state instead of zero.

Backfill retained streams; record source retention boundaries and purge gaps. Add scope tests for two tenants and multiple Agents sharing a provider/request ID. No raw-stream passthrough endpoint to the browser.

### B2. Completion-only coverage and frontend integration

Runtime's `modelCompletePrompt()` path needs an additive, versioned usage observation seam for isolated chat/intake; do not claim coverage from the coding stream alone. Preserve existing completion return behavior and test callers.

Wire the approved telemetry views to real query results. Pricing remains unavailable unless an authoritative currency/price source is configured. Reservation cost is never labelled actual spend. Cache-subset and cache-additional providers receive different arithmetic; context-pressure rows are not summed as token spend.

**Required negative fixtures:** repeated stream page; restart after insert/before cursor acknowledgment; successor/resume; model retry; cancellation; missing usage; unknown cache; absent cost; purged details; overlapping request IDs; late output after scope invalidation.

**Release B acceptance:** an actual controlled read-only run can be traced from Console to durable model/tool/delivery facts, correct totals survive restart/replay, and unknown/purged paths remain visible. Real model invocation/cost requires separate user authorization.

**B2 delivery-detail receipt (2026-09-28; uncommitted):** run detail now carries a separate bounded delivery-evidence section built only from retained durable sources: Registry outbound/card snapshots (explicitly labelled latest snapshots, never physical send counts), chat completion joined through its real invocation `request_id`, coding facts scoped to a task attempt, announcement history/target projections, and routine links recorded in an append-only sidecar at the moment of real execution and real enqueue. Missing or legacy links stay `unavailable`; conflicting executions are `ambiguous` rather than overwritten; the reader is read-only, identity-checked, symlink-rejecting and capped at 200 records with explicit truncation, and it does not change model totals or stage cursors. `src/app.ts` now supplies the routine runtime identity and data root. An independent read-only review found no blocking issue and reproduced the guards with 24 probes and 18 mutants; it left five non-blocking items (missing regression tests for three load-bearing guards, coding `reasonCode` not enum-whitelisted before exposure, `association` being a single cross-source scalar, a symlinked account root failing the whole telemetry surface closed, and per-call sidecar DDL with no wired `onTelemetryError`). Those are tracked as B2 follow-ups, not accepted as done.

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

**Current source findings:** supervised tenant children currently run the MCP ASGI application only, not the control REST router. The supervisor credential (`X-KnowLoom-Supervise-Token`), tenant MCP Bearer and control credential (`X-KnowLoom-Control-Token`) are distinct; replacing `/mcp` with a control path or treating loopback session bootstrap as user authorization is invalid. The managed write transport must be added explicitly and must not give a model the management credential. Existing workspace initialization, source importing, control jobs and active-release publishing are reusable, but browser create/upload/staging and a separate activation boundary do not exist yet. Current source import overwrites raw versions, while refresh treats missing local files as deletion; immutable source versions, source membership and retrieval eligibility must precede DWS reconciliation. Runtime and Aerie currently receive the account-level MCP endpoint rather than an enforced Agent KB intersection; the unused scope server also needs strict empty-scope denial, upstream authentication and complete tool/catalog filtering before it is a valid K-READ gate.

### C1. KnowLoom-owned sources and content versions

**Current implementation receipt (2026-09-28; not C acceptance):** the isolated KnowLoom branch now has `core/managed/{models,store,uploads,builds,normalize_worker,transport,read_guard}.py` and a separate managed ASGI surface. Sources use immutable original-byte blobs, versioned manifests, command receipts and an atomic HEAD pointer; managed source ownership is never inferred from an old CLI workspace. Staging supports 64 KiB chunks, bounded ZIP/Office inspection, explicit omission acknowledgements and additive import. Candidate builds use stable document IDs and `minimal_fts`, and do not publish until a revision/generation-checked activation. Review found and fixed long root-lock I/O, malformed-YAML listing failure, ZIP directory local-header/size bypasses, staging quota accidentally counting permanent originals, activation recovery after an intervening source change, and silently unsearchable headingless/preamble text. Main-agent revalidation passed **184 tests** across managed sources, uploads and builds. This does not establish complete serving or UI acceptance.

The managed child receives a distinct management credential through an inherited, bounded FD. An authenticated supervisor descriptor operation returns only the selected account's ready child/generation. The new root-only VoxLoom gateway maps `/api/admin/v1/knowledge/manage` to the child's allowlisted `/api/managed/v1` routes; personal cookie identity and the captured account header must agree. Operator/worker transport credentials cannot impersonate a personal owner. Actual isolated ASGI health/capability/catalog responses were inspected without user data. Persistent build-job integration, frontend workflow, final response-time read fences, export/restore and global parity remain under implementation/review.

K-READ investigation confirmed that the previous Runtime/Aerie contract only pinned MCP descriptor digests while resolving shared repository configuration. It had no run-scoped server selection; prompt instructions and repeated per-Agent upserts were not sufficient. A versioned explicit run selection and private run-scoped server visibility are being added in the isolated Runtime branch, with a corresponding isolated Aerie branch at `.qoder/aerie-console-v2` (`console-v2-knowledge-scope`, base `461810c3`). The original Aerie checkout's unrelated TUI/runtime-client edits remain untouched. Its isolated Runtime-client baseline passed **328 tests** after installing the CLI and TUI preload dependencies. Do not describe KB selection as enforced until both consumers and the actual tool-call boundary pass their scope tests.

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

**C2 implementation receipt (2026-09-28; uncommitted, not release acceptance):** the browser workflow now runs against the real root gateway and a separately supervised KnowLoom: chunked (>64KiB) Markdown and nested-ZIP upload, per-entry outcomes, explicit import with server-projected recovery metadata, durable detached build jobs, review, explicit activation and explicit Agent association. `tests/managed-knowledge-e2e.test.ts` was rerun independently by the main thread (2 passed / 536 assertions) and proves two accounts with same-named KBs and different sentinel content, no retrieval before activation, foreign KB/job/stage/original denial, restart retention of stage receipt/job/publication, and source-disable denial of originals and old snapshot bodies while another account stays queryable. It requires `VOXLOOM_TEST_KNOWLOOM_SOURCE` to point at a managed-capable KnowLoom checkout; until the K candidate is integrated into the sibling checkout, a plain `bun test` fails that file loudly by design rather than skipping it.

Per-Run knowledge enforcement is now wired into both executors rather than left as prompt text. The embedded Runtime path is proven by `tests/knowloom-tenant-runtime.test.ts`: a real Run exposes and executes only the scoped KnowLoom tools, the private run-scoped credential lives in a 0600 SQLite store whose bytes never contain the upstream bearer, credential rotation is picked up, and removing the endpoint denies the next Run. The external Aerie path consumes the trusted `config mcp upsert/inventory` control bridge (credential only on control stdin, never in run stdin/argv/environment) plus `--mcp-scope-json` on run/resume/resend, with a secret-free capability preflight before any scoped bearer is issued; 51 W-side adapter/protocol/process tests and the A-side CLI suites pass. The legacy shared `knowloom` MCP upsert and the `knowloom query --kb` prompt fallback are gone from the execution path.

Three integration defects were found and fixed while wiring this: the account proxy leaked tenant traffic to an inherited HTTP(S) proxy (now loopback-direct, asserted by `tests/knowloom-transport-proxy.test.ts`); an observed catalog denial did not retire an older in-flight request, so a restored catalog could revive its body (now an observed denial is latched per grant); and knowledge preparation treated an unresolvable or paused installation as a hard error, which broke unrelated human-triggered runs (it now narrows to no knowledge, while a conflicting installation owner, a missing Agent snapshot, a disabled Agent or a non-local Agent still fail closed). Scope identity is the run subject (executor, origin, Agent): a durable replay may carry a bumped Agent revision or a rebind and keeps the frozen capture, whereas a different Agent or executor is a hard conflict. Legacy unscoped Runs remain readable but cannot be replied to or resubmitted; the host says so explicitly instead of silently attaching today's authority. `doctor --deep` passes again after its pre-crash submission was corrected to carry the same attribution the real executor uses.

Still open for C2/C4: knowledge export/restore (design reviewed, core implementation in progress), complete retention/KB-deletion semantics, the residual Studio/dashboard readers that bypass the managed read fences, independent review of the managed job/gateway/UI layers, and the live usable-workflow proof on a real installation.

### C3. DWS connector and synchronization lifecycle

**VoxLoom proposed paths:**

```text
src/connectors/dws/{model,process,authorization,profile,documents}.ts
src/knowledge/sources/{model,service,scope}.ts
src/knowledge/sync/{model,scheduler,worker,checkpoint,ledger}.ts
```

These names define responsibilities; exact external payloads are frozen at C0, not guessed here. The process adapter uses argv and scoped environment, never shell-interpolated commands or model-selected `--profile` values. Machine-readable device output must be proven before UI integration; if the CLI lacks the necessary structured authorization envelope, obtain a supported contract instead of screen-scraping a terminal login.

**Verified external blocker (2026-09-28):** the installed `dws` is Ali edition 1.0.62 (`eb0e82c`). Read-only version/help/schema inspection found `auth login --device --no-browser`, but no supported structured pending-device begin/status/cancel envelope; exact auth schema paths are unavailable. `auth status --profile` concerns an existing credential slot and may refresh it, not a pending device flow. `DWS_CONFIG_DIR` separates configuration, while the documented encrypted credential store is a separate shared location; binary symbol names such as `DWS_KEYCHAIN_DIR` are not proof of isolation or cleanup semantics. No authentication, profile listing, credential export or real document access was attempted. D-AUTH remains blocked pending a supported device/vault contract. Directory list paging is documented, but document identity/revision fields and authoritative deletion-versus-permission-loss classification remain unverified. Do not synthesize those contracts. Local-document C1/C2 implementation continues independently.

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

Status as of 2026-09-29, after four review rounds (see the receipts above). Six items are closed; five are open, and each open item names what closes it.

- [x] All existing management routes/actions have an accessible, verified V2 path. — A6 cutover: the facade serves the V2 bundle only, the legacy delivery assertions are retired, all 16 routes were walked in a real browser at 627px with zero console messages and zero overflow.
- [x] Remembered login restores the intended identity; explicit logout and storage failures are truthful. — including the same-document `#token=` open-URL arrival, verified in real Chromium (logout purges, arrival restores, credential never remains in the address bar).
- [x] Compiled assets are self-contained, deterministic and CSP-compatible. — `console:build` is a byte-identical no-op; no external URL, font, `@import`, inline handler or `innerHTML` sink in the client; served CSP and `no-store` verified in the browser.
- [x] Telemetry displays real facts with correct provider semantics and coverage. — real Runtime journals, v2 schema with the indexed `request_id` projection, drill-down, retention gaps surfaced as explicit reasons, read budget pinned by a test.
- [x] Personal KB creation/import/update is usable, not merely catalog allocation. — offline E2E against the real root gateway and a separately supervised KnowLoom: 2 tests / 536 assertions (chunked upload, nested ZIP, detached build jobs, review, explicit activation, explicit Agent association, restart retention, cross-account denial).
- [ ] DWS directory synchronization is complete/recoverable and tied to KB ownership. — **deferred by the user**; closes with C3/C4 and their offline acceptance fixtures.
- [ ] Documents and stable original links survive KB export/restore without credentials. — **deferred by the user**; closes with the K-ID contract plus the scoped export/restore fixture.
- [ ] Deletion/revocation, retained copies and stale workers obey the agreed policy. — open with the K-RETENTION contract: deleted source versus revoked permission, stale copied content, historical-body access, cleanup, and quarantine-or-rebuild of legacy artifacts that have no document lineage.
- [x] Current Skills work; future plugin/evolution reservations are honestly labelled. — current installation and digest selection are migrated and labelled; the extension centre is a reserved surface, not a disabled button pretending to ship. End-to-end install re-verification belongs to the live gate below.
- [ ] Parallel installation-experience work has compatible lineage/forgetting rules and non-conflicting migrations. — open; needs the K-ID/K-RETENTION contracts to exist before the two workstreams can be reconciled.
- [ ] Full source, compiled and authorized live gates passed for the exact release. — **source gate green** (3628 pass / 1 skip / 0 fail, both typechecks clean). **Compiled gate red** for two reasons that need authorization, in order: the Runtime candidate `.qoder/runtime-console-v2` (`9efdbdf2`, dirty) must be merged into the sibling repository and the declared `@aerie/agent-core` dependency refreshed to that exact revision — never by weakening the provenance rule — and then this tree must be committed, because `assertCompiledProvenance` requires a clean committed tree for both VoxLoom and the Runtime. **Live gate not run**: it needs separate authorization for a dedicated test identity, real channel and model calls, source deletion/permission revocation, service restart and a two-account denial proof.

Until all required program items are closed, report the completed release unit and remaining gaps—not “Console V2 is done.”
