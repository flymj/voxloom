---
status: evaluation-pending-user-decisions
date: 2026-10-08
baseline: 3dc5950
relates-to: 2026-10-06-agent-run-event-stream-evaluation.md (E6), 2026-10-08-personal-resource-plugins-design.md (§3, §6), 2026-10-07-account-personal-resource-ownership-design.md
implementation-status: not-implemented
review: 对用户与 Codex 关于 A2A 支持的讨论做的代码评审；只评审、不改产品代码
---

# 给 VoxLoom 加 A2A 支持：基于代码的方向、衔接、协议与切片评审

两个动机：1）Agent 之间开始互相调用；2）让其它 Agent 能通过 A2A 接入，不只是 VoxLoom 自己的 Agent。

本文基于 3dc5950 的代码。文中 file:line 以该提交为准。

## 结论

方向对，但讨论里的拆分把重心放错了一层。代码里今天没有任何"A 在运行中调用 B、拿到结果后继续"的原语：

- QCA 委派是 intake 模型在运行前路由成后台编码任务（`src/dispatch/intake-router.ts:371-426`，`src/coding/task-service.ts:571-720`）。
- Workbench 转交在 `Dispatcher.#delegateWorkbench` 里直接完成源 inbox，发起方的运行根本不开始（`src/dispatch/dispatcher.ts:1763-1799`）。
- Room 里的 @ 是平台把已完成 run 的输出再路由成新 run（`src/chat/coordinator.ts:51-66`，`src/chat/store.ts:443-474`）。

所以动机 1 的核心不是 A2A，而是一个父进程把关的"调用其它 Agent"宿主能力；A2A 只是这个能力的一种目标适配器，动机 2 的入口是它的反方向。建议第一版先在个人任务链路上做这个原语，然后两头各接一个 A2A 适配器，不要先抽"通用委派层"去改 QCA。协议用 A2A 1.0 JSON-RPC + SSE 单一绑定，官方 SDK 只考虑客户端和类型，服务端手写在 Bun.serve 上。三条链路合计约 14 到 21 人天。

受新提交影响最大的判断：run-event 流已经实现（`src/accounts/personal-tools/run-events/*`、link 方法 `run.events`、JSONL 日志、分页读取），2026-10-06 评估文档里的"未实现"已过期。A2A 服务端应当是 RunEventLog 的读者和翻译器，不是新的生产者。

## 1. 方向与拆分

四个支柱里，"运行中的调用能力"和"调用链与权限"是对的且是新东西；"统一 Agent 目录"和"双向接口进同一套任务管理"有过度设计风险。

### 调用原语放哪

执行器是独立低权限进程，所有特权能力都经 link 回父进程：machines、self、skills、nativeCli 都是 `hostCapabilities` 里的 provider，再由父进程判定身份与权限（`src/executor/executor-main.ts:284-301`、`:636`；`PARENT_METHODS` 在 `src/executor/link-server.ts:56-64`）。

`agent_call` 应当是第 5 个同类 provider：父进程新增 `agents.invoke` 方法，操作为 call（同步等结果、带截止时间）、submit、get、send_input、cancel。目标解析、权限、深度、预算、防循环全在父进程。

### 目录不要新建第四个

已有三个目录加一张授权表：

| 目录 | 位置 | 用途 |
|---|---|---|
| TenantAgentDirectory | `src/chat/directory.ts:53-150` | PZone/Chat，按 pzoneAccess 过滤 |
| AgentCatalog | `src/accounts/agent-catalog.ts:16-41` | 跨租户、仅脱敏行 |
| PersonalAgentResolver | `src/accounts/personal-tools/agents.ts:15-46` | 自有 + 用户组授权的 Agent |
| account_group_agents | `src/accounts/store.ts:55-62` | 用户组对 Agent 的授权（8402f50） |

外部 Agent 应当是 `AgentDefinition.kind` 的第三个取值 `a2a`（现在是 `local | qca`，`src/domain.ts:102`，校验在 `:177-232`），字段为 card URL、凭据引用（CredentialStore）、允许的 skills，由 PersonalAgentResolver 原样解析。"每次调用独立检查权限"直接从现有解析器得到：被调 Agent 必须在发起人可用集合里。

### 不要在第一版做统一任务存储

编码任务在 workspace-store（`coding_tasks`），个人任务在 control-store（`personal_requests`），聊天 run 在 chat store（`chat_runs` / `chat_chains`），三套状态机。第一版只需一张 `agent_calls` 边表：callId、chainId、父任务、子任务、调用方/被调方 Agent、发起人、深度、状态、时间。它指向任意一种 run，而不是合并它们。

### 遗漏项

