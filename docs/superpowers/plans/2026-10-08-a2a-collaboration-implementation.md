---
status: in-progress
date: 2026-10-08
design: ../specs/2026-10-08-a2a-collaboration-design.md
evaluation: ../specs/2026-10-08-a2a-support-evaluation.md
code-baseline: 4af7727
---

# A2A 协作实施计划：复审结论、S0 结果与切片

## 1. 对 4af7727 两份文档的复审结论

**可以进入实现。** 设计与 4af7727 的代码没有硬冲突；以下是必须在实现里落实的修正条款（默认改法已定，不再等待拍板）。

### 1.1 相对 a1943ef 评估的修正：对的部分

- 从"一张边表"改为调用、消息、等待、产物四类记录，并保留三套执行存储：正确。`personal_requests`（control-store v9）、`coding_tasks`、`chat_runs` 的状态机互不相通，合并代价远大于收益。
- 未知提交（submission_unknown）与"收到 taskId 才能对账"：正确，A2A 1.0 不保证 SendMessage 幂等。
- 跨平台取消只能尽力：正确。
- AgentCatalog 只列 local（`src/accounts/agent-catalog.ts:27`）、`loadTenantAgentDefinition` 拒绝非 local（`src/accounts/personal-tools/agent-run.ts:120`）、按 kind 校验（`src/domain.ts:177-232`）：都与代码一致，`kind:"a2a"` 必须在本地 run 构建之前被分派。
- SDK 结论改为"预研后决定复用范围"：正确，S0 已给出结论（见 §2）。

### 1.2 新引入的风险与默认处理

| 风险 | 代码事实 | 默认处理 |
|---|---|---|
| 等待槽：父等待占住子任务需要的唯一槽位 | 运行槽位按 request 分配（`personal_runtime_slots`，一 request 一槽），执行器同时跑多个 run，唯一性只在**同一私有会话 key**（`executor-main.ts` "One live run per session"）。父进程没有按用户的并发上限 | 子任务不带父的 session key（无 key 或独立 key）。风险关闭，不需要运行时改造 |
| 阻塞 `call` 的时长 | agent-core 的 host capability 调用没有自己的超时，只跟随取消信号（`governed-assembly.ts:2482`）；link 调用带 deadlineAt；父任务 wall clock 默认 300 s（`agent-run.ts:127`），`replyTask` 会重置它 | `call/wait` 的等待上限 = min(请求值, 600 s, 父剩余时间 − 5 s)。链有绝对截止时间（根任务 deadline）存入 `agent_calls`，子任务 wall clock 取 min(定义值, 链剩余)。父 Agent 的 `maxTaskRuntimeSeconds` 需要调大才能承载多级调用，这是配置约束，写进验收 |
| 投影水位保护源日志 | `RunEventLog.prune` 只按 30 天 / 每用户 500 个终态任务清理，没有保留钩子 | S3 加 `retain(taskId)` 钩子：A2A 投影水位未到终态的任务不清理。S1 不需要（子任务结果直接由父进程 `#persistAndRetire` 回调写入 `agent_calls`，不经日志投影） |
| 子问题归谁答 | 子任务 waiting_user 由 `#execute` 写 `question` 事件并 park | 子问题进入 `agent_calls.state = input_required` 并唤醒父的 waiter；父模型用 `send_input` 回答（走 `replyTask`），答不了再向用户提问 |
| 外部调用方身份 | `PersonalHttp.#user` 只接受 cookie，拒绝 Authorization（`http.ts:272`） | S3 独立路由组 + `a2a_clients` 表；去重键 = (client, 发布目标, messageId) |
| 入站内容契约 | `replyTask` 只接受 ≤ 4000 字文本 | S1 子任务消息用文本；结构化 data 与产物引用在 S4 扩展 |
| 父先结束、子还活着 | 无现有机制 | S1 默认：父终态时对仍活跃子任务发取消（尽力），waiter 失效，记录 `cancel_requested`；界面保留子任务 |

