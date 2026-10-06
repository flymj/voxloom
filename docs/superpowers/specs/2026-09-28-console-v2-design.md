---
status: approved
implementation_status: incomplete-full-console-delivery-in-progress
approved: 2026-09-28
created: 2026-09-28
voxloom_baseline: e052ca818d968eadb9b68a788db3c656b430b82a
runtime_baseline: b489e6a2a0d5677cd3021d9dcfe8e3f539c72855
knowloom_baseline: d6bf1eeadfee41d2cc9027e90e2c8dbed155d88e
---

# VoxLoom Console V2 Design

## 1. Decision and delivery boundary

The user approved an Agent-centered, dense management console through eight interactive prototypes. This document consolidates that design and the actual product requirements. It is not approval to modify production, authenticate a real DingTalk account, import real documents, install plugins, send messages, commit, or deploy.

The goal is a usable management experience, not a cosmetic shell over missing workflows. The delivery program therefore separates existing-capability UI migration, truthful telemetry, and self-service knowledge/source synchronization. Each release must say which workflows are usable; completing the first release does not complete the entire program.

The approved prototypes are now archived in [the prototype directory](../prototypes/console-v2/manifest.json). Their simulated data, authorization controls, localStorage models, timers, and mock operations are **not production code**. They define visual and interaction intent, not backend contracts.

| Reference | Approved subject |
| --- | --- |
| [01](../prototypes/console-v2/01-agents.html) | Agent list with contextual detail |
| [02](../prototypes/console-v2/02-agent-config.html) | Full Agent configuration, grouped editing, unified save |
| [03](../prototypes/console-v2/03-telemetry.html) | Global → Agent → run → stage investigation |
| [04](../prototypes/console-v2/04-connections.html) | Inbound channels versus outbound robots; extension reservation |
| [05](../prototypes/console-v2/05-knowledge-resources.html) | Account-available KBs, installation experience, coding workspaces |
| [05B](../prototypes/console-v2/05b-knowledge-sources.html) | KB-owned source identity, directory scope, schedules and recovery |
| [06](../prototypes/console-v2/06-routines.html) | Scheduled read-only Agent runs and delivery history |
| [07](../prototypes/console-v2/07-account-settings.html) | Persistent login, account isolation and separate external authorization |

## 2. Product invariants

1. The console is an account-owned workspace. The platform operator is a separate authority, not a role that a browser parameter can grant.
2. Agent configuration is reusable; a conversation installation owns its conversation-specific context and experience.
3. A KB owns imported documents, stable original URLs, source identity, source paths, versions, source configuration and logical synchronization plans. An Agent can manage or consume these resources under a grant, but is not their storage owner.
4. Registering a coding workspace does not grant every Agent read or write access. Repository permissions belong to installation bindings and are enforced at execution.
5. A channel receives/replies to conversations. A DingTalk Webhook robot sends to its fixed group; it is neither an inbound channel nor an arbitrary direct-message recipient.
6. Configuration save, grant creation, preview, test send and immediate execution are distinct actions.
7. Scheduled Agent runs remain read-only, do not overlap the same routine, and do not recursively create future work. Knowledge-source synchronization is a different authorized job type, not an escape hatch from that boundary.
8. Login restoration must not silently switch identity or turn an expired personal session into operator access.
9. Unknown execution, usage, cost, scan completeness and delivery outcomes remain unknown. They are never converted to zero or success for presentation.
10. Private Skill generation, installation and evolution are part of the product direction. A shared extension catalog is not the only origin of an Agent's capabilities.

## 3. Visual and interaction system

### 3.1 Tokens

Retain the approved cool-gray/white system:

| Role | Value |
| --- | --- |
| Canvas | `#f3f6f8` |
| Surface | `#ffffff` |
| Primary text | `#223140` |
| Secondary text | `#657788` |
| Border | `#d9e2e8` |
| Action/selection | `#166f75` |

Use semantic warning/error/success colors in addition to text labels. Brand typography uses the restrained existing Optima/Avenir fallback; body uses local system sans-serif with Chinese fallbacks; IDs, quantities and timestamps use system monospace. Do not add CDN fonts, scripts, styles or icons.

