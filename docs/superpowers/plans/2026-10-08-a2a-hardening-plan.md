---
status: completed (H0–H6 implemented and pushed; the real-model four-role evaluation is a hand-off item executed outside this environment per decision 7, protocol in docs/verification/2026-10-08-a2a-four-role-evaluation-protocol.md)
date: 2026-10-08
code-baseline: eaf245b
previous: 2026-10-08-a2a-collaboration-implementation.md（S0–S4 已完成）
design: ../specs/2026-10-08-a2a-collaboration-design.md
---

# A2A 协作第二轮：把 S1–S4 记录的局限收口

S0–S4 跑通了三条链路、本地与跨 A2A 的产物交换、PM 四角色场景和手写对端互操作。本文把各切片实现时记录的局限整理为下一轮计划。先列局限与来源，再按依赖排成切片 H0–H6，每片给验收与量级，最后是需要拍板的决定（附默认）。

## 1. 局限清单（按来源）

| # | 局限 | 来源切片 | 影响 |
|---|---|---|---|
| L1 | 出站 a2a 调用的会话状态（SDK client、远端 taskId/contextId）只在内存：父进程重启后在途调用的 `send_input` 记为 `child_reply_failed`，`cancel` 无效 | S2 | 重启后远端任务继续跑，本地却失联 |
| L2 | 入站任务重启后不自动续跟随：`terminal_projected = 0` 的行只保留日志 31 天，外部调用方 GetTask 看到的是最后快照 | S3 | 外部对端拿不到终态 |
| L3 | 所有者在 Console 回答了被 A2A 挂起的问题时，不会投影到 A2A 任务（外部对端停留在 INPUT_REQUIRED） | S3 | 两个出口不一致 |
| L4 | 入站续问消息不按 messageId 去重；并发第二个回复以"不接受"文案拒绝；重放若落在"行已插入、request_id 未写"的窗口只返回快照 | S3 | 幂等保证不完整 |
| L5 | 出站 https 目标没有私网 / 链路本地地址的 SSRF 过滤；轮询错误在截止前静默重试 | S2 | 配置了内网 Card 时会访问内网 |
| L6 | 文件产物不外发给外部 Agent（`artifacts` 只允许 text/json）；入站不接受 raw/url 文件作为输入 | S4-B | 跨平台只能交换文本与 JSON |
| L7 | 外部引用（未导入的远端产物）在调用状态里用确定性 uuid 占位，`agent_artifacts.read` 返回 not_found；对端返回的答案文本也被存成一个文本版本 | S4-B | 模型可能误把占位 id 当可读产物；产物列表有噪声 |
| L8 | 父任务不能直接读孙任务的原始证据（子任务只交回自己发布的产物）；跨任务 supersede 被拒 | S4-A/C | 多级链路要重复发布证据包 |
| L9 | 子任务对交接产物的读授权在 `bindChild` 后写入，与子任务首轮模型调用之间有理论竞态 | S4-A | 极小概率首轮读取 not_found |
| L10 | `agent_messages` 只有 `text`，`data` 与产物引用被渲染进文本；没有结构化 parts | S1/S4-A | 消息时间线无法区分数据与引用 |
| L11 | 任务详情 API 有 `collaboration`（父子调用、产物），Console 的"我的任务"没有调用树 / 消息时间线 / 产物列表 / 证据引用视图（设计 §9） | S1–S4 | 用户只能从 API 看协作状态 |
| L12 | 手写对端互操作未覆盖 SubscribeToTask 与 ListTasks 的原始 wire；令牌管理路由只有 AdminService 级测试 | S3/S4-C | 契约回归风险 |
| L13 | 真实执行器子进程的端到端、`smoke:compiled` 在本环境不可跑（provider skills bundle 缺失）；执行器侧 `agent_call` / `agent_artifacts` 只由 link 往返与类型检查覆盖 | S1–S4 | 执行器集成缺实机验证 |
| L14 | 多级调用要求父 Agent 的 `maxTaskRuntimeSeconds` 足够大；`replyTask` 会重置任务 deadline（链截止只在子任务上 clamp） | S1 | 配置不当会让父任务先于子任务超时 |
| L15 | 设计 §10 第 7 条"单 Agent 与四角色对比"只在脚本化模型上记录了计数，没有真实模型评估 | S4-C | 价值未验证 |
| L16 | 服务端不校验 `qca:remote` / `a2a:remote` 模型哨兵，只有 Console 校验 | S2 | 直接调 API 可配出无效 modelId |