### 1.3 与现有代码的衔接点（无冲突）

| 位置 | 衔接 |
|---|---|
| control-store（v9，`PRAGMA user_version`） | v10 追加 `agent_calls / agent_messages / agent_waiters / agent_artifacts`，纯增量迁移，与 v8→v9 的 `PERSONAL_SCHEDULE_SCHEMA` 同样做法；子存储类 `PersonalCollaborationStore` 共用同一 `Database` |
| run-events | 不新增生产者；S3 的 A2A 服务端读 `RunEventLog`。`UserRunEvent` 不变 |
| channel-ledger | 不改。渠道任务不是首版入口 |
| media/inbound-file-store | S4 复用其路径/symlink/哈希校验写受管产物存储；S1 只建 `agent_artifacts` 表 |
| host capability / parent-port | `agent_call` 作为第 3 个 `hostCapabilities` provider（与 machines、self 同 subject，grants 合并），link 新增 `agents.invoke`，照 `self.invoke` 的注册与 RunEntry 模式 |
| PersonalAgentResolver | `list(userId)` 即 `agent_call.list` 的来源；目标必须在发起人可用集合内才可调用 |
| AgentDefinition.kind | S1 只调 `local`；S2 加 `a2a` 取值并在 `#admitAndStart` 之前分派 |
| `PersonalRequestSource.provider` | 增加 `agent`（S1）与 `a2a`（S3）；同步 `control-validation.ts:115`、`self-protocol.ts:76`、`self-context.ts`、`http-contract.ts:238`、`agent-run.ts` 的回传说明 |

## 2. S0 结果（2026-10-08）

- `@a2a-js/sdk@1.3.0`：`bun add` 成功，只带入 1 个运行依赖（`jose`）。express / gRPC / kysely 等均为可选 peer，不装也能用。
- 服务端：`DefaultRequestHandler + InMemoryTaskStore + JsonRpcTransportHandler` 直接挂在裸 `Bun.serve` 上可用，不需要 express；流式响应就是把 handler 返回的 AsyncGenerator 逐条写成 `data: <json>\n\n`。版本校验用 SDK 的 `validateVersion`。
- 客户端：`new ClientFactory().createFromUrl(base)` 完成 Card 发现与 JSON-RPC 传输选择；`sendMessage`（直接 Message 与 Task 两种结果）、`sendMessageStream`（task → statusUpdate → artifactUpdate → statusUpdate）、input-required 后用同 taskId/contextId 续问得到 COMPLETED、`getTask`、`cancelTask`（CANCELED）全部通过。
- 线上 JSON 形态确认为 1.0：`status.state: "TASK_STATE_COMPLETED"`、`parts: [{text}]`、`role: "ROLE_USER"`；SDK 内部 TS 类型是 proto 风格（`$case` 联合、数值枚举），序列化由 SDK 完成。错误码 `-32001 TaskNotFound` 带 `google.rpc.ErrorInfo` 数据。
- 结论：S2 客户端与类型直接用 SDK；S3 服务端优先用 SDK 的 `JsonRpcTransportHandler + DefaultRequestHandler`，由 VoxLoom 实现 `TaskStore`（映射个人任务与 `agent_calls`）和 `AgentExecutor`（创建个人任务并把 `RunEventLog` 投影推进 `ExecutionEventBus`）；只有实测不适配时才手写路由层。
- 非 VoxLoom 参考对端：S0 用 SDK 的 `InMemoryTaskStore` + 自写 `AgentExecutor` 作为参考服务端；S4 换成 a2a-samples 的 sample-agent 并记录版本。
- 探测脚本不进仓库（scratchpad）；仓库在 S2 才加依赖。

## 3. 切片顺序