Desktop navigation is approximately 176 px; normal toolbars are 48–54 px; headings are approximately 20–22 px, not landing-page heroes. Lists use aligned columns and compact rows. Do not fill empty screens with fabricated statistics. Use whitespace to separate tasks, not to decorate simple metadata.

### 3.2 Editing layers

- List + persistent detail: scanning, comparison, status, a small number of safe quick changes.
- Full configuration page: instructions, model selection, knowledge/Skills, source scope, schedules and repository grants.
- Short dialog: explicit send/run/delete/revoke confirmation, compact binding, or credential replacement.

Drafts survive category changes within one editor. Cross-account switches invalidate them. Leaving with changes offers save, discard or return when saving is applicable. Returning to a list preserves its filter, selection and scroll context.

Every form has one owner scope, one object identity and one revision snapshot. A late response or dialog-close event cannot act on a newer editor. Dangerous actions freeze their displayed target before confirmation and revalidate it afterward.

Keyboard focus is visible; tabs have keyboard navigation; long values wrap or have accessible full-text views. Below desktop widths, contextual detail becomes a focused stacked/detail surface rather than compressing every column. Check real 390 px and 768 px viewports, not only a narrow screenshot of a wider page. Respect reduced motion.

## 4. Information architecture and feature preservation

The old console has more capabilities than the selected prototypes demonstrate. None may disappear merely because the menu becomes shorter.

| V2 location | Required capabilities retained |
| --- | --- |
| Agents | Local and QCA Agents; enable/disable; model and supported thinking effort; instructions; assistant/coding packs; coding execution mode; limits; KB references; disclosure controls; dream defaults; PZone visibility; installed/digest-pinned Agent Skills |
| Agent detail | Configuration, installations, robot grants, scheduled routines, execution history; full configuration navigation |
| Run records | Existing coding task detail, attempts, events, receipts, results, waiting state, cancellation/retry where supported; installation scope retained |
| Scheduled tasks | Once/interval/daily/weekly; server preview; explicit delivery target; pause/resume/remove/run-now; paged history, full result and deleted-plan discovery |
| Telemetry | Account-wide authorized aggregation, Agent comparison, run detail, model/tool/delivery stage investigation, explicit data coverage |
| Connections and notifications | DingTalk, Feishu, local workbench, PZone; discovery and installation binding; default Agent as a separate operation; channel presentation and tests; Webhook robot management and bindings |
| Connections → broadcasts | Existing proactive announcement draft/edit/confirm/per-target results and retry. Keep `agent_request` creator-confirmation restrictions; do not let operator UI silently approve a human's request |
| Knowledge and resources | Account-available KB catalog/query; installation-local dynamic candidates and static release bundles; coding workspace registration and installation repository grants |
| KB detail | Documents, original sources/links, versions, source scopes, synchronization schedules and job ledger; KB usage and authorization context |
| Settings | Personal identity and login; external authorizations; own model providers/catalog/testing/import; own integrations/KnowLoom settings |
| Operator settings | Account/invitation administration and provisioning distribution. Platform-shared model credentials/endpoints stay masked and non-editable in personal accounts |
| Extensions | Existing Agent Skill installation/selection remains usable; plugin catalog, private skill evolution/provenance/history and promotion/sharing are clearly scoped reservations until implemented |

The public chat/workbench surface is not folded into account administration. `provider="chat"` remains outside installation-administration APIs. PZone and QCA are not replaced with generic DingTalk/local forms.

## 5. Current code: facts that change implementation planning

### 5.1 Console and authentication

- `src/admin/console-assets.ts` exports three embedded strings. `console-server.ts:520–527` serves them at `/`, `/assets/console.css`, and `/assets/console.js`.
- The browser executes an external script under the existing self-only CSP. `new Function()` belongs to current test harnesses; it is not a production-browser requirement.
- Personal accounts already use an HttpOnly, SameSite=Strict cookie; the current account session lifetime is 14 days (`src/accounts/http.ts:197–199`, `store.ts:125–126`).
- Operator token storage exists, but `restoreSession()` currently considers only URL-fragment credentials, not an explicitly remembered operator mode (`console-assets.ts:1527–1537`).
- Existing tests intentionally require cookie bootstrap to ignore a legacy saved operator token (`tests/account-ui.test.ts:259–271`). The fix must add explicit remembered-mode semantics, not simply attach any cached operator token to every startup request.
- The admin server currently tries the cookie gateway after operator Bearer validation fails. The gateway reads the cookie (`accounts/gateway.ts:76–109`). An explicit invalid Bearer must fail closed rather than be treated as an implicit identity-selection request.

