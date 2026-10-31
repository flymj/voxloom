# Multi Digital Twins Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans and test-driven-development for the core tasks. UI is a separately coordinated workstream; do not commit or push.

**Goal:** Migrate the existing singleton to independently authorized twins with shared identity transport and deterministic per-instance routing.

**Architecture:** A persistent instance ID scopes configuration, bindings, triggers, contexts, tasks and delivery. One owner/identity coordinator owns physical subscriptions and bounded history reads; immutable first-intake routing snapshots and per-instance authority fence consumers. Legacy APIs resolve a persistent legacy default and legacy authorities validate against explicit old canonical projections.

**Tech Stack:** Bun, TypeScript, SQLite, Zod, existing DWS managed claims and Console client.

**Spec:** `docs/superpowers/specs/2026-10-31-multi-digital-twins-design.md` (approved by user).

## Global Constraints

- Freeze repository edits until root explicitly releases the current verification snapshot. Preserve unrelated dirty changes; no commit, push, production DB, install, restart, or unsolicited messages.
- New instances disabled, unbound and unshared; name Unicode, aliases 1–32 ASCII letters/digits/underscore/hyphen, normalized as existing implementation.
- Shared identity and original group delivery; no account fallback, no static tool whitelist. Reused Agent configuration/workspace remain shared.
- Migration quiescent; do not cancel or replay running effects. Unknown receipts never resend. 24h deadline from first intake, never refreshed.
- Legacy default mapping persistent, old singleton API response shape and old bookmark preserved. New schema rejects old binary.

## Review Focus

1. Old raw lacking intake time must remain terminal with coverage gap, never gain a new TTL (Task 1).
2. First mention lacking body cannot bypass a later alias; duplicate events and expired evidence cannot reroute (Task 3).
3. An alias belonging to disabled binding suppresses default fallback (Task 3).
4. In-flight legacy authority hashes retain exact canonical shape but actual revocation still invalidates (Task 2).
5. Shared history range loses final member authorization while reading: abort and clean up; surviving member can re-batch independently (Task 5).

## File and ownership boundaries

Core owner: `src/accounts/personal-tools/digital-twin/{model,store,service,composition,admission,delivery,listener,catchup-store,catchup-runner,managed-contract,managed-port,dws-port,resource-authority,share-plan,http}.ts`, `src/accounts/personal-tools/{control-store,http,service}.ts`, and matching `tests/personal-digital-twin-*.test.ts`. Introduce focused `routing.ts` and `transport-coordinator.ts` only as needed to keep state ownership explicit. UI owner: `src/admin/console/client/features/personal-account/{digital-twin,twin-setup,index}.ts`, console route/navigation files discovered by UI owner, and `tests/console-client/digital-twin.test.ts`/route tests. Agree API contract before parallel UI edits; avoid both workers editing the same files. Root owns independent review, operational upgrade/rollback and real user-driven group acceptance.

### Task 1: Quiescent gate, schema migration and instance CRUD

**Precondition:** Old binary fences admission, drains actual runs and armed sends, stops intake and cleans transport. Stop and disable all old console/serve/executor entrypoints and workers, verify their processes and claims/sends have stopped, prevent automatic restart, then take an SQLite online backup paired with old binary. A trustworthy explicit quiescence proof is required even when no active twin rows exist; idle old writers can create claims.

- [ ] Before any schema change, implement a gate inside the same `BEGIN IMMEDIATE` transaction as migration: verify the proof and recheck all relevant claims, processes, armed sends and cleanup; reject if uncertain. A deployment-wide exclusive upgrade lock or equivalent must prevent old entrypoints from restarting or writing during check and migration. Never defer this check until TwinHost startup.
- [ ] Test rejected migration leaves `user_version`, `sqlite_master`, and authority rows unchanged; exercise a check-to-claim race and verify no claim crosses the gate. Test idle old writer/no trustworthy proof rejection and quiescent success. Retained active rows are not evidence of runtime reconnection; orphan reconciliation must not rerun effects.

**Files:** `control-store.ts`, `digital-twin/{model,store,catchup-store}.ts`; tests `personal-digital-twin-store.test.ts`, `personal-control-store.test.ts`.

