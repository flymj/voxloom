# Personal console dashboard, shared provider management, and model transport reliability

Date: 2026-11-07
Status: Design approved in conversation; written specification pending user review

## 1. Goal and scope

This change has three connected but separately verifiable outcomes:

1. Replace the personal settings page's dense provider and model tables with the same left-provider / right-detail workspace used by Operator model management. There is one shared frontend implementation and one shared reconciliation core, not two copies with similar behavior.
2. Make the personal home page an account dashboard first: current work and connection status, then the task composer, then actionable failures/waiting items and recently completed tasks.
3. Improve initial model-connection reliability without exposing upstream base URLs or adding another independent retry loop. Preserve the existing loopback proxy security boundary and make the Runtime the single owner of model transport retry decisions.

The platform offer page, channel management, knowledge distribution, and unrelated digital-twin work are outside this change. No production synchronization plan, real model test, deployment, or remote push is authorized by this design.

## 2. Current evidence and constraints

### Provider management

`src/admin/console/client/features/settings/platform-models.ts` already provides the desired Operator workspace:

- searchable provider rail on the left;
- connection details and model directory on the right;
- read-only discovery and an inline synchronization preview;
- replacement selection for affected Agent main, backup, memory, and default model references;
- blockers for active, pinned, queued, or other-account references;
- revalidation of discovery and reference snapshots before applying changes.

The personal implementation in `src/admin/console/client/features/settings/index.ts` currently exposes provider edit, refresh, discovery, import, and deletion as separate row actions. Its import flow preserves missing upstream models by default and only checks backup references explicitly. This is a different synchronization semantic, not merely a denser layout.

The Operator implementation is the behavioral baseline. The personal flow will move to that baseline rather than creating a second interpretation of upstream removal.

### Home page

`src/admin/console/client/features/home/index.ts` already reads agents, recent tasks, and attention tasks. It mixes failed tasks into “需要你处理” and shows one undifferentiated recent-task list. Existing task, agent, and account DTOs provide most of the required facts. Model connection display must distinguish configured credentials and saved probe results from actual live availability.

### Model transport

The dedicated-executor path is:

`Runtime → executor loopback relay → Console LLM proxy → real provider`.

Account workers receive the Console proxy URL and token at worker launch. The dedicated executor relay can re-resolve a moved proxy and refresh a token. The Runtime already has bounded transport retries and deterministic-local-failure handling.

Recent local logs show initial failures in the Console proxy's fetch to the real upstream, with `ConnectionRefused`, `ECONNRESET`, and `FailedToOpenSocket`. Two different upstreams failed adjacent to one another on 2026-11-06 at 23:30 while the Console process remained running. This points to a shared egress or transient connection path, not the Bun ten-second idle timeout and not evidence that the loopback listener disappeared.

The observed log rows are primarily private `/u` routes. Shared `/p` routes use the same upstream transport code, but shared-route recovery must be proven independently rather than inferred from private-route evidence.

Two concrete contract gaps matter:

- Initial proxy failures return a generic 502 envelope, so the Runtime HTTP parser does not receive the structured `voxloom_cause` needed by its existing retry classification.
- The executor relay refreshes its token on any 401, including an upstream provider's 401 forwarded by the proxy, which can replay a valid provider call unnecessarily.

The proxy's upstream fetch also does not propagate the incoming request's cancellation signal, so a downstream timeout or cancellation can leave the real upstream request running.

## 3. Shared provider workspace and reconciliation

### 3.1 One frontend implementation

Extract the existing Operator workspace into a scope-neutral `ProviderModelWorkspace`. Both the Operator settings panel and personal settings render this same component. The following are shared, including their tests and future improvements:

- provider rail, search, selection, counts, and empty states;
- connection detail and editing layout;
- model directory, filtering, manual-add flow, and test actions;
- synchronization preview;
- affected-reference replacement editor;
- primary/backup conflict presentation, blockers, stale-preview handling, and partial-result recovery.

There must not be separate personal and Operator implementations of the preview or replacement editor. An improvement to replacement selection lands once and appears in both places.

