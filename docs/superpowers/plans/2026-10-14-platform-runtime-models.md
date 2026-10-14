# Platform Runtime Models Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将三个在用旧 provider 纳入平台供给管理，保持现有模型身份，清理根 Runtime 的其余旧 provider。

**Architecture:** 平台供给是根 provider 的管理来源，Runtime 保存派生的可恢复配置。VoxLoom 负责引用检查、迁移和供给修订协调；Runtime 负责原子提交模型投影和凭据代际，沿用现有配置文件锁及外部写入刷新机制。账号侧供给下发和个人模型保持现有作用域。

**Tech Stack:** TypeScript、Bun 1.3.14、Zod、SQLite 租约、现有 Runtime 配置 RPC。

**Spec:** [已批准设计](../specs/2026-10-14-platform-runtime-models-design.md)

## Global Constraints

- Runtime 执行器继续保留。
- 账号私有配置、平台模型的现有分享范围和 Agent 模型选择保持不变。
- 新纳入的三个 provider 默认 `sharedModels=[]`。
- 迁移不重命名这些别名，不按字符串前缀猜 provider。
- 真实密钥只写入服务器私有文件，不进入 Git、日志、命令参数或报告。
- 不能因为升级二进制就自动删掉任何部署的旧目录。
- 不清理任何账号目录中的同名 provider，也不清理另一个独立部署的数据。
- 迁移不发聊天测试消息，也不重新投递历史任务。
- 两个仓库都需提交 GitLab 和 Origin；两个独立历史使用 cherry-pick，禁止合并或强推。
- 复用当前干净工作区；保持主工作区的无关修改不变。Runtime 路径以下记作 `../flyclaw-runtime`。

## Review Focus

1. modelId 别名、大小写差异和同名 provider：保留真实身份，绝不猜测或覆盖账号配置（任务 1、4）。
2. UI 保存成功但根进程未生效：两个进程可验证应用修订，界面不能误报成功（任务 2、3）。
3. 供给与 Runtime 提交之间进程崩溃：新旧凭据不能混用，恢复可重入（任务 2、3）。
4. 预览后出现新任务或并发编辑：旧预览不可执行，不删除新引用配置（任务 1、4）。
5. 错误报告、异常对象和备份中的密钥：输出必须白名单化，备份必须私有（任务 2、4、6）。

## File Structure

- 新增 `src/config/platform-model-plan.ts`：纯迁移计划、绑定保留和引用差异。
- 新增 `src/config/platform-model-sync.ts`：平台根修订锁、协调和恢复。
- 新增 `src/config/platform-model-migration.ts`：预览、显式启用和执行迁移。
- 修改 `src/config/provisions.ts`：供给生效状态和协调入口，不改变分享子集默认语义。
- 修改 `src/runtime/runtime-host.ts`：仅平台根启用投影协调；账号 worker 不启用。
- 修改 `src/admin/console-server.ts`、`src/cli.ts`：现有供给写入接协调器；管理模式阻止根目录独立模型 CRUD。
- 修改 `src/admin/console/client/features/provisions/index.ts`：展示尚未生效状态和具体引用错误。
- Runtime 新增 `agent-core/src/rpc-server/platform-model-projection.ts`：基于现有配置锁提交完整投影。
- Runtime 修改 `agent-core/src/rpc-server/handlers.ts`：注册非合约配置 RPC。
- 每个新增单元配套同名测试；继续使用现有供给、Console、CLI、配置写入测试。

**RuntimeConfigDispatch:** `(method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>`，由现有 RuntimeHost 提供。

## Task 1: Build a secret-free migration plan and reference inventory

**Files:** Create `src/config/platform-model-plan.ts`, `tests/platform-model-plan.test.ts`.

**Interfaces:**
- `ModelReference = { modelId: string; kind: "agent" | "queued_attempt" | "session"; id: string }`。
- `planPlatformModels(input: { snapshot: Record<string, unknown>; provisions: VoxLoomProvisions; references: ModelReference[] }): PlatformModelPlan`。
- `PlatformModelPlan` 仅包含源摘要、provider IDs、模型绑定元数据、删除清单和引用；不含 API Key、credential_ref 对应的值或认证地址。
- `assertPlatformModelPlanCurrent(plan: PlatformModelPlan, current: PlatformModelPlan): void`：摘要或引用变化时报 `platform_model_plan_stale`。

- [ ] 写失败测试：同一上游对应 `Qwen3.8-Max` 和 `qwen3.8-max` 时，两个 ID 都保留；不把大小写别名合并。
- [ ] 写失败测试：genius、bailian、opencode-go 在用时登记为供给，新增 `sharedModels=[]`；现有 idealab/bailian-pre 分享子集相等。
- [ ] 写失败测试：未知引用、缺 provider、ID 冲突或预览后新增引用时，计划阻止删除，不静默换模型。
- [ ] Run `bun test tests/platform-model-plan.test.ts`，确认 RED 来自上述断言。
- [ ] 实现纯计划函数，用 canonical digest 固定原始快照、供给修订和引用；模型元数据保留，不含凭据。
- [ ] Run 同一测试，要求全部 GREEN；运行 `bun run typecheck`。
- [ ] Commit `feat(models): plan platform root model migration without changing identities`。

