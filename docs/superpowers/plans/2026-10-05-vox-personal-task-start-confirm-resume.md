# Vox 个人任务接入：发起、确认、恢复 — Implementation Plan

> **For agentic workers:** Sonnet 5.5 implements one task at a time; Opus 5.5 supervises, reviews each slice before commit, and runs a whole-plan review at the end. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 让 Vox 真正调用 Runtime 的通用 Agent + 个人工具组合，打通“发起任务 → 个人操作等待账号/确认 → 用户确认或拒绝 → 恢复执行 → 一次执行并继续普通工作 → 结束”。替换 `PersonalToolsService` 中 `createTask` 停在 `unavailable`、`decideApproval`/`resumeTask` 返回 `UNAVAILABLE` 的部分。

**Decision (user, 2026-10-05):** 等待采用**父端挂起授权**。Vox 的父端口 `authorize` 在等待账号或确认时保持挂起，直到确认、拒绝、取消、撤销或截止时间；Runtime 运行保持 `running`，不进入 `waiting_personal_authority`。代价：等待中 Vox 重启会使该次运行失败，需要重新发起；挂起时长受确认有效期（`APPROVAL_TTL` 10 分钟）与运行截止时间限制。Runtime 持久停泊与续接（C2 等价物）列为后续项目，接口按可升级设计（端口语义不变，只是 `authorize` 将来可返回 `wait`）。

**Spec:** `docs/superpowers/specs/2026-10-05-general-agent-personal-tools-amendment.md`；`docs/superpowers/specs/2026-10-03-task-focused-console-personal-tools-design.md` 中未被修订的身份、幂等准入、pin、operation、approval、release fence、撤销约束继续适用。Runtime 侧组合见 `2026-10-05-general-agent-personal-tools-composition.md`（Tasks 1–4 已完成，Runtime `6cb4994c`）。

**Tech Stack:** TypeScript、Bun、Vox `PersonalControlStore`（SQLite）、嵌入式 Runtime（`startInProcessRuntime`）、`@aerie/agent-core/general-personal-tools`。

## Global Constraints

- 不实现真实账号授权、真实 provider 驱动或凭据。`authorize/check/revoke/authSession/callback/cancelAuth` 仍为 `UNAVAILABLE`。生产默认驱动返回安全失败 `personal_provider_unavailable`；测试使用受控假驱动和测试专用的账号绑定。
- 不改变宿主隔离、OS 权限或部署；不应用 FIX2；不启动专用个人 Runtime 进程（`fixed-runtime-launch` / `runtime-worker` 保持原状）。
- 通用 Agent 普通能力不被个人工具撤销；模型参数、`full_access`、群成员或可复制 digest 不能批准个人操作。批准只来自发起人的已认证 HTTP 决定。
- 一个逻辑任务一个 Runtime 运行、一个 journal、一个终态；同一 operation 至多一次 release 和一次 execute。
- 凭据、admissionRef、proofDigest、内部句柄不进入模型、提示词、公共 DTO、日志或错误文本。
- 新 Runtime API 只在进程内宿主可用，不注册为 RPC、工具参数或可序列化配置。
- 保留两库无关脏文件；每个 Task 只改列出的文件，需要越界时停下报告。
- Runtime 改动在 `flyclaw-runtime` 提交；Vox 改动在 `voxloom` 提交；推送仅在用户要求时进行（origin `HEAD:main`，GitLab 由用户同步）。

## Review Focus

- 挂起的 `authorize` 在取消、撤销、截止、运行结束时一定释放，不泄漏 waiter，不在释放后再调用驱动（Task V2）。
- 确认绑定 operation 的完整元组与 revision；重复确认、过期确认、换人确认、确认后再撤销均不导致执行或重复执行（Task V2/V4）。
- 运行与请求的关联只来自宿主可信记录（clientRequestId → requestId → assignment），模型或 RPC 参数无法把别人的请求挂到自己的运行（Task R1/V3）。
- 无个人工具的普通运行路径不变（Task R1）。
- 两个用户使用同一 Agent：operation、approval、waiter、结果互不串用（Task V4）。