### 5.2 Telemetry is not greenfield

Runtime already emits and persists `model.usage`, model receipts, tool events and run events. VoxLoom's output projection currently keeps only `run.output.*` and drops most of that information. Reuse the durable Runtime stream instead of asking a model to estimate usage or reading rendered output text.

Important corrections to prototype assumptions:

- OpenAI-compatible cache counts are a **subset of input**; Anthropic cache reads/writes are **separate from input** (`provider-events.ts:302–346`). Normalize by `cache_semantics`; do not apply one arithmetic rule to every provider.
- Raw `total_tokens` is not a universal normalized total. Preserve it, but derive displayed totals using the documented semantics and availability.
- Runtime daily aggregates can collapse absent cost into zero. Use retained usage facts and explicit availability for a truthful display.
- `estimatedCost()` is an admission reservation, not a verified price estimate. No currency or authoritative tariff contract was established here.
- A `tool.started` enum is not evidence that every producer emits it. Use actual lifecycle timestamps when available and label derived spans otherwise.
- Isolated completion/chat/intake paths discard usage earlier inside Runtime. They require separate instrumentation; they must appear as a coverage gap until then.

References: `../flyclaw-runtime/agent-core/src/llm-gateway/provider-events.ts:302–348`; `persistence/event-journal.ts:942–1012`; `rpc-server/run-reads.ts:401–450`; `rpc-server/session-lifecycle.ts:545–753`; VoxLoom `runtime/runtime-host.ts:233–275,359–393,798–861`.

### 5.3 KnowLoom already has a write control plane, but not the required user contract

KnowLoom has versioned control REST for sessions, KB registration, job submission/events/cancel/retry. Existing job submission uses registered workspaces and server-local source paths restricted to configured import roots. It is not a browser upload API or arbitrary KB creation API.

Its current catalog record has no application-user owner/ACL fields. The control token is process-level; catalog reads are not tenant-filtered. Some non-control upload/Gem routes have different guard coverage. Do not put that token or those routes directly behind an authenticated Console page and call it tenant isolation.

VoxLoom currently integrates the MCP read side. External supervision already provisions per-account authenticated MCP children, but this is not the new self-service write boundary. The runtime currently installs the resolved MCP endpoint directly; the scope proxy is wired in `src/app.ts` and routes across the account's own tenant, administrator-provisioned sources and user-added sources. The KnowLoom MCP enforces per-token KB allowlists, so a token issued for one entitlement cannot read other KBs; the proxy additionally filters provisioned sources by their granted KB ids.

KnowLoom imports raw files into workspaces and records partial provenance. Releases carry normalized content and build checksums, but do not automatically carry all original raw versions and source ledgers. Path-derived IDs and refresh deletion behavior are unsuitable as the identity/reconciliation model for a partially fetched DWS tree.

References: KnowLoom `server/control.py:63–154,236–437`, `core/control/catalog.py:28–36`, `core/source_import.py:20–127`, `core/build_snapshot.py:21–51,481–493`, `core/ingest.py:73–135`, `core/refresh.py:348–405`; VoxLoom `knowledge/endpoint.ts:31–50`, `knowledge/tenant-reconciler.ts:30–47`, `runtime/runtime-host.ts:1784–1802`.

### 5.4 Parallel work is not shipped behavior

The installation-experience plan is now version **2.10.2**, and explicitly says **implementation has not started**. It introduces lineage/forgetting and Runtime isolation work with its own gates. The console must not advertise active-experience editing or forgetting as already available because that document exists.

Do not reserve overlapping SQLite migration numbers in this plan. At implementation time allocate the next schema version from the actual execution branch and reconcile pending migrations before integration.

## 6. Frontend architecture decision