## Task 2: Apply a Runtime projection atomically and preserve credentials safely

**Files:** Create `../flyclaw-runtime/agent-core/src/rpc-server/platform-model-projection.ts` and `.test.ts`; modify `handlers.ts`; reuse `model-config-file.ts` and现有凭据存储。

**Interfaces:**
- 非合约 RPC `runtime.config.apply_platform_projection`，参数 `{ expected_revision, revision, providers, catalog }`。
- provider 输入的密钥只存在私有调用内存，响应仅 `{ revision, provider_ids, model_ids }`。
- 对 catalog 保留既有模型绑定的 API format、capabilities、compatibility、reasoning_profile、purpose、token/context 参数及别名。
- RPC `runtime.config.platform_projection_status` 返回非秘密生效修订；无管理标记时返回 `unmanaged`。

- [ ] 写失败测试：`expect(applied.catalog["Qwen3.8-Max"]).toEqual(original.catalog["Qwen3.8-Max"])`，其他保留绑定也完全一致。
- [ ] 写失败测试：错误修订不写文件；凭据准备后、catalog 发布前注入崩溃，重跑同修订成功且不会引用半写凭据。
- [ ] 写失败测试：两个 Runtime 实例在配置原子替换后解析到同一新地址/修订；普通配置 RPC 在托管模式下不能重新写入私有 provider。
- [ ] 写失败测试：非法 provider/model 引用、prototype 键和 malformed metadata fail closed；响应、日志和异常不包含测试密钥。
- [ ] Run `bun test src/rpc-server/platform-model-projection.test.ts` in Runtime agent-core，观察 RED。
- [ ] 实现：使用现有 `withModelConfigWriteLock`；先写按投影修订命名的凭据引用，再原子发布完整非秘密配置及修订标记。恢复仅清理无引用代际。
- [ ] 现有 `RuntimeModelConfigStore.snapshot()` 已检查外部文件修订；验证其实际热刷新，不靠重启规避测试。
- [ ] Run 新测试及 `src/rpc-server/model-config-write.test.ts`，再 typecheck，要求 GREEN。
- [ ] Commit Runtime `feat(config): apply platform model projections with revision fencing`。

## Task 3: Make platform writes and both root processes use the coordinator

**Files:** Create `src/config/platform-model-sync.ts`, `tests/platform-model-sync.test.ts`; modify `src/config/provisions.ts`, `src/runtime/runtime-host.ts`, `src/admin/console-server.ts`, `src/cli.ts`.

**Interfaces:**
- `syncPlatformModels(input: { root: string; runtimeConfig: RuntimeConfigDispatch; references: ModelReference[] }): Promise<PlatformModelSyncStatus>`。
- `PlatformModelSyncStatus = { state: "unmanaged" | "applied" | "pending" | "failed"; desiredRevision: string; appliedRevision: string | null; code?: string }`。
- 持久化私有同步状态在 `runtime/platform-model-projection.json`；显式迁移前 state 为 unmanaged，不自动收敛任何旧目录。
- 控制台和消息进程使用同一跨进程锁；旧修订写入被拒绝。每次处理模型调用前检查启用的根投影修订，过期且无法同步时返回安全错误，不能调用已撤销 provider。

- [ ] 写失败测试：未启用时启动、供给保存不删除旧 provider；账号 worker 永远不启用根投影。
- [ ] 写失败测试：两个进程并发应用旧/新供给时最终只生效新修订，状态与 Runtime ACK 一致。
- [ ] 写失败测试：供给已保存而 RPC 失败时返回 pending/failed，重启补齐；移除 provider 后不能通过旧缓存回退调用。
- [ ] Run `bun test tests/platform-model-sync.test.ts`，观察 RED。
- [ ] 实现协调器，供给 UI 和 CLI 的新增/编辑/删除共用写后协调；启动和模型调用处共用修订检查。
- [ ] 根目录普通模型写入/导入/删除 API 在托管模式返回 `platform_models_managed_by_provisions`；账号个人模型入口不变。
- [ ] Run 新测试及 `tests/provisions.test.ts`、`tests/console-provider-sync.test.ts`、`tests/model-relay.test.ts`，再 typecheck，要求 GREEN。
- [ ] Commit `feat(models): reconcile platform provisions into the root runtime`。

## Task 4: Add explicit, idempotent migration and cleanup

**Files:** Create `src/config/platform-model-migration.ts`, `tests/platform-model-migration.test.ts`; modify `src/cli.ts`; add `docs/runbooks/platform-model-migration.md`。