| 片 | 内容 | 完成标准 |
|---|---|---|
| S0 | 复审、SDK/Bun 探测、本计划、协议契约 `agent-call-protocol.ts` | 本文档提交（b5b71b4） |
| S1 | 本地调本地：`PersonalCollaborationStore`（v10）、`agent_call` 宿主能力、link `agents.invoke`、父进程协调器、子任务 provider `agent`、等待/唤醒、取消级联、任务视图 `collaboration` 字段 | **已完成**（ddd3a58 基础层 + 后续协调器提交）。`tests/agent-call-local.test.ts` 覆盖 §4.3 的 10 条；执行器链路由 `tests/executor-link-server.test.ts` 的 agents.invoke 往返与类型检查覆盖，真实执行器子进程的端到端在本环境不可跑（provider skills bundle 缺失，见测试基线） |

S1 实现中确认的事实：

- agent-core 的 host capability JSON schema 校验器不支持 `format: "uuid"`，注册时报 `unknown format`；参数 schema 改用显式正则。
- Runtime 会把模型的 tool call id 重写为 `native:<run>:<round>:<idx>:<id>`，脚本化模型无法在两轮里重复同一 id，所以入口去重（同 toolCallId 不建第二个子任务）在 port 层用真实存储验证，其余 9 条经真实 in-process RuntimeHost 验证。
- 子任务结束或提问可能早于 `bindChild` 落库（子任务在入场同步阶段就失败），协调器用有界缓冲在绑定后重放，避免调用卡在 running。
- `send_input` 受 `replyTask` 的 4000 字上限约束；父任务结束时对仍活跃子任务尽力取消；取消给子任务 2 秒确认窗口，超时按 cancelled 记账。
- 演练模式（rehearsal）不接 agent_call。
| S2 | `kind:"a2a"` 定义与校验、CallTarget 适配器、SDK 客户端、Card 拉取限制、未知提交 | **已完成**。`tests/agent-call-a2a.test.ts` 对测试内的 SDK 参考服务端跑通：完成、input-required 续问、取消、直接 Message、bearer 有/无令牌、不可达 Card、非回环 http 拒绝、无流式能力时轮询。registry v58，Console 支持外部 A2A Agent 的 Card URL、认证方式与写入式令牌 |

S2 实现中确认的事实：

- `@a2a-js/sdk@1.3.0` 已加入依赖（只带入 `jose`）；`bun install --frozen-lockfile` 通过。
- 出站只把 bearer 发给 Card 同源的请求，拒绝重定向，Card 与 RPC 端点都受 URL 策略约束（https，或开启 `VOXLOOM_A2A_ALLOW_INSECURE_LOOPBACK=1` 时的回环 http）。尚未做私网/链路本地地址的 SSRF 过滤。
- 适配器的会话状态（client、远端 taskId）只在内存：父进程重启后对在途 a2a 调用的 `send_input` 记为 `child_reply_failed`，`cancel` 无效。把 Card URL 持久化到调用行是后续改进。
- 多账号模式下令牌由所有者的 worker 写进租户凭据库（`users/<owner>/credentials.json`），父进程按所有者读取该文件，单进程部署回退平台凭据库。
- 服务端没有校验 `qca:remote` / `a2a:remote` 模型哨兵值，只有 Console 客户端校验，沿用现状。
- 任务视图 zod schema 曾缺 `collaboration` 字段（S1 遗漏，导致任务页 503），本片补齐。
| S3 | 入站：独立路由、a2a 作用域访问 Key、六个方法、RunEventLog 投影、`prune` 保留钩子 | **已完成**。`tests/agent-a2a-inbound.test.ts` 用 SDK 客户端经真实 HTTP/SSE 跑通：公开 Card、401/403/404/415、流式 SUBMITTED→WORKING→artifact→COMPLETED 且无候选正文、input-required 续问、取消、客户端隔离（GetTask/ListTasks/Subscribe/Cancel）、同 messageId 重放、AUTH_REQUIRED 审批后完成、SubscribeToTask 快照+后续事件、保留钩子 |

