---
status: evaluation-followed-by-design-draft
date: 2026-10-08
baseline: 3dc5950
relates-to: 2026-10-06-agent-run-event-stream-evaluation.md (E6), 2026-10-08-personal-resource-plugins-design.md (§3, §6), 2026-10-07-account-personal-resource-ownership-design.md
implementation-status: not-implemented
review: 原始代码评审，补充用户确认的协作场景与协议边界修正；只更新文档
---

# 给 VoxLoom 加 A2A 支持：基于代码的方向、衔接、协议与切片评审

两个动机：1）Agent 之间开始互相调用；2）让其它 Agent 能通过 A2A 接入，不只是 VoxLoom 自己的 Agent。

本文基于 3dc5950 的代码。文中 file:line 以该提交为准。

**2026-10-08 更新：** 用户进一步确认消息管理与产物管理是核心需求，首个场景为 PM 驱动 hang 诊断、系统采集和报告 Agent。完整的待审设计见 [A2A 双向协作：任务、消息与产物](2026-10-08-a2a-collaboration-design.md)。本文保留代码评估依据，并修正目录、授权、未知提交、订阅与跨平台取消的判断；实现范围和验收以新设计为准，尚未开始实现。

## 结论

方向对，但讨论里的拆分把重心放错了一层。代码里今天没有任何"A 在运行中调用 B、拿到结果后继续"的原语：

- QCA 委派是 intake 模型在运行前路由成后台编码任务（`src/dispatch/intake-router.ts:371-426`，`src/coding/task-service.ts:571-720`）。
- Workbench 转交在 `Dispatcher.#delegateWorkbench` 里直接完成源 inbox，发起方的运行根本不开始（`src/dispatch/dispatcher.ts:1763-1799`）。
- Room 里的 @ 是平台把已完成 run 的输出再路由成新 run（`src/chat/coordinator.ts:51-66`，`src/chat/store.ts:443-474`）。

所以动机 1 需要父进程把关的"调用其它 Agent"宿主能力，动机 2 需要双向 A2A 适配器。建议第一版从个人任务链路接入，同时补齐调用关系、持久消息和可授权的产物管理，不先抽"通用委派层"去改 QCA。协议用 A2A 1.0 JSON-RPC + SSE 单一绑定；SDK 的客户端与服务端通用 handler 都先做 Bun 兼容性验证。原 14 到 21 人天仅覆盖调用通路，未覆盖完整消息、文件生命周期与界面，不能作为新设计的交付估算。

受新提交影响最大的判断：run-event 流已经实现（`src/accounts/personal-tools/run-events/*`、link 方法 `run.events`、JSONL 日志、分页读取），2026-10-06 评估文档里的"未实现"已过期。A2A 服务端应当是 RunEventLog 的读者和翻译器，不是新的生产者。

## 1. 方向与拆分

四个支柱里，"运行中的调用能力"和"调用链与权限"是对的且是新东西；"统一 Agent 目录"和"双向接口进同一套任务管理"有过度设计风险。

### 调用原语放哪

执行器是独立低权限进程，特权能力经 link 回父进程，由父进程判定身份与权限。现有能力分属 hostCapabilities、hostSkillManagement、native CLI 等接口，不能将它们都计为同一 provider 数组（见 `src/executor/executor-main.ts`、`src/executor/link-server.ts`）。

`agent_call` 应当是通用 host capability provider：父进程新增 `agents.invoke` 方法，操作为 call（有界异步等待）、submit、get、wait、send_input、cancel。目标解析、权限、深度、预算、防循环全在父进程；长等待和子任务唤醒需要运行时预研，不能占住子任务需要的唯一运行槽位。

### 目录不要新建第四个

已有三个目录加一张授权表：

| 目录 | 位置 | 用途 |
|---|---|---|
| TenantAgentDirectory | `src/chat/directory.ts:53-150` | PZone/Chat，按 pzoneAccess 过滤 |
| AgentCatalog | `src/accounts/agent-catalog.ts:16-41` | 跨租户、仅脱敏行 |
| PersonalAgentResolver | `src/accounts/personal-tools/agents.ts:15-46` | 自有 + 用户组授权的 Agent |
| account_group_agents | `src/accounts/store.ts:55-62` | 用户组对 Agent 的授权（8402f50） |

建议外部 Agent 成为 `AgentDefinition.kind` 的第三个取值 `a2a`（现在是 `local | qca`，`src/domain.ts:102`），字段为 card URL、凭据引用（CredentialStore）、允许的远端 skills。复用 PersonalAgentResolver 的自有/用户组授权规则，但不能原样接入：AgentCatalog 当前过滤 local，配置校验要求本地模型字段，`agent-run.ts` 也拒绝非 local。需要按 kind 校验、扩展目录类型信息，并在本地 run 构建前分派调用适配器。每次调用重新确认被调 Agent 在发起人可用集合内。

