# 群机器人投递对端与 Agent 感知推送设计

## 背景与取代关系

`docs/superpowers/plans/2026-09-26-dingtalk-robot-notify-push.md` 把钉钉自定义机器人做成
Agent 修订元数据加一个按仓库注册的 MCP 推送服务。评审发现几处结构性问题：

- 同一个 webhook 可以被多个 Agent 或多个名字引用，而令牌桶按 Agent 和目标名分别计数，会超过钉钉 20 条/分钟的上限；
- MCP 绑定的缓存键里没有 Agent 身份，共享编程空间里一个 Agent 可能拿到另一个 Agent 的 bearer；
- 这个工具对所有 run 可见，包括 dream；
- 凭据引用写进了可修订的 Agent 定义，每次编辑 Agent 或执行 `host_skills.enable` 时都可能把它清空；
- 推送是“发出去就不管”，没有持久化、重试和审计。

本设计取代该计划，那份计划不再实施。以下内容保留下来：机器人不做成 Channel 的结论、协议层事实，以及凭据只进 0600 凭据库。

## 目标

- 钉钉自定义机器人是**投递对端**，和会话同一层级：它不是 Channel，也不属于 Agent 修订版本。
- 所有外发都走现有的**主动广播（announcement）队列**，复用它的事件溯源、租约领取、重试、死信、公开内容清洗和审计。
- Agent 和机器人之间是**显式绑定**关系，类比 Agent 与会话实例的关系；webhook 凭据永远不进入 Agent 定义。
- **能力随 Agent 开放程度继承**：能让 Agent 执行工具的人，就能让它走绑定的机器人通路。不另建权限表。
- **Agent 感知触发**：Agent 知道自己有哪些机器人通路，用户要求时通过工具使用。V1 不做事件订阅或唤醒规则。

## 非目标（V1）

- Chat 目录（`pzone-chat`，registered/public）用户触发推送。Chat 只做补全，运行在沙箱里，不能用工具；后续见“扩展点”。
- 事件订阅、定时唤醒、任务完成自动推送。
- @ 人、@所有人。
- `text`、`link`、`feedCard` 消息类型（见“消息呈现”）。
- 流式更新、发出后改写、带回调的交互按钮。这些只走应用机器人 AI 卡片，见“何时改走应用机器人卡片”。
- Agent 工具向其他会话推送：工具只能推到机器人。会话目标仍然只能由操作者创建广播。
- 钉钉以外的机器人（飞书、企业微信等）。

## 概念模型

| 对象 | 类比 | 说明 |
|---|---|---|
| 群机器人 `NotifyRobot` | 会话（discovered conversation） | 一个 webhook 一行，按帐号隔离，由所有者手工登记，而不是自动发现 |
| 机器人绑定 `AgentRobotBinding` | 会话实例（installation） | 所有者显式把机器人绑定到 Agent；多对多；不进 `agent_revisions` |
| 广播 `AgentAnnouncement` | 现有 | 目标泛化为 `conversation` 或 `robot`；来源为 `operator` 或 `agent_request` |

几条约束：

- 同一个机器人可以绑定到多个 Agent，速率预算按机器人共享。
- 修改 Agent、固定修订版本、轮换机器人凭据，三者互不影响。

## 可达性：继承 Agent 的开放程度

**规则：Agent 在哪里能执行工具，机器人通路就在哪里可用。**

| 使用 Agent 的途径 | 能否让它推送 | 方式 |
|---|---|---|
| 所有者：工作台（provider=workbench） | 能 | 直发 |
| 已绑定会话的成员：钉钉、飞书、PZone 房间等 installation，包括由渠道 `default_agent_id` 自动绑定的会话 | 能 | 按“意图锚点”决定直发还是先确认 |
| Chat 目录用户（`pzoneAccess` 为 registered/public） | V1 不能 | Chat 本来就不能用工具，这不是为机器人单独加的规则 |

工作台等于所有者这一点已核实。`/api/workbench/v1` 只接受两种请求（`channels/workbench/adapter.ts` 的请求处理）：

- 带根 bearer 的请求，进入根 Registry；
- 带帐号 cookie 的请求，被代理到**该帐号自己的** worker 和 Registry。

因此，工作台里的人类消息一定来自 Agent 所属帐号。工作台“团队”功能里 Agent 之间的互相调用（`team:` correlation、`announcePeer`）不算人类触发，按下文规则不获得工具。

所有者绑定机器人时，界面和 CLI 必须给出知情提示：

> 所有能使用此 Agent 的会话（当前 N 个，含渠道默认 Agent 自动绑定的会话）中的成员，都可以请求它推送到「机器人名」。

之后新增会话实例，就等于扩大了可推送人群，不需要再次确认。绑定列表和 Agent 详情页始终显示当前受影响的会话数。

## Agent 感知推送流程

### 工具

