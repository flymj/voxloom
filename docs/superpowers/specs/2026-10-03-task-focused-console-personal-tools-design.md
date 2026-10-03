---
status: approved-for-implementation
revision: 5
date: 2026-10-03
scope: task-focused-console-and-caller-owned-a1-dws
product-direction: approved
external-reviewer: grok
external-review-status: revision-3-two-reviewers-plus-contract-addendum
implementation-status: in-progress
---

# Task-focused Console and Caller-owned Personal Tools

## 1. Decision and delivery contract

VoxLoom will organize its console around completing a job, not around its internal tables. The default entry remains the Agent workspace. A person can prepare an Agent, connect a destination, authorize their own accounts, run a task, resolve a requested approval, inspect the result, and reuse the task without assembling a workflow across unrelated resource pages.

The same release must add both configuration and actual use of a1/acode and DWS. A visible login button, a successful identity lookup, or a stored credential is not delivery. The decisive acceptance case is two different authenticated people concurrently invoking the same Agent and obtaining results through their respective external accounts, without lending either account to the Agent's creator.

The user approved the product direction and authorized design, external review, implementation, iterative multi-angle code review, and final commit/push. This is the reviewed implementation specification, not a completion report. Implementation has begun in an isolated feature branch. The DingTalk identity-binding prerequisite is present; private-store, action-catalog and isolation foundations are under review. a1/DWS authorization and execution are not yet integrated or live-validated.

External review status:

- A real Codex read-only probe on 2026-10-03 returned HTTP 400: the configured `gpt-6.1-sol` is unsupported with the current ChatGPT login. No Codex review occurred.
- The user explicitly approved Grok as the replacement design reviewer.
- Grok CLI 1.0.46 is authenticated with grok.com. A real no-tools probe returned `REVIEW_READY`; subsequent review results identify `grok-4.7-build` as the executed model.
- Two real Grok sessions reviewed revision 1: security/Runtime (`01a0fef7-6b53-76a0-bd61-73d15264c6aa`) and workflow/UI (`01a0fef7-756f-7a72-a676-94093e41a5ad`). Both returned `REVISE`. Their findings and dispositions appear in section 11.
- Revision 3 records the verified corrections and removes the final cross-section contradictions identified in revision 2. Both same-session text rechecks returned `READY_FOR_IMPLEMENTATION`. Design is approved for implementation; code and live conformance are not claimed complete. A generic subagent must not be presented as a Grok review.

## 2. Source-backed starting point

The following paths describe the current implementation, not promises:

| Evidence | Current behavior and implication |
|---|---|
| `src/admin/console/client/app.ts`, feature registry, `navLayout`, `shell`, `renderFeature` | Agents coexist with separate connections, conversations, tasks, runs, telemetry, schedules, robots, resources, and settings. The shell already carries identity/epoch guards and draft protection. |
| `features/connections/index.ts`, `load`, `render`, `configure` | Connections and discovered conversations are read together, but discovery does not itself complete Agent binding. Saving a connection does not bind an Agent. |
| `features/installations/index.ts`, `edit` | Binding selects a connection, discovered conversation, Agent, and repository permissions. A missing repository sends the user to another page. Knowledge selection here writes the Agent separately; it is not an installation-owned value. |
| `features/settings/index.ts` | Personal integration settings are hidden in operator mode. The new DingTalk identity panel sits in that personal tab. |
| `src/accounts/dingtalk-bindings.ts`, `src/accounts/http.ts`, `dingtalk-binding-channel.ts` | A short-lived code is observed through trusted robot ingress, then confirmed by the signed-in person. The exact application/organization/ID-kind/ID maps to an enabled VoxLoom account. This does not grant DWS or a1 access. |
| `src/chat/http.ts`, `src/chat/store.ts`, `src/chat/worker-client.ts` | Web Chat records the server-authenticated initiator, but workers are selected by Agent owner. Worker HOME cannot therefore identify the caller of a shared Agent. |
| `src/channels/chat/run-context.ts`, `src/dispatch/dispatcher.ts`, `src/runtime/runtime-host.ts` | Ordinary shared Chat is completion-only. A separate, narrowly granted tool path is required; simply removing `chatIsolation` would expose unrelated capabilities. |
| `src/knowledge/group-memory-tool.ts`, Runtime host-capability interfaces | Runtime supplies immutable run/call context, including the original client request. `subject_id` names an Agent, not a VoxLoom user. The host resolves actual authority from retained records. |
| `src/accounts/tenant-layout.ts` | Account HOME is separated, but OS sandboxing is optional. Neither HOME nor mode 0700 isolates processes running under the same OS account. |
| Runtime `src/in-process/host-capabilities.ts` and `src/rpc-server/host-capability-providers.test.ts` | Custom providers are supported. Continuations retain original capability identity; child/delegated runs do not currently inherit it. Host capabilities do not automatically enter native approval checkpoints. |

Two observed CLI contracts shape the design:

- a1 0.2.72, explicitly invoked with `auth login --buc`, produced a PKCE authorization URL with a random `http://127.0.0.1:<port>/callback` redirect. The probe stopped before human authorization. The user accepts a one-time callback-address paste for the first version. No complete login/token exchange has yet been verified.
- acode 1.4.7 delegates BUC login to a1 and reads the a1 Code token slot. It should share the authentication group, while Code capability readiness remains a separate check.
- DWS 1.0.62 device login produced an official verification URL, a user code, and a 900-second expiry message. Its intermediate output is human-readable even with JSON requested. Only this pre-authorization phase was observed. The complete identity payload, refresh behavior, and isolated file-DEK placement remain conformance gates.

References to binaries or static strings are evidence of a specific installed version, not a guarantee of a stable public API. Adapters must check the supported version/shape and fail explicitly when it changes.

## 3. Information architecture

### 3.1 Primary destinations

| Destination | Primary job | Secondary views retained inside it |
|---|---|---|
| Agents, default | Choose, use, prepare, and improve an Agent | Try it, capabilities, destinations, recurring jobs, relevant activity |
| Tasks | Start work and reach an authoritative outcome | Waiting for authorization/approval, active, completed, history, schedules, task logs |
| Resources | Maintain reusable objects | Knowledge libraries and their sources, repositories/workspaces, execution machines, models, skills, permitted channel connections |
| My account, always visible in the top bar | Manage personal identity and external authorization | DingTalk identity, a1/acode, DWS, expiry/reconnect/revoke, effective account identity |
| Platform administration, separately entered | Operate the deployment | Users/invitations, shared providers, shared robot connections, platform health and operational diagnostics |

This is not a permission migration. A person who currently owns a connection or an execution resource does not lose access merely because its navigation changes. A shared platform connection is offered only through an explicit platform policy and a sanitized picker; tenants must never list other users' connections or their secrets.

Operator mode does not silently disappear when a person needs a personal authorization. The top bar identifies the active mode. A personal action while in operator mode presents a clear switch/sign-in action. Operator credentials never mint a personal session. Password entry remains a human browser operation. A mode/account switch clears the old principal's drafts and secrets; it may retain only an allowlisted public route hint, which is authorized again under the new session. It must not transfer an operator's resource selections or task draft into a personal account. Draft-preserving overlays are supported only within the same authenticated principal and session generation.

Existing saved links receive a deterministic mapping to the appropriate new resource/detail view. They must not fall through to the Agent list silently. The old menus are replaced, not retained as a second competing workflow.