### 不要在第一版做统一任务存储

编码任务在 workspace-store（`coding_tasks`），个人任务在 control-store（`personal_requests`），聊天 run 在 chat store（`chat_runs` / `chat_chains`），三套状态机。保留这些存储，新增 `agent_calls` 调用关系、`agent_messages` 消息与投递记录、产物版本与授权索引。调用关系使用带类型的任务引用，首版只支持个人任务和远端 A2A 任务。原来的“一张边表足够”仅覆盖调用通路，不能满足消息与证据生命周期。

### 遗漏项

1. **被调方的身份与资源归属。** 2026-10-08 插件边界文档 §3 已定："个人帐号按当前任务的发起人解析；共享 Agent 不继承创建者的个人帐号"。本地子任务延续发起人 userId，但按目标 Agent、本次任务与当前权限重新解析帐号并签发知识 grant（`src/knowledge/personal-knowledge.ts`），不是自动复制父权限。外部 API 客户端必须绑定帐号，其目标/任务/产物范围还要与帐号权限求交；固定资源也受目标定义与当前授权检查。两个 client 绑定同一帐号，不表示能互相读取任务与文件。
2. **被调方的提问归谁答。** 被调方的 `ask_user_question` 让 run 挂起为 waiting_user（`src/runtime/runtime-host.ts` 的 `isHostInputWait` 与 `run.suspended` 分支）。在调用方那里这是 input-required，但由调用方的模型先答还是直接上抛给人，要定。
3. **写操作审批。** `caller_exact` 类动作只能在 Console 由人决定（`src/accounts/personal-tools/parent-port.ts` pre 阶段；`POST /personal-tasks/:id/approvals/:approvalId`）。外部调用时映射为 AUTH_REQUIRED，由绑定帐号的人去 Console 批。
4. **取消传播。** 父任务取消要停止派生并向已知子任务发取消请求，记录确认、拒绝或未知；对任意外部 Agent 不能保证全链停止。现有 QCA 心跳取消在 `parentRuntimeRunId === ""` 时返回（`src/coding/task-execution-coordinator.ts:241`），这是已有问题，不作为首版迁移 QCA 的前提。
5. **幂等。** A2A 允许但不强制按 messageId 实现 SendMessage 幂等。本地入站按 client、目标和 messageId 去重；出站首次响应丢失且没有 taskId 时为未知提交，不能盲目重发。收到 taskId 后才可以 GetTask 对账。
6. **会话对应。** A2A contextId 按认证 client 和发布目标隔离映射到私有会话；父子运行使用不同 key，同一会话仅允许一个 live run。已终态任务的返工新建任务并关联旧任务，不能用 send_input 恢复终态执行。
7. **消息与产物。** RunEventLog 有保留期，且没有调用消息关联或文件授权模型。首版需要独立消息记录与受管产物存储、不可变版本、来源、引用、访问授权和清理规则；重启恢复这些记录不等于恢复模型执行栈。

### 过度设计

推送通知 webhook（VoxLoom 多数部署没有公网 URL）、gRPC 与 REST 绑定、Agent Card 签名、Extended Card，第一版都不做。

## 2. 与现有机制的衔接

| 现有机制 | 事实 | 衔接方式 |
|---|---|---|
| QCA 委派 | intake 路由 `remote_delegate` → 后台编码任务，executorKind `qca`；无 input-required（`#outcome` 不产生 waiting）、永远后台无进度、取消失效 | 第一版不动。日后 `kind:"qca"` 变成 CallTarget 的一个适配器。不先抽通用委派层 |
| Workbench 转交 | 一次性、fire-and-forget，源 inbox 完成，结果靠 `#echoWorkbenchPeer` 写回（`dispatcher.ts:1801-1835`）；只有操作者可转交，防循环靠发送者身份 | 不动。有了原语后可改成同步 call，不是第一版 |
| Room @agent | 消息语义，chat run 隔离无工具（`chatIsolation: true`）；已有链限制：每链 12 run、每 Agent 3 次、不自转、256 KiB 上下文上限（`src/chat/store.ts:385,451-469`） | 保留消息语义。借鉴预算思路，按个人调用图重新定义限制，不宣称外部对端执行同一限制 |
| executor/coding | 两个 run 宇宙：会话与编码任务在 Dispatcher + RuntimeHost 进程内；个人任务走 executor link（HMAC 握手、长度帧、信用窗口流） | 第一版只做个人任务宇宙，它已有事件流、提问回复、审批、grant、宿主能力 |
| 授权确认 | 账号 pin 按 generation、admission/caller_exact 两类、Console 决定、600 s TTL | 原样复用。`PersonalRequestSource.provider` 需新增 `agent` 与 `a2a` 取值（现为 `web | dingtalk | routine`，`model.ts:95-101`） |
| run-event 流 | 已实现：`UserRunEvent`（status/stage/body.*/question/terminal，`run-events/model.ts`）、执行器 `RunEventSender` 带确认重传、父进程 `RunEventLog` JSONL、`GET /personal-tasks/:id/events` 分页。SSE 未做 | A2A 服务端读 RunEventLog 翻译成 A2A 事件，占 2026-10-06 评估里 E6 的位置 |