---

## Ownership

R = `/workspace/fly-family/flyclaw-runtime/agent-core`；V = `/workspace/fly-family/voxloom`。顺序：R1 → V1 → V2 → V3 → V4。R1 提交后，协调者刷新 V 的 `file:` 依赖（`bun install`，必要时 `--force`）并确认安装副本与源码一致，再开始 V 任务。

## Task R1: Host per-run personal-tools hook (Runtime)

**Files (R):** `src/in-process/index.ts`（`InProcessRuntimeOptions` + 校验 + context 赋值）、`src/rpc-server/handlers.ts`（`RuntimeContext` 字段）、`src/rpc-server/run-submission.ts`（`advanceRuntimeDepsFor`）、`src/rpc-server/run-advance.ts`（`AdvanceRuntimeDeps`、`advanceRuntimeDepsForCurrentContext`、`executeAgentRunV3`、`executeClaimedCodingRun` finally）、`src/agent-run/general-personal-tools.ts`（release）、`src/in-process/general-personal-tools-host.ts` 及其测试；新建 `src/rpc-server/general-personal-hook.test.ts`。

**Interface:**

```ts
export interface GeneralPersonalToolsRunRef { readonly runId: string; readonly taskId: string; readonly sessionId: string; readonly clientRequestId: string }
export interface GeneralPersonalToolsRequest { binding: PersonalRuntimeBinding; inspection: PersonalInspectionRegistration; policy: PersonalActionPolicy; deadlineAt: number }
// InProcessRuntimeOptions / RuntimeContext, HOST ONLY:
generalPersonalTools?: (run: GeneralPersonalToolsRunRef, signal: AbortSignal) => Promise<GeneralPersonalToolsRequest | null>;
```

- `executeAgentRunV3`：在 `assembleGovernedCodingRun` 之前，若存在 hook，则用该运行的 `cancellation` 有界等待 hook（`cancellation.signal`）；返回 `null` → 普通路径（不传 `personal_tools`）；返回请求 → 用 Runtime 自己的 `cancellation` 调 `prepareGeneralPersonalTools({context, runtimeRunId: run.run_id, executionRunId: run.task_id, ...})`，结果传给 `personal_tools`。hook 抛错或 prepare 失败 → 运行以安全错误码 `personal_tools_unavailable` 失败，不回退成无个人工具继续（防止静默降级）。宿主不需要 `AgentRunCancellation`。
- 需要 `context.personalExecution` 已配置；hook 存在而端口缺失时，`startInProcessRuntime` 拒绝配置。
- 运行执行结束（`executeClaimedCodingRun` finally，cancellation 释放之后）调用内部 `releaseGeneralPersonalTools(context, runId)` 清除保留项；已签发的旧 token 之后 `resolve` 必须失败；同一 run 的后续重新执行（恢复/重试路径）可以用新 cancellation 重新 prepare。Task 2 的“已取消原运行不能复活”在同一次执行内保持成立。
- `./general-personal-tools` 增加导出：`registerPersonalInspection`、类型 `PersonalInspectionCatalog`、`PersonalInspectionRegistration`、`PersonalExecutionPort`、`PersonalRuntimeBinding`、`PersonalAuthorityDecision`、`PersonalAction`、`GeneralPersonalToolsRunRef`、`GeneralPersonalToolsRequest`。仍不导出 resolver、policy 状态/效果查询和 release。

- [x] Tests (real in-process Runtime + fake model gateway): `hook_absent_ordinary_parity`, `hook_null_ordinary_parity`, `hook_attaches_personal_tools_to_the_run`（模型可见 `personal_tools.execute`，调用到达父端口一次）, `hook_throw_fails_run_safely`, `hook_receives_trusted_run_identity_only`, `hook_cancelled_while_pending`, `release_after_run_retires_token_and_allows_reprepare`, `hook_requires_personal_execution_port`, wrapper 导出集合精确。
- [x] Capture RED, implement, run the new test + Task 1–4 suites + `governed-assembly.test.ts` + `run-advance` related tests, `bun run typecheck`, `bun run verify:contracts`. Zero failures; baseline-compare any broad failures.
- [x] Supervisor review → commit.