| Existing route | New destination |
|---|---|
| `#agents`, `#agents?selected=<id>`, `#agents/new`, `#agents/<id>/edit` | Agent collection or the same authorized Agent workspace/editor |
| `#overview` | Tasks overview |
| `#ops` | Tasks / boards |
| `#runs` | Tasks / run history |
| `#telemetry` | Tasks / diagnostics |
| `#routines` | Tasks / schedules |
| `#announcements` | Tasks / announcements |
| `#connections` | Resources / inbound connections |
| `#installations` | Resources / destinations, with contextual links into the owning Agent |
| `#robots` | Resources / outbound delivery robots |
| `#library` | Resources / knowledge libraries |
| `#knowledge` | Resources / conversation knowledge and experience |
| `#workspaces`, `#targets`, `#extensions` | Resources / repositories, execution machines, skills respectively |
| `#settings` | Resources / models, with an explicit My account link and advanced runtime settings section |
| `#accounts`, `#provisions` | Platform / accounts and shared resources; personal principals remain denied |
| New `#account` | My account and personal authorization |
| New `#tasks/<requestId>` | Caller-private admitted task, loaded from the server |
| Unknown or malformed routes | Recoverable not-found page; do not guess an Agent or silently reset |

Nested detail routes use encoded, validated resource references and recheck ownership on every server read. A URL identifies an object; it is not an access capability.

### 3.2 Agent workspace

The workspace has a stable header with Agent name, readiness, current viewer, and one primary action. Sections are purpose-oriented:

- **Use**: task input, recent outcomes, and a direct way to continue a task.
- **Capabilities**: model, knowledge references, skills, and supported personal-tool capabilities. This is an Agent capability policy, not a copy of anyone's credentials.
- **Where it works**: web conversation and accessible DingTalk destinations, including setup and health.
- **Automation**: schedules created for this Agent and reusable task templates.

Each capability shows two independent facts: whether the Agent may request it, and whether the current caller has a usable personal account. The display must not equate the creator's readiness with every visitor's readiness.

### 3.3 One-stop DingTalk setup

From an Agent, **Use in DingTalk** opens one persistent setup workspace:

1. Select an existing permitted robot, or create/configure a robot if the current principal has that authority.
2. Check the connection. Show connected, attempting, failed, stale, or disabled accurately, with safe diagnostic detail. A configured application is not necessarily connected.
3. Select the discovered group or direct destination. Display names, application context, and existing ownership. IDs are supplementary diagnostics, not fields the person must memorize.
4. Choose destination-specific reply, web-access, and repository permissions. Missing resources can be registered or selected here through the same resource editor used by Resources. Knowledge-library references are changed in the Agent capability panel, clearly labeled as affecting all destinations; the setup flow does not disguise them as group-local settings.
5. Explicitly authorize a real Agent task in the saved destination, showing task and delivery outcomes separately. A transport-only smoke message is optional subordinate diagnostics, not proof the Agent or personal tools work. Failed or unknown delivery never automatically repeats the test.
6. Finish at the destination/Agent workspace with the next useful action, not a generic settings index. The workflow's host route remains mounted throughout setup, including nested resource editors and authorization.

Already satisfied steps are summarized, not repeated. A completed earlier mutation is retained if a later step fails. Retrying resumes from that step after reading its authoritative state; it never repeats a network send merely because the UI lost a response.

A duplicate application check must not reveal a different tenant's configuration. It can say that the application is already in use and offer permitted reuse or an administrator contact. It cannot unbind or disable another owner's connection automatically.

The UI names inbound applications and outbound webhook robots separately. An inbound DingTalk application can receive messages and host Agent destinations; an outbound webhook destination can publish approved results but cannot authenticate a message sender or receive a binding code. Existing personally owned objects remain editable by their owner. The setup picker must not accept an outbound-only robot where an inbound application is required.

Personal DingTalk identity binding and robot installation are separate. Ordinary users identify themselves and authorize their tools; they do not need to recreate a robot just to bind an identity.

### 3.4 My account and contextual authorization

My account provides a single authoritative home for personal connections:

| Group | Display and actions |
|---|---|
| DingTalk identity | Verified sender identity, application/organization scope, link/unlink |
| a1 / Code | Connected person, a1 readiness, acode/Code readiness, connect/check/reconnect/revoke |
| DWS | Connected person and selected organization, supported capability readiness, connect/check/reconnect/revoke |

The same editor can be opened as a contextual step from an Agent or a task. It does not create an Agent-specific credential. Completion returns a resource reference and revision to the invoking workflow, not a token or callback URL.

A task interrupted for first-time authorization is retained as `waiting_for_account`. After authorization, it revalidates the initiating user and the task before continuing. An external write still requires its own approval; connecting an account is not approval to send a message or publish code.

For an expired binding to the same external person, the UI can resume after revalidation. Selecting a different external person invalidates outstanding operation approvals; a new explicit decision is required. Switching the VoxLoom user never resumes the previous user's draft.

### 3.5 Task workspace

One task detail owns input, chosen Agent, caller identity, progress, approval requests, artifacts, results, and recovery actions. Global run lists and telemetry remain useful administrative/search views, but they are not obligatory steps in completing a task.

The task surface is an aggregate of existing execution facts; it does not introduce another scheduler or relabel queued/unknown/cancelled work as completed. References are tagged as personal request, operations task, coding task/run, or routine job. A view must preserve each source's actual status and recovery semantics instead of merging different states into one invented execution state machine.

Personal tasks use a new `personal_task_requests` intake/authorization record in platform-private storage, physically outside all Agent-readable account roots. Each row is logically owned by the authenticated initiator. It contains an unpredictable request ID, immutable source reference, initiator or unclaimed exact external sender identity, Agent owner/id/revision, action-policy revision, private audience, admission revision, waiting-account/approval references, and Runtime session/run binding once submitted. It is not an execution ledger: Runtime remains authoritative for execution. Caller-private input, model history, results, and artifacts must not be copied into the Agent owner's registry or the shared room inbox.

`#tasks/<requestId>` always restores its state from authenticated server reads, not a remembered in-memory selection. The top-level workflow remains mounted while an authorization or resource editor is open. The overlay returns public IDs/revisions to that workflow; it cannot navigate away and reconstruct the task from an untrusted return URL. Missing resources, cancelled auth, expired sessions, and partial setup failure each have an explicit recovery action.

A result can create a recurring job with prefilled prompt, Agent, and destination. Saving reviews a new recurring-read authorization descriptor: authenticated schedule owner, approved personal read actions/resources, expected external identity, and private result audience. Every occurrence obtains a fresh personal request and rechecks user, binding generation, identity, and revocation. Retrying or reclaiming the same occurrence reuses its original admission/idempotency key, not a second execution. No original one-time write approval is inherited. Personal external writes remain prohibited in scheduled mode.

This requires an explicit extension to the existing routine scheduler/effects; current routines do not already support it. Keep legacy routine behavior unchanged. Private-read occurrences deliver content only to the caller-private result surface; optional group notifications contain safe status/link only. The conversion action is enabled only when that supported read mode is present; a mock schedule which cannot repeat the original read task is not an acceptable delivery.

## 4. Single ownership with multiple entry points

| Object | Authoritative owner | What an inline workflow may do |
|---|---|---|
| External credentials | Authenticated VoxLoom user | Open the shared authorization editor for that same user |
| Agent definition and capability selection | Agent owner or authorized editor | Choose available capabilities; never choose another person's login |
| Knowledge sources and synchronization | Knowledge library | Open its source manager, return a library reference |
| Repository and execution scope | Existing workspace/task/destination authority | Choose/register within current rights; do not expand rights silently |
| Robot connection | Existing platform or personal connection owner | Reuse only when permitted, or configure an owned connection |
| Write approval | Actual task initiator | Confirm a frozen operation after reviewing target, content, account, and effect |