Use modular TypeScript and native DOM controllers with Bun build-time bundling. Do not introduce React/Vue/Vite merely to replace the large string file. This keeps the single-binary deployment and local-only asset model, while moving state and transport logic into testable modules.

Planned layout (new paths are design targets, not existing files):

```text
src/admin/console-assets.ts                  existing public facade
src/admin/console/generated.ts               deterministic tracked string exports
src/admin/console/client/
  entry.ts
  core/{api,session,scope,router,editor,errors}.ts
  ui/{dom,fields,dialog,list-detail,markdown}.ts
  features/agents/
  features/connections/
  features/announcements/
  features/knowledge/
  features/workspaces/
  features/routines/
  features/runs/
  features/telemetry/
  features/settings/
  features/extensions/
  index.html
  styles/{tokens,layout,components}.css
scripts/build-console.ts
scripts/lib/console-bundle.ts
tsconfig.console.json
tests/console-client/
```

`build-console` bundles one browser IIFE and composes one CSS asset. Bun 1.3.14's in-memory browser/IIFE output was checked during planning. No runtime source-file reads, external asset hosts, dynamic code evaluation, or server-only module imports are allowed in the browser graph.

Keep `CONSOLE_HTML`, `CONSOLE_CSS`, and `CONSOLE_JS` as the server-facing facade. A deterministic generated TypeScript module avoids a compiled binary trying to load checkout files. Generation is explicit during development; verification rebuilds in memory and compares without dirtying the source tree. Compiled provenance gates remain intact.

Use a separate browser TypeScript configuration with DOM libraries. Keep server compilation on its existing ES/Bun surface; move browser controller tests under the browser test configuration rather than weakening server type checking.

Production must not import prototype files or their `voxloom.design.*` storage/state machines. Remove demo identity selectors, sample clocks, seeded jobs, mock callback buttons and fixture source URLs at the port boundary.

## 7. Shared state and transport contracts

### 7.1 Authority scope

A verified session supplies account identity and operator status. Every request captures that scope before awaiting anything. Personal requests keep `x-voxloom-account-id`; operator requests use the explicitly selected operator credential. An account mismatch, rejected explicit credential or late previous-account response cannot update stores, forms, notifications or login state.

Use separate generations for session, navigation/list loads, and editor instances. Domain mutations additionally capture object ID and revision. Request cancellation is useful, but generation checks are still required because cancellation is not proof that work stopped.

### 7.2 Draft and action state

Use domain-specific controllers and one reusable editor lifecycle:

```text
closed → loading → clean → dirty → validating → saving → clean/closed
                               ↘ conflict / unavailable / retryable-error
```

Do not use one global `busy` flag as the only concurrency control. A save disabling one form must not freeze unrelated navigation; navigation must still protect dirty drafts and account changes. Keep the final server CAS as the authority.

Use a mutation result union at the adapter boundary: success, conflict, authorization failure, known failure, or unknown external outcome. HTTP 200 is not automatically a successful delivery.

### 7.3 Sensitive values

Passwords, API keys, robot credentials and DWS grants are write-only values or host-owned references. They do not enter durable client domain stores, error text, telemetry or KB export manifests. Clear temporary credential fields on successful submit, failure, close and account transition. A blank ordinary configuration field must not silently rotate or erase a credential.

## 8. Login and account settings

The immediate fix retains existing personal cookies and operator tokens; it does not invent a new authentication service.