`robot_push` 通过 Flyclaw Runtime 的**宿主能力绑定**提供，这是本设计要求 Runtime 新增的通用机制，见“Runtime 依赖”一节。整体流程：

1. **提交时授权。** VoxLoom 提交 run 时，只对符合条件的 run 附加授权 `{subject: agentId, grants: [{provider: "voxloom.robot-push", operations: ["list","send"]}]}`。Runtime 把授权连同摘要写进 run 记录。
2. **调用时上下文由 Runtime 提供。** 调用上下文包含 `subject_id`、`run_id`、`session_id`、`client_request_id`、`call_id`，模型无法伪造。
3. **VoxLoom 按 `client_request_id` 反查身份。** `client_request_id` 固定为 `voxloom:<correlationId>`（`runtime-host.ts:1272`），在 run 开始执行之前就已持久化：
   - 普通会话回合的 correlationId 是 inboxId，可以反查出会话、发送者和原始消息；
   - 编程任务对应它的 attempt，可以反查出任务和发起人。

   所以授权本身只需要携带 Agent 身份，不需要加入会话或发送者字段，也不存在 `onStarted` 回调晚于工具调用的时序问题。

   **续跑沿用原授权。** Resend、工作区续跑和 Plan→Build 后继 run 由 Runtime 分配自己的 `client_request_id`（例如 `transition:…`），但会原样继承授权。Runtime 在 run catalog 里记下 `host_capability_origin_request_id`，即最初拿到授权的那次宿主提交；调用上下文里的 `origin_client_request_id` 就取这个值。它只来自 Runtime 状态，模型无法指定，老 run 没有这个字段时退回用自身的 `client_request_id`。VoxLoom 优先按 `origin_client_request_id` 查授权，所以后继 run 的推送仍归属原发起人：原话锚点、确认、配额规则不变，`subject_id` 也必须一致。授权按保留期（14 天）清理，清理后或查不到时返回 `run_not_eligible`，不会退回到别的身份。
4. **天然幂等。** `(run_id, call_id)` 直接用作广播的 command id，同一次工具调用重放时不会重复入队。Runtime 的宿主控制重放保护（`host_control_bound`）还会拒绝同一个 call_id 换参数重放。

由此带来两条保证：

- 仓库的 MCP 配置里不写任何 bearer。MCP 请求只带配置里的静态 headers，没有 run 身份（`mcp-client.ts:309-325`），所以这条通路不走 MCP。
- 子 run、只读 review 和续跑都无法获得或改变授权，这由 Runtime 保证。

工具有两个操作：

- `robot_push.list`：返回当前 Agent 已启用绑定的机器人（`robotId`、名称、别名），以及请求者剩余配额。
- `robot_push.send {robot, title, text, links?}`：
  - `robot` 可以是名称、别名或 ID。精确的 robot ID 优先；否则名称或别名必须只对应一个已绑定的机器人。对应多个时返回 `robot_ambiguous`，并列出候选 ID，绝不按绑定顺序挑一个；
  - `title` 是卡片或通知标题；
  - `text` 是 Markdown 子集正文；
  - `links` 最多 3 个 `{title, url}`，url 必须是 HTTPS。Agent 不需要选消息类型，由宿主渲染。

  结果只有三种：
  - `queued {code}`：已入队；
  - `needs_confirmation {expiresAt}`：需要请求者确认。确认码不返回给模型，由宿主直接发给请求者（见“请求者确认”）；
  - `refused {reason}`：原因包括未绑定、机器人已暂停、配额耗尽、正文超长、run 类型不允许。

run 的指令里追加一段说明，内容包括：

- 可用的机器人名称和别名；
- 推送是单向的，看不到群里的回复；
- 只在用户要求时使用；
- 需要确认时，告诉用户去看系统发出的确认消息。

### 哪些 run 获得工具

- **获得：**
  - 人类消息触发的普通会话回合（dingtalk/feishu/pzone/workbench），correlationId 等于 inboxId。“人类”指 `senderKind` 缺省或为 `human`，工作台上还要求发送者是本地操作者；PZone/Chat 里其他 bot 或类型未知的发送者不算；
  - 由这类回合发起的后台编程任务 run，请求者是任务的发起人。任务按 `sourceInboxId` 回查发起消息再判断一次；查不到则不授予。
- **不获得：**
  - dream（`dream:*`）；
  - 知识观察者（`knowledge:*`）；
  - 工作台团队中 Agent 之间的调用（`team:*` 路由，以及被委派 Agent 收到的委派消息，其发送者是另一个 Agent）；
  - 广播草稿会话；
  - 自动化 Routine；
  - Chat（`chatIsolation`，本来就不能用工具）。

这个判断由宿主在提交 run 时完成，不看提示词。`RobotPushBroker` 在工具被调用时会按 `client_request_id` 再核对一遍 run 的类别，属于双重校验。