## 2. 切片

依赖顺序：H0 → H1 → H2 → H3；H4、H5 可与 H2/H3 并行；H6 最后。量级为开发含测试。

### H0 小修（0.5–1 天）

- L7：`agentCallArtifactRefSchema` 的 `artifact_id` / `revision_id` 在 `external_reference: true` 时可省略；状态里的外部引用不再带占位 id。入站/出站约定：VoxLoom 对端的答案产物名为 `result`，导入时若 artifact 名为 `result` 且与 `result_text` 相同则不建版本（只保留 result_text）。
- L5（轮询部分）：轮询连续失败 N 次（默认 5）后记 `remote_unreachable` 并停止，不再静默到截止。
- L16：服务端 `createAgent/updateAgent` 对 `kind:"a2a"` 强制 `modelId === "a2a:remote"`，对 `kind:"qca"` 强制 `qca:remote`。
- L14：文档化配置约束；`agent_call.list` 的目标描述里带目标 Agent 的 `maxTaskRuntimeSeconds`，PM 可据此设置 `wait_seconds`。

验收：外部引用无占位 id；对端 `result` 产物不重复入库；轮询失败 5 次后状态为 failed/remote_unreachable；API 创建 a2a Agent 带错误 modelId 返回 400。

已落地（H0）：
- L7：外部引用在状态里不再带 id（schema 要求 external_reference 时两个 id 都缺省，否则都必填）；纯文本远端产物延迟到终态再导入，与 `result_text` 相同或名为 `result`（且存在答案）的不建版本，失败/取消时其余文本仍导入。
- L5：GetTask 轮询连续失败 5 次（`POLL_MAX_CONSECUTIVE_FAILURES`）记 `failed/remote_unreachable` 并停止，成功即清零；不发 cancelTask（对端可能正常）。
- L16：领域层强制 `kind:"a2a"` 的 `modelId === "a2a:remote"`；qca 因大量既有数据与夹具使用其他 modelId，仅在 `AdminService.createAgent` 对新建 qca 以及 update 转换为 qca 时强制 `qca:remote`（ZodError，即 400）。
- L14：`agent_call.list` 的目标带 `max_task_runtime_seconds`（定义值或默认 300），`AGENT_CALL_INSTRUCTION` 提示据此设置 `wait_seconds`；`CatalogRow` / `PersonalAgentView` / `CallableAgent` 同步增加 `maxTaskRuntimeSeconds`。

### H1 重启韧性（3–4 天）

- L1：`agent_calls` 持久化 `remote_card_url`、`remote_auth`、`remote_context_id`（已有 `remote_task_id`）；适配器按需从行重建 client；`send_input` / `cancel` 在没有内存项时走重建路径。父进程启动时对非终态 a2a 调用做一次 `GetTask` 对账：终态则落库并唤醒，非终态则重新 `SubscribeToTask`，网络失败保持原状态并记 `reconcile_failed`。
- L2：入站服务启动时扫描 `terminal_projected = 0` 的行：request 已终态 → 直接投影终态并写 task_json；request 仍活跃 → 重新启动跟随循环（无总线时只更新 task_json，供 GetTask / SubscribeToTask 读取）。
- 与现有"执行恢复不在范围"的边界保持一致：只恢复投影与远端对账，不恢复模型执行栈。