1. **被调方的身份与资源归属。** 2026-10-08 插件边界文档 §3 已定："个人帐号按当前任务的发起人解析；共享 Agent 不继承创建者的个人帐号"。本地调本地时子任务用同一发起人 userId，a1/dws/gh 帐号和知识 grant（`src/knowledge/personal-knowledge.ts`）自动按发起人签发。外部调本地时没有 VoxLoom 用户，必须把 API 客户端绑定到一个帐号，被调 Agent 的个人工具按这个绑定帐号解析，否则只有 Agent 固定资源（capabilityPacks、skills、knowloomKbs）。讨论里"经授权后可用目标 Agent 已有工具"要精确到这一步。
2. **被调方的提问归谁答。** 被调方的 `ask_user_question` 让 run 挂起为 waiting_user（`src/runtime/runtime-host.ts` 的 `isHostInputWait` 与 `run.suspended` 分支）。在调用方那里这是 input-required，但由调用方的模型先答还是直接上抛给人，要定。
3. **写操作审批。** `caller_exact` 类动作只能在 Console 由人决定（`src/accounts/personal-tools/parent-port.ts` pre 阶段；`POST /personal-tasks/:id/approvals/:approvalId`）。外部调用时映射为 AUTH_REQUIRED，由绑定帐号的人去 Console 批。
4. **取消传播。** 父任务取消要级联子任务。现有 QCA 路径有个反例：`observeCancellation` 在 `parentRuntimeRunId === ""` 时直接返回（`src/coding/task-execution-coordinator.ts:241`），QCA 任务永远是空，所以 `QcaTaskExecutor.cancel` 从未被心跳路径调用过。
5. **幂等。** A2A 1.0 没规定 SendMessage 重复提交的语义，要用 messageId 去重，沿用现有 clientRequestId 模式。
6. **会话对应。** A2A `contextId` 对应 VoxLoom 的持久私有会话 key（`dispatchParams.session.key`），多轮调用同一个被调方时复用。

### 过度设计

推送通知 webhook（VoxLoom 多数部署没有公网 URL）、gRPC 与 REST 绑定、Agent Card 签名、Extended Card，第一版都不做。

## 2. 与现有机制的衔接

| 现有机制 | 事实 | 衔接方式 |
|---|---|---|
| QCA 委派 | intake 路由 `remote_delegate` → 后台编码任务，executorKind `qca`；无 input-required（`#outcome` 不产生 waiting）、永远后台无进度、取消失效 | 第一版不动。日后 `kind:"qca"` 变成 CallTarget 的一个适配器。不先抽通用委派层 |
| Workbench 转交 | 一次性、fire-and-forget，源 inbox 完成，结果靠 `#echoWorkbenchPeer` 写回（`dispatcher.ts:1801-1835`）；只有操作者可转交，防循环靠发送者身份 | 不动。有了原语后可改成同步 call，不是第一版 |
| Room @agent | 消息语义，chat run 隔离无工具（`chatIsolation: true`）；已有链限制：每链 12 run、每 Agent 3 次、不自转、256 KiB 上下文上限（`src/chat/store.ts:385,451-469`） | 保留消息语义。链限制的规则直接搬到 `agent_calls` |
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
- 幂等、任务持久化、调用链深度、防循环：规范均未规定。

存量 Agent 很多还是 0.3（`message/send`、带 `kind`），作为客户端要能对 0.3 服务端。

第一版只声明 JSON-RPC + SSE 一个绑定。

**SDK。** `@a2a-js/sdk` 是官方实现，支持 1.0 并带 0.3 兼容层，目标 Node 20+，服务端依赖可选的 express，gRPC 可选。VoxLoom 只有 4 个运行依赖、HTTP 是裸 `Bun.serve`、每个边界都有严格 zod 校验和固定错误码、已手写过 MCP JSON-RPC（`src/web/access-server.ts`）和 SSE 解析器（`src/qca/wire.ts:239`）。建议：客户端和类型用 SDK（它处理 0.3/1.0 翻译和 SSE），先花半天验证在 Bun 下能跑且不拖进 express/grpc；服务端手写，第一版只有 6 个方法，SDK 的 DefaultRequestHandler 和 TaskStore 会和我们自己的任务存储重复。

## 4. 第一版切片

