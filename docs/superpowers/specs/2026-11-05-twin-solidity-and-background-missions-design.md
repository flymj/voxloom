# 数字分身加固 · 群聊后台任务

日期：2026-11-05 · 状态：已批准实施（用户："identify the issue and implement with sonnet and steer by yourself"） · 基线：本地 main `3ceb4ea5`

## 0. 用户诉求与结论

1. "reply with keywords @ seems not that smooth"：审查数字分身的触发、遥测、观察者三条链路，把实现做实。
2. 群聊里的 Agent 能"安排后台任务"，但前台仍然被占着；希望后台任务**静默执行，完成后回报到群**。结论：可行，且宿主已有 90% 的部件（个人定时任务的 `once` 规则、会话执行来源、会话投递卡片）。缺的是一个显式、宿主计时、宿主绑定目的地的"后台任务"原语，以及让 Agent 知道该用它。

## 1. 代码事实与诊断

| # | 事实 | 位置 | 后果 |
|---|---|---|---|
| T1 | 触发名只允许 `[A-Za-z0-9_-]{1,32}`，匹配要求 `@alias` 为完整 ASCII 词 | `digital-twin/aliases.ts`、`instance-http.ts:9`、`http.ts:10`、客户端 `twin-instance-contract.ts` | 中文群里 `@小K` / `@小助手` 配不出来，只能靠平台真实 @；真实 @ 又要求该群恰好有一个 `defaultReceiver`。这是"@ 不顺"的首要原因 |
| T2 | `TwinHost.tick()` 每秒对每条 pending / awaiting_approval 草稿调用 `prepareGroup` → `resources.refreshIssue` → `mcp.tools(...,{fresh:true})` 网络请求 | `composition.ts` tick 中的两处 `deliveryPending` 循环 | 群共享了 MCP 时，一条等待审批的草稿 = 每秒一次远端 MCP 列表请求，持续到 24h 过期；拖慢 tick、拖慢后续触发接纳。spec 明确要求"期间轮询只核对本地可见版本" |
| T3 | 遥测 `triggers` = `twin_instance_trigger_history` 行数；该表只记录 overflow / expired / agent_changed / resource_* 等**拒绝**事实；`markAdmitted`/`complete` 不写 history | `receipts.ts telemetry()`、`markAdmitted`、`complete` | 正常处理过的消息显示 `triggered=false`，"触发次数"实际是"拒绝次数"；没有任务结果、没有回复投递状态 |
| T4 | 观察者（observe 角色）只收集上下文，从不创建任务；twin 来源的 run 只有 describe/send_owner_message；owner 的个人/定时 run 没有任何读取分身群上下文的能力 | `self-context.ts:53`、`service.ts:3115`、客户端 `groupRole` | "观察，每天给我发总结"在现有实现里**做不到**：没有任何 run 能读到观察者收集的消息 |
| B1 | 个人定时任务已支持 `once`，执行来源独立于投递（2026-10-25），会话投递以 AI 卡片发回创建它的会话；`schedule_create` 在钉钉群运行里可用 | `schedule-store.ts`、`schedule-conversation.ts`、`self-schedule.ts` | 后台任务的执行与回报管道已存在 |
| B2 | `once.at` 必须由模型给出未来 ISO 时间；20 个计划上限按 `deleted_at IS NULL` 计数；已触发完的 once 计划永久留在列表和配额里 | `schedule-store.ts create/list`、`automation/schedule.ts:73` | 当后台任务使用时，模型容易算错时间，并在 20 次后被 `self_schedule_limit` 拒绝 |
| B3 | 群投递（`destination=conversation`）要求创建者是本群共享身份所有者（`validate: not_shared_identity_owner`） | `schedule-conversation.ts validate/assertGroupOwner` | 非所有者成员的后台任务只能回 initiator 私聊或任务页；这是 2026-10-25 既定边界，本次保留并对模型说明 |
| B4 | 定时触发的 run 使用独立 session（`conversationId:schedule:<id>`），拿不到当前会话上下文 | `channel-coordinator.ts:921` | 后台任务的说明必须自包含 |

## 2. 方案

### 2.1 触发名支持 Unicode（T1）
- 触发名字符集改为 `[\p{L}\p{N}_-]{1,32}`（NFC 归一化后 `toLowerCase`，去重）；三处 zod/regex 与客户端契约同步。
- 匹配：仍按空白分段、仍排除 URL/路径/邮箱片段；在段内每个 `@` 处用**配置好的触发名做前缀比较**（最长优先），边界规则：`@` 前字符规则不变；触发名后一个字符不能是 ASCII `[A-Za-z0-9_@/+-]`（`@kafe` 不命中 `@kafeteria`），允许紧跟 CJK（`@小K帮我看看` 命中 `小k`）。文档提示不要用单字或常见前缀做触发名。
- 不改变"真实 @ 只交给默认接收者"的既有规则。