A narrow adapter supplies data and capabilities rather than UI markup:

- load providers and catalog;
- save or delete a connection;
- discover and apply synchronization;
- add, edit, remove, and test models;
- declare whether connection editing, synchronization, authorization display, or platform-default handling is available;
- provide scope-specific labels and model metadata.

The `PlatformAdapter` retains `/provisions` semantics, platform authorization, default-model policy, and cross-account blockers. The `AccountAdapter` uses the personal Runtime catalog and current-account permissions. Platform-shared providers appear in the personal rail with a shared badge and read-only connection details; users may view and test their models but cannot edit, synchronize, or delete them.

Personal model editing retains its existing model ID, upstream ID, label, capabilities, and optional API-format override. Operator authorization columns and platform-default controls are adapter-provided capabilities, not duplicated personal UI.

### 3.2 One reconciliation core

Extract the reusable rules from `platform-provider-models.ts` and `provider-model-replacements.ts` into a storage-neutral reconciliation core. It owns:

- preview and apply schemas shared by both scopes;
- required-replacement calculation;
- surviving-candidate filtering;
- primary/backup collision detection, including aliases of the same upstream model;
- blockers and ownership constraints;
- discovery/reference snapshot digests and single-use synchronization tokens;
- the ordering and partial-outcome rules for replacement followed by catalog removal.

The platform adapter continues to use the global platform reference snapshot and provisions projection. The account adapter supplies the current account's registry, Runtime catalog, idle-session API, and relevant queued/running task references. Personal synchronization never edits another account's Agent, platform-shared definitions, historical pinned revisions, or active task snapshots.

The existing Runtime import operation may remain the account adapter's final catalog-write mechanism, but the old personal sequence of independent refresh/discover/import buttons is removed from the UI in favor of the single shared synchronization flow. There is no second personal reconciliation rule set.

### 3.3 Synchronization semantics

Both scopes follow these rules:

1. Discovery is read-only. A malformed response, failed discovery, or unsupported model-list operation leaves the catalog unchanged; manual model creation remains available.
2. The preview separates retained, new, and upstream-missing models. Upstream-missing models are removals under the authoritative synchronization plan, not silently retained by default. A valid explicitly empty upstream list is reviewable as removal of all models, subject to replacement and blocker checks.
3. Newly discovered models are selectable for import but cannot be replacement targets until registered. Applying a plan does not broaden platform sharing.
4. Every affected owned Agent main, backup, or memory reference and every replaceable idle-session/default reference requires an explicit surviving replacement. Active, pinned, queued, or unowned references remain blockers.
5. A replacement cannot make an Agent's primary and backup refer to the same model or same upstream alias. When an owned Agent's actual primary changes, model-specific fixed thinking effort resets; automatic effort and backup/memory-only changes preserve their setting.
6. Applying revalidates the upstream discovery, provider revision, Agent revisions, and reference snapshot. Any change invalidates the preview. The token is single-use and expires.
7. Owned references are replaced before old catalog entries are removed. A failure before catalog removal leaves the old valid catalog. A failure after some replacements reports a partial outcome, locks further writes, and requires rereading; the UI never claims complete success or blindly replays the plan.
8. Cancellation or leaving a preview writes nothing.

Existing Operator tests remain the primary regression suite for these semantics and run against the shared component. Personal tests add account ownership, shared-provider read-only behavior, personal model metadata, and account task/session blockers.

## 4. Personal home dashboard

### 4.1 Information architecture

The page order is:

1. current account identity and work metrics;
2. connection status;
3. task composer (“让谁去做什么”);
4. actionable work: recent failures and waiting items;
5. recently completed tasks.

The four primary work metrics are running tasks, items requiring the owner, failed tasks in the last seven days, and available Agents. The connection row shows a1/acode and DWS state from the real account capability read model, plus provider credential state and saved model probe results. The existing composer behavior, idempotency key, Agent memory, validation, and navigation remain unchanged.

The actionable list deduplicates approvals, waiting-for-input/account/confirmation states, and recent failed tasks by task ID. It preserves direct approval actions where the current task DTO supports them. The completed list contains only successfully completed tasks and links to the existing task detail and full task list.