已落地（H1 出站）：control-store v14 为 `agent_calls` 增加 `remote_card_url` / `remote_auth` / `remote_reconciled_at` / `remote_reconcile_reason`，创建 a2a 调用时先 `recordRemoteTarget` 再发送。
`A2aCallAdapter` 在没有内存项时从行重建（同一 URL 策略与令牌查找）：`sendInput` / `cancel` 走重建路径，无远端任务 id 时 `a2a_no_task`（cancel 则本地 `caller_cancelled`）。
`reconcile()` 启动时对非终态且有远端任务 id 的行做一次 GetTask：终态与 input/auth_required 直接落库并唤醒，WORKING 重新 SubscribeToTask（流断开回落到轮询），网络失败保持状态并记 `reconcile_failed`，过期且远端未终态的记 `remote_timeout`；`unknown` 行跳过、从不重发。服务构造后 fire-and-forget（30 s 上限），`close()` 中止。
参考服务器的限制：流式请求的客户端断开后该服务器不再消费事件，所以"离线期间完成"的用例用非流式提交；真实对端行为未验证。

验收：出站调用中重启父进程，重启后 `send_input` 能到达远端、`cancel` 能确认；入站任务重启后外部对端 `GetTask` 看到终态；对账失败不改状态。

已落地（H1 入站）：
- `A2aInboundServer.resume()`（控制台启动时后台调用，每次最多 200 行、最旧优先）：对 `terminal_projected = 0` 的行，个人任务已终态则从 `projected_read_seq` 起投影到终态并写 task_json；仍活跃则起后台跟随循环（快照 sink 经 `ResultManager` 写 task_json，同时发布到该任务的 SDK 总线）；无 `request_id` 的行置 REJECTED；INPUT_REQUIRED 行不动。只处理本实例创建之前的行，`close()` 停止所有跟随循环（控制台停机时先于 service 关闭）。
- SDK 的 `SubscribeToTask` 只挂接已存在的总线（`getByTaskId`，不创建），且对终态任务直接报 UnsupportedOperation；因此恢复的跟随者在启动时用共享的 `ExecutionEventBusManager` 预建总线，订阅方才能先拿到快照再收到后续事件。事件总线管理器改为服务级共享（不再按 Card 版本分裂）。

### H2 文件与外部引用的跨平台交换（3–4 天）

- L6 出站：`artifacts` 允许文件版本。部署有公网 `origin` 时复用入站的 `/a2a/artifacts/<token>` 链接作为 url part（链接绑定目标连接，TTL 1 小时）；没有公网 origin 时 ≤ 8 MiB 的文件以 raw（base64）内联，超过则拒绝并提示。
- L6 入站：接受 raw/url 文件 part 作为输入：按出站导入同样的策略（raw ≤ 8 MiB；url 必须 https 或回环、与调用方 Card 同源不可知时只允许 https、无重定向、大小上限）导入为该任务可读的产物（grant 来源 `call_input`，origin external），输入文本里给出 revision_id；不能导入的在输入里标 external_reference。
- L5（SSRF）：出站与入站 url 导入在解析 DNS 后拒绝私网、链路本地、回环（除显式回环开关）地址；重定向继续拒绝。

验收：VoxLoom A 把文件产物交给外部 B（SDK 参考对端与手写对端）并能下载；外部对端带 raw/url 文件调用 VoxLoom，任务能 `agent_artifacts.read` 到；私网 url 被拒；超限明确报错。