S3 实现中确认的事实：

- 外部调用方身份 = 用户访问 Key 的新作用域 `a2a`（`account_access_tokens.scope IN ('chat','a2a')`，`agents_json` 绑定可调用的已发布本地 Agent），不另建 `a2a_clients` 表；由 Key 所有者在"我的帐号 → 访问 Key"签发。
- 发布开关 `AgentDefinition.a2aPublished`（registry v59），只允许 `kind:"local"`；Card 路径 `/a2a/agents/<agentId>/.well-known/agent-card.json` 公开，JSON-RPC 端点 `/a2a/agents/<agentId>` 要求 Bearer。
- 入站服务端复用 SDK 的 `DefaultRequestHandler + JsonRpcTransportHandler`，VoxLoom 提供按 Key 隔离的 TaskStore（control-store v11 `a2a_inbound_tasks`，含投影水位 `projected_read_seq` / `terminal_projected`）和跟随 RunEventLog 的 AgentExecutor；`RunEventLog.prune` 新增 retain 钩子，终态投影完成前不清理。
- 客户端断开后服务端继续消费流（SDK 只在有消费者时保存任务状态），每 5 秒发 SSE 注释保活。
- 已知局限：进程重启后未投影完的入站任务不自动续跟随（只保留日志 31 天）；所有者在 Console 回答了被 A2A 挂起的问题时不会投影到 A2A 任务；续问消息不按 messageId 去重。
| S4-A | 本地产物：受管存储、不可变版本与授权、`agent_artifacts.*` 宿主能力、调用消息带 `data` 与产物引用 | **已完成**。`tests/artifact-store.test.ts`、`tests/agent-artifacts-local.test.ts`、`tests/agent-artifact-capability.test.ts` 覆盖发布/列举/描述/读取、哈希与大小校验、每任务与每链配额、supersedes/derived、按版本按任务授权、父子交接、过期清理 |
| S4-B | A2A 产物交换：入站把文件产物作为短时下载链接交付，出站导入远端 raw/url 产物 | **已完成**。入站：任务发布的每个版本作为 artifactUpdate 出站一次（文本 → text part，JSON → data part，文件 → 一小时有效的 `/a2a/artifacts/<token>` url part，metadata 带 revision/sha256/来源）；下载路由凭 token 本身授权，撤销后 404。出站：远端 text/data/raw 产物导入为 origin external 的本地版本并授予调用方可读，url 只在 https（或回环）且与 Card 同源时导入；不能导入的记为 external_reference。`artifacts` 参数可把 text/json 版本转发给 A2A 目标 |
| S4-C | PM 驱动 hang 诊断四角色验收场景；手写（非 SDK）A2A 对端双向互操作 | **已完成**。`tests/a2a-pm-scenario.test.ts`：PM→Diag→Collect×2（补采）→Report，证据引用可解析，第 4 次子调用被预算拒绝，返工为新调用且报告版本 supersedes；`tests/a2a-handrolled-peer.test.ts`：不用 SDK 的手写 1.0 服务端（流式/直接 Message/续问/取消/无流式轮询）与手写客户端（原始 JSON-RPC + SSE 解析）双向互通 |

S4-B / S4-C 实现中确认的事实：

- control-store v13：`a2a_artifact_links`（只存 token 摘要）、`a2a_inbound_tasks.projected_revisions_json`、`agent_calls.external_refs_json`。
- 入站端点接受 text 与 data part（data 渲染为 JSON 代码块进任务输入，上限 64 KiB），raw/url 文件不作为输入；本任务从其它对端导入的产物不会再对外转发。
- 外部引用（未导入的远端产物）在调用状态里用确定性生成的 uuid 形状 id 占位并标 `external_reference: true`，通过 `agent_artifacts` 读取会得到 not_found；对端返回的答案文本产物也会被存成一个文本版本。
- PM 不能直接读孙任务的原始证据：子任务只把自己发布的产物交回父任务（设计 §6.3），诊断 Agent 需要重新发布证据包供上游引用；跨任务 supersede 被拒，改用 derived_from。
- 四角色流程记录到的开销（脚本化模型）：模型请求 PM/Diag/Collect/Report = 7/7/5/4，工具调用 18 次，产物 6 个；含一次返工为 8/7/5/8、22 次、7 个。
- 手写对端互操作覆盖 SendMessage / SendStreamingMessage / GetTask / CancelTask；SubscribeToTask 与 ListTasks 的原始 wire 校验未覆盖。