### 4.2 Read model and partial failures

Add a read-only home aggregation at the Console composition root, exposed as `/api/auth/v1/home`. It uses the existing personal-task, Agent, account, and model read services and returns one bounded snapshot with per-section status. Task metrics and lists derive from the same task collection so their counts cannot disagree because of independent frontend reads.

The response reuses existing strict task, Agent, account, and model DTOs wherever possible. It contains no base URL, credential, authenticated URL, prompt body, or provider error text. Recent windows remain bounded: seven days for failures and the existing small display limits for waiting and completed rows.

A task, Agent, account, or model read failure marks only that section unavailable. Other sections still render, and the affected section offers reread. Missing data is displayed as unknown, never synthesized as healthy. The page does not automatically probe models or incur model usage.

Model status wording is precise:

- “凭据已配置 / 缺失” describes configuration only;
- “未测试 / 测试通过 / 测试失败” describes saved probe results;
- neither is presented as proof of current upstream availability;
- recent task failures come from task records rather than a new inferred health service.

No new cross-process health database or background health probe is introduced in this change.

## 5. Model transport reliability

### 5.1 Single retry owner

The Runtime remains the only owner of model transport retry policy. The Console LLM proxy does not add another retry around completion POSTs, and the executor relay does not retry provider HTTP errors. Existing Runtime limits, backoff, cancellation, and deterministic-local-failure behavior govern model attempts. The relay's existing single connection/token recovery is binding recovery rather than provider-error retry; full-chain tests count that recovery explicitly instead of treating it as an invisible extra attempt.

This avoids multiplicative retries and repeated billable provider calls. The design does not claim exactly-once provider execution; it avoids adding new replay paths and verifies total attempt counts at the full-chain boundary.

### 5.2 Trusted initial-failure contract

VoxLoom's shared `/p`, private `/u`, and executor-relay initial transport failures return a common structured error envelope containing:

- a stable machine code and HTTP status;
- a generated bounded request ID, also returned in the existing request-ID response header;
- a sanitized `voxloom_cause` with hop, normalized name/code, local-idle flag, and safe timing/counter fields;
- no base URL, credential, request body, response body, or arbitrary provider message.

Proxy-generated errors carry a fixed internal marker header. The marker is stripped from ordinary upstream responses and is only emitted by the trusted proxy/relay itself. The Runtime accepts `voxloom_cause` only when that marker and a recognized proxy error code are present, preventing an upstream provider from spoofing local hop diagnostics.

A small coordinated Flyclaw Runtime patch extends HTTP error parsing to sanitize and retain this cause and classify marked initial transport failures as `provider_transport_error` while retaining the original HTTP status. Existing retry and fail-fast rules then operate unchanged. Bun spellings such as `ConnectionRefused` are normalized to the existing connection-refused classification. Generic upstream HTTP errors retain their current behavior.

### 5.3 Authentication and proxy movement

The proxy marks its own authentication failures distinctly. The executor relay refreshes the current URL/token once only for that marked proxy-authentication failure or for a local connection failure where the proxy may have moved.

An upstream provider 401 is forwarded unchanged and does not invoke `model.token`, refresh credentials, or replay the request. A proxy/upstream 502 does not trigger token refresh. Existing account-worker restart behavior remains the way ordinary workers receive a newly bound proxy environment; the dedicated executor relay retains its live re-resolution behavior.

### 5.4 Cancellation, timeout, and streaming

Pass the incoming request signal through both shared and private Console proxy upstream fetches. Executor-relay cancellation continues to propagate as it does today. Canceling before response headers aborts the upstream connection; canceling a streaming body continues through the existing reader cancellation bridge.

Bun listener `idleTimeout: 0` remains unchanged. The Runtime's connect/read idle budget remains the liveness owner, and long silent SSE periods are not “fixed” with a new whole-call timeout. Initial-error and mid-stream-error diagnostics remain distinct.