**Interfaces:**
- `previewPlatformModelMigration(root: string): Promise<PlatformModelPlan>`，不写生产配置，不返回密钥。
- `applyPlatformModelMigration(root: string, expectedDigest: string): Promise<PlatformModelSyncStatus>`，读取最新引用并与预览比对。
- CLI：`voxloom --data-dir ROOT platform-models migrate --preview --json`；正式动作 `--apply --expected-digest DIGEST`。密钥不出现在参数中。
- 凭据迁移只在服务器平台根内读取旧私有凭据文件，在内存中传给 Runtime 写入面和平台供给存储；任何账号 worker 请求拒绝。

- [ ] 写失败测试：旧三个在用 provider 注册为供给且不分享，所有 Agent modelId 不变；现有供给和账号目录指纹不变。
- [ ] 写失败测试：根 AMD/claude/opencode-zen 可清理，但新增引用时旧计划报 stale；根 idealab 因已有供给保留。
- [ ] 写失败测试：重复 apply 没有重复绑定或分享变化；终止在启用标记前/后均可恢复到一致状态。
- [ ] 写失败测试：预览 JSON、stdout、stderr、异常均不含密钥/认证地址；仅删除凭据分析确认无引用的条目。
- [ ] Run `bun test tests/platform-model-migration.test.ts`，观察 RED。
- [ ] 实现迁移及命令，复用任务 1 计划与任务 3 协调器；禁止单独清空 runtime-models 或整个凭据文件。
- [ ] Run 同一测试及现有 CLI/provisions 回归，要求 GREEN。
- [ ] Commit `feat(cli): migrate legacy root providers into managed platform provisions`。

## Task 5: Show actual application state and reject unsafe deletion in the UI

**Files:** Modify `src/admin/console/client/features/provisions/index.ts`, `src/admin/console-server.ts`; test `tests/console-client/provisions.test.ts` and平台供给 API 测试；regenerate `src/admin/console/generated.ts`。

**Interfaces:** `/provisions` 增加 `modelSync: PlatformModelSyncStatus`；仅提供非秘密状态。供给删除或模型移除若存在引用，返回 `platform_model_in_use` 和引用类型/对象 ID。

- [ ] 写失败测试：保存后 pending 显示“配置尚未生效”；只有匹配 ACK 修订才显示已生效。
- [ ] 写失败测试：在用模型删除展示具体引用，原供给不变化；账号个人模型同名且可独立编辑。
- [ ] Run 对应 Console/API 测试，观察 RED。
- [ ] 实现状态展示和引用错误，不将内部文件/锁细节放进用户操作流程。
- [ ] Run `bun run console:build`，再跑 Console/API 测试及 typecheck，要求 GREEN。
- [ ] Commit `feat(console): report platform model application and reference conflicts`。

## Task 6: Verify, publish, migrate locally, then migrate the target deployment

**Files:** private validation receipts; repository source changes only来自任务 1–5。

- [ ] 独立审查完整 diff；专门核对密钥边界、revision fencing、账号隔离、别名保留和撤销后的行为。
- [ ] Runtime: `bun install --frozen-lockfile`、`bun test`、`bun run typecheck`，全部通过。
- [ ] VoxLoom: 使用第一步已验证的依赖布局；`bun install --frozen-lockfile` 后核对 Runtime 安装包与源码一致，固定启动路径测试使用已验证的逐文件符号链接布局。设置 `VOXLOOM_TEST_PYTHON` 与 `VOXLOOM_TEST_KNOWLOOM_SOURCE` 为第一步回执中的现有测试解释器和源码目录，运行 `bun run verify`，全部通过；含编译后 smoke。不启动生产 KnowLoom。
- [ ] 双仓库各自双远端提交，比较两个历史中改动文件内容一致；以实际通过验证的两个提交构建。
- [ ] 本地先做无密钥预览及全量备份，在服务停止后按摘要应用；比对 Agent 引用、账号私有配置、分享范围，并验证恢复。
- [ ] 目标部署重新盘点，不使用设计时的固定摘要；检查磁盘空间、在途任务和真实引用，保存私有预览。
- [ ] 停止三个目标服务，备份数据及二进制；应用迁移，验证 Runtime 投影、原有模型 ID、五个受管理 provider、删除清单和凭据无孤儿引用。
- [ ] 启动三个服务，验证进程二进制/数据库身份、Console 和 Workbench HTTP、执行器、事件投影及实际模型配置生效修订。
- [ ] 单独记录现有钉钉注册与意图超时问题；本次配置管理迁移不能冒充机器人回复问题已修复，不发送聊天验证消息。
- [ ] 任何非计划配置差异、未知引用、模型身份变化或关键门槛失败：恢复匹配的完整数据与旧二进制，并确认服务恢复。
- [ ] 保存无密钥验证回执，报告新增供给、保留绑定和删除项的实际数量；历史日志/任务不修改。

## Execution Choice

推荐 Native：六项任务依赖相同的修订协议与别名迁移规则，顺序实现可减少交接成本，完成后进行一次独立全量审查。
也可选择 Subagent-driven：逐项使用独立实现和审查上下文，审查更频繁，额外上下文与交接成本更高。
实施计划需用户审阅并选择执行方式后再实施。