S4-A 实现中确认的事实：

- control-store v12：`agent_artifacts` 加 `description`，新增 `agent_artifact_grants`（revision × 任务，permission read，来源 producer / call_input / call_result / manual）。
- 文件内容在 `<platformRoot>/artifacts/<userId>/<revisionId>`，暂存写入 + fsync + 原子改名，哈希与大小在落盘前校验；文件在 link 上以 base64 内联传输，上限 8 MiB（一帧 32 MiB 内）；文本/JSON 内联上限 64 KiB；每任务 64 个版本；每链 256 MiB。
- 模型相对路径以 Runtime 根目录解析：只读运行是 `workspaces/<kind>/<leaf>/runtime-root`，写运行是该目录本身；执行器与 in-process 路径都按此解析产物文件。
- `supersedes_revision_id` 只能指向自己产出的版本；引用别人证据用 `derived_from_revision_id`（需可读）。
- 子任务对交接产物的读授权在 `bindChild` 之后写入（子任务 requestId 此时才存在），早于子任务首轮模型调用；完全无竞态需要 `startChild` 接受预分配的 requestId，留作后续。
- `artifacts` 参数暂不允许用于 A2A 目标（本地产物不外发，S4-B 处理）；`data` 对两类目标都渲染进输入。

## 4. S1 文件级规格

### 4.1 新文件

- `src/accounts/personal-tools/agent-call-protocol.ts`（已提交）：操作、状态、错误码、限额、参数/结果 zod 契约、`AgentCallExecutionPort`、模型说明文案。
- `src/accounts/personal-tools/collaboration-store.ts`：`PERSONAL_COLLABORATION_SCHEMA`（四张表）与 `PersonalCollaborationStore`（共用 control-store 的 `Database`）。
  - `agent_calls`：call_id、chain_id、user_id、parent_request_id、parent_tool_call_id、child_kind(`personal|a2a`)、child_request_id、remote_task_id、remote_context_id、caller/target 的 owner_account_id 与 agent_id、depth、path_json（根到本调用的目标 agent 列表）、state、reason、result_text、question、deadline_at、created_at、updated_at；`UNIQUE(parent_request_id, parent_tool_call_id)` 是入口去重键。
  - `agent_messages`：message_id、call_id、user_id、protocol_message_id、direction(`to_child|from_child`)、purpose(`request|question|reply|result|rework|cancel`)、reply_to_message_id、text、seq、created_at。
  - `agent_waiters`：waiter_id、call_id、parent_request_id、parent_run_round、tool_call_id、deadline_at、state(`pending|consumed|expired|invalidated`)、created_at、updated_at。
  - `agent_artifacts`：artifact_id、revision_id(PK)、user_id、producer_request_id、call_id、kind、name、media_type、size_bytes、sha256、storage_ref、source_json、supersedes_revision_id、derived_from_revision_id、state(`pending|available|expired|revoked`)、retention_until、created_at。S1 只建表。
  - API：`createCall`（幂等，返回 `{record, created}`）、`bindChild`、`transition`（state + reason/result/question，终态后拒绝回退）、`get(userId, callId)`、`listByParent`、`findByChild`、`chainSize(chainId)`、`childCount(parentRequestId)`、`appendMessage`、`listMessages`、`createWaiter / consumeWaiter / invalidateWaiters(parentRequestId)`、`prune(now)`。