| 片 | 内容 | 验收 | 工作量 |
|---|---|---|---|
| S0 预研 | SDK 在 Bun 下的可用性；搭一个参考 A2A 对端；定身份模型 | SDK 客户端对参考服务端完成一次 streaming 往返 | 0.5–1 天 |
| S1 本地调本地 | `agent_call` 宿主能力 + 父进程 `agents.invoke`；`agent_calls` 表；子任务为同发起人的个人任务；深度、子数（复用 `limits.maxChildAgentsPerTask`）、每链上限、不自调；子问题回传；取消级联 | A 调 B，B 结果作为工具结果回到 A 的 loop，A 完成；B 在"我的任务"里显示为子任务；A 取消则 B 取消；深度 3 被拒；B 提问时 A 收到 input_required 并可回答或上抛；A 的事件流只多一个 stage | 4–6 天 |
| S2 本地调外部 | `kind:"a2a"` 定义与最小 Console 表单；凭据入 CredentialStore；A2A 客户端适配器实现与 S1 相同的 CallTarget 接口；SendStreamingMessage 失败退 GetTask 轮询；contextId 对应子会话；Card 拉取做 https、SSRF、大小限制 | 对参考服务端跑通 S1 同一套验收；对 0.3 服务端也通；Card 不合法时明确失败 | 3–5 天 |
| S3 外部调本地 | 独立路由与 API-key 认证，`a2a_clients` 绑定帐号与可用 Agent；每个发布 Agent 一个 Card 路径；SendMessage / SendStreamingMessage / GetTask / CancelTask / SubscribeToTask；创建 provider 为 `a2a` 的个人任务；RunEventLog → A2A 事件翻译；input-required 回复进 replyTask；断线后 SubscribeToTask 从游标续 | SDK 客户端或 a2a-inspector 跑通提交、流、提问往返、取消；未授权 401、未发布 404；审批等待显示 AUTH_REQUIRED 且 Console 批准后继续；对外事件里没有 body.delta | 4–6 天 |
| S4 闭环 | 两个 VoxLoom 实例互调，A → 外部 B → B 本地调 C → 结果回到 A；跨跳深度用扩展元数据传递但本地仍独立限制（元数据不可信） | 三跳成功；超深度在第二跳被拒；中途取消 A 全链停止 | 2–3 天 |

PersonalHttp 只接受 session cookie 且拒绝任何 Authorization 头（`src/accounts/personal-tools/http.ts:272`），所以 S3 必须是独立监听或独立路由组，不能挂在它下面。

## 需要拍板的决定（括号内为默认建议）

1. 第一版只做个人任务宇宙，会话、编码任务、Room、Workbench 后置。（是）
2. 外部调用者必须绑定到一个 VoxLoom 帐号，被调 Agent 的个人工具按该帐号解析；不支持匿名调用。（是）
3. 被调方提问先交给调用方模型回答，预算内；调用方可上抛为自己的 question。（是）
4. 对外流只发 status、stage、已提交正文、terminal，不发正文增量。（是）
5. SDK 只用客户端和类型，服务端手写；Bun 预研不过就客户端也手写。（是）
6. 只做 JSON-RPC + SSE；不做推送通知、gRPC、REST、Card 签名。（是）
7. 默认限制：深度 2、每任务子调用 3、每链 12 个 run、子任务截止时间继承调用方剩余时间。（是）
8. 外部目标做成 `AgentDefinition.kind: "a2a"`，而不是独立的连接表。（是）
9. 每个 Agent 一个发布开关，默认不发布。（是）
10. 外部调用触发的写操作走 AUTH_REQUIRED 由绑定帐号在 Console 审批，而不是直接拒绝外部写。（是）
11. QCA 第一版不动，不先抽通用委派层。这与讨论中的建议相反。（是）

## 受 662dac9 → 3dc5950 新提交影响的判断

- **run-event 流已落地**（`run-events/*`、link 方法 `run.events`、JSONL 日志、分页读取、`personalRunEventStreaming` 设置）：所以"A2A 服务端是读者兼翻译器、占 E6 位置"成立；基于 b88853d 文档"未实现"状态的判断已过期。
- **agent-core 0.1.9 的 `run.output.progress`**（bbb9b51、4a213e0）引入 `progressed` 这个中间沉降状态，它不产生用户事件（`run-events/projection.ts` 把 progress 映射为空），对外只发 `body.commit` 的决定因此更简单，也更有必要。
- **native CLI 桥接**（c5874b8）确认"父进程把关、执行器零特权"的模式，`agent_call` 照抄；`VOXLOOM_NATIVE_CLI_FELL_THROUGH` 递归守卫和"执行开始后绝不重放"的规则（`NATIVE_CLI_FALLTHROUGH_ERRORS` 注释）是调用链防循环与去重的先例。
- **按任务签发的知识 grant**（d1a82ba，`preparePersonalKnowledge` / `prepareExecutorKnowledge`）说明子任务只要是同发起人的个人任务，知识与帐号权限自动继承，S1 不需要额外的资源传递。
- **插件边界文档**（3dc5950）明确"执行器与传输契约不应继续写死 a1 / dws / gh 名单"，`agent_call` 必须是通用 CallTarget 接口，不能再多一个按提供方分叉的路径。

## 非目标

不改 QCA 执行器；不改 Workbench 转交与 Room relay 语义；不合并三套任务存储；不做执行恢复；不输出思考与工具载荷给外部调用者。