已落地（H2 入站）：
- `A2aInboundServer` 把 SendMessage 的 raw / url 文件 part 作为任务输入：raw ≤ 8 MiB；url 过 `checkOutboundUrl`（https，回环仅在 `allowInsecureLoopback` / `VOXLOOM_A2A_ALLOW_INSECURE_LOOPBACK=1`）后抓取，`redirect: "manual"`（3xx 即拒绝）、30 s、Content-Length 与流式大小 ≤ 8 MiB、不带 Authorization。受理前完成取字节，受理后把输入末尾的"可读取的产物：<名> revision_id=…"段落并入输入文本。
- 产物由"A2A 任务"产出：`producerRequestId` = A2A task id（`ArtifactStore.publish` 对它只要求非空字符串，库内无 `personal_requests` 外键），origin external，`source.remote.task_id` = 该 task id（url 只保留 origin+path，不存 query）；受理后用 `call_input` 授予个人任务；续问（INPUT_REQUIRED 的回复）同样先导入、授权，再 `replyChannelTask`。导入的内容不会回传给对端。
- 不能导入的 part（超限、策略拒绝、抓取失败、media type 形状非法、超过 8 个、无协作存储）不使整条消息失败，输入里列"外部引用（未导入）：<名> <https url>"；只有文件 part 且全部无法导入、又没有文字时拒绝（固定文本"附件无法导入且没有文字说明"）。
- Card 的 `defaultInputModes` 增加 `application/json`、`application/octet-stream`，并关闭 SDK 的 input mode 校验（它会按 Card 拒绝任何 `text/csv` 等 part）；A2A 请求体上限提升到容纳一个 8 MiB raw part（base64）。限制：宿主 HTTP 服务器（Console 的 `maxRequestBodySize` 为 128 KiB）仍先于此处截断，大文件在生产里只能走 url part，直到该上限按 A2A 路由放宽；url 校验与抓取之间存在 DNS 重绑定窗口（与出站同）。

已落地（H2 出站）：
- `net-policy.ts` 的 `checkOutboundUrl` 现在覆盖出站每个请求：`#guardedFetch`（Card、RPC）与 url 导入在抓取前解析 DNS 并判定，按 scheme+host 缓存 60 s；Card 被拒 `remote_card_invalid`（解析失败算 `remote_unreachable`），RPC 被拒 `remote_unreachable`（请求从未发出，不记为 unknown），导入被拒保持 external_reference。`validateCardUrl` 保留为同步预检（含私网字面量）；适配器选项 `netResolve` 供测试。
- `artifacts` 接受文件版本：服务有显式配置的公网 origin（`agentCalls.a2a.publicOrigin`，Console 只传 `publicOrigin ?? null`，不用回环兜底）时签发 `outbound:<callId>` 绑定的 1 小时链接并发 url part；否则发 raw part。无公网 origin 时按"每条消息所有文件合计 ≤ 8 MiB"，超出拒绝 `agent_call_artifact_too_large`（新固定码，含执行器拒绝文案）。单个文件在库内本来就 ≤ 8 MiB，所以该码实际只在多文件合计超限时出现。来自别的对端的 external 版本（任何 kind）不得再转发，`agent_call_not_permitted`。每个附件在 `agent_messages` 记一行"附件：<名> revision_id=<id>（url|raw|text|json）"，不记链接和内容。
- 限制：策略判定与实际连接之间有 DNS 重绑定窗口（缓存 60 s）；`::ffff:` 映射地址在 URL 规范化后成十六进制形式，策略按私网处理（公网映射地址被误拒，保守方向）。

H2 的两项决定（评审时确认）：出站无公网 origin 时按消息附件合计 ≤ 8 MiB 判定，接受；Console 全局 `maxRequestBodySize`（128 KiB）不为 A2A 路由放宽，因为它保护全部管理路由，入站 raw 内联因此约 96 KiB 以内，更大的文件走 url part（对端可用自己的下载链接）；若日后需要，应为 `/a2a/` 单独起监听而不是放宽 Console 的上限。

### H3 提问与回复的一致性（2–3 天）