**需要一并修复的现有问题。** 当前 `RuntimeHost.#hostSkillBinding`（`runtime-host.ts:1519-1523`）会给每个带 agentId 的 run 附加 `host_skills` 授权，而 dream 传了 agentId（`dream-service.ts:198-203`）。结果是 dream 读取群聊记录时，可以调用 `host_skills.install/enable`，修改这个 Agent 在所有会话里的 Skill。

本设计把“宿主授权只给人类触发的 run”统一成一个函数，`host_skills` 和 `robot_push` 共用。这项修复可以先于机器人功能单独发布。

### 意图锚点

判定直发还是先确认的是**宿主**，不是模型。宿主读取的是“触发本次 run 的那条人类消息原文”：普通回合取 inbox 事件文本，后台任务取任务的原始请求文本。满足以下任一条件即为有锚点：

1. 消息中出现目标机器人的名称或别名。名称或别名至少 2 个字符；纯 ASCII 的按整词匹配（`ops` 不匹配 `opsgenie`）。某次出现如果落在另一个已绑定机器人更长的名称里（“财务”落在“财务二组”里），它算点名那个机器人，不算这个；
2. 消息中同时出现推送类动词和群目的词。动词固定词表：推送、发到、发送到、同步到、转发到、发群里、发个群；目的词：群、机器人。这类锚点只说明“要推送”，没说推到哪个群，所以只有 Agent 仅绑定一个机器人时才直发；绑定了多个机器人时，Agent 选的群要由发起人确认。

单独的动词不算锚点：“通知”“发给我”“push 到分支”“推送到远程仓库”这类说法太常见，尤其编程任务的请求经常包含 push，而编程任务会读取不可信的仓库内容。

处理方式：

- 有锚点：直接入队。
- 无锚点：进入待确认。网页、文件、知识库、仓库内容、他人的历史消息诱导出来的推送，都落在这一类。
- 绑定的 `confirm_mode` 设为 `always`：一律先确认。
- 所有者在工作台发起（发送者是本地操作者）：一律直发。

锚点结果（`robot_name` | `push_verb` | `owner` | `none`）写入事件，便于审计。

### 请求者确认

- 待确认的请求是一份 `origin=agent_request` 的广播草稿，带 6 位确认码，30 分钟过期。
- **确认内容由宿主展示，不经过模型。** 调度器发现新的待确认请求时，直接向发起会话发一条系统消息，内容是群里实际会收到的渲染结果：标题、清洗后的正文、署名行、每个按钮的标题和 URL，再加上目标机器人、确认码和回复方式。它和发送端用的是同一份公开投影（见“发送端”）。模型拿不到确认码，被诱导的 Agent 也就无法让用户确认一份和实际内容不同的消息。
- 系统消息**发送成功**后才追加 `confirmation_prompted` 事件，保证只展示一次。暂时性失败（网络、渠道繁忙）按 5 秒、15 秒、45 秒、2 分钟、5 分钟退避重试，期间草稿仍可确认；永久性失败（会话已停用、机器人被移出群）或重试用尽时，才把失败写进该事件，草稿随后自然过期。内容本身无法外发时（例如按钮 URL 带凭据），系统消息只说明原因，不给确认码。
- dispatcher 在调用 Runtime 之前处理 `确认推送 <码>` 和 `取消推送 <码>`，做法和现有的“确认沉淀”类似，但按确认码匹配，不按“最新一条”匹配。
- 只接受同一 installation、同一 senderId、且为人类发送者的确认。其他人回复一律提示“只有发起人可以确认”。确认命令在 `mention_only` 判断之前处理，发起人在群里直接回复即可，不必 @。
- 过期由调度器 tick 推进，追加 `draft_expired` 事件。

### 回执与记忆

- Agent 在当前回复里说明推送目标和正文（入队或待确认）。
- 投递成功后，在**发起会话**的 workspace 里留存一条 announcement 类 assistant 消息，内容为“已推送到「机器人名」：标题/首行”。Agent 由此知道自己推过什么。操作者发起的机器人广播不做会话留存。
- 进入死信时，调度器通过 ChannelRouter 向发起会话发送一条简短的失败提示。这条提示尽力发送，发送结果写入事件。

## 数据模型（Registry v43）

### `notify_robots`

| 列 | 说明 |
|---|---|
| `robot_id` | UUID 主键 |
| `display_name`、`aliases_json` | 展示名与别名，别名最多 8 个，用于工具解析和意图锚点 |
| `provider` | V1 固定为 `dingtalk_robot` |
| `security_mode` | `sign` 或 `keyword` |
| `secret_ref`、`secret_generation` | `secret_ref` 由服务端固定生成为 `notify-robot:<robot_id>`，API 不接受传入 |
| `token_fingerprint` | access token 的 sha256，UNIQUE，防止同一个 webhook 重复登记来绕过限流 |
| `rate_per_minute` | 默认 15，允许范围 1–19 |
| `blocked_until` | 触发 410100 后的冷却截止时间 |
| `health`、`last_error` | `unknown`/`ready`/`suspended`；只写入脱敏后的错误 |
| `enabled`、`revision`、`created_at`、`updated_at` | 修订检查与审计 |

