# Runtime memory adaptation assessment — 2026-09-27

Status: technical evidence collected; **owner confirmation pending, M0-a release gate not closed**. This is an assessment, not an M1R implementation or a release receipt. The implementation plan is unchanged.

## Evaluated dependency and method

The executed dependency is the installed `@aerie/agent-core` 0.1.7 under `node_modules`, referenced by `package.json` as `file:../flyclaw-runtime/agent-core`. Sibling checkout HEAD is `c2c3a6bc2c8e0cedc72adc55e8f8f7f6e4f483b7`; that SHA alone is not proof of installed source identity. The companion evidence JSON records installed source hashes.

Reproduction: `bun scripts/verification/runtime-memory-assessment.ts`. It starts the actual VoxLoom `RuntimeHost`, uses its normal session creation and governed assembly, and supplies a deterministic model gateway. It seeds synthetic principal/profile records and two lessons in a temporary directory, runs two distinct workspace/session scopes, restarts the host, and resumes the first scope. Only `AERIE_HOME` is temporarily redirected within that process; it is restored and the fixture is removed in `finally`. No live provider, group, user memory or upstream source is changed. The two workspace scopes model installation separation; this is not a live channel test or an inventory of existing user data.

Evidence: [recorded results](../../verification/2026-09-27-memory-m1f-m0a-evidence.json). All three runs completed, using 4/4/1 model turns.

Source references below are relative to **`node_modules/@aerie/agent-core/src/`**, unless prefixed with `VoxLoom:`. They refer to the installed source inspected for this assessment, not earlier plan line numbers.

## Q1 — ownership and injection

Native storage belongs to Runtime. `memory-port/factory.ts:30` selects only the native provider; `agent-run/governed-assembly.ts:1666` resolves it under the Runtime data directory's `memory` child. Assembly has an internal `memory_port` option (`governed-assembly.ts:1109`), but the public host options have no memory provider, scope, `experience` or `memoryTools` option (`in-process/index.ts:70`). VoxLoom passes the data directory and model connection, then host capability providers (`VoxLoom:src/runtime/runtime-host.ts:605`); it does not install a managed memory port.

The probe seeds the same native directory and successfully reads its records through actual model tool calls. This proves the active storage path, not the existence of a public host injection API. Type/interface and call-site inspection establish that the latter is absent in this installed version.

## Q2 — scope keys and installation isolation

The native port itself accepts exact scopes: principal is required, and scope kinds include session, workspace, profile and principal (`memory-port/types.ts:35`, `memory-port/scope.ts:39`). It does not interpret missing dimensions as wildcards. The **control facade**, however, constructs and searches a union of session, workspace, profile and principal (`memory-port/control-facade.ts:62`, `:76`, `:79`). Assembly supplies `run.owner`, Runtime session ID, repository ID when bound, and capability profile (`agent-run/governed-assembly.ts:2203`).

Both probe scopes read the same seeded principal record through `memory.search` **and** `memory.get`; both also search the same `plan` profile record. Thus distinct sessions/workspaces do not isolate these shared layers. The owner in this path is `local-single-user`. Merely choosing a different VoxLoom `sessionScopeId`/workspace cannot prevent the broader facade reads. This is a facade scope-union issue, not evidence that the low-level exact-scope port ignores its keys.

## Q3 — default reads, injection and writes

**Yes, unowned memory channels are active under current VoxLoom configuration.**

| Channel | Observed result | Source |
|---|---|---|
| Native `memory.search` / `memory.get` | Both succeed in both scopes, including shared principal/profile data | `agent-run/governed-assembly.ts:1747`, `:2203` |
| Native `memory.propose` | Both attempts fail; do not claim automatic native-memory proposal writes | `governed-assembly.ts:1750` excludes it while unified-memory enforce is off |
| Global Experience at startup | Synthetic global lesson appears in both scopes' first model request | `governed-assembly.ts:2899`; `experience/injection.ts:11`, `:31`; `experience/store.ts:26` |
| Experience after failed tool | Second lesson is absent at startup, present after the denied tool in both scopes | `agent-run/harness/coding-adapter.ts:623`; `experience/injection.ts:68` |
| Terminal bookkeeping | Three rows appended to the synthetic Experience run queue | `agent-run/run-executor.ts:1158`; `experience/store.ts:143` |

Legacy Experience is enabled by the existence of `$AERIE_HOME/experience`, defaulting to `~/.aerie/experience`. This probe intentionally creates it; it does not assert that every deployed host has one. Startup injection skips conversation interactions, but `plan` is not automatically a conversation profile (`intent-resolution/coding-intent-service.ts:166`); the real read-only/fast VoxLoom probe gets injection. Build's conversation classification also depends on prompt classification. Neither this conditional nor a clean host directory is an adequate isolation guarantee. Error guidance and terminal bookkeeping must also be disabled by M1R.

