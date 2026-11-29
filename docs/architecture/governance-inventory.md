# 架构治理清单

基线 `e641d832`。生产入口、认证路径和存储所有者见 [当前系统地图](current-system.md)。以下工作项由读代码定位，按验收测试划定改动范围。已确认的运行限制见 [全仓技术债](../tech-debt.md)。

## 已生效的方案与历史依据

| 决策 | 生产实现与保留理由 | 依据 |
| --- | --- | --- |
| Bun 单可执行文件内嵌 Flyclaw Runtime；执行边界由宿主组装 | `main.ts` 区分进程角色，`AppHost.start` 注入 Runtime、渠道、Registry；构建期功能开关决定裁剪。可选 Coding Pipeline 仍可选择外置 Aerie；个人专用执行器有自己安装、凭证与链接生命周期。 | [AGENTS](../../AGENTS.md)、[当前 feature matrix](../../README.md#optional-features-build-time-switches)、[Aerie 桥接契约](../contracts/README.md)、[专用执行器部署](../../deploy/agent-executor/README.md)。2026-09-05 的 [移除外置 executor 方案](../superpowers/specs/2026-09-05-remove-external-aerie-executor-design.md) 是历史输入，当前实现以实际 feature 和路由为准。 |
| Console 和 Workbench 分别提供管理流程与会话流程 | Console 用自身路由和 DOM 组件管理配置、账号及运维；Workbench 用 React 管理对话、房间与草稿。两端分别生成 JS/CSS，由主机提供。交互层保留独立的认证入口、状态与测试。 | [Console 操作手册](../operators/console.md)、[Workbench UI 设计](../design/2026-10-30-workbench-chat-ui.md)、[Console build](../../scripts/build-console.ts)、[Workbench build](../../scripts/build-workbench-client.ts)。 |
| 账户范围和进程边界是两个控制面 | 网关先选账户再转发，工作区/文件范围由账户布局和执行器校验。账户/Chat Worker 可启用平台相关 OS 沙箱；系统也支持关闭沙箱时运行。 | [账户工作区设计](../superpowers/specs/2026-10-21-account-workspace-path-boundary-design.md)、[当前部署要求](../../README.md#build-install-and-release)、[账户网关测试](../../tests/account-gateway.test.ts)。 |
| 任务事件、用户事件、遥测及日志分别按消费者投影 | Coding 事件可重建投影；个人 Run Event 为进度回放及流式投递提供来源；诊断 trace、运营遥测和原始捕获各有读取、保留和脱敏规则。 | [Run Events rollout](../superpowers/handoffs/2026-10-06/run-events-rollout.md)、[Coding 投影测试](../../tests/coding-event-projection.test.ts)、[RunEventLog](../../src/accounts/personal-tools/run-events/log-store.ts)、[RunLogStore](../../src/runtime/run-log-store.ts)。 |
| 本地群、远程群、DingTalk Twin 分别使用现有身份和生命周期 | 群事件和主机迁移经 Group Link；Twin 在 DWS 约束下保留群上下文并按触发准入；QCA 已有 delegate 路由与 task-scoped 会话。 | [群迁移验证](../../tests/groups-home-migration.test.ts)、[Twin 操作手册](../operators/personal-digital-twin.md)、[QCA/Twin 现有地图](index.html)、[DWS 恢复手册](../runbooks/digital-twin-live-listener-recovery.md)。 |
| 异步 watch 作为延迟唤醒能力 | `e641d832` 增加 Watch Store / Host 以及 MCP Tasks 状态和进度，watch 把检测结果送回产品准入，计时与终态约束留在自身 store。 | [Watch 设计](../design/2026-11-29-generic-async-watches.md)、[Watch Host](../../src/accounts/personal-tools/watch-host.ts)、[MCP Tasks Watch 测试](../../tests/mcp-tasks-watch.test.ts)。 |
| 两条发布历史、Runtime release pin 与生产持久化连续性 | `b2aaaadd` 固定 Runtime release 版本；部署脚本核对 Runtime/Aerie 与运行实例、Registry identity，支持迁移时的备份及回滚。待发布代码须按双远端规则提交。 | [AGENTS](../../AGENTS.md)、[部署脚本](../../scripts/deploy-remote.sh)、[Registry 连续性](../../src/deploy/registry-continuity.ts)、[生产 schedule 连续性测试](../../tests/production-schedule-continuity.test.ts)。 |

## 可分工的技术队列

| 工作项 | 观察与真实调用 | 保留边界 / 验收 |
| --- | --- | --- |
| HTTP origin 规则已收敛 | Console 与 Workbench 共享 [originAllowed](../../src/web/request-origin.ts)。Console 在 [主 handler](../../src/admin/console-server.ts#L3143) 的已认证账户、管理与个人操作分支使用；[Workbench adapter](../../src/channels/workbench/adapter.ts#L802) 在账户与房间处理分支使用。 | [策略测试](../../tests/request-origin.test.ts) 覆盖缺失/无效 Origin、精确匹配、loopback 与非 loopback Host fallback。调用分支、身份复查、HTTP 错误码、响应头仍由各 handler 决定。账户 key 管理的 [AccountHttp](../../src/accounts/http.ts) 有独立的 cookie-only 及 Origin 校验规则。 |
| 有界 HTTP 读取已决 | [媒体 helper](../../src/media/read-capped-bytes.ts) 供 [DingTalk](../../src/channels/dingtalk/media.ts) 和 [Feishu](../../src/channels/feishu/openapi.ts) 共用。A2A 的 [artifact](../../src/accounts/personal-tools/a2a-client.ts#L575)、[Agent Card](../../src/accounts/personal-tools/a2a-client.ts#L762) 和 [账户网关](../../src/accounts/gateway.ts) 各自拥有错误映射和流的清理时机。 | 保留各自实现。读取前条件、空响应、取消失败和锁释放不同。具体差异见下方。 |
| 管理实例装配已决 | [CLI](../../src/cli.ts#L3386) 的命令共享本次调用的 Registry 与 WorkspaceManager。模型配置和公告草稿按需启动并关闭各自 Runtime。[Console](../../src/admin/console-server.ts#L900) 的 operator/worker 实例绑定服务生命周期和各自能力。 | 保留按作用域装配。Console 的知识写入和 A2A 发布分别打开租户 Registry，注入不同端口并由请求拥有关闭权。共用的初始化只有四项基础依赖，把两端合到工厂需要新增选项来复述原分支。 |
| 交付退避已收敛 | `retryDelay` 分别出现在 [Dispatcher](../../src/dispatch/dispatcher.ts#L351)、[Coding delivery command](../../src/coding/delivery-command-service.ts#L277) 和 [Coding notification service](../../src/coding/notification-service.ts#L1607)。分别跟随 inbox/outbound lease、Coding 投影和通知调度状态。三处使用相同算法，已提取到 [deliveryRetryDelayMs](../../src/channels/delivery-retry.ts)。 | 退避仍以 1 秒起步，最多 60 秒。最大次数、未知发送结果、终态和持久化归原调用方。[Dispatcher](../../tests/dispatcher.test.ts)、[Coding delivery command](../../tests/coding-delivery-command-service.test.ts) 与 [Coding 投影](../../tests/coding-event-projection.test.ts) 共 92 项通过。 |
| 数据访问边界 | Workbench 在 [adapter](../../src/channels/workbench/adapter.ts#L742) 用 [Registry.chatDatabase](../../src/storage/registry.ts#L3575) 创建 ChatStore，透出整个 database 连接。这是兼容平台/worker 增量表的工程选择；新的任意 SQL 调用会扩大持久化耦合。 | 把新增 Chat 写查询保留在 ChatStore，变动数据库连接 API 前确认事务、迁移顺序与关闭权。验证 [Chat root](../../tests/chat-root-integration.test.ts) 和 [群组 E2E](../../tests/groups-people-e2e.test.ts)。 |
| Console 监听说明已同步 | [README](../../README.md#local-administration-console) 说明默认 loopback 绑定，以及配置非 loopback listener 与账户登录时的 public origin。[CLI](../../src/cli.ts#L3333) 转发两个选项，[Console](../../src/admin/console-server.ts#L752) 定义实际默认值。 | 此批仅补充已存在的配置。部署单元继续按 [systemd](../../deploy/systemd/) 或 [launchd](../../deploy/launchd/) 的运行范围配置。 |
| 原有安全与恢复差距 | [Tech debt register](../tech-debt.md) 记录 remote read/collect 与 attestation 未接线、未确认终态后的 grant、动态凭据脱敏窗口、只读 coding 的 write capability、Runtime 侧验证和发布漂移。 | 优先复用各条目的责任边界、真实调用和验收。修改 Runtime 的项目需在 Runtime 仓库落地与校验后再更新 VoxLoom pin。 |

格式重复可以由低层纯函数消除。协议字段、请求主体、持久化终态或执行权限跨过兼容边界时，先在各自入口补生产路径的回归测试，记录迁移和回滚。

### 有界读取的行为边界

| 调用方 | 首次读取与计数 | 取消、终态与后续异步动作 |
| --- | --- | --- |
| [DingTalk / Feishu 媒体](../../src/media/read-capped-bytes.ts) | 有限的声明长度超限则在取 reader 前失败。无 reader 时用 `arrayBuffer`。流内跳过空 chunk，按实际字节计数。 | 空 body 抛 `InboundMediaError(empty)`。流超限等待 cancel 后抛 `too_large`；cancel 或 read 拒绝由渠道映射为传输错误。 |
| [A2A artifact / Card](../../src/accounts/personal-tools/a2a-client.ts) | Artifact 在调用 helper 前用声明长度返回已知超限大小，并等待尽力取消。Card 由 helper 进行声明长度预检。无 reader 返回空字节数组，按实际字节拒绝流超限。 | helper 等待 cancel 并吞掉 cancel 拒绝，再返回 `null`。Artifact 将流超限映射为大小未知；Card 将其映射为 `card_invalid`。普通读取错误沿各自外层路径处理。 |
| [账户回传与上传](../../src/accounts/gateway.ts) | 代理响应按实际字节封顶，空 body 合法；SSE 直接流式转发。multipart 在打开 worker 前检查类型、声明长度和 body 存在，随后按实际字节计数。 | 两段都等待 cancel 并用 finally 释放锁；cancel 拒绝随网关异常处理。响应超限映射为 502，上传超限映射为 413；读完成后复核账户。两段共享的只是计数与拼接，把预检和结果封装进通用读取器会增加策略选项或额外的异步转交。 |

## 独立待办

| 事项 | 现有语义与关闭条件 |
| --- | --- |
| Coding 最终回复已有成功回执，Registry 仍显示投递中 | **下一项可独立验证的假设。** [发送入口](../../src/coding/delivery-command-service.ts)先提交 Workspace 的 `CodingDeliverySucceeded`，再完成 Registry 调度。[已有测试](../../tests/coding-protocol-recovery.test.ts)覆盖渠道已接收但调用方丢失回执。用临时数据库和假渠道在成功事件已落盘后中断，关库重开，推进租约到期，核对启动恢复和显式重试。验收取渠道发送次数仍为一、成功回执保留、Registry 收敛为 completed，同时活跃租约仍受保护。 |
| 旧准入缺少仓库范围证据 | 新准入已原子化。有明确 V3 多仓决策且缺失冻结权限的旧任务已停止自动调度。V1/V2 旧决策也可能由当时的安装策略隐式获得仓库范围，单凭兼容行无法还原当时授权。若需要恢复这些历史任务，须先取得原始绑定、权限及审计证据，再验证恢复不会扩大访问范围。见[验证记录](progress.md)。 |
| 升级前缺少因果信息的历史投递 | 在 v90 之前恢复已作用于 Registry、checkpoint 未提交，且 Workspace 没有对应的发送开始事件时，历史记录有可能无法区分首次恢复与较晚的再次死信。对修复工具或 Registry 单独恢复出的旧数据，需先取得可验证的事件记录，再决定是否重投。新写入的恢复序号用于保护此后的重放。 |
| `create_agent` 旧版嵌套字段的兼容决策 | [配置解析](../../src/control/agent-configuration.ts) 收敛已知字段；生命周期审批保留旧嵌套对象的透传语义，直接写入口按字段选择。需明确未知属性保留、丢弃或拒绝的 API 兼容策略，以及已落盘审批和创建请求摘要的处理，再以旧客户端 payload、审批重放和冲突检查验证。 |
| Runtime 部署 pin 与源码依赖 | [imagegen host](../../src/accounts/personal-tools/imagegen-service.ts) 直接导入 Runtime 的 `imagegen`。以仓库部署 pin 的 Runtime 运行类型检查时，缺少该导出及 `resolveModelCapabilities`。保留独立 Runtime release 流程。先解析两个发布线的实际 pin 和依赖来源，再对确认支持这些导出的目标版本分别执行 typecheck、编译、compiled smoke 和部署 pin 校验，记录两线对应的 Runtime 提交。 |

## 产品或部署决策

| 需决策 | 当前证据与约束 |
| --- | --- |
| 是否支持 QCA 独立承接多轮前台会话，以及远端线程的拥有者 | [IntakeRouter](../../src/dispatch/intake-router.ts)、[QCA executor](../../src/qca/qca-task-executor.ts) 和 [当前地图专题](index.html) 显示现有远端选择在任务路径内。需要先约定会话归属、线程续接、鉴权和失败语义，并用 live QCA 验证。 |
| 是否把 Console 管理操作引入 Workbench | [Console](../../src/admin/console/client/app.ts) 和 [Workbench](../../src/channels/workbench/client/main.tsx) 现有用例和身份表面不同。需产品明确共用页面/交互范围、用户权限及两端迁移时点。 |
| 何时、在哪些主机把 OS 沙箱改为强制，以及兼容策略 | [账户布局](../../src/accounts/tenant-layout.ts) 与 [README](../../README.md#build-install-and-release) 描述现有可选状态、Linux bwrap 和 macOS sandbox-exec；需部署方选择支持矩阵、启用顺序、失败反馈及回退。 |
| 哪类个人状态与渠道事件向群成员、维护者或导出客户端可见 | [Workbench group-sharing](../../src/channels/workbench/group-sharing.ts)、[run-event visibility](../../src/accounts/personal-tools/run-events/visibility.ts) 与 [Twin 授权](../../src/accounts/personal-tools/digital-twin/resource-authority.ts) 当前分别检查各自授予资源与作用域；跨表面的可见性需要明确同意、撤销与保留规则。 |