**Interfaces:** Add `TwinInstance { id, ownerAccountId, name, agentId, identity, enabled, revision, defaultAliases, archivedAt }`; store methods `listInstances(owner)`, `getInstance(owner,twinId)`, `createInstance(owner,input)`, `updateInstance(owner,twinId,expectedRevision,patch)`, `archiveInstance(owner,twinId,expectedRevision)`, `legacyDefaultId(owner)`. Group retains ID and adds `twinId`, `aliasOverride: string[] | null` and default receiver relation. Transactions enforce enabled effective-alias uniqueness and one default receiver per owner/identity/conversation.

- [ ] Write migration tests using schema 35 fixture with existing IDs, revisions, scopes, catchup epochs, queue/active/drafts/notices and raw events; assert byte-identical authority/digest/receipt and persistent default mapping, repeated upgrade idempotence and transaction rollback on failure. Assert raw without trustworthy intake time becomes `legacy_time_unknown` terminal with coverage gap; never revives.
- [ ] Run focused tests and observe failure; implement next schema version and guarded migration in one transaction; gate legacy binary/version, preserve old records and timestamp semantics.
- [ ] Test disabled creation, name/alias validation, CAS and cross-owner access, inheritance/override/enable conflicts and atomic default receiver switching; implement store operations and rerun focused tests.

### Task 2: Scoped authorities and legacy canonical compatibility

**Additional prerequisite from Task 1B split:** Rebuild trigger/context/active/resource-notice and related uniqueness with instance scope (including notice dedup by twinId), backfill legacy ownership, and update the existing approximately 40 runtime reads/writes together with Task 3 before any deployment.

**Files:** `digital-twin/{model,store,service,admission,delivery,resource-authority,share-plan}.ts`, `control-store.ts`; tests `personal-digital-twin-{admission,delivery,sharing,share-plan,history-authority}.test.ts`.

**Interfaces:** New `TwinDeliveryAuthority` carries version and `twinId` with owner, group, identity generation, config/group/Agent revisions and scope; legacy capture resolves via immutable migration association. `legacyConfigProjection` and `legacyGroupProjection` reproduce exact schema-35 serialized object shapes; new captures use versioned projections. All candidate, share-plan and decision operations carry and validate owner + twinId.

- [ ] Capture actual pre-migration config/group hashes in fixture; assert migration leaves hashes equal and old capture current until group/config/identity/Agent authorization changes. Test cross-instance candidate/token/draft and stale CAS rejection.
- [ ] Run focused tests expecting failure; implement projections, association and instance-scoped lookup/revalidation without rewriting serialized legacy authority, task input or send data. Rerun tests.

### Task 3: Atomic routing and isolated admission

**Files:** `digital-twin/{store,model,listener,admission,aliases}.ts`, optional `routing.ts`; tests `personal-digital-twin-{store,listener,alias,admission,echo}.test.ts`.

**Interfaces:** `ingest(owner, identity, event, now)` atomically merges facts into one raw receipt and creates unique per-twin triggers using immutable first-intake snapshot. Receipt states `pending_body | pending_mention | routed_alias | routed_default | suppressed | expired`; expiration is first intake + 86,400,000 ms. Trigger/context/active/history queries take `twinId` and execution revalidates captured versions.

- [ ] Test group→mention and mention→group, duplicates/restart, alias priority including disabled aliases, same twin multiple aliases once and distinct twins once each, configuration changes, no default, expiry boundary and no resurrection. Assert event+trigger atomicity and isolation, including per-instance own-message baseline.
- [ ] Run focused tests expecting failure; implement monotonic evidence merge, frozen routing snapshot and retention cleanup using existing sweep; retain minimal expired keys. Implement global identity-wide sent/sending outbox echo filter before fanout, including persisted text ledger and unknown receipt semantics.
- [ ] Rerun focused tests; test A/B context, locks, task results and cancellation independently and fix gaps.

### Task 4: Shared transport and instance consumers

**Files:** `digital-twin/{composition,listener,managed-port,dws-port,resource-fence}.ts`, `control-store.ts`, optional `transport-coordinator.ts`; tests `personal-digital-twin-{composition,dws,resource-fence,e2e}.test.ts`.

**Interfaces:** Coordinator keyed by owner + identity generation owns one stream/probe/subscription set for union of enabled physical conversations and cleanup hold. Shared self/probe/stream claims use owner + current identity + union demand authority and hash only transport-required fields, never `getConfig(owner)` or legacy default hash; search/candidate claims remain owner + twinId scoped; instance consumers keyed by twinId own admission/delivery. Status distinguishes account transport from per-instance history/resources.