## Task V1: Vox inspection catalog and policy mapping

**Files (V):** create `src/accounts/personal-tools/runtime-catalog.ts` and `tests/personal-runtime-catalog.test.ts`. Read-only deps: `actions.ts`, `control-validation.ts` (`catalogAction`), `model.ts`.

- `personalInspectionCatalog(): PersonalInspectionCatalog` — for each of the 6 actions: `semantic = catalogAction(id)`；`executable = {actionId, adapterId: "voxloom.personal-actions", adapterRevision: "catalog-<PERSONAL_ACTION_CATALOG_REVISION>", requiredCapability, implementationDigest}`，`implementationDigest` = SHA-256 of the canonical JSON of that action's fixed adapter definition in `actions.ts`（argv template / target summary rules；不含凭据或用户数据）。`revision` = `String(PERSONAL_ACTION_CATALOG_REVISION)`。
- `registerVoxPersonalInspection({ readiness, preview })` — wraps `registerPersonalInspection`; `preview` uses `preparePersonalAction` summaries only (no execution, no credentials); `readiness` reports cached account state through an injected reader keyed by the **trusted** run identity (never model arguments).
- `generalPolicyInput(policy: PersonalTaskPolicy, mode: GeneralAgentMode = "general"): GeneralPersonalActionPolicyInput` — `allowedActionIds = policy.actionIds`；`writeActionIds` = catalog writes among them only when `mode === "controlled_write"`；`revision = "<policy.revision>"`。
- `defaultPersonalTaskPolicy(): PersonalTaskPolicy` — general default (amendment §1): all catalog actions at the current catalog revision. Writes still require `caller_exact` confirmation.
- [x] Tests: catalog passes Runtime `registerPersonalInspection` validation; digest stable and changes when an adapter definition changes; every action maps 1:1 to `catalogAction`; policy mapping for the three modes; preview never invokes a driver; readiness ignores model-supplied identity.
- [x] RED → implement → `bun test tests/personal-runtime-catalog.test.ts tests/personal-actions.test.ts` + `bun run typecheck` → review → commit.

## Task V2: Parent execution port with held authorization

**Files (V):** create `src/accounts/personal-tools/parent-port.ts`, `src/accounts/personal-tools/action-driver.ts`, `tests/personal-parent-port.test.ts`; modify `src/accounts/personal-tools/control-store.ts` only to add approval rejection (and its migration) plus anything strictly required to bind an in-process runtime assignment — record each addition in the report; add tests to `tests/personal-control-store.test.ts` / `tests/personal-control-operations.test.ts`.