- `src/accounts/personal-tools/agent-calls.ts`：`AgentCallCoordinator`。输入：store、`callableAgents(userId)`、服务回调（`startChild`、`replyChild`、`cancelChild`、`parentRemainingMs`）。实现 list/call/submit/wait/get/send_input/cancel；内存 waiter（callId → resolvers）+ 持久 `agent_waiters`；`onChildQuestion`、`onChildFinal` 由服务在 `#execute` 与 `#persistAndRetire` 调用；`cancelChildrenOf(parentRequestId)`；限额检查（深度、子数、链大小、祖先路径不重复目标、父剩余时间）。
- `src/executor/agent-call-capability.ts`：`createAgentCallCapabilityProvider`、`agentCallBindingForDispatch`，镜像 `self-capability.ts`：同样的 run 校验、deadline、取消、参数与结果 schema 校验、固定拒绝码。
- `tests/agent-collaboration-store.test.ts`、`tests/agent-call-capability.test.ts`、`tests/agent-call-local.test.ts`（in-process，照 `tests/personal-task-flow.test.ts` 的 fixture）。

### 4.2 修改文件

- `control-store.ts`：`MIGRATE_V9_TO_V10`，`SCHEMA` 升到 10，`collaboration()` 访问器。
- `model.ts` / `control-validation.ts` / `self-protocol.ts` / `self-context.ts` / `http-contract.ts` / `agent-run.ts`：provider 增加 `agent`；`agent-run.ts` 为 provider=agent 生成"结果回给调用方 Agent"的回传说明。
- `link-server.ts`：`PARENT_METHODS.agentsInvoke = "agents.invoke"`；`linkSchemas.agentsParams/agentsResult`；`dispatchParams.agents`；`RunEntry.agents`；handler 注册；`dispatchRun` 接受 `agents` 端口。
- `executor-main.ts`：`agentsEnabled/agentsBinding`，provider 创建，三方 grants 合并，说明文案追加，`hostCapabilities` 加入。
- `service.ts`：选项 `agentCalls?: { callableAgents }`；dispatch 传 `agents` 端口；`#admitAndStart` 支持 `deadlineCapMs` 与 provider=agent 的 source；在 `#execute` 的 waiting_user 分支与 `#persistAndRetire` 通知协调器；`cancelTask` 级联；`hostOptions()` 返回 `hostCapabilities`，`#runInProcess` 注入 binding 与说明；`#view` 增加 `collaboration`。
- `http-contract.ts`：`PersonalTaskView.collaboration?`。
- `console-server.ts`：把 `PersonalAgentResolver.list` 接到 `agentCalls.callableAgents`。

### 4.3 S1 验收（自动化）

1. A（父）调用 B：B 完成后 A 的工具结果含 B 的 result_text，A 继续并完成；`agent_calls` 一行 completed；B 的任务 source.provider = agent，conversationId = A 的 requestId。
2. 同一 toolCallId 重放：只有一个子任务；不同 toolCallId 相同内容：第二个子任务。
3. 深度：A→B→C 允许（depth 2），C→D 拒绝 `agent_call_depth_exceeded`。
4. 子数：第 4 个 `submit` 拒绝 `agent_call_budget_exceeded`。
5. 环路：A→B→A 拒绝 `agent_call_cycle`。
6. 不可调用目标（不在发起人可用集合）拒绝 `agent_call_not_permitted`。
7. B 提问：A 的 `call` 返回 input_required + question；A `send_input` 后 B 完成，A 拿到结果。
8. A 取消：B 被取消，`agent_calls` 为 cancelled；A 结束时仍运行的 B 被请求取消。
9. `wait_seconds` 短于子任务时长：返回 still_waiting；随后 `wait` 得到结果；等待不超过父剩余时间。
10. 任务视图：A 的 detail 含 children，B 的 detail 含 parent。