- Persist a non-secret last-verified login mode separately from the operator credential.
- Restore an explicitly remembered operator session without retyping its token. A validated saved session is restored read-only; reopening must not generate another saved-login record or overwrite another tab's newer explicit login.
- Both logout epoch and saved-login record identity fence asynchronous authentication. A newer explicit login can change the record without changing the logout epoch; an older restore must stop before private loads or shared writes in that case. Invalidating the old tab must not delete the newer tab's saved credentials.
- Personal-cookie restoration never falls back to operator credentials after rejection.
- An unknown legacy cache does not justify automatic privilege selection. Try the existing cookie bootstrap first; if unauthenticated, offer an explicit saved-operator recovery action without demanding the token again.
- Explicit logout clears operator credentials and records signed-out intent before asynchronous work; it still invokes the existing guarded cookie logout. Cross-tab logout invalidates pending restoration and publication through a non-secret persisted epoch; a late restore cannot re-arm credentials after logout or overwrite a newer explicit login.
- A failed server logout for a known original account has an actionable retry control inside the login surface, outside the inert application shell. Retry preserves the original account identity, expires on a new login/account transition, and never rewrites shared login storage. It must not revoke an unrelated newer cookie session. If local cleanup failed or the original cookie identity is unknown, explain the uncertainty and require manual browser-site-data cleanup rather than offering an automatic shared-credential cleanup retry that could erase a later login.
- Storage failure is visible. An unreadable login preference stops automatic restoration; it is not treated as a first visit. Disarm restoration before replacing credentials and arm the verified mode only after storage succeeds. Do not claim durable logout, saved authorization or account switching succeeded when a storage operation failed, including simultaneous network failure.
- A rejected explicit Bearer does not fall back to a cookie identity at the admin gateway. Background refresh stays blocked while the login shell is locked, even if an operator credential is temporarily set for session verification.

Console login and external DWS authorization have separate lifetimes. Ordinary logout does not cancel previously approved server tasks or revoke DWS grants. Explicit disconnect stops the dependent reads/syncs and applies the knowledge eligibility policy; it does not stop unrelated jobs.

The current 14-day personal-cookie behavior is real. The prototype's metadata-only fake sessions are not an implementation of it. Login-record integrity must also work on the existing non-localhost HTTP deployment; do not silently make persistent operator login depend on secure-context-only Web Crypto. This is compatibility, not a recommendation to expose credentials over untrusted HTTP networks. Self-service profile rename/password change and the complete plugin installer are not existing APIs; keep them unavailable until implemented with tests. Preserve existing operator invite/user administration and model provisioning.

## 9. Telemetry design

### 9.1 Durable facts, not UI guesses

Add a tenant-owned projection beside that tenant's Registry/Runtime storage. The collector is independent of response delivery and resumes after process restart. Its event identity is at least `(tenant, runtime-data-identity, raw-stream-run-id, sequence)`; a reused sequence with different content is an error, not an upsert.

Retain mappings among Agent/revision, installation, public coding run, internal AgentRun/task stream, physical model request, provider attempt, tool call and logical turn. Request IDs are namespaced by run. Successor/resume and retry must not collapse separate physical calls or count replay twice.

The collector allowlists metadata; it does not copy prompts, reasoning, raw tool arguments/results, artifact bodies or signed URLs by default. Store raw event kind and contract version for audit, with sanitized field projections rather than unbounded arbitrary payloads.

### 9.2 Usage and cost

For each physical model call retain reported input/output/total, cache read/write, `cache_semantics`, `cache_status`, usage availability, provider/model, and optional cost with provenance. Derive a normalized input quantity only when its inputs are known:

- `subset_of_input`: reported input already includes cache; do not add cache again.
- `separate_from_input`: add reported input and observed cache read/write. If cache fields are unavailable, show a known lower bound or incomplete quantity rather than treating them as zero.
- Unknown calls count toward coverage, not zero usage.
- Reasoning-token counters are not automatically additive to output.

Keep context-pressure/latest-call rows separate from additive expenditure. Show observed-call coverage, cache coverage and cost coverage independently. Unknown currency or reservation values cannot become a currency-labelled bill. Verified actual cost and a future price-based estimate must be distinct fields with a versioned price source.

### 9.3 Time and outcome

Model/tool intervals may be derived from actual timestamps; mark derivation and coverage. Do not fabricate missing starts or TTFT. Separate queue, generation/execution, result publication and delivery. An execution can complete while delivery fails or is unknown.

Aggregation windows have explicit timezone, inclusivity and denominators. Exclude unfinished runs from completed-run success rates and completed-sample percentiles. Retained journal backfill and purged-history gaps are separately reported.

## 10. Knowledge, ownership and DWS sources

### 10.1 Ownership