- L3：所有者在 Console 回复（`replyTask`）或取消一个由 A2A 发起的任务时，入站服务收到通知（服务侧 hook：`onTaskReplied(requestId)` / 已有 `cancelTask` 路径），把 WORKING / CANCELED 投影到 A2A 任务并唤醒订阅者。
- L4：续问消息按 (token, taskId, messageId) 去重：重复返回同一结果；并发第二个回复返回 `TaskNotCancelable` 之外的明确 JSON-RPC 错误（用 `UnsupportedOperation` 带 data.reason=`reply_in_flight`）；行插入与 `request_id` 写入放到同一事务，消除快照窗口。
- L12：手写对端测试补 SubscribeToTask（快照 + 后续事件）与 ListTasks（分页、按 Key 过滤）的原始 wire 校验；令牌路由补 HTTP 级测试（签发、列举、撤销、错误 Agent 400）。

验收：Console 回答后外部对端收到 WORKING 并最终 COMPLETED；重复续问幂等；并发回复只有一个被接受；wire 测试覆盖六个方法。

已落地（H3）：
- L3 不改 service：入站服务对停在 INPUT_REQUIRED 的行起轻量 watcher（`watchMs`，默认 2 s，每轮最多 500 行、最老优先，`close()` 停止）；个人任务不再等待（running/queued/completed/failed/cancelled）时用与重启续跟随相同的 follower 投影 WORKING 与后续事件。跟随循环停在提问时、`resume()` 扫到时登记；终态或行消失时移除。
- L4 去重靠存储的 Task `history`（SDK 在执行器之前把每条消息追加进去，重启后仍在）：已出现的 messageId 直接返回当前快照（含任务已结束）。并发的不同回复由 #rpc 在进入 SDK 前返回 `UnsupportedOperation`（-32004，message/metadata.reason=`reply_in_flight`）。执行器里抛错到不了客户端（SDK 会把它变成 FAILED 的 Task），所以不能在 `execute` 里报。占用在整个请求期间保持。
- 入场窗口：没有 `state="admitting"`（SDK 自己的快照写入会覆盖该列）；以"本进程创建、request_id 为空、非终态"判定入场中，重放最多等 5 s；入场失败直接把行写成 REJECTED/FAILED。剩余窗口：入场超过 5 s 时重试得到 SUBMITTED 快照；`admitA2aTask` 成功后、写 request_id 前崩溃，该行在重启后被拒绝。
- L12：原始 wire 补 SubscribeToTask（快照→事件；终态 -32004；他人 -32001）与 ListTasks（分页、contextId/status 过滤、includeArtifacts、两个 Key 互不可见）；令牌路由补 HTTP 级生命周期测试。

### H4 协作视图与结构化消息（4–5 天）

- L10：`agent_messages` 加 `parts_json`（text / data / artifact_ref），`agent_call.call/submit/send_input` 的 `data` 与 `artifacts` 以 parts 落库，文本渲染只用于模型输入；`listMessages` 返回 parts。
- L11：Console"我的任务"详情增加协作标签页：调用树（父子、目标 Agent、状态、深度、截止、取消确认状态）、消息时间线（请求 / 问题 / 回复 / 结果 / 返工 / 取消，按 call 分组）、产物列表（名称、类型、大小、版本、来源任务、origin、预览 / 下载入口）、证据引用（报告文本里的 `revision_id=` 解析为链接并标可用性）。只读；下载走已有授权检查的新路由 `GET /api/auth/v1/personal-tasks/:id/artifacts/:revisionId`（cookie 认证，所有者且可读）。
- 任务列表的"协作中"筛选（有活跃子调用或等待子任务）。

验收：PM 场景跑完后，任务页能展开两层调用树、看到补采与返工消息、下载报告、点开证据引用；外人访问下载路由 404。