- [ ] Test same physical group subscribes once, two instance triggers fan out, disabling A keeps B receiving, last demand shuts down, cleanup hold blocks replacement, identity revoke stops all, and instance Agent/config change only affects that instance. Test legacy default archived with only B enabled: shared self/probe/stream authorize and receive normally.
- [ ] Run focused tests expecting failure; implement union reconciliation and separate consumer lifetimes; retain existing managed authorization fences. Rerun tests.

### Task 5: Shared history batch with member CAS

**Files:** `digital-twin/{catchup-store,catchup-runner,managed-contract,managed-port,dws-port}.ts`, `control-store.ts`; tests `personal-digital-twin-{catchup,catchup-runner,history-authority}.test.ts`.

**Interfaces:** `TwinHistoryBatch { owner, identity, conversationId, from, to, members: TwinCatchupWindow[] }`; claim pins exact range and member authority snapshots. Validate at least one current member covers range throughout operation; independently CAS each member epoch/cursor/revisions and commit only continuous covered intersection.

- [ ] Test one read per physical conversation per cycle, independent baseline, earliest bounded cursor and fair progress, no leading cursor regression or skipped gaps, incomplete paging no advancement, member revoked in flight, last authorized member abort/cleanup and surviving sibling re-batch. All disabled means no timer/probe/claim/history.
- [ ] Run focused tests expecting failure; implement scoped managed batch claim and independent member commits using existing 30s single flight/retention. Rerun tests.

### Task 6: Instance HTTP API and compatibility contract

**Files:** `digital-twin/{http,composition,service}.ts`, `personal-tools/http.ts`; tests `personal-digital-twin-http.test.ts` and e2e.

**Interfaces:** `GET/POST /api/auth/v1/personal-digital-twins`; instance routes `/:twinId` and `/:twinId/{config,groups,search,catalog,status,drafts,...}` with existing group share-plan/share-confirm and draft decision nested under instance. All requests derive owner from authenticated session and resolve instance server-side. Legacy `/api/auth/v1/personal-digital-twin` proxies persisted legacy default and preserves shape. Return instance ID, revision, effective aliases, nullable override, default receiver and account-level transport status for UI.

- [ ] Test owner isolation including operator, cross-instance IDs/tokens, create/rename/archive/default CAS, legacy route fixed mapping and response compatibility. Run tests expecting failure.
- [ ] Implement router and host methods; archive immediately fences admission, tool/send/decision, candidate and share-token current checks; pending/awaiting approval cannot be approved or sent (audit retained, optionally cancelled), accepted/unknown never resend, already armed sends drain to confirmed outcome, and cleanup failure leaves the instance fenced without disrupting B transport; rerun tests. Publish exact response/request schemas to UI owner before their implementation.

### Task 7: UI integration (UI owner)

**Files:** Console feature files and route tests listed above. Consume Task 6 contract; no edits to core files.

- [ ] Test list/detail routes, persisted legacy bookmark, archived default, create/rename/archive, aliases and default receiver, Agent sharing warning, instance-specific scopes and stale response/dirty guard across switches.
- [ ] Implement and rerun console tests. Coordinate contract adjustments with core owner rather than independently changing backend.

### Task 8: End-to-end verification and handoff

**Files:** relevant tests, `docs/operators/personal-digital-twin.md` if root requests operational docs; no deployment.

- [ ] Verify schema-35 migration fixture and legacy task trace, cross-instance authorization, receipt permutations, echo prevention, history batch recovery and API/Console compatibility end-to-end.
- [ ] Run `bun install --frozen-lockfile`, `bun test`, `bun run typecheck`, `bun run verify` after edits settle. Report exact failures and limitations; root independently reviews and coordinates quiescent backup/upgrade and user-sent real group test.


## Historical runtime quarantine integration

Only an explicitly confirmed exact manifest can authorize the operator-controlled offline quarantine described in `/tmp/voxloom-runtime-quarantine-design.md`. The trusted CLI and OS gate hold the same lease across the permanent revoke/ledger transaction and subsequent migration; the pure validator cannot mint a permit. Preserve claim/slot occupation and physical cleanup as unknown. Take and retain a post-revocation backup for rollback; restoring a pre-fence snapshot would restore old execution authority and is not an acceptable rollback. Production application of a specific manifest requires its own explicit approval.