| Object | Authority/owner | Must not imply |
| --- | --- | --- |
| KB and source manifest | KB owner's tenant; platform admin assigns KBs to user groups via knowledge provisions; each entitled account receives a KnowLoom token restricted to those KB ids | A token for one entitlement grants any other KB; the account can widen its own grant |
| Original document versions and stable links | KB | Agent/session lifetime owns the only copy |
| Source scan scope and logical schedule | KB source | A routine prompt is the durable synchronization definition |
| DWS OAuth material | Account connector vault | Credentials travel in KB manifests or reach the model |
| Conversation experience/static bundle | Installation workspace | All installations using the same Agent share this data |
| Coding workspace registration | Account registry | Registration grants repository write access |
| Private/shared Skill | Explicit Skill owner and grants | Skill installation expands execution permissions automatically |

A new KB has no automatically inherited Agents or public sharing. Existing machine-level KBs need explicit ownership/adoption; do not assign them to the first new account.

### 10.2 Source identity and portability

Define a canonical source-document identity using KB, provider, source organization/namespace, resource kind and stable upstream ID—not title or normalized filename. A document can have multiple source memberships within one KB; removing one membership does not remove the others.

Each document retains original URL, source-relative paths, source version/fingerprint, immutable imported versions, current retrieval eligibility and provenance to its chunks. Keep a stable original-document URL, not an expiring download URL. Renames update metadata; content changes create versions.

KB export/import includes the source manifest and allowed retained content versions. It excludes credentials. Imported schedules start disabled and require reauthorization/rebinding. Existing KnowLoom releases do not yet satisfy this whole requirement.

### 10.3 Directory synchronization

Use the same authorized source/job service from Console and Agent host tools. A source grant binds account, KB, connector identity, root and policy revision. The Agent can configure or trigger work within that grant; deterministic enumeration/transfer/build/recovery runs in the host/control-plane job system.

The DWS `drive +list` contract is cursor-paged and bounded; `--page-all` is neither unlimited nor recursive. Persist the directory work queue, visited IDs, cursor, retry classification and completeness. An invalid/expired cursor may restart a bounded scan, but stable-ID dedup must make replay harmless. Do not follow shortcuts outside the granted root.

Dispatch content reading by actual node type. Unsupported types and exclusions stay in the ledger. Do not label complete enumeration as complete import when content parsing failed.

Stage incoming versions, validate them and publish through a KB-owned commit boundary. Do not point the existing path-deletion refresh process at an incomplete DWS staging tree. Failed content updates retain the previous successful version; retry only failed items without treating a retry subset as a complete directory scan.

### 10.4 Deletion, revocation and recovery

The user selected: **confirmed source deletion disables default retrieval and retains controlled history/audit**. It is not immediate physical deletion.

- Missing from an incomplete scan is not deletion.
- A completed scan still needs a trustworthy absence/deletion classification; distinguish moved scope, hidden permissions and actual deletion.
- A revoked document stops retrieval as soon as the rejection is known, without waiting for an unrelated content build.
- Authorization generation, source scope revision and document eligibility guard final publication. A late allowed result cannot overwrite a newer revocation.
- Reauthorization of the same identity is not sufficient to silently reactivate stale document permissions; revalidate before use.
- Pause scheduling without deleting content. Changing source scope supersedes incompatible checkpoints; changing only frequency must not overwrite live runtime metadata.
- Review revoked-content retention separately. Do not expose its historical body merely because the operator can inspect audit metadata.
- Legacy releases, static bundles or caches may lack sufficient document lineage for selective revocation. If a retained artifact cannot be proven independent of a revoked source within its ownership/provenance scope, quarantine that artifact from retrieval or rebuild it with verifiable lineage before re-enabling it. Matching titles or URL strings is not proof; do not promise selective revocation where the retained copy cannot support it.

### 10.5 DWS authorization

The installed DWS 1.0.62 public CLI supports device authorization for SSH/container hosts, persisted OAuth and refresh, explicit profiles, document fetch, and paged directory listing. Real device flow, server deployment and multi-tenant credential-backend isolation were **not exercised**.

VoxLoom must bind pending authorization to the initiating account, session generation, expected organization/profile and expiry. No shared operator login, token-in-URL persistence, automatic profile substitution, or importing someone else's credential bundle. `DWS_CONFIG_DIR` is useful but does not by itself prove keychain/vault isolation. Do not use broad recommended-scope grants as a substitute for an audited document-read host capability.