已落地（H4）：
- control-store v15：`agent_messages.parts_json`（`text` / `data` / `artifact_ref`）。artifact_ref 的产物种类字段叫 `artifact_kind`，因为部件判别字段已经占用了 `kind`。`agent_call` 的请求 / 回复带原文 + data + 交接版本引用，结果带结果文本 + 子任务交回的版本引用（外部引用无 revision_id，只留在调用上）；`text` 仍是渲染后的模型输入。旧行读作单个 text part。
- 只读 API：`GET /personal-tasks/:id/collaboration`（调用、消息、产物、证据；证据 = 最终报告与可读文本版本里的 `revision_id=` 逐条按可读性解析，每段扫描 ≤ 64 KiB）和 `GET /personal-tasks/:id/artifacts/:revisionId`（attachment + nosniff + no-store；所有者且 `canRead`，其余一律 404）。两条路由不接受查询串；来源里的远端 `url`（可能带令牌）和外部引用链接不外发。
- Console 详情页新增「协作」标签（有 `collaboration` 时）：调用树（本地子调用可打开任务页并展开下级调用）、消息时间线、产物列表（下载链接为带 cookie 的普通 GET）、报告证据；结果文本里的 `revision_id=` 变链接。列表对有未结束子调用的任务显示「协作中」，并加「协作」筛选。
- 限制：Console 测试用模拟请求对真实 bundle（真实 PersonalHttp 只在 http 层与服务层测试里覆盖，因为测试用 Console 主机没有开 agent_call）；下载不做预览；消息时间线每个调用最多读最新之前的前 100 条。

### H5 证据交接与授权竞态（2 天）

- L8：新增 `agent_artifacts.handoff({ revision_ids })`：子任务把自己**可读**的版本（含从孙任务收到的）授予调用方读取（grant 来源 `handoff`，记 call_id）；`agent_call` 状态的 `artifacts` 包含 handoff 的版本并标 `via: "handoff"`。跨任务 supersede 维持拒绝（provenance 不混）。
- L9：`startChild` 接受预分配的 `requestId`（协调器用 uuid 生成，`admitRequest` 支持显式 request_id），在 `admitAndStart` 之前先写 `call_input` grant，彻底消除竞态；失败时回滚 grant。

验收：PM 场景中 Diag 用 handoff 把 Collect 的原始样本交给 PM，PM 能 describe/read 原始证据；子任务首轮即可读交接产物（用注入延迟的测试证明无窗口）。

已落地（H5）：
- control-store v16：`agent_artifact_grants` 重建，来源加 `handoff`（改写表 + 重建索引）；`admitRequest(userId, input, now, { requestId })` 接受预分配 uuid（格式错误 INVALID_INPUT，已被占用 CONFLICT）。
- `agent_artifacts.handoff({ revision_ids })`（1–32 个）：把调用者可读的版本授予调用它的任务（`findByChild`）；根任务 `agent_artifact_not_permitted`，任一版本不可读则整批 `agent_artifact_not_found`，重复交接无副作用，父任务已可读时保留原授权。返回父任务将看到的视图（origin `child`）；`agent_call` 状态的 `artifacts` 并入 handoff 版本并标 `via: "handoff"`（自己发布的不重复列出）。跨任务 supersede 仍拒绝。
- 竞态：协调器先生成 `childRequestId`、写 `call_input` 授权，再 `startChild({ requestId })`；任何失败（含返回的 id 不一致）撤销这些授权；`bindChild` 仍是调用行得知子任务 id 的时刻。测试用 startChild 内注入延迟，断言此时授权已存在而调用行尚未绑定。
- PM 场景：Diag 把 Collect 的原始线程栈与补采样本交接给 PM，PM 直接 describe / read（保留 evidence-bundle 路径作并行断言）。记录的次数：四角色 工具调用共 20 次（PM 7 / Diag 7 / Collect 3 / Report 3），发布 6 份；一次返工 24 次，发布 7 份（H4 时为 18 / 22）。
- 已知窗口：子任务在 `bindChild` 之前就调用 `handoff` 或 `publish` 时还找不到自己的调用行（`handoff` 返回 not_permitted、publish 的 call_id 为空）；首轮模型请求是一次网络往返，实际不会先于绑定，未改动。

