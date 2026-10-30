# Personal DingTalk Digital Twin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在个人帐号中提供由个人 Agent 承载、无需系统机器人的钉钉数字分身，支持群搜索选择、群上下文、被 @ 代答、按群发送方式和共享能力。

**Architecture:** 新增个人 digital-twin 模块，独立接入受管 DWS 事件；通过可信个人任务 admission 复用 Agent 执行和共享权限。群选择、消息、草稿和出站状态持久化在个人控制存储，并由个人 Console 管理。不要把数字分身伪装成系统机器人。

**Tech Stack:** TypeScript, Bun, bun:sqlite, Zod, existing personal Agent runtime/executor, managed DWS CLI, existing Console DOM components.

**Spec:** `docs/superpowers/specs/2026-10-30-personal-dingtalk-twin-design.md`

## Global Constraints

- 由用户指定的 Sol 统筹和评审，Terra 实施；实现前读 spec 和 AGENTS.md。用户已要求计划后执行，不重复请求计划批准。
- 一个个人帐号配置一个所属的 Agent 和一个明确的 DWS 授权身份，以及多个显式选择的群。
- 不要求添加系统机器人，不创建伪造的机器人 connection/回调。
- 群名由同一身份搜索，用户明确选择；候选 10 分钟过期，新群默认关闭；配置默认 `approval`，可改 `automatic`。
- 普通消息记录上下文，本人被 @ 才触发；每群最近 500 条，草稿 24 小时过期。
- owner、真实 requester、DWS transport identity 分开；同一帐号/组织/群边界贯穿查询、监听、执行和发送。
- 群成员无需注册帐号，通用共享工具不能退化为静态动作白名单；所有者本人也受群共享范围约束。
- 不静默改发私聊或切个人身份，不把群历史当授权；不让常驻监听占住短命令锁。
- 本次不自行启动真实监听、发送真实消息或升级用户 DWS；使用受控测试替身验证，实际限制如实报告。
- 文本文件用 apply_patch；保留无关修改；不启动 KnowLoom；双远端独立历史不能合并或推同 SHA。

## Review Focus

- 授权 generation/组织变化后，旧候选、草稿、监听和权限全部失效（Task 1/2/4）。
- group 与 at-me 事件重排、重复、重启不得漏触发或重复回复（Task 2/4/6）。
- 外部群成员不能借个人 Agent 获取未共享资源或所有者权限（Task 3/6）。
- 常驻事件与搜索/发信/工具共存，停止和撤权后不遗留监听或继续出站（Task 2/4/6）。
- HTTP 重试、双击批准、provider 超时与发送过程崩溃不造成重复外发（Task 4/6）。

## Execution ownership and baseline

Sol is lead; dispatch implementation tasks sequentially to `gpt-6.1-terra` with fresh bounded briefs. Sol owns rulings, task review, integration and final report; use an independent reviewer for the completed branch. Do not duplicate implementation concurrently. Record decisions and commit ranges in the skill ledger. Scope changes must preserve the spec; a file split or a verified CLI compatibility choice is an implementation ruling, not a reason to stop.

Managed worktree: `/Users/flymj/.codex/worktrees/personal-dingtalk-twin/voxloom`, created from `c44d9e12` on `codex/account-agent-context-workspaces`; initial primary-tree dirty files are unrelated and must stay there. Inspect branch/remotes before integration. Native worktree starts detached: create a named task branch there using normal git if allowed. Keep the two planning documents with the implementation.

The repo uses `file:../flyclaw-runtime/agent-core`; inspect the configured dependency and preserve this dependency contract in the isolated tree (use a local sibling link/setup when necessary; do not rewrite package.json/bun.lock merely for worktree placement). Capture baseline before changing code. The sibling source may have its own changes; do not modify it.

## File map / integration anchors

New module `src/accounts/personal-tools/digital-twin/`:
- `model.ts`: public/private shapes, Zod contracts and errors.
- `store.ts`: additive schema, scoped config/candidates/messages/trigger/draft/outbox and leases.
- `dws-port.ts`: verified CLI contract, projection and managed transport interface.
- `listener.ts`: supervised subscriptions and ingest; `service.ts`: account-scoped facade.
- `admission.ts`: trusted task authority and group context/permission projection.
- `delivery.ts`: draft approval and idempotent personal DWS send.
- `http.ts`: authenticated personal routes.

