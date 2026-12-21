# 当前系统地图

以 `e641d832` 的生产调用路径为基线。入口、状态归属和测试用于确定改动范围。部署说明描述仓库中可复现的拓扑和发布约束。局部专题证据见 [Archaeon 现有 Twin/QCA 地图](index.html)，方案取舍与治理队列见 [治理清单](governance-inventory.md)。

## 运行拓扑

```mermaid
flowchart TD
  Operator["操作员 / 账户浏览器 / 外部客户端"] --> Console["Console 网关"]
  Channels["DingTalk / Workbench / 可选消息渠道"] --> Host["AppHost"]
  Console --> Account["账户 Worker"]
  Console --> Personal["PersonalToolsService"]
  Host --> Dispatch["Dispatcher / IntakeRouter"]
  Dispatch --> Runtime["嵌入式 RuntimeHost"]
  Dispatch --> Coding["可选 Coding Pipeline"]
  Coding --> Runtime
  Coding --> Remote["外部 Aerie / QCA"]
  Personal --> Link["专用执行器链接"]
  Account --> Link
  Host --> Control["平台及账户状态"]
  Console --> Control
  Personal --> Control
```

- [main.ts](../../src/main.ts) 先分派私有进程入口，再动态加载 [cli.ts](../../src/cli.ts)。`AppHost.start` 在 [app.ts](../../src/app.ts) 组装运行时、渠道、投递和调度。控制台由 [startAdminConsole](../../src/admin/console-server.ts) 组装，按模式挂载个人服务和 API。私有转发/消费角色在导入 CLI 前解析，构建版和源码版的 Runtime 导入路径不同。
- [RuntimeHost](../../src/runtime/runtime-host.ts) 通过 `@aerie/agent-core` 嵌入 Flyclaw Runtime，绑定 Agent 工作目录、会话、模型、技能和能力。可选 Coding Pipeline 由 [CodingTaskExecutorRouter](../../src/coding/executor-router.ts) 按本地 Runtime、Aerie 或 QCA 路由。个人执行还可经 [ExecutorLinkServer](../../src/executor/link-server.ts) 接入 [专用执行器](../../src/executor/executor-main.ts)，凭证、能力和运行句柄在链接上处理。
- [账户网关](../../src/accounts/gateway.ts) 根据当前认证用户选择 [账户 worker](../../src/accounts/worker-manager.ts)，通过专用 bearer 转发并在异步边界复核身份；[账户布局](../../src/accounts/tenant-layout.ts) 管理用户数据目录、环境与可选 OS 沙箱。[README](../../README.md#build-install-and-release) 描述 Linux/本机沙箱约束。KnowLoom 由外部独立部署，VoxLoom 只经 [知识桥接](../../src/knowledge/run-knowledge-scope.ts) 绑定运行授权。

## 入口、业务与契约

| 领域 | 生产路径与本次改动应守住的边界 | 现有验证 |
| --- | --- | --- |
| Console UI / 管理 | [浏览器入口](../../src/admin/console/client/app.ts) → [路由](../../src/admin/console/client/core/routes.ts) → [Console HTTP](../../src/admin/console-server.ts) → [AdminService](../../src/admin/admin-service.ts)。Console 自有导航、表单和 API 响应状态。 | [客户端路由](../../tests/console-client/route-migration.test.ts)、[AdminService](../../tests/admin-service.test.ts) |
| Workbench UI / 房间 | [React 入口](../../src/channels/workbench/client/main.tsx) → [Workbench adapter](../../src/channels/workbench/adapter.ts) → [rooms](../../src/channels/workbench/rooms.ts)、[共享](../../src/channels/workbench/group-sharing.ts)、[Chat HTTP](../../src/chat/http.ts)。客户端 outbox 和流式展示是局部状态；服务器负责 admission、房间权限与历史。 | [Workbench](../../tests/workbench.test.ts)、[房间轮次](../../tests/workbench-room-turns.test.ts)、[共享 E2E](../../tests/workbench-group-sharing-e2e.test.ts) |
| 渠道对话 | [ChannelAdapter 契约](../../src/channels/contracts.ts) → [ChannelSupervisor](../../src/channels/supervisor.ts) / [ChannelRouter](../../src/channels/router.ts) → [Dispatcher](../../src/dispatch/dispatcher.ts) → [IntakeRouter](../../src/dispatch/intake-router.ts)。会话与任务决策从传输适配器下沉到 dispatcher；投递也由 dispatcher 进出 inbox/outbound。 | [DingTalk](../../tests/dingtalk.test.ts)、[投递适配](../../tests/delivery-adapters.test.ts)、[模型流失败](../../tests/model-stream-failure-e2e.test.ts) |
| Chat / 群组 | [ChatCoordinator](../../src/chat/coordinator.ts) 先持久化再调用 worker；[GroupService](../../src/groups/service.ts) 管理群组身份、事件与控制，跨主机同步经 [Group Link](../../src/groups/link-server.ts)。 | [Chat root](../../tests/chat-root-integration.test.ts)、[群组权限](../../tests/groups-authority.test.ts)、[主机迁移](../../tests/groups-home-migration.test.ts) |
| Coding | [CodingTaskService](../../src/coding/task-service.ts) → [TaskScheduler](../../src/coding/task-scheduler.ts) → [TaskRunner](../../src/coding/task-runner.ts) / [ExecutorRouter](../../src/coding/executor-router.ts) → [结果归约](../../src/coding/task-result-reducer.ts)。管理事件和投递投影是不同写入阶段。 | [Coding 事件与投影](../../tests/coding-event-projection.test.ts)、[工作区写入](../../tests/scheduler-workspace-write.test.ts) |
| 个人任务 / Twin / 调度 | [PersonalToolsService](../../src/accounts/personal-tools/service.ts) → 控制库、执行链接和投递。日程由 [Schedule Store](../../src/accounts/personal-tools/schedule-store.ts) 管理；[Loop Scheduler](../../src/loops/scheduler.ts) 管理持续任务；[Watch Host](../../src/accounts/personal-tools/watch-host.ts) 观察异步任务或事件并发起唤醒。Twin 群触发走 [Twin Store](../../src/accounts/personal-tools/digital-twin/store.ts)。 | [日程恢复](../../tests/personal-schedule-recovery.test.ts)、[持续任务](../../src/loops/scheduler.test.ts)、[MCP Tasks Watch](../../tests/mcp-tasks-watch.test.ts)、[Twin 多实例迁移](../../tests/personal-digital-twin-multi-migration.test.ts) |
| Agent API / SDK | [Agent API HTTP](../../src/agents/api/http.ts) 绑定账户鉴权和个人服务；[TS 契约](../../src/contracts/agent-api-contract.ts)、[JSON 契约](../contracts/voxloom-agent-api.v1.json) 与 [SDK](../../sdk/) 是外部边界。Aerie 桥的落地格式与桥接版本见 [契约索引](../contracts/README.md)。 | [Agent API](../../tests/agent-api.test.ts)、[契约](../../tests/agent-api-contract.test.ts)、[管理权限](../../tests/agent-api-management.test.ts) |
| MCP / A2A / 控制工具 | Console 绑定 [a2a-server](../../src/accounts/personal-tools/a2a-server.ts) 与 [MCP 实现](../../src/mcp/)；[control catalog](../../src/control/catalog.ts) 定义操作目录，[执行入口](../../src/control/execute.ts) 结合主体和操作风险。[插件](../../src/plugins/) 的主机身份和自定义运行工具有单独契约。 | [MCP bridge](../../tests/mcp-bridge-security.test.ts)、[Agent API A2A](../../tests/agent-api-a2a.test.ts)、[插件鉴权](../../tests/plugin-auth-host.test.ts) |
| 知识 / 内存 / 媒体 | [知识 entitlement](../../src/knowledge/knowledge-entitlement-authority.ts) 给访问快照，[run-knowledge-scope](../../src/knowledge/run-knowledge-scope.ts) 为运行绑定范围；[memory](../../src/memory/) 存储与召回，[media](../../src/media/) 限制入站读写，群附件有 [群 Blob](../../src/groups/blobs.ts)。 | [知识授权](../../tests/knowledge-entitlement-authority.test.ts)、[个人历史授权](../../tests/personal-digital-twin-history-authority.test.ts)、[Agent API 图片](../../tests/agent-api-run-images.test.ts) |
| Ops / 机器 | [OpsAdmin](../../src/ops/ops-admin.ts) 管任务和操作授权；[OpsTaskWorker](../../src/ops/task-worker.ts) 管提交、跟踪与终结；[runtime authority](../../src/ops/runtime-authority.ts) 在运行侧解析有效权限。 | [Ops worker](../../tests/ops-task-worker.test.ts)、[Ops 管理](../../tests/ops-admin.test.ts)、[运行日志 API](../../tests/ops-run-log-api.test.ts) |

## 状态所有权

| 状态 | 写入权威与耐久边界 | 消费者与迁移约束 |
| --- | --- | --- |
| Agent 定义、修订、安装、渠道、inbox/outbound、运行会话映射 | [Registry](../../src/storage/registry.ts) 管各 root 的 `registry.sqlite`、schema 迁移、去重、revision compare-and-swap 与租约。平台和账户 root 基于 [路径规则](../../src/config/paths.ts) 区分。 | 控制面经 AdminService/账户网关改定义，渠道经 Dispatcher 领取和更新投递；当前 session 映射与 Runtime 的实际执行状态是不同事实。 |
| 账户、会话、访问令牌、身份绑定、群/Agent 权限 | [AccountStore](../../src/accounts/store.ts) 由 Registry 提供；[AccountHttp](../../src/accounts/http.ts) 解析 cookie 并查有效会话。跨租户只读读取不在构造函数里触发迁移。 | Console、Workbench、账户网关读取账户事实；[授权版本测试](../../tests/account-authorization-version.test.ts) 与 [令牌迁移测试](../../tests/account-token-scope-migration.test.ts) 约束撤权与兼容性。 |
| 个人请求、审批、日程、Loop、Watch、Twin | [PersonalControlStore](../../src/accounts/personal-tools/control-store.ts) 管平台 `control/personal-tools.sqlite`，并在同库创建对应的状态 store。[PersonalToolsService](../../src/accounts/personal-tools/service.ts) 管准入和执行。 | 服务、时间驱动 host、UI 投影和 API 以记录的用户/任务身份、轮次及状态约束访问。 |
| 对话消息和房间事件 | [ChatStore](../../src/chat/store.ts) 由 Workbench 组装时创建，使用 Registry 的 Chat 数据库连接；独立群同步由 [GroupStore](../../src/groups/store.ts) 维护事件和 blob 引用。 | Chat worker 读取已持久化的请求；对等群事件验证签名和身份规则；Workbench 前端 reducer 只提供展示状态。 |
| Agent 工作区、Coding 事件及投影、动态知识 | [WorkspaceStore](../../src/workspaces/workspace-store.ts) 管 `workspace.sqlite`，验证工作区身份和 schema。Coding 事件经 [SQLite Event Store](../../src/events/sqlite-event-store.ts) 持久化，[Coding 投影](../../src/coding/coding-projection.ts) 生成读模型。 | Registry 中的调度索引由协调/对账路径维护；修复走 [投影核验](../../scripts/coding-projection-verify.ts) 或 [修复](../../scripts/coding-projection-repair.ts)；直接改投影会破坏重放。 |
| Runtime 执行、会话、审批挂起 | [RuntimeHost](../../src/runtime/runtime-host.ts) 使用 `runtime` 数据目录和 Runtime API，个人执行器另经 [session store](../../src/executor/session-store.ts)、[park file](../../src/executor/park-file.ts) 维护链接会话与挂起副本。 | dispatcher 与个人服务保存产品 ID → Runtime 句柄映射。活动链接、会话状态与任务板/交付状态各有自己的结束条件。 |
| 配置、凭证、文件 | [settings](../../src/config/settings.ts) 解读配置，[provisions](../../src/config/provisions.ts) 管供给约束，[CredentialStore](../../src/secrets/credential-store.ts) 管 `credentials.json`。[账户布局](../../src/accounts/tenant-layout.ts) 生成账户环境与设置；插件、MCP 凭证另有受限目录。 | [配置隔离](../../tests/settings-isolation.test.ts)、[MCP secret 文件](../../tests/mcp-secret-files.test.ts)、[平台模型迁移](../../tests/platform-model-migration.test.ts)；路径、文件模式及环境继承属于执行边界。 |
| 事件、诊断与遥测 | [RunEventLog](../../src/accounts/personal-tools/run-events/log-store.ts) 是个人事件流回放源；[PersonalTraceStore](../../src/trace/trace-store.ts) 管个人/安装 trace；[TelemetryStore](../../src/telemetry/store.ts) 管事实和保留窗口；[RunLogStore](../../src/runtime/run-log-store.ts) 管运行捕获与脱敏。 | SSE 分页/卡片、Trace CLI、遥测查询、Ops 日志读者用途独立。[Trace](../../tests/trace-store.test.ts)、[Telemetry](../../tests/telemetry-normalize.test.ts)、[Run Log](../../tests/ops-run-log-capture.test.ts)。 |

## 生产认证与授权

| 表面 | 已挂载的授权链路 | 持久化或作用域 |
| --- | --- | --- |
| 操作员管理、私有账户 worker | [Console HTTP](../../src/admin/console-server.ts) 校验 operator/worker bearer。前台账户请求由 [Gateway](../../src/accounts/gateway.ts) 经会话验证后向匹配账户 worker 转发，租户路由和敏感写入前后复核。 | worker 令牌和账户进程由 [WorkerManager](../../src/accounts/worker-manager.ts) 管理。权限复用需要保留 operator、worker、账户主体的不同来源。 |
| 账户浏览器、Workbench | [AccountHttp](../../src/accounts/http.ts) 查会话和启用用户；[Workbench adapter](../../src/channels/workbench/adapter.ts) 还处理本地启动 token、房间请求以及跨源约束；群分享走自己的同意和撤销流程。 | [AccountStore](../../src/accounts/store.ts) 保存授权版本、会话、群权限；[共享同意测试](../../tests/workbench-share-consents.test.ts) 覆盖群分享。 |
| Agent API / inbound MCP / A2A | [Console composition](../../src/admin/console-server.ts) 用 `mcpBearerPrincipal` 给 Agent API 与 inbound MCP 解析个人 `mcp` scoped key，操作层检查 usage/management；A2A 独立核验 audience、`a2a` scope 与 Agent 引用。 | [AccountStore](../../src/accounts/store.ts) 持久化 key 摘要、范围与元数据；[API 管理](../../tests/agent-api-management.test.ts)、[A2A](../../tests/agent-api-a2a.test.ts) 覆盖权限。 |
| 渠道身份 / Guest / Runtime grant | [Dispatcher](../../src/dispatch/dispatcher.ts) 绑定连接、群、sender；[sender context](../../src/accounts/channel-sender-context.ts) 映射账户事实；[channel guest](../../src/accounts/personal-tools/channel-guest.ts) 与 [run authority](../../src/accounts/run-authority.ts) 形成运行主体，再由 [GrantResolver](../../src/grants/resolver.ts) 取有效能力。 | 连接身份及授予范围持久化在 Registry/账户记录和 [GrantStore](../../src/grants/store.ts)；[运行授权](../../tests/run-authority.test.ts)、[群 MCP 风险](../../tests/e2e-group-mcp-high-risk.test.ts) 覆盖收窄。 |

## 失败、重试和可观测性

- [Dispatcher](../../src/dispatch/dispatcher.ts) 用 inbox/outbound 租约、attempt 和退避，并区分明确拒绝与发送结果不确定。投递降级的补发可由 [Coding 通知调度](../../src/coding/notification-service.ts) 接手。如果需求涉及重试，先确认去重键、租约版本、可见副作用和未知结果归属。
- [Coding 投递恢复](../../src/coding/delivery-recovery.ts)、[个人 stream pump](../../src/dispatch/stream-pump.ts)、[Ops worker](../../src/ops/task-worker.ts) 与 [Watch Host](../../src/accounts/personal-tools/watch-host.ts) 分别拥有自己的补偿动作。用户能看见的状态一律循各自的终态和脱敏投影。
- [结构化 logger](../../src/observability/logger.ts)、[进程日志](../../src/observability/process-log.ts)、运行 trace、运行事件、遥测事实和原始运行捕获各有消费者。原始运行捕获的动态凭证边界见 [已有债务](../tech-debt.md#one-append-boundary-window-for-credentials-rotated-mid-run)。

日志的容量预算、回收条件和 launchd 升级步骤见[日志存储与磁盘保护](log-storage.md)。

## 依赖、构建与部署

- `src` 放产品主机、业务、端口与 UI，`sdk` 放外部客户端，`contracts` / `docs/contracts` 放协议工件，`plugins` / `skills` 放可分发扩展。执行层不回写 UI 状态。新增跨进程交互先检查 [executor link 协议](../../src/executor/link-protocol.ts) 或 [群 peer 端口](../../src/groups/ports.ts)。
- [package.json](../../package.json) 依赖 sibling `../flyclaw-runtime/agent-core`。[scripts/build.ts](../../scripts/build.ts) 把 Runtime 和产品打包成 Bun 可执行文件；[Console](../../scripts/build-console.ts)、[Workbench](../../scripts/build-workbench-client.ts) 与 [IME](../../scripts/build-workbench-ime.ts) 有独立资产生成/一致性检查。开关见 [README feature matrix](../../README.md#optional-features-build-time-switches)。
- [远端部署脚本](../../scripts/deploy-remote.sh) 校验 Runtime/Aerie pin、备份 Registry（含用户与 Chat 范围）、验证 schema/实例连续性及服务进程打开的数据库标识。在独立 [systemd 单元](../../deploy/systemd/) 或 [launchd](../../deploy/launchd/) 运行。专用执行器有 [单独安装与边界](../../deploy/agent-executor/README.md)。部署变更须考虑 Linux、macOS、源码和编译模式。
- [AGENTS.md](../../AGENTS.md) 的默认门槛为 frozen install、Bun tests、全套 typecheck。涉及 shipped binary 跑 [verify](../../scripts/verify.ts)，包含 compile 与 [compiled smoke](../../scripts/smoke-compiled.ts)。临时目录使用 [preload](../../tests/support/preload.ts) 和 [temp helper](../../tests/support/temp.ts)。两个提交线以 cherry-pick 发布，分别验证 `alibaba/master` 与 `origin/main`。