One-stop UX does not mean collapsing these ownership boundaries or implementing an all-or-nothing transaction across several external services. Each step has its own result, revision, and recovery action.

## 5. Caller-owned execution architecture

### 5.1 Trust boundaries

```text
Authenticated web request / authenticated robot ingress
       |
       v
Platform identity resolver and task admission
  verifies caller, destination and Agent access
  freezes initiator + binding generation + task identity
       |
       v
Dedicated uncredentialed personal Runtime and governed broker
  model chooses a supported action and business arguments
  one pending broker call, no credentials or auth mount
       | connection-bound request (never a user-selected principal)
       v
Trusted parent account service and process supervisor
  rechecks admission, caller, generation, exact scope and approval
  starts sandboxed fixed-argv CLI with parent-private credential mount
       |
       v
Bounded redacted progress/terminal -> the SAME Runtime broker call
       |
       v
Caller-private task result; group receives only safe host status
```

Runtime remains the execution authority: tool operation lifecycle, process cancellation, execution journal, and terminal outcome are not reimplemented as a second VoxLoom task engine. VoxLoom owns identity linking, external-account authorization, the human approval interaction, credential resolution, and UI projections. A login session is a separate account-management lifecycle, not an Agent execution task.

The current Runtime host-capability `extra_handler` path records its own control-call lifecycle and marks admission `not_required`; it is not a safe shortcut to launching a CLI. The proposed extension uses ordinary host capabilities only for catalog/readiness/preview operations. Execution-bearing personal actions enter the existing governed tool broker with an explicit personal-account backend and approved action descriptor. Reuse the Runtime process supervisor rather than introducing a VoxLoom process scheduler. The control path must delegate canonical settlement to that broker, not record a second terminal event for the same call. The governed personal call waits for parent-owned account/approval evidence without recording a business terminal result. That pending state and its cancellation/expiry are explicit personal-call lifecycle events. They do not reuse the repository `ApprovalContinuationStore`, workspace session grants, or the host `extra_handler` status fields. A JSON field such as `needs_confirmation` alone cannot suspend or approve execution. After restart, a pending call is reconciled against the same parent operation record; it is not re-executed or rebound to another account.

`BackendToolRequest` currently serializes arguments, descriptor, authorization, and prepared-call data. None may contain credential values, auth documents, callback addresses, or private file-DEKs. A host-owned resolver supplies an in-memory credential lease only inside the trusted parent-side backend immediately before process start, with revocation checked again at that boundary; it is never sent over IPC to the model-bearing Runtime worker. The effective process deadline is the minimum of the action deadline, task deadline, and credential lease; the existing wrapper's before/after deadline checks alone are not a hard process timeout. These integration changes require sibling Runtime tests for single terminal state, cancellation, journal redaction, and continuation identity.

The account service lives in the trusted platform parent, physically separated from the Agent-owner worker. Each task gets a lightweight, single-admission personal Runtime process; this is not a persistent container per user or a copied repository. The personal profile registers only personal catalog/readiness/preview and the governed personal backend. It does not reuse `conversation` (which forbids data-plane effects) or `build` (which exposes shell/full access), and does not register ordinary file, shell, skill, plugin, or delegated execution tools.

The trusted parent starts credential-consuming fixed-operation processes through the Runtime process-supervisor component and reports execution events to the same canonical personal Runtime broker call. The parent does not create a second task terminal ledger, and the model-bearing Runtime process does not receive a credential lease, credential path, or secret environment. The parent performs the final credential/approval check immediately before starting the sandboxed CLI. Tool commands run in an empty private temporary directory; initial personal operations do not require a repository mount. An approved future artifact read is a separately scoped mount, not authority over the whole checkout.

### 5.2 Trusted caller admission

For web Chat, the platform obtains the caller from the authenticated session and its admitted `initiatorUserId`. The browser does not supply an authoritative user ID. Agent-to-Agent room relays may retain the initiator for conversation provenance, but do not inherit personal execution grants. A separate host admission is required before another Agent can request personal-account work.

For DingTalk, the authenticated ingress records the application from the configured connection and the exact sender namespace. The binding resolver matches `clientId + corpId + subjectKind + subjectId`. Missing organization is an explicit application-local namespace, not a wildcard. No nickname or Agent-owner fallback is allowed. The admitted binding ID and generation are retained so unlink/relink cannot revive old authority. If the sender has no linked VoxLoom account, a short-lived pending intake freezes that exact source identity, not an Agent owner. It may be claimed only after the signed-in person completes the existing verified binding for the same source identity. No personal tool runs before that claim; stale/unclaimed intake expires and cannot be reassigned by editing an ID.

Trusted source admission is idempotent. The parent imposes a unique source key over provider, configured connection/application scope, conversation, source message, and selected Agent reference. Repeated delivery of the same message to the same Agent returns the original private request ID and admission; it cannot start a second CLI operation. The canonical input digest must match on replay, or admission rejects. Explicit mentions of different Agents may create distinct requests, each independently authorized; retries, frame redelivery, source classification retries, or lease recovery for the same Agent are not new user requests. UI creation has the equivalent caller-scoped idempotency key described in section 8.1.

A group mention of a supported personal-tool task is routed into a caller-private admitted task without requiring the user to manually recreate it on another page. The platform validates any proposed action against the reviewed action catalog, argument schema, source identity, Agent policy, and required scope. A model's proposed action is data, not authority or confirmation. Once selected, the original group-facing turn does not also start the broad conversation/coding tool path. It receives only a host-authored safe status and private task link. Unselected ordinary conversation retains its existing behavior. Do not remove `chatIsolation` globally, and do not add personal tools to the unrestricted DingTalk conversation `hostGrant`.

For each admitted personal task the parent starts one dedicated, uncredentialed personal Runtime process and associates the admission with that exact IPC connection and process generation. Only one live process may execute an admission. The worker cannot select a user, binding, or principal. A trusted handshake binds one Runtime run ID to this connection; a second run on it, the same run from another connection, or a stale generation is rejected. Call IDs are idempotency keys, not capabilities.

Execution IPC contains only the run/call identity, registered action ID, and business arguments. The parent normalizes and validates arguments independently against its own catalog revision, then validates the connection-bound admission, caller, destination, account generation, expiry, and operation approval. It ignores/rejects caller-provided user IDs, binding IDs, and confirmation flags. The parent IPC descriptor is not inherited by any tool subprocess. An ordinary tenant worker's RPC token and a freely supplied `callerUserId` do not authorize a personal task.

Trusted intake must be isolated from model-controlled code execution. The current account worker can receive robot events and execute Agent work in one process environment; reading that worker's writable registry does not turn its caller assertion into independent evidence. Personal-tool admission therefore requires a trusted ingress/coordinator record created before execution dispatch. For DingTalk this means a collector whose callback credentials and admission authority are unavailable to the Agent's code process. A task reference is delivered only to its intended isolated execution context, not persisted in the shared repository or provided to another caller's concurrent run. This is an implementation gate, not a claim that the existing binding-observation IPC already provides this stronger task authority.

The principal is immutable for a logical task. Each fresh invocation has its own principal even when two users share the same Agent, model, repository, or OS process. Continuations use the original admission reference. New user requests do not inherit authority from previous conversation text.

#### 5.2.1 Task admission and per-call operation records

