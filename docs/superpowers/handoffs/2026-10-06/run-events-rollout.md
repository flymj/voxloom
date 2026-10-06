# Run Events 灰度上线手记（Task 15）

## 开关

- 名称：`personalRunEventStreaming`
- 位置：`settings.json` 字段，schema 与写入见 `src/config/settings.ts`（`settingsSchema` / `writeSettings`），默认 `false`。
- 读取落点：
  - `src/accounts/personal-tools/channel-coordinator.ts` 的 `#modeFor`：读取器返回 `false` 时新任务的投递模式直接短路为 `legacy`，不写流记录；开启条件 = 开关 on 且 Task 10 的 `chooseDeliveryMode` 判定通过（verdict、连接模板、producer 三者齐备）。
  - `src/app.ts` 的 `StreamDeliveryPump` 装配处：开关 off 时不创建流式泵与缓存同步端口，流式版本不会发往钉钉卡片。
- 读取时机按消费方区分：console 装配的读取器（`src/admin/console-server.ts`）每次准入决策 fresh `readSettings`，改开关对新任务立即生效；`src/app.ts` 的泵装配为启动读，改开关需重启才影响泵侧。操作上建议改开关后统一重启，保证各路径一致。

## E0 verdict

- 灰度准入 verdict 文件：`docs/superpowers/handoffs/2026-10-06/e0-dingtalk-task-card-verdict.json`（`src/app.ts` 启动快照与 console 装配准入路径同读此路径，`src/accounts/personal-tools/run-events/e0-verdict.ts` 解析；缺失时 `chooseDeliveryMode` 恒为 `legacy`）。
- 该文件按 Task 1 约定保持未跟踪：本地由 `scripts/e0-dingtalk-task-card-gate.ts` 离线产出 stub（能力全 false，等价默认拒绝）；人工按 gate 脚本联网验证通过后，改写同一路径再灰度。verdict 读取时机按消费方区分：console 准入路径（`src/admin/channel-streaming-ports.ts`）每次准入 fresh 读，改写自下一次准入生效；`src/app.ts` 启动快照需重启更新。

## 当前限制

- console 装配已向 `ChannelTaskCoordinator` 传入 streaming 端口与 `personalRunEventStreaming` 读取器（stage 2 S2-T1，`src/admin/channel-streaming-ports.ts`），灰度步骤可执行。

## 灰度步骤

1. 单连接开启：仅在一个钉钉连接的部署上把 `personalRunEventStreaming` 置 `true` 并重启。
2. 观察轨迹：任务 trace 中应出现 `channel.delivery_queued` 且 `detail.mode = "streaming"`、`read_seq_from/read_seq_to` 区间连续；`channel.stream_mode_pending` 仅异常时出现；流式泵侧仅回退时出现 `channel.stream_fallback_visibility_failed` / `channel.stream_fallback_failed` 轨迹步；卡片更新频率受 verdict 的 `minUpdateIntervalMs` 节流。
3. 观察账本：`voxloom channel intake` 的 stream 行给出每任务 mode、createState、target/acked/terminal 版本与 degraded（stream_record 不存失败码，失败码见上述 trace 步）。
4. 全量：单连接观察一个完整工作日无回退事件后，其余部署逐一开启。

## 回退

- 关开关（`personalRunEventStreaming = false`）并重启即回 legacy：新任务走现有 outbox 投递；已在流式模式下的在途任务重启后按 legacy 出口补发终态消息。
- 核对点：重启后确认在途 streaming 任务的终态消息已按 legacy 补发（outbox 或 trace 可见成品消息），且 `voxloom channel intake` stream 行的 target/terminal 版本不再推进。
- 流记录（ledger stream record）与事件日志保留不删，仅停止写入新版本，便于事后核对 readSeq 区间。

## Console 接口契约（E4）

- 路由与 query 规范形：`GET /api/auth/v1/personal-tasks/:id/events?after=<int>&limit=<int>`（`src/accounts/personal-tools/http.ts:110,144,284-307`）；成功响应 `{ events, next }`，`next` 为续读 cursor 或 `null`。
- 页形状：`events` 条目服务端为 `{ readSeq, source, at, event }`（`source` 为产出来源标识）；客户端 `eventPage` 解析器丢弃 `source`，面板仅用 `{ readSeq, at, event }`；`event` 种类八种（status / stage / body.start / body.delta / body.reset / body.commit / question / terminal，见 `src/accounts/personal-tools/run-events/model.ts:13-21`）。
- 状态码语义：404 `not_found` 任务不存在；403 `events_forbidden` 非 owner 或授权失效（`approvalActive` 为假）；410 `events_expired` 页被淘汰，或空日志且 `after > 0`；空日志且非终态且 `after = 0` 返回 200 空页（活任务首事件前的轮询不误判过期）。
- 客户端 follow 规则（`features/personal-tasks/event-stream.ts`）：以 `readSeq <= cursor` 跳过重复/乱序；单次 refresh 页上限 12（`MAX_PAGES_PER_REFRESH`）；轮询间隔 `followMs` 默认 2500；terminal 到达即停止 follow 并经 `onTerminal` 触发详情一次重读；403/410/瞬态错误三类上报 `onPageError` 且停止 follow；停止后无自动重试，重试入口为用户重开/刷新详情页；响应经 `eventPage` 严格解析器校验形状后再 fold，接线不直信响应。
- 面板文案清单（`features/personal-tasks/stream-view.ts` / `event-stream.ts`）：标题「实时进度」与提示「执行中的阶段与回答草稿，仅本人可见。」；阶段文案 `STAGE_LABELS` 四码（run_started「已开始执行」、tool_batch「正在调用工具」、tool_batch_done「工具调用完成」、reply_started「正在整理回答」，未知码显示原码）；终态行「已结束 · 」+ `TERMINAL_LABELS`（未知码显示原码）；错误文案 forbidden「无权读取此任务的实时事件。」、expired「实时事件已过期，已停止自动刷新，请读取任务结果与执行轨迹。」、failed「实时事件读取失败，已停止自动刷新。」；测试以逐码同文断言防客户端与服务端文案漂移。
- 事件读取只查 owner 与 `approvalActive`，不查灰度开关与投递模式：flag off / legacy 投递下网页仍可读事件流。