- `PersonalActionDriver { execute(input: {userId, requestId, operation, action, signal}): AsyncIterable<ToolExecutionEvent> }`. `unavailablePersonalActionDriver` emits a single safe failed terminal `personal_provider_unavailable` without spawning anything.
- `createPersonalParentPort({ store, driver, clock? }): { port: PersonalExecutionPort; runs: PersonalRunRegistry; waiters: PersonalWaiters }`.
  - `runs.register({userId, requestId, assignment}) → {admissionRef}`: random opaque ref (≥128 bits); in-memory map ref → owner; removed on run end/cancel. `bindRun` ACKs only when ref, `runtimeRunId`, `executionRunId` match the registered assignment and the request is live (not revoked) in the store.
  - `authorize(binding, ctx, action, phase)`:
    1. Resolve owner by ref; mismatched run/execution IDs → `deny`.
    2. `registerOperation(userId, requestId, assignment, {callId: ctx.callId, actionId, arguments})` (idempotent per callId; conflicting args → deny).
    3. Account: pin null or binding not `connected` → hold as `waiting_for_account` until `waiters.wake(requestId)` (from resume/cancel), then re-evaluate from step 1.
    4. `admission` class → `allow` with `proofDigest` = SHA-256 over (operationId, revision, phase) — evidence only.
    5. `caller_exact` on `pre`: `createApproval`, hold as `waiting_for_approval` until approved → `allow`; rejected → `deny personal_approval_rejected`; expired → `deny personal_approval_expired`; revoked/cancelled → `deny personal_request_revoked`.
    6. `post` / `replay`: allow only for the same active operation tuple (re-read; never re-create approval; replay never releases).
    - Every hold resolves on `ctx.signal` abort or `ctx.deadlineAt`, removes its waiter, and returns/throws without touching the driver.
  - `execute(binding, ctx, action)`: re-verify owner and operation; `releaseOperation(..., expectedOperationRevision, approvalId|null)` exactly once (consumes `caller_exact` approval in the same transaction); then stream `driver.execute`. A second execute for the same operation → safe failure, no driver call.
  - `waiters`: per-request set; `wake(requestId)`, `rejectAll(requestId, code)`; status query `pending(requestId) → "waiting_for_account" | "waiting_for_approval" | null`.
- Store: `rejectApproval(userId, requestId, approvalId, expectedApprovalRevision)` CAS pending → rejected (durable; a rejected approval is never re-approved; a new call needs a new operation). Migration v4 → v5 preserving existing rows; old DBs open; tests for migration and CAS.
- [x] Tests with real SQLite store, fake driver and test-only account activation (`beginCandidate`/`activateCandidate`): read action allowed without approval and executes once; write holds then approve → one release, one driver execute; reject → deny, zero driver calls; expiry → deny; cancel (revoke) while held → deny, waiter removed; signal abort while held → released, no driver call; account not connected → held → activate + wake → proceeds; duplicate execute refused; wrong ref / foreign run IDs → deny/ACK refused; two users' refs cannot cross; no ref or digest in thrown error text.
- [x] RED → implement → focused tests + all `tests/personal-*.test.ts` + typecheck → review → commit.

## Task V3: Service and host wiring

**Files (V):** `src/accounts/personal-tools/service.ts`, `src/accounts/personal-tools/http-contract.ts`（only if a view field is needed）, `src/runtime/runtime-host.ts`（`RuntimeHostOptions` → `InProcessRuntimeOptions.personalExecution` + `generalPersonalTools`）, `src/admin/console-server.ts`（construct catalog/port/driver; default `personalTaskPolicy`; pass runtime access to the service）; tests `tests/personal-service.test.ts`, `tests/personal-http.test.ts`. Identify the existing helper that turns an `AgentDefinition` into a `GenericRunInput` for console/agent runs and reuse it; if none fits, STOP and report before writing a new run path.

- `createTask`: admit (unchanged), then reserve/bind the request's runtime slot per the store API, register the run in `runs`, and submit **one** general run for the selected Agent through `RuntimeHost.run` with a host-generated `clientRequestId` that maps to the request. Idempotent replay of the same admission does not submit a second run.
- `generalPersonalTools` hook (in `RuntimeHost`): map `run.clientRequestId` → registered request; bind the store runtime assignment with the run IDs; return `{binding, inspection, policy, deadlineAt}`; unknown run → `null` (ordinary runs unchanged).
- Status (`#view`): derive from Runtime run status + `waiters.pending` + approvals: `waiting_for_account`, `waiting_for_approval`, `running`, `completed`, `failed`, `cancelled`, `unknown`; `unavailable` only when personal tools are not configured. Never infer success from exit codes.
- `decideApproval(userId, taskId, approvalId, expectedRevision, decision)`: owner check; approve → `store.approve` then `waiters.wake`; reject → `store.rejectApproval` then wake. Stale revision → conflict error.
- `resumeTask(userId, taskId, expectedRevision)`: owner + revision + Agent revision recheck; if waiting for account and the account is now connected → `bindRequestAccount`/`revalidateRequestAccount`, then wake; otherwise conflict. No new run, no auto-approval.
- `cancelTask`: `revokeRequest` → `waiters.rejectAll` → Runtime `cancel_run` for the bound run; true/unknown outcomes preserved.
- `console-server`: when personal service is enabled, build catalog (V1), port + `unavailablePersonalActionDriver` (V2), pass both into the lazily started `RuntimeHost`; `personalTaskPolicy` defaults to `defaultPersonalTaskPolicy()`.
- [x] Tests: create → status flows with fake model gateway driving a personal call; approve/reject/resume/cancel through HTTP routes; stale revisions; other user's task 404/forbidden; public views contain no ref/digest/credential; ordinary runs through `RuntimeHost.run` unchanged when no request matches.
- [x] RED → implement → `bun test` (full) + typecheck; compare any failures with the pre-change baseline → review → commit.