One task is not one CLI action. A private Agent task may read an a1 work item and then propose a DWS todo. The source-key/idempotency record freezes the task input, caller, Agent reference, allowed action IDs, policy and catalog revisions, private audience, and first-bound logical Runtime IDs. The current parent-only `PersonalRuntimeAssignment` contains those distinct Runtime run/execution IDs plus a parent-captured process generation. Logical IDs remain immutable; process replacement is allowed only through the reservation/positive-cleanup protocol in section 5.2.2. The model-side Runtime binding remains an opaque `{admissionRef}`. Public intake DTOs omit input bodies and the Runtime tuple.

Each allowed provider gets a task-level identity pin. At admission the store snapshots the current connected generation and external subject/organization; a never-connected provider has a null pin. Admission replay compares immutable task input, not later live pins, so reconnecting does not create another task. Required providers in `revoking` block new task admissions. First binding needs an explicit parent-service CAS. Same-person revalidation may move only that provider's pin and unreleased operations to the new generation, after comparing subject and organization and invalidating unconsumed approvals. A different identity or a cancelled task cannot be resumed through that path.

A separate operation record, unique by `(requestId, callId)`, freezes a catalog action, normalized arguments, canonical digest, provider, account generation, approval class, target/effect and revision. Registration validates the connection-captured Runtime assignment and task policy. Exact call replay returns the same operation; changed action/arguments conflict. A null-generation operation can wait for first authorization but cannot release. Registration, first bind, revalidation, approval creation, authorization and release all reject provider revocation. Other providers retain their own pins and the same task Runtime assignment.

The catalog has an explicit approval class: supported reads require admission; `dws.todo.self.create` requires exact caller approval regardless of any later effect classification. Operation registration and release compare the current catalog revision to the frozen revision and fail closed on mismatch. A changed implementation cannot silently reinterpret an old action ID under a weaker schema, capability or approval class.

Approval evidence binds to the operation ID/revision and its entire frozen tuple, not merely to a task-wide action. Repeating creation returns the identical still-live pending/approved record; an expired unconsumed approval may be replaced only before release. One immediate transaction validates task, assignment, capability, current identity/generation and exact approval, consumes the write approval, and records one `releasedAt` authority fence for either a read or a write. A duplicate release never authorizes another spawn, including through another approval. First binding atomically pins unreleased null operations and invalidates any unconsumed approval; consumed records never revive.

`releasedAt` is not an execution terminal state. The trusted process host rechecks task/provider revocation immediately before spawn under the same user/provider coordination lock used by revoke. A release-before-spawn crash leaves the fence and consumed approval intact. Runtime reports rejection, unknown outcome or reconciliation according to actual evidence; neither a new call ID nor clearing the fence is automatic recovery. Runtime retains the only execution journal. `finishRevoke(provider, exact generation)` is a trusted service cleanup assertion after actual OS process/secret cleanup, not a browser or worker command. Candidate begin/activation remain blocked throughout `revoking`.

#### 5.2.2 Runtime startup ownership and verified replacement

One live personal Runtime is enforced before launch, not only by rejecting a second handshake after two models have started. A durable per-task reservation in the same private control database holds a random owner ticket, parent-instance nonce, monotonically increasing process generation/revision, private process/connection references, and reserved/starting/bound/cleanup-pending/closed ownership phases. These are resource fences, not execution results. The initial reserve commits before process creation. A synchronous start under the shared revoke/recovery gate has a permanent per-claim start latch; uncertainty retains occupation and cannot authorize another start.

The first Runtime run/execution IDs stay immutable and the run ID remains globally unique. Bind captures the actual parent connection object and generation once; ACK must precede model dispatch and tool execution. A connection is not supplied as browser/worker JSON. Ordinary unclaimed assignment changes are removed from the manager path. A replacement process can bind only after durable closure of the old slot, at a higher generation, to the same logical IDs and Runtime journal.

Recovery first fences the old process context and cancels its task-associated open credential-consuming intents. A trusted owner can acknowledge closure only after positive Runtime/IPC and all associated effect-process cleanup. Disabled users may be cleaned up but receive no execution grant. After a crash, missing PID, elapsed lease, parent death, or a client flag cannot prove closure; absent independent authenticated guardian attestation or operator-authorized verified cleanup, the slot stays blocked. No orphan claim is silently adopted.

Replacement updates only unreleased operations' current Runtime assignment and revision; operation/call IDs, arguments, digests and external-account pins remain. Old pending/approved approvals are invalidated. Released execution rows and consumed approvals remain byte-identical and cannot become spawn permission, including release-before-spawn crashes. Read-only replay authorization separately checks the current connection, immutable logical task and current same-person account authority without repinning historical execution rows. Execution assertions remain strict. Runtime restores the same pending broker call; unknown started attempts do not become `not_executed` without positive native evidence.

This amendment received actual Grok `RUNTIME_RESERVATION_PASS` (`01a10020-7085-74c1-99ef-6c6444e4ddd3`). Its implementation and the eventual manager must pass concurrent-parent startup, stale connection/generation, graceful same-call replacement, unproven-crash refusal, immutable consumed-history and replay-without-execution tests.

### 5.3 Secret isolation

Credentials must not live under the normal Agent/project workspace or its tool-readable HOME. Each external-account group has one canonical private auth generation in host-owned storage. The storage implementation uses bounded reads, regular-file validation, link rejection, descriptor-relative operations where applicable, and private creation modes.

Only the dedicated credential-consuming execution context receives that generation. Do not mutate `process.env` around asynchronous runs. Build a fresh allowlisted child environment and pass it to a fixed executable. Do not pass secrets on argv. Block ambient a1/DWS token overrides, inherited `SSH_AUTH_SOCK`, machine NCS sockets, shared Keychain access, and arbitrary CLI configuration roots.

On supported hosts, an OS sandbox constrains the CLI to its credential group, approved temporary files, required executable/library paths, and approved artifact inputs/outputs. It cannot see sibling account roots or the platform console token. The converse boundary is mandatory too: ordinary Agent code must be unable to read the broker's credentials, memory, IPC capability, or another invocation's credential mount. Sandboxing only the credential-consuming CLI does not protect it from an unrestricted same-UID Agent process.

The recommended supported topology separates trusted intake/control, sandboxed uncredentialed Agent execution, and sandboxed fixed-operation credential consumers. Before starting personal authorization, readiness must prove all model-controlled execution sharing that host is contained from account secrets and privileged IPC. A deployment that still runs unrestricted model-controlled shell under the credential broker's OS identity cannot enable personal tools merely by selecting a per-command HOME. It must first enable the reviewed execution containment or place the broker behind an actual separate OS security boundary.

Do not silently change unrelated deployments' global sandbox settings. The personal-tool feature has a mandatory containment requirement, surfaced before a user starts authorization. Any required installation/configuration change is explicitly reviewed and authorized; inability to meet it is a visible unsupported-host state, not a fallback to the server account.

The concrete sandbox profiles start from denial rather than the legacy account worker's broad allow policy. macOS permits only the fixed executable/library files, this invocation's auth generation and temporary directory, required basic process operations, DNS/TLS networking and the original login's loopback listener; it denies machine NCS execution, shared Keychain services, and access/signals to unrelated processes. Linux uses Bubblewrap user/PID/IPC isolation with parent-death termination and minimal read-only runtime mounts, no real HOME or user-session/credential sockets, plus a syscall/exec policy where needed. It must retain networking for legitimate provider requests. OS-level TCP/DNS restrictions alone are not claimed to enforce provider-domain allowlisting; pinned trusted CLI versions, fixed command construction, approved provider URLs and rejection of endpoint overrides enforce that action contract. If stronger domain egress enforcement is needed for a descriptor, that descriptor stays unavailable without an explicit egress-control implementation.