Existing anchors: `control-store.ts` owns schema lifecycle; `service.ts` owns `createTask`, `admitChannelTask`, executor tracking and revalidation; `agents.ts` owns personal Agent visibility; `run-authority.ts` separates principal/requester; `shared-plugin-layer.ts`, `shared-mcp-layer.ts`, `src/share-source.ts` own current share semantics; `src/plugins/command-host.ts`, `provider-runtime.ts`, `dws-auth.ts`, `native-cli-host.ts` own credentials and operation claims. `http.ts` owns authenticated routing; `src/admin/console/client/features/personal-account/index.ts` mounts personal settings; `src/app.ts` assembles process lifecycle.

Important existing limits: `admitChannelTask` currently restricts delegation to workbench; shared scope references rely on installation. `claimProvider(...,'operation')` cannot be held indefinitely for listeners. `collectPublicConversation` only contains task Q&A, not passive group traffic. Address these explicitly with narrow interfaces, not forged installation/robot fields or broad relaxations of existing checks.

### Task 1: Durable personal configuration and explicit group selection

**Files:** Create `digital-twin/model.ts`, `store.ts`, `service.ts`; modify `control-store.ts`; test `tests/personal-digital-twin-store.test.ts`.

**Interfaces:** Define `TwinIdentity { ownerAccountId:string; organizationId:string; subjectId:string; generation:number }`; `TwinConfig { ownerAccountId:string; agentId:string; identity:TwinIdentity; enabled:boolean; revision:number }`; `TwinGroup { id:string; identity:TwinIdentity; conversationId:string; name:string; enabled:boolean; replyMode:'approval'|'automatic'; shareScope: TwinShareScope; revision:number }`. `TwinShareScope` captures selected existing skill/plugin/MCP grants with the same confirmed-level semantics as current sharing, plus immutable fingerprint. `TwinStore` exposes `getConfig(owner)`, `saveConfig(owner,input,expectedRevision)`, `saveCandidates(identity,candidates,now)`, `selectGroups(identity,candidateIds,now)`, `listGroups(owner)`, `updateGroup(owner,id,patch,expectedRevision)`; returns typed views without credentials. Define candidate and update types in model.ts; versioned updates fail with 409-equivalent conflict.

- [ ] Add failing tests for owner scoping, owned/enabled Agent restriction, persistence/reopen, migration, revision conflict, no implicit enable, ambiguous candidates requiring selection, forged/cross-owner/stale/expired candidate rejection. Pin expiry at 10 minutes.
- [ ] Run `bun test tests/personal-digital-twin-store.test.ts`; verify failures reflect missing behavior.
- [ ] Implement additive migrations and indexes, including unique identity+group membership; use existing SQLite/validation patterns. Do not change existing bot installations.
- [ ] Run the task tests and affected control-store migration tests; commit only Task 1 files.

### Task 2: Managed DWS search, event transport and group context

**Files:** Create `digital-twin/dws-port.ts`, `listener.ts`; extend `store.ts`/`service.ts`; narrow changes to `src/plugins/command-host.ts`, `provider-runtime.ts`, `native-cli-host.ts` only as needed; tests `tests/personal-digital-twin-dws.test.ts`, `tests/personal-digital-twin-listener.test.ts` and bounded CLI fixtures under `tests/fixtures/digital-twin/`.

**Interfaces:** `TwinDwsPort.searchGroups(identity,query,signal):Promise<{candidates:TwinGroupCandidate[];complete:boolean}>`; `listen(identity,groupIds,signal):AsyncIterable<TwinTransportRecord>`; `send(identity,{conversationId,replyToMessageId,text,idempotencyKey},signal):Promise<TwinSendReceipt>`. Define discriminated ready/error/message/mention records, stable message IDs, sender identity, optional reliable reply reference, and sent/failed/unknown receipts. `TwinListener.reconcile():Promise<void>`, `stop():Promise<void>`; `TwinStore.ingest(record)` merges group/mention delivery and returns at most one durable trigger. Search writes bound candidates through Task 1.

- [ ] Before implementing adapters, inspect deployed managed binary resolution and exact public CLI schema/help; document accepted version/format and identity namespaces. Capture sanitized fixture contracts. Do not run subscription or send against a real account.
- [ ] Add failing tests for group search candidate metadata/partial results, fragmented NDJSON, ready versus subscribed, malformed line followed by valid line, group/at-me order both ways, self-message and unselected-group exclusion, retention at 500, generation change, two supervisors competing for a lease, SIGTERM cleanup and bounded retry policy.
- [ ] Run `bun test tests/personal-digital-twin-dws.test.ts tests/personal-digital-twin-listener.test.ts` and observe meaningful failures.
- [ ] Implement managed credential-scoped streaming without keeping the short-operation claim; preserve account revocation and exclusivity of lifecycle mutations. Test a live fake event process while search, send and generic DWS command complete through the real host adapter.
- [ ] Normalize verified @ evidence; when absent, use a verified at-me event joined by stable message ID. Do not infer from names/text. Unsupported CLI/provider capability becomes explicit unavailable/degraded state. Implement durable leases, ingestion and bounded context.
- [ ] Repeat focused tests, document fixtures and commit Task 2.