### H6 实机验证与评估（2–3 天 + 评估另计）

- L13：在有 provider skills bundle 的机器上跑 `tests/personal-executor-routing.test.ts` 风格的真实执行器子进程用例：`agent_call` 与 `agent_artifacts` 经 link 的完整往返（含 8 MiB 文件发布与 materialize）；`bun run verify`。
- L15：用真实模型跑设计 §10 第 7 条：同一 hang 样本（线程栈 + 有界日志），单 Agent 与四角色各跑 N 次，记录人工介入次数、诊断与引用质量（人工评分）、耗时、模型与工具成本、失败恢复结果；结论写进 `docs/verification/`。

验收：实机 e2e 通过并留回执；评估报告给出是否默认推荐四角色流程的结论。

已落地（H6）：
- L13 部分验证：播种夹具 provider skills 包后，`tests/personal-executor-routing.test.ts` 在本机 50 项通过；新增 `tests/personal-executor-agent-call.test.ts`，经真实 `agent-executor` 子进程跑通 A 调 B、B 提问与 `send_input`、发布 json 与文件并 materialize、8 MiB 文件往返、交接产物、取消级联共 6 项。回执见 `docs/verification/2026-10-08-a2a-real-executor-receipt.md`。
- 未能验证：真实 DWS/a1 provider 与真实 skills 发布包、隔离边界（同 uid 测试路径）、`bun run smoke:compiled`（本次因工作树不干净报 stale VoxLoom revision）和完整 `bun run verify`。
- L15 只写了协议 `docs/verification/2026-10-08-a2a-four-role-evaluation-protocol.md`，没有执行：没有真实模型数据，也没有是否默认推荐四角色的结论。

## 3. 需要拍板的决定（括号内为默认）

1. H1 重启对账只做远端 GetTask / 重订阅与入站投影续跟随，不恢复模型执行栈。（是）
2. H2 没有公网 origin 时文件以 raw 内联，上限 8 MiB；更大的文件拒绝而不是分块。（是）
3. H2 SSRF 过滤对 https 也生效（私网、链路本地、回环），只保留 `VOXLOOM_A2A_ALLOW_INSECURE_LOOPBACK` 这一个回环豁免。（是）
4. H3 并发第二个回复返回明确错误而不是"不接受"的状态文案。（是）
5. H4 下载走个人任务路由（cookie），不复用 A2A 的 token 链接。（是）
6. H5 用显式 `handoff` 操作而不是自动把子任务可读的一切都授予父任务。（是）
7. H6 的真实模型评估不阻塞 H0–H5 合入。（是）

## 4. 非目标

不做 push notification webhook、gRPC/REST 绑定、Card 签名；不统一三套任务存储；不迁移 QCA / Workbench / Room；不做跨部署无限期归档；不实现任意运行栈恢复。

## 5. 完成状态（2026-10-08）

H0–H6 均已落地并推送到 origin/main（H0 841f73e、H1 0ee16aa、H2 d64fd19、H3 59386e6、H4 00a00f5、H5 cb58ff1、H6 a11d1b8）。各片的"已落地"说明记录了实际做法与剩余窗口。本轮计划内没有未完成的任务。H6 的真实模型四角色评估按决定 7 不属于本轮交付：它需要真实模型与 hang 样本，本环境没有，已作为交接项以可执行方案形式交付（docs/verification/2026-10-08-a2a-four-role-evaluation-protocol.md），由具备条件的环境执行并把结论写回 docs/verification。`bun run verify` 在干净提交 8b059f7 上：compile 与 `smoke:compiled` 通过；typecheck 只剩 agent-core 的两条环境 TS2307；全量 `bun test` 的失败经逐文件与基线 4af7727 对照后，全部归为级联或既有环境失败，本轮引入的版本断言与目录字段回归已在后续提交修复（详见 docs/verification/2026-10-08-a2a-real-executor-receipt.md 补充节）。