The supervisor receives the complete replacement environment, never the existing `processCommandEnvironment` merge. For personal operations `background=false` is invariant. Unit and real-process tests must prove that parent IPC handles and ambient token/socket variables are absent and that the process group is actually gone before secret cleanup.

Implementation canaries found that an allowed forked Bun child can call `setsid` or `setpgid`, leave the owned process group and close its pipes before exiting. Accordingly both personal macOS profiles deny child creation: the trusted parent launches the initial fixed executable as a session/group leader; the personal Runtime uses parent IPC, not its own subprocesses. Native synthetic tests must reject `fork`, `vfork`, `posix_spawn` and `posix_spawnp`, with unsandboxed positive controls and normal in-profile file/stdio operation. A pinned CLI that requires child processes stays unsupported; do not restore `process-fork` as a compatibility fallback. This correction received bounded Grok `NO_FORK_PLAN_PASS` (`01a0ffaf-8b51-74a1-9907-ecbeb3c82583`). It does not establish provider compatibility, protection after abrupt parent death, or containment of unrelated legacy model processes. Independent parent-death supervision remains an activation gate.

a1's NCS fallback requires special handling: an explicit BUC selection is necessary but not, by itself, proof that all commands cannot fall back. A 2026-10-03 isolated no-auth probe actually attempted the machine's NCS binary despite the synthetic HOME; the OS sandbox refused it. DWS's isolated no-auth status exited zero while returning `authenticated:false`. Conformance tests must therefore block machine-auth channels and prove that an unconnected/expired personal account refuses the operation. Neither CLI exit zero nor a successful server-NCS identity is proof of personal authorization. Full connected-login and refresh conformance still requires verified personal identities.

DWS must isolate both configuration and file-DEK storage; changing `DWS_CONFIG_DIR` alone is not accepted as proof. Shared OS Keychain must not supply another user's account.

### 5.4 Personal-tool protocol

The model-facing namespace is provisionally `personal_tools`. Catalog, readiness, and preview operations use a registered host capability; execution uses the governed backend path described above. The authenticated user is resolved exclusively from Runtime-issued context and the platform admission ledger. Provider IDs, tool schemas, and execution routing are registered together so an execution request cannot be downgraded to the automatic-approval host-control path.

Each action descriptor contains:

- Stable action ID, provider/authentication group, pinned adapter revision, and user-facing purpose.
- Strict business-argument schema and a fixed command construction function.
- Required external identity/organization, resource scope, expected effect, and confirmation policy.
- Explicit input-artifact policy, bounded output parser, secret fields, and provider receipt policy.
- Timeout, cancellation behavior, and whether a failed transport permits safe status reconciliation.

There is no arbitrary command string, arbitrary executable, shell interpolation, environment override, general `--config`/`--profile`, or caller-supplied `confirmed: true`. Authentication, export/import, credential reset, installation, update, plugin/exec escape hatches, and arbitrary filesystem paths are not business actions.

Help/schema discovery can describe only supported and version-verified actions. Unknown commands are unavailable, not heuristically classified as read-only. Safe artifact references are resolved by the host; a Markdown image, `@file`, output flag, or repository hook must not become an implicit arbitrary file read or credential leak.

Required end-to-end scenarios for this release are:

1. a1: inspect a selected work item or CI/pipeline result with the caller's identity.
2. acode: inspect a selected repository/code-review object using the a1 Code identity, independently checking that capability.
3. DWS: locate and read permitted document content with the caller's organization/profile.
4. DWS: prepare and, after the caller's exact approval, create a task or send a message to a selected target.

These are minimum acceptance scenarios, not a claim that every subcommand of either CLI is safe or supported. The shipped catalog must be visible so users and Agents can distinguish supported tasks from unavailable commands. Additional actions require the same descriptor/conformance tests, not new pages or ad hoc credential injection.

The first candidate descriptors are grounded in installed help/schema, not guessed commands:

| Action | Fixed CLI construction | Validation/result rule |
|---|---|---|
| `a1.workitem.get` | `a1 project workitem get <id> -f json` | Explicit ID; no ambient project/branch defaults. Validate observed result shape before enabling readiness. |
| `a1.ci.run.get` | `a1 ci run get <runId> --repo <repo> -f json` | Require run and repository; omission would select the current branch's latest run. |
| `acode.project.get` | `acode --json project get <repo>` | Require explicit repository, never `.` fallback. This handler can print errors without a nonzero exit code; stdout/result validation is mandatory. |
| `dws.doc.search` | `dws doc +search --query <query> --limit <1..30> -f json` | Bounded pagination and explicit incomplete-result signal. |
| `dws.doc.fetch` | `dws doc +fetch --node <id-or-approved-url> -f json` | Provider-owned node/URL only, bounded result; no arbitrary endpoint or file input. |
| `dws.todo.self.create` | `dws todo +remind --task <title> [--at <due-ISO8601>] -f json` | Host resolves self; `at` is due time. Host may add `--yes` only after exact caller approval. Provider schema declares taskId/subject/verified, but the live envelope must be verified. |

No successful live business result has yet been observed for these candidate adapters. Their real output validators are a required conformance deliverable, not permissive `JSON.parse` placeholders. A CLI version mismatch, missing identity, provider warning/error-only output, or unknown envelope must remain distinguishable from successful business completion.

### 5.5 Approval and execution outcomes

Read/write classification comes from the reviewed action descriptor, not a natural-language guess or a `readOnly` argument supplied by the model. External writes require a frozen operation record containing caller, task, account generation, action/adapter revision, canonical arguments digest, target, visible effect, and expiry.

Only the initiating person's authenticated UI decision can authorize that record in the initial implementation. Another group member, an Agent relay, a quoted past message, or a model tool argument cannot authorize it. Changes to the target, arguments, identity, or binding generation require a new approval. A later source-specific confirmation must carry equally strong identity and exact-operation evidence before it can be supported.

Personal descriptors use a distinct fixed backend binding and authorization path. Both `ToolBrokerScope.decidePrePrepare` and `decidePostPrepare` must route these descriptors to parent admission validation before their generic `read`, `approval:none`, `host_user`, or `checkpoint_auto` shortcuts. The broker's session-grant matcher, checkpoint-to-auto promotion, nonlocal-effect auto fallback, and checkpoint consumption must not relax a personal operation's requirement. Reads require a valid connection-bound task admission; writes additionally require the exact caller approval. `full_access`, run posture, and prior workspace/session approvals never authorize a personal external effect. The parent checks the same proof again before spawn. Existing repository `ApprovalContinuationStore` behavior remains unchanged; personal approvals have their own purpose-bound host evidence, not a repurposed workspace grant.

The UI displays `waiting_for_confirmation`, then Runtime-owned execution facts. It never treats CLI exit code zero alone as a business success. Provider receipts/readbacks determine success. Unknown network outcomes are retained and reconciled read-only when possible; they are not automatically repeated.

Cancellation stops and reaps the owned subprocess within a bound, but is not a promise to reverse an already submitted external change. The task records an unknown outcome if no authoritative receipt can be recovered. A cancelled invocation must not leave a background CLI carrying a live user's credentials.

Approvals and invocation deduplication are separate. A consumed approval cannot start a second operation. Retrying the same tool call returns its retained result or a reconciliation status; it cannot silently re-execute a side effect. Retained results still require read authorization before disclosure.

### 5.6 Concurrent refresh, reconnect, and revoke

Serialize authentication mutations and refresh-sensitive invocations per user/authentication group across console and serve processes. Use a cross-process lock/owned worker queue, not merely a module-local Promise chain. Different users do not share that queue.