### Task 3: Personal Agent admission with genuine group sharing

**Files:** Create `digital-twin/admission.ts`; modify personal `service.ts`, `model.ts`, `agents.ts`, `workspace-scope.ts`, `agent-run.ts`, `shared-plugin-layer.ts`, `shared-mcp-layer.ts`, `src/accounts/run-authority.ts`, and `src/share-source.ts` only where needed; tests `tests/personal-digital-twin-admission.test.ts`, `tests/personal-digital-twin-sharing.test.ts`.

**Interfaces:** `TwinAdmissionPort.admit({group:TwinGroup,trigger:TwinTrigger,context:readonly TwinMessage[]}):Promise<{taskId:string}>`; `cancel(taskId,reason):Promise<void>`; `result(taskId):Promise<TwinTaskResult>`. Types come from model.ts and include owner/organization/group/requester/message/authority fingerprint; only the internal service builds trusted admission. Add a dedicated `admitDigitalTwinTask` service seam or equivalent private trusted source, never expose authority objects to HTTP. Extend source/authority schemas compatibly; preserve existing workbench and bot restrictions for their sources.

- [ ] Add failing tests proving real external sender is requester, owner is executor principal, foreign/unowned Agent fails, unselected group fails, idempotent replay creates one task, context cannot mint grants, and group A never sees group B/private DM memory.
- [ ] Add positive tests that selected generic native plugin operations, MCP and skills really reach current execution adapters; use at least one generic command outside the legacy action catalog. Test Bash without provider identity and group members without VoxLoom accounts. Add negatives for unshared plugins/knowledge, higher access levels, owner bypass and revocation between calls.
- [ ] Run focused admission/sharing tests and confirm failures.
- [ ] Implement the trusted source, immutable group scope, session separation and live permission checks by extracting minimal reusable share-scope logic. Do not grant all owner resources via ordinary createTask or introduce system-robot dependencies.
- [ ] Explicitly route twin sources through group workspace/context partitioning; `workspace-scope.ts` must not fall back to the personal Web workspace. Adjust personal-task instructions to describe actual group audience and owner-controlled sending. Preserve non-null constrained shared scope even when its plugin set is empty or withdrawn; disable implicit owner skill-library mounting (`ownerLibrary:null` equivalent) and only mount granted group skills. Cover owner KB, memory, machines, agent_call and self-config routes so `owner=principal` cannot reopen private resources.
- [ ] Run focused tests plus existing shared-plugin/MCP and personal-task tests covering modified gates; commit Task 3.

### Task 4: Owner approval, automatic replies and durable delivery

**Files:** Create `digital-twin/delivery.ts`; extend `model.ts`, `store.ts`, `service.ts`; tests `tests/personal-digital-twin-delivery.test.ts`.

**Interfaces:** `TwinDelivery.onTaskResult(taskId,result):Promise<TwinDraft>`; `decide(owner,draftId,{revision,digest,decision:'approve'|'reject'}):Promise<TwinDraft>`; `drain():Promise<void>`. Store transitions use CAS and persist pending/awaiting_approval/sending/sent/rejected/cancelled/expired/failed/unknown. `TwinDraft` holds group/identity/authority snapshot, text digest, taskId, triggerMessageId and timestamps; provider receipts must distinguish unknown from explicit failure.

- [ ] Add failing tests: approval mode sends nothing before owner decision; automatic mode uses same sender; wrong owner/digest/revision rejected; double approval and restart send once; cancelled group/changed generation/revoked share refuses send; owner reply to this trigger cancels only its draft; unassociated owner message does not cancel unrelated drafts; expiry at 24 hours; fake send timeout stays unknown without retry.
- [ ] Run `bun test tests/personal-digital-twin-delivery.test.ts` and verify failures.
- [ ] Implement persisted drafts, original-group delivery through Task 2, fresh permission validation, and idempotent transitions. Persist crash recovery and unknown delivery evidence. Separate result-send approval from existing tool-write permission checks.
- [ ] Run task tests and commit Task 4.

