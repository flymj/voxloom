# General Agent + Personal Tools Composition Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在同一个原生 Runtime 任务中保留通用工具能力，并加入独立授权的个人工具；按场景实施只读和受限写入。

**Architecture:** 将个人账号能力作为普通 governed assembly 的可选、可信宿主注入能力，不把整个任务换成 personal-only profile。已有 `PersonalExecutionBackend`、broker、journal、等待/重放和取消机制继续承担执行；新代码只负责场景动作策略、原运行绑定及通用 assembly 组合。本计划是设计修订的第一个可独立测试的交付，不启用未验证的账号服务或宿主部署。

**Tech Stack:** TypeScript、Bun 1.3.14、原生 Runtime、真实 SQLite journal、现有 governed tool broker。

**Spec:** `docs/superpowers/specs/2026-10-05-general-agent-personal-tools-amendment.md`（用户于 2026-10-05 同意）；原设计 rev5 中未被修订的身份、凭据、审批、生命周期和私有结果约束继续适用。

## Global Constraints

- 通用 Agent 调用个人工具前后保留普通 file/process/skill/plugin 能力；安装代码目录不是业务工作范围。
- 默认通用模式；只读或受限写入是显式场景策略。既有授权资源和仓库写入范围不扩大。
- 通用 full-access、模型传入的用户/路径/确认标记和可复制 digest 均不能批准个人操作。
- 一个逻辑任务使用原 run、execution、journal、controller 和终态；不创建第二个业务任务引擎。
- 凭据、认证路径、账号服务的内部句柄不进入普通工作区、提示词、环境、日志或公共 DTO。
- 个人能力不可继承到子任务或其他运行；每次绑定、执行、恢复与披露验证原调用者上下文。
- 旧 FIX2 生产补丁不应用，不修改 `isolation.ts` 或机器安全规则来使本计划的库测试通过。
- 本阶段没有 live provider、登录、容器/OS 用户创建、宿主就绪开关或服务激活；保持现有未就绪状态。
- 只修改 canonical TypeScript，保留两库现有无关脏文件；一个源码写入者，每项独立评审后再推进。
- 模块测试不替代真实 source/签名 compiled entry、宿主边界、provider conformance 或双远端发布。

## Review Focus

- full-access 与普通 read/none/host-user/session-grant 快捷路径：个人操作仍检查原 native backend 和新鲜父端授权（Task 3）。
- 等待确认与随后工具继续工作：同一 controller、call、取消根和 journal，不能重发远端写（Task 4）。
- 策略或身份代次在 await 间改变：旧动作策略/绑定不可继续使用，普通工具权限不被顺带撤销（Task 2）。
- 同 Agent 并发与 copied/foreign handle：不能借别人的账号、catalog 或已经成功的 ACK（Task 4）。
- 知识问答的远端读与伪装写：按已登记动作语义判定，只读可调用个人读，未知/写操作拒绝（Tasks 1、3）。

---

## Scope, prerequisites and source ownership

V = active `console-final-wiring/voxloom` worktree；R = stopped `flyclaw-runtime` worktree 的 `agent-core`。继续使用当前隔离工作树和已选择的子任务实施/独立评审方式。只有协调者集成和提交。

保留已评审的控制库、native backend、C1/C2 continuation、预算、starter 和 transport。旧 Task5 I1/I2/I4 实际入口/compiled/边界验收仍开放；新的通用组合进入后续实际入口验收。原 FIX2 RED 用例保留为历史证据，不把它们当成这份新架构的通过条件。

新增两个小模块：`src/tool-execution/personal-action-policy.ts` 负责动作策略；`src/agent-run/general-personal-tools.ts` 负责可信宿主绑定及 assembly 所需的内部句柄。普通 `governed-assembly.ts` 仍创建唯一工具视图和 broker。原 `personal-governed-assembly.ts` 保留兼容已有受限流程，不复制其中的执行器或删除其校验。

新 API 是 in-process HOST ONLY，不能注册为 RPC、普通工具、插件入口或任务参数。以下原有接口原样使用：`PersonalExecutionPort.bindRun/authorize/execute`、`PersonalRuntimeBinding {admissionRef}`、`PersonalExecutionBackend.initialize/authorize`、`registerPersonalInspection` 和 `assembleGovernedCodingRun`。

## Task 1: Per-action scenario policy, separate from general tool permissions

**Files (R/agent-core):** Create `src/tool-execution/personal-action-policy.ts` and `src/tool-execution/personal-action-policy.test.ts`. Existing inspection/catalog modules are dependencies, not edit scope.

**Interfaces:**