A reconnect creates a candidate generation. It does not overwrite the active generation until identity validation succeeds. A failed or cancelled reconnect retains the last usable generation. Once a changed identity is activated, old operation grants and approvals are invalid; they must not be rebound to the new person automatically.

Revoke first prevents new admissions durably, then cancels in-flight credential-consuming work. Only after process termination is confirmed may the corresponding secret generation be deleted. If termination cannot be confirmed, status remains visibly revoking and new work stays blocked. UI unlink of a DingTalk source identity also invalidates admissions created from that identity.

A completed or suspended task keeps its original principal. Reauthorization may renew access to the same external identity only after an explicit revalidation step. It must not revive a consumed write approval or a task cancelled by the user.

#### 5.6.1 Cross-process credential-consumer coordination

Console and serve are separate trusted parents. They coordinate through durable, non-stealable reservations in the same local, lockable platform-private SQLite database. Each user/provider slot has an independent monotonic claim fence, distinct from the secret generation, and a parent-created host-instance nonce and random ticket. No TTL, missing PID, parent death or Runtime terminal state proves cleanup or permits stealing the slot. These records represent resource ownership, not a scheduler or business outcome journal.

Arming persists the exact operation/candidate identity and secret generation before spawn. For business calls, arm and the single-use release/approval consumption share one outer immediate transaction on the same connection; nested helpers may use savepoints but cannot commit independently. A second short immediate transaction rechecks all authority and performs only synchronous Runtime supervisor start and handle binding, using the same write gate as provider revoke and task cancel. No process wait, network operation or Promise is awaited while the gate is held. The process host sets an in-memory never-reset per-ticket start latch before start. A start or commit failure leaves the durable armed intent blocking and the latch set, with any live handle retained for termination; it cannot start twice.

Revoke atomically changes provider state and marks its claim cancelled without waiting for the lifetime reservation. If revoke commits first, a later start rejects. If start wins, revoke finds its durable intent. The process host calls Runtime's asynchronous `wait` immediately after start to register its cancellation poll, retains that Promise outside the transaction, and does not await it inside the gate. The synchronous registration prefix cannot query or reenter the claim database. The first timer tick runs after commit and makes a fresh short read. A definitive revoked/disabled/cancelled/missing/mismatched claim requests termination. A transient unreadable result is not proof of revocation: retain the slot and secrets, retry on the existing poll, and after 250 ms without any authoritative read request termination as authority unavailable. That is not a business-failure or rollback claim; the independent process deadline still applies.

Only the matching parent nonce/ticket/fence with its in-memory confirmed supervisor wait result may acknowledge closure. Cleanup-only paths remain usable for disabled users, while new grant paths do not. An unarmed reservation may be released by its owner; armed or unknown reservations require positive process-group and pipe cleanup. Unconfirmed cleanup remains blocked with secrets retained. Provider `finishRevoke` rejects while a claim remains. Startup does not adopt orphan claims; recovery needs separately verified cleanup, not a reset flag. In the first version all credential-consuming login/check/refresh work runs as supervised fixed CLI children, not uncoordinated parent network calls.

SQLite descriptor close-on-exec and child descriptor isolation require a real-child lock regression before enabling credentials. The supervisor receives only intended stdio and a complete replacement environment. A claim must never contain secrets, argv, environment, or a killable PID. Runtime remains the only execution lifecycle and result authority.

### 5.7 Shared repositories and result audiences

A repository may be reused; checkout ownership is not personal identity. Personal-tool working directories are nevertheless host-selected. The model cannot choose a directory containing another person's credential state.

Git commit attribution and authenticated push are different concerns. Do not mutate shared repository/global Git user configuration. If a Git workflow is included in an action descriptor, use invocation-scoped identity and a serialized repository operation, and separately select the authorized push identity. Adding a display author does not prove that the push used that person. General Git credential brokering is not implicitly implemented by a1/acode login.

Group results require an explicit audience policy. A caller's access to a document does not mean every group member is entitled to its contents. Personal-tool results, private approval details, and any model context which has consumed those results remain in the caller-private task runtime. The group-facing model never receives them, so it cannot paraphrase them into a room reply or shared memory. The group receives only a host-authored safe status/link, and opening that link requires the initiating account. Publishing selected content back to the group is a separate exact-content approval and delivery action. Prompt instructions alone are not an audience boundary.

## 6. Authorization sessions

### 6.1 Common lifecycle

Account setup states are `not_connected`, `starting`, `awaiting_user`, `verifying`, `connected`, `expired`, `failed`, `revoking`, and `unsupported`. The service returns only public identity/status fields. It never returns an auth document, refresh token, file-DEK, or arbitrary provider stdout.

One active attempt per user/authentication group is owned by a short-lived unpredictable session ID. Sessions are bounded, cancellable, and associated with the signed-in account. Restart closes or expires unfinished login sessions; it does not fabricate a completed login. Old callbacks and confirmations cannot act on a replacement attempt.

The supported CLI version is checked before presenting a link. Parse only bounded, expected output fields and allowlisted HTTPS authorization hosts. Unknown output yields an explicit unsupported-contract failure. stdout/stderr from login are never appended to Agent logs or generic task telemetry.

### 6.2 a1/acode

Run the explicit BUC flow in a private candidate auth generation with machine-auth access denied. Keep the original CLI process, listener, state, and PKCE verifier together.

The user opens the original official link. For the accepted first version, the user pastes the resulting loopback callback URL only into the same account setup panel. The server validates the exact observed loopback origin/port/path, one state, one code or error, expiry, and ownership. It does not fetch an arbitrary user-supplied URL or follow redirects. It reconstructs the request to the retained local listener and consumes the callback once.

After exchange, validate the actual a1 person and separately check the Code slot used by acode. A connected a1 account can honestly have unavailable Code access. Show the failure reason without calling the entire setup successful. AuthX links, if returned, require a new explicit human step; the Agent never confirms them.

### 6.3 DWS

Use device authorization with browser launch suppressed. Display the verified URL and user code in the owner's setup panel; neither belongs in a group, an Agent prompt, or a log. Poll according to the supported CLI/provider behavior under an explicit expiry bound.

Run the CLI with isolated configuration and isolated file-DEK storage. After authorization, select an unambiguous verified organization/account. When several organizations are available without an explicit current choice, ask the person to select; never choose the first row or reuse an ID across organizations.

Identity validation must use the actual provider response. `authenticated: true` by itself does not identify the person. Unknown or partial identity results prevent activation of a candidate generation.

## 7. Inline workflow and UI implementation rules

Reuse one set of resource editors/pickers. New task-oriented surfaces call those editors with explicit context and receive public IDs/revisions. They do not copy entire feature-page state or create independently maintained forms.

A workflow state includes its logical purpose, owner, chosen Agent/destination/resource IDs, last successful step, and pending operation references. It is invalidated on account changes. Authorization codes and credentials remain memory-only. Any recoverable non-secret draft is stored only through an authenticated, bounded persistence path; browser storage must not become a cross-account secret cache.

Use the current v2 visual language: compact cold-gray/teal UI, intentional hierarchy, stable action placement, and progressive disclosure. Do not introduce another theme or remote assets. A setup summary answers: what is ready, what is missing, what account will act, and what the primary next action does.

Show human names first, technical IDs second. Account states must be distinguishable from connection transport states. Button labels describe business outcomes. Do not expose internal CAS vocabulary as the main recovery UX: fetch the latest revision, show the changed fields, and ask for a targeted decision without discarding unrelated drafts.

