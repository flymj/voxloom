# Run Events 灰度上线手记（Task 15）

## 开关

- 名称：`personalRunEventStreaming`
- 位置：`settings.json` 字段，schema 与写入见 `src/config/settings.ts`（`settingsSchema` / `writeSettings`），默认 `true`（2026-10-07 修复生产路径后开启）。已有显式 `false` 保留；缺省字段采用新默认值。
- 读取落点：
  - `src/accounts/personal-tools/channel-coordinator.ts` 的 `#modeFor`：读取器返回 `false` 时新任务的投递模式直接短路为 `legacy`，不写流记录；开启条件 = 开关 on 且 Task 10 的 `chooseDeliveryMode` 判定通过（verdict、连接模板、producer 三者齐备）。
  - `src/app.ts` 的 `StreamDeliveryPump` 装配处：开关 off 时不创建流式泵与缓存同步端口，流式版本不会发往钉钉卡片。
- 读取时机按消费方区分：console 装配的读取器（`src/admin/console-server.ts`）每次准入决策 fresh `readSettings`，改开关对新任务立即生效；`src/app.ts` 的泵装配为启动读，改开关需重启才影响泵侧。操作上建议改开关后统一重启，保证各路径一致。

## E0 verdict

- 灰度准入 verdict 文件：`<platform-data-root>/control/task-card-verdict.json`（`src/app.ts` 与 console 装配准入路径同读此路径，`src/accounts/personal-tools/run-events/e0-verdict.ts` 解析；缺失时 `chooseDeliveryMode` 恒为 `legacy`）。
- 该文件按 Task 1 约定保持未跟踪：本地由 `scripts/e0-dingtalk-task-card-gate.ts` 离线产出 stub（能力全 false，等价默认拒绝）；实际验证通过后，改写同一路径。verdict 必须匹配实际连接 ID 和有效模板 ID；默认开启不绕过此验证。Console 准入与 AppHost 能力判断都 fresh 读取；缓存的隔离能力也会重新核对连接身份。

## 当前限制

- console 装配已向 `ChannelTaskCoordinator` 传入 streaming 端口与 `personalRunEventStreaming` 读取器（stage 2 S2-T1，`src/admin/channel-streaming-ports.ts`），灰度步骤可执行。
- 当前 E0 仅验证钉钉单聊任务卡片；群会话保持 legacy 投递，即使连接与模板匹配、生产者能力验证仍在等待中，也不准入流式任务卡片。

## 灰度步骤

1. 验证连接：确认 E0 verdict 匹配目标连接及模板，开关为默认 `true` 或显式 `true`；更改开关后重启。
2. 观察轨迹：任务 trace 中应出现 `channel.delivery_queued` 且 `detail.mode = "streaming"`、`read_seq_from/read_seq_to` 区间连续；`channel.stream_mode_pending` 记录等待准入；投递失败和超时分别记录 `channel.stream_send_failed` / `channel.stream_timeout`，回退失败记录 `channel.stream_fallback_visibility_failed` / `channel.stream_fallback_failed`；卡片更新频率受 verdict 的 `minUpdateIntervalMs` 节流。
3. 观察账本：`voxloom channel intake` 的 stream 行给出每任务 mode、createState、target/acked/terminal 版本与 degraded，回退状态 `fallbackState` 以及成品投递回执一起持久化（失败码见上述 trace 步）。
4. 未验证的连接继续 legacy；老执行服务通过显式能力探测保持 legacy，临时探测故障保留待定并重试。

## 生产路径修复（2026-10-07）

- 批次确认按运行轮次隔离；执行服务保留未确认批次直到确认，达到重试限额时明确标记进度丢失，任务本身继续。
- 最终正文与 terminal 在父进程同一串行写入中持久化；网页与 legacy 任务也支持重启读取完成状态。权威最终正文由 terminal 的 resultOutputId 指定。
- 中途卡片超时只停止后续更新，不提前发送成品消息；实际 terminal 到达后回退，回退模式、完成回执与版本确认一起持久保存。
- 已完成但尚未投递的任务先创建再终结卡片。投递错误和超时以固定诊断码记录到任务轨迹。
- 平台进程负责读取 E0 证据；账号子进程不读取平台文件。运行事件投影代理保持原 Runtime 的方法和 getter 绑定，账号内的普通任务继续走完整 Runtime 流程。
- 单段正文最大 1,048,576 UTF-16 单元，超过上限明确拒绝，不静默截断；生产者保留正文最多 4,194,304 单元，网页重放另预留一份最终正文空间。
- 新父进程的最终正文超限时省略正文并明确标记进度丢失，保留真实任务完成状态；老父进程维持 400,000 字符及 900 KiB 序列化文本兼容边界。卡片只显示末段，全文入口指向任务本人可读的 `/#tasks/<requestId>`。