### `notify_robot_sends`

以 `(robot_id, sent_at)` 为键的滑动窗口日志。领取投递时，在同一个事务里统计该机器人过去 60 秒的记录数，并插入一条预留记录；同时清理 60 秒以前的记录。

不用令牌桶的原因：容量 15、每分钟补充 15 的令牌桶，在任意 60 秒滑动窗口内最多可以放行约 29 条，超过 20。滑动窗口日志能保证任意 60 秒内不超过 `rate_per_minute`，而且因为限流状态就在 SQLite 里，跨进程天然一致。

### `agent_robot_bindings`

| 列 | 说明 |
|---|---|
| `binding_id` | UUID 主键 |
| `agent_id`、`robot_id` | UNIQUE(agent_id, robot_id) |
| `enabled` | 停用后工具不再列出，已排队的投递在领取时判定失败 |
| `confirm_mode` | `intent`（默认）或 `always` |
| `requester_hourly_quota` | 默认 10，按 (installation, sender) 计 |
| `daily_cap` | 默认 100，按绑定计 |
| `revision`、`created_at`、`updated_at` | 每次变更都写 `registry.audit` |

### 凭据

凭据库中 `notify-robot:<robot_id>` 下存结构化文档：

```json
{ "schemaVersion": 1, "accessToken": "…", "secret": "…", "keyword": "…" }
```

- `secret` 仅加签模式需要，`keyword` 仅关键词模式需要。
- `redactionSecrets()` 必须把 accessToken、secret 分别加入脱敏名单，不能只加入整个 JSON 文档。
- 删除机器人时同时删除凭据。重新登记会生成新的 `robot_id`，因此不存在凭据代次复用的问题。

### 广播扩展

- **目标**：`AnnouncementTargetSnapshot` 改为联合类型：

  ```ts
  | { kind: "conversation", installationId, provider, connectionId, conversationId, conversationKind, senderId, displayName }
  | { kind: "robot", bindingId, robotId, displayName }
  ```

  事件回放时，没有 `kind` 的旧目标按 `conversation` 解释。
- **`agent_announcements`**：新增以下列，同时 `status` 增加 `expired`、`cancelled`。
  - `origin`：`operator` 或 `agent_request`，默认 `operator`；
  - `requester_installation_id`、`requester_sender_id`、`requester_display_name`；
  - `source_run_id`、`source_inbox_id`、`source_task_id`；
  - `intent_anchor`、`confirm_code`、`expires_at`。
- **`agent_announcement_events`**：`event_type` 增加 `requester_confirmed`、`draft_expired`、`draft_cancelled`、`robot_throttled`、`origin_notice_sent`。
- **`agent_announcement_delivery_schedule`**：
  - 新增 `target_kind`、`binding_id`、`robot_id`、`destination_key`（`installation:<id>` 或 `robot:<id>`）；
  - 会话相关列改为可空；
  - 唯一约束改为 `UNIQUE(announcement_id, destination_key)`。

### 迁移

- 在 `if (current === 42) { …; current = 43 }` 中完成：新建三张表，重建 `agent_announcement_events`、`agent_announcements`、`agent_announcement_delivery_schedule` 三张表。它们都有 CHECK 约束，只加列不够。
- 重建事件表时必须保留 `sequence` 的值和 AUTOINCREMENT 游标。
- **不修改任何历史迁移步骤的列清单。**
- 迁移只能向前；验证升级前需要备份数据目录。
- 必须有从 v40、v41、v42 升级的测试，并验证升级后投影可以从事件完整重建。

## 投递管道

### 领取与限流

`claimDelivery` 在同一个事务内：

1. 选择最早可投递的行。机器人目标行必须满足：
   - 机器人 `enabled`，且 `health` 不是 `suspended`；
   - `blocked_until` 不晚于当前时间；
   - 过去 60 秒发送数小于 `rate_per_minute`。
   不满足的机器人行直接跳过，避免阻塞队头。
2. 机器人行被领取时，写入一条发送预留。
3. 被限流跳过的行，`available_at` 推迟到该机器人最早可发的时间，不增加 `attempt_count`。

### 发送端

调度器按 `target_kind` 路由到两种发送端。

**会话发送端**：保持现状，包括投递前重新检查 installation 和写入会话记忆。

**机器人发送端**：