Each write keeps the current strict account epoch, revision, unknown-outcome, and no-auto-replay protection. Unifying the flow must not weaken those invariants. A modal must not trap navigation indefinitely; cancellation, stale views, restart, and back/forward navigation have tests.

## 8. Implementation boundaries

### 8.1 HTTP and continuation contracts

All personal endpoints are served by the trusted platform parent, before tenant proxying. They use the signed-in cookie, exact Origin on mutations, current-account header, bounded strict JSON, and no-store responses. An operator/chat/worker transport token cannot manage another person's account. Unknown/non-owned resource IDs return the same safe not-found result.

| Route family | Contract |
|---|---|
| `GET /api/auth/v1/personal-accounts` | Current person's public binding and cached check status. No implicit login/refresh side effect and no token/path/DEK fields. |
| `POST /api/auth/v1/personal-accounts/{a1,dws}/authorize` | Start one owner-scoped candidate login attempt after host-isolation preflight. Return public session ID, expected human step, official allowed authorization URL/code, and expiry only to this owner. |
| `GET /api/auth/v1/personal-auth-sessions/<id>` | Read the same attempt's safe state. A reload may recover the owner-only authorization step, but never a raw credential document or PKCE verifier. |
| `POST /api/auth/v1/personal-auth-sessions/<id>/callback` | a1 only; bounded callback URL in the body, exact saved listener/state validation, single consumption. Never place callback data in navigation or access logs. |
| `DELETE /api/auth/v1/personal-auth-sessions/<id>` | Cancel the attempt; stop its owned process, invalidate callbacks, preserve the previous active account generation. |
| `POST /api/auth/v1/personal-accounts/{a1,dws}/check` | Explicit identity/health check, possibly performing a serialized credential refresh. Compare against the bound external identity. |
| `DELETE /api/auth/v1/personal-accounts/{a1,dws}` | Begin durable revocation, refuse new admissions immediately, report revoking until process cleanup and secret deletion are confirmed. a1/acode share the auth group. |
| `POST /api/auth/v1/personal-tasks` | Accept explicit Agent reference and task input under the actual session user. Enforce a caller-scoped idempotency key and input digest. Return the stable private request ID and preflight state. |
| `GET /api/auth/v1/personal-tasks[/<id>]` | Caller-private list/detail projection. Reconcile ownership and Runtime facts; never proxy to the Agent owner's data store. |
| `POST /api/auth/v1/personal-tasks/<id>/resume` | Resume that same request after authorization using an expected admission revision; recheck caller, source binding, Agent revision and account identity. No replacement principal or auto-approved write. |
| `POST /api/auth/v1/personal-tasks/<id>/approvals/<approvalId>` | Caller decision over the retained exact operation and expected revision. The payload contains a decision, not new command arguments or an account override. |
| `POST /api/auth/v1/personal-tasks/<id>/cancel` | Revoke further task admission and request Runtime cancellation; preserve truthful execution/unknown outcome. |

Auth URLs/codes are owner-only transient setup data, never displayed in shared task activity, groups, or logs. Safe task receipts contain identifiers and verified business result fields, not raw subprocess output. Account-management code and task-state transport use separate DTOs so a generic render cannot accidentally expose a login response.

An inline editor is called with an immutable purpose/context descriptor and a scoped API client captured from the current account generation. It returns either cancelled or `{resourceId, revision}`. Credential results are never returned to the parent UI workflow. Closing the overlay does not dispose the task page. Browser Back cancels or steps out of the overlay without replaying a mutation; full page refresh loads the stable request from the server. Account/mode changes dispose both overlay and previous task view before any new principal becomes visible.

### 8.2 Files and responsibilities

Proposed modules are new unless marked existing. Exact implementation signatures are derived from these contracts after the external design review.

| Responsibility | Location |
|---|---|
| Caller admissions and personal-account metadata | New `src/accounts/personal-tools/control-store.ts`, opened explicitly by the trusted platform parent against its private control database outside all `users/<id>` and chat-sandbox roots. Do not add these tables/factories to tenant `Registry.accounts()` or worker-local `AccountStore`. Read enabled-user/session facts from the existing platform AccountStore only through a parent-owned authorization port. |
| Login sessions and a1/DWS adapters | `src/accounts/personal-tools/auth-sessions.ts`, provider-specific adapters |
| Account API and private task approval interaction | New parent-only route module mounted explicitly by the platform console before tenant proxying, injected with the private control store and platform session verifier. Worker `AccountHttp` does not mount personal-account/task routes; never derive their store from whichever Registry a host happens to use. Existing DingTalk binding routes remain separate. |
| Trusted personal-task intake | New parent-side `src/accounts/personal-tools/dingtalk-intake.ts` collector and admission coordinator; authenticated Web Chat intake in `src/chat/http.ts`/`src/chat/store.ts`. The current model-bearing DingTalk adapter/worker is not personal-task authority. |
| Group facade and normal-message preservation | `src/channels/dingtalk/adapter.ts`, `src/channels/chat/run-context.ts`, `src/chat/*`, `src/dispatch/dispatcher.ts`; route only catalog-validated personal intents to private admission, retaining ordinary conversation behavior |
| Personal Runtime worker and fixed-purpose transport | New `src/accounts/personal-tools/runtime-worker.ts` and parent manager; CLI worker entry wired explicitly, one admission/run/IPC generation; no parent credential or login-state transfer |
| Runtime personal-tool binding and parent resolver port | `src/runtime/runtime-host.ts`, `src/runtime/coding-task-runtime.ts`, focused personal-tool host module; parent-side spawn adapter only |
| Runtime governed lifecycle/backend | Sibling `flyclaw-runtime/agent-core/src/tool-execution/{backend,broker,governance,process-backend}.ts` and focused personal backend module; parent-supervisor transport reuses one canonical broker call |
| Runtime narrow capability profile and tool whitelist | Sibling `flyclaw-runtime/agent-core/src/agent-run/capability-profiles.ts`, `governed-assembly.ts`, and run-admission/profile validators; add a dedicated personal profile without broadening conversation/build or child inheritance |
| Workflow shell and contextual resource editors | `src/admin/console/client/core/`, `ui/`, and purpose-specific feature modules |
| Agent workspace, Tasks, My account, Resources navigation | Existing `src/admin/console/client/app.ts` and feature entrypoints, with old deep-link mapping |
| Versioned capability catalog and conformance | Provider action descriptors plus fixtures and isolation tests, separate from UI definitions |

No changes to AGENTS.md, global CLI login/config, platform/user permission grants, or unrelated model reasoning work are included. The sibling Runtime currently has unrelated dirty model configuration/reasoning-profile work; it must be preserved and excluded from this feature's commits.

## 9. Conformance gates and verification

| Gate | Required evidence |
|---|---|
| Authoritative identity | Real authenticated web and synthetic trusted DingTalk ingress reach a frozen caller; model-supplied IDs and a tenant transport token alone cannot replace it |
| Same Agent, different callers | Two simultaneous runs of the same Agent obtain different expected provider identities/results; a shared repo does not affect this |
| Credential denial | Ordinary Agent filesystem/process access cannot obtain any personal auth generation, shared Keychain identity, or server-NCS fallback |
| CLI conformance | Complete a1/acode and DWS login, identity read, refresh, revoke, and version rejection in isolated test identities, with no secret output |
| Exact approval | Another person, an Agent relay, a changed argument/target, an expired record, or a stale account generation cannot execute the reviewed write |
| Lifecycle | Timeout/cancel/disconnect/restart terminates owned processes or reports the truthful revoking/unknown state; no free-running credential consumer remains |
| Replays and children | Continuations retain only the caller on the original admission; different-user retries reject. Child/delegate runs and the original routine/relay run receive no personal-tool grant. A supported relay or recurring-read occurrence requires a new parent-validated admission, never copied or attenuated authority from the original run. |
| Artifact and output safety | Implicit file arguments, paths, Markdown uploads, redirects, error events, and output chunks cannot leak credentials or read unapproved files |
| One-stop workflows | Agent-to-DingTalk setup and task-to-personal-authorization continuation complete without visiting unrelated pages; partial progress survives recoverable failure |
| Audience | Personal results are private by default; a shared group sees only authorized published content |
| Compatibility | Existing personal resources remain owned and editable under current rights; old deep links resolve; unrelated UI forms retain draft and scroll behavior |
| Release | Focused tests, full tests, typecheck, console generation check, compile, and post-commit provenance-aware compiled smoke |