Logs add the bounded request ID, attempt/correlation fields available at that hop, and safe elapsed timing. They continue to exclude URLs other than host-only diagnostics, secrets, prompts, and arbitrary provider text.

## 6. Security and ownership invariants

- Tenant-visible configuration never includes a platform upstream base URL or key.
- Shared providers are read-only in the personal workspace except for model testing.
- Personal reconciliation is scoped to the current account and cannot modify platform or other-account definitions.
- Platform authorization does not expand when models are imported or replaced.
- Proxy error markers are trusted only from the internal proxy/relay contract; provider-supplied hop claims are ignored.
- Dashboard and synchronization responses use bounded strict DTOs and never include secrets, authenticated URLs, or prompt content.
- Discovery, model tests, synchronization apply, deployment, and remote push remain separate explicit actions; opening the home page is read-only.

## 7. Verification strategy

### Shared provider workspace and reconciliation

- Run the existing Operator workspace tests against the extracted shared component without rewriting their expected behavior.
- Run the same preview/replacement interaction suite against both adapters, with additional personal tests for shared read-only providers, personal model capabilities, and current-account ownership.
- Cover missing upstream models, explicit empty upstream lists, discovery failure, independent Agent replacements, default/session replacements, primary-backup aliases, stale tokens, queued/pinned/other-account blockers, cancellation, and partial application.
- Use real registry, Runtime catalog, and task-reference shapes in integration tests. A UI-only mock cannot prove reference replacement or catalog safety.
- Include targeted mutation checks for required replacements, stale snapshots, and partial-result locking to demonstrate the tests can fail when the guard is removed.

### Home dashboard

- Verify metric/list consistency, seven-day failure filtering, deduplication, completed-only filtering, and existing approval actions.
- Verify each independent section failure, unknown health wording, absence of automatic model calls, and account isolation.
- Run the real-DOM console gate (`scripts/live-console-gate.ts`) for layout and interaction because the stub DOM cannot detect clipping or collapsed controls. Validate the dashboard and provider workspace at desktop and narrow widths with no external frontend assets.

### Proxy and Runtime

- Test shared `/p` and private `/u` initial connection refusal/reset independently, including the exact sanitized envelope and absence of secrets.
- In Flyclaw Runtime, verify marked-error parsing, cause normalization, existing retry limits, deterministic fail-fast, generic upstream HTTP behavior, and rejection of unmarked/spoofed causes.
- Distinguish proxy-authentication 401 from upstream 401 with call and token-fetch counts. Verify a moved proxy is re-resolved once through a real old-listener stop/new-listener start.
- Verify pre-header and mid-stream cancellation reaches the real upstream. Keep the existing long-silent-stream and reader-cancellation regressions green.
- Run a full-chain `Runtime → relay → proxy → controlled upstream` integration using real Runtime request/response shapes. Assert provider-attempt and actual upstream-call counts so relay/proxy changes cannot multiply retries unnoticed.
- Run VoxLoom targeted tests, `bun test`, `bun run typecheck`, and `bun run verify` because the shipped binary is affected. Run the Flyclaw Runtime repository's own targeted and required validation for its parser change.
- Perform independent implementation review and a separate focused review of retry/ownership and reconciliation safety. Reviewers must inspect the actual diff and test evidence rather than trust summary reports.

No live production synchronization or billable model test is part of automated verification.

## 8. Completion criteria

The work is complete only when:

- personal and Operator model management demonstrably render the same workspace and reconciliation components;
- upstream-removal replacement improvements are visible in both scopes with no duplicate implementation;
- the personal home shows the approved dashboard, actionable failures/waiting items, and completed tasks with truthful connection wording;
- marked initial proxy failures reach the Runtime with their real cause, upstream 401 is not replayed by token refresh, and cancellation reaches the real upstream;
- full-chain attempts remain bounded by the existing Runtime budget plus at most one explicit relay binding recovery per Runtime attempt, with no additional proxy retry; shared and private routes both pass failure injection, and no secret/base-URL exposure appears in DTOs or logs;
- required repository validation and real-DOM console verification pass, with independent review findings resolved or explicitly accepted by the user.