- 投递前重新检查：绑定存在且启用、`binding.agentId` 等于广播的 agentId、机器人启用、凭据代次一致。任一不满足，按永久失败处理，原因是“目标已不可用”。
- **所有外发字段走同一道公开投影**（`robot-presentation.ts`）：标题、正文、按钮标题、按钮 URL、署名行都先经过 `PublicPathPolicy`，也就是路径隐藏、已知凭据和凭据类字段脱敏。
  - 按钮 URL 不能部分脱敏（带 `[REDACTED]` 的按钮等于坏链接）。URL 原文或解码后出现已知凭据、`token=` 这类字段，或 query/fragment 的值是本地路径时，整条消息拒绝，错误码 `link_sensitive`。`robot_push.send` 在受理时就按同样的规则预检。
  - 署名行由系统追加：`—— {Agent 名} · 由 {请求者或操作者} 发起`。其中的名字（包括发起人的钉钉昵称）按单行文本清洗，图片和链接语法不会进入正文。关键词模式的机器人会在署名行里带上关键词。
- 协议：
  - 请求发往 `POST https://oapi.dingtalk.com/robot/send`；
  - 加签规则是 `HMAC-SHA256(key=secret, "${timestamp}\n${secret}")`，再做 Base64 和 URLEncode；
  - 判断成败只看响应体里的 `errcode`，不看 HTTP 状态码；
  - 复用 `channels/dingtalk/ipv4-transport.ts`，避免 IPv6 出口被 IP 白名单拒绝。
- 消息类型只用 `markdown` 和 `actionCard`，由宿主按“消息呈现”一节的规则选择。
- 正文长度上限作为常量，在创建请求时校验，超限直接拒绝，**不截断**，因为请求者确认的内容必须和发出去的完全一致。上限的具体数值在实发验收时确认。

### 结果分类

| 结果 | 触发 | 处理 |
|---|---|---|
| `delivered` | `errcode 0` | 写入回执；`agent_request` 来源的广播在发起会话留存记忆 |
| `transient_failure` | 请求发出前的连接/DNS 错误、`errcode -1`（钉钉系统繁忙） | 沿用现有的指数退避和 `maxAttempts` |
| `throttled` | `errcode 410100` | 机器人 `blocked_until = now + 10 分钟 + 随机抖动`；本行改期到冷却结束，不计重试；写 `robot_throttled` 事件 |
| `robot_rejected` | 签名、关键词、IP、token 类错误（310000、400101 等） | 本行进死信；机器人 `health=suspended`；它的其他待发行保持等待，轮换凭据后恢复 |
| `outcome_unknown` | 请求已发出后超时、连接被重置、响应里没有 errcode（含网关错误页，以及 `null`、数组、数字这类不是对象的 JSON），或发送过程中抛出意外异常 | 进死信并打标记；不自动重试，避免重复发送；由操作者用现有的 retry-target 显式重投。只有连接/DNS 这类请求发出前的失败，以及发送端在发出请求前自己报告的失败，才算 `transient` |

### 配额

创建 `agent_request` 时检查请求者的小时配额和绑定的日上限。超出时直接 `refused`，不写入队列。计数依据是广播读模型，不另建计数器。

## 消息呈现（钉钉自定义机器人）

依据是自定义机器人发送消息接口（<https://dingtalk.apifox.cn/api-140275634>）和用户调研。五种 msgtype 的接口已验证能被接受，视觉渲染还没有实测。

### 选型

| 类型 | 用不用 | 理由 |
|---|---|---|
| `actionCard` | **有链接时的默认** | 标题 + Markdown 正文 + 跳转按钮，适合“任务完成通知”：标题、结果摘要、关键指标、“查看详情”。 |
| `markdown` | **无链接时的默认** | 正文和 actionCard 相同，只是没有按钮。V1 不做 @，所以不需要 markdown 的 `at` 能力。 |
| `text` | 不用 | 没有格式，markdown 已经覆盖。 |
| `link` | 不用 | 只有一段描述加一个链接，被单按钮 actionCard 覆盖。 |
| `feedCard` | 不用 | 只是链接列表，没有正文，不适合 Agent 撰写的通知。 |

### 渲染规则

Agent 只提供 `title`、`text`、`links`，由宿主决定消息类型：

- 没有 `links`：发 `markdown`，`markdown.title` 为标题，`markdown.text` 为清洗后的正文。
- 1 个 `links`：发单按钮 `actionCard`，使用 `singleTitle` 和 `singleURL`。
- 2–3 个 `links`：发多按钮 `actionCard`，使用 `btns` 且 `btnOrientation=0`（竖排）。

`actionCard.text` 的开头要重复一遍标题（例如 `### 标题`），因为 actionCard 的 `title` 主要用于会话列表和通知预览。

### Markdown 子集

宿主在清洗时把正文限制在可靠子集内：

- **保留：** 标题（`#`–`######`）、粗体、引用、有序列表、无序列表、链接。
- **转换：** 表格转成“键：值”列表；围栏代码块转成引用块，每行加反引号。
- **删除：** HTML 标签和图片。图片会让客户端加载外部地址，等于一条额外的外发通道。识别全部 CommonMark 标题写法（`"…"`、`'…'`、`(…)`）以及 `<…>` 形式的地址；清洗后仍像图片或链接的残留（嵌套方括号之类）一律拆开，保证没有检查过的地址能被渲染成图片或链接。正文里的链接和按钮一样必须是公网 HTTPS，否则只保留文字。