### Task 5: Personal Console, HTTP and full process wiring

**Files:** Create `digital-twin/http.ts`, `src/admin/console/client/features/personal-account/digital-twin.ts` (split candidate/draft views only if needed); modify personal `http.ts`, `http-contract.ts`, `features/personal-account/index.ts`, `src/app.ts` and existing service lifecycle; tests `tests/personal-digital-twin-http.test.ts`, `tests/console-client/digital-twin.test.ts`.

**Interfaces:** owner-scoped prefix `/api/auth/v1/personal-digital-twin`: GET/PATCH config; POST group-search with `{query}`; POST groups with `{candidateIds}`; GET groups; PATCH group with `{expectedRevision,...changes}`; GET drafts; POST draft decision with revision/digest/decision. Mount via existing authenticated route dispatcher, reject unknown fields and cross-owner access. Public payloads are validated model.ts contracts. UI consumes those routes, never raw credentials or arbitrary target IDs.

- [ ] Add failing HTTP/UI tests for own Agent selection, search→candidates→explicit multiselect, no auto-selection on one result, selection no subscription until enabled, independent group reply modes and sharing controls, draft approval/rejection, unavailable DWS/external-group state, session change disposing stale controls, CSRF and cross-owner denial.
- [ ] Run focused tests and confirm expected failures.
- [ ] Implement personal account panel and endpoints; reuse existing Agent creation and resource authorization navigation. Display actual listener and delivery states, partial search results and actionable permission errors. Keep provider IDs out of ordinary user copy unless necessary to distinguish candidates.
- [ ] Wire actual managed DWS port, listener, admission and delivery at existing personal service lifecycle. Stop/await consumers before database close; ensure single owner across serve/Console/executor processes. Do not leave only injectable test ports with production no-op implementations.
- [ ] Build Console through its normal generator, run tests and `bun run console:check`; commit Task 5 including normally generated assets.

### Task 6: Whole-flow regression, operator guidance and integration

**Files:** Create `tests/personal-digital-twin-e2e.test.ts`, `docs/operators/personal-digital-twin.md`; update relevant existing personal-account docs and `README.md` only for discoverability.

- [ ] Add an integration test using actual assembled service/store/HTTP and controlled DWS/executor processes: no robot connection exists; select group, enable, ordinary text retained without task, @ event creates one constrained personal task, approval sends as owner to original group, then automatic mode, restart, revoke, and cross-group isolation.
- [ ] Exercise two owners with same display names and overlapping group IDs; same-owner identity generation rotation; long-running listener with concurrent search/send; task completion while group is disabled; duplicate stream/at-me deliveries and crash after provider accepts send. Assertions cover all Review Focus entries.
- [ ] Run `bun install --frozen-lockfile`, `bun test`, `bun run typecheck`, `bun run verify`. Log exact results and identify unchanged baseline failures with evidence rather than modifying unrelated files. Review the final diff independently; fix material findings before declaring complete.
- [ ] Document actual CLI compatibility, startup/stop/recovery, group coverage limits, approval/automatic behavior, shared capabilities and bounded history. State whether real-tenant acceptance was performed; absent test group/authorization is not a reason to fake success or stop offline implementation.
- [ ] Stage only task files. For landing, inspect the two remote histories, resolve cherry-pick conflicts, validate both lines, and use explicit `HEAD:master` / `HEAD:main` refspecs as AGENTS.md requires. Never merge unrelated remote histories or claim submitted after pushing only one. If external publication requires approval under current rules, finish code/review/checks and present exact commits and both destinations first; do not infer publish authorization merely from this plan.
- [ ] Final report links spec/plan, lists shipped behavior and test evidence, gives commit/worktree/remote status and any remaining real-provider limitation. Keep the worktree attached while needed; do not remove unfinished work.

## Plan self-review

All requested scope is covered: account Agent ownership and sharing (1/3), DWS name search and explicit selection (1/2/5), group context and genuine @ (2), configurable approval/automatic personal replies (4/5), no system robot and actual lifecycle wiring (3/5/6). Each Review Focus failure has a named test task. Model types are centralized and all later tasks consume the same owner/identity/group/message source. Proposed defaults (one Agent, 10-minute candidates, 500 messages, 24-hour drafts) are explicit implementation choices, not previously promised provider behavior. Sol may revise an interface to fit verified existing code, recording the reason in the ledger while preserving these observable requirements.