## Task V4: End-to-end qualification

**Files (V):** create `tests/personal-task-flow.test.ts` only.

Real `RuntimeHost` (in-process Runtime), real control store, fake model gateway scripting tool calls, fake driver, test-only account activation. Scenarios:

1. Mixed work: ordinary file read → personal read (`dws.doc.search`) → ordinary file write → completed; one run, one personal execute.
2. Write confirmation: `dws.todo.self.create` → `waiting_for_approval` → approve → exactly one driver execute → result returns to the same tool call → run continues → completed.
3. Reject → tool denied, run continues/ends normally, zero driver calls.
4. Cancel while waiting → `cancelled`, zero driver calls, waiter cleared.
5. Account not connected → `waiting_for_account` → activate account → `resumeTask` → proceeds.
6. Duplicate approve (stale revision) and approve-after-cancel → conflict, no extra execute.
7. Two users, same Agent, concurrent: separate operations/approvals/results; user B cannot read or decide user A's task.
8. Production default driver: approved write ends with `personal_provider_unavailable`, safe text only.

- [x] Write, run, prove sensitivity by local sabotage (restore and confirm with `git diff --stat`), full `bun test` + typecheck + `bun run verify` if the shipped binary is affected → review → commit.

## Not in this plan

真实账号登录与 provider 驱动；宿主隔离边界；私有结果作为下一轮模型输入的续接（当前沿用公开结果脱敏）；Runtime 持久停泊与跨重启续接；群聊续接与周期读取；按 Agent 选择场景模式的编辑器；双人真实验收；发布。这些保持 OPEN。

## Follow-up fixes (external review, 2026-10-05)

Review found the flow unusable in a real Console: (1) `personalTaskPolicy` was never defaulted in console-server, so `createTask` is `UNAVAILABLE` without an injected policy — V3 tests bypassed the real wiring; (2) a Runtime `waiting_user` return was mapped to `failed`, retiring the binding so the task could not continue. The Console page also still shows the old “unavailable” copy with no actions.

### Task F1: Real-wiring default policy and waiting-for-reply continuation (backend)

- console-server defaults `personalTaskPolicy` to `defaultPersonalTaskPolicy()`; a test starts the real console wiring without injecting `resolveAgent`/policy and creates a task.
- A run returning in `waiting_user` is **not** final: binding, waiters and slot stay; status `waiting_for_input` (HTTP contract addition). New owner route `POST /<id>/reply {expectedRevision, message}` submits the answer through `RuntimeHost.run` in the same session scope with a `:reply:` correlation, as `runCodingTask` does; the hook keeps serving the same binding for the resumed run with a refreshed deadline. Other non-terminal Runtime waits are mapped explicitly (no silent `failed`).
- Approval views include `rejected` (contract + `listApprovals`).

### Task F2: Console task actions

- Personal task page: status copy for every status; approve / reject on pending approvals (with expected revision), resume when waiting for an account, reply box when waiting for input, cancel; rejected approvals shown; old “执行功能暂不可用” copy only when status is `unavailable`. Client tests for each action and state.