系统署名行（以及关键词模式的关键词）追加在正文末尾，所以 `markdown` 和 `actionCard` 两种类型都覆盖。

### 按钮链接约束

- 只接受 HTTPS URL，且不能带用户信息，也不能指向 loopback 或内网地址。
- 按钮 URL 和正文一样出现在确认展示里，也写进审计事件。URL 的 query 同样可能外发数据。
- “查看详情”只有在群成员真能打开时才有意义，例如 MR/PR、CI、文档、公开可达的 VoxLoom 页面。
- VoxLoom 的任务详情页需要登录。V1 不自动生成指向它的按钮，除非配置了 `publicOrigin`，并且该页面对群成员可见。

### 何时改走应用机器人卡片

自定义机器人 Webhook 只能发静态消息：

- 不能流式更新；
- 发出后不能改写；
- 按钮点击没有回调，按钮可以跳转到 VoxLoom 的 HTTPS 页面，但 Webhook 收不到点击；
- 也收不到群里的回复。

需要以下任一能力时，改走 VoxLoom 已有的应用机器人链路，也就是 DingTalk Channel 加 AI 卡片模板：

- 生成过程中逐步更新；
- 同一条消息的状态变化，例如“排队中”变成“已完成”；
- 折叠详情；
- 点击按钮触发操作，例如确认、重试、审批；
- 需要读取群里的回复。

应用机器人链路要求 VoxLoom 的应用机器人在该群里，这时该群就是一个**会话实例**，按现有的广播会话目标投递，不是机器人目标。

对应规则：同一个群如果既有自定义机器人，又有 VoxLoom 应用机器人的会话实例，控制台在绑定机器人时要提示优先使用会话目标。

### 平台风险：自定义机器人的新建限制

据阿里云开发者社区转述的钉钉公告，自 2023-09-01 起，内部群和外部群都不再支持**新建**自定义机器人，推荐改用企业内部应用机器人（<https://developer.aliyun.com/ask/575376>）。已有的机器人可以继续使用，公告没有给出停用日期。也有用户反馈内部群仍然能新建。

对设计的影响：

- 机器人目标定位为“既有 Webhook 的接入”；
- 长期应当首选应用机器人会话目标；
- `provider` 字段保留扩展空间，将来可接入企业内部应用机器人的群 Webhook（<https://open.dingtalk.com/document/group/assign-a-webhook-url-to-an-internal-chatbot>）。它的消息格式与自定义机器人一致，但身份和权限不同，需要另行核实。

### 还缺的实测（进 V10 实发验收）

1. **视觉渲染。** 在手机端和桌面端各截图，确认以下元素的实际效果：
   - `markdown` 和 `actionCard` 正文中的各级标题、粗体、引用、有序和无序列表、链接；
   - 转换后的“代码块引用”和“表格列表”；
   - 单按钮与多按钮（`btnOrientation` 取 0 和 1）；
   - 会话列表和通知预览中显示的是 `title` 还是正文。
2. **关键词模式。** 关键词只出现在 `actionCard` 正文末尾的署名行时，能否通过校验。
3. **长度上限。** `markdown.text` 和 `actionCard.text` 被拒绝的字节阈值，旧计划写的 20,000 未经核实；以及超限时的 `errcode`。
4. **按钮打开方式。** 直接用 HTTPS URL 和用 `dingtalk://dingtalkclient/page/link?url=…&pc_slide=false` 包装，在桌面端分别是侧栏打开还是外部浏览器打开，选定一种作为默认。
5. **新建限制现状。** 在目标组织的内部群和外部群中，现在还能否新建自定义机器人。这决定运维文档里写“登记已有机器人”还是“新建机器人”。

## 推送代理与扩展点

推送请求统一由 `serve` 进程中的 `RobotPushBroker` 处理。它的输入是 run 身份加工具参数，职责包括：

- 解析目标机器人；
- 判定意图锚点；
- 检查配额；
- 通过 AdminService 调用 `createAnnouncementRequest`。

后续如果 Chat 开放工具，Chat worker 只需通过 IPC 把 run 身份交给这个代理，就自动继承本设计的全部规则。沙箱里永远不放凭据，也不放发送能力。

## Runtime 依赖（已核实，2026-09-27）

核实对象是 `../flyclaw-runtime/agent-core` 当前工作树。

### 现状：只有专用于 Skill 管理的宿主绑定

`hostSkillManagement` 具备本设计需要的全部**安全性质**：