The known live DingTalk transport reconnect failure remains a separate live-acceptance blocker. Duplicate local platform connection was disabled at the user's request, but the personal connection still reconnects. It must not be reported as resolved by these UI changes or bypassed with test fixtures. Binding and personal-account execution tests can proceed independently, but the final real group-message scenario requires a functioning authenticated transport.

## 10. Implementation sequence and completion definition

1. Finish this design and the exact Runtime backend interfaces with the external reviewer. Produce the implementation plan and a review-response table.
2. Build the shared contextual-editor/workflow primitives and the My account surface. Ship no fake connected states.
3. Implement isolated login lifecycles, account generations, provider conformance, and private state APIs.
4. Wire trusted caller admission and Runtime-managed personal-tool execution with exact human approval and real output receipts.
5. Compose the Agent DingTalk setup and task authorization/resume flows, preserving the existing resource owners.
6. Converge the primary navigation and task detail surfaces; retain granular diagnostics as subordinate views and map old links.
7. Run dual-user integration, isolation, replay, cancellation, audience, and UI tests. Obtain real-user acceptance for external authentication instead of substituting a mock success.
8. Dispatch multiple actual Grok reviewers with non-overlapping security/identity, lifecycle/reliability, UI/workflow, and tests/release perspectives. Reproduce findings, fix them, and re-review the changed surface.
9. Commit only this work, run provenance-aware release verification on the committed sources, and push both VoxLoom publication lines with their distinct histories. If Runtime changes are needed, separately verify its publication instructions and ownership constraints. No force push or history merging is permitted.

Completion means no known unresolved blocking findings, all required automated checks passing, and clearly recorded live-validation results. It does not mean that reviewers have proved the absence of all possible defects. A missing reviewer login, an unsupported CLI contract, or an unverified live external identity is a visible blocker, not a reason to silently downgrade the requested result.

## 11. Review questions and status

The external reviewer must independently verify the source-backed claims and answer:

1. Can the platform distinguish an authenticated task initiator from a tenant worker claiming an arbitrary user? Is the admission capability sufficiently scoped and revocable?
2. Can a normal coding task under the same OS user read or steal any broker-held credential? What exact enforcement makes the answer no?
3. Does the proposed Runtime backend preserve one execution/termination/journal authority rather than creating a parallel host scheduler?
4. Can a1 or DWS select a machine/shared identity despite an isolated HOME? Which conformance test detects it?
5. Can a reconnect, account switch, continuation, child run, or scheduled occurrence revive an old authorization?
6. Can a group member gain access to private results through shared history or task links?
7. Do the one-stop flows actually remove required cross-page visits while preserving resource ownership and write confirmation?
8. Are the minimum business scenarios broad enough to demonstrate useful a1/acode/DWS usage, without pretending to support every CLI subcommand?

### Actual external review record

Both first-round reviews were executed by Grok CLI with plan permissions and no subagents, after a successful authenticated probe. Raw local review envelopes retain the actual session IDs/model usage. They are not implementation evidence.

| Round / reviewer | Actual decision | Disposition in revision 2 |
|---|---|---|
| UI round 1, `01a0fef7-756f-7a72-a676-94093e41a5ad` | `REVISE`, eight findings | Defined private request intake versus execution projection, stable deep links, non-unmounting overlays, principal-switch draft rules, real Agent destination test, inbound/outbound distinction, Agent-wide knowledge ownership, and complete route mapping. |
| Security round 1, `01a0fef7-6b53-76a0-bd61-73d15264c6aa` | `REVISE`, PT-1 through PT-6 | Moved credentials/intake authority to the trusted parent, introduced a dedicated no-shell personal profile, rejected worker-supplied identity, excluded automatic-approval paths, specified reverse containment and private result contexts, and prohibited implicit child grants. |
| UI discussion, same session | `READY_TO_REVISE` with explicit contracts | Group mentions create private admitted tasks rather than forcing users to recreate work; only catalog-validated personal intents are split from ordinary conversation. Recurring reads are a later stage of the same release with fresh per-occurrence admissions and no scheduled writes. Logical caller ownership does not mean physical placement under a tool-readable tenant root. |
| Security discussion, same session | `READY_TO_REVISE` with C1-C4 | Added distinct personal approval guards at generic broker/governance shortcuts, one admission/Runtime process/IPC binding, fully replaced child environments and confirmed process-group cleanup, concrete sandbox requirements, and a new narrow personal capability profile. |
| Security revision-2 text review | `REVISE`, R2-1/R2-2 | Revision 3 removes attenuated child inheritance from the acceptance matrix, redraws the credential flow so only the parent sandboxed CLI receives auth state, clarifies parent-evidence waiting instead of repository approvals, and names the personal capability-profile/assembly and trusted intake modules. |
| UI revision-2 text review | `REVISE`, two remaining contracts | Revision 3 makes the private control store explicitly parent-only and excludes worker `Registry.accounts()`/`AccountHttp` mounting; trusted message admission now has a unique source+Agent key and canonical input digest so redelivery cannot create duplicate execution. |

| Security revision-3 text recheck, same session | `READY_FOR_IMPLEMENTATION` | R2-1 and R2-2 closed; review reaffirms connection-bound admission, no secrets in model process, parent validation for reads and exact caller approval for writes. |
| UI revision-3 text recheck, same session | `READY_FOR_IMPLEMENTATION` | Private parent storage and trusted-source idempotency findings closed; related route, overlay, ownership and recurring-read contracts are consistent. |
| Foundation code review, `01a0ff2e-227f-7be2-aa0a-f69507ddea80` | `cancelled`, no formal verdict | Not counted as a code-review pass. Coordinator verified the single-action task conflation and reactivation-before-cleanup defects directly. |
| Revision-4 bounded contract review, `01a0ff3e-0bb7-7683-a985-f22539eb7ecd` | `REVISE` then `CONTRACT_PASS` | Section 5.2.1 separates task from per-call authority, freezes catalog/approval policy, requires provider-scoped revoke checks and exact single release, and preserves Runtime-owned reconciliation. This was a no-tools contract review, not a code review. |
| Cross-process coordination contract, `01a0ff63-c0b9-79f0-94cc-387bedbfe5da` | `REVISE`, `REVISE`, then `COORDINATION_PASS` | Section 5.6.1 requires non-stealable claims, durable arm and same-gate start/revoke, at-most-once parent latch, descriptor/lock evidence, disabled-user cleanup and bounded authority-unreadable termination without false rollback. This was a no-tools contract review; implementation is pending. |

The revision-3 verdicts and revision-4 addendum verdict apply to the design only. Foundation code remains under implementation review. Live provider/transport conformance gates remain explicit implementation acceptance criteria. The user authorized proceeding from final design to implementation and subsequent multi-angle Grok code review without another preference/approval round.