## 11. Scheduled work

Retain the existing routine service, broker/provider confirmation and durable scheduler rather than adding system cron.

A Console save is explicit approval after task, time and target are displayed. A conversational mutation remains creator-confirmed through the existing host path. UI preview uses the server's normalized schedule and next occurrence; save carries the preview expectation. A changed clock cannot silently turn today's preview into tomorrow's run.

Metadata-only changes preserve schedule precision, including old fractional-minute intervals and seconds/milliseconds. A material change invalidates queued snapshots. Pause/delete and target revocation are rechecked before execution/delivery. One-shot consumed state, retry rules, no-overlap, tombstones and paged full history are retained.

Knowledge-source plans are owned by KB sources. They may share scheduling infrastructure, but do not turn a read-only scheduled Agent run into unrestricted filesystem/KB writes.

## 12. Skills and plugins

Reuse existing Agent skill directories, digest snapshots, selection revisions, host-skill operations and idempotent receipts. Preserve current installation/removal/enablement functionality in V2, even though the broad extension-center prototype is a reservation.

Future plugin/private-skill UI must show owner, origin (self-generated, distilled, self-installed or manually installed), evidence, version, permissions, dependents and rollback. Promotion to shared use and new execution authority are explicit boundaries. Conversation facts must not become cross-conversation Skill content merely because the same Agent generated them.

Aerie is the UX/compatibility reference, not proof that an arbitrary plugin manifest can be executed unchanged. Plugin transport/manifest compatibility and autonomous generation require a separate approved implementation slice. Installation-experience 2.10.2 also explicitly separates cross-group Skill evolution; coordinate rather than merging two safety models implicitly.

## 13. Validation and release policy

- Preserve existing server authorization, account-worker isolation, shared-provider masking, creator confirmation, robot outcome semantics and workspace path controls.
- Port test behavior, not brittle function names. Do not delete a safety assertion just because bundling changed text layout.
- Add model/controller tests for race and error paths; real browser tests must cover native form validity, focus, close/reopen, overflow and actual DOM binding.
- Test against the compiled binary with source reads unavailable, CSP enforced and no network asset dependencies.
- Keep all prototype/seed/simulation state out of production bundles.
- Test telemetry replay/resume/purge/unknown semantics, multi-tenant isolation, document revocation, source-scan partial failure and stale publication with independent negative fixtures.
- A release changes the shipped binary: run `bun install --frozen-lockfile`, `bun test`, `bun run typecheck`, and `bun run verify` from a clean, pinned source set. Attribute Runtime-package drift separately; do not relax provenance checks.
- Do not migrate live storage before backup/rollback gates. A rollback must restore compatible data as well as binaries. Existing `scripts/deploy-remote.sh` is the deployment baseline, not an unconditional authorization to execute it.
- When explicitly authorized to submit, use the two independent remote histories and explicit refspecs from `agents.md`. Never merge their histories or push the same SHA to both.

## 14. Review status and known gaps

On 2026-09-28, the archived 06/07 prototype tests were rerun: 64 passed, zero failures. All ten archived file hashes match the approved originals; the three documents' 17 relative links and the eight pages' 40 static local links resolve. Nine inline scripts parse without execution. All eight prototypes were inspected during the design cycle; several were checked with isolated headless rendering after browser-connector failures. These checks are not evidence of a production-native end-to-end migration.

No production application code was changed by writing this design. No real DWS login, document import, source sync, model call, credential migration or service deployment was performed.

Remaining implementation gates are explicit in [the delivery plan](../plans/2026-09-28-console-v2-delivery-plan.md). A0/A1 and A2.1 have local commits (`9d70362`, `9c81da6`, `bb14833`); clean official verification passed at `9c81da6`. Subsequent session/editor/Agent-page work is now usable through a local development preview connected to the existing Console, with real browser CRUD/isolation/history checks and 2,535 passing tests plus one skip. Those later changes are uncommitted. The first Agent workflow is usable, but other management pages, telemetry/source-management features and production cutover are not complete. No push or remote deployment occurred.