## Q4 — history, questions and deletion boundaries

The second workspace's first request lacks the first workspace's answer marker. After closing and restarting RuntimeHost, reusing the first session **does** include that marker. Thus session reuse carries durable history; process restart does not forget it. Source: `agent-run/governed-assembly.ts:3063` renders a stored snapshot into `conversation_memory`; `rpc-server/sessions.ts:66` opens the store under `<dataDir>/coding`. M1-e's separate embedded Runtime A→B→A regression verifies that rebinding selects new sessions and does not replay A's transcript into B or back into A.

Public lifecycle RPCs exist, but their meanings differ:

- `runtime.coding.reject_question` exists (`rpc-server/handlers.ts:588`, `questions.ts:219`). It settles the question and **queues the old run to resume** (`questions.ts:344`). It is not a passive cancellation operation and must not be blindly called during rebind.
- `runtime.coding.cancel_run` cancels the selected logical turn's active runs (`rpc-server/handlers.ts:562`, `run-lifecycle.ts:1479`). This is broader than invalidating a pending question and can affect already accepted work that M1-e otherwise preserves. No dedicated question-only cancellation endpoint was found in this dispatch table.
- `runtime.coding.delete_session` exists (`rpc-server/handlers.ts:337`, `session-lifecycle.ts:244`). It enforces active-work/fork restrictions and deletes session/run rows while revoking grants; see `session-lifecycle.ts:262` and `session-manager/session-store.ts:693`. This is not proof of total erasure of every journal, submission or artifact copy.
- `runtime.coding.purge_run_payloads` separately removes terminal stream/artifact payloads and deliberately retains receipts (`rpc-server/run-lifecycle.ts:2181`). Therefore session deletion alone must not be advertised as complete privacy erasure.

No 30-day Runtime history cleanup is established by the inspected integration. The observed restart persistence and explicit deletion APIs do not establish an automatic TTL. Operators documentation now explicitly confines 30-day retention to VoxLoom retained messages.

**M1-e risk boundary:** current implementation locally fences the invalidated session and its authority; old questions cannot be answered by a new foreground message, but their Runtime records are not deleted or explicitly settled. Before treating the plan's conditional “cancel pending question if an API exists” as closed, resolve whether it requires whole-turn `cancel_run`. Blind `reject_question` is unsafe because it resumes work. This interpretation and any required cancellation integration remain open for M0-a owner confirmation; the existing local fence regression is not evidence that Runtime questions were physically cancelled.

## Q5 — lifecycle, format and budget

Native records have `active`, `proposed`, `superseded`, `tombstoned` states and `write/search/get/forget` verbs (`memory-port/types.ts:21`, `:89`). The fixture's `forget` returns `{forgotten:true,tombstoned:true}`; subsequent search no longer returns that principal record. This does not prove physical deletion.

Tool search defaults to six results, caps at twenty and truncates each snippet to 1,200 characters (`memory-port/control-facade.ts:79`). Get is line-addressable and capped at 24,000 characters (`:105`, `:123`). Experience startup retrieves up to five lessons and failed-tool guidance up to two (`experience/injection.ts:40`, `:77`); the renderer prefixes an untrusted-guidance warning, but these limits are counts, not a host-defined total token budget. These primitives do not supply VoxLoom's source retention, tombstone similarity guard, visibility or installation authority model.

## Decision and remaining gates

Technical recommendation: **VoxLoom owns group memory in WorkspaceStore; borrow formatting only. M1R remains mandatory.** The host cannot currently inject the required scope-controlled storage, and the actual facade exposes shared layers. Runtime must expose the planned Experience and native-memory disable controls; VoxLoom then upgrades the released dependency and verifies all entry paths. This assessment does not modify Runtime, dependencies or lockfiles and does not claim M1R is implemented.

- [ ] Owner confirms the Q1–Q5 conclusions and ownership decision.
- [x] Resolve the Q4 conditional cancellation requirement. **Owner decision (2026-09-28): keep only the existing local invalidation fence.** Accepted runs are preserved; stale pending questions stay unreachable through VoxLoom and are not physically settled or cancelled inside Runtime. Neither `reject_question` (resumes work) nor `cancel_run` (cancels the whole logical turn) is called on rebind.
- [x] M1R R1–R4 implementation, dependency uptake and regression evidence: see [M1R evidence](../../verification/2026-09-28-memory-m1r-evidence.md). R3 is `voxloom doctor`'s `runtimeNativeMemory` count report; it never deletes user records.

M0-a is not marked release-complete, and M2 is not unblocked by this report.