## 回退

- 先等待已有 streaming 任务的终态确认（`ackedVersion >= terminalVersion`，回退任务还须 `fallbackState = sent`），再关开关（`personalRunEventStreaming = false`）并重启；新任务走现有 outbox 投递。
- 开关关闭时不创建流式泵。已写入流式 terminal 而尚未确认的任务不会自动迁移到 outbox，需保持或恢复开关让持久化投递完成。
- 流记录（ledger stream record）与事件日志保留不删，便于重新开启后继续确认和核对 readSeq 区间。

## Console 接口契约（E4）

- 路由与 query 规范形：`GET /api/auth/v1/personal-tasks/:id/events?after=<int>&limit=<int>`（`src/accounts/personal-tools/http.ts:110,144,284-307`）；成功响应 `{ events, next }`，`next` 为续读 cursor 或 `null`。
- 页形状：`events` 条目服务端为 `{ readSeq, source, at, event }`（`source` 为产出来源标识）；客户端 `eventPage` 解析器丢弃 `source`，面板仅用 `{ readSeq, at, event }`；`event` 种类八种（status / stage / body.start / body.delta / body.reset / body.commit / question / terminal，见 `src/accounts/personal-tools/run-events/model.ts:13-21`）。
- 状态码语义：404 `not_found` 任务不存在；403 `events_forbidden` 非 owner 或授权失效（`approvalActive` 为假）；410 `events_expired` 页被淘汰，或空日志且 `after > 0`；空日志且非终态且 `after = 0` 返回 200 空页（活任务首事件前的轮询不误判过期）。
- 客户端 follow 规则（`features/personal-tasks/event-stream.ts`）：以 `readSeq <= cursor` 跳过重复/乱序；单次 refresh 页上限 12（`MAX_PAGES_PER_REFRESH`）；轮询间隔 `followMs` 默认 2500；terminal 到达即停止 follow 并经 `onTerminal` 触发详情一次重读；403/410/瞬态错误三类上报 `onPageError` 且停止 follow；停止后无自动重试，重试入口为用户重开/刷新详情页；响应经 `eventPage` 严格解析器校验形状后再 fold，接线不直信响应。
- 面板文案清单（`features/personal-tasks/stream-view.ts` / `event-stream.ts`）：标题「实时进度」与提示「执行中的阶段与回答草稿，仅本人可见。」；阶段文案 `STAGE_LABELS` 四码（run_started「已开始执行」、tool_batch「正在调用工具」、tool_batch_done「工具调用完成」、reply_started「正在整理回答」，未知码显示原码）；终态行「已结束 · 」+ `TERMINAL_LABELS`（未知码显示原码）；错误文案 forbidden「无权读取此任务的实时事件。」、expired「实时事件已过期，已停止自动刷新，请读取任务结果与执行轨迹。」、failed「实时事件读取失败，已停止自动刷新。」；测试以逐码同文断言防客户端与服务端文案漂移。
- 事件读取只查 owner 与 `approvalActive`，不查灰度开关与投递模式：flag off / legacy 投递下网页仍可读事件流。

## 单聊实机验证及接线修复（2026-10-07）

- 授权测试验证创建、重复创建、连续更新、新 OpenAPI 客户端续更和同一 UUID 的终态重试。未验证晚到旧更新隔离，继续保留超时隔离与成品回退。
- E0 是部署实例的运行状态；仓库文档里的 placeholder 不再作为生产准入来源。可用 `VOXLOOM_E0_OUT` 指定探针输出文件，只有实际验证过的连接与模板才能开启 streaming。
- 准入从请求用户的个人渠道库读取连接，平台渠道作为共享来源保留。
- 流式更新使用按 streamId 与版本确定的 UUID，符合钉钉 guid 要求，并保留重试幂等。
- 已经以 legacy 接收的旧任务不改变模式；重启 serve 和 console 后，新任务重新判定模式。

## 公开过程回复（2026-10-07）

- Runtime 的 `run.output.progress` 会结算对应输出 ID 已流出的公开文字，作为过程段落保留；不会将工具轮次当作最终答复。
- 映射实际的 `tool.requested`、`tool.completed`、`tool.failed`、`model.requested` 和 `run.started`，保留旧事件名兼容。只投递阶段类别，工具参数、结果和 reasoning 不进入用户流。
- 账号 Runtime 代理同步转发这些公开事件，网页和渠道均消费同一事件日志。
- 多步个人任务默认要求简短公开说明当前动作、发现和下一步。执行服务内的投影代码也需要更新安装后才生效。