- **不走公开 RPC。** 只能通过进程内 dispatch 选项传入。公开参数里一旦出现就被拒绝（`in-process/host-skill-management.ts` 的 `rejectPublicHostSkillBinding`；`in-process/index.ts:241`）。
- **提交时固定。** 绑定带摘要写进 `run.catalog.host_skill_binding`；续跑继承绑定，续跑时想换绑定会被拒绝（`rpc-server/run-submission.ts:1666-1672, 1921-1922`；`rpc-server/run-advance.ts:2088`）。
- **子 run 和只读 review 不能带绑定，执行期也不能换。** 违反即抛错（`agent-run/governed-assembly.ts:1514-1516`）。
- **调用时的身份由 Runtime 签发。** 上下文包含 `subject_id`、`subject_revision`、`session_id`、`run_id`、`call_id`、`signal`（`governed-assembly.ts:2221-2231`）。
- **同一次调用不能换参数重放。** 每个调用的请求摘要以 `host_control_bound` 绑定到 call_id（`agent-run/control-projection.ts:1006-1024`）。
- **不扩大数据面权限。** 绑定只把 `host_skills.*` 加进 `allowed_control_operations`，并把绑定摘要折进 `host_policy_digest`（`hostSkillControlProfile`；`tool-exposure.ts:961-962`）。

但它**不通用**：

- 操作是写死的枚举 `info|list|install|enable`；工具名固定为 `host_skills.*`，schema 也写在 Runtime 里；
- 整个 Runtime 只能挂一个端口（`InProcessRuntimeOptions.hostSkillManagement`）；
- 绑定里的身份只有 Agent 和修订号。

在 VoxLoom 这一侧，靠配置无法绕过这些限制。

### 需要的 Runtime 改动

Runtime 新增通用的**宿主能力提供者**（Host Capability Providers），完整设计见 flyclaw-runtime 的 `docs/superpowers/specs/2026-09-27-host-capability-providers-design.md`。要点如下：

- **提供者。** 启动时可以挂多个提供者。每个提供者声明 `provider_id`、`revision`、命名空间，以及各操作的描述和 JSON Schema 参数，工具名为 `<namespace>.<operation>`。
- **绑定。** 新的 `host_capability_binding` 形如 `{subject_id, subject_revision, grants:[{provider_id, operations}]}`，沿用 Host Skill 绑定的全部安全性质。
- **调用上下文新增 `client_request_id`**，值取自 run 记录。
- **现有 `host_skill_binding` v1 行为完全不变。** 同一个 run 可以同时带 v1 Skill 绑定和新的能力绑定，命名空间 `host_skills` 保留给 v1。

VoxLoom 依赖 `file:../flyclaw-runtime/agent-core`，因此两个仓库要**成对发布**：先发布 Runtime（向后兼容，VoxLoom 不改也能工作），再发布 VoxLoom。

### 不再需要的过渡方案

“回复内结构化指令”降为应急方案。只有当 Runtime 改动因故无法落地时才启用，本设计不为它做任何准备。

## 管理入口

**CLI**

- 机器人管理：
  - `robot add --name --label [--alias …] --mode sign|keyword --token-file PATH [--secret-file PATH] [--keyword-file PATH]`
  - `robot list|show|rotate|disable|enable|remove`
  - 凭据只从文件读取，argv 里出现凭据一律拒绝。
  - 名称和别名用于选定投递目标，所以跨机器人唯一（忽略大小写和多余空白），也不能等于或长得像某个机器人 ID。登记和改名时校验；已有的冲突数据不阻止停用、轮换等其他操作，broker 遇到歧义名称时直接拒绝。
- `robot bind|unbind --agent ID --robot ID [--confirm-mode intent|always]`：输出知情提示。
- `robot test --robot ID`：创建一条 `origin=operator`、只有一个目标的广播，同样走队列、同样受限流约束。
- `announcement draft --targets installation:ID,robot:ID`：原有的 `--installations` 参数继续兼容。
- `announcement list` 支持 `--origin agent_request`。

**控制台**

- “渠道与会话”新增“群机器人”列表：名称、模式、健康状态、近 1 分钟发送数、冷却截止时间、绑定的 Agent 数。
- Agent 详情页显示绑定的机器人、确认模式、配额，以及受影响的会话数。
- 主动广播页的目标选择器同时列出会话和机器人，并支持按来源筛选；`agent_request` 显示请求者、锚点和确认状态。

**`doctor`**

检查凭据缺失或代次不一致、处于 `suspended` 的机器人，以及指向已删除机器人的绑定。

## 安全边界

- 凭据只存在于 0600 凭据库。Registry、事件、日志、错误信息、工具结果和 API 响应中都不出现 access token 或 secret。
- 工具身份由 Runtime 在 run 级固定，模型无法指定其他 Agent 或其他会话。
- 外部内容引发的推送（间接提示注入）没有意图锚点，必须经过请求者确认。只有发起人本人可以确认。
- 推送正文按公开出站内容清洗，追加系统署名，禁止 @。推送会跨越受众，从会话发到另一个群，请求者在回执或确认中看到的就是实际发出的正文。
- 速率上限按机器人计，跨 Agent、跨进程一致；另有请求者小时配额和绑定日上限，防止单个成员耗尽共享机器人的预算。
- 所有提议、确认、过期、取消、限流、投递都是广播事件，可回放、可审计。