### 2.2 tick 不再每秒刷远端 MCP（T2）
- `tick()` 的草稿巡检只用本地 `resourcesCurrent`；`prepareGroup`（含远端刷新）只在接纳、审批决定、终态结算、以及真正发送前（`resumePending`）调用。
- `prepareGroup` 增加按 scope fingerprint 的 15 s 新鲜度备忘，仅供 tick 重试路径使用（`allowRecent`），接纳/审批仍强制刷新。

### 2.3 遥测按真实事实计数（T3）
- `triggers`：该分身实际路由到的消息数 = `twin_instance_triggers ∪ twin_instance_active ∪ personal_requests(source.provider='digital_twin', source.digitalTwin.twinId=本分身)` 的去重 message 数；`refused`：history 行数（按 reason 分组）。
- 新增 `tasks {active, completed, failed, cancelled}`（`twin_result_facts` ⋈ `personal_requests`）与 `replies {pending, awaiting_approval, sending, accepted, sent, failed, unknown, cancelled, expired, rejected}`（`twin_drafts` 中 `authority.twinId`=本分身）。
- 每条最近消息：`outcome: null|'queued'|'active'|'completed'|'failed'|'cancelled'|'refused'`、`reason`、`taskId`、`replyStatus`。保留旧字段 `triggered`（= outcome!==null），新增字段均为可选，旧客户端兼容。
- 客户端遥测页按新字段渲染（卡片 + 群表 + 消息流的状态标签）。

### 2.4 观察者闭环：`agent_self.twin_context`（T4）
- 新 self 操作 `twin_context`，参数 `{twin_id?, group_id?, since?: ISO, limit?: 1..100}`，结果 `{twins:[{twin_id,name,enabled,groups:[{group_id,name,enabled,messages}]}], messages:[{twin_id,group_id,group_name,message_id,sender_id,sender_name,text(≤1000),at}], truncated}`，结果 ≤ 48 KiB。
- 可用条件：`owned` 且来源 ∉ {agent, a2a, digital_twin} 且 run 不是群共享（`tracked.sharedPlugins === null`）；routine 来源**可用**（这是"每天总结"的载体）。digital_twin 来源继续只允许 describe/send_owner_message。
- 数据：owner 未归档分身的 `twin_instance_context`（按绑定当前 `context_epoch`）⋈ `twin_route_receipts.first_intake`。只读，不改任何状态。
- 关于你自己 / describe 说明：观察者分身收集的群消息可通过 `twin_context` 读取，结合 `send_owner_message` 或定时任务做总结；系统不自动创建总结计划。

### 2.5 后台任务原语：`agent_self.run_in_background`（B1–B4）
- 参数 `{mission: string(1..8192), report_to?: 'conversation'|'initiator'|'task_page'}`。宿主创建一个 `once` 个人计划：`at = now + 1 s`、`message = mission`、执行来源 = 当前 run 的会话来源（复用 `capture`），目的地按 `report_to` 绑定；未指定时自动选择：conversation 可用 → conversation；否则 initiator 可用 → initiator；否则 task_page。显式要求 conversation 但不可用时返回 `self_destination_unsupported` / `self_schedule_forbidden`（沿用现有错误码与 reason）。
- 结果 `{schedule_id, report_to: destinationView, starts_at}`。工具说明明确：调用后**立即简短回复用户"已转入后台，完成后在 X 回报"并结束本轮**，不要轮询等待；mission 必须自包含（后台 run 没有当前对话上下文）。
- 可用条件与 `schedule_create` 相同（routine 来源不可用；digital_twin 不可用；群共享 run 可用——与现有 SCHEDULE_OPERATIONS 白名单一致）。
- 计划存储：`create` 的 20 个上限与 `list()` 只计/只列"活动中"的计划：排除 `kind='once'` 且已触发（`next_run_at IS NULL AND last_fired_at IS NOT NULL`）且没有 pending run / pending delivery 的计划。`schedule_get`/`schedule_history` 仍可按 id 查看。
- 关于你自己：新增一行"长任务请用 agent_self.run_in_background 转入后台……"。

## 3. 不做
- 不改 schema（控制库固定 36；离线升级门禁与隔离指纹绑定 36）。
- 不放宽群投递的共享身份所有者边界（B3）。
- 不给 digital_twin 来源的 run 开放 schedule/后台任务（后台结果回群需走 twin 投递状态机，另议）。
- 不改 DWS 契约、不动 Runtime/Aerie。

## 4. 验证
- 单测：aliases（Unicode、边界、URL 排除、性能）、receipts.telemetry（queued/active/completed/refused 四种 outcome 与 replies 计数）、composition tick（awaiting_approval 草稿存在时 `refreshIssue` 调用次数为 0；resumePending 前有刷新）、schedule-store（上限与 list 排除已完成 once）、self-schedule（run_in_background 目的地选择与错误码）、self-context（twin_context/run_in_background 可用性矩阵）、receipts.ownerContext（owner 隔离、归档排除、limit/since/截断）。
- `bun run typecheck`，受影响测试文件单独运行；console bundle 重新生成。