```ts
export type GeneralAgentMode = "general" | "read_only" | "controlled_write";
export interface GeneralPersonalActionPolicyInput {
  mode: GeneralAgentMode;
  revision: string;
  allowedActionIds: readonly string[];
  writeActionIds: readonly string[];
}
export interface PersonalActionPolicy { readonly kind: "personal-action-policy.v1" }
export function preparePersonalActionPolicy(input: {
  policy: GeneralPersonalActionPolicyInput;
  inspection: PersonalInspectionRegistration;
}): PersonalActionPolicy;
export function personalActionPolicyAllows(policy: PersonalActionPolicy,
  action: PersonalAction): boolean;
```

The token is retained in a module-private WeakMap. It is an additional ceiling, never caller/approval authority. Resolve effect and action identity only from the actual registered inspection semantic catalog, not name patterns, tool arguments or model assertions. `general` permits its allowed catalog actions; `read_only` permits only catalog `read`; `controlled_write` permits catalog reads and only writes listed in both arrays. Reject unknown IDs, duplicate/conflicting entries, unregistered inspection, malformed data/accessors/proxies, and write IDs on read-only input. Policy snapshots are detached/frozen and include the pinned catalog revision/digests internally.

- [ ] Add typed fail-closed scaffolding for the two new functions, then write `general_preserves_supported_personal_actions`, `read_only_rejects_write_and_unknown_action`, `controlled_write_requires_explicit_write_action`, `policy_snapshot_cannot_be_widened`, `copied_and_foreign_policy_refuse`. Assert read succeeds; catalog write fails under read-only; argument `effect:"read"` does not reclassify a write.
- [ ] Run `bun test src/tool-execution/personal-action-policy.test.ts`; capture a meaningful policy assertion failure, not missing-import/setup error.
- [ ] Implement the two functions above with exact own-data validation and native inspection lookup; no ordinary profile or backend change.
- [ ] Run that test and `bun run typecheck`; require zero failures. Stop source, save exact before/after SHA and full-context diff for independent spec/quality review.
- [ ] After approval, coordinator records the slice for later task-only commit; no push or activation.

## Task 2: Attach one native personal capability to an existing general run

**Files (R/agent-core):** Create `src/agent-run/general-personal-tools.ts` and `src/agent-run/general-personal-tools.test.ts`. Modify only the HOST ONLY contract comment in `src/in-process/personal-execution.ts` to describe both general and dedicated consumers; existing methods remain unchanged.

**Interfaces:** Task 1 policy token; existing Runtime context/store, cancellation, native backend and inspection registration.

```ts
export interface GeneralPersonalTools { readonly kind: "general-personal-tools.v1" }
export interface GeneralPersonalToolsInput {
  context: RuntimeContext;
  runtimeRunId: string;
  executionRunId: string;
  binding: PersonalRuntimeBinding;
  inspection: PersonalInspectionRegistration;
  policy: PersonalActionPolicy;
  cancellation: AgentRunCancellation;
  deadlineAt: number;
}
export function prepareGeneralPersonalTools(input: GeneralPersonalToolsInput):
  Promise<GeneralPersonalTools>;
```

Retain the exact existing run/session/journal, distinct run IDs, inspection, policy, cancellation and parent `personalExecution` port. The token and its backend are private, never reconstructed from JSON. Validate the run belongs to `context.dataDir` and IDs match its native record. Construct exactly one existing `PersonalExecutionBackend`; call its sticky `initialize()` once and check original ownership/inputs again after ACK. A source-owned port facade applies Task 1 policy before each `authorize` and immediately before `execute`, then calls the original parent methods with unchanged tuples. The parent remains the final authority; policy allow is insufficient.

Same-context repeated preparation returns the retained promise/token; differing binding/policy/inspection/port/IDs/cancellation/deadline conflicts. A failed ACK remains failed. No new run, personal reservation, generation allocator, start latch or journal terminal is created. This token alone does not attest private audience or host isolation; parent transport activation remains unavailable until those proofs exist.

- [ ] Add a typed fail-closed `prepareGeneralPersonalTools` boundary, then write real SQLite fixtures for `held_ack_has_no_execute`, `duplicate_prepare_one_bind`, `failed_ack_not_retried`, `foreign_run_or_execution_rejected`, `port_or_policy_change_during_ack_rejected`, `cancelled_original_cannot_revive`.
- [ ] Run `bun test src/agent-run/general-personal-tools.test.ts`; preserve meaningful RED before implementation.
- [ ] Implement the function and an internal-only module export `resolveGeneralPersonalTools(handle, owner)` consumed only by ordinary assembly. Its owner argument is `{runtimeRunId, executionRunId, cancellation, dataDir, journal}` using existing native types; it validates the stored context and those exact identities, returning the retained backend/inspection/policy and `assertCurrent(): void`. The internal resolver is excluded from the package host wrapper. It checks the same context/run/cancellation/journal identities on every effect boundary; copies and stale/foreign tokens fail.
- [ ] Run new tests plus `bun test src/tool-execution/personal-backend.test.ts src/tool-execution/personal-governance.test.ts` and typecheck; require zero failures and unchanged old backend semantics.
- [ ] Stop, capture and independently review; coordinator records exact approved slice, no activation.