### run-event 到 A2A 的映射（只翻译，不新起一套）

| UserRunEvent | A2A |
|---|---|
| status received / running | TASK_STATE_SUBMITTED / WORKING |
| status waiting_input + question | INPUT_REQUIRED，status.message 为问题文本 |
| status waiting_approval / waiting_account | AUTH_REQUIRED，固定文案；审批在 Console 带外完成（规范允许带外） |
| stage | WORKING 的 TaskStatusUpdateEvent，DataPart 带阶段码 |
| body.commit | TaskArtifactUpdateEvent，artifactId = outputId，lastChunk = true |
| 已提交结构化/文件产物 | Artifact parts，经版本映射、对外可见范围和下载授权检查；这需要新增产物服务 |
| body.delta / body.reset | 第一版不对外发。A2A 没有撤回语义，候选正文发出去收不回，和"群不给正文增量"同一条理由 |
| terminal completed / failed / cancelled / not_started | COMPLETED / FAILED / CANCELED / REJECTED |
| terminal stream_lost / partial | FAILED 加原因码 |

反方向（本地调外部）：被调方进度进调用方自己的事件流时，只投影成一个白名单 stage 码（如 `delegate_working`，固定文案），被调方正文只作为工具结果回到调用方的 loop，不进调用方的用户正文。

## 3. 协议选型

A2A 1.0 规范（https://a2a-protocol.org/v1.0.0/specification/）核对结果：

- JSON-RPC 方法名为 PascalCase：SendMessage、SendStreamingMessage、GetTask、ListTasks、CancelTask、SubscribeToTask、Create/Get/List/DeleteTaskPushNotificationConfig、GetExtendedAgentCard。
- 流式响应 `Content-Type: text/event-stream`，每条 `data:` 是一个 JSON-RPC response，result 为 StreamResponse（task / message / statusUpdate / artifactUpdate 之一）。
- 版本走 `A2A-Version` 头；空头按 0.3 处理，不支持的版本返回 VersionNotSupportedError。
- Card 在 `/.well-known/agent-card.json`；`supportedInterfaces` 有序列表，每项 url / protocolBinding / protocolVersion。多绑定必须功能一致。
- 状态 `TASK_STATE_*`：SUBMITTED、WORKING、COMPLETED、FAILED、CANCELED、INPUT_REQUIRED、REJECTED、AUTH_REQUIRED。
- 0.3 → 1.0：`kind` 判别字段删除，Part 用成员名区分（text / raw / url / data + mediaType），`status-update` → `statusUpdate` 包装，Extended Card 字段移入 capabilities。
- 错误码 -32001 到 -32009（TaskNotFound、TaskNotCancelable、PushNotificationNotSupported、UnsupportedOperation、ContentTypeNotSupported、InvalidAgentResponse、ExtendedAgentCardNotConfigured、ExtensionSupportRequired、VersionNotSupported）。
- SendMessage 幂等可选；任务持久化实现、全局调用深度、防循环由宿主负责。
- Part 支持 text / data / raw / url；raw 在 JSON 中为 base64。文件托管、下载认证与版本保留需要双方另有可执行约定，A2A 不提供共享文件系统。
- SendMessage 可直接返回 Message，也可返回 Task；出站适配器必须处理两种结果。
- SubscribeToTask 从当前 Task 快照开始，无标准恢复游标；终态任务用 GetTask。CancelTask 为尽力取消，不能保证成功。

0.3 使用 `message/send`、带 `kind` 等不同字段。出站兼容需求进入预研支持矩阵，不能只按 1.0 类型假定对端兼容。

第一版只声明 JSON-RPC + SSE 一个绑定。

**SDK。** `@a2a-js/sdk` 是官方实现。VoxLoom 使用 `Bun.serve` 和已有任务存储；预研应同时检查 SDK 客户端、服务端通用 handler、自定义存储接口、SSE 与单文件打包，记录精确版本及可选依赖。原先“服务端必须手写、SDK 一定重复存储”的结论缺少实测，应改为优先复用可组合部分，再确定必要的 Bun 适配范围。

## 4. 第一版切片

下表保留调用通路的依赖关系；消息、产物、任务界面、非 VoxLoom 互操作已扩充为新设计 §10 的 P0–P5，不能把下表单独当作完整实施计划或工期承诺。

