---
status: design
date: 2026-10-09
implementation-status: implemented (W1-W3, S1 streaming)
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

回执「已接收，正在为你处理。」之后可能长时间没有新消息（回答文字的流式预览见「实现记录」S1），用户会误以为已经结束。要求：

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

流式输出（`privateTaskStreams`）后来作为 S1 实现，见「实现记录」。

## 风险

- 身份：账号只取自发送方 worker；根令牌在 intake 与决定路由都被拒绝。
- 模型不能批准：决定只能经 cookie 鉴权的 workbench 路由进入；executor 拿不到 worker API 令牌；`decideApproval` 保留 CAS 与过期。
- 隐私：个人工具输出不进会话记录、记忆、peer 广播或共享聊天室。
- 审批在内存：Console 重启后丢失，卡片显示「已过期或已变化」。
- 账本 schema 9：旧二进制拒绝打开，升级前停止所有实例并备份。

## 实现记录

W3（投递、执行中状态、审批卡片、决定通道、头部开关）已实现，与上文设计的差异和落点如下。

- 持久化：registry schema 61 新增 `workbench_private_messages`（`src/channels/workbench/private-store.ts`），由 worker 侧
  `WorkbenchPrivateTasks`（`private-task.ts`）唯一写入；`WorkbenchAdapter#messages` 与 SSE 快照把它合并进会话消息（审批卡片以
  `messageType: "approval_card"` 带 `card`）。投递处理经 `createChannelDeliverySend(..., workbench)` 在 `subjectKind "account"`
  时走该 sink，不再经 `sendFinalized`；IPC 投递 wire 新增 `kind`、`dedupeKey`、`requestId`、`cardJson`。
- 账本 schema 10：`outbox.card_json`（随正文在 sent/failed 后清除）与 `decision` 表（`unique(request_id, approval_id)`，
  `submitDecision` / `claimDecisions` / `settleDecision`，固定结果代码 `approved|rejected|expired|refused`）。
  `replaceStatusDelivery` 保证每个 request 只保留最新状态（`status:<requestId>`）；正在发送的行不被改写，协调器下一轮再提供。
- 执行中状态：`since` 取 intake 的 `receivedAt`（整个任务的已用时间）；`step` 取任务轨迹中 `origin = host` 的最新步骤标题，
  不含 `channel.*` 记账步骤。普通会话：adapter 内存里记录「已接收、尚无输出」，快照带 `busy`，在 message / finalized / 流结束 / peer
  时清除（上限 6 小时）；原先刷新后页面只能靠下一条 `status` 事件恢复。
- 审批：同一 `#observe` 每轮检查；工作台不再入队 `approval:<n>` 的编号文本。决定后协调器入队 `decision:<approvalId>` 提示，
  卡片据此变为「已批准 / 已拒绝 / 已过期或已变化」；任务结束时仍未决定的卡片由 worker 标为已过期。批准自我配置但写入因 Agent 已变化
  或失败而未生效时，同样记为「已过期或已变化」。一个审批只能被决定一次（账本唯一键）；卡片版本过期后需在 Console「我的任务」处理。
- 头部开关：Console 的 task-mode 路由在另一个源（47821），工作台页面无法跨源调用，所以在 worker 的工作台叶子上提供
  `POST /api/workbench/v1/conversations/:cid/task-mode`，对该账号租户 registry 做同一个 `setInstallationTaskMode`（带 revision 校验）。
- 未做：审批持久化（仍在内存，Console 重启后卡片显示「已过期或已变化」）。流式输出见下一节。

### S1：流式回答

私有任务的回答文字现在逐步出现，与普通 workbench 会话一致。选择与取舍如下。

**钉钉流式链路（复用对象）**