## Task 3: Compose the existing ordinary assembly and broker

**Files (R/agent-core):** Modify `src/agent-run/governed-assembly.ts`, `src/agent-run/general-personal-tools.ts`, `src/agent-run/tool-exposure.ts`, `src/tool-execution/governance.ts`; modify `src/tool-execution/personal-tools.ts` only if necessary to thread exact native policy identity through its existing preparer. Create `src/agent-run/general-personal-assembly.test.ts`. No `personal-start.ts`, native process, model variant, budget formula or port phase changes.

**Interfaces:** Add optional HOST ONLY `personal_tools?: GeneralPersonalTools` to `GovernedAssemblyOptions`. The normal return type and synchronous `assembleGovernedCodingRun` signature remain unchanged because Task 2 finishes asynchronous ACK before assembly. Missing option follows the byte-equivalent ordinary path. Preserve ordinary profile, repository scope, file/process/skill/plugin registrations, generic model gateway/options, limits and cancellation.

Merge the fixed personal execution descriptor and three native inspection controls before final catalog freeze, bind only the retained native backend, and put that backend/policy into the original `ToolBrokerScope` through its existing `personal_execution` and a new internal `personal_action_policy?: PersonalActionPolicy` field. An unknown/foreign policy refuses supplemental personal access. Reject collisions before model dispatch. Personal execution uses the existing canonical lifecycle, with no `extra_handler` effect path. Do not add execute to `allowed_control_operations`.

Ordinary tool exposure/ceiling checks remain unchanged. For the exact registered personal tool in a native general-personal scope, apply the pinned per-action policy plus fresh parent pre/post/replay authority. A read-only knowledge profile may expose the fixed wrapper and invoke catalog-classified personal reads through this scoped path; this does not enable arbitrary network tools or treat a write as read. Any generic read/network/none/full-access shortcut still requires native personal authority first. Supplemental exposure must be keyed to the live token/backend/descriptor, never a tool-name string or serializable profile flag. Existing personal-only profile semantics remain unchanged.

- [ ] Write `ordinary_capability_set_unchanged_with_personal_tools`, `file_process_and_personal_share_one_broker`, `full_access_without_parent_authority_cannot_execute`, `read_only_personal_read_allowed_write_denied`, `controlled_write_action_ceiling_preserved`, `descriptor_collision_refuses`, `no_option_ordinary_parity`.
- [ ] Capture behavioral RED: ordinary assembly lacks the fixed personal execution tool while ordinary tools are present. Use actual resolved native definitions and SQLite journal, not in-memory success stubs.
- [ ] Integrate the optional token at the existing view/bind/scope/exposure seams. Record any additionally required production path before editing it; do not widen global profile validators as an incidental fix.
- [ ] Run new assembly tests and unchanged `governed-assembly.test.ts`, `capability-profiles.test.ts`, `personal-profile-intent-boundary.test.ts`, `personal-governance.test.ts`, `broker-personal-async.test.ts`, plus `bun run typecheck` and `bun run verify:contracts` from R/agent-core (the sibling Aerie checkout is available). Require zero failures; absence of deployed containment remains explicit.
- [ ] Stop and independently review the exact cross-file composition; no next writer until findings close.

## Task 4: Mixed-tool task and same-Agent two-caller qualification

**Files (R/agent-core):** Create `src/agent-run/general-personal-integration.test.ts` and `src/in-process/general-personal-tools-host.ts`. Modify only `package.json` to add explicit HOST ONLY `./general-personal-tools` pointing to `./src/in-process/general-personal-tools-host.ts`. The wrapper exports only `preparePersonalActionPolicy`, `prepareGeneralPersonalTools` and their public types. It excludes the internal resolver and private backend/policy lookup helpers. V package refresh is separately coordinator-owned and occurs only after stopped Runtime review.

**Interfaces:** Tasks 1–3 and the actual ordinary native executor/harness/journal. Controlled fixture model/parent port provide no real credential/provider success claim.