## 错误与恢复

| 场景 | 处理 |
|---|---|
| 机器人或绑定在排队期间被停用或删除 | 领取时判定为永久失败，其他目标不受影响 |
| 凭据轮换 | 机器人 `secret_generation` 递增，`health` 清除 `suspended`，等待中的行恢复领取 |
| 服务重启 | 会话行的过期租约重新领取；机器人行的过期租约不重发，按 `outcome_unknown` 进死信（可能已发出），调度器随后向发起会话补发一次失败提示（只处理 24 小时内的，按 attempt 去重）；发送预留保守计入窗口；投影可从事件重建 |
| 慢步骤后领取 | 调度器在确认提示、失败提示这类网络步骤之后重新读时钟再领取，租约和限流窗口都从真实发送时刻起算 |
| 确认提示发不出去 | 见“请求者确认”：暂时性失败退避重试，永久失败或重试用尽后记录，草稿自然过期 |
| 冷却期间 | 该机器人的所有行都不被领取，其他机器人和会话照常投递 |
| 确认码过期或确认人不对 | 不入队；发起人可以让 Agent 重新提议 |

## 验收标准

- 所有者可以通过 CLI 和控制台登记、轮换、停用、删除机器人，并绑定到 Agent；Agent 定义和修订中不出现任何机器人字段。
- 编辑 Agent、执行 `host_skills.enable`、固定修订版本，都不影响绑定。
- 绑定会话中有锚点的请求直接入队；无锚点的请求需要发起人本人确认；非发起人确认被拒绝；过期后不投递。
- dream、观察者、工作台团队、Routine、Chat 的 run 都看不到 `robot_push`，也看不到 `host_skills.*`。
- 同一次工具调用重放（相同的 run_id 和 call_id）只入队一次；子 run 看不到 `robot_push`。
- 同一机器人被两个 Agent 共用时，任意 60 秒内总发送数不超过 `rate_per_minute`；两个调度器进程并发时同样成立。
- 收到 410100 后该机器人冷却，冷却期间不再发起请求，其他目标不受阻塞。
- 签名错误使机器人进入 `suspended`，不消耗其他行的重试次数；轮换凭据后恢复。
- 请求发出后超时的行不会自动重发。
- 成功推送在发起会话里留存一次记忆；死信时发起会话收到失败提示。
- 从 v40、v41、v42 升级成功，删除投影后可以从事件重建出相同状态。
- 渲染器单测覆盖三种情况：无链接时输出 `markdown`；1 个链接时输出单按钮 `actionCard`；2–3 个链接时输出多按钮 `actionCard`。另外覆盖：Markdown 子集清洗（表格、代码、HTML、图片）；非 HTTPS 链接或内网链接被拒绝；署名行和关键词出现在两种类型中。
- 通过 `bun run verify`；实发验收（`VOXLOOM_NOTIFY_GATE=1`）走调度器路径，`markdown` 与单/多按钮 `actionCard` 都得到 `errcode 0`，并记录“还缺的实测”五项结论。

## 实施切片（计划另写）

**flyclaw-runtime（先行，向后兼容）**

- R1. 宿主能力提供者与绑定：类型、注册校验、提交固定、续跑继承，拒绝公开参数、子 run 和 review。
- R2. 编排时暴露工具和 profile 合并、`tool-exposure` 固定 catalog、调用上下文（含 `client_request_id`）、参数校验、重放保护。
- R3. 与 v1 `host_skills` 共存的测试、API 手册、版本号从 0.1.6 升到 0.1.7、`bun run typecheck && bun test`、双远端提交。

**voxloom**

- V0. 宿主授权只给人类触发的 run，同时修复 dream 获得 `host_skills` 的问题。可单独发布。
- V1. 机器人协议模块：加签、关键词、`errcode` 分类、IPv4 传输。
- V2. 结构化凭据与分项脱敏。
- V3. Registry v43 迁移及升级测试。
- V4. 机器人与绑定服务：修订检查、审计、知情提示数据。
- V5. 广播泛化：联合目标、来源、确认码与过期、旧事件回放。
- V6. 领取时滑动窗口限流与冷却，包括多进程测试。
- V7. 两种发送端、结果分类、记忆留存、失败提示。
- V8. `voxloom.robot-push` 宿主能力提供者、`RobotPushBroker`、意图锚点、配额、指令注入。依赖 R1–R3。
- V9. CLI、控制台最小入口、`doctor`。
- V10. 实发验收，`bun run verify`，按 AGENTS.md 双远端提交。

V0–V7 和 V9 不依赖 Runtime 改动，可以和 R1–R3 并行推进。只有 V8 必须等 Runtime 发布。