1. 执行器子进程把模型输出投影成 run events（`body.start/delta/commit/reset`、`stage`、`status`），经 link 发给 Console 进程的 `PersonalToolsService`，由 `ParentEventSink` 写入 run-event log（共享文件存储）。
2. Console 进程的 `ChannelTaskCoordinator`：任务进入 watch 时 `#modeFor` 经 `ChannelStreamingPorts.modeInput`（`src/admin/channel-streaming-ports.ts`，E0 verdict + 卡片模板 + 能否产生 run events）选 `legacy` / `streaming`，并写账本 `stream_record`；streaming 时 `#publishLogGrowth` 在日志增长时发布递增的 stream version，问题和终态也只经 stream version（不入 outbox），终态用 `markStreamTerminal` 关闭。
3. serve 根进程的 `StreamDeliveryPump`（`src/dispatch/stream-pump.ts`，`app.ts` 里创建）从账本 `pendingStreamIds` 发现待发的流，认领最新 version，读 run-event log 构造卡片全文（状态行、阶段行、已结算段落、候选段落，2000 字截断并附「全文」Console 链接），经 `StreamSendPort` 发 `startStream` / `updateStream`（整段替换，终态 `final`）。发送失败重试，累计失败则隔离并降级为成品消息 `sendFinalized`（回退，幂等键 `<streamId>:finalized`）。
4. 跨进程：账号用户的连接在账号 worker 里，所以根进程的端口是 `createAccountStreamSendPort`（按 `stream_record.hostAccountId` 路由）→ `workbenchAdapter.privateTaskStreams(userId)` → `createRootStreamPort`（IPC `private_task_stream_start|update|finalized|capabilities`，白名单应答）→ worker 的 `createWorkerStreamHandler` → worker 自己的渠道 adapter。

**workbench 的做法：实时预览 + 持久投递分离**

- 协调器对 workbench 选 `streaming`（`chooseDeliveryMode` 的 `workbench` 输入：只要求安装能产生 run events，不要 E0 verdict / 模板）；无 sink、探测未决、`personalRunEventStreaming` 关闭、不能产生 run events 时回到普通投递，不写 `stream_record`。workbench 不再因探测未决而卡住投递。
- 与钉钉不同，workbench 的 streaming 模式**不**把问题和终态交给流：问题、审批卡、状态、结果、失败、取消照旧入 outbox 并由 worker 写入 `workbench_private_messages`。流只承载回答文字的实时预览，终态时（任务结束、结果/失败已入队之后）关闭。因此「最终回答恰好存一次」由现有 `delivery:<id>` 去重保证，不存在流与旧式 finalized 双份；流坏了或没启动，对话行为与不流式一致（这就是回退）。重启重建 watch 时，workbench 以投递键（`result` / `failure`）判定是否已结束，并补关未关的预览流。
- pump 对 workbench（`preview` 钩子）：内容只取当前这一轮模型文字——正在流的候选，或刚结算的一轮；之后出现 `stage` / `status` / `question` 或 `body.reset` 即为空（页面回到「任务执行中」气泡与步骤行）；不带状态行、不截断、不加「全文」链接；250ms 节流；文字未变不重复发送；任务在首次展示前结束则根本不开流；终态发空文字的 `final`；不发 `sendFinalized` 回退；不向渠道查询 capabilities。受众规则不变：workbench 私有会话是 direct、仅所有者（`recipientAddressable`、`approvalActive` 等事实照旧复核）。
- worker：`WorkbenchPrivateTasks.startPreview / updatePreview` 把预览发成 hub `start` / `delta`（整段替换，`final` 恒为 false）；预览**不落库**，只在 worker 内存，快照与 `/messages` 带 `stream: {streamId, content}`，刷新后页面显示已有文字，流继续。选择理由：落库部分文字会产生需要清理的半成品行，并要求与最终回答去重；内存预览丢失的代价只是 worker 重启时少一段实时文字。存储的 result / failure 投递结束并封存该流，迟到的更新与迟到的 start 被忽略；question 投递只清空文字，用户回答后的下一轮继续。流的信封在 worker 里按 workbench 连接分流，**不进入渠道 adapter**；对 workbench 的 `<streamId>:finalized` 只回确认、不再发消息。
- 取消：`取消` 使任务 cancelled，协调器入队「已取消」failure 投递并关闭流；该投递清除预览，之后上游即使继续产出文字也不再显示。失败同理，失败文字是存储的消息，预览文字不会被当作答案存下来。
- 隐私：预览文字只在所有者打开的会话里出现，不进 workspace 会话记录、记忆、peer 公告、共享聊天室；`workbench_private_messages` 里没有预览文字。无 schema 变更。

**未做 / 已知限制**：worker 重启后进行中的预览不恢复（最终回答仍送达）；预览与存储的最终回答之间在极短窗口内可能先清空再出现；页面不对预览文字做 Markdown 之外的特殊处理（与普通会话一致）。