- [ ] Write a native multi-turn test: ordinary file read/write or bounded command; personal read via native backend; ordinary file/command again; one run/controller/journal and one original personal call. Count real registered tool invocation and parent pre/post checks. Require ordinary capabilities persist after the personal call.
- [ ] Write actual two independent Runtime contexts using the same Agent definition, with distinct parent bindings and synthetic business identity markers. Inject copied/foreign handles and cross-run/call/policy/catalog substitutions; require refusal before execute and no cross-context model/event/artifact content.
- [ ] Write held account/approval wait, denial, cancel, duplicate delivery, and same-call resume cases; only the personal attempt acquires the personal wait; a step depending on its result may wait without losing context or permissions, while another independent ordinary task stays usable. No second business terminal/run or duplicated execute. Assert replay is read-only and generic operations do not borrow the other task's personal authorization.
- [ ] Keep current public result redaction intact. These fixtures qualify tool composition and ownership, not validated business-body disclosure to the next model. No blanket removal of `personalSafeResult`; the separate result-reader work below owns that feature.
- [ ] Run `bun test src/tool-execution/personal-action-policy.test.ts src/agent-run/general-personal-tools.test.ts src/agent-run/general-personal-assembly.test.ts src/agent-run/general-personal-integration.test.ts` once on final stopped bytes, `bun run typecheck` and `bun run verify:contracts` from R/agent-core; capture exact hashes and normal cleanup for any fixture processes. Do not launch the known failed compiled/native-entry gates under this library-test scope.
- [ ] Independent task review, then root whole-subproject review. Coordinator performs normal frozen dependency hydration and confirms all installed/source Runtime files/package match before Vox consumers use the new public link. No dependency version bump, absolute sibling import or installed-file patch.

## Remaining delivery and original seven acceptance stages

This first subproject directly covers amendment §§1–2 capability composition and policy; preserves §3 credential separation; keeps §4 activation gating and §5 audience/lifecycle checks; and updates the §6 assembly assumptions. It does not complete the seven release scenarios in §7. The following dependent projects are kept explicit rather than smuggled into this source scope:

1. **General execution boundary and actual entry (original stages 1–3):** choose and test the actual host deployment preserving ordinary tools while excluding broker files/memory/IPC/code replacement and other callers. Existing generic account sandbox is optional/default false and is not this proof. Inspect actual available deployment before selecting its concrete backend; no inferred readiness from metadata or CLI-only isolation. Then replace the obsolete personal-only launcher scope and qualify actual source/final-signed-relocated compiled entry with unchanged native clocks and real positive closure. No old FIX2 patch or unchanged failed-gate retry.
2. **Durable authorization/provider driver (stage 2):** continue the separately prepared Task3a auth-session-fence slice, then held ProcessHost integration and pinned provider environment/schema conformance. Human enters actual authorization; observed identity/result/refresh is mandatory.
3. **Private result/model continuation and parent IPC (stage 3):** use the existing Task4 result preflight: canonical terminal/receipt/body/schema linkage, fresh purpose-bound read, typed allowlist, private model/request/snapshot artifacts, and original C2 continuation. Unknown or unverified provider bodies stay unavailable; no public transcript declassification. This is required for useful result-fed general work, beyond the mixed-tool composition tests here.
4. **Trusted private dispatch and two people (stages 4–5):** route one source request into a caller-private general run with retained ordinary capabilities, bind the final parent driver, and perform real concurrent same-Agent identity checks. Group receives host-safe status/private links; ordinary unrelated conversations continue unchanged.
5. **Scenario selection, recurring work and release (stages 6–7):** expose explicit scenario mode using the existing Agent/task editor, preserve original approved 01–10 design and actual save/mobile flows; wire schedule-owner recurring reads without inheriting write approval; final complete tests/typechecks/compiled smoke/review, then both repositories' required dual-remotes with separate histories and explicit refspecs.

Each dependent project receives its own concrete files/interfaces/test brief after this composition is reviewed and its actual host/provider prerequisite is known. This decomposition follows the writing-plans scope rule for independent subsystems; it is not a claim they are optional or a plan to stop after Task 4. The original all-seven completion objective and final publication authorization remain in force.

## Self-review and execution handoff

Spec coverage mapped above; all four tasks define their consumed/produced interfaces and include behavioral failure, covering checks and independent review. New bindings are source-owned host APIs, not credential or deployment attestation. Generic profile and personal-only profile remain distinct, per-action authority is mandatory in either, and business-body disclosure is deliberately owned by the following project rather than implicitly exposed here.

This plan was approved by the user on 2026-10-05. Implementation has not started; the user requested a commit/push handoff and stopped this agent before Task 1. Preserve the already selected subagent implementation/independent-review method. Once reviewed, initialize a separate SDD workspace for this plan, reference the original plan ledger without modifying other plans' ownership records, and execute Task 1 onward without repeated continuation questions. Publishing, production host security changes and human-owned real authorization retain their explicit final prerequisites.
