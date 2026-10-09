---
status: design
date: 2026-10-09
implementation-status: in-progress
---

# Web workbench 私有任务与对话内审批：设计

目标：登录用户在 Web workbench 中、对任务模式为 `private_task` 的会话发的消息，作为该用户的个人任务执行（可用 `agent_self`、`host_skills`、DWS 等个人工具）；任务需要审批时，审批卡片直接出现在对话里，点「批准」「拒绝」即可。其他 workbench 会话行为不变。

## 现状（钉钉私有任务链路，复用对象）

- Console 进程与 serve 进程之间唯一的通道是共享 SQLite 账本 `<root>/control/channel-tasks.sqlite`（`channel-ledger.ts`）。
- 接收：dispatcher 把 `private_task` 会话交给 `decidePrivateTaskIntake`（`src/dispatch/private-task-intake.ts`，目前只接受 dingtalk）。根进程直接写账本；账号 worker 通过 IPC `private_task_intake` 发给根进程，根进程按发送方 worker 确定账号、复核租户归属后写账本（`src/accounts/private-task-channel.ts`）。
- Console 进程的 `ChannelTaskCoordinator`（`channel-coordinator.ts`）轮询账本：解析身份、准入、跟进（回答 / `取消` / `新会话`）、`service.admitChannelTask` 建任务；`#observe` 把状态变化写成账本 outbox（问题、需要确认、结果、失败），受众规则见 `deliveryPlan`。
- serve 侧 `PrivateTaskDeliveryPump` 认领 outbox，账号 worker 经 IPC `private_task_delivery` 投递到自己的渠道适配器。
- 审批（DWS、自我配置）由 `PersonalToolsService` 在内存中持有，10 分钟过期，按 `expectedRevision` CAS 决定。

## 策略

workbench 消息成为个人任务，当且仅当：

1. 来自已登录用户的账号 worker（根令牌一律拒绝：「请登录账号后使用私有任务」）；
2. 会话 installation 的 `task_mode = private_task`（默认仍为 `conversation`）；
3. Agent 属于同一账号（`agentOwnerId === hostAccountId === userId`），用户已启用。

不套用 `channelTaskUsers` 白名单和 task-mode 审批：它们防的是钉钉绑定身份与跨账号 Agent；这里用户已登录、Agent 是自己的，等价于在 Console「我的任务」新建任务。执行器隔离仍在服务内生效。

开启方式：已有的 `POST /api/admin/v1/installations/:id/task-mode`（账号用户经自己的 Console worker 可达）；另在 workbench 会话头部提供开关。

## 身份编码

`clientId = connectionId`、`corpId = accountId`、`subjectKind = "account"`、`subjectId = accountId`；连接范围 `workbench:<conn>:<acct>`。账号永远取自发送方 worker，不取自消息内容；协调器在准入与审批决定前都复核。

## 投递回 workbench

- 结果、问题、失败：worker 侧投递映射到 `WorkbenchAdapter.sendFinalized`（hub `finalized`）；`privateTaskSendTarget` 增加 workbench 分支（`subjectKind "account"` 不做员工校验）。workbench 会话按「单聊」受众处理。
- 持久化：私有任务输出不进 workspace 会话记录、记忆、团队 peer 广播；新增租户本地 `workbench_private_messages`，由投递处理写入，合并进会话消息与快照，刷新后不丢。
- 问题与取消：同会话内的文本消息走 intake → 跟进（回答 / `取消` / `新会话`）。

## 执行中状态

私有任务不流式输出，回执「已接收，正在为你处理。」之后可能长时间没有新消息，用户会误以为已经结束。要求：

- 任务未结束期间，会话持续显示「执行中」：沿用 workbench 现有的忙碌样式（顶栏进度条、头像光环、对话末尾的「思考中」气泡），气泡文字为「任务执行中 · 已用 N 分 N 秒」，并显示最近一步的步骤标题（来自任务轨迹的宿主步骤标题，不用模型原文）。
- 状态区分：排队中、执行中、等待你回答、等待你批准（指向下方卡片）、需要连接账号；结果、失败或取消送达后立即清除。
- 数据来源：协调器 `#observe` 在状态或最近步骤变化时入队一条状态投递（`card_json = {kind:"status", requestId, state, since, step}`，按 requestId 只保留最新一条），worker 映射为 hub `status` 事件；已用时间由前端按 `since` 计算，不靠心跳。
- 刷新或重新打开会话时，快照带上当前未结束任务的状态，指示立即恢复。
- 同时核对普通（非私有）会话：运行中刷新或长时间无增量时，指示也必须保持到 `finalized`。

## 审批卡片

- 协调器 `#observe` 中，对 workbench 任务处于 `waiting_for_approval` 时，读取任务的待审批项（DWS：目标/效果摘要、revision、过期时间；自我配置：宿主渲染的改动项），每个审批入队一条 `approval_needed` 投递，去重键 `approval:<approvalId>`，带 `card_json = {requestId, approvalId, kind, revision, items|summary, expiresAt}`；每次 observe 都检查（等待中再出现第二个审批时状态不变）。文字兜底：「任务需要你确认一项操作，请在下方卡片中处理」。
- worker 发布 hub 事件 `{type:"approval", conversationId, card}` 并持久化。
- 决定：浏览器 `POST /api/workbench/v1/conversations/:cid/private-tasks/:requestId/approvals/:aid` `{decision, expectedRevision}`（仅登录用户；根令牌 404）→ worker 校验会话是本账号的 `private_task` 会话 → IPC `private_task_decision` → 根进程按 `findIntakeByRequest` 复核（provider workbench、用户 = 账号 = 发送方 worker、同一会话）→ 账本 `submitDecision` → 协调器 `#decisionPass` 复核后调用 `tasks.decideApproval(userId, …)`，以固定代码结算并入队提示（已批准 / 已拒绝 / 已过期或已变化）。HTTP 返回 202，卡片随提示更新。
- 卡片文字一律来自宿主数据并按文本渲染；不从消息文字生成按钮。

## 切片

| 切片 | 内容 |
|---|---|
| W1 | 账本 provider `workbench`、subject `account`、schema 8→9；intake workbench 分支；dispatcher 传入 worker 账号；IPC 校验与租户归属 |
| W2 | `PersonalRequestSource` 加 `workbench`；服务接受；协调器身份解析与 `decideWorkbenchAdmission`；端到端（任务、问答、取消、新会话、普通会话不变） |
| W3 | 投递与持久化、执行中状态、审批卡片、决定通道（账本 decision 表、IPC、协调器 `#decisionPass`、workbench 路由与 UI）、会话头部任务模式开关、文档 |

流式输出（`privateTaskStreams`）不在本次范围：workbench 以完整消息投递，后续单独做。

## 风险

- 身份：账号只取自发送方 worker；根令牌在 intake 与决定路由都被拒绝。
- 模型不能批准：决定只能经 cookie 鉴权的 workbench 路由进入；executor 拿不到 worker API 令牌；`decideApproval` 保留 CAS 与过期。
- 隐私：个人工具输出不进会话记录、记忆、peer 广播或共享聊天室。
- 审批在内存：Console 重启后丢失，卡片显示「已过期或已变化」。
- 账本 schema 9：旧二进制拒绝打开，升级前停止所有实例并备份。