| 片 | 内容 | 验收 | 工作量 |
|---|---|---|---|
| S0 预研 | Bun SDK、独立参考对端、身份、等待/唤醒和文件交接 | streaming、直接 Message、任务、文件与提问往返 | P0 后重估 |
| S1 本地调本地 | host provider、调用/消息记录、子任务、重新授权、预算与产物服务 | A 调 B 后继续；去重、补采、问题关联、证据可读；重启中断可见 | P0 后重估 |
| S2 本地调外部 | a2a 配置校验与目录分派、凭据、客户端、文件传递 | 已知 taskId 可查询；未知提交不重发；非 VoxLoom 对端互通；0.3 按支持矩阵验收 | P0 后重估 |
| S3 外部调本地 | 独立认证路由；SendMessage / SendStreamingMessage / GetTask / ListTasks / CancelTask / SubscribeToTask；消息/产物与 run-event 投影 | client/目标隔离、问题回复、AUTH_REQUIRED 审批；断线后快照对账；无候选正文泄漏 | P0 后重估 |
| S4 闭环 | PM 驱动诊断、采集和报告，混合本地及外部角色 | 证据版本可查；受控域预算有效；外部拒绝/未知取消诚实展示，不承诺任意对端全链停止 | P0 后重估 |

PersonalHttp 只接受 session cookie 且拒绝任何 Authorization 头（`src/accounts/personal-tools/http.ts:272`），所以 S3 必须是独立监听或独立路由组，不能挂在它下面。

## 设计建议与已确认需求

用户已确认双向调用、经鉴权执行任务、PM 驱动专业角色，以及消息和产物管理的重要性。以下技术选择仍是供评审的建议，详细定义见新设计。

1. 第一版只做个人任务宇宙，会话、编码任务、Room、Workbench 后置。（建议）
2. 外部调用者必须绑定到一个 VoxLoom 帐号，被调 Agent 的个人工具按该帐号解析；不支持匿名调用。（建议）
3. 被调方提问先交给调用方模型回答，预算内；调用方可上抛为自己的 question。（建议）
4. 对外流发布 status、stage、已提交正文、授权产物和 terminal，不发候选正文增量。（建议）
5. SDK 的客户端、服务端 handler 与现有存储适配一起做 Bun 预研，再决定复用范围。（建议）
6. 只做 JSON-RPC + SSE；不做推送通知、gRPC、REST、Card 签名。（建议）
7. 默认限制：根深度 0、子调用深度最多 2、每任务子调用 3、每链 12 个任务含根；继承绝对截止时间，回复和审批不能延长祖先预算；仅保证受控调用图。（建议）
8. 外部目标做成 `AgentDefinition.kind: "a2a"`，而不是独立的连接表。（建议）
9. 每个 Agent 一个发布开关，默认不发布。（建议）
10. 外部调用触发的写操作走 AUTH_REQUIRED 由绑定帐号在 Console 审批，而不是直接拒绝外部写。（建议）
11. QCA 第一版不动，不先抽通用委派层。这与讨论中的建议相反。（建议）
12. 首版包含持久消息、产物版本/授权/引用、最小任务界面，并以真实诊断与独立对端验证价值。（建议范围，依据用户新增需求）

## 受 662dac9 → 3dc5950 新提交影响的判断

- **run-event 流已落地**（`run-events/*`、link 方法 `run.events`、JSONL 日志、分页读取、`personalRunEventStreaming` 设置）：所以"A2A 服务端是读者兼翻译器、占 E6 位置"成立；基于 b88853d 文档"未实现"状态的判断已过期。
- **agent-core 0.1.9 的 `run.output.progress`**（bbb9b51、4a213e0）引入 `progressed` 这个中间沉降状态，它不产生用户事件（`run-events/projection.ts` 把 progress 映射为空），对外只发 `body.commit` 的决定因此更简单，也更有必要。
- **native CLI 桥接**（c5874b8）确认"父进程把关、执行器零特权"的模式，`agent_call` 照抄；`VOXLOOM_NATIVE_CLI_FELL_THROUGH` 递归守卫和"执行开始后绝不重放"的规则（`NATIVE_CLI_FALLTHROUGH_ERRORS` 注释）是调用链防循环与去重的先例。
- **按任务签发的知识 grant**（d1a82ba，`preparePersonalKnowledge` / `prepareExecutorKnowledge`）可复用，但子任务仍需按目标和当前权限重新签发。身份延续不等于权限或文件自动继承，产物交接还需单独的授权与读取机制。
- **插件边界文档**（3dc5950）明确"执行器与传输契约不应继续写死 a1 / dws / gh 名单"，`agent_call` 必须是通用 CallTarget 接口，不能再多一个按提供方分叉的路径。

## 非目标

不改 QCA 执行器；不改 Workbench 转交与 Room relay 语义；不合并三套任务存储；不做执行恢复；不输出思考与工具载荷给外部调用者。
